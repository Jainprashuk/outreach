import { relativeTime } from '../lib/format';

/** "Viewed card 2×": this contact opened your profile card from an email (bots excluded). */
export default function CardViewsBadge({ views, at }: { views?: number; at?: string | null }) {
  if (!views) return null;
  const when = at ? `, last ${relativeTime(at)}` : '';
  return (
    <span className="card-views-badge" title={`Opened your profile card ${views} time${views === 1 ? '' : 's'}${when}`}>
      <i className="ti ti-id-badge-2" /> Viewed card{views > 1 ? ` ${views}×` : ''}
    </span>
  );
}
