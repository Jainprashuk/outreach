// "Fill with AI" for one section of the profile card editor. Returns a patch for
// that section only; the editor puts it in the draft and nothing is stored until
// the owner presses Save (which validates it like any other edit).
//
// Sources, and nothing else: the resume's text, the reply profile from Settings,
// the sender name, and the card as it stands. The model is told to leave a field
// empty rather than guess, and every URL it returns must already appear in the
// resume, so it can't invent a project link. Links themselves are never written by
// the model: that section uses the resume link extractor (resumeLinks.js).
//
// Runs over the shared provider chain (your own Gemini / Groq / Cerebras keys),
// Gemini first, with the same cooldowns as reply drafts.

const { extractText, getDocumentProxy } = require('unpdf');
const Settings = require('../../models/Settings');
const breaker = require('../classify/breaker');
const { chainFor, breakerKeyOf } = require('../classify/providers');
const { KIND, retryAfterMs } = require('../classify/providers/kinds');
const { deadline } = require('../http');
const { newRunId } = require('../aiCallLog');
const { linksFromResume } = require('./resumeLinks');
const { platform: platformOf } = require('./platforms');
const { clipWords } = require('./core');

const RESUME_CHARS = 12_000;
const TOTAL_BUDGET_MS = 40_000;
const PER_ATTEMPT_MS = 25_000;
const COOLDOWN_MS = { [KIND.RATE_LIMITED]: 60_000, [KIND.AUTH]: 60 * 60_000, [KIND.TRANSIENT]: 15_000 };

const SECTIONS = ['about', 'experience', 'links', 'projects', 'versions'];

const SYSTEM = `You fill in a job seeker's public profile card, one section at a time.
Rules:
- Use ONLY facts found in the sources you are given (resume text, profile notes, the current card).
  Never invent employers, years of experience, skills, locations, notice periods, projects or links.
  If a field isn't supported by the sources, return an empty string or empty list for it.
- Write in the first person where a sentence is needed, plain and specific, no buzzwords, no emoji.
- Reply with ONE JSON object exactly matching the requested shape, and nothing else.`;

const SHAPES = {
  about: `{
  "name": "full name",
  "headline": "role · focus · years, max 80 chars, e.g. \\"Backend engineer · Go, Kafka · 4 yrs\\"",
  "location": "city, and 'open to remote' only if stated, max 60 chars",
  "bio": "two sentences, max 260 chars: what they build and what they're looking for",
  "status": "open | casual | closed | \\"\\" (only if the sources say whether they're looking)",
  "statusNote": "anything else about their search that the fields below can't hold, max 100 chars, usually \"\"",
  "jobPrefs": {
    "notice": "immediate | 15 | 30 | 60 | 90 | serving | \"\" (notice period in days, only if stated)",
    "workModes": ["remote", "hybrid", "onsite"] (only the ones stated),
    "relocate": "yes | no | \"\" (only if stated)",
    "locations": ["preferred cities, only if stated"]
  },
  "skills": ["up to 10 short skill names, most relevant first"]
}`,
  experience: `{
  "experience": [
    { "company": "max 60 chars", "role": "job title, max 60 chars", "start": "YYYY-MM", "end": "YYYY-MM, or \"\" if it is the current job",
      "location": "city if stated, else \"\"", "highlights": "one or two outcomes from the resume for this role, max 220 chars, numbers kept" }
  ]
}
Newest first. Jobs and internships only, from the resume. If only a year is given, write just "YYYY" (no month). Never guess a month or a date that isn't there: use "" for an unknown start.`,
  projects: `{
  "projects": [
    { "title": "max 60 chars", "blurb": "what it does and the result, one or two sentences, max 200 chars", "url": "a URL copied exactly from the resume, or \\"\\"", "tags": ["up to 4 technologies"] }
  ]
}
Pick at most 3: the most impressive or most relevant to their target role.`,
  versions: `{
  "versions": [
    { "slug": "lowercase-with-dashes, max 20 chars", "name": "max 30 chars", "headline": "max 80 chars, tailored to this audience",
      "linkIds": ["ids from the card's links that this audience cares about, in order"],
      "projectIds": ["ids from the card's projects for this audience"],
      "skills": ["skills copied from the card's skill list for this audience"] }
  ]
}
Suggest 2 or 3 versions only if the person's background really spans different kinds of roles (e.g. backend vs frontend, or engineering vs data). Otherwise return an empty list. Use only ids and skills that exist on the card.`,
};

async function resumeText(settings) {
  const r = settings && settings.resume;
  if (!r || r.contentType !== 'application/pdf') return '';
  try {
    const data = r.data.buffer ? Buffer.from(r.data.buffer) : r.data;
    const doc = await getDocumentProxy(new Uint8Array(data));
    const { text } = await extractText(doc, { mergePages: true });
    return String(text || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, RESUME_CHARS);
  } catch (_) {
    return '';
  }
}

function cardSummary(card) {
  return JSON.stringify({
    name: card.name, headline: card.headline, location: card.location, bio: card.bio,
    skills: card.skills, jobPrefs: card.jobPrefs,
    experience: (card.experience || []).map(x => ({ company: x.company, role: x.role, start: x.start, end: x.end })),
    links: (card.links || []).map(l => ({ id: l.id, platform: l.platform, url: l.url })),
    projects: (card.projects || []).map(p => ({ id: p.id, title: p.title, blurb: p.blurb, tags: p.tags })),
  });
}

function parseJson(text) {
  const t = String(text || '').replace(/^```(?:json)?\s*|\s*```$/gim, '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(t.slice(start, end + 1)); } catch (_) { return null; }
}

const s = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const list = (v) => (Array.isArray(v) ? v : []);
const newId = () => require('crypto').randomBytes(4).toString('hex');

/** Keep only what fits the card and is backed by the sources. */
function tidy(section, out, { card, resume }) {
  if (section === 'about') {
    const seen = new Set();
    return {
      name: s(out.name, 80), headline: s(out.headline, 120), location: s(out.location, 80), bio: s(out.bio, 280),
      status: ['open', 'casual', 'closed'].includes(out.status) ? out.status : '',
      statusNote: s(out.statusNote, 120),
      jobPrefs: (() => {
        const j = (out && out.jobPrefs) || {};
        return {
          notice: ['immediate', '15', '30', '60', '90', 'serving'].includes(String(j.notice)) ? String(j.notice) : '',
          workModes: ['remote', 'hybrid', 'onsite'].filter(m => list(j.workModes).includes(m)),
          relocate: ['yes', 'no'].includes(j.relocate) ? j.relocate : '',
          locations: list(j.locations).map(x => s(x, 40)).filter(Boolean).slice(0, 5),
        };
      })(),
      skills: list(out.skills).map(x => s(x, 30)).filter(x => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase())).slice(0, 10),
    };
  }
  if (section === 'projects') {
    // Whitespace removed: PDF text wraps long URLs across lines ("github.com/a/\nrepo").
    const lower = resume.toLowerCase().replace(/\s+/g, '');
    return {
      projects: list(out.projects).slice(0, 3).map(p => {
        let url = s(p && p.url, 300);
        // A link must be in the resume, character for character (scheme aside).
        if (url && !lower.includes(url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '').toLowerCase())) url = '';
        if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
        return { id: newId(), title: s(p && p.title, 80), blurb: clipWords(p && p.blurb, 220), url, tags: list(p && p.tags).map(t => s(t, 24)).filter(Boolean).slice(0, 4) };
      }).filter(p => p.title),
    };
  }
  if (section === 'experience') {
    const month = (v) => (/^\d{4}(-(0[1-9]|1[0-2]))?$/.test(v || '') ? v : '');
    return {
      experience: list(out.experience).slice(0, 8).map(x => ({
        id: newId(), company: s(x && x.company, 80), role: s(x && x.role, 80),
        start: month(x && x.start), end: month(x && x.end), location: s(x && x.location, 60),
        highlights: clipWords(x && x.highlights, 300),
      })).filter(x => x.company || x.role),
    };
  }
  if (section === 'versions') {
    const linkIds = new Set((card.links || []).map(l => l.id));
    const projectIds = new Set((card.projects || []).map(p => p.id));
    const skills = new Set(card.skills || []);
    const seen = new Set();
    const reserved = new Set(['embed', 'go', 'resume', 'vcard', 'qr', 'og', 'badge', 'preview']);
    return {
      variants: list(out.versions).slice(0, 3).map(v => {
        const slug = s(v && v.slug, 24).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
        return {
          slug, name: s(v && v.name, 40) || slug, headline: s(v && v.headline, 120),
          linkIds: list(v && v.linkIds).filter(id => linkIds.has(id)),
          projectIds: list(v && v.projectIds).filter(id => projectIds.has(id)),
          skills: list(v && v.skills).filter(x => skills.has(x)),
          showStats: true,
        };
      }).filter(v => v.slug && !reserved.has(v.slug) && !seen.has(v.slug) && seen.add(v.slug)),
    };
  }
  return {};
}

/**
 * @param {{ userId, section: string, card: object }} input  card = the editor's current draft
 * @returns {Promise<{ok: true, patch: object, provider?: string, note?: string} | {ok: false, error: string, code?: string}>}
 */
async function aiFill({ userId, section, card }) {
  if (!SECTIONS.includes(section)) return { ok: false, error: 'Unknown section' };
  const settings = await Settings.findOne({ userId }, { senderName: 1, replyProfile: 1, resume: 1 }).lean();

  // Links: read straight from the resume, never written by a model.
  if (section === 'links') {
    const r = settings && settings.resume;
    if (!r) return { ok: false, error: 'Upload your resume in Settings first. Links are read from it.' };
    if (r.contentType !== 'application/pdf') return { ok: false, error: 'Links can only be read from a PDF resume.' };
    const data = r.data.buffer ? Buffer.from(r.data.buffer) : r.data;
    const found = await linksFromResume(data);
    const have = new Set((card.links || []).map(l => String(l.url).toLowerCase()));
    const taken = new Set((card.links || []).map(l => l.platform));
    const add = [];
    for (const f of found) {
      if (have.has(f.url.toLowerCase())) continue;
      const platform = taken.has(f.platform) && f.platform !== 'custom' ? 'custom' : f.platform;
      taken.add(platform);
      // A second link of a platform already on the card goes in as a custom link named after it.
      const label = platform === 'custom' && f.platform !== 'custom' ? ((platformOf(f.platform) || {}).label || '') : '';
      add.push({ id: newId(), platform, label, url: f.url, hidden: !!(platformOf(f.platform) || {}).private, featured: false });
    }
    return { ok: true, patch: { links: [...(card.links || []), ...add] }, note: add.length ? `Added ${add.length} link${add.length === 1 ? '' : 's'} from your resume` : 'No new links in your resume' };
  }

  const resume = await resumeText(settings);
  const profile = String((settings && settings.replyProfile) || '').trim();
  if (section === 'experience' && !resume) {
    return { ok: false, error: 'Work history is read from your resume: upload a PDF resume in Settings first.' };
  }
  if (section !== 'versions' && !resume && !profile) {
    return { ok: false, error: 'There is nothing to fill from yet: upload a PDF resume or write your reply profile in Settings.' };
  }
  if (section === 'versions' && !(card.links || []).length && !(card.skills || []).length) {
    return { ok: false, error: 'Add some links and skills first; versions are built from them.' };
  }

  const chain = [...await chainFor(userId)];
  if (!chain.length) return { ok: false, code: 'AI_KEY_REQUIRED', error: 'Filling with AI needs your own free AI key. Add a Gemini key in Settings → AI keys.' };
  // Gemini first, as asked; the others stay as fallbacks.
  chain.sort((a, b) => (a.name === 'gemini' ? -1 : 0) - (b.name === 'gemini' ? -1 : 0));

  const name = (settings && settings.senderName && settings.senderName !== 'Your Name') ? settings.senderName : '';
  const prompt = [
    `Section to fill: ${section}`,
    `Return JSON of exactly this shape:\n${SHAPES[section]}`,
    `Name from settings: ${name || '(none)'}`,
    `Profile notes (written by the job seeker):\n${profile || '(none)'}`,
    `Resume text:\n${resume || '(no PDF resume uploaded)'}`,
    `The card as it is now (keep what's good, improve what's weak):\n${cardSummary(card)}`,
  ].join('\n\n');

  const budget = deadline(TOTAL_BUDGET_MS);
  const runId = newRunId();
  let lastError = null;
  let tried = 0;
  for (const provider of chain) {
    if (typeof provider.complete !== 'function' || breaker.blocked(breakerKeyOf(provider))) continue;
    const remaining = budget.remaining();
    if (remaining < 2_000) break;
    const res = await provider.complete(
      { system: SYSTEM, prompt, maxTokens: 1200, temperature: 0.3 },
      { timeoutMs: Math.min(PER_ATTEMPT_MS, remaining), signal: budget.signal, logAs: { userId, feature: 'profilecard', runId, attempt: ++tried } },
    );
    if (res.kind === KIND.OK) {
      const parsed = parseJson(res.text);
      if (parsed) return { ok: true, patch: tidy(section, parsed, { card, resume }), provider: provider.name };
      lastError = `${provider.name}: reply was not JSON`;
      continue;
    }
    lastError = `${provider.name}: ${res.error || res.kind}`;
    if (res.kind === KIND.ABORTED) break;
    const cooldown = COOLDOWN_MS[res.kind];
    if (cooldown) breaker.trip(breakerKeyOf(provider), res.retryAfterMs ?? retryAfterMs(res.retryAfter) ?? cooldown, res.kind);
  }
  if (chain.every(p => p.keySource === 'user')) {
    return { ok: false, code: 'AI_KEY_REQUIRED', error: `None of your AI keys worked — check them in Settings → AI keys. (${lastError || 'all cooling down'})` };
  }
  return { ok: false, error: `The AI providers are busy right now. Try again in a minute. (${lastError || 'no provider available'})` };
}

module.exports = { aiFill, SECTIONS, tidy, parseJson };
