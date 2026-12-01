import type { CardExperience } from '../../lib/api';

const tmpId = () => Math.random().toString(16).slice(2, 10).padEnd(8, '0');

/** Work history, newest first: role, company, dates (end blank = current), location, highlights. */
export default function ExperienceEditor({ items, onChange }: { items: CardExperience[]; onChange: (next: CardExperience[]) => void }) {
  const up = (id: string, patch: Partial<CardExperience>) => onChange(items.map(x => (x.id === id ? { ...x, ...patch } : x)));
  const move = (i: number, by: number) => {
    const next = [...items];
    const [x] = next.splice(i, 1);
    next.splice(i + by, 0, x);
    onChange(next);
  };

  return (
    <div className="pc-exp">
      {items.length === 0 && <div className="pc-hint" style={{ marginTop: 0 }}>Your current job first. Fill with AI reads it from your resume.</div>}
      {items.map((x, i) => (
        <div className="pc-project" key={x.id}>
          <div style={{ display: 'flex', gap: 8 }}>
            <input type="text" placeholder="Role, e.g. Software Engineer" maxLength={80} value={x.role} style={{ flex: 1 }} onChange={e => up(x.id, { role: e.target.value })} />
            <button type="button" className="pc-icon-btn" title="Move up" disabled={i === 0} onClick={() => move(i, -1)}><i className="ti ti-chevron-up" /></button>
            <button type="button" className="pc-icon-btn" title="Move down" disabled={i === items.length - 1} onClick={() => move(i, 1)}><i className="ti ti-chevron-down" /></button>
            <button type="button" className="pc-icon-btn" title="Remove" onClick={() => onChange(items.filter(y => y.id !== x.id))}><i className="ti ti-trash" /></button>
          </div>
          <div className="pc-fields">
            <input type="text" placeholder="Company" maxLength={80} value={x.company} onChange={e => up(x.id, { company: e.target.value })} />
            <input type="text" placeholder="City (optional)" maxLength={60} value={x.location} onChange={e => up(x.id, { location: e.target.value })} />
          </div>
          <div className="pc-exp-dates">
            <label>From <input type="month" value={/^\d{4}$/.test(x.start) ? '' : x.start} onChange={e => up(x.id, { start: e.target.value })} />{/^\d{4}$/.test(x.start) && <span className="pc-hint" style={{ margin: 0 }}>{x.start}</span>}</label>
            <label>To <input type="month" value={/^\d{4}$/.test(x.end) ? '' : x.end} disabled={!x.end} onChange={e => up(x.id, { end: e.target.value })} />{/^\d{4}$/.test(x.end) && <span className="pc-hint" style={{ margin: 0 }}>{x.end}</span>}</label>
            <label className="pc-exp-now">
              <input type="checkbox" checked={!x.end} onChange={e => up(x.id, { end: e.target.checked ? '' : (new Date().toISOString().slice(0, 7)) })} /> I work here now
            </label>
          </div>
          <textarea rows={2} maxLength={300} placeholder="One or two results, with numbers if you have them" value={x.highlights}
            onChange={e => up(x.id, { highlights: e.target.value })} style={{ width: '100%', resize: 'vertical', font: 'inherit', fontSize: 13 }} />
        </div>
      ))}
      {items.length < 8 && (
        <button className="btn btn-sm" type="button" onClick={() => onChange([...items, { id: tmpId(), company: '', role: '', start: '', end: '', location: '', highlights: '' }])}>
          <i className="ti ti-plus" /> Add role
        </button>
      )}
    </div>
  );
}
