// Shown on the first page load after the idle pause stopped this account's
// automations (15 days without a visit — lib/idlePause.js on the server).
// "Continue" restarts everything; "Not now" closes it for this load only, so it
// comes back on the next one, and IdlePauseBanner stays in the meantime.
//
// Mounted next to <App /> in main.tsx, so it survives client-side navigation.
import { useEffect, useState } from 'react';
import { useSession } from '../context/SessionContext';
import { useToast } from '../context/ToastContext';
import {
  idlePauseInfoApi, resumeAutomationsApi, shortDay, AUTOMATIONS_RESUMED_EVENT, type IdlePauseInfo,
} from '../lib/idlePauseApi';

/** Shared with IdlePauseBanner, so both buttons do exactly the same thing. */
export async function continueAutomations(
  refresh: () => Promise<void>,
  toast: (msg: string, type?: any) => void,
): Promise<boolean> {
  try {
    const r = await resumeAutomationsApi();
    const stuck = r.jobsNoCredentials || 0;
    toast(
      stuck
        ? `Automations restarted. Reconnect Gmail in Settings to finish ${stuck} paused batch${stuck === 1 ? '' : 'es'}.`
        : 'Automations restarted. Campaigns send at their next scheduled hour.',
      'success',
    );
    window.dispatchEvent(new Event(AUTOMATIONS_RESUMED_EVENT));
    await refresh();
    return true;
  } catch (e: any) {
    toast('Could not restart: ' + (e?.message || 'try again'), 'error');
    return false;
  }
}

export default function IdlePauseModal() {
  const { owner, user, refresh } = useSession();
  const toast = useToast();
  const pausedAt = owner ? user?.automationsPausedAt : null;
  const [dismissed, setDismissed] = useState(false);
  const [info, setInfo] = useState<IdlePauseInfo | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!pausedAt) return;
    let live = true;
    idlePauseInfoApi().then(v => { if (live) setInfo(v); }).catch(() => {});
    return () => { live = false; };
  }, [pausedAt]);

  useEffect(() => {
    const done = () => setDismissed(true);
    window.addEventListener(AUTOMATIONS_RESUMED_EVENT, done);
    return () => window.removeEventListener(AUTOMATIONS_RESUMED_EVENT, done);
  }, []);

  if (!pausedAt || dismissed) return null;

  const lines = info?.lines || [];
  const onContinue = async () => {
    setBusy(true);
    const ok = await continueAutomations(refresh, toast);
    setBusy(false);
    if (ok) setDismissed(true);
  };

  return (
    <div className="edit-modal-wrap open">
      <div className="edit-modal" role="dialog" aria-modal="true" aria-labelledby="idle-pause-title"
        style={{ maxWidth: 480, maxHeight: '85vh', overflowY: 'auto' }}>
        <div className="reply-modal-header">
          <div style={{ minWidth: 0 }}>
            <div id="idle-pause-title" style={{ fontWeight: 600, fontSize: 15 }}>
              <i className="ti ti-player-pause" style={{ marginRight: 6, color: 'var(--amber)' }} />
              Your automations are paused
            </div>
            <div style={{ fontSize: 12, color: 'var(--text2)' }}>
              Paused on {shortDay(pausedAt)}
              {info?.awaySince ? ` · away since about ${shortDay(info.awaySince)}` : ''}
            </div>
          </div>
          <button aria-label="Close" className="btn btn-sm" type="button" onClick={() => setDismissed(true)}>
            <i className="ti ti-x" />
          </button>
        </div>

        <p style={{ fontSize: 13, lineHeight: 1.55, margin: '14px 0 8px' }}>
          You were away for 15+ days, so we paused everything that runs on its own.
          No emails were sent, and no jobs were applied to or imported, while you were gone.
        </p>

        {lines.length > 0 && (
          <>
            <div style={{ fontSize: 11, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.4, margin: '12px 0 4px', fontWeight: 600 }}>
              What's paused
            </div>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.7 }}>
              {lines.map(l => <li key={l}>{l}</li>)}
            </ul>
          </>
        )}

        <p style={{ fontSize: 12, color: 'var(--text2)', margin: '12px 0 0' }}>
          Nothing was lost. Continue restarts everything from where it stopped and picks up replies that came in meanwhile.
        </p>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18, flexWrap: 'wrap' }}>
          <button className="btn" type="button" onClick={() => setDismissed(true)} disabled={busy}>Not now</button>
          <button className="btn btn-primary" type="button" onClick={onContinue} disabled={busy}>
            {busy ? 'Restarting…' : <>Continue <i className="ti ti-player-play" style={{ marginLeft: 4 }} /></>}
          </button>
        </div>
      </div>
    </div>
  );
}
