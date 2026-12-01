// Scheduled upkeep for published profile cards:
//   daily 05:30 IST   refresh live stats (GitHub / LeetCode / Codeforces)
//   Mondays 07:00 IST check that every link still resolves
// Each sweep fans out one event per card, so one slow site or one bad card is a
// single failed (and retried) run rather than the whole sweep. Idle-paused
// accounts are skipped, like every other scheduled job (lib/idlePause.js).

const mongoose = require('mongoose');
const { inngest } = require('../../inngest');
const db = require('../../db');
const ProfileCard = require('../../models/ProfileCard');
const { filterActive } = require('../idlePause');
const { refreshStats, STAT_PLATFORMS } = require('./stats');
const { checkCardLinks } = require('./health');

const ensureDb = async () => { if (mongoose.connection.readyState !== 1) await db.connect(); };

/** Published cards of active accounts, optionally only those with a link on one of `platforms`. */
async function cardsToVisit(platforms) {
  const filter = { published: true };
  if (platforms) filter['links.platform'] = { $in: platforms };
  const cards = await ProfileCard.find(filter, { _id: 1, userId: 1 }).lean();
  const active = new Set(await filterActive(cards.map(c => String(c.userId))));
  return cards.filter(c => active.has(String(c.userId))).map(c => String(c._id));
}

const profileCardStatsDaily = inngest.createFunction(
  { id: 'profile-card-stats-daily', triggers: [{ cron: 'TZ=Asia/Kolkata 30 5 * * *' }] },
  async ({ step }) => {
    const ids = await step.run('find-cards', async () => { await ensureDb(); return cardsToVisit(STAT_PLATFORMS); });
    if (ids.length) await step.sendEvent('fan-out', ids.map(cardId => ({ name: 'profile-card/stats.refresh', data: { cardId } })));
    return { cards: ids.length };
  },
);

const profileCardStatsRefresh = inngest.createFunction(
  // Spread out so GitHub's unauthenticated limit (60 an hour per IP) is not spent in one burst.
  { id: 'profile-card-stats-refresh', concurrency: { limit: 2 }, throttle: { limit: 20, period: '1m' }, retries: 2, triggers: [{ event: 'profile-card/stats.refresh' }] },
  async ({ event, step }) => step.run('refresh', async () => {
    await ensureDb();
    const stats = await refreshStats(event.data.cardId);
    return { errors: stats ? Object.keys(stats.errors || {}).length : 0 };
  }),
);

const profileCardLinksWeekly = inngest.createFunction(
  { id: 'profile-card-links-weekly', triggers: [{ cron: 'TZ=Asia/Kolkata 0 7 * * 1' }] },
  async ({ step }) => {
    const ids = await step.run('find-cards', async () => { await ensureDb(); return cardsToVisit(null); });
    if (ids.length) await step.sendEvent('fan-out', ids.map(cardId => ({ name: 'profile-card/links.check', data: { cardId } })));
    return { cards: ids.length };
  },
);

const profileCardLinksCheck = inngest.createFunction(
  { id: 'profile-card-links-check', concurrency: { limit: 3 }, retries: 1, triggers: [{ event: 'profile-card/links.check' }] },
  async ({ event, step }) => step.run('check', async () => {
    await ensureDb();
    const health = await checkCardLinks(event.data.cardId) || {};
    return { broken: Object.values(health).filter(h => h.status === 'broken').length };
  }),
);

module.exports = { profileCardStatsDaily, profileCardStatsRefresh, profileCardLinksWeekly, profileCardLinksCheck };
