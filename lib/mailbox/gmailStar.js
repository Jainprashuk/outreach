/**
 * Keeps a Mailbox conversation's "important" flag and Gmail's star in step, both ways.
 *
 * Gmail's star is the IMAP \Flagged flag. A conversation shows starred in Gmail when any of
 * its messages carries it, so starring sets it on every message of the Gmail thread and
 * unstarring clears it from all of them.
 *
 *  - setGmailStar: app → Gmail, right after you star/unstar in the Mailbox.
 *  - syncStars:    run by the mailbox scan. Retries pushes that failed, then pulls stars
 *                  you added or removed in Gmail back into the app.
 */
const Contact = require('../../models/Contact');
const { getSenderFor } = require('../mailer');
const { cleanMsgId, messageIdKeys } = require('../mailboxContacts');

const FLAG = '\\Flagged';
const PUSH_TIMEOUT_MS = 20000;
const STAR_FIELDS = { _id: 1, messageId: 1, 'thread.messageId': 1, important: 1 };

// Same lookup as the scan's specialFolder: Gmail folder names depend on the account's language.
const allMailPath = (boxes) => (boxes.find(b => b.specialUse === '\\All') || {}).path || '[Gmail]/All Mail';

/**
 * Sets or clears the star on the Gmail conversation holding this contact's mail.
 * The All Mail folder must already be open/locked on `client`. Returns 'ok' or 'not-found'.
 */
async function flagConversation(client, contact, on) {
  const ids = messageIdKeys(contact);
  let uids = [];
  for (const id of ids) {
    const hit = await client.search({ header: { 'message-id': id } }, { uid: true });
    if (hit && hit.length) { uids = hit; break; }
  }
  if (!uids.length) return 'not-found';

  // Widen to the whole Gmail thread, so mail the app never stored is starred too.
  try {
    const msg = await client.fetchOne(uids[0], { threadId: true }, { uid: true });
    if (msg?.threadId) {
      const inThread = await client.search({ threadId: msg.threadId }, { uid: true });
      if (inThread && inThread.length) uids = inThread;
    }
  } catch (_) { /* keep the uids found by message id */ }

  if (on) await client.messageFlagsAdd(uids, [FLAG], { uid: true });
  else await client.messageFlagsRemove(uids, [FLAG], { uid: true });
  return 'ok';
}

const newClient = (sender, userId) => {
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({
    host: 'imap.gmail.com', port: 993, secure: true,
    auth: { user: sender.email, pass: sender.appPassword },
    logger: false,
  });
  // Without a listener a dropped socket's 'error' event would kill the process.
  client.on('error', (err) => console.error(`[gmail-star] IMAP connection error for user ${userId}: ${err.message}`));
  return client;
};

/**
 * App → Gmail for one conversation. Never throws.
 * @returns {Promise<'ok'|'not-found'|'skipped'|'failed'>}
 */
async function setGmailStar(userId, contact, on) {
  let sender;
  try { sender = await getSenderFor(userId); } catch (_) { return 'failed'; }
  if (!sender.email || !sender.appPassword) return 'skipped';

  const client = newClient(sender, userId);
  const work = (async () => {
    await client.connect();
    const lock = await client.getMailboxLock(allMailPath(await client.list()));
    try {
      return await flagConversation(client, contact, on);
    } finally {
      lock.release();
    }
  })();
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), PUSH_TIMEOUT_MS); });
  try {
    return await Promise.race([work, timeout]);
  } catch (err) {
    console.error(`[gmail-star] could not ${on ? 'star' : 'unstar'} contact ${contact._id} in Gmail: ${err.message}`);
    return 'failed';
  } finally {
    clearTimeout(timer);
    work.catch(() => {}); // the race may have left it running; its failure is already handled
    try { await client.logout(); } catch (_) {}
  }
}

/**
 * Run by the mailbox scan on its already-connected client.
 *  1. Pushes stars whose earlier push failed (importantGmailPending).
 *  2. Marks conversations important when any of their mail is starred in Gmail, and clears
 *     the flag from ones whose star was in Gmail and is gone now.
 * Only conversations the Mailbox already knows are touched; other starred mail is ignored,
 * and nothing in Gmail is unstarred by this pull.
 */
async function syncStars(client, boxes, userId) {
  const startedAt = new Date();
  const lock = await client.getMailboxLock(allMailPath(boxes));
  try {
    // 1. Retry failed pushes — your choice in the app wins over Gmail's older state.
    const pending = await Contact.find(
      { userId, deleted: { $ne: true }, importantGmailPending: true }, STAR_FIELDS,
    ).lean();
    for (const c of pending) {
      try {
        const r = await flagConversation(client, c, !!c.important);
        await Contact.updateOne({ _id: c._id, userId }, {
          $set: { importantGmailPending: false, importantInGmail: r === 'ok' && !!c.important },
        });
      } catch (err) {
        console.error(`[gmail-star] retry failed for contact ${c._id}: ${err.message}`);
      }
    }

    // 2. Gmail → app.
    const uids = await client.search({ flagged: true }, { uid: true });
    const refs = new Set();
    if (uids && uids.length) {
      for await (const msg of client.fetch(uids, { uid: true, envelope: true, headers: ['references'] }, { uid: true })) {
        const header = msg.headers ? msg.headers.toString('utf8') : '';
        for (const id of (header.match(/<[^>]+>/g) || [])) refs.add(cleanMsgId(id));
        if (msg.envelope?.messageId) refs.add(cleanMsgId(msg.envelope.messageId));
        if (msg.envelope?.inReplyTo) refs.add(cleanMsgId(msg.envelope.inReplyTo));
      }
    }
    refs.delete(null);
    const ids = [...refs];
    const withBrackets = ids.map(id => `<${id}>`);

    const starredIds = ids.length
      ? (await Contact.find({
        userId, deleted: { $ne: true },
        $or: [
          { messageId: { $in: [...ids, ...withBrackets] } },
          { 'thread.messageId': { $in: [...ids, ...withBrackets] } },
        ],
      }, { _id: 1 }).lean()).map(c => c._id)
      : [];

    const base = { userId, deleted: { $ne: true }, importantGmailPending: { $ne: true } };
    const added = starredIds.length
      ? await Contact.updateMany(
        { ...base, _id: { $in: starredIds }, important: { $ne: true } },
        { $set: { important: true, importantAt: new Date(), importantInGmail: true } },
      )
      : { modifiedCount: 0 };
    if (starredIds.length) {
      await Contact.updateMany({ ...base, _id: { $in: starredIds }, important: true, importantInGmail: { $ne: true } },
        { $set: { importantInGmail: true } });
    }
    // Only stars known to have been in Gmail can have been removed there. A star you set
    // in the app on mail Gmail doesn't have is left alone, and so is one set after this
    // scan read Gmail's stars.
    const removed = await Contact.updateMany(
      { ...base, _id: { $nin: starredIds }, important: true, importantInGmail: true, importantAt: { $lt: startedAt } },
      { $set: { important: false, importantAt: null, importantInGmail: false } },
    );
    return { retried: pending.length, starred: added.modifiedCount || 0, unstarred: removed.modifiedCount || 0 };
  } finally {
    lock.release();
  }
}

module.exports = { setGmailStar, syncStars, flagConversation };
