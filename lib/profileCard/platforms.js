// The link types a profile card knows. Each entry turns whatever the user typed
// (a bare username or a full URL) into one canonical https URL, and rejects input
// that is clearly for another site. The client gets this list from
// GET /api/profile-card (as `platforms`), so the rules live in one place.
//
//   base     — prefix a bare username is appended to
//   hosts    — hostnames a full URL for this platform may use
//   private  — hidden by default (contact details)

const PLATFORMS = [
  { id: 'linkedin', label: 'LinkedIn', icon: 'ti-brand-linkedin', group: 'Professional', base: 'https://www.linkedin.com/in/', hosts: ['linkedin.com'] },
  { id: 'github', label: 'GitHub', icon: 'ti-brand-github', group: 'Professional', base: 'https://github.com/', hosts: ['github.com'] },
  { id: 'portfolio', label: 'Portfolio', icon: 'ti-world', group: 'Professional' },
  { id: 'leetcode', label: 'LeetCode', icon: 'ti-code', group: 'Coding', base: 'https://leetcode.com/u/', hosts: ['leetcode.com'] },
  { id: 'gfg', label: 'GeeksforGeeks', icon: 'ti-code-dots', group: 'Coding', base: 'https://www.geeksforgeeks.org/user/', hosts: ['geeksforgeeks.org', 'auth.geeksforgeeks.org'] },
  { id: 'codeforces', label: 'Codeforces', icon: 'ti-chart-bar', group: 'Coding', base: 'https://codeforces.com/profile/', hosts: ['codeforces.com'] },
  { id: 'codechef', label: 'CodeChef', icon: 'ti-chef-hat', group: 'Coding', base: 'https://www.codechef.com/users/', hosts: ['codechef.com'] },
  { id: 'hackerrank', label: 'HackerRank', icon: 'ti-brand-hackerrank', group: 'Coding', base: 'https://www.hackerrank.com/profile/', hosts: ['hackerrank.com'] },
  { id: 'kaggle', label: 'Kaggle', icon: 'ti-brand-kaggle', group: 'Coding', base: 'https://www.kaggle.com/', hosts: ['kaggle.com'] },
  { id: 'stackoverflow', label: 'Stack Overflow', icon: 'ti-brand-stackoverflow', group: 'Coding', hosts: ['stackoverflow.com'] },
  { id: 'medium', label: 'Medium', icon: 'ti-brand-medium', group: 'Writing', base: 'https://medium.com/@', hosts: ['medium.com'] },
  { id: 'hashnode', label: 'Hashnode', icon: 'ti-hash', group: 'Writing', hosts: ['hashnode.dev', 'hashnode.com'] },
  { id: 'devto', label: 'Dev.to', icon: 'ti-brand-devto', group: 'Writing', base: 'https://dev.to/', hosts: ['dev.to'] },
  { id: 'blog', label: 'Blog', icon: 'ti-article', group: 'Writing' },
  { id: 'x', label: 'X', icon: 'ti-brand-x', group: 'Social', base: 'https://x.com/', hosts: ['x.com', 'twitter.com'] },
  { id: 'youtube', label: 'YouTube', icon: 'ti-brand-youtube', group: 'Social', hosts: ['youtube.com', 'youtu.be'] },
  { id: 'dribbble', label: 'Dribbble', icon: 'ti-brand-dribbble', group: 'Social', base: 'https://dribbble.com/', hosts: ['dribbble.com'] },
  { id: 'behance', label: 'Behance', icon: 'ti-brand-behance', group: 'Social', base: 'https://www.behance.net/', hosts: ['behance.net'] },
  { id: 'booking', label: 'Book a call', icon: 'ti-calendar-event', group: 'Contact', hosts: ['calendly.com', 'topmate.io', 'cal.com', 'zcal.co'] },
  { id: 'email', label: 'Email', icon: 'ti-mail', group: 'Contact', private: true },
  { id: 'phone', label: 'Phone / WhatsApp', icon: 'ti-brand-whatsapp', group: 'Contact', private: true },
  { id: 'custom', label: 'Custom link', icon: 'ti-link', group: 'Other' },
];
const BY_ID = new Map(PLATFORMS.map(p => [p.id, p]));

const hostMatches = (host, allowed) => allowed.some(h => host === h || host.endsWith(`.${h}`));

/**
 * Canonical URL for one link, or { error } saying why the input was refused.
 * Email and phone come back as mailto:/tel: style values the page renders.
 */
function normalizeLink(platformId, raw) {
  const p = BY_ID.get(platformId);
  if (!p) return { error: 'Unknown link type' };
  const v = String(raw || '').trim();
  if (!v) return { error: 'Empty link' };
  if (v.length > 500) return { error: 'Link is too long' };

  if (p.id === 'email') {
    const e = v.replace(/^mailto:/i, '');
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? { url: `mailto:${e}` } : { error: 'Not an email address' };
  }
  if (p.id === 'phone') {
    const digits = v.replace(/[^\d+]/g, '');
    return /^\+?\d{8,15}$/.test(digits) ? { url: `tel:${digits}` } : { error: 'Not a phone number' };
  }

  const looksLikeUrl = /^https?:\/\//i.test(v) || /^[\w-]+(\.[\w-]+)+(\/|$)/.test(v);
  if (!looksLikeUrl) {
    if (!p.base) return { error: `Paste the full ${p.label} URL` };
    const user = v.replace(/^@/, '');
    if (!/^[\w.-]{1,100}$/.test(user)) return { error: 'That username has characters a URL cannot hold' };
    return { url: p.base + user };
  }

  let u;
  try { u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`); } catch (_) { return { error: 'Not a valid URL' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'Only http(s) links' };
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (p.hosts && !hostMatches(host, p.hosts)) return { error: `That isn't a ${p.label} link` };
  u.protocol = 'https:';
  return { url: u.toString().replace(/\/$/, '') };
}

/** The part a recruiter recognises: "github.com/jane" rather than the whole URL. */
function displayUrl(url) {
  if (url.startsWith('mailto:')) return url.slice(7);
  if (url.startsWith('tel:')) return url.slice(4);
  return url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
}

// What the client needs to draw the picker; hosts/base stay server-side detail.
const clientPlatforms = () => PLATFORMS.map(({ id, label, icon, group, base }) => ({
  id, label, icon, group, private: BY_ID.get(id).private === true, acceptsUsername: !!base,
}));

module.exports = { PLATFORMS, platform: (id) => BY_ID.get(id), normalizeLink, displayUrl, clientPlatforms };
