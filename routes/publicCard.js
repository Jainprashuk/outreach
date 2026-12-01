const express = require('express');
const ProfileCard = require('../models/ProfileCard');
const Settings = require('../models/Settings');
const User = require('../models/User');
const { hasApp } = require('../lib/apps');
const { cardUrl, applyVariant } = require('../lib/profileCard/core');
const { renderCardPage, notFoundPage } = require('../lib/profileCard/render');
const share = require('../lib/profileCard/share');
const track = require('../lib/profileCard/track');
const { platform } = require('../lib/profileCard/platforms');

// The public profile card at /u/<handle>. No session: requireAuth in server.js
// lets /u/ through. Anything an outsider can reach is only what the owner chose
// to publish — an unpublished card, or one whose account is disabled or no
// longer an Outreach account, is a 404 that says nothing about why.
const router = express.Router();

async function loadPublic(handle) {
  const h = String(handle || '').toLowerCase();
  if (!/^[a-z0-9-]{3,30}$/.test(h)) return null;
  // Never the photo bytes here: only /photo and /og.png need them.
  const card = await ProfileCard.findOne({ handle: h, published: true }, { 'photo.data': 0 }).lean();
  if (!card) return null;
  const user = await User.findById(card.userId, { status: 1, apps: 1 }).lean();
  if (!user || user.status === 'disabled' || !hasApp(user)) return null;
  return card;
}

const notFound = (res) => res.status(404).type('html').set('Cache-Control', 'no-store').send(notFoundPage());

router.get('/:handle', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    if (!card) return notFound(res);
    const hasResume = card.showResume && !!(await Settings.exists({ userId: card.userId, resume: { $ne: null } }));
    // Not cached, so every visit reaches the server and is counted.
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Robots-Tag', card.indexable ? 'all' : 'noindex, nofollow');
    res.type('html').send(renderCardPage(card, { url: cardUrl(card.handle), hasResume, trackQuery: track.carryQuery(req) }));
    track.record(card, req, 'view');
  } catch (err) {
    res.status(500).type('text').send('Something went wrong');
  }
});

// The embeddable version (iframe on a portfolio): same card, no page chrome.
// Framing is the point, so no frame restrictions here.
router.get('/:handle/embed', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    if (!card) return notFound(res);
    const hasResume = card.showResume && !!(await Settings.exists({ userId: card.userId, resume: { $ne: null } }));
    if (!req.query.s) req.query.s = 'embed';
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Robots-Tag', 'noindex');
    res.type('html').send(renderCardPage(card, { url: cardUrl(card.handle), hasResume, embed: true, trackQuery: track.carryQuery(req) }));
    track.record(card, req, 'view');
  } catch (err) {
    res.status(500).type('text').send('Something went wrong');
  }
});

// Link-preview image for LinkedIn / WhatsApp / Slack (og:image).
router.get('/:handle/og.png', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    if (!card) return res.status(404).end();
    if (card.photo) card.photo = (await ProfileCard.findById(card._id, { photo: 1 }).lean()).photo;
    const png = await share.ogPng(card);
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('png').send(png);
  } catch (err) {
    console.error('[profile-card] og image failed:', err.message);
    res.status(500).end();
  }
});

// The uploaded photo. Its URL carries ?v=<upload time>, so it can be cached for good.
router.get('/:handle/photo', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    if (!card || !card.photo) return res.status(404).end();
    const { photo } = await ProfileCard.findById(card._id, { photo: 1 }).lean();
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.type(photo.contentType).send(Buffer.from(photo.data.buffer || photo.data));
  } catch (err) {
    res.status(500).end();
  }
});

router.get('/:handle/qr.svg', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    if (!card) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=86400');
    if (req.query.download) res.set('Content-Disposition', `attachment; filename="${card.handle}-qr.svg"`);
    res.type('image/svg+xml').send(await share.qrSvg(card));
  } catch (err) {
    res.status(500).end();
  }
});

router.get('/:handle/qr.png', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    if (!card) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=86400');
    if (req.query.download) res.set('Content-Disposition', `attachment; filename="${card.handle}-qr.png"`);
    res.type('png').send(await share.qrPng(card));
  } catch (err) {
    res.status(500).end();
  }
});

// "Save contact": a vCard of what the card shows.
router.get('/:handle/vcard', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    if (!card) return notFound(res);
    res.set('Cache-Control', 'no-store');
    res.set('Content-Disposition', `attachment; filename="${card.handle}.vcf"`);
    res.type('text/vcard; charset=utf-8').send(share.vcard(card));
    track.record(card, req, 'vcard');
  } catch (err) {
    res.status(500).type('text').send('Something went wrong');
  }
});

// README badge. Short cache: GitHub's image proxy re-fetches on its own schedule anyway.
router.get('/:handle/badge.svg', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    if (!card) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('image/svg+xml').send(share.badgeSvg(card));
  } catch (err) {
    res.status(500).end();
  }
});

// A link on the card: count the click, then send the visitor on. Only links the
// card actually shows can be reached, so this is not an open redirect.
router.get('/:handle/go/:linkId', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    if (!card) return notFound(res);
    const link = (card.links || []).find(l => l.id === req.params.linkId && !l.hidden);
    if (!link || (platform(link.platform) || {}).private) return res.redirect(302, `/u/${card.handle}`);
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    res.redirect(302, link.url);
    track.record(card, req, 'click', { linkId: link.id });
  } catch (err) {
    res.status(500).type('text').send('Something went wrong');
  }
});

router.get('/:handle/resume', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    if (!card || !card.showResume) return notFound(res);
    const s = await Settings.findOne({ userId: card.userId }, { resume: 1 }).lean();
    if (!s || !s.resume) return notFound(res);
    res.set('Content-Type', s.resume.contentType);
    res.set('Content-Disposition', `inline; filename="${String(s.resume.filename).replace(/["\r\n]/g, '')}"`);
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    res.send(s.resume.data.buffer ? Buffer.from(s.resume.data.buffer) : s.resume.data);
    track.record(card, req, 'resume');
  } catch (err) {
    res.status(500).type('text').send('Something went wrong');
  }
});

// A version of the card for one audience (/u/<handle>/<slug>). Registered last,
// so the fixed sub-paths above (embed, vcard, resume, …) always win; those names
// are also refused as version slugs (core.js RESERVED_VARIANTS).
router.get('/:handle/:variant', async (req, res) => {
  try {
    const card = await loadPublic(req.params.handle);
    const view = card && applyVariant(card, String(req.params.variant).toLowerCase());
    if (!view) return notFound(res);
    const hasResume = card.showResume && !!(await Settings.exists({ userId: card.userId, resume: { $ne: null } }));
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Robots-Tag', card.indexable ? 'all' : 'noindex, nofollow');
    res.type('html').send(renderCardPage(view, { url: cardUrl(card.handle), hasResume, trackQuery: track.carryQuery(req, view.variant.slug) }));
    track.record(card, req, 'view', { variant: view.variant.slug });
  } catch (err) {
    res.status(500).type('text').send('Something went wrong');
  }
});

module.exports = router;
