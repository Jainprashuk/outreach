// What the palette's "Ask" may propose. The AI reads this list (as the prompt) and its
// answer is checked against it (validateIntent.js): an action, argument or filter that
// isn't here never reaches the client. Nothing here runs anything — the client runs a
// confirmed intent through the same command the user could have picked by hand
// (client/src/components/palette/catalog.ts uses these ids).
//
// Sending email, applying to jobs and deleting are deliberately absent: those stay
// manual, one confirm at a time, in the palette.
const { INTERVIEW_STATUSES } = require('../../models/Interview');
const { PLATFORM_IDS } = require('../platforms');

const QUEUE_BUCKETS = ['needs-you', 'follow-up', 'waiting', 'snoozed'];
const JOB_APPROVALS = ['pending', 'approved', 'rejected'];
const LEAD_STATUSES = ['new', 'added-to-outreach'];
const CAMPAIGN_STATUSES = ['draft', 'running', 'paused', 'completed', 'failed'];

// Pages the AI may send the user to: id → client path.
const PAGES = {
  dashboard: '/', analytics: '/analytics', mailbox: '/mailbox', jobs: '/jobs',
  'job-platforms': '/job-platforms', rules: '/rules', recruiters: '/recruiters',
  discover: '/discover', leads: '/leads', contacts: '/contacts', interviews: '/interviews',
  campaigns: '/campaigns', 'new-campaign': '/campaigns/new', companies: '/companies',
  logs: '/logs', 'add-contacts': '/add-contacts', 'profile-card': '/profile-card',
  templates: '/templates', blocklist: '/blocklist', 'export-contacts': '/export-contacts',
  settings: '/settings', 'send-emails': '/send/step1',
};

// Per target type: the filters a target may carry, and the most records one intent may touch.
const TARGET_FILTERS = {
  contact:   { max: 500, filters: { bucket: { type: 'enum', values: QUEUE_BUCKETS }, company: { type: 'string' }, q: { type: 'string' } } },
  job:       { max: 500, filters: { platform: { type: 'enum', values: PLATFORM_IDS }, approval: { type: 'enum', values: JOB_APPROVALS }, company: { type: 'string' }, q: { type: 'string' } } },
  interview: { max: 100, filters: { status: { type: 'enum', values: INTERVIEW_STATUSES }, company: { type: 'string' }, q: { type: 'string' } } },
  lead:      { max: 500, filters: { status: { type: 'enum', values: LEAD_STATUSES }, company: { type: 'string' }, minScore: { type: 'number' }, q: { type: 'string' } } },
  campaign:  { max: 20,  filters: { status: { type: 'enum', values: CAMPAIGN_STATUSES }, q: { type: 'string' } } },
};

// target: the record type the action applies to (null = no records).
// maxTargets overrides the type's max for actions that make sense on a few records only.
const ACTIONS = {
  'queue.done':           { target: 'contact',   describe: 'Mark conversations as done (nothing left to do)' },
  'queue.snooze':         { target: 'contact',   describe: 'Snooze conversations until a date', args: { until: { type: 'date', required: true } } },
  'queue.reopen':         { target: 'contact',   describe: 'Move conversations back to Needs you' },
  'interview.stage':      { target: 'interview', describe: 'Change the stage of interviews', args: { status: { type: 'enum', values: INTERVIEW_STATUSES, required: true } }, maxTargets: 10 },
  'interview.followedUp': { target: 'interview', describe: 'Record that you followed up on interviews', maxTargets: 10 },
  'job.approve':          { target: 'job',       describe: 'Approve jobs for applying' },
  'job.reject':           { target: 'job',       describe: 'Reject jobs' },
  'job.skip':             { target: 'job',       describe: 'Skip queued jobs' },
  'job.trackInterview':   { target: 'job',       describe: 'Start tracking a job as an interview', maxTargets: 5 },
  'lead.trackInterview':  { target: 'lead',      describe: 'Start tracking a lead as an interview', maxTargets: 5 },
  'campaign.pause':       { target: 'campaign',  describe: 'Pause campaigns' },
  'campaign.resume':      { target: 'campaign',  describe: 'Resume paused campaigns (does not release extra sends)' },
  'blocklist.add':        { target: null,        describe: 'Block an email address or a domain from all outreach', args: { value: { type: 'string', required: true } }, danger: 'confirm' },
  'nav.go':               { target: null,        describe: 'Open a page', args: { page: { type: 'enum', values: Object.keys(PAGES), required: true } } },
  'search':               { target: null,        describe: 'Search records by text', args: { q: { type: 'string', required: true }, type: { type: 'enum', values: ['contact', 'lead', 'job', 'interview', 'campaign', 'company', 'prospect', 'recruiter', 'template'] } } },
};

const MAX_INTENTS = 3;

/** The catalog as prompt text. */
function describeCatalog() {
  const argText = (args = {}) => Object.entries(args)
    .map(([k, a]) => `${k}${a.required ? '' : '?'}: ${a.type === 'enum' ? a.values.join('|') : a.type}`).join(', ');
  const actions = Object.entries(ACTIONS).map(([id, a]) =>
    `- ${id} — ${a.describe}. target: ${a.target || 'none'}${a.args ? `. args: { ${argText(a.args)} }` : ''}`);
  const targets = Object.entries(TARGET_FILTERS).map(([t, s]) => `- ${t}: { ${argText(s.filters)} }`);
  return `Actions:\n${actions.join('\n')}\n\nTarget filters (all optional) by target type:\n${targets.join('\n')}`;
}

module.exports = { ACTIONS, TARGET_FILTERS, PAGES, MAX_INTENTS, QUEUE_BUCKETS, describeCatalog };
