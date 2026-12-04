const mongoose = require('mongoose');

// Everything the Naukri worker is allowed to decide, in one doc per user.
//
// The rule this model exists to enforce: the worker hard-codes no preference.
// It reads this at the start of every run. If behaviour can change, it changes
// here and nowhere else — which is also why there is no Naukri setting anywhere
// in Settings.js.
//
// The resume lives here too, as its own copy of the Settings.resume shape. That
// is a deliberate duplicate: sharing it would mean Naukri reads a document that
// the rest of the app writes, and the scope rule for this feature is that it can
// be deleted in one revert.


const searchSchema = new mongoose.Schema({
  _id:     false,
  label:   { type: String, default: '' },
  keywords: { type: String, default: '' },
  location: { type: String, default: '' },
  experienceYears: { type: Number, default: null },
  // A pasted Naukri search URL wins over the fields above when present — it is
  // the one way to express a filter combination the form doesn't model.
  url:     { type: String, default: '' },
  enabled: { type: Boolean, default: true },
});

const answerSchema = new mongoose.Schema({
  _id: false,
  // Lowercased substring, matched against the question text. Order matters:
  // first match wins, which is why the UI lets you drag rows.
  pattern: { type: String, required: true },
  // The literal text typed, or the option chosen. May contain {{placeholders}}
  // resolved from `profile` at apply time, so changing your CTC in one field
  // updates every answer that quotes it.
  answer:  { type: String, default: '' },
  kind:    { type: String, enum: ['text', 'choice', 'number', 'yesno'], default: 'text' },
  enabled: { type: Boolean, default: true },
  // 'auto' = written by the AI during an apply, at `confidence`% — listed under
  // Needs answer → Auto-answered for you to keep, edit or remove. Saving it
  // yourself (Use, Keep, or editing it in Answers) makes it 'you'.
  origin:     { type: String, enum: ['you', 'auto'], default: 'you' },
  confidence: { type: Number, default: null },
  quote:      { type: String, default: '' },
  createdAt:  { type: Date, default: null },
});

// Extra times of day the schedule fires, beyond the original `time` (slot 1).
// Each carries its own run kinds, so a 14:00 slot can be apply-only.
const slotSchema = new mongoose.Schema({
  _id: false,
  time:       { type: String, required: true },   // 'HH:mm'
  runRefresh: { type: Boolean, default: false },
  runHarvest: { type: Boolean, default: false },
  runApply:   { type: Boolean, default: true },
  runTrack:   { type: Boolean, default: false },
});

// An AI-drafted answer to a screening question the answer bank has no rule for.
// A draft is never typed into a form: it becomes a rule only when you press
// Use, which is what keeps every answer a recruiter sees one you have read.
const draftSchema = new mongoose.Schema({
  _id: false,
  question: { type: String, required: true },
  answer:   { type: String, default: '' },
  // The resume or profile line the answer came from, shown beside it so you can
  // check it at a glance.
  quote:    { type: String, default: '' },
  source:   { type: String, enum: ['resume', 'profile', 'answer', ''], default: '' },
  confidence: { type: Number, default: 0 },
  // ready = has an answer · unknown = the resume does not say · error = AI busy
  // (retried later) · ignored = you dismissed it
  status:   { type: String, enum: ['ready', 'unknown', 'error', 'ignored'], default: 'ready' },
  options:  { type: [String], default: [] },
  // Fingerprint of the resume text + profile the draft was written from. When
  // either changes, the draft is stale and is written again — otherwise a
  // question drafted before the resume was there stays "unknown" forever.
  basis:    { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  // The last few times the AI was asked this question, newest first — where
  // (live during an apply, or on the Needs answer page), what it said, and why
  // it was not used — so Needs answer can show its reasoning, not just "no".
  attempts: { type: [{
    _id: false,
    at: Date,
    where: { type: String, enum: ['apply', 'page'] },
    outcome: { type: String, enum: ['used', 'below-bar', 'rejected', 'not-stated', 'error'] },
    answer: String, quote: String, confidence: Number, why: String,
  }], default: [] },
});

// Settings that belong to ONE other job platform (Instahyre, Hirist), under
// `platforms.<id>`. Same names and shapes as Naukri's own top-level fields, so
// the routes read `site.schedule` whatever the platform (lib/platforms.js
// siteOf). Naukri's fields stay at the top level, untouched, which is why its
// defaults are not shared from here. Defaults are deliberately quieter than
// Naukri's: a new platform starts off, read-only, with a small apply budget.
const siteSchemaFor = (id) => new mongoose.Schema({
  _id: false,
  enabled:   { type: Boolean, default: false },
  // off = harvest and check replies only · dry-run = walk the apply flow,
  // submit nothing · on = real applications (only once the driver is proven;
  // lib/platforms.js caps it otherwise).
  applyMode: { type: String, enum: ['off', 'dry-run', 'on'], default: 'off' },
  // When apply was last turned off (or the platform first switched on), so
  // Activity can say how long it has been read-only.
  readOnlySince: { type: Date, default: null },
  schedule: {
    enabled:      { type: Boolean, default: false },
    days:         { type: [Number], default: [1, 2, 3, 4, 5] },
    time:         { type: String, default: '09:30' },
    timezone:     { type: String, default: 'Asia/Kolkata' },
    catchUpHours: { type: Number, default: 6 },
    lastFiredAt:  { type: Date, default: null },
    runRefresh: { type: Boolean, default: false },
    runHarvest: { type: Boolean, default: true },
    runApply:   { type: Boolean, default: false },
    runTrack:   { type: Boolean, default: true },
    extraSlots: { type: [slotSchema], default: [] },
  },
  worker: {
    pollSeconds: { type: Number, default: 20, min: 15, max: 120 },
  },
  inboxTidy: {
    enabled:     { type: Boolean, default: false },
    maxAgeDays:  { type: Number, default: 21, min: 1 },
    minScore:    { type: Number, default: 40, min: 0, max: 100 },
    companySite: { type: Boolean, default: false },
  },
  searchLimits: {
    maxSearches: { type: Number, default: 5, min: 1, max: 10 },
    maxPages:    { type: Number, default: 3, min: 1, max: 8 },
  },
  searches: { type: [searchSchema], default: [] },
  sources: {
    // Every site harvests its own matched feed by default; Hirist's search is
    // public too, so its searches start on as well.
    searches:    { type: Boolean, default: id === 'hirist' },
    recommended: { type: Boolean, default: true },
    recommendedTabs: { type: [String], default: [] },
  },
  filters: {
    titleInclude:   { type: [String], default: [] },
    titleExclude:   { type: [String], default: [] },
    companyExclude: { type: [String], default: [] },
    locations:      { type: [String], default: [] },
    remoteOnly:     { type: Boolean, default: false },
    minExperienceYears: { type: Number, default: null },
    maxExperienceYears: { type: Number, default: null },
    minSalaryLpa:       { type: Number, default: null },
    maxPostedAgeDays:   { type: Number, default: 14 },
    skipAlreadyApplied: { type: Boolean, default: true },
  },
  apply: {
    maxPerRun: { type: Number, default: 5, min: 1 },
    maxPerDay: { type: Number, default: 15, min: 1 },
    autoApproveEnabled:  { type: Boolean, default: false },
    autoApproveMinScore: { type: Number, default: 80 },
    delayMinMs: { type: Number, default: 2000, min: 500 },
    delayMaxMs: { type: Number, default: 5000, min: 500 },
    coverNote:  { type: String, default: '' },
  },
  safety: {
    pauseAll: { type: Boolean, default: false },
    // Unused off Naukri (applyMode says it); kept so the shape matches.
    dryRun:   { type: Boolean, default: false },
  },
  // Which scoring policy (Rule engine) scores this platform's new jobs:
  // 'default' (built in, lib/jobScore/defaults.js) or a ScoringPolicy id.
  scoringPolicyId: { type: String, default: 'default' },
});

const naukriConfigSchema = new mongoose.Schema({
  // Unique: one config per user. A racing getForUser once created two, and
  // findOne({ userId }) then read whichever came back first.
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', unique: true, default: null },

  // ── job platforms ──────────────────────────────────────────────────────────
  // Naukri's own on/off and apply mode. `enabled` defaults on and `applyMode`
  // null, which means "as before": apply follows safety.dryRun. Only an
  // explicit 'off' (Configuration → Apply: Off) changes anything.
  enabled:   { type: Boolean, default: true },
  applyMode: { type: String, enum: ['off', 'dry-run', 'on', null], default: null },
  readOnlySince: { type: Date, default: null },
  // Every other platform's own settings. Profile, resume, answers and AI
  // settings below are SHARED by all of them.
  platforms: {
    instahyre: { type: siteSchemaFor('instahyre'), default: () => ({}) },
    hirist:    { type: siteSchemaFor('hirist'), default: () => ({}) },
    cutshort:  { type: siteSchemaFor('cutshort'), default: () => ({}) },
    wellfound: { type: siteSchemaFor('wellfound'), default: () => ({}) },
  },
  // The same role turns up on several sites. Shared: one rule for all of them.
  duplicates: {
    windowDays: { type: Number, default: 60, min: 7, max: 180 },
    // Don't auto-approve a job already applied to or approved elsewhere.
    blockAuto:  { type: Boolean, default: true },
    // At apply time, skip a job another platform has already applied to.
    blockApply: { type: Boolean, default: true },
  },
  // Off by default. When on, a worker holds back its platform's queued run while
  // another ready platform has an OLDER queued run, so runs across platforms go
  // out oldest first instead of whichever worker polls first.
  crossPlatformOrder: { type: Boolean, default: false },

  // ── schedule ───────────────────────────────────────────────────────────────
  schedule: {
    enabled:      { type: Boolean, default: false },
    days:         { type: [Number], default: [1, 2, 3, 4, 5] },   // 0 = Sunday
    time:         { type: String, default: '09:30' },             // 'HH:mm'
    timezone:     { type: String, default: 'Asia/Kolkata' },
    catchUpHours: { type: Number, default: 6 },
    lastFiredAt:  { type: Date, default: null },
    // Which kinds fire on a scheduled wake. Apply is off by default: it should
    // only ever run off your approvals, not off a clock.
    runRefresh: { type: Boolean, default: true },
    runHarvest: { type: Boolean, default: true },
    runApply:   { type: Boolean, default: false },
    // Read what recruiters did with your applications (viewed, shortlisted,
    // contacted) from Naukri's application history. Read-only; on by default.
    runTrack:   { type: Boolean, default: true },
    // Slots 2 and 3. Empty = the single daily time above, as before.
    extraSlots: { type: [slotSchema], default: [] },
  },

  // How often the worker checks in. Sent back on every /claim, so a change
  // takes effect on the next check-in without restarting the worker.
  worker: {
    pollSeconds: { type: Number, default: 20, min: 15, max: 120 },
  },

  // Clear jobs nobody will apply to out of the inbox, automatically: too old,
  // too poor a fit, or (optionally) company-site. Off by default — it rejects
  // jobs on your behalf — and every tidied job can be restored.
  inboxTidy: {
    enabled:     { type: Boolean, default: false },
    maxAgeDays:  { type: Number, default: 21, min: 1 },
    minScore:    { type: Number, default: 40, min: 0, max: 100 },
    companySite: { type: Boolean, default: false },
  },

  // Harvest size. Clamped again in the worker to its hard caps (10 searches,
  // 8 pages), so the UI can only ever lower them.
  searchLimits: {
    maxSearches: { type: Number, default: 10, min: 1, max: 10 },
    maxPages:    { type: Number, default: 8, min: 1, max: 8 },
  },

  // ── what to harvest ────────────────────────────────────────────────────────
  searches:       { type: [searchSchema], default: [] },
  // Legacy and unused: it was saved but never read by the worker. `sources`
  // replaces it.
  useRecommended: { type: Boolean, default: true },
  // Where a harvest looks, by default (scheduled runs, and Harvest with no
  // choice made). The Harvest button can override it for one run.
  sources: {
    searches:    { type: Boolean, default: true },
    recommended: { type: Boolean, default: false },
    // Which Recommended-jobs tabs to read: apply (similar to your applies),
    // profile, preference, similar_jobs ("You might like"). Empty = all.
    recommendedTabs: { type: [String], default: ['apply', 'profile', 'preference', 'similar_jobs'] },
  },

  // Company keys (lib/jobFloods.js) you said are not flooding the inbox, so the
  // review screen stops grouping them. Shared across platforms.
  floodIgnore: { type: [String], default: [] },
  // When a company counts as flooding the inbox: this many waiting listings,
  // or one role posted as this many separate listings in as many cities.
  floodRules: {
    enabled:   { type: Boolean, default: true },
    minJobs:   { type: Number, default: 8, min: 3, max: 100 },
    minCities: { type: Number, default: 3, min: 2, max: 50 },
  },

  // ── filters, applied before anything reaches the review queue ──────────────
  filters: {
    titleInclude:   { type: [String], default: [] },
    titleExclude:   { type: [String], default: [] },
    companyExclude: { type: [String], default: [] },
    locations:      { type: [String], default: [] },
    remoteOnly:     { type: Boolean, default: false },
    minExperienceYears: { type: Number, default: null },
    maxExperienceYears: { type: Number, default: null },
    minSalaryLpa:       { type: Number, default: null },
    maxPostedAgeDays:   { type: Number, default: 14 },
    // Naukri marks jobs you've already applied to; don't re-surface them.
    skipAlreadyApplied: { type: Boolean, default: true },
  },

  // ── you, for the screening questions ───────────────────────────────────────
  profile: {
    fullName:  { type: String, default: '' },
    email:     { type: String, default: '' },
    phone:     { type: String, default: '' },
    noticePeriodDays:      { type: Number, default: null },
    currentCtcLpa:         { type: Number, default: null },
    expectedCtcLpa:        { type: Number, default: null },
    totalExperienceMonths: { type: Number, default: null },
    currentCompany:     { type: String, default: '' },
    currentDesignation: { type: String, default: '' },
    currentLocation:    { type: String, default: '' },
    preferredLocations: { type: [String], default: [] },
    willingToRelocate:  { type: Boolean, default: true },
    highestQualification: { type: String, default: '' },
    skills: { type: [String], default: [] },
  },

  // ── the answer bank ────────────────────────────────────────────────────────
  answers: { type: [answerSchema], default: [] },
  // 'skip' is the default and should stay it. Guessing at a screening question
  // is how you end up telling a recruiter something untrue in writing.
  onUnknownQuestion: { type: String, enum: ['skip', 'apply-anyway'], default: 'skip' },
  // Draft answers from your resume for questions with no rule. Drafts only:
  // see draftSchema.
  aiDrafts: { type: Boolean, default: true },
  // Let the AI answer a question with no rule DURING an apply, when it is at
  // least `minConfidence`% sure and every check passes. Off by default: it
  // sends an answer nobody read, so each account opts in.
  autoAnswer: {
    enabled:       { type: Boolean, default: false },
    minConfidence: { type: Number, default: 85, min: 70, max: 100 },
  },
  drafts:   { type: [draftSchema], default: [] },

  // ── apply behaviour ────────────────────────────────────────────────────────
  apply: {
    // No ceiling in code: yours to set (2026-10-18). A run still never takes
    // more than what is left of maxPerDay, and the worker's time limit grows
    // with the size of the run.
    maxPerRun: { type: Number, default: 20, min: 1 },
    maxPerDay: { type: Number, default: 40, min: 1 },
    // THE GATE. While false, nothing is applied to without an explicit approval
    // click. Everything else in this file is a preference; this is the safety
    // story.
    autoApproveEnabled:  { type: Boolean, default: false },
    autoApproveMinScore: { type: Number, default: 80 },
    delayMinMs: { type: Number, default: 1500, min: 500 },
    delayMaxMs: { type: Number, default: 4000, min: 500 },
    coverNote:  { type: String, default: '' },
  },

  // ── resume ─────────────────────────────────────────────────────────────────
  resume: {
    filename:    { type: String, default: '' },
    contentType: { type: String, default: '' },
    data:        { type: Buffer, default: null },
    size:        { type: Number, default: 0 },
    uploadedAt:  { type: Date, default: null },
    // Plain text pulled from the file at upload, editable in the Resume card.
    // What the AI drafts answers from; the file itself is what gets attached.
    text:        { type: String, default: '' },
    // Where `text` came from: 'naukri' (the file above), 'manual' (typed or
    // pasted), or 'settings:<uploadedAt>' (read from the Settings resume — and
    // read again when that file is replaced). '' = nothing yet.
    textFrom:    { type: String, default: '' },
  },
  // The daily refresh rotates through these, so the profile save is a real edit
  // rather than the same string written back. Empty = round-trip whatever is
  // already there.
  headlineVariants: { type: [String], default: [] },
  headlineIndex:    { type: Number, default: 0 },

  // ── safety ─────────────────────────────────────────────────────────────────
  safety: {
    // One kill switch. While true, /claim hands out nothing.
    pauseAll: { type: Boolean, default: false },
    // Walk the whole apply flow, fill everything, submit nothing, log what it
    // would have sent. How you verify a selector fix without spending a real
    // application.
    dryRun:   { type: Boolean, default: false },
  },

  // ── scoring ────────────────────────────────────────────────────────────────
  // Which scoring policy (Rule engine) scores Naukri's new jobs: 'default'
  // (built in, lib/jobScore/defaults.js) or a ScoringPolicy id. Other
  // platforms keep theirs under platforms.<id>.scoringPolicyId.
  scoringPolicyId: { type: String, default: 'default' },
}, { timestamps: true });

// Without the resume bytes: this runs on every overview read and worker
// check-in, and only GET /resume needs the file (it reads it itself). Saving
// the doc is still safe — Mongoose writes only the paths that changed.
const NO_FILE = { 'resume.data': 0 };
// `slim` also leaves out answers and drafts — together most of the document
// (350 KB for an active user), and Atlas free-tier download speed made every
// full read take ~4 s (seen on logs.<zone>/perf, 2026-11-28). For the hot
// paths (worker /claim polls, Job Platforms, counts) that never read either.
// A slim doc must not touch answers or drafts: they read as undefined, and
// save() only ever writes the paths that changed.
const SLIM = { ...NO_FILE, answers: 0, drafts: 0 };
// Full reads are served from memory while the document is unchanged: a tiny
// read of updatedAt + size decides, and only a changed document is downloaded
// again. Every app write goes through Mongoose, which stamps updatedAt (the
// size catches a raw write that doesn't). Deployed only — the portal there is
// one long-lived process; test scripts write raw against dev.
const CACHE_ON = !!(process.env.DEPLOYED || process.env.VERCEL) && process.env.NAUKRI_CONFIG_CACHE !== '0';
const CACHE_MAX = 50;
const CACHE_TTL_MS = 10 * 60_000;
const cache = new Map();   // userId -> { stamp, at, bytes } (BSON, so every read gets its own copy)
const { BSON } = mongoose.mongo;

// A plain copy of the full document (no resume bytes), or null if none exists.
async function cachedRaw(model, userId) {
  if (!CACHE_ON) return model.findOne({ userId }, NO_FILE).lean();
  const key = String(userId);
  const [head] = await model.aggregate([
    { $match: { userId: new mongoose.Types.ObjectId(key) } },
    { $project: { updatedAt: 1, size: { $bsonSize: '$$ROOT' } } },
  ]);
  if (!head) { cache.delete(key); return null; }
  const stamp = `${head.updatedAt ? +head.updatedAt : 0}:${head.size}`;
  const hit = cache.get(key);
  if (hit && hit.stamp === stamp && Date.now() - hit.at < CACHE_TTL_MS) return BSON.deserialize(hit.bytes);
  // Fetched after the stamp was read, so the copy is never older than its stamp.
  const raw = await model.findOne({ _id: head._id }, NO_FILE).lean();
  cache.delete(key);
  if (!raw) return null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { stamp, at: Date.now(), bytes: BSON.serialize(raw) });
  return raw;
}

// For read-only callers that used findOne(...).lean().
naukriConfigSchema.statics.leanForUser = function (userId) {
  return cachedRaw(this, userId);
};

naukriConfigSchema.statics.getForUser = async function (userId, { slim = false } = {}) {
  const fields = slim ? SLIM : NO_FILE;
  if (!slim) {
    const raw = await cachedRaw(this, userId);
    // hydrate: a normal document, nothing marked modified, so save() writes
    // only what the caller changes — exactly as after findOne().
    if (raw) return this.hydrate(raw, NO_FILE);
  } else {
    const doc = await this.findOne({ userId }, fields);
    if (doc) return doc;
  }
  try {
    return await this.create({ userId });
  } catch (err) {
    // Lost the race to a concurrent first call; the unique index kept it to one.
    if (err.code === 11000) return this.findOne({ userId }, fields);
    throw err;
  }
};

// Never ship the resume bytes to the client — the config endpoint is polled.
naukriConfigSchema.set('toJSON', {
  transform: (doc, ret) => {
    ret.id = ret._id.toString();
    delete ret._id;
    delete ret.__v;
    if (ret.resume) delete ret.resume.data;
    return ret;
  }
});


module.exports = mongoose.model('NaukriConfig', naukriConfigSchema);
