const mongoose = require('mongoose');

// App-wide switches that an admin flips at runtime, one document per `key`.
//
// Keys: 'lifecycle' (lib/lifecycle/config.js), 'aiKeys' (lib/ai/keys.js) and 'idlePause' (lib/idlePause.js). THE ABSENCE OF THE DOCUMENT MEANS
// "EVERYTHING OFF": a database that has never had the admin panel opened — prod
// on the day this ships — sends no lifecycle email at all. Nothing may treat a
// missing row as a default-on, which is why lib/lifecycle/config.js reads it
// with .lean() and fills the blanks with explicit falses rather than relying on
// schema defaults.
const changeSchema = new mongoose.Schema({
  field:   { type: String, required: true },
  value:   { type: mongoose.Schema.Types.Mixed },
  by:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  byEmail: { type: String, default: '' },
  at:      { type: Date, default: Date.now },
}, { _id: false });

const appConfigSchema = new mongoose.Schema({
  key: { type: String, required: true },
  lifecycle: {
    enabled:  { type: Boolean, default: false },
    // First time the master switch went on. The inactivity clock starts here,
    // because nobody's last visit was recorded before this feature existed.
    firstEnabledAt: { type: Date, default: null },
    // "Send only to me": while on, only testRecipient's own emails are sent;
    // everyone else's are recorded as skipped. Starts ON, so the first thing the
    // master switch does is mail the admin rather than anybody else.
    testMode: { type: Boolean, default: true },
    testRecipient: { type: String, default: '' },
    // Per email type. Opt-in: only an explicit `true` is on; missing = off.
    types: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  },
  // Users bring their own AI keys (lib/ai/keys.js). A missing row, or enforce
  // not exactly true, means the old behaviour: everyone runs on the owner's env
  // keys. graceUntil keeps the owner keys on for everyone until that moment.
  aiKeys: {
    enforce:      { type: Boolean, default: false },
    graceUntil:   { type: Date, default: null },
    // When enforce first went on — the announcement email is sent once per user
    // after this. Kept so a re-enable doesn't look like a fresh rollout.
    enforcedAt:   { type: Date, default: null },
  },
  // Idle pause (lib/idlePause.js). A missing row reads as 'dry-run': the sweep
  // only reports who it WOULD warn or pause. liveSince is the first time mode
  // went 'on' — nobody's 15 days are counted from before it.
  idlePause: {
    mode:      { type: String, enum: ['off', 'dry-run', 'on'], default: 'dry-run' },
    liveSince: { type: Date, default: null },
  },
  changes: { type: [changeSchema], default: [] },
}, { timestamps: true });

appConfigSchema.index({ key: 1 }, { unique: true });

module.exports = mongoose.model('AppConfig', appConfigSchema);
