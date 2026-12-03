#!/usr/bin/env node
/**
 * One-time catch-up for {{jobLink}}: contacts created from a job (they carry
 * naukriJobId) before Contact.jobUrl existed get the posting's URL copied from the
 * job. Only fills an empty jobUrl; never overwrites. Re-running is harmless.
 *
 * Dry run lists what it would set; --execute writes.
 *
 *   node scripts/backfill-contact-joburl.js
 *   node scripts/backfill-contact-joburl.js --execute
 *   node scripts/backfill-contact-joburl.js --env=dev --execute
 */
require('dotenv').config();
const mongoose = require('mongoose');

const args = process.argv.slice(2);
const flag = (name) => args.some(a => a === `--${name}`);
const value = (name) => {
  const hit = args.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const env = value('env') || (process.env.NODE_ENV === 'prod' ? 'prod' : 'dev');
const URI = env === 'prod' ? process.env.MONGODB_URI_PROD : process.env.MONGODB_URI_DEV;
const execute = flag('execute');

(async () => {
  if (!URI) throw new Error(`No database URI for env=${env}`);
  // Never build indexes from a one-off script.
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(URI);
  const db = mongoose.connection.db;
  console.log(`env=${env} ${execute ? 'EXECUTE' : 'dry run'}`);

  const contacts = await db.collection('contacts').find(
    { naukriJobId: { $exists: true, $nin: [null, ''] }, $or: [{ jobUrl: { $exists: false } }, { jobUrl: { $in: [null, ''] } }], deleted: { $ne: true } },
    { projection: { userId: 1, naukriJobId: 1, email: 1 } },
  ).toArray();
  const ids = [...new Set(contacts.map(c => String(c.naukriJobId)).filter(id => mongoose.isValidObjectId(id)))];
  const jobs = await db.collection('naukrijobs').find(
    { _id: { $in: ids.map(id => new mongoose.Types.ObjectId(id)) } },
    { projection: { userId: 1, url: 1 } },
  ).toArray();
  const jobById = new Map(jobs.map(j => [String(j._id), j]));

  const ops = [];
  let noJob = 0, noUrl = 0;
  for (const c of contacts) {
    const j = jobById.get(String(c.naukriJobId));
    // Same account only: a job id is never trusted across users.
    if (!j || String(j.userId) !== String(c.userId)) { noJob++; continue; }
    if (!/^https?:\/\/\S+$/i.test(j.url || '') || j.url.length > 500) { noUrl++; continue; }
    ops.push({ updateOne: { filter: { _id: c._id, $or: [{ jobUrl: { $exists: false } }, { jobUrl: { $in: [null, ''] } }] }, update: { $set: { jobUrl: j.url } } } });
  }
  console.log(`contacts from a job without a link: ${contacts.length}`);
  console.log(`  would set: ${ops.length}   job missing: ${noJob}   job has no URL: ${noUrl}`);
  if (execute && ops.length) {
    const r = await db.collection('contacts').bulkWrite(ops, { ordered: false });
    console.log(`  updated: ${r.modifiedCount}`);
  }
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
