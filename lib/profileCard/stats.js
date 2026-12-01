// Live numbers for a profile card, fetched in the background (daily cron, a
// save that changes a coding link, or the owner's "Refresh now") and stored on
// the card. A visit never waits on GitHub or LeetCode.
//
// Every fetcher resolves { ok, data } or { ok: false, error } and never throws:
// one site being down must not lose the others' numbers. On failure the last
// good numbers stay; anything older than STALE_MS is hidden by the page instead
// of being shown as if current.

const ProfileCard = require('../../models/ProfileCard');
const { fetchJson, postJson } = require('../http');

const STALE_MS = 7 * 24 * 3600 * 1000;
const UA = { 'User-Agent': 'outreach-profile-card/1.0' };

/** The username in a platform URL, or null. */
function usernameFrom(platform, url) {
  let u;
  try { u = new URL(url); } catch (_) { return null; }
  const parts = u.pathname.split('/').filter(Boolean);
  if (platform === 'github') return parts[0] && /^[A-Za-z0-9-]{1,39}$/.test(parts[0]) ? parts[0] : null;
  if (platform === 'leetcode') {
    const name = parts[0] === 'u' ? parts[1] : parts[0];
    return name && /^[\w.-]{1,40}$/.test(name) ? name : null;
  }
  if (platform === 'codeforces') {
    const name = parts[0] === 'profile' ? parts[1] : null;
    return name && /^[\w.-]{1,40}$/.test(name) ? name : null;
  }
  return null;
}

async function github(user) {
  const headers = { ...UA, Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const [profile, repos] = await Promise.all([
    fetchJson(`https://api.github.com/users/${encodeURIComponent(user)}`, { headers, retries: 1 }),
    fetchJson(`https://api.github.com/users/${encodeURIComponent(user)}/repos?per_page=100&type=owner&sort=pushed`, { headers, retries: 1, maxBytes: 4 * 1024 * 1024 }),
  ]);
  if (!profile.ok) return { ok: false, error: profile.status === 404 ? 'GitHub user not found' : `GitHub: ${profile.error || profile.status}` };
  const counts = new Map();
  let stars = 0;
  for (const r of (repos.ok && Array.isArray(repos.data) ? repos.data : [])) {
    if (r.fork) continue;
    stars += r.stargazers_count || 0;
    if (r.language) counts.set(r.language, (counts.get(r.language) || 0) + 1);
  }
  return {
    ok: true,
    data: {
      repos: profile.data.public_repos || 0,
      followers: profile.data.followers || 0,
      stars,
      languages: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([l]) => l),
    },
  };
}

const LC_QUERY = `query($username: String!) {
  matchedUser(username: $username) { submitStatsGlobal { acSubmissionNum { difficulty count } } }
  userContestRanking(username: $username) { rating }
}`;

async function leetcode(user) {
  const res = await postJson('https://leetcode.com/graphql', {
    body: { query: LC_QUERY, variables: { username: user } },
    headers: { ...UA, Referer: 'https://leetcode.com/', 'Content-Type': 'application/json' },
    retries: 1, retryOn: [429, 500, 502, 503, 504],
  });
  // LeetCode turns away many automated requests (403/499). That is reported, not
  // worked around: the card just leaves the LeetCode tile out.
  if (!res.ok) {
    return { ok: false, error: [403, 429, 499].includes(res.status) ? 'LeetCode refused the request (it limits automated access). Try again later.' : `LeetCode: ${res.error || res.status}` };
  }
  const mu = res.data && res.data.data && res.data.data.matchedUser;
  if (!mu) return { ok: false, error: 'LeetCode user not found' };
  const by = Object.fromEntries((mu.submitStatsGlobal.acSubmissionNum || []).map(x => [x.difficulty, x.count]));
  const contest = res.data.data.userContestRanking;
  return {
    ok: true,
    data: {
      total: by.All || 0, easy: by.Easy || 0, medium: by.Medium || 0, hard: by.Hard || 0,
      rating: contest && contest.rating ? Math.round(contest.rating) : null,
    },
  };
}

async function codeforces(user) {
  const res = await fetchJson(`https://codeforces.com/api/user.info?handles=${encodeURIComponent(user)}`, { headers: UA, retries: 1 });
  if (!res.ok || !res.data || res.data.status !== 'OK') {
    const comment = res.data && res.data.comment;
    // Codeforces answers an unknown handle with 400.
    if (res.status === 400 || (comment && /not found/i.test(comment))) return { ok: false, error: 'Codeforces user not found' };
    return { ok: false, error: `Codeforces: ${comment || res.error || res.status}` };
  }
  const u = res.data.result[0] || {};
  return { ok: true, data: { rating: u.rating || null, maxRating: u.maxRating || null, rank: u.rank || null } };
}

const FETCHERS = { github, leetcode, codeforces };
const STAT_PLATFORMS = Object.keys(FETCHERS);

/**
 * Refresh one card's stats and store them. Platforms without a link are cleared.
 * @returns the stored stats object
 */
async function refreshStats(cardId) {
  const card = await ProfileCard.findById(cardId, { links: 1, stats: 1 }).lean();
  if (!card) return null;
  const prev = card.stats || {};
  const next = { errors: {}, refreshedAt: new Date() };
  await Promise.all(STAT_PLATFORMS.map(async (p) => {
    const link = (card.links || []).find(l => l.platform === p);
    const user = link && usernameFrom(p, link.url);
    if (!user) return;   // no link (or an unrecognisable one): nothing to show
    let r;
    try { r = await FETCHERS[p](user); } catch (err) { r = { ok: false, error: err.message }; }
    if (r.ok) next[p] = { ...r.data, user, at: new Date() };
    else {
      next.errors[p] = r.error;
      // Keep the last good numbers, but only for the same account.
      if (prev[p] && prev[p].user === user) next[p] = prev[p];
    }
  }));
  await ProfileCard.updateOne({ _id: cardId }, { $set: { stats: next } });
  return next;
}

/** Stats fresh enough to show, per platform; stale or missing ones are dropped. */
function freshStats(stats) {
  const out = {};
  for (const p of STAT_PLATFORMS) {
    const s = stats && stats[p];
    if (s && s.at && Date.now() - new Date(s.at).getTime() < STALE_MS) out[p] = s;
  }
  return out;
}

module.exports = { refreshStats, freshStats, usernameFrom, STAT_PLATFORMS, STALE_MS };
