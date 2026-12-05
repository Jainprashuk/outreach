// Every page the app has, once: the sidebar (components/Layout.tsx) draws its links from
// NAV_ITEMS and the command palette (components/palette) offers all of PAGES.

export interface NavItemDef {
  to: string;
  icon: string;
  label: string;
  tip: string;
  /** 'main' = top level of the sidebar, 'others' = the Others group, 'admin' = Account. */
  group: 'main' | 'others' | 'admin';
  end?: boolean;
  adminOnly?: boolean;
  libraryOnly?: boolean;
  /** Extra words the palette matches on. */
  keywords?: string[];
}

// Order is the sidebar order (2026-11-28): Dashboard, Analytics, Mailbox, Jobs, Job
// Platforms, Rule engine, Recruiters, Discover, Leads, Contacts, Interviews, Campaigns;
// Companies and the rest under Others.
export const NAV_ITEMS: NavItemDef[] = [
  { to: '/', end: true, group: 'main', icon: 'ti-layout-dashboard', label: 'Dashboard', keywords: ['home', 'overview'],
    tip: 'Your outreach at a glance — replies waiting on you, sent, bounced and follow-ups due — with every contact below it.' },
  { to: '/analytics', group: 'main', icon: 'ti-chart-histogram', label: 'Analytics', keywords: ['stats', 'reports', 'funnel'],
    tip: 'How your outreach is doing: the reply funnel, which templates and companies work, response speed — plus reports as a PDF or by email.' },
  { to: '/mailbox', group: 'main', icon: 'ti-mail-opened', label: 'Mailbox', keywords: ['inbox', 'replies', 'needs you', 'follow up'],
    tip: 'Replies to your emails. “Needs you” lists the ones waiting for your answer — reply right from here.' },
  { to: '/jobs', group: 'main', icon: 'ti-briefcase', label: 'Jobs', keywords: ['pipeline', 'applications'],
    tip: 'Every role from Naukri, Instahyre, Hirist, Cutshort and Wellfound in one pipeline — review, apply, follow up — with who you’ve emailed at each company and a one-click way to find people there.' },
  { to: '/job-platforms', group: 'main', icon: 'ti-briefcase-2', label: 'Job Platforms', keywords: ['naukri', 'instahyre', 'hirist', 'cutshort', 'wellfound', 'worker', 'harvest'],
    tip: 'Naukri, Instahyre, Hirist, Cutshort and Wellfound in one place: harvests jobs, applies to the ones you approve and tracks what recruiters do, using a worker on your computer for each platform.' },
  { to: '/rules', group: 'main', icon: 'ti-adjustments-horizontal', label: 'Rule engine', keywords: ['scoring', 'policies', 'fit score'],
    tip: 'Scoring policies: the rules that give each job its fit score and decide whether it can be auto-approved. Build one, try it on a real job, and assign it to a platform.' },
  { to: '/recruiters', group: 'main', icon: 'ti-user-star', label: 'Recruiters', keywords: ['hr', 'hiring manager'],
    tip: 'The recruiters job platforms named for your jobs, one row per person. Move the ones with an email to outreach, or find the email for the rest.' },
  { to: '/discover', group: 'main', icon: 'ti-compass', label: 'Discover', keywords: ['find people', 'email format', 'prospects'],
    tip: 'Type a company: find people who work there and guess their work email. You choose who moves to outreach.' },
  { to: '/leads', group: 'main', icon: 'ti-target-arrow', label: 'Leads', keywords: ['linkedin', 'posts', 'scrape'],
    tip: 'Hiring posts collected from LinkedIn, with recruiters’ emails and apply links. Move the good ones to outreach.' },
  { to: '/contacts', group: 'main', icon: 'ti-users', label: 'Contacts', keywords: ['people'],
    tip: 'Everyone in your outreach. Search and filter by status, edit details, or pick people to email.' },
  { to: '/interviews', group: 'main', icon: 'ti-user-check', label: 'Interviews', keywords: ['stages', 'schedule'],
    tip: 'People who got back to you, and the interviews in progress — stages, dates and reminders.' },
  { to: '/campaigns', group: 'main', icon: 'ti-calendar-repeat', label: 'Campaigns', keywords: ['drip', 'schedule sending'],
    tip: 'Hands-off sending: give it a list and it emails a set number of people a day for you.' },

  { to: '/library', group: 'others', libraryOnly: true, icon: 'ti-books', label: 'Library', keywords: ['shared'],
    tip: 'Contacts, leads, Discover people and companies from every user, in one shared list. Only the details — never anyone’s sends or replies. Add the ones you want to your outreach.' },
  { to: '/companies', group: 'others', icon: 'ti-building', label: 'Companies', keywords: ['company pages'],
    tip: 'One page per company: your contacts there from every source, LinkedIn posts, Naukri jobs, interviews, the email format and whether it’s worth searching.' },
  { to: '/logs', group: 'others', icon: 'ti-list-details', label: 'Logs', keywords: ['activity', 'history'],
    tip: 'A record of everything the app did — sends, imports, scrapes, errors — for checking what happened and when.' },
  { to: '/add-contacts', group: 'others', icon: 'ti-user-plus', label: 'Add Contacts', keywords: ['import', 'csv', 'upload'],
    tip: 'Add people to your outreach — upload a CSV or type them in.' },
  { to: '/profile-card', group: 'others', icon: 'ti-id-badge-2', label: 'Profile Card', keywords: ['portfolio', 'public link'],
    tip: 'One public link with your LinkedIn, GitHub, LeetCode, projects and resume. Drop it into emails with {{profileLink}}.' },
  { to: '/templates', group: 'others', icon: 'ti-file-text', label: 'Templates', keywords: ['email templates'],
    tip: 'The emails you send, written once with {{name}}-style blanks that fill in for each person.' },
  { to: '/blocklist', group: 'others', icon: 'ti-ban', label: 'Blocklist', keywords: ['block', 'never email'],
    tip: 'Addresses and whole companies that must never be emailed.' },
  { to: '/export-contacts', group: 'others', icon: 'ti-file-export', label: 'Export Contacts', keywords: ['download', 'csv', 'share'],
    tip: 'Download your contacts as a spreadsheet, or share a read-only link to them.' },

  { to: '/admin', group: 'admin', adminOnly: true, icon: 'ti-shield-lock', label: 'Admin',
    tip: 'Manage who can use the app and see app-wide numbers. Admins only.' },
];

/** A page the palette can open that isn't a sidebar link. */
export interface PageDef { to: string; icon: string; label: string; keywords?: string[]; adminOnly?: boolean; libraryOnly?: boolean }

const PLATFORMS: Array<[string, string]> = [
  ['naukri', 'Naukri'], ['instahyre', 'Instahyre'], ['hirist', 'Hirist'], ['cutshort', 'Cutshort'], ['wellfound', 'Wellfound'],
];

export const EXTRA_PAGES: PageDef[] = [
  { to: '/settings', icon: 'ti-settings', label: 'Settings', keywords: ['preferences', 'account'] },
  { to: '/settings#ai', icon: 'ti-sparkles', label: 'Settings › AI keys', keywords: ['groq', 'gemini', 'api key'] },
  { to: '/settings#sending', icon: 'ti-brand-gmail', label: 'Settings › Email sending', keywords: ['gmail', 'app password', 'smtp'] },
  { to: '/settings#resume', icon: 'ti-file-cv', label: 'Settings › Resume & variables', keywords: ['cv', 'variables'] },
  { to: '/settings#discover', icon: 'ti-building', label: 'Settings › Discover keys', keywords: ['hunter', 'apollo'] },
  { to: '/settings#sharing', icon: 'ti-share', label: 'Settings › Sharing & tokens', keywords: ['token', 'worker'] },
  { to: '/settings#notif', icon: 'ti-bell', label: 'Settings › Notifications', keywords: ['email prefs'] },
  { to: '/campaigns/new', icon: 'ti-calendar-plus', label: 'New campaign', keywords: ['create campaign'] },
  { to: '/send/step1', icon: 'ti-send', label: 'Send emails', keywords: ['compose', 'bulk send', 'wizard'] },
  { to: '/mailbox?tab=needs-you', icon: 'ti-inbox', label: 'Mailbox › Needs you', keywords: ['replies waiting'] },
  { to: '/mailbox?tab=follow-up', icon: 'ti-clock-exclamation', label: 'Mailbox › Follow up', keywords: ['chase', 'nudge'] },
  ...PLATFORMS.map(([id, label]) => ({
    to: `/job-platforms?platform=${id}`, icon: 'ti-briefcase-2', label: `Job Platforms › ${label}`, keywords: [id],
  })),
];

export const PLATFORM_LABELS: Record<string, string> = Object.fromEntries(PLATFORMS);
