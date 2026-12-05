#!/usr/bin/env node
/**
 * The command palette's search (routes/search.js), end to end against a DEV database.
 *
 * Mounts the real router on a throwaway port with a stub that sets req.userId — so no
 * sign-in email is sent — plants rows for two fabricated users, and checks:
 *   - each kind of record is found for its owner, and never for the other user
 *   - soft-deleted rows stay hidden
 *   - short queries return nothing, regex characters don't throw
 *   - /targets picks by bucket/company and ignores operator-shaped input
 *
 *   node scripts/test-search.js
 */
require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');

const URI = process.env.MONGODB_URI_DEV;
const ME = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();
const TAG = `zq${Date.now().toString(36)}`; // unique enough to only match our rows

let pass = 0, fail = 0;
const ok = (label, cond, detail = '') => {
  if (cond) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + (detail ? '  << ' + detail : '')); }
};

async function main() {
  if (!URI) throw new Error('MONGODB_URI_DEV is not set');
  if (/prod/i.test(URI)) throw new Error('Refusing to run against a production URI');
  await mongoose.connect(URI, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;

  const app = express();
  app.use((req, _res, next) => { req.userId = req.headers['x-user'] === 'other' ? OTHER : ME; next(); });
  app.use('/api/search', require('../routes/search'));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, who = 'me') => {
    const r = await fetch(base + path, { headers: { 'x-user': who } });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  const now = new Date();
  const past = new Date(now.getTime() - 86400000);
  const docs = {
    contacts: [
      { userId: ME, name: `Asha ${TAG}`, email: `asha@${TAG}.com`, company: `${TAG} Labs`, status: 'sent', approvalStatus: 'approved',
        action: { state: 'waiting', dueAt: past, since: past, reason: 'no-response' }, createdAt: now, updatedAt: now },
      { userId: ME, name: `Gone ${TAG}`, email: `gone@${TAG}.com`, company: `${TAG} Labs`, status: 'sent', approvalStatus: 'approved', deleted: true, createdAt: now, updatedAt: now },
      { userId: OTHER, name: `Other ${TAG}`, email: `other@${TAG}.com`, company: `${TAG} Labs`, status: 'sent', approvalStatus: 'approved',
        action: { state: 'waiting', dueAt: past, since: past }, createdAt: now, updatedAt: now },
    ],
    leads: [{ userId: ME, authorName: `Lead ${TAG}`, email: `lead@${TAG}.com`, company: `${TAG} Labs`, dedupeKey: `e:lead@${TAG}.com`, fitScore: 5, status: 'new', createdAt: now, updatedAt: now }],
    naukrijobs: [{ userId: ME, sourceKey: `naukri:${TAG}`, sourceId: TAG, title: `Backend ${TAG}`, company: `${TAG} Labs`, approval: 'pending', applyStatus: 'none', platform: 'naukri', createdAt: now, updatedAt: now }],
    interviews: [{ userId: ME, name: `Ravi ${TAG}`, company: `${TAG} Labs`, status: 'scheduled', sourceType: 'manual', createdAt: now, updatedAt: now }],
    campaigns: [{ userId: ME, name: `Campaign ${TAG}`, templateKey: 'x', status: 'running', createdAt: now, updatedAt: now }],
    templates: [{ userId: ME, key: `tpl-${TAG}`, name: `Template ${TAG}`, subject: 'Hi', body: 'b', createdAt: now, updatedAt: now }],
  };
  const planted = [];
  for (const [col, rows] of Object.entries(docs)) {
    for (const d of rows) planted.push([col, (await db.collection(col).insertOne(d)).insertedId]);
  }

  try {
    let r = await get(`/api/search?q=${TAG}&limit=10`);
    const types = new Set((r.body?.results || []).map(x => x.type));
    ok('200 with results', r.status === 200, JSON.stringify(r.body).slice(0, 200));
    for (const t of ['contact', 'lead', 'job', 'interview', 'campaign', 'template', 'company']) ok(`finds ${t}`, types.has(t), [...types].join(','));
    ok('hides deleted rows', !(r.body.results || []).some(x => x.title.startsWith('Gone')));
    ok("hides the other user's rows", !(r.body.results || []).some(x => x.title.startsWith('Other')));
    const company = r.body.results.find(x => x.type === 'company');
    ok('company key is a domain key', company && company.id === `d:${TAG}.com`, company && company.id);
    ok('reports timing', typeof r.body.tookMs === 'number');

    r = await get(`/api/search?q=${TAG}`, 'other');
    ok("other user sees only their own", r.body.results.filter(x => x.type === 'contact').every(x => x.title.startsWith('Other')));

    r = await get('/api/search?q=a');
    ok('1-char query returns nothing', r.status === 200 && r.body.results.length === 0);
    r = await get(`/api/search?q=${encodeURIComponent('a.*(')}`);
    ok('regex characters are literal', r.status === 200);
    r = await get(`/api/search?q=${TAG}&types=template`);
    ok('types= narrows the kinds', r.body.results.length && r.body.results.every(x => x.type === 'template'));

    r = await get(`/api/search/targets?type=contact&bucket=follow-up&company=${TAG}`);
    ok('targets: follow-up bucket by company', r.status === 200 && r.body.count === 1 && r.body.items[0].title.startsWith('Asha'), JSON.stringify(r.body));
    r = await get(`/api/search/targets?type=contact&bucket=needs-you&company=${TAG}`);
    ok('targets: other buckets exclude it', r.body.count === 0);
    r = await get(`/api/search/targets?type=interview&company=${TAG}&status=scheduled`);
    ok('targets: interviews by status', r.body.count === 1);
    r = await get(`/api/search/targets?type=job&approval=pending&q=${TAG}`);
    ok('targets: jobs by approval', r.body.count === 1);
    r = await get(`/api/search/targets?type=contact&company[$ne]=zzz`);
    ok('targets: operator-shaped filters ignored', r.status === 200);
    r = await get('/api/search/targets?type=nope');
    ok('targets: unknown type is 400', r.status === 400);
  } finally {
    for (const [col, id] of planted) await db.collection(col).deleteOne({ _id: id });
    server.close();
    await mongoose.disconnect();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
