import { useEffect, useRef, useState, type ReactNode } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useTheme } from '../hooks/useTheme';
import { useSession } from '../context/SessionContext';
import { useInterviews } from '../context/InterviewContext';
import { reminderCount } from '../lib/interviews';
import { useActionQueue } from '../context/ActionQueueContext';
import SendJobWidget from './SendJobWidget';
import ActionCenter from './ActionCenter';
import NavTip from './NavTip';
import NotificationBell from './NotificationBell';
import UserMenu from './UserMenu';
import AiKeyBanner from './AiKeyBanner';
import IdlePauseBanner from './IdlePauseBanner';

/** One sidebar link. The label sits in its own span so the collapsed rail can hide it
 *  with CSS, and carries a native tooltip while collapsed since the text is gone. */
function NavItem({ to, end, icon, label, tip, badge, badgeTitle, collapsed, onNavigate }: {
  to: string; end?: boolean; icon: string; label: string; tip: string;
  badge?: number; badgeTitle?: string; collapsed: boolean; onNavigate: () => void;
}) {
  return (
    <NavLink to={to} end={end} title={collapsed ? label : undefined} aria-label={collapsed ? label : undefined}
      className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`} onClick={onNavigate}>
      <i className={`ti ${icon}`} /> <span className="nav-label">{label}</span>
      {badge ? <span className="tab-badge" title={badgeTitle}>{badge}</span> : null}
      <NavTip text={tip} />
    </NavLink>
  );
}

export default function Layout({ title, subtitle, actions, children, wide, minimal }: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  wide?: boolean; // main content manages its own layout (wizard uses this)
  /** Hides the nav links but keeps the logo, theme toggle, account and Sign out.
   *  For first-run setup, where every nav link would bounce straight back here —
   *  showing links that do not work is worse than showing none. */
  minimal?: boolean;
}) {
  const { theme, toggleTheme } = useTheme(); // applies data-theme + provides the toggle
  const { owner, isAdmin, canSeeLibrary } = useSession();
  const { reminders } = useInterviews();
  const actionQueue = useActionQueue();
  const [menuOpen, setMenuOpen] = useState(false);
  // Desktop only: a 64px icon rail. The phone drawer is always full width (see theme.css).
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('outreach-sidebar') === 'collapsed'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('outreach-sidebar', collapsed ? 'collapsed' : 'open'); } catch { /* private mode */ }
  }, [collapsed]);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const { pathname } = useLocation();

  // A drawer that covers the page has to be dismissable from the keyboard, and
  // focus has to come back to the control that opened it.
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setMenuOpen(false); menuBtnRef.current?.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  // The routes worth reaching in one click stay at the top level; the rest
  // live in a group that remembers whether it was open.
  const OTHERS = ['/companies', '/library', '/logs', '/add-contacts', '/templates', '/blocklist', '/export-contacts'];
  const inOthers = OTHERS.some(p => pathname === p || pathname.startsWith(p + '/'));
  const [othersOpen, setOthersOpen] = useState(() => {
    try { return localStorage.getItem('outreach-nav-others') === 'open'; } catch { return false; }
  });
  // Never hide the page you are actually on.
  const showOthers = othersOpen || inOthers;
  useEffect(() => {
    try { localStorage.setItem('outreach-nav-others', othersOpen ? 'open' : 'closed'); } catch { /* private mode */ }
  }, [othersOpen]);
  // Everything on the Interviews "Needs action" tab, surfaced permanently in the
  // rail — the popup is once a day, the badge is always there.
  const needsAttention = reminderCount(reminders);
  const needsYou = actionQueue.counts['needs-you'];

  const close = () => setMenuOpen(false);
  const item = (to: string, icon: string, label: string, tip: string, extra: { end?: boolean; badge?: number; badgeTitle?: string } = {}) => (
    <NavItem to={to} icon={icon} label={label} tip={tip} collapsed={collapsed} onNavigate={close} {...extra} />
  );

  const nav = (
    <>
      <div className="sidebar-logo">
        <div className="sidebar-logo-icon"><i className="ti ti-send" /></div>
        <span className="sidebar-logo-text">Outreach</span>
        <button type="button" className="sidebar-collapse-btn" onClick={() => setCollapsed(c => !c)}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-pressed={collapsed}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
          <i className={`ti ${collapsed ? 'ti-layout-sidebar-left-expand' : 'ti-layout-sidebar-left-collapse'}`} />
        </button>
      </div>
      {!minimal && (<>
      {item('/', 'ti-layout-dashboard', 'Dashboard', 'Your outreach at a glance — replies waiting on you, sent, bounced and follow-ups due — with every contact below it.', { end: true })}
      {item('/analytics', 'ti-chart-histogram', 'Analytics', 'How your outreach is doing: the reply funnel, which templates and companies work, response speed — plus reports as a PDF or by email.')}
      {/* Your order (2026-11-28): Dashboard, Analytics, Mailbox, Jobs, Job
          Platforms, Discover, Leads, Contacts, Interviews; Campaigns after them,
          Companies under Others. Recruiters (2026-12-03) sits before Discover,
          the page it hands name-only people to. */}
      {item('/mailbox', 'ti-mail-opened', 'Mailbox', 'Replies to your emails. “Needs you” lists the ones waiting for your answer — reply right from here.',
        { badge: needsYou, badgeTitle: 'Replies waiting on you' })}
      {item('/jobs', 'ti-briefcase', 'Jobs', 'Every role from Naukri, Instahyre, Hirist, Cutshort and Wellfound in one pipeline — review, apply, follow up — with who you’ve emailed at each company and a one-click way to find people there.')}
      {item('/job-platforms', 'ti-briefcase-2', 'Job Platforms', 'Naukri, Instahyre, Hirist, Cutshort and Wellfound in one place: harvests jobs, applies to the ones you approve and tracks what recruiters do, using a worker on your computer for each platform.')}
      {item('/rules', 'ti-adjustments-horizontal', 'Rule engine', 'Scoring policies: the rules that give each job its fit score and decide whether it can be auto-approved. Build one, try it on a real job, and assign it to a platform.')}
      {item('/recruiters', 'ti-user-star', 'Recruiters', 'The recruiters job platforms named for your jobs, one row per person. Move the ones with an email to outreach, or find the email for the rest.')}
      {item('/discover', 'ti-compass', 'Discover', 'Type a company: find people who work there and guess their work email. You choose who moves to outreach.')}
      {item('/leads', 'ti-target-arrow', 'Leads', 'Hiring posts collected from LinkedIn, with recruiters’ emails and apply links. Move the good ones to outreach.')}
      {item('/contacts', 'ti-users', 'Contacts', 'Everyone in your outreach. Search and filter by status, edit details, or pick people to email.')}
      {item('/interviews', 'ti-user-check', 'Interviews', 'People who got back to you, and the interviews in progress — stages, dates and reminders.',
        { badge: needsAttention, badgeTitle: 'Interviews coming up, waiting for an outcome, or due a follow-up' })}
      {item('/campaigns', 'ti-calendar-repeat', 'Campaigns', 'Hands-off sending: give it a list and it emails a set number of people a day for you.')}

      <button type="button" className={`nav-item nav-group${inOthers && !othersOpen ? ' has-active' : ''}`}
        aria-expanded={showOthers} aria-controls="nav-others" title={collapsed ? 'Others' : undefined}
        onClick={() => setOthersOpen(o => !o)}>
        <i className="ti ti-dots" /> <span className="nav-label">Others</span>
        <i className={`ti ti-chevron-down nav-caret${showOthers ? ' open' : ''}`} />
      </button>
      <div id="nav-others" className="nav-children" hidden={!showOthers}>
        {/* Display only — requireLibraryAccess re-checks on every request. Hidden
            unless an admin turned it on for this account. */}
        {canSeeLibrary && item('/library', 'ti-books', 'Library', 'Contacts, leads, Discover people and companies from every user, in one shared list. Only the details — never anyone’s sends or replies. Add the ones you want to your outreach.')}
        {item('/companies', 'ti-building', 'Companies', 'One page per company: your contacts there from every source, LinkedIn posts, Naukri jobs, interviews, the email format and whether it’s worth searching.')}
        {item('/logs', 'ti-list-details', 'Logs', 'A record of everything the app did — sends, imports, scrapes, errors — for checking what happened and when.')}
        {item('/add-contacts', 'ti-user-plus', 'Add Contacts', 'Add people to your outreach — upload a CSV or type them in.')}
        {item('/profile-card', 'ti-id-badge-2', 'Profile Card', 'One public link with your LinkedIn, GitHub, LeetCode, projects and resume. Drop it into emails with {{profileLink}}.')}
        {item('/templates', 'ti-file-text', 'Templates', 'The emails you send, written once with {{name}}-style blanks that fill in for each person.')}
        {item('/blocklist', 'ti-ban', 'Blocklist', 'Addresses and whole companies that must never be emailed.')}
        {item('/export-contacts', 'ti-file-export', 'Export Contacts', 'Download your contacts as a spreadsheet, or share a read-only link to them.')}
      </div>

      {/* Settings and Sign out live in the top-bar user menu (UserMenu.tsx).
          Display only. routes/admin.js re-checks isAdmin on every request and is
          the actual boundary; hiding the link just keeps it out of the way. */}
      {isAdmin && <div className="nav-section-label">Account</div>}
      {isAdmin && item('/admin', 'ti-shield-lock', 'Admin', 'Manage who can use the app and see app-wide numbers. Admins only.')}
      </>)}
      <div className="sidebar-bottom">
        <button className="theme-toggle" type="button" onClick={toggleTheme}
          aria-label={`Appearance: ${theme === 'dark' ? 'dark' : 'light'}. Switch to ${theme === 'dark' ? 'light' : 'dark'}.`}>
          <span className="tt-icon"><i className="ti ti-sun" /><i className="ti ti-moon" /><span className="nav-label">Appearance</span></span>
          <span className="tt-state">{theme === 'dark' ? 'Dark' : 'Light'}</span>
        </button>
      </div>
    </>
  );

  return (
    <div className={`app-shell${collapsed ? ' sidebar-collapsed' : ''}`}>
      <aside id="sidebar-nav" className={`sidebar${menuOpen ? ' open' : ''}`} aria-label="Main">{nav}</aside>
      {/* Always mounted: a backdrop that only appears with .open already applied
          has nothing to transition from, so the fade never ran. */}
      <div className={`sidebar-backdrop${menuOpen ? ' open' : ''}`} onClick={() => setMenuOpen(false)} aria-hidden="true" />
      <div className="main">
        <div className="topbar">
          <div className="topbar-left">
            <button className="mobile-menu-btn" type="button" ref={menuBtnRef}
              aria-label={menuOpen ? 'Close menu' : 'Open menu'} aria-expanded={menuOpen} aria-controls="sidebar-nav"
              onClick={() => setMenuOpen(o => !o)}>
              <i className="ti ti-menu-2" />
            </button>
            <div>
              <h1>{title}</h1>
              {subtitle ? <p>{subtitle}</p> : null}
            </div>
          </div>
          {actions ? <div className="topbar-actions">{actions}</div> : null}
          {owner && (
            <div className="topbar-tools">
              {!minimal && <NotificationBell />}
              <UserMenu />
            </div>
          )}
        </div>
        {owner && !minimal && <IdlePauseBanner />}
        {owner && !minimal && <AiKeyBanner />}
        <main id="main">{wide ? children : <div className="section" style={{ flex: 1 }}>{children}</div>}</main>
      </div>
      <SendJobWidget />
      {!minimal && <ActionCenter />}
    </div>
  );
}
