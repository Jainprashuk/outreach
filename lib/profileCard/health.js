// Weekly check that the links on a card still go somewhere, so the owner hears
// about a renamed GitHub account before a recruiter does.
//
// Only a clear "this does not exist" counts as broken: 404, 410, or a host that
// no longer resolves. Sites that block bots (LinkedIn answers 999, others 403 or
// 429) are reported as "unknown", never as broken — a false alarm would teach
// the owner to ignore the warning.

const ProfileCard = require('../../models/ProfileCard');
const { platform } = require('./platforms');
const { publicHttps, safeFetch } = require('./share');
const { mapLimit } = require('../http');

const BROWSER_UA = 'Mozilla/5.0 (compatible; outreach-link-check/1.0)';

async function checkOne(url) {
  // The URL is user-supplied: only public addresses, same guard as the photo fetch.
  if (!(await publicHttps(url))) {
    try { new URL(url); } catch (_) { return { status: 'broken', code: null, reason: 'Not a valid URL' }; }
    const { hostname } = new URL(url);
    try { await require('dns').promises.lookup(hostname); } catch (_) { return { status: 'broken', code: null, reason: 'The site no longer exists' }; }
    return { status: 'unknown', code: null, reason: 'Not checked' };
  }
  const attempt = async (method) => {
    const res = await safeFetch(url, { method, timeoutMs: 8000, headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' } });
    if (!res) throw new Error('refused-redirect');
    try { await res.body?.cancel(); } catch (_) { /* nothing to drain */ }
    return res.status;
  };
  try {
    let code = await attempt('HEAD');
    if (code === 405 || code === 501 || code === 403) code = await attempt('GET');  // some sites refuse HEAD only
    if (code === 404 || code === 410) return { status: 'broken', code, reason: code === 404 ? 'Page not found (404)' : 'Page removed (410)' };
    if (code >= 200 && code < 400) return { status: 'ok', code, reason: null };
    return { status: 'unknown', code, reason: `The site answered ${code}` };
  } catch (err) {
    const msg = String(err && (err.cause && err.cause.code || err.message) || '');
    if (/ENOTFOUND|EAI_AGAIN/.test(msg)) return { status: 'broken', code: null, reason: 'The site no longer exists' };
    return { status: 'unknown', code: null, reason: 'Could not reach the site' };
  }
}

/** Check every visible, non-contact link on one card and store the result. */
async function checkCardLinks(cardId) {
  const card = await ProfileCard.findById(cardId, { links: 1 }).lean();
  if (!card) return null;
  const links = (card.links || []).filter(l => !l.hidden && !(platform(l.platform) || {}).private);
  const results = await mapLimit(links, 4, async (l) => [l.id, { ...(await checkOne(l.url)), url: l.url, at: new Date() }]);
  const linkHealth = Object.fromEntries(results.filter(Boolean));
  await ProfileCard.updateOne({ _id: cardId }, { $set: { linkHealth } });
  return linkHealth;
}

module.exports = { checkOne, checkCardLinks };
