// POST /api/command/interpret — the palette's "Ask": a sentence in, proposed actions out.
//
// This route never changes anything. The AI only picks from lib/command/catalog.js,
// validateIntent drops whatever it made up, and the client shows the records each
// intent would touch and waits for the user to confirm before running it through the
// same command a click would.
const express = require('express');
const breaker = require('../lib/classify/breaker');
const { chainFor, breakerKeyOf } = require('../lib/classify/providers');
const { KIND, retryAfterMs } = require('../lib/classify/providers/kinds');
const { deadline } = require('../lib/http');
const { newRunId } = require('../lib/aiCallLog');
const { describeCatalog, MAX_INTENTS } = require('../lib/command/catalog');
const { validateIntent } = require('../lib/command/validateIntent');

const router = express.Router();

const PER_USER_PER_MIN = 20;
const MAX_TEXT = 300;
const TOTAL_BUDGET_MS = 20_000;
const PER_ATTEMPT_MS = 12_000;
const COOLDOWN_MS = { [KIND.RATE_LIMITED]: 60_000, [KIND.AUTH]: 60 * 60_000, [KIND.TRANSIENT]: 15_000 };
const counts = new Map();   // userId -> { start, n }

function istToday(now) {
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  const weekday = ist.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  return `${ist.toISOString().slice(0, 10)} (${weekday})`;
}

function systemPrompt(now) {
  return `You turn a job seeker's short command into actions for their outreach app.
Reply with JSON only, no prose and no code fences, in exactly one of these shapes:
{"intents":[{"action":"<id>","target":{"type":"<type>","filters":{...}},"args":{...}}],"explain":"<one short sentence of what will happen>"}
{"unsupported":true,"explain":"<one short sentence why>"}

Rules:
- Use only the actions, argument values and filters listed below. Never invent ids, values or filters.
- At most ${MAX_INTENTS} intents. Leave out "target" for actions whose target is none.
- A company the user names goes in filters.company. A person's name goes in filters.q.
- Dates are YYYY-MM-DD in India time. Today is ${istToday(now)}. "Monday" means the next Monday after today; "next week" means next Monday.
- "follow-ups" are contacts in bucket follow-up; "replies"/"needs me" are bucket needs-you.
- Sending email, applying to jobs and deleting are not available: answer unsupported.

${describeCatalog()}`;
}

router.post('/interpret', async (req, res) => {
  // Reading, not doing: the AiCall row is the record, so keep it off the Logs page.
  req.skipAudit = true;

  const key = String(req.userId);
  const nowMs = Date.now();
  const c = counts.get(key);
  if (!c || nowMs - c.start > 60_000) counts.set(key, { start: nowMs, n: 1 });
  else if (++c.n > PER_USER_PER_MIN) return res.status(429).json({ error: 'Too many requests — wait a minute and try again.' });

  const text = String(req.body?.text || '').trim().slice(0, MAX_TEXT);
  if (text.length < 3) return res.status(400).json({ error: 'Say what you want to do.' });

  const chain = await chainFor(req.userId);
  if (!chain.length) return res.json({ unavailable: 'no-ai-key' });

  const now = new Date();
  const system = systemPrompt(now);
  const budget = deadline(TOTAL_BUDGET_MS);
  const runId = newRunId();
  let tried = 0;
  let lastError = null;

  for (const provider of chain) {
    if (typeof provider.complete !== 'function' || breaker.blocked(breakerKeyOf(provider))) continue;
    const remaining = budget.remaining();
    if (remaining < 2_000) break;
    const r = await provider.complete(
      { system, prompt: text, maxTokens: 400, temperature: 0 },
      { timeoutMs: Math.min(PER_ATTEMPT_MS, remaining), signal: budget.signal, logAs: { userId: req.userId, feature: 'command', runId, attempt: ++tried } },
    );
    if (r.kind === KIND.OK) return res.json(validateIntent(r.text, { now }));
    lastError = `${provider.name}: ${r.error || r.kind}`;
    if (r.kind === KIND.ABORTED) break;
    const cooldown = COOLDOWN_MS[r.kind];
    if (cooldown) breaker.trip(breakerKeyOf(provider), r.retryAfterMs ?? retryAfterMs(r.retryAfter) ?? cooldown, r.kind);
  }
  if (chain.every(p => p.keySource === 'user')) {
    return res.status(502).json({ error: `None of your AI keys worked — check them in Settings → AI keys. (${lastError || 'all cooling down'})` });
  }
  res.status(502).json({ error: `The AI is busy right now — try again shortly. (${lastError || 'no provider available'})` });
});

module.exports = router;
