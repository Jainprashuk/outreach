import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode,
} from 'react';
import {
  AlreadyTrackedError, createInterviewApi, deleteInterviewApi, dismissInterviewSuggestionApi,
  loadInterviewSuggestionsApi, type InterviewSuggestion, deleteInterviewFileApi, loadInterviewsApi,
  markInterviewFollowedUpApi, updateInterviewApi, uploadInterviewFileApi,
  type Interview, type InterviewFileKind, type InterviewPatch, type InterviewSource,
} from '../lib/api';
import { collectReminders, keysFor, reminderKeys, type ReminderSet } from '../lib/interviews';
import { useSession } from './SessionContext';

interface InterviewStore {
  interviews: Interview[];
  loaded: boolean;
  error: string;
  reload: () => Promise<Interview[]>;
  create: (body: InterviewPatch & { sourceType: InterviewSource; sourceId?: string | null }) => Promise<Interview>;
  update: (id: string, patch: InterviewPatch) => Promise<Interview>;
  /** `days` (3/7/14) picks the next reminder; omitted, the stage default applies. */
  markFollowedUp: (id: string, note?: string, days?: number) => Promise<Interview>;
  remove: (id: string) => Promise<void>;
  uploadFile: (id: string, kind: InterviewFileKind, file: File) => Promise<Interview>;
  removeFile: (id: string, kind: InterviewFileKind) => Promise<Interview>;
  /** The record tracking this contact/lead/job row, if any — drives the source badges. */
  forSource: (sourceType: InterviewSource, sourceId: string) => Interview | null;
  /**
   * One click, no form: the server fills the record from the job. Resolves with
   * the record and whether it already existed (re-click → the existing one).
   */
  trackJob: (jobId: string) => Promise<{ interview: Interview; existed: boolean }>;
  /** Applied jobs where the job site says a recruiter responded, not yet tracked. */
  suggestions: InterviewSuggestion[];
  reloadSuggestions: () => Promise<void>;
  dismissSuggestion: (jobId: string) => Promise<void>;
  reminders: ReminderSet;
  /** Something urgent you haven't been shown yet, and the popup hasn't run today. */
  popupDue: boolean;
  /** The popup is showing right now. */
  remindersOpen: boolean;
  /** Open the popup and record it as today's showing (call only when popupDue). */
  showReminders: () => void;
  dismissReminders: () => void;
}

// ── Popup memory ─────────────────────────────────────────────────────────────
// Kept in localStorage per account so a refresh, a new tab or a fresh login
// doesn't bring the popup back. It opens at most once a day, and only for an
// urgent item (interview soon / outcome needed) whose key isn't in `seen`.
interface PopupMemory {
  shownDay: string;   // local YYYY-MM-DD of the last showing
  closedAt: number;   // last dismissal, any tab — lets other tabs close theirs
  seen: string[];     // reminder keys already shown or entered by you
}
const EMPTY_MEMORY: PopupMemory = { shownDay: '', closedAt: 0, seen: [] };
const MAX_SEEN = 400;

const localDay = (d = new Date()) => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function readMemory(key: string | null): PopupMemory {
  if (!key) return EMPTY_MEMORY;
  try {
    const raw = JSON.parse(localStorage.getItem(key) || 'null');
    if (!raw || typeof raw !== 'object') return EMPTY_MEMORY;
    return {
      shownDay: typeof raw.shownDay === 'string' ? raw.shownDay : '',
      closedAt: typeof raw.closedAt === 'number' ? raw.closedAt : 0,
      seen: Array.isArray(raw.seen) ? raw.seen.filter((x: unknown) => typeof x === 'string') : [],
    };
  } catch { return EMPTY_MEMORY; }
}

function writeMemory(key: string | null, mem: PopupMemory) {
  if (!key) return;
  try { localStorage.setItem(key, JSON.stringify({ ...mem, seen: mem.seen.slice(-MAX_SEEN) })); } catch { /* private window etc. */ }
}

const InterviewContext = createContext<InterviewStore | null>(null);

export function InterviewProvider({ children }: { children: ReactNode }) {
  const { owner, user, loading: sessionLoading } = useSession();
  const [interviews, setInterviews] = useState<Interview[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const memKey = owner && user ? `iv-reminders:${user.id}` : null;
  const [memory, setMemory] = useState<PopupMemory>(EMPTY_MEMORY);
  const [showing, setShowing] = useState(false);
  const openedAt = useRef(0);

  useEffect(() => { setMemory(readMemory(memKey)); }, [memKey]);

  // Read-modify-write against storage (not React state) so two tabs never
  // overwrite each other's `seen` list with a stale copy.
  const updateMemory = useCallback((fn: (m: PopupMemory) => PopupMemory) => {
    const next = fn(readMemory(memKey));
    writeMemory(memKey, next);
    setMemory(next);
  }, [memKey]);

  // Dismissed in another tab → close here too.
  useEffect(() => {
    if (!memKey) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== memKey) return;
      const next = readMemory(memKey);
      setMemory(next);
      if (next.closedAt > openedAt.current) setShowing(false);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [memKey]);

  // Anything you enter or change yourself is, by definition, already seen.
  const markSeen = useCallback((iv: Interview) => {
    updateMemory(m => ({ ...m, seen: [...m.seen.filter(k => !keysFor(iv).includes(k)), ...keysFor(iv)] }));
  }, [updateMemory]);

  const reload = useCallback(async () => {
    const rows = await loadInterviewsApi();
    setInterviews(rows);
    return rows;
  }, []);

  const [suggestions, setSuggestions] = useState<InterviewSuggestion[]>([]);
  const reloadSuggestions = useCallback(async () => {
    try { setSuggestions(await loadInterviewSuggestionsApi()); } catch { /* a hint, not essential */ }
  }, []);

  // Share/unauthenticated visitors would just get a 401 here, so don't ask.
  useEffect(() => {
    if (sessionLoading || !owner) return;
    reload()
      .catch(err => setError(err.message))
      .finally(() => setLoaded(true));
    reloadSuggestions();
  }, [owner, sessionLoading, reload, reloadSuggestions]);

  // Merge one server response back into the list without a refetch.
  const upsert = useCallback((iv: Interview) => {
    markSeen(iv);
    setInterviews(prev => {
      const idx = prev.findIndex(x => x.id === iv.id);
      if (idx === -1) return [iv, ...prev];
      const next = [...prev];
      next[idx] = iv;
      return next;
    });
    return iv;
  }, [markSeen]);

  // The clock keeps moving while the tab is open, so an interview can become due
  // mid-session. Re-derive every 5 minutes rather than freezing the reminder set
  // at mount time.
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setTick(Date.now()), 5 * 60 * 1000);
    return () => clearInterval(t);
  }, []);

  const reminders = useMemo(
    () => collectReminders(interviews, new Date(tick)),
    [interviews, tick],
  );

  const urgentKeys = useMemo(() => reminderKeys(reminders), [reminders]);
  const popupDue = useMemo(() => {
    if (!loaded || !memKey || memory.shownDay === localDay()) return false;
    const seen = new Set(memory.seen);
    return urgentKeys.some(k => !seen.has(k));
    // tick: the day can roll over while the tab stays open
  }, [loaded, memKey, memory, urgentKeys, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  // Recording the showing up front (not on close) is what makes it once a day:
  // a refresh with the popup still open doesn't earn a second one.
  const showReminders = useCallback(() => {
    openedAt.current = Date.now();
    setShowing(true);
    const liveIds = new Set(interviews.map(iv => iv.id));
    updateMemory(m => ({
      ...m,
      shownDay: localDay(),
      // Drop keys for deleted records so the list stays short.
      seen: [...new Set([...m.seen.filter(k => liveIds.has(k.split(':')[1])), ...urgentKeys])],
    }));
  }, [interviews, urgentKeys, updateMemory]);

  const dismissReminders = useCallback(() => {
    setShowing(false);
    updateMemory(m => ({ ...m, closedAt: Date.now() }));
  }, [updateMemory]);

  const remindersOpen = showing && reminders.soon.length + reminders.outcome.length > 0;

  const store = useMemo<InterviewStore>(() => ({
    interviews, loaded, error, reload, reminders, popupDue, remindersOpen, showReminders, dismissReminders,

    async create(body) {
      const created = await createInterviewApi(body);
      return upsert(created);
    },
    async update(id, patch) {
      return upsert(await updateInterviewApi(id, patch));
    },
    async markFollowedUp(id, note, days) {
      return upsert(await markInterviewFollowedUpApi(id, note, days));
    },
    async remove(id) {
      await deleteInterviewApi(id);
      setInterviews(prev => prev.filter(x => x.id !== id));
    },
    async uploadFile(id, kind, file) {
      return upsert(await uploadInterviewFileApi(id, kind, file));
    },
    async removeFile(id, kind) {
      return upsert(await deleteInterviewFileApi(id, kind));
    },
    forSource(sourceType, sourceId) {
      return interviews.find(iv => iv.sourceType === sourceType && iv.sourceId === sourceId) || null;
    },
    async trackJob(jobId) {
      setSuggestions(prev => prev.filter(x => x.jobId !== jobId));
      try {
        return { interview: upsert(await createInterviewApi({ sourceType: 'job', sourceId: jobId })), existed: false };
      } catch (e) {
        if (e instanceof AlreadyTrackedError) return { interview: upsert(e.interview), existed: true };
        reloadSuggestions();
        throw e;
      }
    },
    suggestions,
    reloadSuggestions,
    async dismissSuggestion(jobId) {
      setSuggestions(prev => prev.filter(x => x.jobId !== jobId));
      try { await dismissInterviewSuggestionApi(jobId); } catch (e) { reloadSuggestions(); throw e; }
    },
  }), [interviews, loaded, error, reload, reminders, popupDue, remindersOpen, showReminders, dismissReminders, upsert,
    suggestions, reloadSuggestions]);

  return <InterviewContext.Provider value={store}>{children}</InterviewContext.Provider>;
}

export function useInterviews(): InterviewStore {
  const ctx = useContext(InterviewContext);
  if (!ctx) throw new Error('useInterviews must be used inside InterviewProvider');
  return ctx;
}
