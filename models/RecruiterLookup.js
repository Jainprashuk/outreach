const mongoose = require('mongoose');

// One attempt to find a job-platform recruiter's LinkedIn profile or email address,
// whatever came of it. Written by lib/recruiterLookupLog.js; read by the Recruiters
// tab (per-person history and the Lookup history view). Append-only.
const KINDS = ['linkedin', 'email'];
// manual = a button on the Recruiters or Jobs page; bulk = Find emails on several;
// picked = you chose the domain; approved / recruiter_action / all = automatic
// LinkedIn runs (DiscoveryConfig.recruiterLinkedin.modes).
const TRIGGERS = ['manual', 'bulk', 'picked', 'jobs-page', 'approved', 'recruiter_action', 'all'];
// found = new result · exists = already had it · none = searched, nothing matched ·
// needs-domain = company ambiguous, waiting for you · skipped = nothing to build
// from (name too short) · blocked = blocklisted domain · capped = daily cap hit, not
// run · error = the lookup itself failed (no key, allowance used up, …).
const STATUSES = ['found', 'exists', 'none', 'needs-domain', 'skipped', 'blocked', 'capped', 'error'];

const recruiterLookupSchema = new mongoose.Schema({
  userId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  kind:     { type: String, enum: KINDS, required: true },
  trigger:  { type: String, enum: TRIGGERS, default: 'manual' },
  status:   { type: String, enum: STATUSES, required: true },
  error:    { type: String, default: '' },

  // Who, on which job — a snapshot, so the log still reads right if the job goes.
  jobId:    { type: mongoose.Schema.Types.ObjectId, ref: 'NaukriJob', default: null },
  key:      { type: String, default: '' },
  name:     { type: String, default: '' },
  company:  { type: String, default: '' },
  jobTitle: { type: String, default: '' },

  // LinkedIn: the search sent, the provider charged (one credit), the profile found.
  query:    { type: String, default: '' },
  provider: { type: String, default: '' },
  linkedin: { type: String, default: '' },

  // Email: the domain and how it was chosen, the format and where that came from,
  // the address built and how sure.
  domain:        { type: String, default: '' },
  domainVia:     { type: String, default: '' }, // their-email | exact-match | picked
  candidates:    { type: [String], default: undefined },
  pattern:       { type: String, default: '' },
  patternSource: { type: String, default: '' },
  email:         { type: String, default: '' },
  confidence:    { type: String, default: '' },
  prospectId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Prospect', default: null },
}, { timestamps: { createdAt: true, updatedAt: false } });

recruiterLookupSchema.index({ userId: 1, createdAt: -1 });
recruiterLookupSchema.index({ userId: 1, jobId: 1, key: 1, createdAt: -1 });

const RecruiterLookup = mongoose.model('RecruiterLookup', recruiterLookupSchema);
Object.assign(RecruiterLookup, { KINDS, TRIGGERS, STATUSES });
module.exports = RecruiterLookup;
