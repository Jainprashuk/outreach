import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { loadCardAnalyticsApi, type CardAnalytics as Data, type CardLink, type CardPlatform } from '../lib/api';
import { relativeTime } from '../lib/format';

const SOURCE_LABELS: Record<string, string> = {
  email: 'Email', qr: 'QR code', linkedin: 'LinkedIn', whatsapp: 'WhatsApp', x: 'X', github: 'GitHub',
  signature: 'Email signature', embed: 'Portfolio embed', direct: 'Direct / unknown', other: 'Other sites',
};

const fmtDay = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/** One series (views per day): a single hue, thin bars with rounded tops, and a tooltip on hover. */
function ViewsChart({ series }: { series: Data['series'] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...series.map(s => s.views));
  const total = series.reduce((a, s) => a + s.views, 0);
  const h = hover !== null ? series[hover] : null;
  return (
    <div className="ca-chart" role="img" aria-label={`Views per day: ${total} in ${series.length} days, most in one day ${max}`}
      onMouseLeave={() => setHover(null)}>
      <div className="ca-chart-max">{max}</div>
      <div className="ca-bars">
        {series.map((s, i) => (
          <div key={s.date} className={`ca-bar-hit${hover === i ? ' on' : ''}`} onMouseEnter={() => setHover(i)}>
            <div className="ca-bar" style={{ height: s.views ? `${Math.max(4, (s.views / max) * 100)}%` : 0 }} />
          </div>
        ))}
      </div>
      {h && hover !== null && (
        <div className="ca-tip" style={{ left: `${((hover + 0.5) / series.length) * 100}%` }}>
          <b>{h.views}</b> view{h.views === 1 ? '' : 's'}<span>{fmtDay(h.date)}</span>
        </div>
      )}
      <div className="ca-axis"><span>{fmtDay(series[0].date)}</span><span>{fmtDay(series[series.length - 1].date)}</span></div>
    </div>
  );
}

/** Ranked rows with a proportional bar: label, bar, count. */
function Ranked({ rows }: { rows: { label: string; n: number; icon?: string }[] }) {
  const max = Math.max(1, ...rows.map(r => r.n));
  return (
    <div className="ca-ranked">
      {rows.map(r => (
        <div className="ca-row" key={r.label} title={`${r.label}: ${r.n}`}>
          <span className="ca-row-label">{r.icon && <i className={`ti ${r.icon}`} />}{r.label}</span>
          <span className="ca-row-track"><span className="ca-row-bar" style={{ width: `${(r.n / max) * 100}%` }} /></span>
          <span className="ca-row-n">{r.n}</span>
        </div>
      ))}
    </div>
  );
}

export default function CardAnalytics({ links, platforms, versionNames = {} }: { links: CardLink[]; platforms: Map<string, CardPlatform>; versionNames?: Record<string, string> }) {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setError('');
    loadCardAnalyticsApi(days).then(setData).catch(e => setError(e.message));
  }, [days]);

  if (error) return <div className="pc-hint bad" style={{ marginTop: 0 }}>{error}</div>;
  if (!data) return <div className="skeleton" style={{ height: 180 }} />;

  const linkRow = (id: string) => {
    const l = links.find(x => x.id === id);
    const p = l && platforms.get(l.platform);
    return { label: l ? (l.label || p?.label || 'Link') : 'Removed link', icon: p?.icon };
  };

  return (
    <div className="ca">
      <div className="ca-range" role="group" aria-label="Time range">
        {[7, 30, 90].map(d => (
          <button key={d} type="button" className={d === days ? 'on' : ''} onClick={() => setDays(d)}>{d} days</button>
        ))}
      </div>

      <div className="ca-tiles">
        <div className="ca-tile"><div className="ca-tile-n">{data.views}</div><div className="ca-tile-l">Views</div></div>
        <div className="ca-tile"><div className="ca-tile-n">{data.uniqueVisitors}</div><div className="ca-tile-l">Unique visitors</div></div>
        <div className="ca-tile"><div className="ca-tile-n">{data.clicks}</div><div className="ca-tile-l">Link clicks</div></div>
        <div className="ca-tile"><div className="ca-tile-n">{data.resumeDownloads + data.vcardDownloads}</div><div className="ca-tile-l">Resume / contact saves</div></div>
      </div>

      {data.views === 0 ? (
        <div className="pc-hint" style={{ marginTop: 4 }}>No visits yet in the last {days} days. Put <code>{'{{profileLink}}'}</code> in a template, or share the link.</div>
      ) : (
        <>
          <div className="form-label" style={{ marginTop: 6 }}>Views per day</div>
          <ViewsChart series={data.series} />
        </>
      )}

      <div className="ca-cols">
        <div>
          <div className="form-label">Recruiters who opened it</div>
          {data.recruiters.length === 0 ? (
            <div className="pc-hint" style={{ marginTop: 0 }}>When someone opens the card from one of your emails, they show up here.</div>
          ) : (
            <table className="ca-table">
              <thead><tr><th>Contact</th><th>Opens</th><th>Last</th></tr></thead>
              <tbody>
                {data.recruiters.map(r => (
                  <tr key={r.contactId}>
                    <td><Link to={`/contacts?q=${encodeURIComponent(r.name)}`}>{r.name}</Link>{r.company && <span className="ca-co"> · {r.company}</span>}
                      {r.actions > 0 && <span className="ca-co"> · {r.actions} click{r.actions === 1 ? '' : 's'}</span>}</td>
                    <td>{r.views}</td>
                    <td>{relativeTime(r.last)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div>
          <div className="form-label">Where visits came from</div>
          {data.sources.length ? <Ranked rows={data.sources.map(s => ({ label: SOURCE_LABELS[s.source] || s.source, n: s.n }))} />
            : <div className="pc-hint" style={{ marginTop: 0 }}>Nothing yet.</div>}
          {data.versions.some(v => v.variant) && <>
            <div className="form-label" style={{ marginTop: 14 }}>Views by version</div>
            <Ranked rows={data.versions.map(v => ({ label: v.variant ? (versionNames[v.variant] || v.variant) : 'Main card', n: v.n }))} />
          </>}
          <div className="form-label" style={{ marginTop: 14 }}>Link clicks</div>
          {data.clicksByLink.length ? <Ranked rows={data.clicksByLink.map(c => ({ ...linkRow(c.linkId), n: c.n }))} />
            : <div className="pc-hint" style={{ marginTop: 0 }}>Nothing yet.</div>}
        </div>
      </div>

      <div className="pc-hint">
        <i className="ti ti-shield-check" /> {data.botsFiltered} automated open{data.botsFiltered === 1 ? '' : 's'} left out (mail scanners, link previews, crawlers). Your own visits while signed in are never counted.
      </div>
    </div>
  );
}
