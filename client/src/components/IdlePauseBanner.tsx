// The strip under the top bar while the idle pause holds this account's
// automations. Covers "Not now" on IdlePauseModal: the pause is never out of
// sight until Continue. Not dismissible — it is one click to clear it for good.
import { useState } from 'react';
import { useSession } from '../context/SessionContext';
import { useToast } from '../context/ToastContext';
import { continueAutomations } from './IdlePauseModal';
import { shortDay } from '../lib/idlePauseApi';

export default function IdlePauseBanner() {
  const { user, refresh } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const pausedAt = user?.automationsPausedAt;
  if (!pausedAt) return null;

  const onContinue = async () => {
    setBusy(true);
    await continueAutomations(refresh, toast);
    setBusy(false);
  };

  return (
    <div role="status" style={{
      display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
      padding: '10px 16px', background: 'var(--amber-bg)', color: 'var(--amber)', fontSize: 13, lineHeight: 1.45,
      borderBottom: '1px solid color-mix(in srgb, var(--amber) 25%, transparent)',
    }}>
      <i className="ti ti-player-pause" style={{ fontSize: 16, flexShrink: 0 }} />
      <div style={{ flex: 1, minWidth: 200 }}>
        <strong>Your automations are paused</strong> since {shortDay(pausedAt)}. Campaigns, job-site runs and inbox checks are stopped.
      </div>
      <button type="button" className="btn btn-primary btn-sm" style={{ flexShrink: 0 }} onClick={onContinue} disabled={busy}>
        {busy ? 'Restarting…' : 'Continue'}
      </button>
    </div>
  );
}
