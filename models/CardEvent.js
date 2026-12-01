const mongoose = require('mongoose');

// One thing a visitor did with a public profile card: opened it, clicked a link,
// downloaded the resume or the vCard. Written only by lib/profileCard/track.js.
//
// isBot rows are kept (so the owner can see "N automated opens filtered") but are
// left out of every count and never notify. No raw IP is stored: visitorHash is
// a keyed hash of IP + user agent + day, enough to count unique visitors per day.
const cardEventSchema = new mongoose.Schema({
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  type:        { type: String, enum: ['view', 'click', 'resume', 'vcard'], required: true },
  linkId:      { type: String, default: null },
  variant:     { type: String, default: null },   // slug, null = the main card
  // The recruiter, when the visit came through a tagged link from an email (?r=).
  contactId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Contact', default: null },
  source:      { type: String, default: 'direct' },
  isBot:       { type: Boolean, default: false },
  botReason:   { type: String, default: null },
  visitorHash: { type: String, default: '' },
  at:          { type: Date, default: Date.now },
});

cardEventSchema.index({ userId: 1, at: -1 });
cardEventSchema.index({ contactId: 1, at: -1 }, { partialFilterExpression: { contactId: { $type: 'objectId' } } });
// A year of history; older rows go by themselves.
cardEventSchema.index({ at: 1 }, { expireAfterSeconds: 365 * 24 * 3600 });

module.exports = mongoose.model('CardEvent', cardEventSchema);
