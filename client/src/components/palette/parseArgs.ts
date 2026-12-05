// Turning what the user types after a command ("3d", "mon", "dec 12") into a value.
// Times are the browser's local time; a date with no time means 9am.

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MAX_DAYS = 366;

const at9 = (d: Date) => { const x = new Date(d); x.setHours(9, 0, 0, 0); return x; };

/** A future date from text, or null. */
export function parseWhen(raw: string, now = new Date()): Date | null {
  const s = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s) return null;
  let d: Date | null = null;

  const rel = s.match(/^(?:in )?(\d{1,3}) ?(m|min|mins|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?)$/);
  if (rel) {
    const n = Number(rel[1]);
    const u = rel[2][0];
    const ms = u === 'm' ? 60_000 : u === 'h' ? 3_600_000 : u === 'd' ? DAY_MS : 7 * DAY_MS;
    d = new Date(now.getTime() + n * ms);
    if (u === 'd' || u === 'w') d = at9(d);
  } else if (s === 'tomorrow' || s === 'tmrw' || s === 'tmr') {
    d = at9(new Date(now.getTime() + DAY_MS));
  } else if (s === 'next week') {
    const add = ((8 - now.getDay()) % 7) || 7; // next Monday
    d = at9(new Date(now.getTime() + add * DAY_MS));
  } else if (s === 'next month') {
    d = at9(new Date(now.getFullYear(), now.getMonth() + 1, 1));
  } else {
    const wd = WEEKDAYS.findIndex(w => s.replace(/^(next|on) /, '').startsWith(w));
    if (wd >= 0 && /^(next |on )?[a-z]+$/.test(s)) {
      const add = ((wd - now.getDay() + 7) % 7) || 7;
      d = at9(new Date(now.getTime() + add * DAY_MS));
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const [y, m, day] = s.split('-').map(Number);
      d = new Date(y, m - 1, day, 9);
    } else {
      // "dec 12", "12 dec", "12 december"
      const m1 = s.match(/^([a-z]{3})[a-z]* (\d{1,2})$/);
      const m2 = s.match(/^(\d{1,2}) ([a-z]{3})[a-z]*$/);
      const mon = m1 ? m1[1] : m2 ? m2[2] : null;
      const day = m1 ? Number(m1[2]) : m2 ? Number(m2[1]) : NaN;
      const mi = mon ? MONTHS.indexOf(mon) : -1;
      if (mi >= 0 && day >= 1 && day <= 31) {
        d = new Date(now.getFullYear(), mi, day, 9);
        if (d.getTime() <= now.getTime()) d = new Date(now.getFullYear() + 1, mi, day, 9);
      }
    }
  }
  if (!d || Number.isNaN(d.getTime())) return null;
  if (d.getTime() <= now.getTime() || d.getTime() - now.getTime() > MAX_DAYS * DAY_MS) return null;
  return d;
}

export const fmtWhen = (d: Date | string) => new Date(d).toLocaleString(undefined, {
  weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
});

export const DATE_PICKS: Array<{ value: string; label: string }> = [
  { value: '3h', label: 'In 3 hours' },
  { value: 'tomorrow', label: 'Tomorrow' },
  { value: '3d', label: 'In 3 days' },
  { value: 'next week', label: 'Next week' },
  { value: '2w', label: 'In 2 weeks' },
];

/** Enum options whose value or label starts with (or contains) the text, best first. */
export function matchOptions<T extends { value: string; label: string }>(opts: T[], raw: string): T[] {
  const s = raw.trim().toLowerCase();
  if (!s) return opts;
  const starts = opts.filter(o => o.label.toLowerCase().startsWith(s) || o.value.startsWith(s));
  const has = opts.filter(o => !starts.includes(o) && (o.label.toLowerCase().includes(s) || o.value.includes(s)));
  return [...starts, ...has];
}
