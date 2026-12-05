// Every command the palette offers. Each one calls an existing api.ts wrapper or context
// method — the same ones the page buttons call — so the palette can't drift from the app.
//
//   globalCommands()   — pages and app-wide actions
//   entityCommands()   — what you can do with one search result (first = open it)
//   runIntent()        — a confirmed "Ask" intent, on the records its preview showed;
//                        single-record actions go through it too, so both paths are one.
import {
  AlreadyTrackedError, bulkNaukriJobsApi, checkMailboxApi, createBlocklistEntryApi,
  decideNaukriJobsApi, deleteBlocklistEntryApi, deleteLeadApi, pauseCampaignApi,
  queuePlatformRunApi, resumeCampaignApi, retryFailedApi, runCampaignNowApi, runSourceApi,
  type CommandIntent, type PlatformId,
} from '../../lib/api';
import { companyHref, mailboxHref } from '../../lib/companyLink';
import { INTERVIEW_STATUS_LABELS } from '../../lib/interviews';
import { EXTRA_PAGES, NAV_ITEMS, PLATFORM_LABELS } from '../../lib/navItems';
import { DATE_PICKS, fmtWhen } from './parseArgs';
import type { ArgSpec, Command, Entity, PaletteCtx } from './types';

export const DATA_CHANGED_EVENT = 'outreach:data-changed';
export const emitChanged = (type: string) =>
  window.dispatchEvent(new CustomEvent(DATA_CHANGED_EVENT, { detail: { type } }));

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const SNOOZE_ARG: ArgSpec = { kind: 'date', label: 'Snooze until', placeholder: 'e.g. 3d, tomorrow, mon, dec 12', options: DATE_PICKS };
const STAGE_ARG: ArgSpec = {
  kind: 'enum', label: 'Stage',
  options: Object.entries(INTERVIEW_STATUS_LABELS).map(([value, label]) => ({ value, label })),
};
const PLATFORMS = Object.keys(PLATFORM_LABELS) as PlatformId[];
const domainOf = (email?: string) => (email || '').split('@')[1]?.toLowerCase() || '';

// ── Running intents (shared by "Ask" and single-record actions) ──────────────

/** Run one action on these ids. Returns the toast message. */
export async function runIntent(intent: Pick<CommandIntent, 'action' | 'args'>, ids: string[], ctx: PaletteCtx): Promise<string> {
  const { action, args } = intent;
  const each = async (fn: (id: string) => Promise<unknown>) => {
    let ok = 0; let failed = 0;
    for (const id of ids) { try { await fn(id); ok++; } catch { failed++; } }
    return failed ? `${ok} done, ${failed} failed` : null;
  };
  switch (action) {
    case 'queue.done':
      return `Marked ${plural(await ctx.queue.act(ids, 'done'), 'conversation')} done`;
    case 'queue.reopen':
      return `Moved ${plural(await ctx.queue.act(ids, 'reopen'), 'conversation')} back to Needs you`;
    case 'queue.snooze': {
      const until = new Date(args.until);
      return `Snoozed ${plural(await ctx.queue.act(ids, 'snooze', until), 'conversation')} until ${fmtWhen(until)}`;
    }
    case 'interview.stage': {
      const label = INTERVIEW_STATUS_LABELS[args.status as keyof typeof INTERVIEW_STATUS_LABELS] || args.status;
      return await each(id => ctx.interviews.update(id, { status: args.status })) || `Moved ${plural(ids.length, 'interview')} to ${label}`;
    }
    case 'interview.followedUp':
      return await each(id => ctx.interviews.markFollowedUp(id)) || `Recorded a follow-up on ${plural(ids.length, 'interview')}`;
    case 'job.approve': {
      const { updated } = await decideNaukriJobsApi(ids, 'approved');
      emitChanged('job');
      return `Approved ${plural(updated, 'job')} — the next apply run sends ${updated === 1 ? 'it' : 'them'}`;
    }
    case 'job.reject': {
      const { updated } = await decideNaukriJobsApi(ids, 'rejected');
      emitChanged('job');
      return `Rejected ${plural(updated, 'job')}`;
    }
    case 'job.skip': {
      const { updated } = await bulkNaukriJobsApi(ids, 'skip');
      emitChanged('job');
      return `Skipped ${plural(updated, 'job')}`;
    }
    case 'job.trackInterview': {
      let existed = 0;
      const err = await each(async id => { const r = await ctx.interviews.trackJob(id); if (r.existed) existed++; });
      return err || (existed === ids.length ? 'Already tracked in Interviews' : `Tracking ${plural(ids.length - existed, 'job')} in Interviews`);
    }
    case 'lead.trackInterview':
    case 'contact.trackInterview': {
      const sourceType = action === 'lead.trackInterview' ? 'lead' : 'contact';
      let existed = 0;
      const err = await each(async id => {
        try { await ctx.interviews.create({ sourceType, sourceId: id }); } catch (e) {
          if (e instanceof AlreadyTrackedError) { existed++; return; }
          throw e;
        }
      });
      return err || (existed === ids.length ? 'Already tracked in Interviews' : `Tracking ${plural(ids.length - existed, sourceType)} in Interviews`);
    }
    case 'campaign.pause': {
      const r = await each(id => pauseCampaignApi(id));
      emitChanged('campaign');
      return r || `Paused ${plural(ids.length, 'campaign')}`;
    }
    case 'campaign.resume': {
      const r = await each(id => resumeCampaignApi(id, false));
      emitChanged('campaign');
      return r || `Resumed ${plural(ids.length, 'campaign')}`;
    }
    case 'blocklist.add': {
      const value = String(args.value || '').trim().toLowerCase();
      const type = value.includes('@') ? 'email' : 'domain';
      await createBlocklistEntryApi({ type, value });
      emitChanged('blocklist');
      return `Blocked ${value}`;
    }
    case 'nav.go':
      ctx.navigate(args.path);
      return '';
    default:
      throw new Error(`Unknown action ${action}`);
  }
}

/** "Snooze 12 conversations until Mon 7 Dec" — how an intent reads in the preview. */
export function describeIntent(intent: CommandIntent, count: number | null): string {
  const n = count ?? 0;
  const { action, args } = intent;
  const who = (one: string) => (count === null ? `${one}s` : plural(n, one));
  switch (action) {
    case 'queue.done': return `Mark ${who('conversation')} done`;
    case 'queue.reopen': return `Move ${who('conversation')} back to Needs you`;
    case 'queue.snooze': return `Snooze ${who('conversation')} until ${fmtWhen(args.until)}`;
    case 'interview.stage': return `Move ${who('interview')} to ${INTERVIEW_STATUS_LABELS[args.status as keyof typeof INTERVIEW_STATUS_LABELS] || args.status}`;
    case 'interview.followedUp': return `Record a follow-up on ${who('interview')}`;
    case 'job.approve': return `Approve ${who('job')} for applying`;
    case 'job.reject': return `Reject ${who('job')}`;
    case 'job.skip': return `Skip ${who('job')}`;
    case 'job.trackInterview': return `Track ${who('job')} in Interviews`;
    case 'lead.trackInterview': return `Track ${who('lead')} in Interviews`;
    case 'campaign.pause': return `Pause ${who('campaign')}`;
    case 'campaign.resume': return `Resume ${who('campaign')}`;
    case 'blocklist.add': return `Block ${args.value} from all outreach`;
    case 'nav.go': return `Open ${args.page}`;
    case 'search': return `Search for “${args.q}”`;
    default: return action;
  }
}

// ── Global commands ─────────────────────────────────────────────────────────

const go = (to: string) => (ctx: PaletteCtx) => { ctx.navigate(to); };

export function globalCommands(ctx: PaletteCtx): Command[] {
  const { isAdmin, canSeeLibrary } = ctx.session;
  const pages: Command[] = [
    ...NAV_ITEMS.filter(n => (!n.adminOnly || isAdmin) && (!n.libraryOnly || canSeeLibrary))
      .map(n => ({ id: `page:${n.to}`, title: n.label, subtitle: 'Page', icon: n.icon, section: 'Pages', keywords: n.keywords, run: go(n.to) })),
    ...EXTRA_PAGES.filter(p => (!p.adminOnly || isAdmin) && (!p.libraryOnly || canSeeLibrary))
      .map(p => ({ id: `page:${p.to}`, title: p.label, subtitle: 'Page', icon: p.icon, section: 'Pages', keywords: p.keywords, run: go(p.to) })),
  ];

  const actions: Command[] = [
    { id: 'act:new-campaign', title: 'New campaign', icon: 'ti-calendar-plus', section: 'Actions', keywords: ['create', 'drip'], run: go('/campaigns/new') },
    { id: 'act:send', title: 'Send emails', icon: 'ti-send', section: 'Actions', keywords: ['compose', 'bulk', 'outreach'], run: go('/send/step1') },
    { id: 'act:add-contacts', title: 'Add contacts', icon: 'ti-user-plus', section: 'Actions', keywords: ['import', 'csv', 'upload'], run: go('/add-contacts') },
    { id: 'act:new-template', title: 'New template', icon: 'ti-file-plus', section: 'Actions', keywords: ['email template', 'create'], run: go('/templates?new=1') },
    { id: 'act:export', title: 'Export contacts', icon: 'ti-file-export', section: 'Actions', keywords: ['download', 'csv'], run: go('/export-contacts') },
    { id: 'act:check-mailbox', title: 'Check mailbox now', icon: 'ti-mail-down', section: 'Actions', keywords: ['refresh', 'fetch replies', 'inbox'], changes: 'contact',
      run: async () => { await checkMailboxApi(); return 'Checked your mailbox for replies'; } },
    { id: 'act:retry-failed', title: 'Retry failed sends', icon: 'ti-refresh-alert', section: 'Actions', keywords: ['failed', 'resend'], danger: true,
      confirmText: 'Send the failed emails again? Press Enter to confirm', changes: 'contact',
      run: async () => { const r = await retryFailedApi(); return r.retried ? `Queued ${plural(r.retried, 'failed email')} to send again` : 'No failed sends to retry'; } },
    { id: 'act:source-web', title: 'Find hiring posts on the web', icon: 'ti-world-search', section: 'Actions', keywords: ['leads', 'sources', 'run'], changes: 'lead',
      run: async () => { await runSourceApi('web'); return 'Started a web hiring-posts run — new leads appear on Leads'; } },
    { id: 'act:source-hn', title: 'Read HN “Who is hiring?”', icon: 'ti-brand-ycombinator', section: 'Actions', keywords: ['leads', 'sources', 'hacker news', 'run'], changes: 'lead',
      run: async () => { await runSourceApi('hn'); return 'Started reading HN “Who is hiring?” — new leads appear on Leads'; } },
    ...PLATFORMS.map<Command>(p => ({
      id: `act:harvest:${p}`, title: `Harvest jobs on ${PLATFORM_LABELS[p]}`, icon: 'ti-download', section: 'Actions',
      keywords: ['refresh jobs', 'collect', 'scrape', p], changes: 'job',
      run: async () => { await queuePlatformRunApi(p, 'harvest'); return `Queued a ${PLATFORM_LABELS[p]} harvest — your worker picks it up next`; },
    })),
    { id: 'act:notifications-read', title: 'Mark all notifications read', icon: 'ti-bell-check', section: 'Actions', keywords: ['clear'],
      run: async c => { await c.notifications.markAllRead(); return 'All notifications marked read'; } },
    { id: 'act:block', title: 'Block an email or domain', icon: 'ti-ban', section: 'Actions', keywords: ['blocklist', 'never email'],
      arg: { kind: 'text', label: 'Email or domain', placeholder: 'name@company.com or company.com' }, danger: true,
      confirmText: (v?: string) => `Never email ${v}? Press Enter to confirm`,
      run: (c, v: string) => runIntent({ action: 'blocklist.add', args: { value: v } }, [], c) },
    { id: 'act:theme', title: 'Toggle dark mode', icon: 'ti-moon', section: 'Actions', keywords: ['theme', 'appearance', 'light'],
      run: () => { window.dispatchEvent(new Event('outreach:toggle-theme')); } },
    { id: 'act:sidebar', title: 'Toggle sidebar', icon: 'ti-layout-sidebar-left-collapse', section: 'Actions', keywords: ['collapse', 'expand', 'menu'],
      run: () => { window.dispatchEvent(new Event('outreach:toggle-sidebar')); } },
    { id: 'act:logout', title: 'Sign out', icon: 'ti-logout', section: 'Actions', keywords: ['log out', 'logout'],
      run: c => { c.session.logout(); } },
  ];
  return [...actions, ...pages];
}

// ── Per-record commands ─────────────────────────────────────────────────────

export const ENTITY_LABEL: Record<Entity['type'], string> = {
  contact: 'Contacts', lead: 'Leads', job: 'Jobs', interview: 'Interviews', campaign: 'Campaigns',
  template: 'Templates', prospect: 'Discover people', recruiter: 'Recruiters', rule: 'Rules',
  blocklist: 'Blocklist', company: 'Companies',
};

export const ENTITY_ICON: Record<Entity['type'], string> = {
  contact: 'ti-user', lead: 'ti-target-arrow', job: 'ti-briefcase', interview: 'ti-user-check',
  campaign: 'ti-calendar-repeat', template: 'ti-file-text', prospect: 'ti-compass', recruiter: 'ti-user-star',
  rule: 'ti-adjustments-horizontal', blocklist: 'ti-ban', company: 'ti-building',
};

/** Where a record opens. */
export function hrefFor(e: Entity): string {
  const m = e.meta || {};
  switch (e.type) {
    // Older results (recents) have no inMailbox: treat them as in it, as before.
    case 'contact': return m.inMailbox === false
      ? `/contacts?q=${encodeURIComponent(m.email || e.title)}`
      : mailboxHref(e.id);
    case 'lead': return `/leads?open=${encodeURIComponent(e.id)}`;
    case 'job': {
      const stage = m.approval === 'pending' ? 'review'
        : m.applyStatus === 'sent' ? 'applied'
        : m.applyStatus === 'skipped' ? 'skipped'
        : m.approval === 'approved' ? 'queued' : 'review';
      return `/jobs?stage=${stage}&q=${encodeURIComponent(e.title)}`;
    }
    case 'interview': return `/interviews?open=${encodeURIComponent(e.id)}`;
    case 'campaign': return `/campaigns/${encodeURIComponent(e.id)}`;
    case 'template': return `/templates?edit=${encodeURIComponent(m.key)}`;
    case 'prospect': return m.domain ? `/discover?domain=${encodeURIComponent(m.domain)}` : '/discover';
    case 'recruiter': return `/recruiters?q=${encodeURIComponent(e.title)}`;
    case 'rule': return `/rules/${encodeURIComponent(e.id)}`;
    case 'blocklist': return '/blocklist';
    case 'company': return `/companies/${encodeURIComponent(e.id)}`;
    default: return '/';
  }
}

const copy = async (text: string, what: string) => {
  await navigator.clipboard.writeText(text);
  return `Copied ${what}`;
};

export function entityCommands(e: Entity): Command[] {
  const m = e.meta || {};
  const section = e.title;
  const one = (action: string, args: Record<string, any> = {}) => (c: PaletteCtx) => runIntent({ action, args }, [e.id], c);
  const open: Command = { id: `open:${e.type}`, title: 'Open', subtitle: hrefFor(e), icon: 'ti-arrow-right', section, run: go(hrefFor(e)) };
  const companyLink = companyHref({ email: m.email, company: m.company });
  const openCompany: Command[] = companyLink
    ? [{ id: 'open-company', title: 'Open company', subtitle: m.company || domainOf(m.email), icon: 'ti-building', section, run: go(companyLink) }]
    : [];
  const copyEmail: Command[] = m.email
    ? [{ id: 'copy-email', title: 'Copy email', subtitle: m.email, icon: 'ti-copy', section, run: () => copy(m.email, m.email) }]
    : [];

  switch (e.type) {
    case 'contact': {
      const queued = !!m.queue && m.queue !== 'done';
      const domain = domainOf(m.email);
      const inMailbox = m.inMailbox !== false;
      return [
        { ...open, title: inMailbox ? 'Open conversation' : 'Open in Contacts' },
        ...(inMailbox ? [{ id: 'contact.draft', title: 'Draft a reply', icon: 'ti-pencil', section, keywords: ['answer', 'respond'], run: go(`${mailboxHref(e.id)}&compose=1`) }] : []),
        ...(queued ? [
          { id: 'queue.done', title: 'Mark done', icon: 'ti-circle-check', section, run: one('queue.done') },
          { id: 'queue.snooze', title: 'Snooze', icon: 'ti-clock-pause', section, arg: SNOOZE_ARG,
            run: (c: PaletteCtx, until: Date) => runIntent({ action: 'queue.snooze', args: { until: until.toISOString() } }, [e.id], c) },
        ] : []),
        ...(m.queue === 'done' || m.queue === 'snoozed' ? [
          { id: 'queue.reopen', title: 'Move back to Needs you', icon: 'ti-arrow-back-up', section, run: one('queue.reopen') },
        ] : []),
        { id: 'contact.track', title: 'Track as interview', icon: 'ti-user-check', section, run: one('contact.trackInterview') },
        ...openCompany,
        ...copyEmail,
        ...(m.email ? [{ id: 'contact.block-email', title: `Block ${m.email}`, icon: 'ti-ban', section, danger: true,
          confirmText: `Never email ${m.email} again? Press Enter to confirm`, run: one('blocklist.add', { value: m.email }) }] : []),
        ...(domain ? [{ id: 'contact.block-domain', title: `Block everyone at ${domain}`, icon: 'ti-ban', section, danger: true,
          confirmText: `Never email anyone at ${domain}? Press Enter to confirm`, run: one('blocklist.add', { value: domain }) }] : []),
      ];
    }
    case 'job': return [
      { ...open, title: 'Open in Jobs' },
      ...(m.url ? [{ id: 'job.posting', title: 'Open the posting', subtitle: m.url, icon: 'ti-external-link', section,
        run: () => { window.open(m.url, '_blank', 'noopener'); } }] : []),
      ...(m.approval !== 'approved' && !['sent', 'applied'].includes(m.applyStatus) ? [
        { id: 'job.approve', title: 'Approve for applying', icon: 'ti-check', section, run: one('job.approve') }] : []),
      ...(m.approval !== 'rejected' && !['sent', 'applied'].includes(m.applyStatus) ? [
        { id: 'job.reject', title: 'Reject', icon: 'ti-x', section, run: one('job.reject') }] : []),
      ...(m.approval === 'approved' && !['sent', 'skipped'].includes(m.applyStatus) ? [
        { id: 'job.skip', title: 'Skip', icon: 'ti-player-skip-forward', section, run: one('job.skip') }] : []),
      { id: 'job.track', title: 'Track as interview', icon: 'ti-user-check', section, run: one('job.trackInterview') },
      ...openCompany,
    ];
    case 'interview': return [
      open,
      { id: 'interview.stage', title: 'Change stage', subtitle: m.status ? `Now: ${INTERVIEW_STATUS_LABELS[m.status as keyof typeof INTERVIEW_STATUS_LABELS] || m.status}` : undefined,
        icon: 'ti-progress', section, arg: STAGE_ARG, run: (c: PaletteCtx, status: string) => runIntent({ action: 'interview.stage', args: { status } }, [e.id], c) },
      { id: 'interview.followed', title: 'Record a follow-up', icon: 'ti-arrow-forward-up', section, run: one('interview.followedUp') },
      ...openCompany,
      ...copyEmail,
      { id: 'interview.delete', title: 'Delete interview', icon: 'ti-trash', section, danger: true,
        confirmText: `Delete the interview with ${e.title}? Press Enter to confirm`,
        run: async c => { await c.interviews.remove(e.id); return 'Interview deleted'; } },
    ];
    case 'lead': return [
      open,
      ...(m.email && m.status !== 'added-to-outreach' ? [{ id: 'lead.move', title: 'Move to outreach', icon: 'ti-send', section,
        run: go(`/leads?open=${encodeURIComponent(e.id)}&move=1`) }] : []),
      { id: 'lead.track', title: 'Track as interview', icon: 'ti-user-check', section, run: one('lead.trackInterview') },
      ...openCompany,
      ...copyEmail,
      { id: 'lead.delete', title: 'Delete lead', icon: 'ti-trash', section, danger: true, changes: 'lead',
        confirmText: `Delete this lead? Press Enter to confirm`,
        run: async () => { await deleteLeadApi(e.id); return 'Lead deleted'; } },
    ];
    case 'campaign': return [
      open,
      ...(m.status === 'running' ? [{ id: 'campaign.pause', title: 'Pause', icon: 'ti-player-pause', section, run: one('campaign.pause') }] : []),
      ...(m.status === 'paused' ? [{ id: 'campaign.resume', title: 'Resume', icon: 'ti-player-play', section, run: one('campaign.resume') }] : []),
      ...(m.status === 'running' || m.status === 'paused' ? [{
        id: 'campaign.run-now', title: 'Send today’s batch now', icon: 'ti-send', section, danger: true, changes: 'campaign',
        confirmText: 'This sends real emails right now. Press Enter to confirm',
        run: async () => { await runCampaignNowApi(e.id); return 'Released today’s batch — sending now'; },
      }] : []),
    ];
    case 'company': return [
      open,
      { id: 'company.discover', title: 'Find people here', icon: 'ti-compass', section,
        run: go(m.domain ? `/discover?domain=${encodeURIComponent(m.domain)}` : '/discover') },
    ];
    case 'template': return [{ ...open, title: 'Edit template' }];
    case 'rule': return [open, { id: 'rule.simulate', title: 'Try it on a job', icon: 'ti-flask', section, run: go(`/rules/${encodeURIComponent(e.id)}?tab=simulate`) }];
    case 'prospect': return [{ ...open, title: 'Open in Discover' }, ...openCompany, ...copyEmail];
    case 'recruiter': return [{ ...open, title: 'Open in Recruiters' }, ...openCompany, ...copyEmail];
    case 'blocklist': return [
      open,
      { id: 'blocklist.remove', title: 'Unblock', icon: 'ti-circle-minus', section, danger: true, changes: 'blocklist',
        confirmText: `Allow emails to ${e.title} again? Press Enter to confirm`,
        run: async () => { await deleteBlocklistEntryApi(e.id); return `Unblocked ${e.title}`; } },
    ];
    default: return [open];
  }
}
