// Which policy scores a platform's jobs, and the context it scores them in.
// 'default' (or unset) = the platform's built-in default (defaults.js).

const mongoose = require('mongoose');
const { DEFAULT_ID, isBuiltinId, builtinById, builtinFor } = require('./defaults');
const { siteOf } = require('../platforms');

// Plain-object view of a stored policy, shaped like a built-in.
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
 * the assigned one is missing (deleted, or another user's) — to the
 * platform's built-in default, as for 'default'. Pass a Map as
 * `cache` to load each policy once per request.
 */
async function policyFor(userId, config, platform, cache) {
  const id = assignedId(config, platform);
  if (isBuiltinId(id)) return builtinById(id, platform) || builtinFor(platform);
  const key = `${userId}:${id}`;
  if (cache && cache.has(key)) return cache.get(key);
  let policy = null;
  if (mongoose.isValidObjectId(id)) {
    const ScoringPolicy = require('../../models/ScoringPolicy');
    policy = shape(await ScoringPolicy.findOne({ _id: id, userId }).lean());
  }
  if (!policy) {
    console.warn(`[scoring] policy ${id} for ${platform} not found — using its built-in default`);
    policy = builtinFor(platform);
  }
  if (cache) cache.set(key, policy);
  return policy;
}

// What a job on `platform` is judged against: that platform's searches and
// filters with the shared profile (Naukri's live at the top level).
function scoringCtx(config, platform) {
  if (!platform || platform === 'naukri') return config;
  const site = siteOf(config, platform);
  return { searches: site.searches, filters: site.filters, profile: config.profile };
}

module.exports = { policyFor, assignedId, scoringCtx, shape };
