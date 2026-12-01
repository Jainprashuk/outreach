import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Layout from '../components/Layout';
import Switch from '../components/Switch';
import CardAnalytics from '../components/CardAnalytics';
import CompletenessMeter from '../components/profileCard/CompletenessMeter';
import StatsPanel from '../components/profileCard/StatsPanel';
import VersionsPanel from '../components/profileCard/VersionsPanel';
import PhotoField from '../components/profileCard/PhotoField';
import JobSearchFields from '../components/profileCard/JobSearchFields';
import ExperienceEditor from '../components/profileCard/ExperienceEditor';
import { useToast } from '../context/ToastContext';
import { useApp } from '../context/AppContext';
import {
  loadProfileCardApi, saveProfileCardApi, checkCardHandleApi, previewProfileCardApi,
  checkCardLinksApi, cardResumeLinksApi, aiFillCardApi, type CardFillSection,
  type ProfileCardData, type ProfileCardView, type CardLink, type CardPlatform, type CardStats, type CardLinkHealth,
} from '../lib/api';
import { relativeTime } from '../lib/format';
import '../styles/settings-redesign.css';
import '../styles/profile-card.css';

// What the user edits and saves. Stats and link health are written by the server only.
// The uploaded photo is saved on upload, so it isn't an unsaved change either.
const persisted = (d: ProfileCardData) => JSON.stringify({ ...d, stats: undefined, linkHealth: undefined, photo: undefined });

const tmpId = () => Math.random().toString(16).slice(2, 10).padEnd(8, '0');

function Section({ icon, title, sub, children, right }: { icon: string; title: string; sub: string; children: ReactNode; right?: ReactNode }) {
  return (
    <div className="s-card">
      <div className="s-head">
        <div className="s-head-left">
          <div className="s-icon" style={{ background: 'var(--accent-bg)', color: 'var(--accent)' }}><i className={`ti ${icon}`} /></div>
          <div><div className="s-title">{title}</div><div className="s-sub">{sub}</div></div>
        </div>
        {right}
      </div>
      <div className="s-body">{children}</div>
    </div>
  );
}

export default function ProfileCard() {
  const toast = useToast();
  const { loadSettings } = useApp();
  const [view, setView] = useState<ProfileCardView | null>(null);
  const [draft, setDraft] = useState<ProfileCardData | null>(null);
  const [savedJson, setSavedJson] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [handleState, setHandleState] = useState<{ ok: boolean; reason?: string } | null>(null);
  const [skillInput, setSkillInput] = useState('');
  const [html, setHtml] = useState('');
  const [previewVariant, setPreviewVariant] = useState('');
  const [stats, setStats] = useState<CardStats>({});
  const [health, setHealth] = useState<Record<string, CardLinkHealth>>({});
  const [checking, setChecking] = useState(false);
  const [suggestions, setSuggestions] = useState<{ platform: string; url: string }[] | null>(null);
  const [findingLinks, setFindingLinks] = useState(false);
  // "Fill with AI": which section is filling, and what it replaced (for Undo).
  const [filling, setFilling] = useState<CardFillSection | null>(null);
  const [undo, setUndo] = useState<{ section: CardFillSection; prev: Partial<ProfileCardData> } | null>(null);

  useEffect(() => {
    loadProfileCardApi().then(v => {
      setView(v); setDraft(v.card);
      setStats(v.card.stats || {}); setHealth(v.card.linkHealth || {});
      // A card never saved counts as unsaved, so the first Save creates it.
      setSavedJson(v.card.id ? persisted(v.card) : '');
    }).catch(e => setError(e.message));
  }, []);

  const dirty = !!draft && persisted(draft) !== savedJson;
  const set = <K extends keyof ProfileCardData>(k: K, v: ProfileCardData[K]) => setDraft(d => (d ? { ...d, [k]: v } : d));

  // Live preview: the server renders the same page visitors get.
  const previewKey = draft ? `${persisted(draft)}|${previewVariant}|${stats.refreshedAt || ''}|${draft.photo?.at || ''}` : '';
  useEffect(() => {
    if (!draft) return;
    const ac = new AbortController();
    const t = setTimeout(() => {
      previewProfileCardApi(draft, ac.signal, previewVariant).then(setHtml).catch(() => { /* keep the last preview */ });
    }, 350);
    return () => { clearTimeout(t); ac.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey]);

  // Handle availability, checked as the user types.
  const handleRef = useRef('');
  useEffect(() => {
    if (!draft) return;
    const h = draft.handle;
    handleRef.current = h;
    if (view && h === view.card.handle && view.card.id) { setHandleState(null); return; }
    const t = setTimeout(() => {
      checkCardHandleApi(h).then(r => { if (handleRef.current === h) setHandleState(r); }).catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, [draft?.handle]); // eslint-disable-line react-hooks/exhaustive-deps

  const platforms = useMemo(() => new Map((view?.platforms || []).map(p => [p.id, p])), [view]);
  const groups = useMemo(() => {
    const g = new Map<string, CardPlatform[]>();
    (view?.platforms || []).forEach(p => { if (!g.has(p.group)) g.set(p.group, []); g.get(p.group)!.push(p); });
    return [...g.entries()];
  }, [view]);

  if (error) return <Layout title="Profile card"><div className="empty-state"><i className="ti ti-alert-triangle" />{error}</div></Layout>;
  if (!view || !draft) return <Layout title="Profile card"><div className="skeleton" style={{ height: 320 }} /></Layout>;

  const save = async (patch: Partial<ProfileCardData> = {}) => {
    const next = { ...draft, ...patch };
    setSaving(true);
    try {
      const v = await saveProfileCardApi(next);
      setView(v); setDraft(v.card); setSavedJson(persisted(v.card)); setHandleState(null);
      setStats(v.card.stats || {}); setHealth(v.card.linkHealth || {});
      // Stats and link checks run in the background after a save; pick them up shortly.
      setTimeout(() => loadProfileCardApi().then(r => { setStats(r.card.stats || {}); setHealth(r.card.linkHealth || {}); }).catch(() => {}), 6000);
      loadSettings().catch(() => {});   // refreshes {{profileLink}} for template previews
      toast(patch.published === true ? 'Card published' : patch.published === false ? 'Card unpublished' : 'Card saved', 'success');
    } catch (e: any) {
      toast(e.message || 'Could not save', 'error');
    } finally {
      setSaving(false);
    }
  };

  const updateLink = (id: string, patch: Partial<CardLink>) => set('links', draft.links.map(l => (l.id === id ? { ...l, ...patch } : l)));
  const moveLink = (i: number, by: number) => {
    const links = [...draft.links];
    const [l] = links.splice(i, 1);
    links.splice(i + by, 0, l);
    set('links', links);
  };
  const addLink = (p: CardPlatform) => set('links', [...draft.links, { id: tmpId(), platform: p.id, label: '', url: '', hidden: p.private, featured: false }]);

  const checkLinks = async () => {
    setChecking(true);
    try {
      const r = await checkCardLinksApi();
      setHealth(r.linkHealth);
      const broken = Object.values(r.linkHealth).filter(h => h.status === 'broken').length;
      toast(broken ? `${broken} broken link${broken === 1 ? '' : 's'} found` : 'All links work', broken ? 'error' : 'success');
    } catch (e: any) {
      toast(e.message || 'Could not check links', 'error');
    } finally {
      setChecking(false);
    }
  };

  const findResumeLinks = async () => {
    setFindingLinks(true);
    try {
      const r = await cardResumeLinksApi();
      const have = new Set(draft.links.map(l => l.url.toLowerCase()));
      const fresh = r.links.filter(l => !have.has(l.url.toLowerCase()));
      setSuggestions(fresh);
      if (!fresh.length) toast(r.links.length ? 'Every link in your resume is already on the card' : 'No links found in your resume', 'success');
    } catch (e: any) {
      toast(e.message || 'Could not read the resume', 'error');
    } finally {
      setFindingLinks(false);
    }
  };
  const addSuggestion = (s: { platform: string; url: string }) => {
    const p = platforms.get(s.platform);
    // A second link of a platform already on the card goes in as a custom link.
    const platformId = draft.links.some(l => l.platform === s.platform) && s.platform !== 'custom' ? 'custom' : s.platform;
    set('links', [...draft.links, { id: tmpId(), platform: platformId, label: platformId === 'custom' ? (p?.label || '') : '', url: s.url, hidden: !!p?.private, featured: false }]);
    setSuggestions(list => (list || []).filter(x => x.url !== s.url));
  };

  const FILL_LABEL: Record<CardFillSection, string> = { about: 'About you', experience: 'Experience', links: 'Links', projects: 'Projects', versions: 'Versions' };
  const fill = async (section: CardFillSection) => {
    setFilling(section);
    try {
      const r = await aiFillCardApi(section, draft);
      const p = r.patch;
      // A field the AI left empty keeps what is there; nothing is saved until Save.
      let next: Partial<ProfileCardData> = {};
      if (section === 'about') {
        for (const k of ['name', 'headline', 'location', 'bio', 'status', 'statusNote'] as const) {
          const v = p[k];
          if (typeof v === 'string' && v) (next as Record<string, unknown>)[k] = v;
        }
        if (p.skills?.length) next.skills = p.skills;
        // Job preferences: keep what you set; the AI only fills what you left empty.
        if (p.jobPrefs) {
          const j = p.jobPrefs, cur = draft.jobPrefs;
          const merged = {
            notice: cur.notice || j.notice, relocate: cur.relocate || j.relocate,
            workModes: cur.workModes.length ? cur.workModes : j.workModes,
            locations: cur.locations.length ? cur.locations : j.locations,
          };
          if (JSON.stringify(merged) !== JSON.stringify(cur)) next.jobPrefs = merged;
        }
      } else if (section === 'experience') {
        if (p.experience?.length) next.experience = p.experience;
      } else if (section === 'links') {
        if (p.links && p.links.length !== draft.links.length) next.links = p.links;
      } else if (section === 'projects') {
        if (p.projects?.length) next.projects = p.projects;
      } else if (section === 'versions') {
        if (p.variants?.length) next.variants = p.variants;
      }
      const keys = Object.keys(next) as (keyof ProfileCardData)[];
      if (!keys.length) {
        toast(r.note || (section === 'versions' ? 'Your background fits one card; no versions suggested.' : 'Nothing new to fill from your resume and profile.'), 'success');
        return;
      }
      setUndo({ section, prev: Object.fromEntries(keys.map(k => [k, draft[k]])) as Partial<ProfileCardData> });
      setDraft(d => (d ? { ...d, ...next } : d));
      toast(r.note || `${FILL_LABEL[section]} filled${r.provider ? ` with ${r.provider[0].toUpperCase()}${r.provider.slice(1)}` : ''}. Review it, then Save.`, 'success');
    } catch (e: any) {
      toast(e.message || 'Could not fill this section', 'error');
    } finally {
      setFilling(null);
    }
  };
  const fillButtons = (section: CardFillSection) => (
    <span className="pc-fill">
      {undo?.section === section && (
        <button className="btn btn-sm" type="button" onClick={() => { setDraft(d => (d ? { ...d, ...undo.prev } : d)); setUndo(null); }}>
          <i className="ti ti-arrow-back-up" /> Undo
        </button>
      )}
      <button className="btn btn-sm pc-fill-btn" type="button" disabled={!!filling} onClick={() => fill(section)}
        title={section === 'links' ? 'Add the links found in your resume' : 'Draft this section from your resume and reply profile. Nothing is saved until you press Save.'}>
        <i className={`ti ${filling === section ? 'ti-loader-2 spin' : 'ti-sparkles'}`} /> {filling === section ? 'Filling…' : 'Fill with AI'}
      </button>
    </span>
  );

  const addSkill = () => {
    const s = skillInput.trim();
    if (!s || draft.skills.length >= 10 || draft.skills.some(x => x.toLowerCase() === s.toLowerCase())) { setSkillInput(''); return; }
    set('skills', [...draft.skills, s]); setSkillInput('');
  };

  const copy = (text: string, what: string) => {
    navigator.clipboard.writeText(text).then(() => toast(`${what} copied`, 'success')).catch(() => toast('Could not copy', 'error'));
  };

  // Rich copy, so Gmail's signature box keeps the links and layout.
  const copySignature = async (htmlSig: string, text: string) => {
    try {
      if (typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({
          'text/html': new Blob([htmlSig], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        })]);
      } else {
        await navigator.clipboard.writeText(text);
      }
      toast('Signature copied', 'success');
    } catch {
      toast('Could not copy', 'error');
    }
  };

  const savedCard = view.card;
  // Images in the editor load from this server, so they work on any host
  // (the copied snippets keep the public URL).
  const localBase = `/u/${savedCard.handle}`;
  const live = !!savedCard.id && savedCard.published;
  const handleChanged = !!savedCard.id && draft.handle !== savedCard.handle;

  return (
    <Layout title="Profile card" subtitle="One link with everything a recruiter wants: your profiles, projects and resume">
      <div className="pc-grid">
        <div>
          <Section icon="ti-world-share" title="Your link" sub="Where the card lives, and whether anyone can open it"
            right={<span className={`badge ${live ? 'badge-approved' : 'badge-queued'}`}>{live ? 'Live' : savedCard.id ? 'Draft' : 'Not saved'}</span>}>
            <div className="pc-fields">
              <div className="full">
                <label className="form-label">Handle</label>
                <div className="pc-handle">
                  <span>{(view.url || '').replace(/\/u\/.*$/, '').replace(/^https?:\/\//, '') || location.host}/u/</span>
                  <input type="text" value={draft.handle} maxLength={30} aria-label="Handle"
                    onChange={e => set('handle', e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
                </div>
                {handleState && <div className={`pc-hint ${handleState.ok ? 'ok' : 'bad'}`}>{handleState.ok ? 'Available' : handleState.reason}</div>}
                {handleChanged && live && <div className="pc-hint bad">Changing it breaks the old link everywhere you've shared it.</div>}
              </div>
              <div className="full pc-publish">
                {live ? (
                  <>
                    <div className="pc-url"><i className="ti ti-link" /><a href={view.url} target="_blank" rel="noreferrer">{view.url}</a></div>
                    <button className="btn btn-sm" type="button" onClick={() => copy(view.url, 'Link')}><i className="ti ti-copy" /> Copy</button>
                    <button className="btn btn-sm" type="button" disabled={saving} onClick={() => save({ published: false })}><i className="ti ti-eye-off" /> Unpublish</button>
                  </>
                ) : (
                  <button className="btn btn-primary" type="button" disabled={saving || handleState?.ok === false} onClick={() => save({ published: true })}>
                    <i className="ti ti-world-upload" /> Save and publish
                  </button>
                )}
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12.5, marginLeft: 'auto' }}>
                  <Switch checked={draft.indexable} onChange={v => set('indexable', v)} label="Let search engines list it" /> Let search engines list it
                </label>
              </div>
            </div>
            <CompletenessMeter card={draft} hasResume={view.hasResume} />
          </Section>

          {savedCard.id && (
            <Section icon="ti-chart-bar" title="Activity" sub="Who opened your card and what they clicked">
              <CardAnalytics links={savedCard.links} platforms={platforms} versionNames={Object.fromEntries((savedCard.variants || []).map(v => [v.slug, v.name || v.slug]))} />
            </Section>
          )}

          <Section icon="ti-user-circle" title="About you" sub="The top of the card" right={fillButtons('about')}>
            <div className="pc-fields">
              <div><label className="form-label">Name</label><input type="text" maxLength={80} value={draft.name} onChange={e => set('name', e.target.value)} /></div>
              <div><label className="form-label">Headline</label><input type="text" maxLength={120} value={draft.headline} placeholder="SDE-2 · Backend · 3 yrs" onChange={e => set('headline', e.target.value)} /></div>
              <div><label className="form-label">Location</label><input type="text" maxLength={80} value={draft.location} placeholder="Bangalore · open to remote" onChange={e => set('location', e.target.value)} /></div>
              <PhotoField draft={draft} saved={!!savedCard.id}
                onUrl={url => set('photoUrl', url)}
                onPhoto={photo => {
                  setDraft(d => (d ? { ...d, photo } : d));
                  setView(v => (v ? { ...v, card: { ...v.card, photo } } : v));
                }} />
              <JobSearchFields draft={draft} onChange={patch => setDraft(d => (d ? { ...d, ...patch } : d))} />
              <div className="full">
                <label className="form-label">Short bio</label>
                <textarea rows={3} maxLength={280} value={draft.bio} placeholder="What you build and what you're looking for, in two sentences." onChange={e => set('bio', e.target.value)} />
                <div className="pc-hint">{draft.bio.length}/280</div>
              </div>
              <div className="full">
                <label className="form-label">Skills <span style={{ color: 'var(--text3)', fontWeight: 400 }}>({draft.skills.length}/10)</span></label>
                <input type="text" value={skillInput} maxLength={30} placeholder="Type a skill and press Enter" disabled={draft.skills.length >= 10}
                  onChange={e => setSkillInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addSkill(); } }} />
                {draft.skills.length > 0 && (
                  <div className="pc-chips">
                    {draft.skills.map(s => (
                      <span className="pc-chip" key={s}>{s}<button type="button" aria-label={`Remove ${s}`} onClick={() => set('skills', draft.skills.filter(x => x !== s))}><i className="ti ti-x" /></button></span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </Section>

          <Section icon="ti-briefcase" title="Experience" sub="Where you work and what you did there, newest first" right={fillButtons('experience')}>
            <ExperienceEditor items={draft.experience} onChange={v => set('experience', v)} />
          </Section>

          <Section icon="ti-link" title="Links" sub="A username is enough for most sites. Star one or two to show them as big buttons."
            right={view.hasResume ? fillButtons('links') : undefined}>
            {draft.links.length === 0 && <div className="pc-hint" style={{ marginTop: 0 }}>No links yet. Add your profiles below.</div>}
            {draft.links.map((l, i) => {
              const p = platforms.get(l.platform);
              return (
                <div key={l.id} className={`pc-link${l.hidden ? ' is-hidden' : ''}`}>
                  <i className={`ti ${p?.icon || 'ti-link'}`} />
                  <div className="pc-link-name">{l.label || p?.label}</div>
                  <div style={{ display: 'flex', gap: 6, minWidth: 0 }}>
                    {(l.platform === 'custom' || l.platform === 'portfolio' || l.platform === 'blog') && (
                      <input type="text" placeholder="Label" value={l.label} maxLength={40} style={{ width: 110 }} onChange={e => updateLink(l.id, { label: e.target.value })} />
                    )}
                    <input type="text" value={l.url.replace(/^(mailto|tel):/, '')} aria-label={`${p?.label} link`} style={{ flex: 1, minWidth: 0 }}
                      placeholder={p?.private ? (l.platform === 'email' ? 'you@example.com' : '+91 98765 43210') : p?.acceptsUsername ? 'username or full URL' : 'https://…'}
                      onChange={e => updateLink(l.id, { url: e.target.value })} />
                  </div>
                  <div className="pc-link-actions">
                    {!p?.private && (
                      <button type="button" className={`pc-icon-btn${l.featured ? ' on' : ''}`} title={l.featured ? 'Featured as a button' : 'Show as a big button'}
                        onClick={() => updateLink(l.id, { featured: !l.featured })}><i className="ti ti-star" /></button>
                    )}
                    <button type="button" className="pc-icon-btn" title={l.hidden ? 'Hidden from the card' : 'Hide from the card'}
                      onClick={() => updateLink(l.id, { hidden: !l.hidden })}><i className={`ti ${l.hidden ? 'ti-eye-off' : 'ti-eye'}`} /></button>
                    <button type="button" className="pc-icon-btn" title="Move up" disabled={i === 0} onClick={() => moveLink(i, -1)}><i className="ti ti-chevron-up" /></button>
                    <button type="button" className="pc-icon-btn" title="Move down" disabled={i === draft.links.length - 1} onClick={() => moveLink(i, 1)}><i className="ti ti-chevron-down" /></button>
                    <button type="button" className="pc-icon-btn" title="Remove" onClick={() => set('links', draft.links.filter(x => x.id !== l.id))}><i className="ti ti-trash" /></button>
                  </div>
                  {health[l.id]?.status === 'broken' && health[l.id].url === l.url && (
                    <div className="pc-link-broken"><i className="ti ti-alert-triangle" /> {health[l.id].reason} — checked {relativeTime(health[l.id].at)}. Fix or remove it before a recruiter finds it.</div>
                  )}
                </div>
              );
            })}
            <div className="pc-link-tools">
              {view.hasResume && (
                <button className="btn btn-sm" type="button" disabled={findingLinks} onClick={findResumeLinks}>
                  <i className={`ti ti-file-search${findingLinks ? ' spin' : ''}`} /> Find links in my resume
                </button>
              )}
              {savedCard.id && draft.links.length > 0 && (
                <button className="btn btn-sm" type="button" disabled={checking || dirty} title={dirty ? 'Save first' : 'Check every link now (also runs weekly)'} onClick={checkLinks}>
                  <i className={`ti ti-heartbeat${checking ? ' spin' : ''}`} /> Check links now
                </button>
              )}
              {(() => {
                const checked = Object.values(health).map(h => h.at).sort().pop();
                const broken = Object.entries(health).filter(([id, h]) => h.status === 'broken' && draft.links.some(l => l.id === id && l.url === h.url)).length;
                return checked ? <span className={`pc-hint${broken ? ' bad' : ''}`} style={{ margin: 0 }}>{broken ? `${broken} broken` : 'All links working'} · checked {relativeTime(checked)}, again every Monday</span> : null;
              })()}
            </div>
            {suggestions && suggestions.length > 0 && (
              <div className="pc-suggest">
                <div className="form-label" style={{ marginBottom: 4 }}>Found in your resume</div>
                {suggestions.map(s => {
                  const p = platforms.get(s.platform);
                  return (
                    <div key={s.url} className="pc-suggest-row">
                      <i className={`ti ${p?.icon || 'ti-link'}`} /><span className="pc-link-name">{p?.label}</span>
                      <span className="pc-suggest-url">{s.url.replace(/^(mailto:|https?:\/\/(www\.)?)/, '')}</span>
                      <button className="btn btn-sm" type="button" onClick={() => addSuggestion(s)}><i className="ti ti-plus" /> Add</button>
                    </div>
                  );
                })}
                <button className="pc-icon-btn" type="button" title="Dismiss" style={{ position: 'absolute', top: 6, right: 6 }} onClick={() => setSuggestions(null)}><i className="ti ti-x" /></button>
              </div>
            )}
            {groups.filter(([, list]) => list.some(p => p.id === 'custom' || !draft.links.some(l => l.platform === p.id))).map(([group, list]) => (
              <div key={group} style={{ marginTop: 10 }}>
                <div className="pc-hint" style={{ marginTop: 0 }}>{group}</div>
                <div className="pc-add" style={{ marginTop: 4 }}>
                  {list.filter(p => p.id === 'custom' || !draft.links.some(l => l.platform === p.id)).map(p => (
                    <button key={p.id} type="button" onClick={() => addLink(p)}><i className={`ti ${p.icon}`} />{p.label}</button>
                  ))}
                </div>
              </div>
            ))}
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginTop: 16 }}>
              <Switch checked={draft.showResume} disabled={!view.hasResume} onChange={v => set('showResume', v)} label="Show a resume download button" />
              Show a “Download resume” button
              {!view.hasResume && <span className="pc-hint" style={{ margin: 0 }}>— upload a resume in Settings first</span>}
            </label>
          </Section>

          <Section icon="ti-rocket" title="Projects" sub="Up to three things you built"
            right={<span className="pc-fill">{fillButtons('projects')}{draft.projects.length < 3 && <button className="btn btn-sm" type="button" onClick={() => set('projects', [...draft.projects, { id: tmpId(), title: '', blurb: '', url: '', tags: [] }])}><i className="ti ti-plus" /> Add project</button>}</span>}>
            {draft.projects.length === 0 && <div className="pc-hint" style={{ marginTop: 0 }}>Optional. A project with a live link is the fastest way to show what you can do.</div>}
            {draft.projects.map(pr => {
              const up = (patch: Partial<typeof pr>) => set('projects', draft.projects.map(x => (x.id === pr.id ? { ...x, ...patch } : x)));
              return (
                <div className="pc-project" key={pr.id}>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input type="text" placeholder="Project name" maxLength={80} value={pr.title} style={{ flex: 1 }} onChange={e => up({ title: e.target.value })} />
                    <button type="button" className="pc-icon-btn" title="Remove project" onClick={() => set('projects', draft.projects.filter(x => x.id !== pr.id))}><i className="ti ti-trash" /></button>
                  </div>
                  <input type="text" placeholder="What it does and the result, in a sentence or two" maxLength={220} value={pr.blurb} onChange={e => up({ blurb: e.target.value })} />
                  <div className="pc-fields">
                    <input type="text" placeholder="https://… (live site or repo)" value={pr.url} onChange={e => up({ url: e.target.value })} />
                    <input type="text" placeholder="Tech, comma separated" value={pr.tags.join(', ')}
                      onChange={e => up({ tags: e.target.value.split(',').map(t => t.trimStart()).slice(0, 5) })} />
                  </div>
                </div>
              );
            })}
          </Section>

          <Section icon="ti-chart-dots" title="Live stats" sub="Numbers from your coding profiles, refreshed every morning">
            <StatsPanel draft={draft} savedId={savedCard.id} stats={stats} onShow={v => set('showStats', v)} onStats={setStats} />
          </Section>

          <Section icon="ti-versions" title="Versions" sub="A tailored card per kind of role, each at its own link" right={fillButtons('versions')}>
            <VersionsPanel draft={draft} url={live ? view.url : ''} platforms={platforms} onChange={v => set('variants', v)}
              previewing={previewVariant} onPreview={setPreviewVariant} />
          </Section>

          <Section icon="ti-palette" title="Look" sub="Follows the visitor's light or dark mode">
            <div className="pc-themes">
              {view.themes.map(t => (
                <button key={t} type="button" className={`pc-theme${draft.theme.preset === t ? ' active' : ''}`} onClick={() => set('theme', { ...draft.theme, preset: t })}>{t}</button>
              ))}
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, marginLeft: 8 }}>
                Accent <input type="color" value={draft.theme.accent} onChange={e => set('theme', { ...draft.theme, accent: e.target.value })} style={{ width: 36, height: 28, padding: 0, border: 0, background: 'none' }} />
              </label>
            </div>
          </Section>

          <Section icon="ti-share" title="Share" sub="Links, QR code, email signature and embeds for your published card">
            {!view.share ? (
              <div className="pc-hint" style={{ marginTop: 0 }}>Publish the card to get its QR code, link preview, email signature and embeds.</div>
            ) : (
              <div className="pc-share">
                <div className="pc-share-row">
                  <a className="btn btn-sm" href={view.share.targets.linkedin} target="_blank" rel="noreferrer"><i className="ti ti-brand-linkedin" /> LinkedIn</a>
                  <a className="btn btn-sm" href={view.share.targets.whatsapp} target="_blank" rel="noreferrer"><i className="ti ti-brand-whatsapp" /> WhatsApp</a>
                  <a className="btn btn-sm" href={view.share.targets.x} target="_blank" rel="noreferrer"><i className="ti ti-brand-x" /> X</a>
                  <a className="btn btn-sm" href={view.share.targets.email}><i className="ti ti-mail" /> Email</a>
                  <button className="btn btn-sm" type="button" onClick={() => copy(view.url, 'Link')}><i className="ti ti-copy" /> Copy link</button>
                </div>

                <div className="pc-share-grid">
                  <div>
                    <div className="form-label">QR code</div>
                    <img className="pc-qr" src={`${localBase}/qr.svg`} alt="QR code for your card" />
                    <div className="pc-share-row">
                      <a className="btn btn-sm" href={`${localBase}/qr.png?download=1`}><i className="ti ti-download" /> PNG</a>
                      <a className="btn btn-sm" href={`${localBase}/qr.svg?download=1`}><i className="ti ti-download" /> SVG</a>
                    </div>
                    <div className="pc-hint">For your resume header or a slide. Scans are counted as source “qr”.</div>
                  </div>
                  <div>
                    <div className="form-label">Link preview</div>
                    <img className="pc-og" src={`${localBase}/og.png?v=${encodeURIComponent(savedJson.length + savedCard.handle)}`} alt="How the link looks when pasted" />
                    <div className="pc-hint">What LinkedIn, WhatsApp and Slack show when you paste the link. LinkedIn caches it; use its Post Inspector to refresh after changes.</div>
                  </div>
                </div>

                <div>
                  <div className="form-label">Email signature</div>
                  <div className="pc-sig" dangerouslySetInnerHTML={{ __html: view.share.signatureHtml }} />
                  <div className="pc-share-row">
                    <button className="btn btn-sm btn-primary" type="button" onClick={() => copySignature(view.share!.signatureHtml, view.share!.signatureText)}><i className="ti ti-copy" /> Copy signature</button>
                    <a className="btn btn-sm" href="https://mail.google.com/mail/u/0/#settings/general" target="_blank" rel="noreferrer"><i className="ti ti-settings" /> Open Gmail settings</a>
                  </div>
                  <div className="pc-hint">In Gmail: Settings → General → Signature → paste. To add it only to Outreach emails instead, switch on “profile card footer” in a template.</div>
                </div>

                <div>
                  <div className="form-label">GitHub README badge</div>
                  <div className="pc-snippet"><code>{view.share.badge}</code><button className="pc-icon-btn" type="button" title="Copy" onClick={() => copy(view.share!.badge, 'Badge')}><i className="ti ti-copy" /></button></div>
                  <img src={`${localBase}/badge.svg`} alt="Badge preview" style={{ marginTop: 6 }} />
                </div>
                <div>
                  <div className="form-label">Embed on your portfolio</div>
                  <div className="pc-snippet"><code>{view.share.iframe}</code><button className="pc-icon-btn" type="button" title="Copy" onClick={() => copy(view.share!.iframe, 'Embed code')}><i className="ti ti-copy" /></button></div>
                </div>
              </div>
            )}
          </Section>

          <Section icon="ti-mail" title="Use it in emails" sub="Two template variables fill themselves from this card">
            <div className="pc-vars" style={{ fontSize: 13, display: 'grid', gap: 8 }}>
              <div style={{ color: 'var(--text2)' }}>Or switch on <b>Add my profile card footer</b> in a template: one line under the email with your links that aren’t already in it, then <b>View my profile card</b>.</div>
              <div><code>{'{{profileCardLink}}'}</code> → “View my profile card” as a link, so the long tracked address never shows.
                <button className="pc-icon-btn" type="button" title="Copy variable" onClick={() => copy('{{profileCardLink}}', 'Variable')}><i className="ti ti-copy" /></button></div>
              <div><code>{'{{profileLink}}'}</code> → {live ? <a href={view.url} target="_blank" rel="noreferrer">{view.url}</a> : <span style={{ color: 'var(--text3)' }}>blank until the card is published</span>}
                <button className="pc-icon-btn" type="button" title="Copy variable" onClick={() => copy('{{profileLink}}', 'Variable')}><i className="ti ti-copy" /></button></div>
              <div><code>{'{{profileLinks}}'}</code> → your visible links on one line, e.g. “LinkedIn · GitHub · LeetCode”, each a real link in the sent email. Email and phone are left out.
                <button className="pc-icon-btn" type="button" title="Copy variable" onClick={() => copy('{{profileLinks}}', 'Variable')}><i className="ti ti-copy" /></button></div>
            </div>
          </Section>

          <div className="pc-savebar">
            <span>{dirty ? 'Unsaved changes' : 'All changes saved'}</span>
            <button className="btn btn-primary" type="button" disabled={!dirty || saving || handleState?.ok === false} onClick={() => save()}>
              {saving ? <i className="ti ti-loader-2" style={{ animation: 'spin 1s linear infinite' }} /> : <i className="ti ti-check" />} Save
            </button>
          </div>
        </div>

        <div className="pc-preview">
          <div className="pc-preview-head">
            <span><i className="ti ti-device-mobile" /> Live preview</span>
            {draft.variants.length > 0 && (
              <select aria-label="Preview version" value={previewVariant} onChange={e => setPreviewVariant(e.target.value)} className="pc-preview-select">
                <option value="">Main card</option>
                {draft.variants.map(v => <option key={v.slug} value={v.slug}>{v.name || v.slug}</option>)}
              </select>
            )}
            {live && <a href={previewVariant ? `${view.url}/${previewVariant}` : view.url} target="_blank" rel="noreferrer">Open <i className="ti ti-external-link" /></a>}
          </div>
          <iframe className="pc-preview-frame" title="Card preview" sandbox="allow-scripts" srcDoc={html} />
        </div>
      </div>
    </Layout>
  );
}
