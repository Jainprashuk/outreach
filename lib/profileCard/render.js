// The public card page, rendered on the server: one small HTML document with
// inline CSS and no app bundle, so it opens fast from an email on a phone.
// Everything user-supplied goes through e() — the card is attacker-reachable
// input shown on our origin.

const { escapeHtml: e } = require('../emailLayout');
const { platform } = require('./platforms');
const { visibleLinks, linkLabel, photoSrc } = require('./core');
const { displayUrl } = require('./platforms');
const { freshStats } = require('./stats');

const fmtN = (n) => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));

/** The live-stats tiles: only fresh numbers, only for platforms the card shows. */
function statsHtml(card) {
  const show = card.showStats || {};
  const s = freshStats(card.stats);
  const linkFor = (p) => (card.links || []).find(l => l.platform === p && !l.hidden);
  const tiles = [];
  if (s.github && show.github !== false && linkFor('github')) {
    const g = s.github;
    tiles.push(`<div class="stat"><div class="sh"><i class="ti ti-brand-github"></i>GitHub</div>
      <div class="sn">${fmtN(g.repos)} <small>repos</small> · ${fmtN(g.followers)} <small>followers</small>${g.stars ? ` · ${fmtN(g.stars)} <small>stars</small>` : ''}</div>
      ${(g.languages || []).length ? `<div class="chips l">${g.languages.map(x => `<span class="chip sm">${e(x)}</span>`).join('')}</div>` : ''}</div>`);
  }
  if (s.leetcode && show.leetcode !== false && linkFor('leetcode') && s.leetcode.total) {
    const l = s.leetcode;
    const seg = (n, c) => (l.total ? `<b style="flex:${n};background:${c}"></b>` : '');
    tiles.push(`<div class="stat"><div class="sh"><i class="ti ti-code"></i>LeetCode</div>
      <div class="sn">${fmtN(l.total)} <small>solved</small>${l.rating ? ` · ${l.rating} <small>contest rating</small>` : ''}</div>
      <div class="lcbar" role="img" aria-label="Easy ${l.easy}, medium ${l.medium}, hard ${l.hard}">${seg(l.easy, '#16a34a')}${seg(l.medium, '#d97706')}${seg(l.hard, '#dc2626')}</div>
      <div class="lcl"><span>Easy ${l.easy}</span><span>Medium ${l.medium}</span><span>Hard ${l.hard}</span></div></div>`);
  }
  if (s.codeforces && show.codeforces !== false && linkFor('codeforces') && s.codeforces.rating) {
    const c = s.codeforces;
    tiles.push(`<div class="stat"><div class="sh"><i class="ti ti-chart-bar"></i>Codeforces</div>
      <div class="sn">${c.rating} <small>rating</small>${c.maxRating && c.maxRating !== c.rating ? ` · ${c.maxRating} <small>max</small>` : ''}</div>
      ${c.rank ? `<div class="lcl" style="text-transform:capitalize">${e(c.rank)}</div>` : ''}</div>`);
  }
  return tiles.length ? `<h2>Stats</h2><div class="stats">${tiles.join('')}</div>` : '';
}

const THEMES = {
  clean: { bg: '#f4f5f7', card: '#ffffff', ink: '#111827', body: '#374151', muted: '#6b7280', line: '#e5e7eb', chip: '#f3f4f6',
    dbg: '#0b0d12', dcard: '#151821', dink: '#f3f4f6', dbody: '#d1d5db', dmuted: '#9ca3af', dline: '#262a35', dchip: '#1f2330' },
  ink: { bg: '#0b0d12', card: '#151821', ink: '#f3f4f6', body: '#d1d5db', muted: '#9ca3af', line: '#262a35', chip: '#1f2330' },
  warm: { bg: '#f7f3ee', card: '#fffdf9', ink: '#2a211b', body: '#4a3f37', muted: '#857669', line: '#eadfd3', chip: '#f2e9df',
    dbg: '#16120f', dcard: '#211b17', dink: '#f5ece3', dbody: '#d9ccbf', dmuted: '#a3907f', dline: '#352c25', dchip: '#2b241f' },
  mono: { bg: '#ffffff', card: '#ffffff', ink: '#000000', body: '#222222', muted: '#666666', line: '#dddddd', chip: '#f2f2f2',
    dbg: '#000000', dcard: '#000000', dink: '#ffffff', dbody: '#dddddd', dmuted: '#999999', dline: '#333333', dchip: '#1a1a1a' },
};

const NOTICE = { immediate: 'Can join immediately', 15: '15-day notice', 30: '30-day notice', 60: '60-day notice', 90: '90-day notice', serving: 'Serving notice' };
const MODES = { remote: 'Remote', hybrid: 'Hybrid', onsite: 'On-site' };

/** Notice period, work mode, relocation and locations as small chips. Not shown when "not looking". */
function prefsHtml(card) {
  if (card.status === 'closed') return '';
  const j = card.jobPrefs || {};
  const chips = [];
  if (NOTICE[j.notice]) chips.push(['ti-clock', NOTICE[j.notice]]);
  if ((j.workModes || []).length) chips.push(['ti-building-community', j.workModes.map(m => MODES[m]).filter(Boolean).join(' / ')]);
  if ((j.locations || []).length) chips.push(['ti-map-pin', j.locations.join(', ')]);
  if (j.relocate === 'yes') chips.push(['ti-plane', 'Open to relocation']);
  if (j.relocate === 'no') chips.push(['ti-home', 'Not relocating']);
  return chips.length
    ? `<div class="prefs">${chips.map(([i, t]) => `<span class="pref"><i class="ti ${i}"></i>${e(t)}</span>`).join('')}</div>`
    : '';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtMonth = (ym) => (/^\d{4}-\d{2}$/.test(ym || '') ? `${MONTHS[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}` : /^\d{4}$/.test(ym || '') ? ym : '');
/** "2 yrs 3 mos" between two YYYY-MM months, counting both ends; '' when unknown
 *  or when either end is a bare year (no false precision). */
function span(start, end) {
  if (!/^\d{4}-\d{2}$/.test(start || '')) return '';
  if (end && !/^\d{4}-\d{2}$/.test(end)) return '';
  const now = new Date();
  const [ey, em] = /^\d{4}-\d{2}$/.test(end || '') ? end.split('-').map(Number) : [now.getFullYear(), now.getMonth() + 1];
  const [sy, sm] = start.split('-').map(Number);
  const months = (ey - sy) * 12 + (em - sm) + 1;
  if (months <= 0) return '';
  const y = Math.floor(months / 12), m = months % 12;
  return [y ? `${y} yr${y > 1 ? 's' : ''}` : '', m ? `${m} mo${m > 1 ? 's' : ''}` : ''].filter(Boolean).join(' ');
}

function experienceHtml(card) {
  const items = (card.experience || []).filter(x => x.role || x.company);
  if (!items.length) return '';
  return `<h2>Experience</h2><div class="exp">${items.map(x => {
    const dates = x.start && x.end === x.start
      ? fmtMonth(x.start)                                   // a single month or year
      : [fmtMonth(x.start), x.start ? (x.end ? fmtMonth(x.end) : 'Present') : ''].filter(Boolean).join(' – ');
    const len = span(x.start, x.end);
    return `<div class="xp${x.start && !x.end ? ' now' : ''}">
      <div class="xr">${e(x.role || x.company)}</div>
      ${x.role && x.company ? `<div class="xc">${e(x.company)}${x.location ? ` · ${e(x.location)}` : ''}</div>` : ''}
      ${dates ? `<div class="xd">${dates}${len ? ` · ${len}` : ''}</div>` : ''}
      ${x.highlights ? `<div class="xh">${e(x.highlights)}</div>` : ''}
    </div>`;
  }).join('')}</div>`;
}

const STATUS = {
  open: { text: 'Open to work', color: '#15803d' },
  casual: { text: 'Open to the right role', color: '#b45309' },
  closed: { text: 'Not looking right now', color: '#6b7280' },
};

const safeColor = (c) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : '#4f46e5');
const initials = (n) => String(n || '?').split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase();

function vars(t, dark) {
  const k = (n) => (dark && t[`d${n}`]) || t[n];
  return `--bg:${k('bg')};--card:${k('card')};--ink:${k('ink')};--body:${k('body')};--muted:${k('muted')};--line:${k('line')};--chip:${k('chip')};`;
}

/**
 * @param {object} card     ProfileCard (lean)
 * @param {object} opts     { url, hasResume, preview }
 */
/**
 * trackQuery: when set (the public routes), links go through /u/<handle>/go/<id>
 * so clicks are counted, carrying the visit's ?r=&s= on. The editor preview
 * leaves it unset and links point straight at their targets.
 */
function renderCardPage(card, { url, hasResume, preview = false, embed = false, trackQuery = null, photo = null }) {
  const t = THEMES[card.theme && card.theme.preset] || THEMES.clean;
  const accent = safeColor(card.theme && card.theme.accent);
  const links = visibleLinks(card);
  const featured = links.filter(l => l.featured);
  const rest = links.filter(l => !l.featured);
  const status = STATUS[card.status];
  const title = card.name ? `${card.name}${card.headline ? ` — ${card.headline}` : ''}` : 'Profile';
  const description = card.bio || card.headline || `${card.name || 'Profile'}: links and work`;

  // Contact details are written into the page by script, from base64, so a scraper
  // reading the HTML doesn't harvest the address.
  const linkHref = (l) => {
    const p = platform(l.platform) || {};
    if (p.private) return `#" data-h="${Buffer.from(l.url).toString('base64')}`;
    if (trackQuery !== null && l.id) return e(`${url}/go/${l.id}${trackQuery}`);
    return e(l.url);
  };
  // Contact rows show no address in the markup (see linkHref); the label says enough.
  const linkText = (l) => ((platform(l.platform) || {}).private ? '' : displayUrl(l.url));
  const icon = (l) => (platform(l.platform) || {}).icon || 'ti-link';
  const ext = (l) => ((platform(l.platform) || {}).private ? '' : ' target="_blank" rel="noopener me"');

  const featuredHtml = featured.map(l => `
      <a class="btn" href="${linkHref(l)}"${ext(l)}><i class="ti ${e(icon(l))}"></i>${e(linkLabel(l))}</a>`).join('');
  const restHtml = rest.map(l => `
      <a class="row" href="${linkHref(l)}"${ext(l)}>
        <i class="ti ${e(icon(l))}"></i>
        <span class="rl">${e(linkLabel(l))}</span>
        ${linkText(l) ? `<span class="ru">${e(linkText(l))}</span>` : ''}
        <i class="ti ti-arrow-up-right go"></i>
      </a>`).join('');

  const projects = (card.projects || []).filter(p => p.title).map(p => `
      <${p.url ? `a href="${e(p.url)}" target="_blank" rel="noopener"` : 'div'} class="proj">
        <div class="pt">${e(p.title)}${p.url ? ' <i class="ti ti-arrow-up-right"></i>' : ''}</div>
        ${p.blurb ? `<div class="pb">${e(p.blurb)}</div>` : ''}
        ${(p.tags || []).length ? `<div class="chips">${p.tags.map(x => `<span class="chip sm">${e(x)}</span>`).join('')}</div>` : ''}
      </${p.url ? 'a' : 'div'}>`).join('');

  // `photo` overrides (the editor preview inlines the uploaded image as a data URL).
  const src = photo || photoSrc(card);
  const photoHtml = src
    ? `<img class="av" src="${e(src)}" alt="" referrerpolicy="no-referrer">`
    : `<div class="av ph">${e(initials(card.name))}</div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e(title)}</title>
<meta name="description" content="${e(description)}">
${card.indexable && !preview ? '' : '<meta name="robots" content="noindex,nofollow">'}
<meta property="og:type" content="profile">
<meta property="og:title" content="${e(title)}">
<meta property="og:description" content="${e(description)}">
<meta property="og:url" content="${e(url)}">
<meta property="og:image" content="${e(url)}/og.png${card.updatedAt ? `?v=${new Date(card.updatedAt).getTime()}` : ''}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@3.19.0/dist/tabler-icons.min.css">
<style>
:root{${vars(t, false)}--accent:${accent};color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{${vars(t, true)}}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--body);font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,Helvetica,Arial,sans-serif}
.wrap{max-width:560px;margin:0 auto;padding:32px 16px 48px}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:28px 22px}
.top{display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px}
.av{width:96px;height:96px;border-radius:50%;object-fit:cover;border:3px solid var(--card);box-shadow:0 0 0 2px var(--accent)}
.ph{display:flex;align-items:center;justify-content:center;background:var(--chip);color:var(--accent);font-size:32px;font-weight:700}
h1{margin:10px 0 0;font-size:24px;line-height:1.2;color:var(--ink);letter-spacing:-.01em}
.hl{font-size:15px;color:var(--body)}
.loc{font-size:13px;color:var(--muted);display:flex;align-items:center;gap:4px}
.st{display:inline-flex;align-items:center;gap:6px;margin-top:6px;padding:4px 10px;border-radius:999px;background:var(--chip);font-size:12.5px;font-weight:600;color:var(--ink)}
.st b{width:8px;height:8px;border-radius:50%}
.stn{font-size:12.5px;color:var(--muted)}
.prefs{display:flex;flex-wrap:wrap;gap:6px;justify-content:center;margin-top:6px}
.pref{display:inline-flex;align-items:center;gap:4px;font-size:12.5px;color:var(--body);padding:3px 9px;border:1px solid var(--line);border-radius:999px}
.pref .ti{font-size:13px;color:var(--accent)}
.exp{position:relative;margin-left:6px;padding-left:18px;border-left:2px solid var(--line)}
.xp{position:relative;padding:0 0 16px}
.xp:last-child{padding-bottom:2px}
.xp::before{content:'';position:absolute;left:-24px;top:5px;width:10px;height:10px;border-radius:50%;background:var(--card);border:2px solid var(--line)}
.xp.now::before{border-color:var(--accent);background:var(--accent)}
.xr{font-weight:600;color:var(--ink)}
.xc{font-size:13.5px;color:var(--body)}
.xd{font-size:12.5px;color:var(--muted);margin-top:1px}
.xh{font-size:13.5px;margin-top:4px;color:var(--body)}
.bio{margin:18px 0 0;text-align:center;color:var(--body)}
.chips{display:flex;flex-wrap:wrap;gap:6px;justify-content:center}
.chip{padding:4px 10px;border-radius:999px;background:var(--chip);color:var(--ink);font-size:12.5px}
.chip.sm{padding:2px 8px;font-size:11.5px}
.sk{margin-top:16px}
.btns{display:grid;gap:10px;margin-top:22px}
.btn{display:flex;align-items:center;justify-content:center;gap:8px;padding:12px 14px;border-radius:12px;background:var(--accent);color:#fff;font-weight:600;text-decoration:none}
.btn .ti{font-size:18px}
.rows{margin-top:18px;border:1px solid var(--line);border-radius:12px;overflow:hidden}
.row{display:flex;align-items:center;gap:10px;padding:12px 14px;color:var(--ink);text-decoration:none;border-top:1px solid var(--line);min-width:0}
.row:first-child{border-top:0}
.row:hover{background:var(--chip)}
.row>.ti{font-size:19px;color:var(--accent);flex-shrink:0}
.rl{font-weight:600;flex-shrink:0}
.ru{color:var(--muted);font-size:13px;margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.go{color:var(--muted);font-size:15px;flex-shrink:0}
h2{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:26px 0 10px}
.proj{display:block;padding:12px 14px;border:1px solid var(--line);border-radius:12px;margin-bottom:8px;color:var(--body);text-decoration:none}
.proj .chips{justify-content:flex-start;margin-top:8px}
.pt{font-weight:600;color:var(--ink)}
.pb{font-size:13.5px;margin-top:2px}
.foot{text-align:center;font-size:12px;color:var(--muted);margin-top:18px}
.foot a{color:var(--muted)}
.stats{display:grid;gap:8px}
.stat{padding:12px 14px;border:1px solid var(--line);border-radius:12px}
.sh{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
.sh .ti{font-size:15px;color:var(--accent)}
.sn{margin-top:4px;font-size:17px;font-weight:700;color:var(--ink);font-variant-numeric:tabular-nums}
.sn small{font-size:12.5px;font-weight:500;color:var(--muted)}
.chips.l{justify-content:flex-start;margin-top:8px}
.lcbar{display:flex;gap:2px;height:6px;border-radius:3px;overflow:hidden;margin-top:8px}
.lcbar b{display:block;min-width:2px}
.lcl{display:flex;gap:12px;font-size:12px;color:var(--muted);margin-top:4px}
.pv{background:#fef3c7;color:#92400e;text-align:center;font-size:13px;padding:8px}
.share{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:16px}
.sb{display:inline-flex;align-items:center;gap:6px;padding:8px 12px;border-radius:999px;border:1px solid var(--line);background:var(--card);color:var(--ink);font:inherit;font-size:13px;cursor:pointer;text-decoration:none}
.sb:hover{background:var(--chip)}
.embed body,body.embed{background:transparent}
body.embed .wrap{padding:0}
body.embed .card{border-radius:16px}
</style>
</head>
<body${embed ? ' class="embed"' : ''}>
${preview ? '<div class="pv">Preview — this card is not published yet. Only you can see it.</div>' : ''}
<main class="wrap">
  <div class="card">
    <div class="top">
      ${photoHtml}
      <h1>${e(card.name || 'Your name')}</h1>
      ${card.headline ? `<div class="hl">${e(card.headline)}</div>` : ''}
      ${card.location ? `<div class="loc"><i class="ti ti-map-pin"></i>${e(card.location)}</div>` : ''}
      ${status ? `<div class="st"><b style="background:${status.color}"></b>${status.text}</div>` : ''}
      ${prefsHtml(card)}
      ${status && card.statusNote ? `<div class="stn">${e(card.statusNote)}</div>` : ''}
    </div>
    ${card.bio ? `<p class="bio">${e(card.bio)}</p>` : ''}
    ${(card.skills || []).length ? `<div class="chips sk">${card.skills.map(s => `<span class="chip">${e(s)}</span>`).join('')}</div>` : ''}
    ${featuredHtml || hasResume ? `<div class="btns">${featuredHtml}${hasResume ? `
      <a class="btn" href="${e(`${url}/resume${trackQuery || ''}`)}"><i class="ti ti-file-download"></i>Download resume</a>` : ''}</div>` : ''}
    ${restHtml ? `<div class="rows">${restHtml}</div>` : ''}
    ${experienceHtml(card)}
    ${statsHtml(card)}
    ${projects ? `<h2>Projects</h2>${projects}` : ''}
  </div>
  ${embed ? '' : `<div class="share">
    <button class="sb" type="button" id="sh"><i class="ti ti-share"></i>Share</button>
    <button class="sb" type="button" id="cp"><i class="ti ti-copy"></i><span>Copy link</span></button>
    <a class="sb" href="${e(`${url}/vcard${trackQuery || ''}`)}"><i class="ti ti-address-book"></i>Save contact</a>
  </div>
  <div class="foot">Made with Outreach</div>`}
</main>
<script>
document.querySelectorAll('[data-h]').forEach(function(a){a.href=atob(a.getAttribute('data-h'))});
(function(){
  var u=${JSON.stringify(url).replace(/</g, '\\u003c')}, t=document.title;
  var cp=document.getElementById('cp'), sh=document.getElementById('sh');
  if(cp)cp.onclick=function(){navigator.clipboard.writeText(u).then(function(){cp.lastChild.textContent='Copied';setTimeout(function(){cp.lastChild.textContent='Copy link'},1600)})};
  if(sh){if(navigator.share)sh.onclick=function(){navigator.share({title:t,url:u}).catch(function(){})};else sh.remove();}
})();
</script>
</body>
</html>`;
}

function notFoundPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Card not found</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f5f7;color:#374151;font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif;padding:16px;text-align:center}
@media (prefers-color-scheme:dark){body{background:#0b0d12;color:#d1d5db}}</style></head>
<body><div><h1 style="font-size:20px;margin:0 0 6px">This card isn't available</h1><div>The link may be mistyped, or its owner has taken it down.</div></div></body></html>`;
}

module.exports = { renderCardPage, notFoundPage, THEMES: Object.keys(THEMES) };
