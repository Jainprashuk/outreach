const mongoose = require('mongoose');

// A named set of scoring rules plus the bar for auto-approve, built in the Rule
// engine and assigned to job platforms (NaukriConfig.scoringPolicyId and
// platforms.<id>.scoringPolicyId). The built-in Default policy is not stored
// here: it lives in lib/jobScore/defaults.js.
//
// Rules are validated by lib/jobScore/validate.js before every write, so they
// are stored as plain objects rather than a nested schema.
const scoringPolicySchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name: { type: String, required: true, trim: true },
  description: { type: String, default: '' },
  rules: { type: [mongoose.Schema.Types.Mixed], default: [] },
  // Moved here from each platform's apply settings (2026-12).
  autoApproveMinScore: { type: Number, default: 80, min: 50, max: 100 },
  // Auto-approve also needs this share of the rule points to have been judged.
  minCoverage: { type: Number, default: 50, min: 0, max: 100 },
  // Bumped on every save; written on each job it scores (NaukriJob.scoredBy).
  version: { type: Number, default: 1 },
}, { timestamps: true, minimize: false });

scoringPolicySchema.index({ userId: 1, name: 1 }, { unique: true });

scoringPolicySchema.set('toJSON', {
  transform: (doc, ret) => {
    ret.id = ret._id.toString();
    delete ret._id;
    delete ret.__v;
    return ret;
  },
});

module.exports = mongoose.model('ScoringPolicy', scoringPolicySchema);
