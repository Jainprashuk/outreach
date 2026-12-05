// Shapes shared by the command palette's pieces.
import type { NavigateFunction } from 'react-router-dom';
import type { SearchResult } from '../../lib/api';
import type { useActionQueue } from '../../context/ActionQueueContext';
import type { useInterviews } from '../../context/InterviewContext';
import type { useNotifications } from '../../context/NotificationContext';
import type { useSession } from '../../context/SessionContext';

export type ToastFn = (msg: string, type?: 'success' | 'error' | 'info', duration?: number) => void;

/** Everything a command may use. Built once per render of the palette from the app's own contexts. */
export interface PaletteCtx {
  navigate: NavigateFunction;
  toast: ToastFn;
  session: ReturnType<typeof useSession>;
  queue: ReturnType<typeof useActionQueue>;
  interviews: ReturnType<typeof useInterviews>;
  notifications: ReturnType<typeof useNotifications>;
}

/** The one argument a command can ask for (a snooze date, a stage, a value). */
export interface ArgSpec {
  kind: 'date' | 'enum' | 'text';
  label: string;
  placeholder?: string;
  /** enum: the choices. date: quick picks shown as rows (each parsed with parseWhen). */
  options?: Array<{ value: string; label: string }>;
}

export interface Command {
  id: string;
  title: string;
  subtitle?: string;
  icon: string;
  section: string;
  keywords?: string[];
  /** Outward-facing or destructive: Enter once arms it, Enter again runs it. */
  danger?: boolean;
  confirmText?: string | ((arg?: any) => string);
  arg?: ArgSpec;
  /** Keep the palette open after it runs (e.g. a stage change you may follow with another). */
  keepOpen?: boolean;
  /** What changed, for pages listening to `outreach:data-changed`. */
  changes?: string;
  /** Return a message for the toast; throw to show an error. */
  run: (ctx: PaletteCtx, arg?: any) => Promise<string | void> | string | void;
}

export type Entity = SearchResult;
