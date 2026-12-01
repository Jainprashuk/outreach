/**
 * The words of every lifecycle email. Each builder returns { subject, text, html }.
 *
 * The look lives in lib/emailLayout.js, shared with the sign-in and campaign
 * emails; this file only decides what each email says.
 */
const L = require('../emailLayout');
const { appUrl } = require('./unsubscribe');
const { labelFor } = require('../reportPeriod');

const e = L.escapeHtml;
const n = (v) => Number(v || 0).toLocaleString('en-IN');
const when = (d) => new Date(d).toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
});
const shortDate = (d) => new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';
const hi = (name) => (firstName(name) ? `Hi ${firstName(name)},` : 'Hi,');
const link = (path) => `${appUrl()}/app${path}`;
const plural = (count, one, many) => `${n(count)} ${count === 1 ? one : many}`;

// Every email ends the same way: it says it is system-generated, and gives an
// "Opt out" link. Where the email has its own preference that is a signed
// one-click unsubscribe; for the welcome and a report the user asked for there
// is nothing to unsubscribe from, so it opens the email settings instead.
const optOutHref = (unsub) => unsub || link('/settings');
const footerFor = (unsub) =>
  `This is a system-generated email. You can opt out by clicking <a href="${e(optOutHref(unsub))}" style="color:#6b7280;text-decoration:underline">Opt out</a>.`;
const textFooter = (unsub) =>
  `\n${L.appTextLine()}\n--\nThis is a system-generated email. You can opt out here: ${optOutHref(unsub)}`;

// ── B. Welcome ───────────────────────────────────────────────────────────────
// No promise of a weekly report here: that email is opt-in per type and may
// never be switched on, so saying "every Monday" would be untrue.
function welcome({ name, gmail }) {
  const subject = "You're ready to send on Outreach";
  const firstSteps = [
    ['Add contacts', '/add-contacts', 'upload a spreadsheet or add people one by one.'],
    ['Pick a template', '/templates', 'start from one of ours or write your own.'],
    ['Launch a campaign', '/campaigns', 'it sends a few emails a day from your Gmail, on its own.'],
  ];
  const text = `${hi(name)}

Your Gmail ${gmail || ''} is connected, so you're ready to send.

Three steps to your first emails:
${firstSteps.map(([t, p, d], i) => `${i + 1}. ${t}: ${d}\n   ${link(p)}`).join('\n')}

Handled for you: replies and bounces are tracked automatically, and every
reply is sorted (interested, not now, resume requested, needs attention) so
you know who to answer first.${textFooter(null)}`;

  const html = L.layout({
    preheader: 'Your Gmail is connected. Three steps to your first emails.',
    body: `
    ${L.heading("You're ready to send")}
    ${L.para(e(hi(name)))}
    ${L.para(`Your Gmail${gmail ? ` ${L.strong(gmail)}` : ''} is connected. Three steps to your first emails:`)}
    ${L.steps(firstSteps.map(([t, p, d]) => `<a href="${e(link(p))}" style="color:#111827;font-weight:600;text-decoration:none">${e(t)}</a><span style="color:#6b7280"> — ${e(d)}</span>`))}
    ${L.button(link('/add-contacts'), 'Add your first contacts')}
    ${L.label('Handled for you')}
    ${L.para('Replies and bounces are tracked automatically, and every reply is sorted — interested, not now, resume requested or needs attention — so you know who to answer first.', { last: true })}`,
    footer: footerFor(null),
  });
  return { subject, text, html };
}

// ── A. Setup reminder ────────────────────────────────────────────────────────
function setupReminder({ name, missing, unsub }) {
  const needsGmail = missing.includes('gmail');
  const needsIdentity = missing.includes('identity');
  const both = needsGmail && needsIdentity;
  const subject = both ? 'Two quick steps and you can start sending'
    : needsGmail ? 'One step left: connect your Gmail' : 'One step left: add your name';

  const SECURITY = 'https://myaccount.google.com/security';
  const APP_PASSWORDS = 'https://myaccount.google.com/apppasswords';
  const text = `${hi(name)}

You're ${both ? 'two quick steps' : 'one step'} away from sending your first email on Outreach.
${needsGmail ? `
Connect your Gmail:
1. Turn on 2-Step Verification for the Gmail account you send from: ${SECURITY}
2. Create an App Password named "Outreach": ${APP_PASSWORDS}
3. Paste the 16-character password into the Gmail step of setup.

An App Password lets Outreach send from your Gmail without your real password,
and you can revoke it from your Google account at any time.
` : ''}${needsIdentity ? '\nAdd your name so your emails are signed correctly.\n' : ''}
Finish setup: ${link('/onboarding')}${textFooter(unsub)}`;

  const html = L.layout({
    preheader: needsGmail ? 'Connect your Gmail and you can start sending.' : 'Add your name and you are ready.',
    body: `
    ${L.heading(both ? 'Two quick steps left' : 'One step left')}
    ${L.para(e(hi(name)))}
    ${L.para(`Your Outreach account is almost ready — you're ${both ? 'two quick steps' : 'one step'} away from sending your first email.`)}
    ${needsGmail ? `
    ${L.label('Connect your Gmail')}
    ${L.steps([
    `Turn on ${L.inlineLink(SECURITY, '2-Step Verification')} for the Gmail account you send from.`,
    `Create an ${L.inlineLink(APP_PASSWORDS, 'App Password')} named “Outreach”.`,
    'Paste the 16-character password into the Gmail step of setup.',
  ])}
    ${L.para('An App Password lets Outreach send from your Gmail without your real password, and you can revoke it from your Google account at any time.', { muted: true, small: true })}` : ''}
    ${needsIdentity ? `
    ${L.label('Add your name')}
    ${L.para('So your emails are signed correctly.')}` : ''}
    ${L.button(link('/onboarding'), 'Finish setup')}`,
    footer: footerFor(unsub),
  });
  return { subject, text, html };
}

// ── C. Inactivity nudge ──────────────────────────────────────────────────────
function inactive({ name, since, news, unsub }) {
  const lines = [];
  if (news.replies) {
    lines.push(`${plural(news.replies, 'new reply', 'new replies')}${news.needsAttention ? `, ${n(news.needsAttention)} ${news.needsAttention === 1 ? 'needs' : 'need'} your attention` : ''}`);
  }
  for (const c of news.finishedCampaigns) lines.push(`Campaign "${c.name}" finished`);
  if (news.upcomingInterviews) lines.push(`${plural(news.upcomingInterviews, 'interview', 'interviews')} coming up this week`);
  const idle = lines.length === 0;

  const subject = idle
    ? 'Your outreach pipeline is quiet'
    : news.replies ? `${plural(news.replies, 'new reply', 'new replies')} while you were away` : 'Here’s what happened while you were away';

  const people = news.replyPeople || [];
  const cta = idle ? ['/campaigns', 'Start a campaign'] : news.replies ? ['/mailbox', 'Read replies'] : ['/', 'Open Outreach'];
  const idleCopy = 'No emails have gone out from your account in the last few days. A campaign sends a few emails a day on its own, so it only takes a couple of minutes to get going again.';

  const text = `${hi(name)}

${idle ? idleCopy : `Here's what happened since ${shortDate(since)}:\n${lines.map(l => `- ${l}`).join('\n')}`}
${people.length ? `\n${people.map(p => `  ${p.name}${p.company ? ` (${p.company})` : ''}: ${p.label}`).join('\n')}\n` : ''}
${cta[1]}: ${link(cta[0])}${textFooter(unsub)}`;

  const html = L.layout({
    preheader: idle ? 'Start a campaign in two minutes.' : lines[0],
    body: `
    ${idle ? L.heading("It's been quiet") : L.heading('While you were away', `Since ${shortDate(since)}`)}
    ${L.para(e(hi(name)))}
    ${idle ? L.para(idleCopy) : L.bullets(lines.map(e))}
    ${people.length ? `${L.label('Who replied')}${L.rows(people.map(p => [p.name, p.label, p.company]))}` : ''}
    ${L.button(link(cta[0]), cta[1])}`,
    footer: footerFor(unsub),
  });
  return { subject, text, html };
}

// ── D. Weekly / manual report ────────────────────────────────────────────────
function delta(h, isRate) {
  if (h.delta === 0) return '';
  const abs = isRate ? `${Math.abs(h.delta)} pts` : n(Math.abs(h.delta));
  return h.delta > 0 ? `+${abs}` : `-${abs}`;
}

/** What to do next, as short lines — the report's snapshot of `todo`. */
function todoLines(stats) {
  const t = stats.todo;
  if (!t) return [];
  const w = (stats.waiting && stats.waiting.count) || 0;
  return [
    w ? `${plural(w, 'reply is', 'replies are')} waiting on your answer (Mailbox)` : '',
    t.quietInterviews ? `${plural(t.quietInterviews, 'interview has', 'interviews have')} gone quiet for 3+ days — worth a nudge` : '',
    t.followUpDue ? `${plural(t.followUpDue, 'contact is', 'contacts are')} due a follow-up` : '',
    t.jobsToReview ? `${plural(t.jobsToReview, 'job is', 'jobs are')} waiting for your review (Jobs)` : '',
    t.approvals ? `${plural(t.approvals, 'contact is', 'contacts are')} waiting for your approval before sending` : '',
    t.failedSends ? `${plural(t.failedSends, 'send', 'sends')} failed — check them in Contacts` : '',
    ...(t.failedCampaigns || []).map(c => `Campaign "${c}" stopped with an error — resume it once fixed`),
  ].filter(Boolean);
}

function report({ name, stats, unsub, manual = false }) {
  const range = labelFor({ from: new Date(stats.period.from), to: new Date(stats.period.to) });
  const h = stats.headline;
  const todo = todoLines(stats);

  // Quiet week: one line, no PDF (the caller does not attach one) — plus what
  // is still waiting, since that does not stop in a quiet week.
  if (stats.quiet && !manual) {
    const subject = `Quiet week on Outreach (${range})`;
    const text = `${hi(name)}\n\nQuiet week: no emails were sent from your account (${range}).${todo.length ? `\n\nTo do now:\n${todo.map(x => `- ${x}`).join('\n')}` : ''}\n\nStart a campaign: ${link('/campaigns')}${textFooter(unsub)}`;
    const html = L.layout({
      preheader: 'No emails were sent last week.',
      body: `
      ${L.heading('A quiet week', range)}
      ${L.para(e(hi(name)))}
      ${L.para('No emails were sent from your account this week. Start a campaign and it will send a few a day on its own.')}
      ${todo.length ? `${L.label('To do now')}${L.bullets(todo.map(e))}` : ''}
      ${L.button(link('/campaigns'), 'Start a campaign')}`,
      footer: footerFor(unsub),
    });
    return { subject, text, html };
  }

  const subject = manual ? `Your Outreach report: ${range}` : `Your outreach week: ${range}`;
  const tiles = [
    { label: 'Emails sent', value: n(h.sent.value), delta: delta(h.sent) },
    { label: 'Replies', value: n(h.replies.value), delta: delta(h.replies) },
    { label: 'Reply rate', value: `${h.replyRate.value}%`, delta: delta(h.replyRate, true) },
    { label: 'Interviews', value: n(h.interviews.value), delta: delta(h.interviews) },
  ];
  const waiting = stats.waiting.items.map(w => [w.name, w.categoryLabel, w.company]);
  const interviews = stats.upcomingInterviews.slice(0, 5)
    .map(i => [[i.company, i.role].filter(Boolean).join(' · ') || i.name, when(i.interviewAt)]);
  const sources = (stats.bySource || []).map(r => [r.label, `${n(r.sent)} sent · ${n(r.replies)} replies (${r.replyRate}%)`, r.bounced ? `${n(r.bounced)} bounced` : '']);
  const nk = stats.naukri;
  const types = (stats.replyCategories || []).map(r => `${n(r.n)} ${r.label.toLowerCase()}`).join(' · ');
  // The rest of the search in the period: job platforms, interviews, leads, Discover.
  const pipe = [];
  if (nk && (nk.applied || nk.viewed || nk.shortlisted)) {
    const by = (nk.byPlatform || []).filter(r => r.applied).map(r => `${r.label} ${n(r.applied)}`).join(', ');
    pipe.push(['Job platforms', `${plural(nk.applied, 'application', 'applications')} sent${by && (nk.byPlatform || []).length > 1 ? ` (${by})` : ''}`,
      [nk.viewed ? `${n(nk.viewed)} viewed` : '', nk.shortlisted ? `${n(nk.shortlisted)} shortlisted` : ''].filter(Boolean).join(' · ')]);
  }
  const p = stats.pipeline || {};
  const oc = stats.outcomes || {};
  if (p.interviewsNew || oc.selected || oc.rejected) {
    pipe.push(['Interviews', `${plural(p.interviewsNew || 0, 'new interview', 'new interviews')}`,
      [oc.selected ? `${n(oc.selected)} selected` : '', oc.rejected ? `${n(oc.rejected)} rejected` : ''].filter(Boolean).join(' · ')]);
  }
  if (p.leadsAdded || p.leadsApplied) pipe.push(['Leads', `${plural(p.leadsAdded || 0, 'lead', 'leads')} added`, p.leadsApplied ? `${n(p.leadsApplied)} applied` : '']);
  const d = stats.discover || {};
  if (d.found || d.moved) pipe.push(['Discover', `${plural(d.found || 0, 'person', 'people')} found`, d.moved ? `${n(d.moved)} moved to outreach` : '']);

  const text = `${hi(name)}

Your outreach, ${range}:
${tiles.map(t => `- ${t.label}: ${t.value}${t.delta ? ` (${t.delta} vs the period before)` : ''}`).join('\n')}
${types ? `Replies by type: ${types}\n` : ''}${todo.length ? `\nTo do now:\n${todo.map(x => `- ${x}`).join('\n')}\n` : ''}${waiting.length ? `\nWaiting on you:\n${waiting.map(([who, what, co]) => `- ${who}${co ? ` (${co})` : ''}: ${what}`).join('\n')}\n` : ''}${interviews.length ? `\nComing up:\n${interviews.map(([what, at]) => `- Interview: ${what}, ${at}`).join('\n')}\n` : ''}${sources.length ? `\nBy source:\n${sources.map(([src, what, b]) => `- ${src}: ${what}${b ? `, ${b}` : ''}`).join('\n')}\n` : ''}${pipe.length ? `\nAcross your search:\n${pipe.map(([a, b, c]) => `- ${a}: ${b}${c ? `, ${c}` : ''}`).join('\n')}\n` : ''}
The full report is attached as a PDF, and it's in the app too: ${link('/analytics?view=reports')}${textFooter(manual ? null : unsub)}`;

  const html = L.layout({
    preheader: `${n(h.sent.value)} sent, ${n(h.replies.value)} replies.`,
    body: `
    ${L.heading(manual ? 'Your outreach report' : 'Your outreach week', range)}
    ${L.stats(tiles)}
    ${L.para('Changes are compared with the period before.', { muted: true, small: true })}
    ${types ? L.para(`<strong>Replies by type:</strong> ${e(types)}`, { small: true }) : ''}
    ${todo.length ? `${L.label('To do now')}${L.bullets(todo.map(e))}` : ''}
    ${waiting.length ? `${L.label('Waiting on you')}${L.rows(waiting)}` : ''}
    ${interviews.length ? `${L.label('Coming up')}${L.rows(interviews)}` : ''}
    ${sources.length ? `${L.label('By source')}${L.rows(sources)}` : ''}
    ${pipe.length ? `${L.label('Across your search')}${L.rows(pipe)}` : ''}
    ${L.para('The full report is attached as a PDF.', { muted: true })}
    ${L.button(link('/analytics?view=reports'), 'View in the app')}`,
    footer: footerFor(manual ? null : unsub),
  });
  return { subject, text, html };
}

// ── E. Daily admin digest ────────────────────────────────────────────────────
// App-wide, for admins. Counts and account emails only, never contact data.
const istTime = (d) => new Date(d).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
const istClock = (d) => new Date(d).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });

/** One account's day as short phrases: "25 sent (18 new + 7 follow-ups)", … */
function accountPhrases(r) {
  const out = [];
  if (r.sent) out.push(`${n(r.sent)} sent${r.followUps ? ` (${n(r.firstSends)} new + ${plural(r.followUps, 'follow-up', 'follow-ups')})` : ''}`);
  if (r.replies) out.push(`${plural(r.replies, 'reply', 'replies')}${r.interested ? ` (${n(r.interested)} interested)` : ''}`);
  if (r.notSorted) out.push(`${n(r.notSorted)} not sorted`);
  if (r.bounced) out.push(`${n(r.bounced)} bounced`);
  if (r.failed) out.push(`${n(r.failed)} failed`);
  if (r.contactsAdded) out.push(`${plural(r.contactsAdded, 'contact', 'contacts')} added`);
  if (r.interviewsNew) out.push(`${plural(r.interviewsNew, 'interview', 'interviews')} added`);
  if (r.jobsApplied) out.push(`${plural(r.jobsApplied, 'job application', 'job applications')}`);
  if (r.runsBlocked) out.push(`${plural(r.runsBlocked, 'run blocked', 'runs blocked')} by a captcha`);
  if (r.runsFailed) out.push(`${plural(r.runsFailed, 'platform run', 'platform runs')} failed`);
  if (r.needsYou) out.push(`${n(r.needsYou)} in Needs you`);
  if (r.campaignsRunning) out.push(`${plural(r.campaignsRunning, 'campaign', 'campaigns')} running`);
  if (r.firstSignInToday) out.push('first sign-in today');
  if (!out.length) out.push('visited, nothing sent');
  if (r.lastMailboxCheckAt) out.push(`mailbox checked ${istTime(r.lastMailboxCheckAt)}`);
  return out;
}

function adminDigest({ name, stats }) {
  const C = L.COLORS;
  const t = stats.totals;
  const day = new Date(stats.period.from).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });
  const dayShort = shortDate(stats.period.from);
  const window = `${day} · 00:00–${istClock(stats.period.to)} IST`;
  const adminLink = link('/admin');
  const footer = footerFor(null);

  const newToday = [
    ...stats.campaignsFinished.map(c => `Campaign "${c.name}" finished (${c.email}, ${n(c.sent)} sent)`),
    ...(t.accessRequestsPending ? [`${plural(t.accessRequestsPending, 'access request', 'access requests')} waiting for you`] : []),
    ...(t.firstSignIns ? [`${plural(t.firstSignIns, 'account', 'accounts')} signed in for the first time`] : []),
    ...(t.interviewsNew ? [`${plural(t.interviewsNew, 'interview', 'interviews')} added`] : []),
    ...(t.jobsApplied ? [`${plural(t.jobsApplied, 'job application', 'job applications')} sent on job platforms`] : []),
  ];

  if (stats.quiet) {
    const subject = `Outreach today: quiet day (${dayShort})`;
    const line = `Quiet day across Outreach: no emails sent, no replies and no new sign-ins across ${plural(t.accounts, 'account', 'accounts')}.`;
    const flagText = stats.flags.length ? `\n\nNeeds a look:\n${stats.flags.map(f => `- ${f}`).join('\n')}` : '';
    const text = `${hi(name)}\n\n${line}${flagText}\n\nOpen admin: ${adminLink}${textFooter(null)}`;
    const html = L.layout({
      preheader: line,
      body: `
      ${L.heading('A quiet day', window)}
      ${L.para(e(line))}
      ${stats.flags.length ? `${L.label('Needs a look')}${L.bullets(stats.flags.map(e))}` : ''}
      ${L.button(adminLink, 'Open admin')}`,
      footer,
    });
    return { subject, text, html };
  }

  const subject = `Outreach today: ${n(t.sent)} sent, ${plural(t.replies, 'reply', 'replies')} (${dayShort})`;
  const tiles = [
    { label: 'Emails sent', value: n(t.sent), delta: t.followUps ? `${n(t.firstSends)} new + ${n(t.followUps)} follow-ups` : '', tone: 'muted' },
    { label: 'Replies', value: n(t.replies), delta: t.interested ? `${n(t.interested)} interested` : '', tone: 'muted' },
    { label: 'Bounced', value: n(t.bounced), delta: t.failed ? `${n(t.failed)} failed` : '', tone: 'down' },
    { label: 'Active accounts', value: `${n(t.activeToday)} of ${n(t.accounts)}`, delta: t.contactsAdded ? `${n(t.contactsAdded)} contacts added` : '', tone: 'muted' },
  ];
  const accountsHtml = `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 12px;font-size:13.5px">
${stats.accounts.map(r => `  <tr><td style="padding:9px 0;border-top:1px solid ${C.rule}">
    <div style="color:${C.ink};font-weight:600">${e(r.email)}</div>
    <div style="color:${C.muted};line-height:1.5">${accountPhrases(r).map(e).join(' · ')}</div>
  </td></tr>`).join('\n')}
</table>`;
  const others = stats.otherAccounts
    ? `${plural(stats.otherAccounts, 'other account', 'other accounts')} had no activity today.` : '';

  const text = `${hi(name)}

Outreach today, ${window}:
- Emails sent: ${n(t.sent)}${t.followUps ? ` (${n(t.firstSends)} new + ${n(t.followUps)} follow-ups)` : ''}
- Replies: ${n(t.replies)}${t.interested ? ` (${n(t.interested)} interested)` : ''}
- Bounced: ${n(t.bounced)}${t.failed ? `, failed: ${n(t.failed)}` : ''}
- Active accounts: ${n(t.activeToday)} of ${n(t.accounts)}
- Contacts added: ${n(t.contactsAdded)}
- Job applications: ${n(t.jobsApplied || 0)}
- Issues: ${n(t.issuesNew || 0)} new today, ${n(t.issuesOpen || 0)} open

By account:
${stats.accounts.map(r => `- ${r.email}: ${accountPhrases(r).join(' · ')}`).join('\n')}${others ? `\n${others}` : ''}
${newToday.length ? `\nNew today:\n${newToday.map(x => `- ${x}`).join('\n')}\n` : ''}${stats.flags.length ? `\nNeeds a look:\n${stats.flags.map(f => `- ${f}`).join('\n')}\n` : ''}
Open admin: ${adminLink}${textFooter(null)}`;

  const html = L.layout({
    preheader: `${n(t.sent)} sent, ${plural(t.replies, 'reply', 'replies')}, ${n(t.activeToday)} active accounts.`,
    width: 600,
    body: `
    ${L.heading('Outreach today', window)}
    ${L.stats(tiles)}
    ${L.label('By account')}
    ${accountsHtml}
    ${others ? L.para(e(others), { muted: true, small: true }) : ''}
    ${newToday.length ? `${L.label('New today')}${L.bullets(newToday.map(e))}` : ''}
    ${stats.flags.length ? `${L.label('Needs a look')}${L.callout(stats.flags.map(f => `&#9888; ${e(f)}`).join('<br>'), { tone: 'tile' })}` : ''}
    ${L.button(adminLink, 'Open admin')}`,
    footer,
  });
  return { subject, text, html };
}

// ── F. Bring your own AI keys ────────────────────────────────────────────────
// Two service notices, each sent once: when the switch to users' own AI keys is
// announced, and when the grace period ends for an account still without one.
// Groq is the key that matters: it answers in under a second and its free plan
// is 1,000 requests a day. Gemini is an optional backup (the model in use is too
// slow to carry an account alone). Cerebras now needs a card, so it is not here.
const GROQ = ['Groq', 'https://console.groq.com/keys', 'console.groq.com/keys', 'Sign up with Google or email → Create API Key → copy it (it is shown only once)'];
const GEMINI = ['Google Gemini', 'https://aistudio.google.com/apikey', 'aistudio.google.com/apikey', 'Sign in with Google → Create API key → copy'];
const keyText = ([n, , shown, how]) => `${n}: ${shown}\n  ${how}`;
const keyHtml = ([n, href, shown, how]) =>
  `<strong style="color:#111827">${e(n)}</strong> — ${L.inlineLink(href, shown)}<br><span style="color:#6b7280">${e(how)}</span>`;
const istDay = (d) => new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });
const BACKUP = 'Optional: also add a free Google Gemini key as a backup, used when Groq is busy.';

function aiKeyAnnounce({ name, graceUntil }) {
  const date = istDay(graceUntil);
  const subject = `Action needed: add your free Groq key by ${date}`;
  const features = 'sorting your replies, drafting replies, Naukri answers, finding people in Discover, and reading hiring posts';
  const ifNot = `Until ${date} nothing changes. After that, sending, tracking and bounces keep working as normal. Replies are still sorted, but by simple rules instead of AI, and AI drafts are turned off until you add a key.`;
  const text = `${hi(name)}

From ${date}, Outreach's AI features will run on your own AI key, not a shared one. These features are: ${features}.

Please add a free Groq key. It needs no card and takes about 2 minutes:
${keyText(GROQ)}

Then paste it in Outreach → Settings → AI keys and click Save:
${link('/settings')}

${BACKUP}
${keyText(GEMINI)}

What if I don't? ${ifNot}

Your keys are stored encrypted and used only for your account.${textFooter(null)}`;

  const html = L.layout({
    preheader: `Outreach's AI features will run on your own key from ${date}. Free, no card, about 2 minutes.`,
    body: `
    ${L.heading('Add your free Groq key', `by ${date}`)}
    ${L.para(e(hi(name)))}
    ${L.para(`From ${L.strong(date)}, Outreach's AI features will run on your own AI key, not a shared one. These features are: ${e(features)}.`)}
    ${L.label('Add a free Groq key — no card, about 2 minutes')}
    ${L.steps([keyHtml(GROQ), `Paste it in ${L.strong('Settings → AI keys')} and click Save.`])}
    ${L.button(link('/settings'), 'Add my Groq key')}
    ${L.label('Optional backup')}
    ${L.para(`${e(BACKUP)}<br>${keyHtml(GEMINI)}`)}
    ${L.label("What if I don't?")}
    ${L.para(e(ifNot))}
    ${L.para('Your keys are stored encrypted and used only for your account.', { muted: true, small: true, last: true })}`,
    footer: footerFor(null),
  });
  return { subject, text, html };
}

function aiKeyEnded({ name }) {
  const subject = 'AI features are now off on your account';
  const off = [
    'Replies are sorted by simple rules instead of AI.',
    'AI reply drafts and Naukri answer drafts are off.',
    'Discover and hiring-post reading skip their AI step.',
  ];
  const tail = 'Replies that came in while AI was off are sorted again automatically once you add the key.';
  const text = `${hi(name)}

Outreach's AI features now run on your own AI key, and your account doesn't have one yet. So for now:
${off.map(l => `- ${l}`).join('\n')}

Your campaigns, sending, tracking and bounces are not affected.

To switch AI back on, add a free Groq key (no card, about 2 minutes):
${keyText(GROQ)}

Turn AI back on: ${link('/settings')}

${BACKUP}
${keyText(GEMINI)}

${tail}${textFooter(null)}`;

  const html = L.layout({
    preheader: 'Add a free Groq key to switch them back on. No card, about 2 minutes.',
    body: `
    ${L.heading('AI features are now off')}
    ${L.para(e(hi(name)))}
    ${L.para("Outreach's AI features now run on your own AI key, and your account doesn't have one yet. So for now:")}
    ${L.bullets(off.map(x => e(x)))}
    ${L.para(`Your campaigns, sending, tracking and bounces are ${L.strong('not affected')}.`)}
    ${L.label('To switch AI back on, add a free Groq key')}
    ${L.steps([keyHtml(GROQ), `Paste it in ${L.strong('Settings → AI keys')} and click Save.`])}
    ${L.button(link('/settings'), 'Turn AI back on')}
    ${L.para(`${e(BACKUP)}<br>${keyHtml(GEMINI)}`, { muted: true, small: true })}
    ${L.para(e(tail), { muted: true, small: true, last: true })}`,
    footer: footerFor(null),
  });
  return { subject, text, html };
}

// ── Cloud browser ready ──────────────────────────────────────────────────────
// Sent when an admin moves the account's job-platform workers to the cloud VM.
// It is also the disclosure: their job-site logins will be stored on that
// server, which the admin runs. The portal asks them to agree again the first
// time they open the browser (routes/scrapes.js cloud-consent).
function cloudBrowser({ name, url }) {
  const subject = 'Your job platforms now run in the cloud';
  const what = [
    'Naukri, Instahyre and Hirist now run on a server, so your computer can be off.',
    'They use a Chrome browser on that server, which you open from the link below.',
  ];
  const privacy = [
    'You log in to your job sites in that browser yourself. Your passwords are never shared with anyone.',
    'Those logins stay saved on the server, so your runs can happen on schedule.',
    'The admin who runs the server can technically access it, as with any hosted service.',
  ];
  const howTo = [
    'Open your cloud browser (link below), enter your email and the 6-digit code you receive.',
    'Log in to Naukri, Instahyre and Hirist in the tabs that are already open.',
    'Close the tab. Everything keeps running.',
  ];
  const tail = 'If Job Platforms ever says a site is logged out, open the same link and log in again. If you would rather keep running the workers on your own computer, contact the admin who invited you.';
  const text = `${hi(name)}

${what.join(' ')}

What this means for your logins:
${privacy.map(l => `- ${l}`).join('\n')}

To start:
${howTo.map((l, i) => `${i + 1}. ${l}`).join('\n')}

Your cloud browser: ${url}
(also on Job Platforms → Cloud browser: ${link('/job-platforms')})

${tail}${textFooter(null)}`;

  const html = L.layout({
    preheader: 'Log in to your job sites once in your cloud browser — then your computer can be off.',
    body: `
    ${L.heading('Your job platforms now run in the cloud')}
    ${L.para(e(hi(name)))}
    ${L.para(e(what.join(' ')))}
    ${L.label('What this means for your logins')}
    ${L.bullets(privacy.map(x => e(x)))}
    ${L.label('To start')}
    ${L.steps(howTo.map(x => e(x)))}
    ${L.button(url, 'Open your cloud browser')}
    ${L.para(e(tail), { muted: true, small: true, last: true })}`,
    footer: footerFor(null),
  });
  return { subject, text, html };
}

// ── H. Automations: pausing soon (idle pause, day 12) ────────────────────────
// `lines` is lib/idlePause.js summaryLines(): only what is actually switched on.
function idlePauseWarning({ name, pauseOn, lines }) {
  const day = shortDate(pauseOn);
  const subject = 'Your Outreach automations pause in 3 days';
  const intro = `We haven't seen you on Outreach for 12 days. To protect your Gmail sending limits and stop emails and applications going out that nobody is watching, everything that runs on its own pauses on ${day}.`;
  const nothing = 'Nothing is running for you right now, so nothing will change.';
  const keep = 'To keep them running, just open Outreach before then. Any visit counts.';
  const after = 'If it does pause, nothing is lost. Log in, press Continue, and everything picks up where it left off.';

  const text = `${hi(name)}

${intro}
${lines.length ? `\nWhat will pause:\n${lines.map(l => `- ${l}`).join('\n')}\n` : `\n${nothing}\n`}
${keep} ${link('/')}

${after}${textFooter(null)}`;

  const html = L.layout({
    preheader: `Open Outreach before ${day} to keep everything running.`,
    body: `
    ${L.heading('Your automations pause soon', `On ${day}`)}
    ${L.para(e(hi(name)))}
    ${L.para(e(intro))}
    ${lines.length ? `${L.label('What will pause')}${L.bullets(lines.map(e))}` : L.para(e(nothing), { muted: true })}
    ${L.para(e(keep))}
    ${L.button(link('/'), 'Open Outreach')}
    ${L.para(e(after), { muted: true, small: true, last: true })}`,
    footer: footerFor(null),
  });
  return { subject, text, html };
}

// ── I. Automations: paused (idle pause, day 15) ──────────────────────────────
// `news` is deliver.js inactiveNews() since the last visit: replies found before
// the pause stopped the mailbox checks.
function idlePaused({ name, since, lines, news }) {
  const replies = (news && news.replies) || 0;
  const needs = (news && news.needsAttention) || 0;
  const subject = replies
    ? `We paused your Outreach automations (${plural(replies, 'reply', 'replies')} waiting)`
    : 'We paused your Outreach automations';
  const intro = `You haven't opened Outreach since ${shortDate(since)}, so we've paused everything that runs on its own. No emails will be sent, and no jobs applied to or imported, until you come back.`;
  const away = replies ? `While you were away: ${plural(replies, 'new reply', 'new replies')}${needs ? `, ${n(needs)} ${needs === 1 ? 'needs' : 'need'} your attention` : ''}.` : '';
  const resume = 'Log in and press Continue on the message you see. Everything restarts from where it stopped, and replies that came in meanwhile are picked up. No contacts, campaigns or settings were changed.';

  const text = `${hi(name)}

${intro}
${lines.length ? `\nWhat's paused:\n${lines.map(l => `- ${l}`).join('\n')}\n` : ''}${away ? `\n${away}\n` : ''}
To restart: ${resume}

Log in and continue: ${link('/')}${textFooter(null)}`;

  const html = L.layout({
    preheader: 'Log in and press Continue to restart them. Nothing was lost.',
    body: `
    ${L.heading('Your automations are paused', `Away since ${shortDate(since)}`)}
    ${L.para(e(hi(name)))}
    ${L.para(e(intro))}
    ${lines.length ? `${L.label("What's paused")}${L.bullets(lines.map(e))}` : ''}
    ${away ? L.callout(e(away)) : ''}
    ${L.label('To restart')}
    ${L.para(e(resume))}
    ${L.button(link('/'), 'Log in and continue')}`,
    footer: footerFor(null),
  });
  return { subject, text, html };
}

module.exports = { welcome, setupReminder, inactive, report, adminDigest, aiKeyAnnounce, aiKeyEnded, cloudBrowser, idlePauseWarning, idlePaused };
