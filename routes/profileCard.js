const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const ProfileCard = require('../models/ProfileCard');
const Settings = require('../models/Settings');
const User = require('../models/User');
const { normalizeLink, clientPlatforms, platform } = require('../lib/profileCard/platforms');
const { handleProblem, suggestHandle, cardUrl, variantProblem, applyVariant, clipWords } = require('../lib/profileCard/core');
const { refreshStats, STAT_PLATFORMS } = require('../lib/profileCard/stats');
const { checkCardLinks } = require('../lib/profileCard/health');
const { linksFromResume } = require('../lib/profileCard/resumeLinks');
const { aiFill, SECTIONS } = require('../lib/profileCard/aiFill');
const { renderCardPage, THEMES } = require('../lib/profileCard/render');
const { shareKit } = require('../lib/profileCard/share');
const { analytics } = require('../lib/profileCard/track');

// Owner-side API for the profile card (mounted at /api/profile-card, behind a
// session). The public page is routes/publicCard.js.
const router = express.Router();

const LIMITS = { name: 80, headline: 120, location: 80, bio: 280, statusNote: 120, skills: 10, skill: 30, links: 30, projects: 3, projectTitle: 80, projectBlurb: 220, tags: 5 };
const newId = () => crypto.randomBytes(4).toString('hex');
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

class BadInput extends Error {}

/** Turns a client payload into a clean update, or throws BadInput naming the problem. */
function sanitize(body) {
  const out = {};
  for (const k of ['name', 'headline', 'location', 'bio', 'statusNote']) if (k in body) out[k] = str(body[k], LIMITS[k]);
  if ('status' in body) out.status = ['open', 'casual', 'closed'].includes(body.status) ? body.status : '';
  for (const k of ['published', 'indexable', 'showResume']) if (k in body) out[k] = body[k] === true;

  if ('photoUrl' in body) {
    const p = str(body.photoUrl, 500);
    if (p && !/^https:\/\/[^\s"'<>]+$/i.test(p)) throw new BadInput('Photo must be an https:// image URL');
    out.photoUrl = p;
  }
  if ('skills' in body) {
    const seen = new Set();
    out.skills = (Array.isArray(body.skills) ? body.skills : [])
      .map(s => str(s, LIMITS.skill)).filter(s => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()))
      .slice(0, LIMITS.skills);
  }
  if ('links' in body) {
    const list = Array.isArray(body.links) ? body.links.slice(0, LIMITS.links) : [];
    out.links = list.map((l, i) => {
      const p = platform(l && l.platform);
      if (!p) throw new BadInput(`Link ${i + 1}: unknown type`);
      const n = normalizeLink(p.id, l.url);
      if (n.error) throw new BadInput(`${l.label || p.label}: ${n.error}`);
      return {
        id: /^[a-f0-9]{8}$/.test(l.id || '') ? l.id : newId(),
        platform: p.id,
        label: str(l.label, 40),
        url: n.url,
        hidden: l.hidden === true,
        featured: l.featured === true && !p.private,
      };
    });
  }
  if ('projects' in body) {
    out.projects = (Array.isArray(body.projects) ? body.projects : []).slice(0, LIMITS.projects).map(p => {
      let url = '';
      if (p && p.url) {
        const n = normalizeLink('custom', p.url);
        if (n.error) throw new BadInput(`Project "${str(p.title, 40)}": ${n.error}`);
        url = n.url;
      }
      return {
        id: /^[a-f0-9]{8}$/.test((p && p.id) || '') ? p.id : newId(),
        title: str(p && p.title, LIMITS.projectTitle),
        blurb: clipWords(p && p.blurb, LIMITS.projectBlurb),
        url,
        tags: (Array.isArray(p && p.tags) ? p.tags : []).map(t => str(t, 24)).filter(Boolean).slice(0, LIMITS.tags),
      };
    }).filter(p => p.title);
  }
  if ('theme' in body && body.theme) {
    out.theme = {
      preset: THEMES.includes(body.theme.preset) ? body.theme.preset : 'clean',
      accent: /^#[0-9a-f]{6}$/i.test(body.theme.accent || '') ? body.theme.accent : '#4f46e5',
    };
  }
  if ('jobPrefs' in body && body.jobPrefs) {
    const j = body.jobPrefs;
    const seen = new Set();
    out.jobPrefs = {
      notice: ['immediate', '15', '30', '60', '90', 'serving'].includes(j.notice) ? j.notice : '',
      workModes: ['remote', 'hybrid', 'onsite'].filter(m => Array.isArray(j.workModes) && j.workModes.includes(m)),
      relocate: ['yes', 'no'].includes(j.relocate) ? j.relocate : '',
      locations: (Array.isArray(j.locations) ? j.locations : []).map(x => str(x, 40))
        .filter(x => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase())).slice(0, 5),
    };
  }
  if ('experience' in body) {
    // "YYYY-MM", or a bare "YYYY" when the resume gives only a year.
    const month = (v) => (/^\d{4}(-(0[1-9]|1[0-2]))?$/.test(v || '') ? v : '');
    out.experience = (Array.isArray(body.experience) ? body.experience : []).slice(0, 8).map(x => ({
      id: /^[a-f0-9]{8}$/.test((x && x.id) || '') ? x.id : newId(),
      company: str(x && x.company, 80),
      role: str(x && x.role, 80),
      start: month(x && x.start),
      end: month(x && x.end),
      location: str(x && x.location, 60),
      highlights: clipWords(x && x.highlights, 300),
    })).filter(x => x.company || x.role);
  }
  if ('showStats' in body && body.showStats) {
    out.showStats = Object.fromEntries(STAT_PLATFORMS.map(p => [p, body.showStats[p] !== false]));
  }
  if ('variants' in body) {
    const seen = new Set();
    out.variants = (Array.isArray(body.variants) ? body.variants : []).slice(0, 5).map((v, i) => {
      const slug = String((v && v.slug) || '').trim().toLowerCase();
      const problem = variantProblem(slug);
      if (problem) throw new BadInput(`Version ${i + 1} (“${str(v && v.name, 30) || slug}”): ${problem}`);
      if (seen.has(slug)) throw new BadInput(`Two versions are both called “${slug}”`);
      seen.add(slug);
      const ids = (list) => (Array.isArray(list) ? list : []).filter(x => typeof x === 'string' && /^[a-f0-9]{8}$/.test(x)).slice(0, 40);
      return {
        slug,
        name: str(v.name, 40) || slug,
        headline: str(v.headline, LIMITS.headline),
        linkIds: ids(v.linkIds),
        projectIds: ids(v.projectIds),
        skills: (Array.isArray(v.skills) ? v.skills : []).map(s => str(s, LIMITS.skill)).filter(Boolean).slice(0, LIMITS.skills),
        showStats: v.showStats !== false,
      };
    });
  }
  if ('handle' in body) {
    const h = String(body.handle || '').trim().toLowerCase();
    const problem = handleProblem(h);
    if (problem) throw new BadInput(problem);
    out.handle = h;
  }
  return out;
}

const hasResume = async (userId) => !!(await Settings.exists({ userId, resume: { $ne: null } }));

async function view(card, userId) {
  return {
    card,
    url: card.handle ? cardUrl(card.handle) : '',
    // Snippets and share links; only meaningful once the saved card is public.
    share: card.id && card.published ? shareKit(card) : null,
    hasResume: await hasResume(userId),
    platforms: clientPlatforms(),
    themes: THEMES,
  };
}

// GET /api/profile-card — the card, or an unsaved starting point when there is none.
router.get('/', async (req, res) => {
  try {
    let card = await ProfileCard.findOne({ userId: req.userId }, { 'photo.data': 0 }).lean();
    if (!card) {
      const [settings, user] = await Promise.all([
        Settings.findOne({ userId: req.userId }, { senderName: 1 }).lean(),
        User.findById(req.userId, { email: 1, name: 1 }).lean(),
      ]);
      const name = (settings && settings.senderName && settings.senderName !== 'Your Name') ? settings.senderName : (user && user.name) || '';
      card = {
        id: null, handle: await suggestHandle(name || (user && user.email)), published: false, indexable: false,
        name, headline: '', location: '', bio: '', photoUrl: '', photo: null, status: '', statusNote: '', skills: [],
        links: [], projects: [], showResume: false, theme: { preset: 'clean', accent: '#4f46e5' },
        stats: {}, showStats: { github: true, leetcode: true, codeforces: true }, linkHealth: {}, variants: [],
        jobPrefs: { notice: '', workModes: [], relocate: '', locations: [] }, experience: [],
      };
    } else {
      card.id = String(card._id); delete card._id; delete card.__v;
      // A card saved before a field existed has no value for it (lean reads skip
      // schema defaults); the editor expects every field.
      for (const k of ['name', 'headline', 'location', 'bio', 'photoUrl', 'status', 'statusNote']) if (typeof card[k] !== 'string') card[k] = '';
      for (const k of ['links', 'projects', 'skills']) if (!Array.isArray(card[k])) card[k] = [];
      card.theme = { preset: 'clean', accent: '#4f46e5', ...(card.theme || {}) };
      card.jobPrefs = { notice: '', workModes: [], relocate: '', locations: [], ...(card.jobPrefs || {}) };
      card.experience = card.experience || [];
      card.variants = card.variants || [];
      card.showStats = { github: true, leetcode: true, codeforces: true, ...(card.showStats || {}) };
    }
    res.json(await view(card, req.userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/profile-card/handle?h=jane — is this handle free for me?
router.get('/handle', async (req, res) => {
  try {
    const h = String(req.query.h || '').trim().toLowerCase();
    const problem = handleProblem(h);
    if (problem) return res.json({ ok: false, reason: problem });
    const taken = await ProfileCard.exists({ handle: h, userId: { $ne: req.userId } });
    res.json(taken ? { ok: false, reason: 'That handle is taken' } : { ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/profile-card — create or update (whole fields replaced).
router.put('/', async (req, res) => {
  let update;
  try { update = sanitize(req.body || {}); } catch (err) {
    if (err instanceof BadInput) return res.status(400).json({ error: err.message });
    return res.status(500).json({ error: err.message });
  }
  try {
    const existing = await ProfileCard.findOne({ userId: req.userId }, { handle: 1, links: 1 }).lean();
    if (!existing && !update.handle) return res.status(400).json({ error: 'Pick a handle' });
    const card = await ProfileCard.findOneAndUpdate(
      { userId: req.userId },
      { $set: update, $setOnInsert: { userId: req.userId } },
      { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true, runValidators: true, projection: { 'photo.data': 0 } },
    );
    res.json(await view(card.toJSON(), req.userId));

    // A changed coding link gets fresh stats, and changed links get checked,
    // in the background: the save doesn't wait on GitHub or LeetCode.
    if (update.links) {
      const urlOf = (links, p) => ((links || []).find(l => l.platform === p) || {}).url || '';
      const statsChanged = STAT_PLATFORMS.some(p => urlOf(existing && existing.links, p) !== urlOf(update.links, p));
      const linksChanged = JSON.stringify((existing && existing.links || []).map(l => l.url)) !== JSON.stringify(update.links.map(l => l.url));
      if (statsChanged) refreshStats(card._id).catch(e => console.error('[profile-card] stats refresh failed:', e.message));
      if (linksChanged) checkCardLinks(card._id).catch(e => console.error('[profile-card] link check failed:', e.message));
    }
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json({ error: 'That handle is taken' });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/profile-card/preview — the public page for an unsaved draft, so the
// editor's preview is exactly what visitors will see.
router.post('/preview', async (req, res) => {
  try {
    let draft;
    // Invalid links are dropped from the preview rather than failing it; the
    // save is where they get reported.
    try { draft = sanitize(req.body || {}); } catch (_) {
      const { links, projects, ...rest } = req.body || {};
      draft = sanitize(rest);
      draft.links = (Array.isArray(links) ? links : []).flatMap(l => {
        try { return sanitize({ links: [l] }).links; } catch (_) { return []; }
      });
      try { draft.projects = sanitize({ projects }).projects; } catch (_) { draft.projects = []; }
    }
    const handle = draft.handle || 'preview';
    // Stats and their freshness live on the saved card, not in the draft.
    const saved = await ProfileCard.findOne({ userId: req.userId }, { stats: 1, photo: 1 }).lean();
    draft.stats = (saved && saved.stats) || {};
    // The iframe preview can't fetch an unpublished card's photo, so it goes in inline.
    const inlinePhoto = saved && saved.photo
      ? `data:${saved.photo.contentType};base64,${Buffer.from(saved.photo.data.buffer || saved.photo.data).toString('base64')}`
      : null;
    let shown = draft;
    const slug = String((req.body && req.body.previewVariant) || '');
    if (slug) shown = applyVariant(draft, slug) || draft;
    const html = renderCardPage(shown, {
      url: cardUrl(handle),
      hasResume: draft.showResume && await hasResume(req.userId),
      preview: !draft.published,
      photo: inlinePhoto,
    });
    res.type('html').send(html);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual refreshes are cheap to ask for and cost other sites' rate limits: one a minute.
const recently = new Map();
const tooSoon = (key) => {
  const last = recently.get(key) || 0;
  if (Date.now() - last < 60 * 1000) return true;
  recently.set(key, Date.now());
  if (recently.size > 5000) recently.clear();
  return false;
};

// POST /api/profile-card/refresh-stats — fetch GitHub / LeetCode / Codeforces now.
router.post('/refresh-stats', async (req, res) => {
  try {
    const card = await ProfileCard.findOne({ userId: req.userId }, { _id: 1 }).lean();
    if (!card) return res.status(404).json({ error: 'Save the card first' });
    if (tooSoon(`stats:${req.userId}`)) return res.status(429).json({ error: 'Refreshed a moment ago. Try again in a minute.' });
    res.json({ stats: await refreshStats(card._id) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/profile-card/check-links — check every link now (normally weekly).
router.post('/check-links', async (req, res) => {
  try {
    const card = await ProfileCard.findOne({ userId: req.userId }, { _id: 1 }).lean();
    if (!card) return res.status(404).json({ error: 'Save the card first' });
    if (tooSoon(`links:${req.userId}`)) return res.status(429).json({ error: 'Checked a moment ago. Try again in a minute.' });
    res.json({ linkHealth: await checkCardLinks(card._id) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Photo upload ───────────────────────────────────────────────────────────
// The editor crops and shrinks the photo to a 400×400 JPEG before sending, so
// anything big here is not from the editor. The bytes are checked, not just the
// declared type: this file is served publicly from our origin.
const PHOTO_MAX = 600 * 1024;
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: PHOTO_MAX, files: 1 } });
const sniffImage = (buf) => {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
};

// POST /api/profile-card/photo (multipart "photo") — set the uploaded photo.
router.post('/photo', (req, res) => {
  photoUpload.single('photo')(req, res, async (err) => {
    try {
      if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That photo is too large. Pick a smaller one.' : err.message });
      if (!req.file) return res.status(400).json({ error: 'No photo received' });
      const type = sniffImage(req.file.buffer);
      if (!type) return res.status(400).json({ error: 'The photo must be a JPEG or PNG image.' });
      const photo = { data: req.file.buffer, contentType: type, size: req.file.size, at: new Date() };
      const card = await ProfileCard.findOneAndUpdate({ userId: req.userId }, { $set: { photo } }, { returnDocument: 'after', projection: { 'photo.data': 0 } });
      if (!card) return res.status(400).json({ error: 'Save the card once first, then add a photo.' });
      res.json({ photo: { size: photo.size, at: photo.at } });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
});

// GET /api/profile-card/photo — the owner's own photo, for the editor (works before publishing).
router.get('/photo', async (req, res) => {
  try {
    const card = await ProfileCard.findOne({ userId: req.userId }, { photo: 1 }).lean();
    if (!card || !card.photo) return res.status(404).end();
    res.set('Cache-Control', 'private, max-age=31536000, immutable');
    res.type(card.photo.contentType).send(Buffer.from(card.photo.data.buffer || card.photo.data));
  } catch (err) {
    res.status(500).end();
  }
});

// DELETE /api/profile-card/photo — back to the linked photo, or initials.
router.delete('/photo', async (req, res) => {
  try {
    await ProfileCard.updateOne({ userId: req.userId }, { $set: { photo: null } });
    res.json({ photo: null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/profile-card/ai-fill {section, card} — a draft for one editor section,
// from the resume and reply profile. Not saved: the editor merges it into the
// draft and the owner saves (or undoes) it.
router.post('/ai-fill', async (req, res) => {
  try {
    const section = String((req.body && req.body.section) || '');
    if (!SECTIONS.includes(section)) return res.status(400).json({ error: 'Unknown section' });
    if (tooSoonAi(req.userId)) return res.status(429).json({ error: 'One moment — the last fill is still fresh. Try again in a few seconds.' });
    const card = (req.body && req.body.card) || {};
    const out = await aiFill({ userId: req.userId, section, card });
    if (!out.ok) return res.status(out.code === 'AI_KEY_REQUIRED' ? 400 : 502).json({ error: out.error, code: out.code });
    res.json({ patch: out.patch, provider: out.provider || null, note: out.note || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
// A short gap between fills, so a double-click doesn't spend two AI calls.
const lastAi = new Map();
function tooSoonAi(userId) {
  const k = String(userId), now = Date.now();
  if (now - (lastAi.get(k) || 0) < 3000) return true;
  lastAi.set(k, now);
  if (lastAi.size > 5000) lastAi.clear();
  return false;
}

// POST /api/profile-card/resume-links — links found in the uploaded resume PDF.
router.post('/resume-links', async (req, res) => {
  try {
    const s = await Settings.findOne({ userId: req.userId }, { resume: 1 }).lean();
    if (!s || !s.resume) return res.status(400).json({ error: 'Upload a resume in Settings first.' });
    if (s.resume.contentType !== 'application/pdf') return res.status(400).json({ error: 'Links can only be read from a PDF resume.' });
    const data = s.resume.data.buffer ? Buffer.from(s.resume.data.buffer) : s.resume.data;
    res.json({ links: await linksFromResume(data) });
  } catch (err) {
    res.status(500).json({ error: `Could not read the resume: ${err.message}` });
  }
});

// GET /api/profile-card/analytics?days=30 — views, clicks, sources and which
// recruiters opened the card. Bots and mail scanners are excluded (and counted).
router.get('/analytics', async (req, res) => {
  try {
    const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    res.json(await analytics(req.userId, days));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
