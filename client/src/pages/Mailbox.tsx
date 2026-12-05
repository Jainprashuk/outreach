// Gmail-style conversation view with a to-do list built in. Every contact who replied sits
// in one tab — Needs you, Waiting on them, Snoozed or Done — and the server decides which
// (lib/actionQueue.js, via ActionQueueContext). This page never works a bucket out itself:
// it takes the server's ids in the server's order and joins them onto the contacts already
// loaded — only those it can show (GET /api/contacts?view=mailbox), not every contact.
// "All" is the plain conversation list, newest message first. "Sent" is every contact this
// app emailed, paged from the server (GET /api/contacts/sent) and kept out of the store.
//
// Renders each message's plain-text body only (never `html`) — no sanitizer needed since
// nothing is ever injected into the DOM as markup. A reply that came HTML-only (no
// text/plain part) is shown as the text of its HTML, parsed in an inert document.
import { useEffect, useMemo, useRef, useState } from 'react';

/** Text of an HTML body. DOMParser builds an inert document: no scripts run, nothing loads. */
const textOfHtml = (html: string) => {
  if (!html) return '';
  try {
    const doc = new DOMParser().parseFromString(html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6])>/gi, '$&\n'), 'text/html');
    return (doc.body.textContent || '').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  } catch { return ''; }
};
import { Link, useSearchParams } from 'react-router-dom';
import { companyHref } from '../lib/companyLink';
import Layout from '../components/Layout';
import Avatar from '../components/Avatar';
import CardViewsBadge from '../components/CardViewsBadge';
import ClassifierStatus from '../components/ClassifierStatus';
import ReplyComposer from '../components/ReplyComposer';
import SelectionBar, { RowCheck } from '../components/naukri/SelectionBar';
import { useApp } from '../context/AppContext';
import { useActionQueue } from '../context/ActionQueueContext';
import { useToast } from '../context/ToastContext';
import {
  backfillReplyCountApi, backfillRepliesApi, loadSentContactsApi,
  type ActionBucket, type ActionItem, type ActionOp, type Contact, type ReplyCategory, type ThreadEntry,
} from '../lib/api';
import { CATEGORY_OPTIONS, actionReasonLabel, relativeDay } from '../lib/format';
import '../styles/mailbox-redesign.css';
import { usePageCommands } from '../components/palette/PaletteContext';
import { entityCommands } from '../components/palette/commands';

type Tab = ActionBucket | 'important' | 'all' | 'sent';
// Tabs not drawn from the server's action queue (no done/snooze selection).
const isListTab = (t: Tab) => t === 'important' || t === 'all' || t === 'sent';
const SENT_PAGE = 50;

const TABS: [Tab, string, string][] = [
  ['needs-you', 'Needs you', 'ti-bell-ringing'],
  ['follow-up', 'Follow up', 'ti-arrow-forward-up'],
  ['waiting', 'Waiting on them', 'ti-hourglass'],
  ['snoozed', 'Snoozed', 'ti-clock-pause'],
  ['done', 'Done', 'ti-circle-check'],
  ['important', 'Important', 'ti-star'],
  ['all', 'All', 'ti-inbox'],
  ['sent', 'Sent', 'ti-send'],
];

const EMPTY: Record<Tab, string> = {
  'needs-you': 'Nothing needs you right now. Replies that need an answer land here.',
  'follow-up': 'No one to chase. People who go quiet for 7 days after your reply land here.',
  waiting: 'No one owes you a reply at the moment.',
  snoozed: 'Nothing is snoozed.',
  done: 'Nothing is marked done yet.',
  important: 'Nothing starred yet. Star a conversation here or in Gmail and it lands here.',
  all: 'No conversations yet — thread capture starts with your next reply or mailbox check.',
  sent: 'Nothing sent yet — emails you send from Outreach show up here.',
};

const OP_DONE_LABEL: Record<ActionOp, string> = { done: 'Marked done', snooze: 'Snoozed', reopen: 'Moved to Needs you' };

// Panel open/closed memory is a per-browser convenience; storage can be unavailable.
const loadFlag = (key: string, fallback: boolean) => {
  try { const v = localStorage.getItem(key); return v === null ? fallback : v === '1'; } catch { return fallback; }
};
const saveFlag = (key: string, on: boolean) => { try { localStorage.setItem(key, on ? '1' : '0'); } catch { /* ignore */ } };

// The Tabler webfont has no filled icons, so the star is drawn inline: outline when off,
// filled when on (Tabler's star path).
const StarIcon = ({ on }: { on: boolean }) => (
  <svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" style={{ display: 'block' }}
    fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 17.75l-6.172 3.245l1.179 -6.873l-5 -4.867l6.9 -1l3.086 -6.253l3.086 6.253l6.9 1l-5 4.867l1.179 6.873z" />
  </svg>
);

const isTab = (v: string | null): v is Tab => !!v && TABS.some(([k]) => k === v);

const fmtDateTime = (d: string) => new Date(d).toLocaleString('en-US', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});
const fmtDay = (d: string) => new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

const byNewest = (a: ThreadEntry, b: ThreadEntry) => new Date(b.at).getTime() - new Date(a.at).getTime();
const lastEntry = (c: Contact): ThreadEntry | undefined => [...(c.thread || [])].sort(byNewest)[0];
const lastActivityAt = (c: Contact) => lastEntry(c)?.at || c.repliedAt || c.updatedAt;
const lastOutbound = (c: Contact): ThreadEntry | undefined =>
  (c.thread || []).filter(t => t.direction === 'outbound').sort(byNewest)[0];

// A snooze ends at 9am local, so the item is there when the day starts rather than at
// whatever minute you happened to press the button.
const morningIn = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(9, 0, 0, 0);
  return d;
};

// When the item got to where it is: an item that came back is waiting on you since the
// moment it came back, not since it was parked.
const cameBack = (i: ActionItem, now: Date) => (i.bucket === 'needs-you' || i.bucket === 'follow-up') && !!i.dueAt && new Date(i.dueAt) <= now;

function whenLabel(i: ActionItem, now: Date) {
  if ((i.bucket === 'waiting' || i.bucket === 'snoozed') && i.dueAt) return `back ${fmtDay(i.dueAt)}`;
  const at = cameBack(i, now) ? i.dueAt : i.since;
  return at ? relativeDay(at, now) : '';
}

function reasonLine(i: ActionItem, now: Date) {
  return [actionReasonLabel(i.bucket, i.reason), whenLabel(i, now)].filter(Boolean).join(' · ');
}

// Opens the conversation in Gmail: the exact message when we have its id, otherwise
// everything from them. authuser picks the right account when several are signed in.
function gmailUrl(c: Contact, account: string) {
  const inbound = (c.thread || []).filter(t => t.direction === 'inbound' && t.messageId).sort(byNewest)[0];
  // Never replied: what's in Gmail is what you sent them.
  const q = inbound?.messageId ? `rfc822msgid:${inbound.messageId}` : c.repliedAt ? `from:${c.email}` : `to:${c.email}`;
  const base = account ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}` : 'https://mail.google.com/mail/u/0/';
  return `${base}#search/${encodeURIComponent(q)}`;
}

export default function Mailbox() {
  const app = useApp();
  const queue = useActionQueue();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const tab: Tab = isTab(params.get('tab')) ? (params.get('tab') as Tab) : 'needs-you';

  const [loading, setLoading] = useState(!app.loaded);
  const [error, setError] = useState('');
  // ?contact=<id> opens that conversation (linked from a Company page).
  const [selectedId, setSelectedId] = useState<string | null>(params.get('contact'));
  // The command palette can open a conversation while the Mailbox is already showing,
  // and ?compose=1 asks for the reply box open. Read once per link, then dropped.
  const linkedContact = params.get('contact');
  const [composeFor, setComposeFor] = useState<string | null>(params.get('compose') === '1' ? linkedContact : null);
  useEffect(() => {
    if (!linkedContact) return;
    setSelectedId(linkedContact);
    if (params.get('compose') === '1') {
      setComposeFor(linkedContact);
      setParams(p => { const n = new URLSearchParams(p); n.delete('compose'); return n; }, { replace: true });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedContact, params.get('compose')]);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [busyAction, setBusyAction] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [snoozeDate, setSnoozeDate] = useState('');
  const [backfillCount, setBackfillCount] = useState(0);
  const [backfilling, setBackfilling] = useState(false);
  const [backfillProgress, setBackfillProgress] = useState(0);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [importantOnly, setImportantOnly] = useState(false);
  // Sent tab — its own paged list, searched on the server.
  const [sentList, setSentList] = useState<Contact[]>([]);
  const [sentPage, setSentPage] = useState(0);
  const [sentPages, setSentPages] = useState(0);
  const [sentTotal, setSentTotal] = useState<number | null>(null);
  const [sentLoading, setSentLoading] = useState(false);
  const sentReq = useRef(0);

  const [listOpen, setListOpen] = useState(() => loadFlag('mbx.list', true));
  const [ctxOpen, setCtxOpen] = useState(() => loadFlag('mbx.ctx', false));
  const [msgOpen, setMsgOpen] = useState<Record<string, boolean>>({});
  // Only one side panel at a time: opening either one closes the other.
  const toggleList = () => {
    const next = !listOpen;
    setListOpen(next); saveFlag('mbx.list', next);
    if (next && ctxOpen) { setCtxOpen(false); saveFlag('mbx.ctx', false); }
  };
  const toggleCtx = () => {
    const next = !ctxOpen;
    setCtxOpen(next); saveFlag('mbx.ctx', next);
    if (next && listOpen) { setListOpen(false); saveFlag('mbx.list', false); }
  };

  const loadSent = async (page: number, q: string) => {
    const req = ++sentReq.current;
    setSentLoading(true);
    try {
      const r = await loadSentContactsApi({ page, limit: SENT_PAGE, q: q.trim() });
      if (req !== sentReq.current) return; // a newer search replaced this one
      setSentList(prev => {
        if (page === 1) return r.contacts;
        const have = new Set(prev.map(c => c.id));
        return [...prev, ...r.contacts.filter(c => !have.has(c.id))];
      });
      setSentPage(r.page);
      setSentPages(r.pages);
      setSentTotal(r.total);
    } catch (err: any) {
      if (req !== sentReq.current) return;
      toast('Could not load sent mail: ' + err.message, 'error');
      setSentTotal(t => t ?? 0); // leave the loading state either way
    } finally {
      if (req === sentReq.current) setSentLoading(false);
    }
  };

  // First page when the tab opens, and again (debounced) whenever the search changes.
  useEffect(() => {
    if (tab !== 'sent') return;
    const t = setTimeout(() => loadSent(1, search), search ? 300 : 0);
    return () => clearTimeout(t);
  }, [tab, search]);

  // Keep a Sent row in step with a change made to the same contact (star, read).
  const patchSent = (c: Contact) => setSentList(prev => prev.map(x => (x.id === c.id ? { ...x, ...c } : x)));

  const refreshBackfillCount = () => backfillReplyCountApi().then(r => setBackfillCount(r.count)).catch(() => {});

  useEffect(() => {
    // Just the conversations this page can show, not every contact (see ?view=mailbox).
    app.initMailbox().catch(err => setError(err.message)).finally(() => setLoading(false));
    refreshBackfillCount();
  }, []);

  const setTab = (next: Tab) => {
    setParams(p => { const n = new URLSearchParams(p); n.set('tab', next); return n; }, { replace: true });
    setChecked(new Set());
    setSnoozeOpen(false);
  };

  // Older replies (detected before the thread/classification pipeline existed) only have
  // status + replySnippet — no thread entry, no category. Backfills them in bounded
  // batches (each a separate request, so a large backlog can't hit a function timeout).
  const runBackfill = async () => {
    setBackfilling(true);
    setBackfillProgress(0);
    try {
      let remaining = backfillCount;
      let processedTotal = 0;
      // `processed` counts rows touched, not rows resolved: a row whose classification
      // failed (provider rate-limited) is processed and still remaining. Stopping only on
      // processed === 0 looped back-to-back forever on such rows — 39K requests in Sep 2026.
      // So also stop when a batch didn't shrink the backlog, and never run more rounds
      // than the backlog could need. Unresolved rows retry on the mailbox cron.
      // Compared against the server's own previous answer, not the count loaded with the
      // page, so a backlog that grew since then is still drained rather than cut short.
      let prevLeft: number | null = null;
      let maxRounds = Infinity;
      for (let round = 0; round < maxRounds; round++) {
        const { processed, remaining: left } = await backfillRepliesApi(20);
        processedTotal += processed;
        if (prevLeft === null) maxRounds = Math.ceil((left + processed) / 20) + 2;
        const shrank = prevLeft === null || left < prevLeft;
        prevLeft = left;
        remaining = left;
        setBackfillProgress(processedTotal);
        if (processed === 0 || remaining === 0 || !shrank) break;
      }
      setBackfillCount(remaining);
      await app.loadMailboxContacts();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBackfilling(false);
    }
  };

  const now = useMemo(() => new Date(), [queue.items]);
  const contactsById = useMemo(() => new Map(app.contacts.map(c => [c.id, c])), [app.contacts]);

  // The queue refreshes on its own (every few minutes); a reply found meanwhile by the
  // scheduled mailbox check can name a contact this page's list doesn't hold yet.
  // Reload the list once per new set of such ids rather than dropping them.
  const missingKey = useMemo(
    () => (loading ? '' : queue.items.filter(i => !contactsById.has(i.id)).map(i => i.id).sort().join(',')),
    [loading, queue.items, contactsById],
  );
  const reloadedFor = useRef('');
  useEffect(() => {
    if (!missingKey || reloadedFor.current === missingKey) return;
    reloadedFor.current = missingKey;
    app.loadMailboxContacts().catch(() => {});
  }, [missingKey]);

  // The conversations in this tab, in the server's order for a queue tab. "All" is every
  // conversation with a reply, newest message first — contacts who were only ever emailed
  // have nothing to show in a mailbox and would flood the list.
  const inTab = useMemo<Contact[]>(() => {
    if (tab === 'sent') return sentList;
    if (!isListTab(tab)) {
      return queue.items
        .filter(i => i.bucket === tab)
        .map(i => contactsById.get(i.id))
        .filter((c): c is Contact => !!c);
    }
    return app.contacts
      .filter(c => tab === 'important'
        ? !!c.important
        : queue.byId.has(c.id) || (c.thread || []).some(t => t.direction === 'inbound'))
      .sort((a, b) => new Date(lastActivityAt(b)).getTime() - new Date(lastActivityAt(a)).getTime());
  }, [tab, queue.items, queue.byId, contactsById, app.contacts, sentList]);

  const importantCount = useMemo(() => app.contacts.filter(c => c.important).length, [app.contacts]);

  // Category counts reflect search (so switching category doesn't re-count against an
  // unrelated set) but not the category filter itself, so every option's count stays visible
  // while one is selected.
  const searched = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q || tab === 'sent') return inTab;
    return inTab.filter(c => (c.name + c.email + c.company).toLowerCase().includes(q));
  }, [inTab, search, tab]);

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const c of searched) {
      const key = c.replyClassifierOk ? (c.replyCategory || 'uncategorized') : 'needs-classification';
      counts[key] = (counts[key] || 0) + 1;
    }
    return counts;
  }, [searched]);

  const shown = useMemo(() => {
    let list = searched;
    if (categoryFilter === 'needs-classification') {
      list = list.filter(c => !c.replyClassifierOk);
    } else if (categoryFilter) {
      list = list.filter(c => c.replyClassifierOk && c.replyCategory === categoryFilter);
    }
    if (unreadOnly) list = list.filter(c => !c.replyRead);
    if (importantOnly) list = list.filter(c => c.important);
    return list;
  }, [searched, categoryFilter, unreadOnly, importantOnly]);

  const shownIds = useMemo(() => shown.map(c => c.id), [shown]);

  // Keeps a selection valid as the list changes — falls back to the top conversation rather
  // than showing a blank pane for a hidden/missing selection. Done → the next one.
  useEffect(() => {
    if (shown.length === 0) return;
    if (!shown.some(c => c.id === selectedId)) setSelectedId(shown[0].id);
  }, [shown, selectedId]);

  // Never act on rows you can't see: a filter change drops them from the selection.
  useEffect(() => {
    setChecked(prev => {
      const visible = new Set(shownIds);
      const next = new Set([...prev].filter(id => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [shownIds]);

  const selected = shown.find(c => c.id === selectedId) || null;
  const selectedItem = selected ? queue.byId.get(selected.id) || null : null;
  // ⌘K on an open conversation offers its actions first (Mark done, Snooze, Draft…).
  usePageCommands(() => {
    if (!selected) return null;
    const entity = {
      type: 'contact' as const, id: selected.id, title: selected.name || selected.email,
      subtitle: selected.company || selected.email,
      meta: { email: selected.email, company: selected.company || '', queue: selectedItem ? (selectedItem.bucket === 'follow-up' ? 'waiting' : selectedItem.bucket) : null },
    };
    return entityCommands(entity)
      .filter(c => c.id !== 'open:contact' && c.id !== 'contact.draft')
      .map(c => ({ ...c, id: `mailbox:${c.id}`, section: `This conversation · ${entity.title}` }));
  }, [selected?.id, selected?.name, selectedItem?.bucket]);
  const orderedThread = useMemo(
    () => selected ? [...(selected.thread || [])].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime()) : [],
    [selected],
  );

  // Opening a conversation is reading it. Only a click counts — the auto-selected top row
  // on page load hasn't been read by anyone.
  const open = (c: Contact) => {
    setSelectedId(c.id);
    setSnoozeOpen(false);
    if (!c.replyRead && c.repliedAt) {
      app.updateContact(c.id, { replyRead: true }).then(patchSent).catch(() => {});
    }
  };

  const act = async (ids: string[], op: ActionOp, until?: Date) => {
    if (!ids.length) return;
    setBusyAction(true);
    try {
      const n = await queue.act(ids, op, until);
      const what = OP_DONE_LABEL[op] + (op === 'snooze' && until ? ` until ${fmtDay(until.toISOString())}` : '');
      toast(ids.length === 1 ? what : `${what}: ${n} conversation${n !== 1 ? 's' : ''}`, 'success');
      setChecked(new Set());
      setSnoozeOpen(false);
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusyAction(false);
    }
  };

  const snoozeTo = (ids: string[], until: Date) => act(ids, 'snooze', until);

  // Star/unstar. Shown at once; the server then mirrors it to Gmail's star, which can take
  // a few seconds over IMAP.
  const toggleImportant = async (c: Contact) => {
    const on = !c.important;
    app.replaceContact({ ...c, important: on });
    patchSent({ ...c, important: on });
    try {
      const updated = await app.updateContact(c.id, { important: on });
      patchSent(updated);
      const what = on ? 'Marked important' : 'Removed from important';
      const gmail = updated.gmailStar === 'ok' ? ''
        : updated.gmailStar === 'not-found' ? ' (not found in Gmail)'
        : updated.gmailStar === 'skipped' ? ' (Gmail not connected)'
        : updated.gmailStar === 'failed' ? ' (Gmail will catch up on the next mailbox check)'
        : '';
      toast(what + gmail, 'success');
    } catch (err: any) {
      app.replaceContact(c);
      patchSent(c);
      toast('Could not change the star: ' + err.message, 'error');
    }
  };

  const setCategory = async (c: Contact, category: ReplyCategory) => {
    try {
      await app.updateContact(c.id, { replyCategory: category });
      toast('Category changed', 'success');
    } catch (err: any) {
      toast('Could not change the category: ' + err.message, 'error');
    }
  };

  // Keyboard: J/K move, X select, E done, H snooze menu, [ ] panels. Ignored while typing
  // or with a modifier held, so it never competes with the reply editor or browser shortcuts.
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyRef.current = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const idx = shown.findIndex(c => c.id === selectedId);
    const k = e.key.toLowerCase();
    if (k === 'j' || k === 'k') {
      const next = shown[Math.max(0, Math.min(shown.length - 1, idx + (k === 'j' ? 1 : -1)))];
      if (next) { e.preventDefault(); open(next); }
    } else if (k === 'x' && !isListTab(tab) && selected) {
      e.preventDefault();
      setChecked(prev => { const n = new Set(prev); if (n.has(selected.id)) n.delete(selected.id); else n.add(selected.id); return n; });
    } else if (k === 'e' && selected && selectedItem && selectedItem.bucket !== 'done' && !busyAction) {
      e.preventDefault();
      act([selected.id], 'done');
    } else if (k === 's' && selected) {
      e.preventDefault();
      toggleImportant(selected);
    } else if (k === 'h' && selectedItem) {
      e.preventDefault();
      setSnoozeOpen(o => !o);
    } else if (k === '[') {
      toggleList();
    } else if (k === ']') {
      toggleCtx();
    }
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyRef.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  // People you've also had a conversation with at the same company.
  const sameCompany = useMemo(() => {
    if (!selected || !selected.company) return [];
    const co = selected.company.trim().toLowerCase();
    return app.contacts.filter(c => c.id !== selected.id && c.company && c.company.trim().toLowerCase() === co
      && (queue.byId.has(c.id) || (c.thread || []).length > 0)).slice(0, 6);
  }, [selected, app.contacts, queue.byId]);

  const busy = tab === 'sent'
    ? sentTotal === null
    : (loading && app.contacts.length === 0) || !queue.loaded;
  const needsYou = queue.counts['needs-you'];
  const subtitle = tab === 'sent'
    ? `${sentTotal ?? 0} contact${sentTotal === 1 ? '' : 's'} emailed`
    : needsYou
    ? `${needsYou} need${needsYou === 1 ? 's' : ''} you · ${inTab.length} in this tab`
    : `${inTab.length} conversation${inTab.length !== 1 ? 's' : ''}`;

  return (
    <Layout title="Mailbox" subtitle={subtitle}>
      {backfillCount > 0 && (
        <div className="info-box" style={{ marginBottom: 14, display: 'flex', alignItems: 'center', gap: 10 }}>
          <i className="ti ti-history" />
          <span style={{ flex: 1 }}>
            {backfilling
              ? `Backfilling older conversations… ${backfillProgress} done so far.`
              : `${backfillCount} contact${backfillCount !== 1 ? 's have' : ' has'} sends/replies from before this thread view existed — they're missing from the list above until backfilled.`}
          </span>
          <button className="btn btn-sm" type="button" disabled={backfilling} onClick={runBackfill}>
            {backfilling ? <i className="ti ti-loader" /> : <i className="ti ti-refresh" />} Backfill now
          </button>
        </div>
      )}

      <div className="nav-tabs mailbox-tabs" role="tablist">
        {TABS.map(([key, label, icon]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}
            className={`nav-tab${tab === key ? ' active' : ''}`}>
            <i className={`ti ${icon}`} style={{ marginRight: 5 }} />{label}
            {key === 'sent' ? (
              sentTotal ? <span className="contact-count-badge" style={{ marginLeft: 6 }}>{sentTotal}</span> : null
            ) : key === 'important' ? (
              importantCount ? <span className="contact-count-badge" style={{ marginLeft: 6 }}>{importantCount}</span> : null
            ) : key !== 'all' && queue.counts[key as ActionBucket] ? (
              <span className={key === 'needs-you' ? 'tab-badge' : 'contact-count-badge'} style={{ marginLeft: 6 }}>{queue.counts[key]}</span>
            ) : null}
          </button>
        ))}
      </div>

      {busy ? (
        <div className="empty-state"><i className="ti ti-loader" />Loading…</div>
      ) : error ? (
        <div className="empty-state"><i className="ti ti-alert-triangle" />{error}</div>
      ) : inTab.length === 0 && !(tab === 'sent' && search) ? (
        <div className="empty-state"><i className={`ti ${tab === 'needs-you' ? 'ti-mood-check' : 'ti-inbox'}`} />{EMPTY[tab]}</div>
      ) : (
        <div className={`mailbox-layout mbx${listOpen ? '' : ' list-collapsed'}${ctxOpen ? '' : ' ctx-collapsed'}`}>
          <div className="mailbox-list-panel" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="mbx-panel-head">
              <span>{tab === 'sent' ? `Sent · ${sentTotal ?? 0}` : `Conversations · ${shown.length}`}</span>
              <button type="button" className="mbx-icon-btn" onClick={toggleList} aria-expanded={listOpen}
                aria-label={listOpen ? 'Collapse conversation list' : 'Expand conversation list'} title="Toggle list ([)">
                <i className={`ti ${listOpen ? 'ti-layout-sidebar-left-collapse' : 'ti-layout-sidebar-left-expand'}`} />
              </button>
            </div>
            {!listOpen && (
              <div className="mbx-mini-list">
                {shown.slice(0, 60).map(c => (
                  <button key={c.id} type="button" className={`mbx-mini${c.id === selectedId ? ' active' : ''}`}
                    title={`${c.name} · ${c.company}`} aria-label={`Open ${c.name}`} onClick={() => open(c)}>
                    <Avatar name={c.name} />
                    {!c.replyRead && c.repliedAt && <span className="mbx-mini-dot" />}
                  </button>
                ))}
              </div>
            )}
            <div className="mbx-list-body">
            <input
              type="text"
              placeholder="Search name, email or company…"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <select value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)} style={{ flex: 1, fontSize: 12.5 }}>
                <option value="">All categories ({searched.length})</option>
                {CATEGORY_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value} disabled={!categoryCounts[opt.value]}>
                    {opt.label} ({categoryCounts[opt.value] || 0})
                  </option>
                ))}
                {categoryCounts['needs-classification'] ? (
                  <option value="needs-classification">Needs classification ({categoryCounts['needs-classification']})</option>
                ) : null}
              </select>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--text2)' }}>
              <input type="checkbox" checked={unreadOnly} onChange={e => setUnreadOnly(e.target.checked)} />
              Unread only
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--text2)' }}>
              <input type="checkbox" checked={importantOnly} onChange={e => setImportantOnly(e.target.checked)} />
              Important only
            </label>
            {(search || categoryFilter || unreadOnly || importantOnly) && (
              <button className="btn btn-sm" type="button" onClick={() => { setSearch(''); setCategoryFilter(''); setUnreadOnly(false); setImportantOnly(false); }}>
                Clear filters
              </button>
            )}

            {!isListTab(tab) && shown.length > 0 && (
              <SelectionBar ids={shownIds} selected={checked} onChange={setChecked}>
                {tab !== 'done' && (
                  <button className="btn btn-sm" type="button" disabled={busyAction} onClick={() => act([...checked], 'done')}>
                    <i className="ti ti-check" /> Done
                  </button>
                )}
                <button className="btn btn-sm" type="button" disabled={busyAction} onClick={() => snoozeTo([...checked], morningIn(7))}>
                  <i className="ti ti-clock-pause" /> Snooze a week
                </button>
                {tab !== 'needs-you' && tab !== 'follow-up' && (
                  <button className="btn btn-sm" type="button" disabled={busyAction} onClick={() => act([...checked], 'reopen')}>
                    <i className="ti ti-arrow-back-up" /> Reopen
                  </button>
                )}
              </SelectionBar>
            )}

            <div className="mailbox-list" style={{ flex: 1 }}>
              {shown.length === 0 ? (
                <div className="empty-state"><i className="ti ti-search" />No conversations match these filters</div>
              ) : shown.map(contact => {
                const item = queue.byId.get(contact.id);
                const sentView = tab === 'sent';
                const last = sentView ? lastOutbound(contact) : lastEntry(contact);
                const rowAt = sentView ? (last?.at || contact.lastSentAt || contact.updatedAt) : (last?.at || lastActivityAt(contact));
                const preview = sentView
                  ? [last?.subject || contact.sentSubject, last?.text].filter(Boolean).join(' — ')
                  : last?.text || contact.replySnippet;
                return (
                  <div
                    key={contact.id}
                    className={`mailbox-row${contact.id === selectedId ? ' active' : ''}`}
                    onClick={() => open(contact)}
                  >
                    {!isListTab(tab) && (
                      <span onClick={e => e.stopPropagation()} style={{ paddingTop: 8 }}>
                        <RowCheck
                          checked={checked.has(contact.id)}
                          onToggle={() => setChecked(prev => {
                            const next = new Set(prev);
                            if (next.has(contact.id)) next.delete(contact.id); else next.add(contact.id);
                            return next;
                          })}
                        />
                      </span>
                    )}
                    <Avatar name={contact.name} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ fontWeight: contact.replyRead ? 500 : 650, fontSize: 13, display: 'flex', gap: 6, minWidth: 0 }}>
                          {!contact.replyRead && contact.repliedAt && <span className="mailbox-row-unread" aria-label="Unread" />}
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{contact.name}</span>
                        </span>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                          <button type="button" className={`mailbox-row-star${contact.important ? ' is-on' : ''}`}
                            aria-label={contact.important ? 'Remove from important' : 'Mark important'}
                            aria-pressed={!!contact.important}
                            title={contact.important ? 'Important (starred in Gmail too)' : 'Mark important'}
                            onClick={e => { e.stopPropagation(); toggleImportant(contact); }}>
                            <StarIcon on={!!contact.important} />
                          </button>
                          <span className="mailbox-row-time">{fmtDateTime(rowAt)}</span>
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text3)' }}>{contact.company}</div>
                      <div className="mailbox-row-preview">{preview || '(no content)'}</div>
                      {sentView && (contact.status === 'bounced' || contact.repliedAt) && (
                        <div className="mailbox-row-reason">
                          <span className="contact-count-badge">{contact.status === 'bounced' ? 'Bounced' : 'Replied'}</span>
                        </div>
                      )}
                      {item && (
                        <div className={`mailbox-row-reason${item.bucket === 'needs-you' ? ' needs-you' : item.bucket === 'follow-up' ? ' follow-up' : ''}`}>
                          {isListTab(tab) && <span className="contact-count-badge">{TABS.find(([k]) => k === item.bucket)?.[1]}</span>}
                          {reasonLine(item, now)}
                        </div>
                      )}
                      <ClassifierStatus contact={contact} />
                    </div>
                  </div>
                );
              })}
              {tab === 'sent' && sentPage < sentPages && (
                <button className="btn btn-sm" type="button" style={{ margin: '8px auto', display: 'block' }}
                  disabled={sentLoading} onClick={() => loadSent(sentPage + 1, search)}>
                  {sentLoading ? <i className="ti ti-loader" /> : null} Load more ({sentList.length} of {sentTotal})
                </button>
              )}
            </div>
            <div className="mbx-keys">
              <span><kbd>J</kbd>/<kbd>K</kbd> move</span><span><kbd>X</kbd> select</span>
              <span><kbd>E</kbd> done</span><span><kbd>H</kbd> snooze</span><span><kbd>S</kbd> star</span><span><kbd>[</kbd><kbd>]</kbd> panels</span>
            </div>
            </div>
          </div>

          <div className="mailbox-thread">
            {!selected ? (
              <div className="empty-state"><i className="ti ti-mail" />Select a conversation</div>
            ) : (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 650, fontSize: 15 }}>{selected.name} <CardViewsBadge views={selected.cardViews} at={selected.cardViewedAt} /></div>
                    <div style={{ fontSize: 12, color: 'var(--text2)', overflowWrap: 'anywhere' }}>
                      {selected.email}{selected.company ? <> · {companyHref(selected)
                        ? <Link to={companyHref(selected)!} title="Everything about this company">{selected.company}</Link>
                        : selected.company}</> : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <ClassifierStatus contact={selected} />
                    <button type="button" className={`mailbox-star-btn${selected.important ? ' is-on' : ''}`}
                      aria-pressed={!!selected.important} onClick={() => toggleImportant(selected)}
                      aria-label={selected.important ? 'Remove from important' : 'Mark important'}
                      title={selected.important ? 'Important — starred in Gmail too (S)' : 'Mark important (S)'}>
                      <StarIcon on={!!selected.important} />
                    </button>
                    <a className="btn btn-sm" href={gmailUrl(selected, app.sender.email)} target="_blank" rel="noreferrer"
                      title="Opens this conversation in Gmail, signed in as the account you send from">
                      <i className="ti ti-brand-gmail" /> Open in Gmail
                    </a>
                  </div>
                </div>

                {selectedItem && (
                  <div className="mailbox-queue-bar">
                    <div className="mailbox-queue-reason">
                      <b>{TABS.find(([k]) => k === selectedItem.bucket)?.[1]}</b>
                      <span>· {reasonLine(selectedItem, now)}</span>
                    </div>
                    {selectedItem.bucket !== 'done' && (
                      <button className="btn btn-sm btn-primary" type="button" disabled={busyAction} onClick={() => act([selected.id], 'done')}>
                        <i className="ti ti-check" /> Done
                      </button>
                    )}
                    <div className="mailbox-snooze">
                      <button className="btn btn-sm" type="button" disabled={busyAction} aria-expanded={snoozeOpen}
                        onClick={() => setSnoozeOpen(o => !o)}>
                        <i className="ti ti-clock-pause" /> Snooze <i className="ti ti-chevron-down" />
                      </button>
                      {snoozeOpen && (
                        <div className="mailbox-snooze-menu" role="menu">
                          <button className="btn btn-sm" type="button" onClick={() => snoozeTo([selected.id], morningIn(1))}>Tomorrow</button>
                          <button className="btn btn-sm" type="button" onClick={() => snoozeTo([selected.id], morningIn(3))}>In 3 days</button>
                          <button className="btn btn-sm" type="button" onClick={() => snoozeTo([selected.id], morningIn(7))}>In a week</button>
                          <label htmlFor="mailbox-snooze-date">
                            Until a date
                            <input id="mailbox-snooze-date" type="date" value={snoozeDate}
                              min={morningIn(1).toISOString().slice(0, 10)}
                              onChange={e => setSnoozeDate(e.target.value)} />
                          </label>
                          <button className="btn btn-sm" type="button" disabled={!snoozeDate}
                            onClick={() => { const d = new Date(snoozeDate + 'T09:00:00'); snoozeTo([selected.id], d); }}>
                            Snooze until {snoozeDate ? fmtDay(snoozeDate + 'T09:00:00') : '…'}
                          </button>
                        </div>
                      )}
                    </div>
                    {selectedItem.bucket !== 'needs-you' && selectedItem.bucket !== 'follow-up' && (
                      <button className="btn btn-sm" type="button" disabled={busyAction} onClick={() => act([selected.id], 'reopen')}>
                        <i className="ti ti-arrow-back-up" /> Reopen
                      </button>
                    )}
                    <select aria-label="Change category" value={selected.replyClassifierOk ? selected.replyCategory || '' : ''}
                      onChange={e => e.target.value && setCategory(selected, e.target.value as ReplyCategory)}
                      style={{ fontSize: 12.5, width: 'auto' }}>
                      <option value="" disabled>Set category…</option>
                      {CATEGORY_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                    </select>
                  </div>
                )}

                {selected.repliedAt && <ReplyComposer key={selected.id} contact={selected} autoOpen={composeFor === selected.id} />}

                {orderedThread.length === 0 && selected.lastSentAt && (
                  <div className="mailbox-bubble outbound">
                    <div className="mailbox-bubble-meta">You · {fmtDateTime(selected.lastSentAt)}</div>
                    {selected.sentSubject ? <b>{selected.sentSubject}</b> : null}
                    <div>(The message body wasn't stored — this was sent before conversation capture existed.)</div>
                  </div>
                )}
                {orderedThread.length === 0 && selected.replySnippet && (
                  <div className="mailbox-bubble inbound">
                    <div className="mailbox-bubble-meta">{selected.name}{selected.repliedAt ? ` · ${fmtDateTime(selected.repliedAt)}` : ''}</div>
                    {selected.replySnippet}
                  </div>
                )}
                {orderedThread.map((m, i) => {
                  const mk = `${selected.id}:${i}`;
                  const isOpen = msgOpen[mk] ?? (m.direction === 'inbound' || i === orderedThread.length - 1);
                  const body = m.text || textOfHtml(m.html) || '(no content captured)';
                  return (
                    <div key={i} className={`mailbox-bubble ${m.direction}${isOpen ? '' : ' collapsed'}`}>
                      <button type="button" className="mbx-msg-head" aria-expanded={isOpen}
                        onClick={() => setMsgOpen(o => ({ ...o, [mk]: !isOpen }))}>
                        <span className="mailbox-bubble-meta">{m.direction === 'outbound' ? 'You' : selected.name} · {fmtDateTime(m.at)}</span>
                        {!isOpen && <span className="mbx-msg-snip">{body.replace(/\s+/g, ' ').slice(0, 90)}</span>}
                        <i className={`ti ${isOpen ? 'ti-chevron-up' : 'ti-chevron-down'}`} />
                      </button>
                      {isOpen && body}
                    </div>
                  );
                })}
              </>
            )}
          </div>

          <aside className="mbx-ctx" aria-label="Contact context">
            <div className="mbx-panel-head">
              {ctxOpen && <span>Details</span>}
              <button type="button" className="mbx-icon-btn" onClick={toggleCtx} aria-expanded={ctxOpen}
                aria-label={ctxOpen ? 'Collapse details panel' : 'Expand details panel'} title="Toggle details (])">
                <i className={`ti ${ctxOpen ? 'ti-layout-sidebar-right-collapse' : 'ti-layout-sidebar-right-expand'}`} />
              </button>
            </div>
            {ctxOpen && selected && (
              <div className="mbx-ctx-body">
                <section>
                  <h4>Timeline</h4>
                  <ol className="mbx-timeline">
                    {orderedThread.length === 0 && selected.lastSentAt && (
                      <li className="out"><b>You sent a message</b><span>{fmtDateTime(selected.lastSentAt)}</span></li>
                    )}
                    {orderedThread.length === 0 && selected.repliedAt && (
                      <li className="in"><b>{selected.name.split(' ')[0]} replied</b><span>{fmtDateTime(selected.repliedAt)}</span></li>
                    )}
                    {orderedThread.map((m, i) => (
                      <li key={i} className={m.direction === 'inbound' ? 'in' : 'out'}>
                        <b>{m.direction === 'outbound' ? 'You sent a message' : `${selected.name.split(' ')[0]} replied`}</b>
                        <span>{fmtDateTime(m.at)}</span>
                      </li>
                    ))}
                    {selectedItem && (
                      <li className={`now ${selectedItem.bucket}`}>
                        <b>{TABS.find(([k]) => k === selectedItem.bucket)?.[1]}</b>
                        <span>{reasonLine(selectedItem, now)}</span>
                      </li>
                    )}
                  </ol>
                </section>
                <section>
                  <h4>Contact</h4>
                  <dl className="mbx-dl">
                    <dt>Company</dt><dd>{selected.company || '—'}</dd>
                    <dt>Email</dt><dd>{selected.email}</dd>
                    <dt>Category</dt><dd><ClassifierStatus contact={selected} /></dd>
                  </dl>
                </section>
                <section>
                  <h4>Other threads{selected.company ? ` at ${selected.company}` : ''}</h4>
                  {sameCompany.length === 0 ? (
                    <p className="mbx-muted">No other conversations here.</p>
                  ) : sameCompany.map(c => (
                    <button key={c.id} type="button" className="mbx-other" onClick={() => open(c)}>
                      <Avatar name={c.name} /><span>{c.name}</span>
                    </button>
                  ))}
                </section>
              </div>
            )}
          </aside>
        </div>
      )}
    </Layout>
  );
}
