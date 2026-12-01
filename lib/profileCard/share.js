// The sharing kit for a profile card: the link-preview image, QR code, vCard,
// README badge and email signature. All pure builders over a lean card, except
// ogPng, which may fetch the card's photo.

const path = require('path');
const dns = require('dns').promises;
const net = require('net');
const QRCode = require('qrcode');
const { escapeHtml: e } = require('../emailLayout');
const { platform, displayUrl } = require('./platforms');
const { visibleLinks, linkLabel, cardUrl, photoSrc } = require('./core');

const isPrivate = (l) => !!(platform(l.platform) || {}).private;
const safeColor = (c) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : '#4f46e5');
const initials = (n) => String(n || '?').split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase();
const clip = (s, n) => { const t = String(s || '').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };

// ── QR ─────────────────────────────────────────────────────────────────────
// ?s=qr marks where the visit came from, for the tracking phase.
const qrTarget = (card) => `${cardUrl(card.handle)}?s=qr`;
const qrSvg = (card) => QRCode.toString(qrTarget(card), { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
const qrPng = (card) => QRCode.toBuffer(qrTarget(card), { type: 'png', margin: 2, width: 1024, errorCorrectionLevel: 'M' });

// ── vCard 3.0 ──────────────────────────────────────────────────────────────
const vEsc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');
// RFC 6350 asks for lines folded at 75 octets; phones cope without, but some desktop clients don't.
const fold = (line) => {
  const out = [];
  let rest = line;
  while (Buffer.byteLength(rest) > 75) {
    let cut = 75;
    while (Buffer.byteLength(rest.slice(0, cut)) > 75) cut--;
    out.push(rest.slice(0, cut));
    rest = ` ${rest.slice(cut)}`;
  }
  out.push(rest);
  return out.join('\r\n');
};

function vcard(card) {
  const name = String(card.name || card.handle).trim();
  const parts = name.split(/\s+/);
  const last = parts.length > 1 ? parts.pop() : '';
  const lines = [
    'BEGIN:VCARD', 'VERSION:3.0',
    `FN:${vEsc(name)}`,
    `N:${vEsc(last)};${vEsc(parts.join(' '))};;;`,
  ];
  if (card.headline) lines.push(`TITLE:${vEsc(card.headline)}`);
  const current = (card.experience || []).find(x => x.company && !x.end);
  if (current) lines.push(`ORG:${vEsc(current.company)}`);
  if (card.location) lines.push(`ADR;TYPE=HOME:;;;${vEsc(card.location)};;;`);
  const photo = photoSrc(card);
  if (photo) lines.push(`PHOTO;VALUE=URI:${photo}`);
  let item = 0;
  for (const l of visibleLinks(card)) {
    if (l.platform === 'email') lines.push(`EMAIL;TYPE=INTERNET:${vEsc(l.url.replace(/^mailto:/, ''))}`);
    else if (l.platform === 'phone') lines.push(`TEL;TYPE=CELL:${vEsc(l.url.replace(/^tel:/, ''))}`);
    else {
      item += 1;
      lines.push(`item${item}.URL:${l.url}`, `item${item}.X-ABLabel:${vEsc(linkLabel(l))}`);
    }
  }
  item += 1;
  lines.push(`item${item}.URL:${cardUrl(card.handle)}`, `item${item}.X-ABLabel:Profile card`);
  if (card.bio) lines.push(`NOTE:${vEsc(card.bio)}`);
  lines.push('END:VCARD');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

// ── README badge ───────────────────────────────────────────────────────────
// A shields-style badge. Widths are estimated (no font metrics here): ~6.6px a
// character at 11px is close enough for Verdana-ish fonts.
function badgeSvg(card) {
  const left = 'profile card';
  const right = clip(card.name || card.handle, 28);
  const w = (s) => Math.round(s.length * 6.6 + 14);
  const lw = w(left), rw = w(right), total = lw + rw;
  const accent = safeColor(card.theme && card.theme.accent);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${e(left)}: ${e(right)}">
<title>${e(left)}: ${e(right)}</title>
<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>
<clipPath id="r"><rect width="${total}" height="20" rx="3" fill="#fff"/></clipPath>
<g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${rw}" height="20" fill="${accent}"/><rect width="${total}" height="20" fill="url(#s)"/></g>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
<text x="${lw / 2}" y="14">${e(left)}</text><text x="${lw + rw / 2}" y="14">${e(right)}</text></g>
</svg>`;
}

// ── Email signature ────────────────────────────────────────────────────────
// Inline styles and a table, like lib/emailLayout.js, so Gmail keeps the look
// when it's pasted into Settings → Signature.
function signature(card) {
  const url = `${cardUrl(card.handle)}?s=signature`;
  const accent = safeColor(card.theme && card.theme.accent);
  const links = visibleLinks(card).filter(l => !isPrivate(l)).slice(0, 5);
  const linkHtml = links.map(l => `<a href="${e(l.url)}" style="color:${accent};text-decoration:none">${e(linkLabel(l))}</a>`)
    .join('<span style="color:#9ca3af"> &nbsp;|&nbsp; </span>');
  const html = `<table cellpadding="0" cellspacing="0" border="0" style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:13px;line-height:1.5;color:#374151">
<tr><td style="border-left:3px solid ${accent};padding-left:10px">
<div style="font-size:14px;font-weight:700;color:#111827">${e(card.name || '')}</div>
${card.headline ? `<div style="color:#6b7280">${e(card.headline)}</div>` : ''}
${linkHtml ? `<div style="margin-top:4px">${linkHtml}</div>` : ''}
<div style="margin-top:4px"><a href="${e(url)}" style="color:${accent};font-weight:600;text-decoration:none">View my profile card &rarr;</a></div>
</td></tr></table>`;
  const text = [
    card.name, card.headline,
    links.map(l => `${linkLabel(l)}: ${displayUrl(l.url)}`).join(' | '),
    `Profile card: ${url}`,
  ].filter(Boolean).join('\n');
  return { html, text };
}

// ── Link-preview (Open Graph) image ────────────────────────────────────────
let Resvg = null;
const FONT_DIR = path.join(__dirname, '../../assets/fonts');
const FONT_FILES = [path.join(FONT_DIR, 'Inter_400Regular.ttf'), path.join(FONT_DIR, 'Inter_700Bold.ttf')];

// The card's photo, inlined so resvg (which never fetches) can draw it. Best
// effort: a slow or odd photo just means the initials are drawn instead.
//
// The URL is user-supplied and fetched by the server, so every hop (GitHub's
// avatar URL redirects) must resolve to a public address — otherwise a card
// could make the server request something on its own network.
const isPrivateIp = (ip) => {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
};
async function publicHttps(url) {
  let u;
  try { u = new URL(url); } catch (_) { return false; }
  if (u.protocol !== 'https:') return false;
  try {
    const addrs = await dns.lookup(u.hostname, { all: true });
    return addrs.length > 0 && addrs.every(a => !isPrivateIp(a.address));
  } catch (_) { return false; }
}

/**
 * fetch() for a user-supplied URL: https only, every redirect hop re-checked to
 * be a public address. Resolves the final Response, or null when a hop is
 * refused or there are too many. Throws what fetch throws (timeouts, DNS).
 */
async function safeFetch(url, { method = 'GET', timeoutMs = 3000, headers } = {}) {
  let next = url;
  for (let hop = 0; hop < 5; hop++) {
    if (!(await publicHttps(next))) return null;
    const res = await fetch(next, { method, headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    if (res.status < 300 || res.status >= 400) return res;
    const loc = res.headers.get('location');
    try { await res.body?.cancel(); } catch (_) { /* nothing to drain */ }
    if (!loc) return res;
    next = new URL(loc, next).toString();
  }
  return null;
}

async function fetchPhoto(url) {
  try {
    const res = await safeFetch(url);
    if (!res) return null;
    const type = (res.headers.get('content-type') || '').split(';')[0].trim();
    if (!res.ok || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(type)) return null;
    if (Number(res.headers.get('content-length') || 0) > 3 * 1024 * 1024) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 3 * 1024 * 1024 || type === 'image/webp' || type === 'image/gif') return null; // resvg reads png/jpeg only
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch (_) {
    return null;
  }
}

// Real rendered width of a line, measured by resvg with the bundled Inter, so
// text in the link-preview image never runs off the edge or wraps early.
// A few milliseconds each; the finished image is cached per card version.
const measureCache = new Map();
function textWidth(text, size, bold = false) {
  const t = String(text || '');
  if (!t.trim()) return 0;
  const key = `${size}|${bold ? 1 : 0}|${t}`;
  if (measureCache.has(key)) return measureCache.get(key);
  if (!Resvg) Resvg = require('@resvg/resvg-js').Resvg;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="${size * 2}"><text x="0" y="${size * 1.5}" font-family="Inter" font-size="${size}"${bold ? ' font-weight="700"' : ''}>${e(t)}</text></svg>`;
  const box = new Resvg(svg, { font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: 'Inter' } }).getBBox();
  const w = box ? box.width : 0;
  if (measureCache.size > 2000) measureCache.clear();
  measureCache.set(key, w);
  return w;
}
/** The longest prefix that fits `width`, cut at a word boundary, with "…" if anything was dropped. */
function fitLine(text, width, size, bold) {
  const t = String(text || '').trim();
  if (textWidth(t, size, bold) <= width) return t;
  const words = t.split(' ');
  let line = '';
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (textWidth(`${next}…`, size, bold) > width) break;
    line = next;
  }
  return `${(line || t.slice(0, 8)).replace(/[\s·,;:\-–—|]+$/, '')}…`;
}
/** Word-wrap into at most `maxLines` lines; the last one is shortened with "…" if needed. */
function wrapLines(text, width, size, maxLines) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (let i = 0; i < words.length; i++) {
    const next = line ? `${line} ${words[i]}` : words[i];
    if (textWidth(next, size) <= width || !line) { line = next; continue; }
    if (lines.length === maxLines - 1) return [...lines, fitLine([line, ...words.slice(i)].join(' '), width, size)];
    lines.push(line.replace(/\s*[·|]$/, ''));
    line = words[i];
  }
  return line ? [...lines, line] : lines;
}

function ogSvg(card, photoData) {
  const accent = safeColor(card.theme && card.theme.accent);
  const dark = card.theme && card.theme.preset === 'ink';
  const bg = dark ? '#0b0d12' : '#f4f5f7';
  const panel = dark ? '#151821' : '#ffffff';
  const ink = dark ? '#f3f4f6' : '#111827';
  const muted = dark ? '#9ca3af' : '#6b7280';
  // Text column: x 430 to the panel's right edge (1160) less padding.
  const W = 680;
  const rawName = String(card.name || card.handle);
  let nameSize = 64;
  while (nameSize > 48 && textWidth(rawName, nameSize, true) > W) nameSize -= 4;
  const name = fitLine(rawName, W, nameSize, true);
  const headLines = card.headline ? wrapLines(card.headline, W, 32, 2) : [];
  // Whole link names only: the ones that don't fit become "+N more".
  const names = visibleLinks(card).filter(l => !isPrivate(l)).map(linkLabel);
  let labels = '';
  for (let n = names.length; n > 0; n--) {
    const rest = names.length - n;
    const line = [...names.slice(0, n), ...(rest ? [`+${rest} more`] : [])].join('  ·  ');
    if (textWidth(line, 28, true) <= W) { labels = line; break; }
  }
  const host = cardUrl(card.handle).replace(/^https?:\/\//, '');
  const cx = 250, cy = 290, r = 120;
  const avatar = photoData
    ? `<clipPath id="av"><circle cx="${cx}" cy="${cy}" r="${r}"/></clipPath>
       <image href="${photoData}" x="${cx - r}" y="${cy - r}" width="${r * 2}" height="${r * 2}" preserveAspectRatio="xMidYMid slice" clip-path="url(#av)"/>`
    : `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${accent}" fill-opacity="0.12"/>
       <text x="${cx}" y="${cy + 30}" text-anchor="middle" font-family="Inter" font-weight="700" font-size="88" fill="${accent}">${e(initials(card.name || card.handle))}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<rect width="1200" height="630" fill="${bg}"/>
<clipPath id="panel"><rect x="40" y="40" width="1120" height="550" rx="36"/></clipPath>
<rect x="40" y="40" width="1120" height="550" rx="36" fill="${panel}"/>
<rect x="40" y="40" width="14" height="550" fill="${accent}" clip-path="url(#panel)"/>
<circle cx="${cx}" cy="${cy}" r="${r + 8}" fill="none" stroke="${accent}" stroke-width="6"/>
${avatar}
<text x="430" y="${headLines.length > 1 ? 225 : 250}" font-family="Inter" font-weight="700" font-size="${nameSize}" fill="${ink}">${e(name)}</text>
${headLines.map((l, i) => `<text x="430" y="${(headLines.length > 1 ? 285 : 308) + i * 42}" font-family="Inter" font-size="32" fill="${muted}">${e(l)}</text>`).join('\n')}
${labels ? `<text x="430" y="${headLines.length > 1 ? 392 : 376}" font-family="Inter" font-weight="700" font-size="28" fill="${accent}">${e(labels)}</text>` : ''}
<text x="430" y="520" font-family="Inter" font-size="26" fill="${muted}">${e(host)}</text>
</svg>`;
}

// Rendering costs tens of milliseconds and crawlers ask repeatedly; keep the
// last few images, keyed by card version.
const ogCache = new Map();
async function ogPng(card) {
  const key = `${card._id}:${new Date(card.updatedAt || 0).getTime()}:${card.photo && card.photo.at ? new Date(card.photo.at).getTime() : 0}`;
  if (ogCache.has(key)) return ogCache.get(key);
  if (!Resvg) Resvg = require('@resvg/resvg-js').Resvg;
  // An uploaded photo is drawn from its bytes (the caller loads them); a linked one is fetched.
  const uploaded = card.photo && card.photo.data
    ? `data:${card.photo.contentType};base64,${Buffer.from(card.photo.data.buffer || card.photo.data).toString('base64')}`
    : null;
  const svg = ogSvg(card, uploaded || await fetchPhoto(card.photoUrl));
  const png = new Resvg(svg, {
    fitTo: { mode: 'width', value: 1200 },
    font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: 'Inter' },
  }).render().asPng();
  ogCache.set(key, png);
  if (ogCache.size > 50) ogCache.delete(ogCache.keys().next().value);
  return png;
}

/** Ready-to-paste snippets and share URLs for the editor's Share section. */
function shareKit(card) {
  const url = cardUrl(card.handle);
  const name = card.name || card.handle;
  const text = `${name}${card.headline ? ` — ${card.headline}` : ''}`;
  const q = encodeURIComponent;
  const sig = signature(card);
  return {
    url,
    qrSvg: `${url}/qr.svg`,
    qrPng: `${url}/qr.png`,
    vcard: `${url}/vcard`,
    ogImage: `${url}/og.png`,
    embedUrl: `${url}/embed`,
    badge: `[![Profile card](${url}/badge.svg)](${url}?s=github)`,
    iframe: `<iframe src="${url}/embed" title="${e(name)}" width="380" height="560" style="border:0;border-radius:16px" loading="lazy"></iframe>`,
    signatureHtml: sig.html,
    signatureText: sig.text,
    targets: {
      linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${q(`${url}?s=linkedin`)}`,
      whatsapp: `https://wa.me/?text=${q(`${text}\n${url}?s=whatsapp`)}`,
      x: `https://x.com/intent/post?text=${q(text)}&url=${q(`${url}?s=x`)}`,
      email: `mailto:?subject=${q(text)}&body=${q(`${url}?s=email`)}`,
    },
  };
}

module.exports = { publicHttps, safeFetch, qrSvg, qrPng, vcard, badgeSvg, signature, ogPng, ogSvg, shareKit };
