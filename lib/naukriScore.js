// How good a fit is a harvested job? 0–100, with the reasons.
//
// Kept as a thin wrapper so existing callers and tests keep working: the
// scoring itself lives in lib/jobScore (a rule engine driven by scoring
// policies, chosen per platform in the Rule engine). This scores with the
// classic, pre-Rule-engine rules (lib/jobScore/classic.js): a fixed reference
// for the tests. Nothing in the app scores with it.

const { scoreJob: score } = require('./jobScore/engine');
const { CLASSIC_POLICY: DEFAULT_POLICY } = require('./jobScore/classic');

// The classic rules' points, by the names this module always exported.
const pts = (id) => (DEFAULT_POLICY.rules.find(r => r.id === id) || {}).points;
const WEIGHTS = {
  title: pts('title'),
  skills: pts('skills'),
  skillsFull: DEFAULT_POLICY.rules.find(r => r.id === 'skills').params.fullAt,
  experience: pts('experience'),
  fresh: pts('fresh'),
  salary: pts('salary'),
  external: DEFAULT_POLICY.rules.find(r => r.id === 'external').then.points,
};

// { score, reasons, coverage, ... } with the classic rules.
function scoreJob(job = {}, config = {}, policy = DEFAULT_POLICY) {
  return score(job, config, policy);
}

module.exports = { scoreJob, WEIGHTS };
