// Opens and closes the command palette, owns its keyboard shortcut, and holds the
// commands the current page adds (usePageCommands) — e.g. the Mailbox adds actions for
// the conversation that's open.
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode,
} from 'react';
import { useSession } from '../../context/SessionContext';
import type { Command, Entity } from './types';

interface PaletteStore {
  isOpen: boolean;
  /** Open on the root list, optionally with text typed, or straight onto one record's actions. */
  open: (opts?: { query?: string; entity?: Entity }) => void;
  close: () => void;
  initial: { query?: string; entity?: Entity } | null;
  pageCommands: Command[];
  setPageCommands: (owner: symbol, cmds: Command[] | null) => void;
  shortcutLabel: string;
  /** Show the one-time "Press ⌘K" tip: until it's dismissed or the palette is first used. */
  showHint: boolean;
  dismissHint: () => void;
}

const PaletteContext = createContext<PaletteStore | null>(null);

const HINT_KEY = 'outreach-palette-hint';
const hintDone = () => { try { return localStorage.getItem(HINT_KEY) === 'done'; } catch { return true; } };

const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);

// Where `/` means a character, not "open the palette".
const isTypingTarget = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  if (!el) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
};

export function PaletteProvider({ children }: { children: ReactNode }) {
  const { owner } = useSession();
  const [isOpen, setIsOpen] = useState(false);
  const [initial, setInitial] = useState<PaletteStore['initial']>(null);
  const [pageMap, setPageMap] = useState<Map<symbol, Command[]>>(new Map());
  const lastFocus = useRef<HTMLElement | null>(null);
  const [hintSeen, setHintSeen] = useState(hintDone);
  const dismissHint = useCallback(() => {
    setHintSeen(true);
    try { localStorage.setItem(HINT_KEY, 'done'); } catch { /* private mode */ }
  }, []);
  // Using the palette once is the lesson; the tip never comes back after that.
  useEffect(() => { if (isOpen && !hintSeen) dismissHint(); }, [isOpen, hintSeen, dismissHint]);

  const open = useCallback((opts?: { query?: string; entity?: Entity }) => {
    lastFocus.current = document.activeElement as HTMLElement | null;
    setInitial(opts || null);
    setIsOpen(true);
  }, []);
  const close = useCallback(() => {
    setIsOpen(false);
    // Focus goes back to whatever opened it, unless the palette navigated away.
    const el = lastFocus.current;
    if (el && document.contains(el)) setTimeout(() => el.focus(), 0);
  }, []);

  useEffect(() => {
    // Share-link visitors and signed-out pages have nothing to search.
    if (!owner) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsOpen(o => {
          if (!o) { lastFocus.current = document.activeElement as HTMLElement | null; setInitial(null); }
          return !o;
        });
        return;
      }
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !isTypingTarget(e.target)
        && !document.querySelector('[aria-modal="true"]')) {
        e.preventDefault();
        open();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [owner, open]);

  const setPageCommands = useCallback((key: symbol, cmds: Command[] | null) => {
    setPageMap(prev => {
      const next = new Map(prev);
      if (cmds && cmds.length) next.set(key, cmds); else next.delete(key);
      return next;
    });
  }, []);

  const pageCommands = useMemo(() => [...pageMap.values()].flat(), [pageMap]);

  const value = useMemo<PaletteStore>(() => ({
    isOpen, open, close, initial, pageCommands, setPageCommands,
    shortcutLabel: isMac ? '⌘K' : 'Ctrl K',
    showHint: !!owner && !hintSeen,
    dismissHint,
  }), [isOpen, open, close, initial, pageCommands, setPageCommands, owner, hintSeen, dismissHint]);

  return <PaletteContext.Provider value={value}>{children}</PaletteContext.Provider>;
}

export function usePalette() {
  const ctx = useContext(PaletteContext);
  if (!ctx) throw new Error('usePalette must be used within PaletteProvider');
  return ctx;
}

/**
 * Commands that only make sense on the page that adds them, shown first in the palette
 * while the page is mounted. Pass null to add none. `deps` decide when they're rebuilt.
 */
export function usePageCommands(build: () => Command[] | null, deps: unknown[]) {
  const { setPageCommands } = usePalette();
  const key = useRef(Symbol('page-commands'));
  useEffect(() => {
    setPageCommands(key.current, build());
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => () => setPageCommands(key.current, null), [setPageCommands]);
}
