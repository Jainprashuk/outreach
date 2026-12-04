const mongoose = require('mongoose');

// One unit of Naukri work. Created queued by the portal (manual) or materialised
// from the schedule when the worker polls, then claimed and executed by
// worker/naukri-worker.js on the Mac. Like a scrape, this cannot run on Vercel:
// it needs a real logged-in Chrome.
//
// Three kinds, deliberately one model rather than three:
//   refresh — re-save the profile so recruiter search ranks you
//   harvest — collect listings into NaukriJob as `pending`
//   apply   — act on jobs YOU approved, and only those
const naukriRunSchema = new mongoose.Schema({
  userId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true, default: null },
  // Which job site this run drives (lib/platforms.js). Runs from before
  // platforms existed have none and are Naukri's.
  platform: { type: String, default: 'naukri' },
  // track = read recruiter actions from Naukri's application history (read-only).
  kind:    { type: String, enum: ['refresh', 'harvest', 'apply', 'probe', 'track'], required: true },
  // Harvest only: which sources THIS run walks, when chosen on the Harvest
  // button. Null = the config's default (always so for scheduled runs).
  sources: { type: { searches: Boolean, recommended: Boolean, recommendedTabs: [String], _id: false }, default: null },
  status:  { type: String, enum: ['queued', 'running', 'done', 'failed', 'blocked', 'cancelled'], default: 'queued' },
  trigger: { type: String, enum: ['manual', 'scheduled'], default: 'manual' },

  claimedAt:  { type: Date, default: null },
  finishedAt: { type: Date, default: null },
  workerHost: { type: String, default: '' },

  // Snapshot of safety.dryRun at claim time, so a config change mid-run cannot
  // turn a rehearsal into a real application.
  dryRun: { type: Boolean, default: false },

  // Live progress, overwritten throughout the run so the panel shows which page
  // or job is being worked rather than a spinner. `found === 0` on a harvest is
  // the dark-wake signal — see the worker's zero-render check.
  progress: {
    phase:      { type: String, default: '' },   // 'searching' | 'applying' | …
    label:      { type: String, default: '' },   // current search, or job title
    page:       { type: Number, default: 0 },
    pagesTotal: { type: Number, default: 0 },
    found:      { type: Number, default: 0 },
    new:        { type: Number, default: 0 },
    applied:    { type: Number, default: 0 },
    skipped:    { type: Number, default: 0 },
    failed:     { type: Number, default: 0 },
    updatedAt:  { type: Date, default: null },
  },

  // Written once at the end.
  stats: {
    found:    { type: Number, default: 0 },
    new:      { type: Number, default: 0 },
    updated:  { type: Number, default: 0 },
    applied:  { type: Number, default: 0 },
    skipped:  { type: Number, default: 0 },
    failed:   { type: Number, default: 0 },
    // Dry-run only, and deliberately its own field: folding rehearsals into
    // `applied` would make the history claim work that never happened.
    rehearsed: { type: Number, default: 0 },
    searches: { type: Number, default: 0 },
    // Harvest only: new jobs auto-approve moved straight to Waiting.
    autoApproved: { type: Number, default: 0 },
    // Harvest only: new jobs that scored high enough but a policy rule said
    // never auto-approve, or too little of the job could be judged (coverage).
    autoBlockedByRule: { type: Number, default: 0 },
    autoLowCoverage:   { type: Number, default: 0 },
    // Harvest only: listings read off Recommended jobs.
    recommended: { type: Number, default: 0 },
    // Apply only: AI calls made for live answers (capped per run), and how
    // many of them were confident enough to use.
    aiAsked:    { type: Number, default: 0 },
    aiAnswered: { type: Number, default: 0 },
    aiNotes:    { type: Number, default: 0 },
    // Track only: applications read from Naukri, and how many of ours moved.
    tracked:    { type: Number, default: 0 },
    // Apply only: jobs left out at claim because another platform had already
    // applied to the same role (lib/jobDupes.js). Kept apart from `skipped`,
    // which the worker reports for the jobs it actually opened.
    dupSkipped: { type: Number, default: 0 },
    moved:      { type: Number, default: 0 },
  },

  // Per-job outcomes for an apply run. This is the audit trail: what the worker
  // did, to which job, and why it stopped if it did.
  results: {
    type: [{
      _id:     false,
      jobId:   { type: mongoose.Schema.Types.ObjectId, ref: 'NaukriJob' },
      title:   String,
      company: String,
      outcome: { type: String, enum: ['applied', 'skipped', 'failed', 'dry-run'] },
      reason:  String,
      at:      { type: Date, default: Date.now },
    }],
    default: [],
  },

  error:    { type: String, default: null },
  // 2 means Naukri showed a captcha / rate-limit interstitial. Hard stop: the
  // server blocks the account for 7 days on /finish, and the worker exits.
  exitCode: { type: Number, default: null },

  deleted:   { type: Boolean, default: false },
  deletedAt: { type: Date, default: null },
}, { timestamps: true });

// /claim does findOneAndUpdate({userId, status:'queued'}, …, {sort:{createdAt:1}})
// on every worker poll, so keep it indexed.
naukriRunSchema.index({ userId: 1, status: 1, createdAt: 1 });
naukriRunSchema.index({ userId: 1, createdAt: -1 });
naukriRunSchema.index({ userId: 1, platform: 1, status: 1 });
naukriRunSchema.index({ createdAt: -1 });

naukriRunSchema.set('toJSON', {
  transform: (doc, ret) => {
    ret.id = ret._id.toString();
    delete ret._id;
    delete ret.__v;
    return ret;
  }
});

module.exports = mongoose.model('NaukriRun', naukriRunSchema);
