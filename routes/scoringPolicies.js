// Rule engine: scoring policies, which platform uses which, and a simulator
// that shows what a policy does with one real job. Mounted at
// /api/scoring-policies. Nothing here touches a job: simulate only reads.

const express = require('express');
const mongoose = require('mongoose');
const ScoringPolicy = require('../models/ScoringPolicy');
const NaukriConfig = require('../models/NaukriConfig');
const NaukriJob = require('../models/NaukriJob');
const { scoreJob } = require('../lib/jobScore/engine');
const { cleanPolicy } = require('../lib/jobScore/validate');
const { DEFAULT_ID, BUILTINS, isBuiltinId, builtinById, builtinFor, normalizeAssignment, builtinCopy } = require('../lib/jobScore/defaults');
const { assignedId, scoringCtx, shape } = require('../lib/jobScore/resolve');
const { PLATFORMS, PLATFORM_IDS, isPlatform, siteOf, labelOf, platformQuery } = require('../lib/platforms');
const { dupesFor, blocksAuto } = require('../lib/jobDupes');

const router = express.Router();
const BASE_FILTER = { deleted: { $ne: true } };
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// { policyId: [platform…] } for this user's config.
// The policy a platform is effectively on: 'default' is its own built-in.
const effectiveId = (config, p) => { const id = assignedId(config, p); return isBuiltinId(id) ? (builtinById(id, p) || builtinFor(p)).id : id; };
function usage(config) {
  const out = {};
  for (const p of PLATFORM_IDS) { const id = effectiveId(config, p); (out[id] = out[id] || []).push(p); }
  return out;
}
const builtinView = (b) => ({ ...b, defaultFor: b.platforms });
const sends = () => Object.fromEntries(PLATFORM_IDS.map(p => [p, PLATFORMS[p].sends]));
const view = (policy, used) => ({ ...policy, usedBy: used[policy.id] || [] });

async function owned(userId, id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return ScoringPolicy.findOne({ _id: id, userId });
}
// A unique name: "Strict", "Strict (2)", …
async function freeName(userId, name) {
  const taken = new Set((await ScoringPolicy.find({ userId }, { name: 1 }).lean()).map(p => p.name.toLowerCase()));
  if (!taken.has(name.toLowerCase()) && name.toLowerCase() !== 'default') return name;
  for (let i = 2; i < 100; i++) { const n = `${name} (${i})`; if (!taken.has(n.toLowerCase())) return n; }
  return `${name} ${Date.now()}`;
}

// GET / — Default first, then yours, each with the platforms that use it.
router.get('/', async (req, res) => {
  try {
    const [config, mine] = await Promise.all([
      NaukriConfig.getForUser(req.userId, { slim: true }),
      ScoringPolicy.find({ userId: req.userId }).sort({ createdAt: 1 }).lean(),
    ]);
    const used = usage(config);
    res.json({
      policies: [...BUILTINS.map(b => view(builtinView(b), used)), ...mine.map(d => view(shape(d), used))],
      assignments: Object.fromEntries(PLATFORM_IDS.map(p => [p, effectiveId(config, p)])),
      platforms: PLATFORM_IDS.map(p => ({ id: p, label: labelOf(p), sends: PLATFORMS[p].sends })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /:id — one policy ('default' for the built-in one).
router.get('/:id', async (req, res, next) => {
  if (req.params.id === 'jobs') return next();
  try {
    const config = await NaukriConfig.getForUser(req.userId, { slim: true });
    const used = usage(config);
    // Built-ins by id; plain 'default' (links from before per-platform defaults) shows Naukri's.
    if (isBuiltinId(req.params.id)) return res.json({ policy: view(builtinView(builtinById(req.params.id, 'naukri')), used), sends: sends() });
    const doc = await owned(req.userId, req.params.id);
    if (!doc) return res.status(404).json({ error: 'No such policy' });
    res.json({ policy: view(shape(doc), used), sends: sends() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST / — a new policy: { name?, from?: policyId } (from = duplicate).
router.post('/', async (req, res) => {
  try {
    const body = req.body || {};
    // A blank policy starts from the Naukri + Cutshort built-in (it uses every rule kind).
    let source = isBuiltinId(body.from) ? builtinCopy(builtinById(body.from, 'naukri').id) : builtinCopy();
    if (body.from && !isBuiltinId(body.from)) {
      const doc = await owned(req.userId, body.from);
      if (!doc) return res.status(404).json({ error: 'No such policy to copy' });
      source = shape(doc.toObject());
    }
    const { policy, errors } = cleanPolicy({
      ...source,
      name: body.name || (body.from ? `${source.name} copy` : 'New policy'),
      description: body.from ? `Copy of ${source.name}.` : (body.description ?? 'Starts from the Default rules.'),
    });
    if (errors.length) return res.status(400).json({ error: errors[0], errors });
    policy.name = await freeName(req.userId, policy.name);
    const doc = await ScoringPolicy.create({ userId: req.userId, ...policy, version: 1 });
    res.status(201).json({ policy: { ...shape(doc.toObject()), usedBy: [] } });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /:id — save edits. The built-in Default can't be changed.
router.patch('/:id', async (req, res) => {
  try {
    if (isBuiltinId(req.params.id)) return res.status(403).json({ error: 'Built-in default policies can\'t be changed. Duplicate it to make changes.' });
    const doc = await owned(req.userId, req.params.id);
    if (!doc) return res.status(404).json({ error: 'No such policy' });
    const current = shape(doc.toObject());
    const { policy, errors } = cleanPolicy({ ...current, ...(req.body || {}) });
    if (errors.length) return res.status(400).json({ error: errors[0], errors });
    if (policy.name.toLowerCase() !== doc.name.toLowerCase()) {
      if (policy.name.toLowerCase() === 'default' || await ScoringPolicy.exists({ userId: req.userId, name: policy.name, _id: { $ne: doc._id } })) {
        return res.status(409).json({ error: `You already have a policy called "${policy.name}"` });
      }
    }
    Object.assign(doc, policy);
    doc.version = (doc.version || 1) + 1;
    doc.markModified('rules');
    await doc.save();
    const config = await NaukriConfig.getForUser(req.userId, { slim: true });
    res.json({ policy: view(shape(doc.toObject()), usage(config)) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /:id — refused while a platform uses it.
router.delete('/:id', async (req, res) => {
  try {
    if (isBuiltinId(req.params.id)) return res.status(403).json({ error: 'Built-in default policies can\'t be deleted.' });
    const doc = await owned(req.userId, req.params.id);
    if (!doc) return res.status(404).json({ error: 'No such policy' });
    const config = await NaukriConfig.getForUser(req.userId, { slim: true });
    const using = usage(config)[String(doc._id)] || [];
    if (using.length) {
      return res.status(409).json({ error: `Used by ${using.map(labelOf).join(', ')}. Move ${using.length > 1 ? 'them' : 'it'} to another policy first.`, usedBy: using });
    }
    await doc.deleteOne();
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /assign — { platform, policyId }: which policy scores a platform's new jobs.
router.post('/assign', async (req, res) => {
  try {
    const { platform, policyId } = req.body || {};
    if (!isPlatform(platform)) return res.status(400).json({ error: 'Unknown platform' });
    const id = String(policyId || DEFAULT_ID);
    if (!isBuiltinId(id) && !(await owned(req.userId, id))) return res.status(400).json({ error: 'No such policy' });
    const config = await NaukriConfig.getForUser(req.userId);
    siteOf(config, platform).scoringPolicyId = normalizeAssignment(platform, id);
    if (platform !== 'naukri') config.markModified(`platforms.${platform}`);
    await config.save();
    res.json({ assignments: Object.fromEntries(PLATFORM_IDS.map(p => [p, effectiveId(config, p)])) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /jobs?platform=&q= — recent jobs on a platform for the simulator's picker.
router.get('/jobs', async (req, res) => {
  try {
    const platform = String(req.query.platform || '');
    if (!isPlatform(platform)) return res.status(400).json({ error: 'Unknown platform' });
    const q = String(req.query.q || '').trim().slice(0, 80);
    const match = { userId: req.userId, ...platformQuery(platform), ...BASE_FILTER };
    if (q) match.$or = [{ title: { $regex: escapeRe(q), $options: 'i' } }, { company: { $regex: escapeRe(q), $options: 'i' } }];
    const rows = await NaukriJob.find(match, { title: 1, company: 1, score: 1, approval: 1 })
      .sort({ lastSeenAt: -1 }).limit(50).lean();
    res.json({ jobs: rows.map(r => ({ id: String(r._id), title: r.title, company: r.company || '', score: r.score ?? null, approval: r.approval })) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// What-if values the simulator may change, mapped onto the fields the scorer
// reads. Fields the platform never sends can't be overridden.
function applyOverrides(job, o, platformSends) {
  if (!o || typeof o !== 'object') return job;
  const out = { ...job };
  const s = (v, n = 300) => String(v == null ? '' : v).slice(0, n);
  const n = (v) => (v === null || v === '' || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  if ('title' in o) out.title = s(o.title);
  if ('company' in o) out.company = s(o.company);
  if ('location' in o) out.location = s(o.location);
  if ('tags' in o) out.tags = (Array.isArray(o.tags) ? o.tags : String(o.tags).split(',')).map(t => s(t, 60).trim()).filter(Boolean).slice(0, 30);
  if ('description' in o && platformSends.description) out.description = s(o.description, 5000);
  if ('salaryLpa' in o && platformSends.salary) { const v = n(o.salaryLpa); out.salaryText = v == null ? '' : `${v} LPA`; }
  if ('experienceMin' in o && platformSends.experience) out.experienceMin = n(o.experienceMin);
  if ('experienceMax' in o && platformSends.experience) out.experienceMax = n(o.experienceMax);
  if ('postedAgeDays' in o && platformSends.posted) { const v = n(o.postedAgeDays); out.postedText = v == null ? '' : v === 0 ? 'Just now' : `${v} days ago`; }
  if ('origin' in o) out.origins = o.origin === 'recruiter' ? ['recommended', 'recruiter'] : o.origin === 'recommended' ? ['recommended'] : ['search'];
  if ('likelyExternal' in o) out.likelyExternal = !!o.likelyExternal;
  return out;
}

// POST /simulate — { platform, jobId, policy? (unsaved draft) | policyId?, overrides? }
router.post('/simulate', async (req, res) => {
  try {
    const { platform, jobId, policyId, overrides } = req.body || {};
    if (!isPlatform(platform)) return res.status(400).json({ error: 'Unknown platform' });
    if (!mongoose.isValidObjectId(jobId)) return res.status(400).json({ error: 'Pick a job' });
    const [config, doc] = await Promise.all([
      NaukriConfig.getForUser(req.userId),
      NaukriJob.findOne({ _id: jobId, userId: req.userId, ...platformQuery(platform), ...BASE_FILTER }).lean(),
    ]);
    if (!doc) return res.status(404).json({ error: 'No such job on that platform' });

    // The policy to simulate: an unsaved draft, a saved one, or Default.
    let policy;
    if (req.body.policy) {
      const { policy: draft, errors } = cleanPolicy({ name: 'Draft', ...req.body.policy });
      if (errors.filter(e => !/name/.test(e)).length) return res.status(400).json({ error: errors[0], errors });
      policy = { id: req.body.policy.id || 'draft', builtin: false, version: null, ...draft, name: draft.name || 'Draft' };
    } else if (!policyId || isBuiltinId(policyId)) {
      policy = builtinById(policyId || DEFAULT_ID, platform) || builtinFor(platform);
    } else {
      const d = await owned(req.userId, policyId);
      if (!d) return res.status(404).json({ error: 'No such policy' });
      policy = shape(d.toObject());
    }

    const platformSends = PLATFORMS[platform].sends;
    const base = {
      title: doc.title, company: doc.company, location: doc.location, tags: doc.tags || [], description: doc.description || '',
      experienceMin: doc.experienceMin, experienceMax: doc.experienceMax, salaryText: doc.salaryText || '',
      postedText: doc.postedText || '', likelyExternal: !!doc.likelyExternal, origins: doc.origins && doc.origins.length ? doc.origins : ['search'],
      ...(platform !== 'naukri' ? { platformLabel: labelOf(platform) } : {}),
    };
    const job = applyOverrides(base, overrides, platformSends);
    const result = scoreJob(job, scoringCtx(config, platform), policy);

    const site = siteOf(config, platform);
    const minScore = policy.autoApproveMinScore ?? 80;
    const minCoverage = policy.minCoverage ?? 0;
    const dupRule = config.duplicates || {};
    let duplicate = false;
    if (dupRule.blockAuto !== false && doc.dupKey) {
      const d = (await dupesFor(NaukriJob, req.userId, [{ _id: String(doc._id), dupKey: doc.dupKey, platform }], { windowDays: dupRule.windowDays || 60 })).get(String(doc._id));
      duplicate = !!blocksAuto(d);
    }
    const checks = {
      score: { ok: result.score >= minScore, value: result.score, min: minScore },
      coverage: { ok: result.coverage >= minCoverage, value: result.coverage, min: minCoverage },
      rule: { ok: !result.blockAuto, blockedBy: result.blockedBy },
      platformSwitch: { ok: !!site.apply.autoApproveEnabled && !site.safety.pauseAll, enabled: !!site.apply.autoApproveEnabled, paused: !!site.safety.pauseAll },
      duplicate: { ok: !duplicate },
    };
    const decision = result.blockAuto ? 'held'
      : !checks.score.ok ? 'inbox'
      : !checks.coverage.ok ? 'lowCoverage'
      : !checks.duplicate.ok ? 'duplicate'
      : !checks.platformSwitch.ok ? 'switchOff'
      : 'auto';

    // The job as the scorer sees it, and why anything is missing.
    const missing = (has, field) => (!platformSends[field] ? 'notSent' : has ? null : 'notStated');
    const data = {
      title: { value: job.title }, company: { value: job.company || null, missing: job.company ? null : 'notStated' },
      location: { value: job.location || null, missing: job.location ? null : 'notStated' },
      tags: { value: job.tags, missing: job.tags.length ? null : 'notStated' },
      description: { value: platformSends.description ? job.description : null, missing: missing(!!job.description, 'description') },
      salaryText: { value: platformSends.salary ? job.salaryText || null : null, missing: missing(!!job.salaryText && !/not disclosed/i.test(job.salaryText), 'salary') },
      experience: { value: platformSends.experience && (job.experienceMin != null || job.experienceMax != null) ? { min: job.experienceMin, max: job.experienceMax } : null,
        missing: missing(job.experienceMin != null || job.experienceMax != null, 'experience') },
      postedText: { value: platformSends.posted ? job.postedText || null : null, missing: missing(!!job.postedText, 'posted') },
      origins: { value: job.origins }, likelyExternal: { value: job.likelyExternal },
    };
    // A rule skipped because the platform never sends its data, vs not stated.
    const SKIP_FIELD = { experienceFit: 'experience', freshness: 'posted', salaryFit: 'salary' };
    const ruleById = Object.fromEntries((policy.rules || []).map(r => [r.id, r]));
    const hits = result.hits.map(h => {
      if (!h.skipped) return h;
      const f = SKIP_FIELD[(ruleById[h.id] || {}).measure];
      return { ...h, skipReason: f && !platformSends[f] ? 'notSent' : 'other' };
    });

    res.json({
      policy: { id: policy.id, name: policy.name, version: policy.version, builtin: !!policy.builtin },
      platform: { id: platform, label: labelOf(platform), sends: platformSends },
      job: { id: String(doc._id), data, overridden: !!(overrides && Object.keys(overrides).length) },
      result: { ...result, hits },
      checks, decision,
      stored: { score: doc.score ?? null, coverage: doc.scoreCoverage ?? null, scoredBy: doc.scoredBy || null, approval: doc.approval },
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
