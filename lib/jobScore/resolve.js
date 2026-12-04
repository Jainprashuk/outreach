// Which policy scores a platform's jobs, and the context it scores them in.

const mongoose = require('mongoose');
const { DEFAULT_ID, DEFAULT_POLICY } = require('./defaults');
const { siteOf } = require('../platforms');

// Plain-object view of a stored policy, shaped like DEFAULT_POLICY.
function shape(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id || doc.id),
    name: doc.name,
    description: doc.description || '',
    builtin: false,
    version: doc.version || 1,
    autoApproveMinScore: doc.autoApproveMinScore ?? 80,
    minCoverage: doc.minCoverage ?? 50,
    rules: doc.rules || [],
  };
}

// The policy id a platform is assigned ('default' when unset).
function assignedId(config, platform) {
  const site = siteOf(config, platform);
  return (site && site.scoringPolicyId) || DEFAULT_ID;
}

/**
 * The policy that scores `platform` for this user. Falls back to Default when
 * the assigned one is missing (deleted, or another user's). Pass a Map as
 * `cache` to load each policy once per request.
 */
async function policyFor(userId, config, platform, cache) {
  const id = assignedId(config, platform);
  if (id === DEFAULT_ID) return DEFAULT_POLICY;
  const key = `${userId}:${id}`;
  if (cache && cache.has(key)) return cache.get(key);
  let policy = null;
  if (mongoose.isValidObjectId(id)) {
    const ScoringPolicy = require('../../models/ScoringPolicy');
    policy = shape(await ScoringPolicy.findOne({ _id: id, userId }).lean());
  }
  if (!policy) {
    console.warn(`[scoring] policy ${id} for ${platform} not found — using Default`);
    policy = DEFAULT_POLICY;
  }
  if (cache) cache.set(key, policy);
  return policy;
}

// The minimum score for auto-approve. For one release, a platform still on
// Default keeps any minimum it had set before policies existed, until
// scripts/migrate-scoring-policies.js moves it into a policy of its own.
function minScoreFor(policy, config, platform) {
  if (policy.builtin) {
    const legacy = siteOf(config, platform).apply && siteOf(config, platform).apply.autoApproveMinScore;
    if (legacy != null && legacy !== DEFAULT_POLICY.autoApproveMinScore) return legacy;
  }
  return policy.autoApproveMinScore ?? 80;
}

// What a job on `platform` is judged against: that platform's searches and
// filters with the shared profile (Naukri's live at the top level).
function scoringCtx(config, platform) {
  if (!platform || platform === 'naukri') return config;
  const site = siteOf(config, platform);
  return { searches: site.searches, filters: site.filters, profile: config.profile };
}

module.exports = { policyFor, assignedId, minScoreFor, scoringCtx, shape };
