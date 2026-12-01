// "Find links in my resume": every URL in the uploaded resume PDF (its link
// annotations plus anything that looks like a URL in its text), each matched to
// a profile-card platform, so the owner can add them with one click.

const { extractLinks, extractText, getDocumentProxy } = require('unpdf');
const { PLATFORMS, normalizeLink } = require('./platforms');

const URL_IN_TEXT = /\b(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|in|io|dev|me|org|net|co|app|ai|xyz|tech|page|site|so)(?:\/[^\s)\]>,;"']*)?/gi;
const EMAIL_IN_TEXT = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

function platformFor(url) {
  let host;
  try { host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase().replace(/^www\./, ''); } catch (_) { return null; }
  const p = PLATFORMS.find(x => x.hosts && x.hosts.some(h => host === h || host.endsWith(`.${h}`)));
  return p ? p.id : 'portfolio';
}

/**
 * @param {Buffer} pdf
 * @returns {Promise<Array<{platform: string, url: string}>>} unique, normalised suggestions
 */
async function linksFromResume(pdf) {
  const doc = await getDocumentProxy(new Uint8Array(pdf));
  const [{ links }, { text }] = await Promise.all([
    extractLinks(doc).catch(() => ({ links: [] })),
    extractText(doc, { mergePages: true }).catch(() => ({ text: '' })),
  ]);
  const raw = [...(links || []), ...(String(text).match(URL_IN_TEXT) || [])];
  const emails = [...(links || []).filter(l => /^mailto:/i.test(l)).map(l => l.slice(7)), ...(String(text).match(EMAIL_IN_TEXT) || [])];

  const out = new Map();
  for (const r of raw) {
    if (/^mailto:|^tel:/i.test(r) || /@/.test(r)) continue;
    const p = platformFor(r);
    if (!p) continue;
    const n = normalizeLink(p, r);
    if (n.error) continue;
    // A bare domain from the text is often a company or a library name; keep
    // only those that are a real profile site, or look like a personal site (has a path or was a hyperlink).
    if (p === 'portfolio' && !(links || []).includes(r) && !/\//.test(r.replace(/^https?:\/\//, ''))) continue;
    const key = n.url.toLowerCase();
    if (!out.has(key)) out.set(key, { platform: p, url: n.url });
  }
  for (const e of emails.slice(0, 1)) {
    const n = normalizeLink('email', e);
    if (!n.error) out.set(n.url, { platform: 'email', url: n.url });
  }
  return [...out.values()].slice(0, 20);
}

module.exports = { linksFromResume };
