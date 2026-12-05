// The gate between what the AI said and what the palette may offer. Pure: the AI's raw
// text in, either validated intents or { unsupported } out. Anything not in the
// catalog is dropped, never guessed at.
const { ACTIONS, TARGET_FILTERS, PAGES, MAX_INTENTS } = require('./catalog');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_DAYS = 366;
const IST_OFFSET_MS = 330 * 60 * 1000;
const MAX_STRING = 100;

/** The first {...} block in a model's reply, parsed, or null. */
function parseJson(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

// A date the model gave. A bare YYYY-MM-DD means 9am IST that day. Must be in the
// future and within a year, or it's not a date we'll act on.
function toDate(v, now) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const s = v.trim();
  let d;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) d = new Date(Date.parse(`${s}T09:00:00Z`) - IST_OFFSET_MS);
  else d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  if (d.getTime() <= now.getTime()) return null;
  if (d.getTime() - now.getTime() > MAX_FUTURE_DAYS * DAY_MS) return null;
  return d.toISOString();
}

function checkValue(spec, v, now) {
  if (v === undefined || v === null || v === '') return undefined;
  switch (spec.type) {
    case 'enum':   return spec.values.includes(v) ? v : null;
    case 'string': return typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_STRING) : null;
    case 'number': return Number.isFinite(Number(v)) ? Number(v) : null;
    case 'date':   return toDate(v, now);
    default:       return null;
  }
}

/** One intent → a clean copy, or a string saying why it was refused. */
function validateOne(raw, now) {
  if (!raw || typeof raw !== 'object') return 'not an object';
  const action = ACTIONS[raw.action];
  if (!action) return `unknown action ${JSON.stringify(raw.action)}`;

  const args = {};
  for (const [k, spec] of Object.entries(action.args || {})) {
    const v = checkValue(spec, raw.args?.[k], now);
    if (v === null) return `bad ${k}`;
    if (v === undefined) { if (spec.required) return `missing ${k}`; continue; }
    args[k] = v;
  }
  if (raw.action === 'nav.go') args.path = PAGES[args.page];

  const out = { action: raw.action, args };
  if (action.target) {
    const t = raw.target || {};
    if (t.type !== action.target) return `target must be ${action.target}`;
    const spec = TARGET_FILTERS[action.target];
    const filters = {};
    for (const [k, fspec] of Object.entries(spec.filters)) {
      const v = checkValue(fspec, t.filters?.[k], now);
      if (v === null) return `bad filter ${k}`;
      if (v !== undefined) filters[k] = v;
    }
    out.target = { type: action.target, filters, max: action.maxTargets || spec.max };
  }
  if (action.danger) out.danger = action.danger;
  return out;
}

/**
 * @returns {{ intents: object[], explain: string } | { unsupported: true, explain: string }}
 */
function validateIntent(text, { now = new Date() } = {}) {
  const parsed = typeof text === 'string' ? parseJson(text) : text;
  if (!parsed || typeof parsed !== 'object') return { unsupported: true, explain: "Couldn't understand that." };
  const explain = typeof parsed.explain === 'string' ? parsed.explain.slice(0, 300) : '';
  if (parsed.unsupported || !Array.isArray(parsed.intents) || !parsed.intents.length) {
    return { unsupported: true, explain: explain || "That isn't something the palette can do yet." };
  }
  const intents = [];
  const refused = [];
  for (const raw of parsed.intents.slice(0, MAX_INTENTS)) {
    const r = validateOne(raw, now);
    if (typeof r === 'string') refused.push(r); else intents.push(r);
  }
  if (!intents.length) return { unsupported: true, explain: explain || `Couldn't use that (${refused.join('; ')}).` };
  return { intents, explain, ...(refused.length ? { dropped: refused.length } : {}) };
}

module.exports = { validateIntent, parseJson, toDate };
