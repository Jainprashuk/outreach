import { useState } from 'react';
import Switch from '../Switch';
import type { CardPlatform, CardVariant, ProfileCardData } from '../../lib/api';

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
const RESERVED = ['embed', 'go', 'resume', 'vcard', 'qr', 'og', 'badge', 'preview'];

/** Toggle membership of `id` in a "chosen" list where an empty list means "all of them". */
function toggle(chosen: string[], all: string[], id: string): string[] {
  const current = chosen.length ? chosen : all;
  const next = current.includes(id) ? current.filter(x => x !== id) : [...current, id];
  // Everything chosen again → store as "all" so new links show up automatically.
  return next.length === all.length && all.every(x => next.includes(x)) ? [] : next;
}

/**
 * Versions of the card for different audiences, e.g. "backend" with the Go
 * projects and LeetCode, "frontend" with the portfolio and Dribbble. Each lives
 * at /u/<handle>/<slug>; a template can link to one.
 */
export default function VersionsPanel({ draft, url, platforms, onChange, previewing, onPreview }: {
  draft: ProfileCardData; url: string; platforms: Map<string, CardPlatform>;
  onChange: (v: CardVariant[]) => void; previewing: string; onPreview: (slug: string) => void;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const variants = draft.variants;
  const up = (i: number, patch: Partial<CardVariant>) => onChange(variants.map((v, j) => (j === i ? { ...v, ...patch } : v)));
  const linkIds = draft.links.map(l => l.id);
  const projectIds = draft.projects.map(p => p.id);

  const add = () => {
    let slug = 'backend';
    for (const s of ['backend', 'frontend', 'fullstack', 'data', 'mobile', 'devops']) if (!variants.some(v => v.slug === s)) { slug = s; break; }
    onChange([...variants, { slug, name: slug[0].toUpperCase() + slug.slice(1), headline: '', linkIds: [], projectIds: [], skills: [], showStats: true }]);
    setOpen(variants.length);
  };

  return (
    <div className="pc-versions">
      {variants.length === 0 && <div className="pc-hint" style={{ marginTop: 0 }}>Optional. Make a version per kind of role, each with its own headline, links and projects, at its own link.</div>}
      {variants.map((v, i) => {
        const dup = variants.some((x, j) => j !== i && x.slug === v.slug);
        const bad = !v.slug ? 'Give it a link name' : RESERVED.includes(v.slug) ? 'That name is reserved' : dup ? 'Two versions share this name' : '';
        return (
          <div className="pc-version" key={i}>
            <div className="pc-version-head">
              <button type="button" className="pc-version-title" onClick={() => setOpen(open === i ? null : i)} aria-expanded={open === i}>
                <i className={`ti ti-chevron-${open === i ? 'down' : 'right'}`} />{v.name || v.slug}
                <span className="pc-hint" style={{ margin: 0 }}>/{v.slug}</span>
              </button>
              <button type="button" className={`btn btn-sm${previewing === v.slug ? ' btn-primary' : ''}`} onClick={() => onPreview(previewing === v.slug ? '' : v.slug)}>
                <i className="ti ti-eye" /> {previewing === v.slug ? 'Previewing' : 'Preview'}
              </button>
              <button type="button" className="pc-icon-btn" title="Delete version" onClick={() => { onChange(variants.filter((_, j) => j !== i)); if (previewing === v.slug) onPreview(''); }}><i className="ti ti-trash" /></button>
            </div>
            {bad && <div className="pc-hint bad">{bad}</div>}
            {open === i && (
              <div className="pc-version-body">
                <div className="pc-fields">
                  <div><label className="form-label">Name</label>
                    <input type="text" maxLength={40} value={v.name} onChange={e => up(i, { name: e.target.value })} /></div>
                  <div><label className="form-label">Link</label>
                    <div className="pc-handle"><span>…/u/{draft.handle}/</span>
                      <input type="text" maxLength={24} value={v.slug} aria-label="Version link name" onChange={e => up(i, { slug: slugify(e.target.value) })} /></div></div>
                  <div className="full"><label className="form-label">Headline <span style={{ color: 'var(--text3)', fontWeight: 400 }}>(blank uses the main one)</span></label>
                    <input type="text" maxLength={120} value={v.headline} placeholder={draft.headline} onChange={e => up(i, { headline: e.target.value })} /></div>
                </div>
                <div className="form-label" style={{ marginTop: 12 }}>Links</div>
                <div className="pc-picks">
                  {draft.links.filter(l => !l.hidden).map(l => {
                    const on = !v.linkIds.length || v.linkIds.includes(l.id);
                    const p = platforms.get(l.platform);
                    return <button key={l.id} type="button" className={`pc-pick${on ? ' on' : ''}`} aria-pressed={on} onClick={() => up(i, { linkIds: toggle(v.linkIds, linkIds, l.id) })}><i className={`ti ${p?.icon || 'ti-link'}`} />{l.label || p?.label}</button>;
                  })}
                </div>
                {draft.projects.length > 0 && <>
                  <div className="form-label" style={{ marginTop: 12 }}>Projects</div>
                  <div className="pc-picks">
                    {draft.projects.map(p => {
                      const on = !v.projectIds.length || v.projectIds.includes(p.id);
                      return <button key={p.id} type="button" className={`pc-pick${on ? ' on' : ''}`} aria-pressed={on} onClick={() => up(i, { projectIds: toggle(v.projectIds, projectIds, p.id) })}>{p.title || 'Untitled'}</button>;
                    })}
                  </div>
                </>}
                {draft.skills.length > 0 && <>
                  <div className="form-label" style={{ marginTop: 12 }}>Skills</div>
                  <div className="pc-picks">
                    {draft.skills.map(s => {
                      const on = !v.skills.length || v.skills.includes(s);
                      return <button key={s} type="button" className={`pc-pick${on ? ' on' : ''}`} aria-pressed={on} onClick={() => up(i, { skills: toggle(v.skills, draft.skills, s) })}>{s}</button>;
                    })}
                  </div>
                </>}
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginTop: 12 }}>
                  <Switch checked={v.showStats} onChange={on => up(i, { showStats: on })} label="Show live stats on this version" /> Show live stats
                </label>
                {url && <div className="pc-hint">Link: {url}/{v.slug} · In a template, choose this version under the card footer switch.</div>}
              </div>
            )}
          </div>
        );
      })}
      {variants.length < 5 && <button type="button" className="btn btn-sm" onClick={add}><i className="ti ti-plus" /> Add version</button>}
    </div>
  );
}
