import { useState } from 'react';
import type { ProfileCardData } from '../../lib/api';

type Prefs = ProfileCardData['jobPrefs'];
const NOTICE: [Prefs['notice'], string][] = [
  ['', 'Not set'], ['immediate', 'Immediately'], ['15', '15 days'], ['30', '30 days'], ['60', '60 days'], ['90', '90 days'], ['serving', 'Serving notice'],
];
const MODES: [Prefs['workModes'][number], string][] = [['remote', 'Remote'], ['hybrid', 'Hybrid'], ['onsite', 'On-site']];

/**
 * The job-search block of "About you": status, then what recruiters screen on
 * first — notice period, work mode, relocation, cities — as real fields, shown
 * as chips on the card. Hidden on the card when "Not looking".
 */
export default function JobSearchFields({ draft, onChange }: {
  draft: ProfileCardData; onChange: (patch: Partial<ProfileCardData>) => void;
}) {
  const prefs = draft.jobPrefs;
  const setPrefs = (p: Partial<Prefs>) => onChange({ jobPrefs: { ...prefs, ...p } });
  const [city, setCity] = useState('');
  const off = draft.status === 'closed';

  const addCity = () => {
    const c = city.trim();
    if (c && prefs.locations.length < 5 && !prefs.locations.some(x => x.toLowerCase() === c.toLowerCase())) setPrefs({ locations: [...prefs.locations, c] });
    setCity('');
  };

  return (
    <div className="full pc-job">
      <div className="pc-fields">
        <div>
          <label className="form-label">Job search</label>
          <select value={draft.status} onChange={e => onChange({ status: e.target.value as ProfileCardData['status'] })}>
            <option value="">Don't show</option>
            <option value="open">Open to work</option>
            <option value="casual">Open to the right role</option>
            <option value="closed">Not looking right now</option>
          </select>
        </div>
        <div>
          <label className="form-label">Notice period</label>
          <select value={prefs.notice} disabled={off} onChange={e => setPrefs({ notice: e.target.value as Prefs['notice'] })}>
            {NOTICE.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </div>
        <div>
          <label className="form-label">Work mode</label>
          <div className="pc-picks">
            {MODES.map(([v, l]) => {
              const on = prefs.workModes.includes(v);
              return (
                <button key={v} type="button" disabled={off} className={`pc-pick${on ? ' on' : ''}`} style={{ textDecoration: 'none' }} aria-pressed={on}
                  onClick={() => setPrefs({ workModes: on ? prefs.workModes.filter(m => m !== v) : [...prefs.workModes, v] })}>{l}</button>
              );
            })}
          </div>
        </div>
        <div>
          <label className="form-label">Relocation</label>
          <select value={prefs.relocate} disabled={off} onChange={e => setPrefs({ relocate: e.target.value as Prefs['relocate'] })}>
            <option value="">Don't say</option>
            <option value="yes">Open to relocating</option>
            <option value="no">Not relocating</option>
          </select>
        </div>
        <div className="full">
          <label className="form-label">Preferred cities <span style={{ color: 'var(--text3)', fontWeight: 400 }}>({prefs.locations.length}/5)</span></label>
          <input type="text" value={city} maxLength={40} disabled={off || prefs.locations.length >= 5} placeholder="Type a city and press Enter"
            onChange={e => setCity(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addCity(); } }} onBlur={addCity} />
          {prefs.locations.length > 0 && (
            <div className="pc-chips">
              {prefs.locations.map(c => (
                <span className="pc-chip" key={c}>{c}<button type="button" aria-label={`Remove ${c}`} onClick={() => setPrefs({ locations: prefs.locations.filter(x => x !== c) })}><i className="ti ti-x" /></button></span>
              ))}
            </div>
          )}
        </div>
        <div className="full">
          <label className="form-label">Anything else <span style={{ color: 'var(--text3)', fontWeight: 400 }}>(optional)</span></label>
          <input type="text" maxLength={120} value={draft.statusNote} disabled={off} placeholder="e.g. Looking for product companies; available for interviews after 6pm"
            onChange={e => onChange({ statusNote: e.target.value })} />
        </div>
      </div>
      {off && <div className="pc-hint">These stay saved but aren't shown while you're not looking.</div>}
    </div>
  );
}
