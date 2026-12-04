#!/usr/bin/env node
/**
 * One-time migration: the auto-approve minimum score moves from each
 * platform's apply settings into its scoring policy (Rule engine, 2026-12).
 *
 * For every platform still on the built-in Default policy whose old
 * apply.autoApproveMinScore is not Default's 80, it creates (or reuses) a
 * policy "Default · auto at N" — the default rules with that minimum — assigns
 * it, and resets the old field to 80. Behaviour is unchanged: the same jobs
 * pass the same bar. Platforms already on a policy of their own are left alone.
 *
 * Idempotent: a second run finds nothing to do.
 *
 * Connects with mongoose.connect() rather than require('../db'): db.js fires
 * its backfills on connect, and a dry run must not write.
 *
 *   node scripts/migrate-scoring-policies.js --env=dev
 *   node scripts/migrate-scoring-policies.js --env=dev --execute
 *   node scripts/migrate-scoring-policies.js --env=prod            (dry run)
 *   node scripts/migrate-scoring-policies.js --env=prod --execute
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { defaultPolicyCopy, DEFAULT_ID, DEFAULT_POLICY } = require('../lib/jobScore/defaults');
const { cleanPolicy } = require('../lib/jobScore/validate');
const { PLATFORM_IDS, labelOf } = require('../lib/platforms');

const args = process.argv.slice(2);
const flag = (name) => args.some(a => a === `--${name}`);
const value = (name) => {
  const hit = args.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const EXECUTE = flag('execute');
const ENV = value('env') === 'dev' ? 'dev' : 'prod';
const URI = ENV === 'dev' ? process.env.MONGODB_URI_DEV : process.env.MONGODB_URI_PROD;
const DEFAULT_MIN = DEFAULT_POLICY.autoApproveMinScore;

// Where a platform's settings live on the raw config document.
const siteOf = (cfg, p) => (p === 'naukri' ? cfg : ((cfg.platforms || {})[p] || {}));
const pathOf = (p, field) => (p === 'naukri' ? field : `platforms.${p}.${field}`);

async function main() {
  if (!URI) throw new Error(`MONGODB_URI_${ENV.toUpperCase()} is not set`);
  await mongoose.connect(URI, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;
  const configs = db.collection('naukriconfigs');
  const policies = db.collection('scoringpolicies');
  console.log(`${EXECUTE ? 'Migrating' : 'Dry run against'} the ${ENV} database\n`);
  if (EXECUTE) await policies.createIndex({ userId: 1, name: 1 }, { unique: true });

  let created = 0, reused = 0, assigned = 0, untouched = 0;
  const planned = new Map(); // dry run: policies it would have created, so counts match a real run
  const cursor = configs.find({}, { projection: { userId: 1, apply: 1, scoringPolicyId: 1, platforms: 1 } });
  for await (const cfg of cursor) {
    for (const p of PLATFORM_IDS) {
      const site = siteOf(cfg, p);
      const current = site.scoringPolicyId || DEFAULT_ID;
      const min = site.apply && site.apply.autoApproveMinScore;
      if (current !== DEFAULT_ID || min == null || min === DEFAULT_MIN) { untouched++; continue; }

      const name = `Default · auto at ${min}`;
      let policy = planned.get(`${cfg.userId}:${name}`) || await policies.findOne({ userId: cfg.userId, name });
      if (policy) reused++;
      else {
        const { policy: clean, errors } = cleanPolicy({ ...defaultPolicyCopy(), name, autoApproveMinScore: min,
          description: `The default rules, auto-approving from ${min} as ${labelOf(p)} did before policies.` });
        if (errors.length) throw new Error(errors.join('; '));
        const now = new Date();
        const doc = { userId: cfg.userId, ...clean, version: 1, createdAt: now, updatedAt: now };
        if (EXECUTE) { const r = await policies.insertOne(doc); policy = { ...doc, _id: r.insertedId }; }
        else policy = { ...doc, _id: '(new)' };
        planned.set(`${cfg.userId}:${name}`, policy);
        created++;
      }
      console.log(`  user ${cfg.userId}  ${labelOf(p).padEnd(10)} min ${min} → "${name}"${EXECUTE ? '' : ' (dry run)'}`);
      if (EXECUTE) {
        await configs.updateOne({ _id: cfg._id }, { $set: {
          [pathOf(p, 'scoringPolicyId')]: String(policy._id),
          [pathOf(p, 'apply.autoApproveMinScore')]: DEFAULT_MIN,
        } });
      }
      assigned++;
    }
  }
  console.log(`\n${assigned} platform(s) moved to their own policy · ${created} policies ${EXECUTE ? 'created' : 'to create'} · ${reused} reused · ${untouched} left as they are`);
  if (!EXECUTE && assigned) console.log('Nothing written. Add --execute to apply.');
}

main().then(() => mongoose.disconnect()).catch(async (e) => { console.error(e.message); await mongoose.disconnect(); process.exit(1); });
