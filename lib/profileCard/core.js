const ProfileCard = require('../../models/ProfileCard');
const { appUrl } = require('../emailLayout');
const { platform } = require('./platforms');

const HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/;
// Words that would read as part of the product, or that a later phase will want
// as a sub-path. Checked on the whole handle.
const RESERVED = new Set([
  'admin', 'api', 'app', 'login', 'logout', 'settings', 'outreach', 'support', 'help',
  'about', 'u', 'me', 'www', 'mail', 'root', 'null', 'undefined', 'share', 'static',
]);

// Sub-paths of /u/<handle>/ that are routes, so a card version can't be named one.
const RESERVED_VARIANTS = new Set(['embed', 'go', 'resume', 'vcard', 'qr', 'og', 'badge', 'preview']);
const VARIANT_RE = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;
function variantProblem(slug) {
  if (!VARIANT_RE.test(slug || '')) return 'Use 1–24 lowercase letters, numbers or dashes';
  if (RESERVED_VARIANTS.has(slug)) return 'That name is reserved';
  return null;
}

/**
 * The card as one version shows it: its headline, and only its chosen links,
 * projects and skills (an empty choice means all of them). Links keep the
 * version's order. Returns null for an unknown slug.
 */
function applyVariant(card, slug) {
  if (!slug) return card;
  const v = (card.variants || []).find(x => x.slug === slug);
  if (!v) return null;
  const pick = (list, ids) => (ids && ids.length ? ids.map(id => list.find(x => x.id === id)).filter(Boolean) : list);
  return {
    ...card,
    headline: v.headline || card.headline,
    links: pick(card.links || [], v.linkIds),
    projects: pick(card.projects || [], v.projectIds),
    skills: v.skills && v.skills.length ? v.skills.filter(s => (card.skills || []).includes(s)) : card.skills,
    showStats: v.showStats === false ? { github: false, leetcode: false, codeforces: false } : card.showStats,
    variant: v,
  };
}

/** null when the handle is acceptable in form, else the reason it isn't. */
function handleProblem(h) {
  if (!h) return 'Pick a handle';
  if (!HANDLE_RE.test(h)) return 'Use 3–30 lowercase letters, numbers or dashes (not at the start or end)';
  if (RESERVED.has(h)) return 'That handle is reserved';
  return null;
}

// Public origin for links that leave the app (emails, QR codes). Falls back to
// the local server so the feature still works in development.
const origin = () => appUrl() || `http://localhost:${process.env.PORT || 3000}`;
const cardUrl = (handle) => `${origin()}/u/${handle}`;

/** A handle nobody has yet, derived from the user's name or email. */
async function suggestHandle(seed) {
  let base = String(seed || '').toLowerCase().split('@')[0]
    .normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  if (base.length < 3 || RESERVED.has(base)) base = `me-${base || 'card'}`.slice(0, 24).replace(/-+$/, '');
  for (let i = 0; i < 20; i++) {
    const h = i === 0 ? base : `${base}-${Math.floor(100 + Math.random() * 900)}`;
    if (!handleProblem(h) && !(await ProfileCard.exists({ handle: h }))) return h;
  }
  return `card-${Date.now().toString(36)}`;
}

/** The photo a visitor sees: the uploaded one (versioned URL), else the linked one. */
const photoSrc = (card) => (card.photo && card.photo.at
  ? `${cardUrl(card.handle)}/photo?v=${new Date(card.photo.at).getTime()}`
  : (card.photoUrl || ''));

/** Shorten to `max` characters at a word boundary, with an ellipsis; never mid-word. */
function clipWords(text, max) {
  const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—]+$/, '')}…`;
}

const visibleLinks = (card) => (card.links || []).filter(l => !l.hidden);
const linkLabel = (l) => l.label || (platform(l.platform) || {}).label || 'Link';

// The words a reader sees for the card link; the tracked URL stays inside the link.
const CARD_LINK_TEXT = 'View my profile card';

/**
 * The email variables, as { key, value } like Settings.customVariables, so both
 * renderers apply them with the code they already have for custom variables.
 *   {{profileLink}}  the card's URL ('' until it is published)
 *   {{profileLinks}} "[LinkedIn](…) · [GitHub](…)" — bodyToHtml turns these into
 *                    links when the email is sent. Contact details are left out.
 *   {{profileCardLink}} "[View my profile card](…)" ('' until published), so the
 *                    long tracked URL never shows as raw text.
 */
function emailVars(card) {
  // Always both keys: with no card they must still render blank, never as the
  // literal "{{profileLink}}" in a sent email.
  if (!card) return [{ key: 'profileLink', value: '' }, { key: 'profileLinks', value: '' }, { key: 'profileCardLink', value: '' }];
  const link = card.published ? cardUrl(card.handle) : '';
  // One extra key per version: a template set to a version renders
  // {{profileLink}} as {{profileLink:<slug>}} (see both renderers).
  const cardLink = (url) => (url ? `[${CARD_LINK_TEXT}](${url})` : '');
  const versions = (card.variants || []).flatMap(v => [
    { key: `profileLink:${v.slug}`, value: link ? `${link}/${v.slug}` : '' },
    { key: `profileCardLink:${v.slug}`, value: cardLink(link ? `${link}/${v.slug}` : '') },
  ]);
  const links = visibleLinks(card)
    .filter(l => !(platform(l.platform) || {}).private)
    .slice(0, 6)
    .map(l => `[${linkLabel(l)}](${l.url})`)
    .join(' · ');
  return [{ key: 'profileLink', value: link }, { key: 'profileLinks', value: links }, { key: 'profileCardLink', value: cardLink(link) }, ...versions];
}

async function emailVarsFor(userId) {
  const card = await ProfileCard.findOne({ userId }, { handle: 1, published: 1, links: 1, variants: 1 }).lean();
  return emailVars(card);
}

module.exports = { clipWords, photoSrc, origin, variantProblem, applyVariant, handleProblem, suggestHandle, cardUrl, visibleLinks, linkLabel, emailVars, emailVarsFor };
