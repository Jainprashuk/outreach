import { useState } from 'react';
import Switch from '../Switch';
import { useToast } from '../../context/ToastContext';
import { refreshCardStatsApi, type CardStats, type ProfileCardData } from '../../lib/api';
import { relativeTime } from '../../lib/format';

const PLATFORMS = [
  { id: 'github', label: 'GitHub', icon: 'ti-brand-github' },
  { id: 'leetcode', label: 'LeetCode', icon: 'ti-code' },
  { id: 'codeforces', label: 'Codeforces', icon: 'ti-chart-bar' },
] as const;
type P = typeof PLATFORMS[number]['id'];

const STALE_MS = 7 * 24 * 3600 * 1000;

function summary(id: P, s: CardStats): string | null {
  if (id === 'github' && s.github) return `${s.github.repos} repos · ${s.github.followers} followers${s.github.stars ? ` · ${s.github.stars} stars` : ''}${s.github.languages.length ? ` · ${s.github.languages.join(', ')}` : ''}`;
  if (id === 'leetcode' && s.leetcode) return `${s.leetcode.total} solved (${s.leetcode.easy} easy · ${s.leetcode.medium} medium · ${s.leetcode.hard} hard)${s.leetcode.rating ? ` · rating ${s.leetcode.rating}` : ''}`;
  if (id === 'codeforces' && s.codeforces) return s.codeforces.rating ? `Rating ${s.codeforces.rating}${s.codeforces.rank ? ` · ${s.codeforces.rank}` : ''}` : 'Unrated';
  return null;
}

/**
 * Live numbers from the coding links on the card. They refresh every morning and
 * when a coding link changes; the page shows only numbers under a week old.
 */
export default function StatsPanel({ draft, savedId, stats, onShow, onStats }: {
  draft: ProfileCardData; savedId: string | null; stats: CardStats;
  onShow: (next: ProfileCardData['showStats']) => void; onStats: (s: CardStats) => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const withLink = PLATFORMS.filter(p => draft.links.some(l => l.platform === p.id && l.url));

  const refresh = async () => {
    setBusy(true);
    try {
      const r = await refreshCardStatsApi();
      onStats(r.stats);
      const errs = Object.keys(r.stats.errors || {}).length;
      toast(errs ? 'Refreshed, with problems (see below)' : 'Stats refreshed', errs ? 'error' : 'success');
    } catch (e: any) {
      toast(e.message || 'Could not refresh', 'error');
    } finally {
      setBusy(false);
    }
  };

  if (!withLink.length) {
    return <div className="pc-hint" style={{ marginTop: 0 }}>Add a GitHub, LeetCode or Codeforces link and its numbers appear on the card, kept up to date every day.</div>;
  }
  return (
    <div className="pc-stats">
      {withLink.map(p => {
        const s = summary(p.id, stats);
        const at = stats[p.id]?.at;
        const stale = at ? Date.now() - new Date(at).getTime() > STALE_MS : false;
        const err = stats.errors?.[p.id];
        return (
          <div className="pc-stat" key={p.id}>
            <i className={`ti ${p.icon}`} />
            <div style={{ minWidth: 0 }}>
              <div className="pc-stat-name">{p.label}</div>
              <div className="pc-stat-val">{s || (savedId ? 'Not fetched yet' : 'Save the card to fetch')}</div>
              {err && <div className="pc-hint bad" style={{ marginTop: 2 }}>{err}{s ? ' Showing the last numbers.' : ''}</div>}
              {stale && <div className="pc-hint bad" style={{ marginTop: 2 }}>Over a week old, so hidden on the card until a refresh works.</div>}
            </div>
            <Switch checked={draft.showStats[p.id]} onChange={v => onShow({ ...draft.showStats, [p.id]: v })} label={`Show ${p.label} stats`} />
          </div>
        );
      })}
      <div className="pc-stats-foot">
        <span>{stats.refreshedAt ? `Updated ${relativeTime(stats.refreshedAt)} · refreshes every morning` : 'Refreshes every morning'}</span>
        <button className="btn btn-sm" type="button" disabled={busy || !savedId} onClick={refresh}>
          <i className={`ti ti-refresh${busy ? ' spin' : ''}`} /> Refresh now
        </button>
      </div>
    </div>
  );
}
