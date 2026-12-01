// Who opened a profile card, and what they did there.
//
//   makeRef / readRef   the ?r= tag that ties a visit to one contact. It is the
//                       contact id plus an HMAC, so it needs no storage and
//                       cannot be edited into another contact.
//   tagCardLinks        adds ?r=&s=email to every card link in an outgoing email,
//                       at SEND time (inngest-fns.js, routes/replies.js), so the
//                       browser-rendered and server-rendered paths both get it.
//   record              writes one CardEvent. Never throws and is not awaited by
//                       the page: tracking must never slow down or break a visit.
//
// The hard part is that most "opens" of a link in a recruiter's inbox are not
// people: corporate mail scanners (Mimecast, Proofpoint, Microsoft Safe Links)
// fetch every link in an incoming email within seconds, often with a browser
// user agent. classify() catches them by user agent and by timing; they are
// stored as isBot, excluded from counts, and never raise a notification.

const crypto = require('crypto');
const mongoose = require('mongoose');
const CardEvent = require('../../models/CardEvent');
const Contact = require('../../models/Contact');
const { notify } = require('../notify');
const { resolveSession } = require('../session');
const { origin } = require('./core');

const secret = () => {
  const base = process.env.CARD_REF_SECRET || process.env.CREDENTIAL_KEY || process.env.AUTH_SECRET || '';
  return crypto.createHash('sha256').update(`profile-card-ref:${base}`).digest();
};
const mac = (buf) => crypto.createHmac('sha256', secret()).update(buf).digest().subarray(0, 8).toString('base64url');

/** 16 chars of contact id + 11 of signature. */
function makeRef(contactId) {
  const hex = String(contactId || '');
  if (!/^[a-f0-9]{24}$/i.test(hex)) return null;
  const id = Buffer.from(hex, 'hex');
  return `${id.toString('base64url')}${mac(id)}`;
}

/** The contact id the ref names, or null. Constant-time on the signature. */
function readRef(ref) {
  if (typeof ref !== 'string' || ref.length !== 27) return null;
  let id;
  try { id = Buffer.from(ref.slice(0, 16), 'base64url'); } catch (_) { return null; }
  if (id.length !== 12) return null;
  const want = Buffer.from(mac(id));
  const got = Buffer.from(ref.slice(16));
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  return id.toString('hex');
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Tag every link to a card on this server inside an outgoing email body. Links
 * that already carry r= are left alone. Any card is tagged, not only the
 * sender's: record() only credits a contact that belongs to the card's owner.
 */
function tagCardLinks(text, contactId) {
  const ref = makeRef(contactId);
  if (!ref || typeof text !== 'string' || !text.includes('/u/')) return text;
  const re = new RegExp(`${escapeRe(origin())}/u/[a-z0-9-]{3,30}(?:/[a-z0-9-]+)?(\\?[^\\s)\\]<>"']*)?`, 'g');
  return text.replace(re, (m, query) => {
    if (query && /[?&]r=/.test(query)) return m;
    const extra = `r=${ref}${query && /[?&]s=/.test(query) ? '' : '&s=email'}`;
    return query ? `${m}&${extra}` : `${m}?${extra}`;
  });
}

// ── Where the visit came from ──────────────────────────────────────────────
const SOURCES = new Set(['email', 'qr', 'linkedin', 'whatsapp', 'x', 'github', 'signature', 'embed', 'direct']);
const REFERRERS = [
  [/(^|\.)linkedin\.com$|^lnkd\.in$/, 'linkedin'],
  [/(^|\.)whatsapp\.(com|net)$|^wa\.me$/, 'whatsapp'],
  [/(^|\.)(x|twitter)\.com$|^t\.co$/, 'x'],
  [/(^|\.)github\.com$/, 'github'],
  [/(^|\.)(mail\.google|outlook\.(live|office)|mail\.yahoo)\.com$/, 'email'],
];
function sourceOf(req) {
  const s = String((req.query && req.query.s) || '').toLowerCase();
  if (SOURCES.has(s)) return s;
  try {
    const host = new URL(req.get('referer') || '').hostname.toLowerCase();
    for (const [re, name] of REFERRERS) if (re.test(host)) return name;
    if (host && host !== new URL(origin()).hostname) return 'other';
  } catch (_) { /* no or bad referer */ }
  return 'direct';
}

// ── Bots and mail scanners ─────────────────────────────────────────────────
const BOT_UA = /bot\b|bot\/|crawler|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|discord|skype|embedly|quora link|pinterest|vkshare|w3c_validator|curl|wget|python|go-http|java\/|okhttp|axios|node-fetch|undici|libwww|httpclient|headless|phantom|lighthouse|mimecast|proofpoint|barracuda|safelinks|safe links|microsoft office|ms-office|msoffice|outlook-ios|ironport|symantec|messagelabs|zscaler|forcepoint|trendmicro|sophos|fireeye|mailguard|checkpoint|cloudmark|scanner/i;
// A tagged link opened this soon after the email went out is a scanner, not a
// person who received, opened and read it.
const SCANNER_WINDOW_MS = 30 * 1000;

function classify(req, contact) {
  const ua = String(req.get('user-agent') || '');
  if (req.method === 'HEAD') return 'head-request';
  if (!ua) return 'no-user-agent';
  if (BOT_UA.test(ua)) return 'bot-user-agent';
  if (contact && contact.lastOutboundAt && Date.now() - new Date(contact.lastOutboundAt).getTime() < SCANNER_WINDOW_MS) return 'too-soon-after-send';
  return null;
}

// Behind the Cloudflare tunnel the visitor is in CF-Connecting-IP; the socket is the tunnel.
const clientIp = (req) => String(req.get('cf-connecting-ip') || String(req.get('x-forwarded-for') || '').split(',')[0] || (req.socket && req.socket.remoteAddress) || '').trim();
const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);
const visitorHash = (req) => crypto.createHmac('sha256', secret())
  .update(`${dayKey()}|${clientIp(req)}|${req.get('user-agent') || ''}`).digest('hex').slice(0, 16);

// A courtesy cap per IP so one script can't fill the collection: 40 events a minute.
const buckets = new Map();
function overLimit(ip) {
  const now = Date.now();
  const b = buckets.get(ip);
  if (!b || b.reset < now) {
    if (buckets.size > 10000) buckets.clear();
    buckets.set(ip, { n: 1, reset: now + 60000 });
    return false;
  }
  b.n += 1;
  return b.n > 40;
}

/**
 * Record one event for a public card. Resolves when written (tests await it);
 * the routes fire it and move on.
 * @param {object} card  lean ProfileCard (needs _id-free fields userId, handle)
 */
async function record(card, req, type, { linkId = null, variant = null } = {}) {
  try {
    if (overLimit(clientIp(req))) return null;

    // The owner looking at their own card is not a visit.
    const session = await resolveSession(req).catch(() => null);
    if (session && String(session.userId) === String(card.userId)) return null;

    let contact = null;
    const contactId = readRef(req.query && req.query.r);
    if (contactId) {
      contact = await Contact.findOne(
        { _id: contactId, userId: card.userId },
        { name: 1, company: 1, lastOutboundAt: 1, cardViews: 1 },
      ).lean();
    }
    const botReason = classify(req, contact);
    const event = await CardEvent.create({
      userId: card.userId, type, linkId,
      variant: variantOf(card, req, variant),
      contactId: contact ? contact._id : null,
      source: sourceOf(req),
      isBot: !!botReason, botReason,
      visitorHash: visitorHash(req),
    });

    if (contact && !botReason && type === 'view') {
      await Contact.updateOne({ _id: contact._id }, { $inc: { cardViews: 1 }, $set: { cardViewedAt: new Date() } });
      const who = contact.company ? `Someone at ${contact.company}` : contact.name || 'A recruiter';
      // Once per contact per day, however many times they reload.
      notify(card.userId, {
        type: 'card.viewed',
        title: `${who} opened your profile card`,
        body: `${contact.name || 'They'}${contact.company ? ` (${contact.company})` : ''} opened the card link from your email.`,
        link: '/profile-card',
        dedupeKey: `card.viewed:${contact._id}:${dayKey()}`,
        meta: { contactId: String(contact._id) },
      });
    }
    return event;
  } catch (err) {
    console.error('[profile-card] tracking failed:', err.message);
    return null;
  }
}

// The card version a request is about: given by the route, or carried on as ?v=.
function variantOf(card, req, given) {
  const slug = given || (req.query && req.query.v);
  return slug && (card.variants || []).some(v => v.slug === slug) ? slug : null;
}

/** The r/s/v query a page passes on to its own click links, so clicks keep the attribution. */
function carryQuery(req, variant = null) {
  const q = new URLSearchParams();
  if (variant) q.set('v', variant);
  if (readRef(req.query && req.query.r)) q.set('r', req.query.r);
  const s = sourceOf(req);
  if (s !== 'direct') q.set('s', s);
  const str = q.toString();
  return str ? `?${str}` : '';
}

/**
 * The Analytics numbers for one owner over the last `days`.
 */
async function analytics(userId, days = 30) {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const since = new Date(Date.now() - days * 86400000);
  const match = { userId: uid, at: { $gte: since } };
  const human = { ...match, isBot: false };
  const [totals, uniques, daily, clicks, sources, recruiters, bots, versions] = await Promise.all([
    CardEvent.aggregate([{ $match: human }, { $group: { _id: '$type', n: { $sum: 1 } } }]),
    CardEvent.aggregate([{ $match: { ...human, type: 'view' } }, { $group: { _id: { d: { $dateToString: { format: '%Y-%m-%d', date: '$at' } }, v: '$visitorHash' } } }, { $count: 'n' }]),
    CardEvent.aggregate([{ $match: { ...human, type: 'view' } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$at', timezone: 'Asia/Kolkata' } }, n: { $sum: 1 } } }]),
    CardEvent.aggregate([{ $match: { ...human, type: 'click' } }, { $group: { _id: '$linkId', n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
    CardEvent.aggregate([{ $match: { ...human, type: 'view' } }, { $group: { _id: '$source', n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
    CardEvent.aggregate([
      { $match: { ...human, contactId: { $ne: null } } },
      { $group: { _id: '$contactId', views: { $sum: { $cond: [{ $eq: ['$type', 'view'] }, 1, 0] } }, actions: { $sum: { $cond: [{ $eq: ['$type', 'view'] }, 0, 1] } }, last: { $max: '$at' } } },
      { $sort: { last: -1 } }, { $limit: 25 },
      { $lookup: { from: 'contacts', localField: '_id', foreignField: '_id', as: 'c', pipeline: [{ $project: { name: 1, company: 1, email: 1 } }] } },
    ]),
    CardEvent.countDocuments({ ...match, isBot: true }),
    CardEvent.aggregate([{ $match: { ...human, type: 'view' } }, { $group: { _id: '$variant', n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
  ]);

  const byType = Object.fromEntries(totals.map(t => [t._id, t.n]));
  // Every day in the window, zero-filled, oldest first (IST, like the rest of the app).
  const counts = new Map(daily.map(d => [d._id, d.n]));
  const series = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    series.push({ date: d, views: counts.get(d) || 0 });
  }
  return {
    days,
    views: byType.view || 0,
    uniqueVisitors: (uniques[0] && uniques[0].n) || 0,
    clicks: byType.click || 0,
    resumeDownloads: byType.resume || 0,
    vcardDownloads: byType.vcard || 0,
    botsFiltered: bots,
    series,
    clicksByLink: clicks.map(c => ({ linkId: c._id, n: c.n })),
    sources: sources.map(s => ({ source: s._id, n: s.n })),
    versions: versions.map(v => ({ variant: v._id || null, n: v.n })),
    recruiters: recruiters.map(r => ({
      contactId: String(r._id),
      name: (r.c[0] && r.c[0].name) || 'Deleted contact',
      company: (r.c[0] && r.c[0].company) || '',
      views: r.views, actions: r.actions, last: r.last,
    })),
  };
}

module.exports = { makeRef, readRef, tagCardLinks, record, carryQuery, analytics, classify, sourceOf };
