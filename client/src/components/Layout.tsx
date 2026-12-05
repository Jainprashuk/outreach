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
import { NAV_ITEMS, type NavItemDef } from '../lib/navItems';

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
  // The command palette's "Toggle sidebar".
  useEffect(() => {
    const onToggle = () => setCollapsed(c => !c);
    window.addEventListener('outreach:toggle-sidebar', onToggle);
    return () => window.removeEventListener('outreach:toggle-sidebar', onToggle);
  }, []);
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
  const visible = NAV_ITEMS.filter(n => (!n.adminOnly || isAdmin) && (!n.libraryOnly || canSeeLibrary));
  const mainItems = visible.filter(n => n.group === 'main');
  const otherItems = visible.filter(n => n.group === 'others');
  const adminItems = visible.filter(n => n.group === 'admin');
  const OTHERS = otherItems.map(n => n.to);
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

  // Badges stay here: they're live counts, not part of the page list.
  const BADGES: Record<string, { badge?: number; badgeTitle?: string }> = {
    '/mailbox': { badge: needsYou, badgeTitle: 'Replies waiting on you' },
    '/interviews': { badge: needsAttention, badgeTitle: 'Interviews coming up, waiting for an outcome, or due a follow-up' },
  };
  const navLink = (n: NavItemDef) => (
    <NavItem key={n.to} to={n.to} end={n.end} icon={n.icon} label={n.label} tip={n.tip}
      collapsed={collapsed} onNavigate={close} {...BADGES[n.to]} />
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
      {/* The list itself is lib/navItems.ts, shared with the command palette. */}
      {mainItems.map(navLink)}

      <button type="button" className={`nav-item nav-group${inOthers && !othersOpen ? ' has-active' : ''}`}
        aria-expanded={showOthers} aria-controls="nav-others" title={collapsed ? 'Others' : undefined}
        onClick={() => setOthersOpen(o => !o)}>
        <i className="ti ti-dots" /> <span className="nav-label">Others</span>
        <i className={`ti ti-chevron-down nav-caret${showOthers ? ' open' : ''}`} />
      </button>
      <div id="nav-others" className="nav-children" hidden={!showOthers}>
        {/* Library is display only — requireLibraryAccess re-checks on every request. */}
        {otherItems.map(navLink)}
      </div>

      {/* Settings and Sign out live in the top-bar user menu (UserMenu.tsx).
          Display only. routes/admin.js re-checks isAdmin on every request and is
          the actual boundary; hiding the link just keeps it out of the way. */}
      {isAdmin && <div className="nav-section-label">Account</div>}
      {adminItems.map(navLink)}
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
