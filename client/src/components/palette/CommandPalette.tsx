// The command palette (⌘K / Ctrl K, or `/`): go anywhere, find any record, do anything
// the buttons do — and "Ask" in plain English, which proposes actions you confirm.
//
// Levels stack like a breadcrumb: root → one record's actions → a command's argument,
// or root → an Ask preview. Backspace on an empty box or Esc goes back one level.
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useToast } from '../../context/ToastContext';
import { useSession } from '../../context/SessionContext';
import { useActionQueue } from '../../context/ActionQueueContext';
import { useInterviews } from '../../context/InterviewContext';
import { useNotifications } from '../../context/NotificationContext';
import { reminderCount } from '../../lib/interviews';
import {
  interpretCommandApi, searchTargetsApi,
  type CommandIntent, type InterpretResult,
} from '../../lib/api';
import { usePalette } from './PaletteContext';
import { useSearch } from './useSearch';
import { score } from './match';
import { fmtWhen, matchOptions, parseWhen } from './parseArgs';
import { loadRecents, pushRecent, type Recent } from './recents';
import {
  describeIntent, emitChanged, ENTITY_ICON, ENTITY_LABEL, entityCommands, globalCommands, hrefFor, runIntent,
} from './commands';
import type { ArgSpec, Command, Entity, PaletteCtx } from './types';
import '../../styles/palette.css';

type Level =
  | { kind: 'entity'; entity: Entity }
  | { kind: 'arg'; command: Command; entity?: Entity }
  | { kind: 'ask'; text: string };

interface Preview {
  intent: CommandIntent;
  count: number | null;
  ids: string[];
  names: string[];
  capped?: boolean;
  error?: string;
}
type AskState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'done'; result: InterpretResult; previews: Preview[] };

interface Row {
  key: string;
  section: string;
  icon: string;
  title: string;
  subtitle?: string;
  hint?: string;
  danger?: boolean;
  armedText?: string;
  disabled?: boolean;
  onSelect?: () => void | Promise<void>;
  onDrill?: () => void;
}

const ENTITY_ORDER: Entity['type'][] = [
  'contact', 'interview', 'job', 'lead', 'company', 'campaign', 'prospect', 'recruiter', 'template', 'rule', 'blocklist',
];
const MAX_ACTIONS = 6;
const MAX_PAGES = 5;

/** A command's argument from typed text, or null when it doesn't parse. */
function resolveArg(spec: ArgSpec, text: string): { value: any; label: string } | null {
  if (spec.kind === 'date') {
    const d = parseWhen(text);
    return d ? { value: d, label: fmtWhen(d) } : null;
  }
  if (spec.kind === 'enum') {
    const hit = matchOptions(spec.options || [], text)[0];
    return hit ? { value: hit.value, label: hit.label } : null;
  }
  const v = text.trim();
  return v ? { value: v, label: v } : null;
}

const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

export default function CommandPalette() {
  const palette = usePalette();
  const navigate = useNavigate();
  const toast = useToast();
  const session = useSession();
  const queue = useActionQueue();
  const interviews = useInterviews();
  const notifications = useNotifications();
  const ctx: PaletteCtx = { navigate, toast, session, queue, interviews, notifications };

  const [query, setQuery] = useState('');
  const [stack, setStack] = useState<Level[]>([]);
  const [active, setActive] = useState(0);
  const [armed, setArmed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<AskState | null>(null);
  const [recents, setRecents] = useState<Recent[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const level = stack[stack.length - 1] || null;

  // Fresh state every time it opens.
  useEffect(() => {
    if (!palette.isOpen) return;
    setQuery(palette.initial?.query || '');
    setStack(palette.initial?.entity ? [{ kind: 'entity', entity: palette.initial.entity }] : []);
    setActive(0); setArmed(null); setAsk(null); setBusy(false);
    setRecents(loadRecents());
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [palette.isOpen, palette.initial]);

  // Prefixes on the root level: > actions, # pages, @ records, ? ask.
  const prefix = !level && /^[>#@?]/.test(query) ? query[0] : '';
  const text = prefix ? query.slice(1).trimStart() : query;
  const searching = palette.isOpen && !level && (prefix === '' || prefix === '@');
  const search = useSearch(text, searching);

  const commands = useMemo(() => (palette.isOpen ? globalCommands(ctx) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [palette.isOpen, session.isAdmin, session.canSeeLibrary]);

  const push = (l: Level) => { setStack(s => [...s, l]); setQuery(''); setActive(0); setArmed(null); };
  const pop = () => { setStack(s => s.slice(0, -1)); setQuery(''); setActive(0); setArmed(null); if (level?.kind === 'ask') setAsk(null); };

  // ── Doing things ──────────────────────────────────────────────────────────
  const execute = async (cmd: Command, key: string, arg?: any, recent?: Recent) => {
    if (busy) return;
    if (cmd.danger && armed !== key) { setArmed(key); return; }
    setArmed(null);
    setBusy(true);
    try {
      const msg = await cmd.run(ctx, arg);
      if (msg) toast(msg, 'success');
      if (cmd.changes) emitChanged(cmd.changes);
      search.invalidate();
      if (recent) pushRecent(recent);
      palette.close();
    } catch (e: any) {
      toast(e?.message || 'That didn’t work', 'error');
    } finally {
      setBusy(false);
    }
  };

  const openEntity = (e: Entity) => {
    pushRecent({ kind: 'entity', entity: e });
    navigate(hrefFor(e));
    palette.close();
  };

  const runCommandRow = (cmd: Command, entity?: Entity, keyPrefix = 'cmd'): Row => {
    const key = `${keyPrefix}:${entity ? `${entity.type}:${entity.id}:` : ''}${cmd.id}`;
    const confirm = typeof cmd.confirmText === 'function' ? cmd.confirmText() : cmd.confirmText;
    return {
      key, section: cmd.section, icon: cmd.icon, title: cmd.title, subtitle: cmd.subtitle,
      hint: cmd.arg ? '…' : undefined, danger: cmd.danger, armedText: confirm || 'Press Enter again to confirm',
      onSelect: () => {
        if (cmd.arg) { push({ kind: 'arg', command: cmd, entity }); return; }
        return execute(cmd, key, undefined, entity ? { kind: 'entity', entity } : { kind: 'command', id: cmd.id, title: cmd.title, icon: cmd.icon });
      },
    };
  };

  const startAsk = async (sentence: string) => {
    push({ kind: 'ask', text: sentence });
    setAsk({ status: 'loading' });
    try {
      const result = await interpretCommandApi(sentence);
      let previews: Preview[] = [];
      if ('intents' in result) {
        previews = await Promise.all(result.intents.map(async (intent): Promise<Preview> => {
          if (!intent.target) return { intent, count: null, ids: [], names: [] };
          try {
            const t = await searchTargetsApi(intent.target.type, intent.target.filters);
            return { intent, count: t.count, ids: t.ids, names: t.items.map(i => i.title), capped: t.capped };
          } catch (e: any) {
            return { intent, count: 0, ids: [], names: [], error: e.message };
          }
        }));
      }
      setAsk({ status: 'done', result, previews });
      setActive(0);
    } catch (e: any) {
      setAsk({ status: 'error', error: e?.message || 'Ask failed' });
    }
  };

  const runPreview = async (p: Preview) => {
    const { intent } = p;
    if (intent.action === 'search') {
      setStack([]); setAsk(null); setQuery(String(intent.args.q || '')); setActive(0);
      return;
    }
    const cmd: Command = {
      id: `ask:${intent.action}`, title: describeIntent(intent, p.count), icon: 'ti-sparkles', section: 'Ask',
      danger: intent.danger === 'confirm', changes: intent.target?.type,
      run: c => runIntent(intent, p.ids.slice(0, intent.target?.max ?? p.ids.length), c),
    };
    await execute(cmd, `ask:${intent.action}:${p.ids.length}`);
  };

  // ── Rows for the current level ────────────────────────────────────────────
  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    const scored = (cmds: Command[], q: string) => cmds
      .map(c => ({ c, s: score(q, c.title, [...(c.keywords || []), c.subtitle || ''] ) }))
      .filter((x): x is { c: Command; s: number } => x.s !== null)
      .sort((a, b) => b.s - a.s)
      .map(x => x.c);

    // One record's actions, plus "snooze 3d"-style typed shortcuts.
    if (level?.kind === 'entity') {
      const cmds = entityCommands(level.entity);
      const [first, ...rest] = query.trim().split(/\s+/);
      if (first && rest.length) {
        for (const c of cmds) {
          if (!c.arg || !c.title.toLowerCase().split(/\s+/).some(w => w.startsWith(first.toLowerCase()))) continue;
          const v = resolveArg(c.arg, rest.join(' '));
          if (!v) continue;
          const key = `typed:${c.id}:${v.label}`;
          const confirm = typeof c.confirmText === 'function' ? c.confirmText(v.label) : c.confirmText;
          out.push({ key, section: level.entity.title, icon: c.icon, title: `${c.title}: ${v.label}`, danger: c.danger,
            armedText: confirm, onSelect: () => execute(c, key, v.value, { kind: 'entity', entity: level.entity }) });
        }
      }
      scored(cmds, query).forEach(c => out.push(runCommandRow(c, level.entity)));
      return out;
    }

    // A command's argument.
    if (level?.kind === 'arg') {
      const { command: c, entity } = level;
      const recent: Recent = entity ? { kind: 'entity', entity } : { kind: 'command', id: c.id, title: c.title, icon: c.icon };
      const row = (value: any, label: string, keySuffix: string): Row => {
        const key = `arg:${c.id}:${keySuffix}`;
        const confirm = typeof c.confirmText === 'function' ? c.confirmText(label) : c.confirmText;
        return { key, section: c.arg!.label, icon: c.icon, title: `${c.title}: ${label}`, danger: c.danger, armedText: confirm,
          onSelect: () => execute(c, key, value, recent) };
      };
      const spec = c.arg!;
      if (spec.kind === 'date') {
        const typed = query.trim() ? parseWhen(query) : null;
        if (typed) out.push(row(typed, fmtWhen(typed), 'typed'));
        else if (query.trim()) out.push({ key: 'arg:bad', section: spec.label, icon: 'ti-calendar-question', title: `Can’t read “${query.trim()}” as a date`, subtitle: 'Try 3d, 2w, tomorrow, mon, next week or dec 12', disabled: true });
        if (!query.trim()) (spec.options || []).forEach(o => { const d = parseWhen(o.value); if (d) out.push(row(d, `${o.label} — ${fmtWhen(d)}`, o.value)); });
      } else if (spec.kind === 'enum') {
        matchOptions(spec.options || [], query).forEach(o => out.push(row(o.value, o.label, o.value)));
      } else if (query.trim()) {
        out.push(row(query.trim(), query.trim(), 'typed'));
      } else {
        out.push({ key: 'arg:hint', section: spec.label, icon: 'ti-keyboard', title: spec.placeholder || `Type ${spec.label.toLowerCase()}`, disabled: true });
      }
      return out;
    }

    // An Ask preview.
    if (level?.kind === 'ask') {
      const section = 'Ask';
      if (!ask || ask.status === 'loading') {
        out.push({ key: 'ask:loading', section, icon: 'ti-loader-2 cmdk-spin', title: 'Working out what you mean…', disabled: true });
        return out;
      }
      if (ask.status === 'error') {
        out.push({ key: 'ask:error', section, icon: 'ti-alert-triangle', title: ask.error, disabled: true });
        return out;
      }
      const r = ask.result;
      if ('unavailable' in r) {
        out.push({ key: 'ask:key', section, icon: 'ti-key', title: 'Add an AI key in Settings to use Ask', subtitle: 'A free Groq key is enough',
          onSelect: () => { navigate('/settings#ai'); palette.close(); } });
        return out;
      }
      if ('unsupported' in r) {
        out.push({ key: 'ask:unsupported', section, icon: 'ti-mood-confuzed', title: r.explain || 'That isn’t something Ask can do yet.', disabled: true });
        out.push({ key: 'ask:search', section, icon: 'ti-search', title: `Search for “${level.text}” instead`,
          onSelect: () => { setStack([]); setAsk(null); setQuery(level.text); } });
        return out;
      }
      ask.previews.forEach((p, i) => {
        const max = p.intent.target?.max ?? Infinity;
        const tooMany = p.count !== null && p.count > max;
        const none = p.count === 0;
        const names = p.names.slice(0, 5).join(', ') + (p.count && p.count > 5 ? ` and ${p.count - 5} more` : '');
        out.push({
          key: `ask:${i}`, section: r.explain || section, icon: p.intent.action === 'nav.go' ? 'ti-arrow-right' : 'ti-sparkles',
          title: describeIntent(p.intent, p.count),
          subtitle: p.error ? p.error
            : none ? 'Nothing matches — nothing to do'
            : tooMany ? `That’s ${p.count}${p.capped ? '+' : ''} — more than ${max} at once. Narrow it down.`
            : names || undefined,
          disabled: !!p.error || none || tooMany,
          danger: p.intent.danger === 'confirm',
          armedText: 'Press Enter again to confirm',
          hint: 'Enter to run',
          onSelect: () => runPreview(p),
        });
      });
      if (r.dropped) out.push({ key: 'ask:dropped', section: r.explain || section, icon: 'ti-info-circle', title: `${r.dropped} part${r.dropped === 1 ? '' : 's'} of that couldn’t be done and ${r.dropped === 1 ? 'was' : 'were'} left out`, disabled: true });
      return out;
    }

    // Root.
    const q = text.trim();
    const actions = commands.filter(c => c.section === 'Actions');
    const pages = commands.filter(c => c.section === 'Pages');
    const pageCmds = palette.pageCommands;

    if (!q && !prefix) {
      pageCmds.forEach(c => out.push({ ...runCommandRow(c, undefined, 'page'), section: c.section || 'On this page' }));
      recents.forEach(r => {
        if (r.kind === 'command') {
          const c = commands.find(x => x.id === r.id);
          if (c) out.push({ ...runCommandRow(c, undefined, 'recent'), section: 'Recent' });
        } else {
          const e = r.entity;
          out.push({ key: `recent:${e.type}:${e.id}`, section: 'Recent', icon: ENTITY_ICON[e.type], title: e.title, subtitle: e.subtitle,
            hint: '⇥ actions', onSelect: () => openEntity(e), onDrill: () => push({ kind: 'entity', entity: e }) });
        }
      });
      const needsYou = queue.counts['needs-you'];
      const followUp = queue.counts['follow-up'];
      const due = reminderCount(interviews.reminders);
      if (needsYou) out.push({ key: 'sug:needs-you', section: 'Suggested', icon: 'ti-bell-ringing', title: `${needsYou} ${needsYou === 1 ? 'reply is' : 'replies are'} waiting on you`, subtitle: 'Mailbox › Needs you',
        onSelect: () => { navigate('/mailbox?tab=needs-you'); palette.close(); } });
      if (followUp) out.push({ key: 'sug:follow-up', section: 'Suggested', icon: 'ti-arrow-forward-up', title: `${followUp} ${followUp === 1 ? 'person is' : 'people are'} due a follow-up`, subtitle: 'Mailbox › Follow up',
        onSelect: () => { navigate('/mailbox?tab=follow-up'); palette.close(); } });
      if (due) out.push({ key: 'sug:interviews', section: 'Suggested', icon: 'ti-user-check', title: `${due} interview${due === 1 ? '' : 's'} need${due === 1 ? 's' : ''} attention`, subtitle: 'Interviews',
        onSelect: () => { navigate('/interviews'); palette.close(); } });
      actions.slice(0, 4).forEach(c => out.push({ ...runCommandRow(c, undefined, 'quick'), section: 'Quick actions' }));
      return out;
    }

    if (prefix === '?') {
      if (q) out.push({ key: 'ask', section: 'Ask', icon: 'ti-sparkles', title: `Ask: ${q}`, subtitle: 'Turns what you wrote into actions you can check before they run', onSelect: () => startAsk(q) });
      else out.push({ key: 'ask:hint', section: 'Ask', icon: 'ti-sparkles', title: 'Say what you want done', subtitle: 'e.g. snooze all follow-ups from Razorpay till Monday', disabled: true });
      return out;
    }

    if (prefix === '' || prefix === '>') {
      const acts = scored([...pageCmds, ...actions], q);
      acts.slice(0, prefix === '>' ? 50 : MAX_ACTIONS).forEach(c => out.push({ ...runCommandRow(c), section: 'Actions' }));
    }
    if (prefix === '' || prefix === '#') {
      scored(pages, q).slice(0, prefix === '#' ? 50 : MAX_PAGES).forEach(c => out.push(runCommandRow(c)));
    }
    if (prefix === '' || prefix === '@') {
      const byType = new Map<Entity['type'], Entity[]>();
      search.results.forEach(e => byType.set(e.type, [...(byType.get(e.type) || []), e]));
      ENTITY_ORDER.forEach(t => (byType.get(t) || []).forEach(e => out.push({
        key: `ent:${e.type}:${e.id}`, section: ENTITY_LABEL[t], icon: ENTITY_ICON[t], title: e.title, subtitle: e.subtitle,
        hint: '⇥ actions', onSelect: () => openEntity(e), onDrill: () => push({ kind: 'entity', entity: e }),
      })));
      if (q.length >= 2 && search.loading && !search.results.length) out.push({ key: 'search:loading', section: 'Records', icon: 'ti-loader-2 cmdk-spin', title: 'Searching…', disabled: true });
      if (search.error) out.push({ key: 'search:error', section: 'Records', icon: 'ti-alert-triangle', title: search.error, disabled: true });
    }
    if (prefix === '' && wordCount(q) >= 3) {
      out.push({ key: 'ask', section: 'Ask', icon: 'ti-sparkles', title: `Ask: ${q}`, subtitle: 'Let the AI turn this into actions you confirm', onSelect: () => startAsk(q) });
    }
    if (!out.length && !search.loading) out.push({ key: 'empty', section: 'Nothing found', icon: 'ti-search-off', title: `Nothing matches “${q}”`, subtitle: 'Start with ? to ask in plain English', disabled: true });
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level, query, text, prefix, commands, palette.pageCommands, recents, search.results, search.loading, search.error, ask, queue.counts, interviews.reminders]);

  // Keep the highlight on a real row.
  useEffect(() => {
    if (active >= rows.length || rows[active]?.disabled) {
      const i = rows.findIndex(r => !r.disabled);
      setActive(i < 0 ? 0 : i);
    }
  }, [rows, active]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (!palette.isOpen) return null;

  const move = (dir: 1 | -1) => {
    if (!rows.length) return;
    let i = active;
    for (let n = 0; n < rows.length; n++) {
      i = (i + dir + rows.length) % rows.length;
      if (!rows[i].disabled) break;
    }
    setActive(i);
    setArmed(null);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const row = rows[active];
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); move(1); break;
      case 'ArrowUp': e.preventDefault(); move(-1); break;
      case 'Enter':
        e.preventDefault();
        if (row && !row.disabled && !busy) row.onSelect?.();
        break;
      case 'Tab':
        if (row?.onDrill) { e.preventDefault(); row.onDrill(); }
        else e.preventDefault();
        break;
      case 'ArrowRight': {
        const el = e.currentTarget;
        if (row?.onDrill && el.selectionStart === el.value.length) { e.preventDefault(); row.onDrill(); }
        break;
      }
      case 'Backspace':
        if (!query && stack.length) { e.preventDefault(); pop(); }
        break;
      case 'Escape':
        e.preventDefault();
        // A page modal under the palette listens for Escape on document; this one is ours.
        e.stopPropagation();
        if (armed) setArmed(null);
        else if (stack.length) pop();
        else palette.close();
        break;
      default:
    }
  };

  const placeholder = !level ? 'Search, jump to a page, or run a command…  (? to ask)'
    : level.kind === 'entity' ? `What to do with ${level.entity.title}…  (try “snooze 3d”)`
    : level.kind === 'arg' ? (level.command.arg?.placeholder || level.command.arg?.label || '')
    : 'Esc to go back';

  const crumbs = stack.map(l => (l.kind === 'entity' ? l.entity.title : l.kind === 'arg' ? l.command.title : 'Ask'));
  const activeRow = rows[active];

  let lastSection = '';
  return (
    <div className="cmdk-overlay" onMouseDown={e => { if (e.target === e.currentTarget) palette.close(); }}>
      <div className="cmdk" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="cmdk-head">
          <i className={`ti ${busy ? 'ti-loader-2 cmdk-spin' : 'ti-search'} cmdk-head-icon`} />
          {crumbs.map((c, i) => (
            <button key={i} type="button" className="cmdk-crumb" title="Go back here"
              onClick={() => { setStack(s => s.slice(0, i + 1)); setQuery(''); setActive(0); setArmed(null); inputRef.current?.focus(); }}>
              {c}
            </button>
          ))}
          <input
            ref={inputRef}
            className="cmdk-input"
            value={query}
            placeholder={placeholder}
            onChange={e => { setQuery(e.target.value); setActive(0); setArmed(null); }}
            onKeyDown={onKeyDown}
            role="combobox"
            aria-expanded="true"
            aria-controls="cmdk-list"
            aria-activedescendant={activeRow ? `cmdk-row-${active}` : undefined}
            aria-autocomplete="list"
            spellCheck={false}
            autoComplete="off"
          />
          {level?.kind === 'ask' && <span className="cmdk-ask-text" title={level.text}>“{level.text}”</span>}
        </div>

        <div className="cmdk-list" id="cmdk-list" role="listbox" ref={listRef}>
          {rows.map((r, i) => {
            const header = r.section !== lastSection ? r.section : null;
            lastSection = r.section;
            const isArmed = armed === r.key;
            return (
              <Fragment key={r.key}>
                {header && <div className="cmdk-section" role="presentation">{header}</div>}
                <div
                  id={`cmdk-row-${i}`}
                  data-index={i}
                  role="option"
                  aria-selected={i === active}
                  aria-disabled={r.disabled || undefined}
                  className={`cmdk-row${i === active ? ' active' : ''}${r.disabled ? ' disabled' : ''}${r.danger ? ' danger' : ''}${isArmed ? ' armed' : ''}`}
                  onMouseMove={() => { if (!r.disabled && i !== active) { setActive(i); setArmed(null); } }}
                  onClick={() => { if (!r.disabled && !busy) { setActive(i); r.onSelect?.(); inputRef.current?.focus(); } }}
                >
                  <i className={`ti ${isArmed ? 'ti-alert-triangle' : r.icon} cmdk-row-icon`} />
                  <div className="cmdk-row-text">
                    <div className="cmdk-row-title">{isArmed ? r.armedText : r.title}</div>
                    {!isArmed && r.subtitle && <div className="cmdk-row-sub">{r.subtitle}</div>}
                  </div>
                  {r.onDrill && i === active && (
                    <button type="button" className="cmdk-drill" aria-label="Show actions" tabIndex={-1}
                      onClick={ev => { ev.stopPropagation(); r.onDrill?.(); inputRef.current?.focus(); }}>
                      <i className="ti ti-dots" />
                    </button>
                  )}
                  {r.hint && i === active && !r.onDrill && <span className="cmdk-hint">{r.hint}</span>}
                </div>
              </Fragment>
            );
          })}
        </div>

        <div className="cmdk-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> move</span>
          <span><kbd>↵</kbd> {activeRow?.danger && armed !== activeRow.key ? 'arm' : 'run / open'}</span>
          {activeRow?.onDrill && <span><kbd>⇥</kbd> actions</span>}
          <span><kbd>esc</kbd> {stack.length ? 'back' : 'close'}</span>
          {!level && <span className="cmdk-foot-tip"><kbd>&gt;</kbd> actions <kbd>#</kbd> pages <kbd>@</kbd> records <kbd>?</kbd> ask</span>}
        </div>
      </div>
    </div>
  );
}
