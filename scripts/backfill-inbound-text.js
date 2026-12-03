#!/usr/bin/env node
/**
 * One-time catch-up: replies that arrived HTML-only (no text/plain part) were stored
 * with an empty `text`, so the Mailbox showed "(no content captured)" and the AI
 * draft/classifier saw nothing. Fills `text` from the stored HTML. Only empty text
 * is filled; nothing else changes. Re-running is harmless.
 *
 *   node scripts/backfill-inbound-text.js               # dry run
 *   node scripts/backfill-inbound-text.js --execute
 *   node scripts/backfill-inbound-text.js --env=prod --execute
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { htmlToText } = require('../lib/discovery/website');

const args = process.argv.slice(2);
const execute = args.includes('--execute');
const envArg = (args.find(a => a.startsWith('--env=')) || '').slice(6);
const env = envArg || (process.env.NODE_ENV === 'prod' ? 'prod' : 'dev');
const URI = env === 'prod' ? process.env.MONGODB_URI_PROD : process.env.MONGODB_URI_DEV;

(async () => {
  if (!URI) throw new Error(`No database URI for env=${env}`);
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(URI);
  const col = mongoose.connection.db.collection('contacts');
  console.log(`env=${env} ${execute ? 'EXECUTE' : 'dry run'}`);

  const empty = { $in: ['', null] };
  const docs = await col.find(
    { thread: { $elemMatch: { direction: 'inbound', text: empty, html: { $nin: ['', null] } } } },
    { projection: { email: 1, thread: 1 } },
  ).toArray();

  let entries = 0, updated = 0;
  for (const d of docs) {
    const set = {};
    d.thread.forEach((t, i) => {
      if (t.direction !== 'inbound' || t.text || !t.html) return;
      const text = htmlToText(t.html);
      if (!text) return;
      set[`thread.${i}.text`] = text;
      entries++;
      console.log(`  ${d.email} @${new Date(t.at).toISOString().slice(0, 16)}: ${text.slice(0, 70).replace(/\n/g, ' ⏎ ')}…`);
    });
    if (execute && Object.keys(set).length) {
      const r = await col.updateOne({ _id: d._id }, { $set: set });
      updated += r.modifiedCount;
    }
  }
  console.log(`contacts: ${docs.length}  messages to fill: ${entries}${execute ? `  contacts updated: ${updated}` : ''}`);
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
