// Pure-function ports from js/app.js — identical behavior.
import type { Contact, CustomVariable, Sender, Template } from './api';

export const initials = (name: string) =>
  name.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();

const AVATAR_COLORS: Array<[string, string]> = [
  ['var(--blue-bg)', 'var(--blue)'],
  ['var(--green-bg)', 'var(--green)'],
  ['var(--amber-bg)', 'var(--amber)'],
  ['var(--pink-bg)', 'var(--pink)'],
  ['var(--teal-bg)', 'var(--teal)'],
];

export const avatarColor = (name: string): [string, string] =>
  AVATAR_COLORS[(name.charCodeAt(0) || 0) % AVATAR_COLORS.length];

export const STATUS_LABELS: Record<string, string> = {
  sent: 'Sent', 'follow-up-sent': 'Follow-up Sent', failed: 'Failed', pending: 'Pending',
  queued: 'Queued', 'in-campaign': 'In campaign', approved: 'Approved', rejected: 'Rejected', bounced: 'Bounced',
  replied: 'Replied', 'follow-up-replied': 'Replied after Follow-up', closed: 'Closed',
  'no-openings': 'No Openings', 'in-review': 'In Review', blocked: 'Blocked',
};

export const BADGE_CLASS: Record<string, string> = {
  sent: 'badge-sent', 'follow-up-sent': 'badge-followup', failed: 'badge-rejected',
  pending: 'badge-pending', queued: 'badge-queued', 'in-campaign': 'badge-pending', approved: 'badge-approved',
  rejected: 'badge-rejected', bounced: 'badge-bounced', replied: 'badge-replied',
  'follow-up-replied': 'badge-replied', closed: 'badge-closed',
  'no-openings': 'badge-noopenings', 'in-review': 'badge-inreview', blocked: 'badge-blocked',
};

export const CATEGORY_LABELS: Record<string, string> = {
  reviewing: 'Reviewing', 'stay-in-touch': 'Stay in touch', no: 'No',
  'resume-requested': 'Resume requested', 'needs-attention': 'Needs attention', other: 'Other',
};

export const CATEGORY_BADGE_CLASS: Record<string, string> = {
  reviewing: 'badge-pending', 'stay-in-touch': 'badge-followup', no: 'badge-rejected',
  'resume-requested': 'badge-approved', 'needs-attention': 'badge-noopenings', other: 'badge-queued',
};

// Why a conversation is in the tab it's in. `manual` depends on the tab: the same reason
// covers "you reopened it", "you snoozed it" and "you marked it done".
const REASON_LABELS: Record<string, string> = {
  'resume-requested': 'Asked for your resume',
  'needs-attention': 'Needs your answer',
  unclassified: 'Not classified yet',
  'no-response': 'No reply in 7 days',
  reconnect: 'Time to reconnect',
  reviewing: 'Reviewing your profile',
  'you-replied': 'You replied',
  declined: 'Declined',
  'no-action': 'Nothing to answer',
  'in-interview': 'In Interviews',
  stale: 'Old reply, closed automatically',
};
const MANUAL_LABELS: Record<string, string> = {
  'needs-you': 'Reopened by you', 'follow-up': 'Follow up', waiting: 'Waiting', snoozed: 'Snoozed by you', done: 'Marked done by you',
};

export const actionReasonLabel = (bucket: string, reason: string | null) =>
  reason === 'manual' ? (MANUAL_LABELS[bucket] || 'Moved by you') : (reason && REASON_LABELS[reason]) || '';

/** "2 days ago" / "in 5 days" — coarse on purpose; the thread has the exact times. */
export const relativeDay = (d: string | Date, now = new Date()) => {
  const days = Math.round((new Date(d).getTime() - now.getTime()) / 86_400_000);
  if (days === 0) return 'today';
  if (days === -1) return 'yesterday';
  if (days === 1) return 'tomorrow';
  return days < 0 ? `${-days} days ago` : `in ${days} days`;
};

/** "just now" / "5 min ago" / "3 h ago" / "2 d ago" — for the notification feed. */
export const relativeTime = (d: string | Date, now = new Date()) => {
  const mins = Math.round((now.getTime() - new Date(d).getTime()) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
};

export const CATEGORY_OPTIONS = [
  { value: 'reviewing', label: 'Reviewing' },
  { value: 'stay-in-touch', label: 'Stay in touch' },
  { value: 'no', label: 'No' },
  { value: 'resume-requested', label: 'Resume requested' },
  { value: 'needs-attention', label: 'Needs attention' },
  { value: 'other', label: 'Other' },
] as const;

export const STATUS_OPTIONS = [
  { value: 'queued', label: 'Queued' },
  { value: 'sent', label: 'Sent' },
  { value: 'follow-up-sent', label: 'Follow-up Sent' },
  { value: 'replied', label: 'Replied' },
  { value: 'follow-up-replied', label: 'Replied after Follow-up' },
  { value: 'bounced', label: 'Bounced' },
  { value: 'failed', label: 'Failed' },
  { value: 'closed', label: 'Closed' },
  { value: 'no-openings', label: 'No Openings' },
  { value: 'in-review', label: 'In Review' },
  { value: 'blocked', label: 'Blocked' },
] as const;

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

// `sent` only — someone who replied is a live conversation, not a cold thread
// to chase. Mirrors the server filter in routes/contacts.js.
export const isFollowUpDue = (c: Contact) =>
  c.status === 'sent' && !c.followUpSentAt &&
  !!c.lastSentAt && (Date.now() - new Date(c.lastSentAt).getTime() >= THREE_DAYS_MS);

// Converts plain-text body to HTML for previews. Supports [text](url) links.
export const bodyToHtml = (text: string): string => {
  const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const linkRe = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let result = '', lastIndex = 0, match: RegExpExecArray | null;
  while ((match = linkRe.exec(text)) !== null) {
    result += esc(text.slice(lastIndex, match.index));
    result += `<a href="${esc(match[2])}" target="_blank" rel="noopener noreferrer">${esc(match[1])}</a>`;
    lastIndex = linkRe.lastIndex;
  }
  result += esc(text.slice(lastIndex));
  return result.replace(/\n/g, '<br>');
};

export const BUILTIN_VARIABLES = [
  { key: 'name', desc: "Contact's first name" },
  { key: 'company', desc: "Contact's company" },
  { key: 'role', desc: "Contact's role" },
  { key: 'jobTitle', desc: 'The job this contact is about (contacts from job platforms: Recruiters, Jobs, Find people)' },
  { key: 'jobLink', desc: 'Link to that job posting. A line using it is left out when the contact has no job' },
  { key: 'sender', desc: 'Your name' },
  { key: 'senderCompany', desc: 'Your company' },
  { key: 'profileLink', desc: 'Link to your profile card (blank until it is published)' },
  { key: 'profileLinks', desc: 'Your profile links on one line: LinkedIn · GitHub · …' },
  { key: 'profileCardLink', desc: '“View my profile card” as a link (blank until it is published)' },
];

export const allVariables = (customVariables: CustomVariable[] | undefined) => [
  ...BUILTIN_VARIABLES.map(v => ({ ...v, custom: false })),
  ...(customVariables || []).map(v => ({ key: v.key, desc: v.value, custom: true })),
];

// The card footer: the card's links the email doesn't already contain, then
// "View my profile card". IDENTICAL to cardFooter() in lib/renderTemplate.js.
const MD_LINK = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
const normUrl = (u: string) => u.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
export function cardFooter(body: string, links: string, cardLink: string): string {
  const present = new Set((body.match(/https?:\/\/[^\s)\]<>"']+/g) || []).map(normUrl));
  const kept = [...links.matchAll(MD_LINK)].filter(m => !present.has(normUrl(m[2]))).map(m => m[0]);
  const parts = [...kept, cardLink].filter(Boolean);
  return parts.length ? `\n\n${parts.join(' · ')}` : '';
}

/** IDENTICAL to withoutEmptyJobLink() in lib/renderTemplate.js: drop a {{jobLink}} line when there is no job. */
export function withoutEmptyJobLink(body: string, jobUrl?: string | null): string {
  if (jobUrl || !body.includes('{{jobLink}}')) return body;
  return body.split('\n').filter(line => !line.includes('{{jobLink}}')).join('\n');
}

export const renderTemplate = (
  templates: Record<string, Template>,
  sender: Sender,
  tplKey: string,
  contact: Pick<Contact, 'name' | 'company' | 'role' | 'sentSubject' | 'jobTitle' | 'jobUrl'>,
): { subject: string; body: string } => {
  const tpl = templates[tplKey];
  if (!tpl) return { subject: '', body: '' };
  const replace = (str: string) => {
    let out = str
      .replace(/{{name}}/g, contact.name.split(' ')[0])
      .replace(/{{company}}/g, contact.company)
      .replace(/{{role}}/g, contact.role)
      .replace(/{{jobTitle}}/g, contact.jobTitle || '')
      .replace(/{{jobLink}}/g, contact.jobUrl || '')
      .replace(/{{sender}}/g, sender.name)
      .replace(/{{senderCompany}}/g, sender.company)
      .replace(/{{sentSubject}}/g, contact.sentSubject || '');
    // Profile card values first, then custom variables — the order lib/renderTemplate.js uses.
    [...(sender.profileVars || []), ...(sender.customVariables || [])].forEach(v => {
      out = out.replace(new RegExp(`{{${v.key}}}`, 'g'), v.value || '');
    });
    // Before settings load (or with no card) these must still come out blank.
    return out.replace(/{{profile(?:Links?|CardLink)(?::[a-z0-9-]+)?}}/g, '');
  };
  // Mirrors lib/renderTemplate.js: a template set to a card version links to it;
  // the footer is appended, then blank lines trimmed.
  const hasVersion = !!tpl.cardVariant && (sender.profileVars || []).some(v => v.key === `profileLink:${tpl.cardVariant}`);
  const forVersion = (str: string) => (hasVersion
    ? str.replace(/{{(profileLink|profileCardLink)}}/g, (_, k) => `{{${k}:${tpl.cardVariant}}}`)
    : str);
  const render = (str: string) => replace(forVersion(str));
  const subject = render(tpl.subject);
  const out = render(withoutEmptyJobLink(tpl.body, contact.jobUrl));
  if (!tpl.appendCard) return { subject, body: out };
  return { subject, body: `${out.trimEnd()}${cardFooter(out, render('{{profileLinks}}'), render('{{profileCardLink}}'))}` };
};
