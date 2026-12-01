/**
 * The lifecycle email types, in one place.
 *
 * `pref` is the user-facing opt-out that covers the type (null = the user
 * cannot opt out: the welcome is transactional, and a manual report is
 * something the user asked for by clicking).
 */
const TYPES = {
  welcome:          { label: 'Welcome',                    pref: null },
  'setup-reminder': { label: 'Setup reminder',             pref: 'reminders' },
  inactive:         { label: "We haven't seen you",        pref: 'reminders' },
  'weekly-report':  { label: 'Weekly report',              pref: 'weekly-report' },
  'manual-report':  { label: '"Email it to me" reports',   pref: null },
  // To admins only: what happened across every account today. Counts only.
  'admin-daily':    { label: 'Daily admin digest',         pref: null },
  // Service notices for the move to users' own AI keys (lib/ai/keys.js). Each
  // goes to an account once, ever. No opt-out: they say a feature is changing.
  'ai-key-announce': { label: 'AI keys: rollout notice',   pref: null },
  'ai-key-ended':    { label: 'AI keys: AI is now off',    pref: null },
  // Sent when an admin moves an account's job-platform workers to the cloud VM
  // (Admin → Cloud worker → Save + issue token). Transactional: what changed,
  // what it means for their logins, and the link. No opt-out.
  'cloud-browser':   { label: 'Cloud browser ready',       pref: null },
  // The idle pause (lib/idlePause.js): a warning three days before, and the
  // notice when it happens. Service notices about the user's own automations,
  // so no opt-out — the pause happens whether or not these go out.
  'idle-pause-warning': { label: 'Automations: pausing soon', pref: null },
  'idle-paused':        { label: 'Automations: paused',       pref: null },
};

const TYPE_KEYS = Object.keys(TYPES);

const PREFS = {
  reminders:       { label: 'Reminders & nudges', covers: ['setup-reminder', 'inactive'] },
  'weekly-report': { label: 'Weekly report',      covers: ['weekly-report'] },
};
const PREF_KEYS = Object.keys(PREFS);

const isType = (t) => Object.prototype.hasOwnProperty.call(TYPES, t);
const isPref = (p) => Object.prototype.hasOwnProperty.call(PREFS, p);

// Timing, in one place so the sweep and the preview script cannot disagree.
const SETUP_REMINDER_AFTER_DAYS = 5;
const INACTIVE_AFTER_DAYS = 3;
const MANUAL_EMAILS_PER_DAY = 5;

module.exports = {
  TYPES, TYPE_KEYS, PREFS, PREF_KEYS, isType, isPref,
  SETUP_REMINDER_AFTER_DAYS, INACTIVE_AFTER_DAYS, MANUAL_EMAILS_PER_DAY,
};
