// Admin → Emails → Idle pause. The switch for lib/idlePause.js and who it is
// about to touch: in dry-run the lists are what WOULD happen at the next 09:30
// sweep; when on, what will.
import { useEffect, useState } from 'react';
import { useToast } from '../context/ToastContext';
import {
  adminIdlePauseApi, adminSetIdlePauseModeApi, adminIdleResumeApi, shortDay,
  type AdminIdlePauseView, type IdlePauseMode,
} from '../lib/idlePauseApi';

const MODES: Array<{ key: IdlePauseMode; label: string; hint: string }> = [
  { key: 'dry-run', label: 'Dry run', hint: 'The daily sweep only lists who it would warn or pause. Nothing is sent or stopped.' },
  { key: 'on', label: 'On', hint: 'Warns at 12 days without a visit, pauses at 15. Counting starts from the first switch-on.' },
  { key: 'off', label: 'Off', hint: 'No new warnings or pauses. Accounts already paused stay paused until they press Continue.' },
];

function List({ title, rows, empty, right }: {
  title: string;
  rows: Array<{ id: string; email: string; sub: string }>;
  empty: string;
  right?: (id: string) => React.ReactNode;
}) {
  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ fontSize: 11, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.4, fontWeight: 600, marginBottom: 4 }}>
        {title} ({rows.length})
      </div>
      {rows.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--text2)' }}>{empty}</div> : rows.map(r => (
        <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0', borderTop: '1px solid var(--border)', fontSize: 13 }}>
          <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{r.email}</div>
          <div style={{ color: 'var(--text2)', fontSize: 12 }}>{r.sub}</div>
          {right && right(r.id)}
        </div>
      ))}
    </div>
  );
}

export default function AdminIdlePauseCard() {
  const toast = useToast();
  const [data, setData] = useState<AdminIdlePauseView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = () => adminIdlePauseApi().then(setData).catch(e => toast('Idle pause: ' + e.message, 'error'));
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!data) return <div className="skeleton" style={{ height: 140, marginTop: 16 }} />;
  const mode = data.config.mode;
  const dry = mode !== 'on';

  const setMode = async (m: IdlePauseMode) => {
    if (m === mode) return;
    if (m === 'on' && !window.confirm(
      `Turn the idle pause on? Accounts without a visit for ${data.warnDays} days get a warning, and at ${data.pauseDays} days their campaigns, job-site runs, sources and mailbox checks stop until they press Continue.`)) return;
    setBusy('mode');
    try { setData(await adminSetIdlePauseModeApi(m)); toast(`Idle pause: ${MODES.find(x => x.key === m)?.label}`, 'success'); }
    catch (e: any) { toast(e.message, 'error'); }
    finally { setBusy(null); }
  };

  const resume = async (id: string) => {
    setBusy(id);
    try { await adminIdleResumeApi(id); toast('Restarted', 'success'); await load(); }
    catch (e: any) { toast(e.message, 'error'); }
    finally { setBusy(null); }
  };

  return (
    <div className="an-card" style={{ marginTop: 16 }}>
      <div className="an-card-head">
        <div className="an-card-title"><i className="ti ti-player-pause" /> Idle pause</div>
        <div className="an-card-sub">
          {data.config.liveSince ? `Counting since ${shortDay(data.config.liveSince)}` : 'Never switched on'} · admins are never paused
        </div>
      </div>
      <div className="an-card-body">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {MODES.map(m => (
            <button key={m.key} type="button" disabled={!!busy}
              className={`btn btn-xs${m.key === mode ? ' btn-primary' : ''}`} onClick={() => setMode(m.key)}>
              {m.label}
            </button>
          ))}
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--text2)', marginTop: 8 }}>{MODES.find(m => m.key === mode)?.hint}</div>
        {dry && !data.config.liveSince && (
          <div className="info-box" style={{ marginTop: 10 }}>
            Preview as if it were switched on today: everyone starts with a clean {data.pauseDays}-day clock, so nobody is warned or paused at first.
          </div>
        )}

        <List title={dry ? 'Would be paused at the next sweep' : 'Pausing at the next sweep'}
          rows={data.pause.map(r => ({ id: r.id, email: r.email, sub: `${r.idleDays} days away` }))}
          empty="Nobody." />
        <List title={dry ? 'Would get the warning' : 'Getting the warning'}
          rows={data.warn.map(r => ({ id: r.id, email: r.email, sub: `${r.idleDays} days away · pauses ${shortDay(r.pauseOn)}` }))}
          empty="Nobody." />
        <List title="Paused now"
          rows={data.paused.map(r => ({ id: r.id, email: r.email, sub: `since ${shortDay(r.pausedAt)}` }))}
          empty="Nobody is paused."
          right={(id) => (
            <button className="btn btn-xs" type="button" disabled={!!busy} onClick={() => resume(id)}>
              <i className="ti ti-player-play" /> Restart
            </button>
          )} />
      </div>
    </div>
  );
}
