// The last few things picked in the palette, shown when it opens empty. Per browser;
// cleared on sign-out (SessionContext) like the other per-viewer state.
import type { Entity } from './types';

export const RECENTS_KEY = 'outreach-palette-recent';
const MAX = 8;

export type Recent =
  | { kind: 'command'; id: string; title: string; icon: string }
  | { kind: 'entity'; entity: Entity };

const keyOf = (r: Recent) => (r.kind === 'command' ? `c:${r.id}` : `e:${r.entity.type}:${r.entity.id}`);

export function loadRecents(): Recent[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENTS_KEY) || '[]');
    return Array.isArray(v) ? v.slice(0, MAX) : [];
  } catch { return []; }
}

export function pushRecent(r: Recent) {
  try {
    const k = keyOf(r);
    const next = [r, ...loadRecents().filter(x => keyOf(x) !== k)].slice(0, MAX);
    localStorage.setItem(RECENTS_KEY, JSON.stringify(next));
  } catch { /* private mode */ }
}
