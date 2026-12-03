// Analytics → Recruiters. One question first: is emailing the people behind the
// jobs worth it? Their reply rate next to everyone else you emailed, and what the
// platforms say happened to applications whose recruiter you also emailed. The
// rest (funnel, address quality, platforms, agencies, lookups) explains why.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Card, HBar } from '../AnalyticsCards';
import { PLATFORM_LABEL } from '../naukri/platform';
import { recruiterAnalyticsApi, type PlatformId, type RecruiterAnalytics, type RecruiterBucket } from '../../lib/api';
import { cvar, pct } from '../../lib/analytics';

// Below this many, a rate is mostly noise — say so instead of implying a verdict.
const MIN_FOR_RATE = 10;

const FUNNEL_LABEL: Record<RecruiterAnalytics['funnel'][number]['key'], string> = {
  named: 'Named on a job', email: 'Email known', outreach: 'In outreach', emailed: 'Emailed', replied: 'Replied',
};
const SOURCE_LABEL: Record<string, { label: string; help: string }> = {
  shown: { label: 'Shown on the job', help: 'The platform printed their own address' },
  'shown-shared': { label: 'Shown — shared inbox', help: 'careers@, hr@ … printed on the job' },
  'guess-high': { label: 'Guessed · high', help: 'Proven company format' },
  'guess-medium': { label: 'Guessed · medium', help: 'One sign the format is right' },
  'guess-low': { label: 'Guessed · low', help: 'Best guess, no proof' },
  none: { label: 'No address yet', help: 'Name only — Find email on the Recruiters tab' },
};

function Rate({ n, d, bad }: { n: number; d: number; bad?: boolean }) {
  if (!d) return <span style={{ color: 'var(--text3)' }}>—</span>;
  const r = pct(n, d);
  const alarming = bad && d >= MIN_FOR_RATE && r > 10;
  return (
    <span style={{ fontWeight: 600, color: alarming ? 'var(--red)' : 'var(--text)' }}
      title={d < MIN_FOR_RATE ? `Only ${d} — too few to trust this rate yet` : undefined}>
      {r}%{d < MIN_FOR_RATE && <span style={{ fontWeight: 400, color: 'var(--text3)' }}> · few</span>}
    </span>
  );
}

function BucketTable({ rows, first }: { rows: (RecruiterBucket & { label: string; help?: string })[]; first: string }) {
  return (
    <table className="an-table">
      <thead>
        <tr>
          <th>{first}</th><th className="num">People</th><th className="num">With email</th><th className="num">Emailed</th>
          <th className="num">Reply rate</th><th className="num">Bounce rate</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(r => (
          <tr key={r.label}>
            <td style={{ fontWeight: 500 }} title={r.help}>{r.label}</td>
            <td className="num" style={{ color: 'var(--text2)' }}>{r.people}</td>
            <td className="num" style={{ color: 'var(--text2)' }}>{r.withEmail}</td>
            <td className="num" style={{ color: 'var(--text2)' }}>{r.emailed}</td>
            <td className="num"><Rate n={r.replied} d={r.emailed} /></td>
            <td className="num"><Rate n={r.bounced} d={r.emailed} bad /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function RecruitersSection({ refreshToken }: { refreshToken?: number }) {
  const [data, setData] = useState<RecruiterAnalytics | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setError('');
    recruiterAnalyticsApi().then(d => { if (live) setData(d); })
      .catch(e => { if (live) setError(e instanceof Error ? e.message : 'Could not load'); });
    return () => { live = false; };
  }, [refreshToken]);

  if (error) return <div className="an-empty"><i className="ti ti-alert-triangle" />{error}</div>;
  if (!data) return <div className="an-empty"><i className="ti ti-loader" />Loading…</div>;

  const t = data.total;
  const accent = cvar('--accent') || '#4f46e5';
  const { emailed: ae, notEmailed: an } = data.applications;
  const li = data.lookups.linkedin, em = data.lookups.email;
  const found = (s: typeof li) => (s.byStatus.found || 0) + (s.byStatus.exists || 0);

  if (!t.people) {
    return (
      <div className="an-empty"><i className="ti ti-user-star" />
        No job has named a recruiter yet. Instahyre, Hirist and Wellfound name them — see the <Link to="/recruiters">Recruiters</Link> tab.
      </div>
    );
  }

  const tiles = [
    { label: 'Recruiters named', value: t.people.toLocaleString(), sub: `across ${data.jobsWithRecruiters.toLocaleString()} jobs` },
    { label: 'Email known', value: t.withEmail.toLocaleString(), sub: `${pct(t.withEmail, t.people)}% of them` },
    { label: 'Emailed', value: t.emailed.toLocaleString(), sub: `${t.inOutreach} in outreach` },
    { label: 'Reply rate', value: t.emailed ? `${pct(t.replied, t.emailed)}%` : '—', sub: `${t.replied} replied · others ${pct(data.baseline.replied, data.baseline.emailed)}%`, cls: 'green' },
    { label: 'Bounce rate', value: t.emailed ? `${pct(t.bounced, t.emailed)}%` : '—', sub: `${t.bounced} bounced`, cls: t.emailed >= MIN_FOR_RATE && pct(t.bounced, t.emailed) > 10 ? 'red' : '' },
  ];

  return (
    <>
      <div className="stat-grid">
        {tiles.map(k => (
          <div className="stat-card" key={k.label}>
            <div className="stat-label">{k.label}</div>
            <div className={`kpi-value stat-value ${k.cls || ''}`}>{k.value}</div>
            <div className="stat-sub">{k.sub}</div>
          </div>
        ))}
      </div>

      <div className="an-grid an-cards-2">
        <Card title="Recruiter funnel" icon="ti-filter" sub="Everyone a job platform named, and how far each got">
          {data.funnel.map((s, i) => (
            <HBar key={s.key} label={FUNNEL_LABEL[s.key]} n={s.n} d={data.funnel[0].n || 1} fill={accent} opacity={1 - i * 0.14}
              extra={i > 0 ? ` · ${pct(s.n, data.funnel[i - 1].n)}% of prev` : ''} />
          ))}
        </Card>

        <Card title="Does emailing them help your application?" icon="ti-eye-check"
          sub="Jobs you applied to: how often the platform says the recruiter viewed, shortlisted or contacted you">
          <table className="an-table">
            <thead><tr><th>Jobs you applied to</th><th className="num">Jobs</th><th className="num">Recruiter looked</th></tr></thead>
            <tbody>
              <tr>
                <td style={{ fontWeight: 500 }}>You also emailed the recruiter</td>
                <td className="num" style={{ color: 'var(--text2)' }}>{ae.jobs}</td>
                <td className="num"><Rate n={ae.seen} d={ae.jobs} /></td>
              </tr>
              <tr>
                <td style={{ fontWeight: 500 }}>Applied only</td>
                <td className="num" style={{ color: 'var(--text2)' }}>{an.jobs}</td>
                <td className="num"><Rate n={an.seen} d={an.jobs} /></td>
              </tr>
            </tbody>
          </table>
          <div style={{ fontSize: 12, color: 'var(--text3)', marginTop: 10 }}>
            Platforms report views late and not for every job, and recent emails haven’t had time to work — read this after a few weeks of sends.
          </div>
        </Card>
      </div>

      <Card title="Address quality" icon="ti-mail-check" sub="Where each address came from, and how those emails did. High bounces mean a wrong guessed format.">
        <BucketTable first="Address" rows={data.bySource.map(r => ({ ...r, label: SOURCE_LABEL[r.key]?.label || r.key, help: SOURCE_LABEL[r.key]?.help }))} />
      </Card>

      <div className="an-grid an-cards-2">
        <Card title="By platform" icon="ti-briefcase" sub="The platform of each recruiter’s newest job">
          <BucketTable first="Platform" rows={data.byPlatform.map(r => ({ ...r, label: PLATFORM_LABEL[r.key as PlatformId] || r.key }))} />
        </Card>
        <Card title="Agency or the company" icon="ti-building" sub="Agency recruiters work for a staffing firm, hiring for a client">
          <BucketTable first="Recruiter" rows={[
            { ...data.byKind.direct, label: 'Works at the company' },
            { ...data.byKind.agency, label: 'Agency' },
          ]} />
        </Card>
      </div>

      <Card title="Lookups" icon="ti-history" sub="LinkedIn searches and email guesses, recorded since 3 Dec 2026"
        right={<Link className="btn btn-xs" to="/recruiters">Open Recruiters</Link>}>
        <table className="an-table">
          <thead><tr><th>Lookup</th><th className="num">Total</th><th className="num">Found</th><th className="num">Hit rate</th><th className="num">Last 30 days</th><th className="num">Search credits</th></tr></thead>
          <tbody>
            {([['LinkedIn', li], ['Email', em]] as const).map(([label, s]) => (
              <tr key={label}>
                <td style={{ fontWeight: 500 }}>{label}</td>
                <td className="num" style={{ color: 'var(--text2)' }}>{s.total}</td>
                <td className="num" style={{ color: 'var(--text2)' }}>{found(s)}</td>
                <td className="num"><Rate n={found(s)} d={s.total} /></td>
                <td className="num" style={{ color: 'var(--text2)' }}>{s.last30}</td>
                <td className="num" style={{ color: 'var(--text2)' }}>{label === 'LinkedIn' ? s.credits : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}
