import { type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import Dashboard from './pages/Dashboard';
import Contacts from './pages/Contacts';
import Mailbox from './pages/Mailbox';
import Leads from './pages/Leads';
import Discover from './pages/Discover';
import Recruiters from './pages/Recruiters';
import Companies from './pages/Companies';
import Library from './pages/Library';
import JobPlatforms from './pages/JobPlatforms';
import RuleEngine from './pages/RuleEngine';
import RulePolicy from './pages/RulePolicy';
import Jobs from './pages/Jobs';
import CampaignsRouter from './pages/campaigns/CampaignsRouter';
import Interviews from './pages/Interviews';
import AddContacts from './pages/AddContacts';
import ExportContacts from './pages/ExportContacts';
import Templates from './pages/Templates';
import ProfileCard from './pages/ProfileCard';
import Blocklist from './pages/Blocklist';
import Analytics from './pages/Analytics';
import Settings from './pages/Settings';
import Logs from './pages/Logs';
import Onboarding from './pages/Onboarding';
import Admin from './pages/Admin';
import Step1 from './pages/send/Step1';
import Step2 from './pages/send/Step2';
import Step3 from './pages/send/Step3';
import Done from './pages/send/Done';
import NotAuthorised from './components/NotAuthorised';

// /naukri → Job Platforms with Naukri selected, keeping any ?platform=/&tab=.
function NaukriRedirect() {
  const { search } = useLocation();
  const q = new URLSearchParams(search);
  if (!q.get('platform')) q.set('platform', 'naukri');
  return <Navigate to={`/job-platforms?${q.toString()}`} replace />;
}
import { useSession } from './context/SessionContext';

// /target-company was this tab's first name; old links and bookmarks still land.
function DiscoverRedirect() {
  const { search } = useLocation();
  return <Navigate to={`/discover${search}`} replace />;
}

// Signed-out visitors (expired or missing session) go to the login page; only a
// real share-link visitor gets the "Not authorised" screen, whose copy is about
// share links and is wrong for anyone else.
function OwnerOnly({ children }: { children: ReactNode }) {
  const { owner, share } = useSession();
  if (owner) return <>{children}</>;
  if (share) return <NotAuthorised />;
  // /login is served outside the SPA, so a router <Navigate> cannot reach it.
  window.location.replace('/login');
  return null;
}

// Until first-run setup is done there is nothing useful on any other page, and
// sending is refused server-side anyway. This is the redirect; lib/onboardingGuard.js
// is the part that actually enforces it.
//
// Sits INSIDE OwnerOnly so a share-link visitor still gets "Not authorised"
// rather than being pushed into a wizard they could never complete.
function OnboardingGate({ children }: { children: ReactNode }) {
  const { onboarded } = useSession();
  const { pathname } = useLocation();
  if (onboarded) return <>{children}</>;
  return <Navigate to="/onboarding" replace state={{ from: pathname }} />;
}

// Display gate only — requireAdmin on the server is the security boundary.
function AdminOnly({ children }: { children: ReactNode }) {
  const { isAdmin } = useSession();
  return isAdmin ? <>{children}</> : <NotAuthorised variant="admin" />;
}

// Display gate only — requireLibraryAccess on the server is the boundary.
function LibraryOnly({ children }: { children: ReactNode }) {
  const { canSeeLibrary } = useSession();
  return canSeeLibrary ? <>{children}</> : <Navigate to="/" replace />;
}

export default function App() {
  const { loading } = useSession();

  if (loading) {
    // The session check is the first thing a cold load waits on, so this is the
    // whole screen for a moment. A bare icon on an empty page reads as a broken
    // render; the mark plus a line of text reads as the app starting.
    return (
      <div className="boot-screen" role="status" aria-live="polite">
        <div className="sidebar-logo-icon"><i className="ti ti-send" /></div>
        <span>Loading your workspace…</span>
      </div>
    );
  }

  // Every owner page also passes the onboarding gate. The two exceptions are
  // registered explicitly below: the wizard itself (which would redirect to
  // itself forever) and /admin (an admin diagnosing a broken fleet must not be
  // trapped in a wizard).
  const owner = (el: ReactNode) => <OwnerOnly><OnboardingGate>{el}</OnboardingGate></OwnerOnly>;

  return (
    <Routes>
      <Route path="/" element={owner(<Dashboard />)} />
      <Route path="/leads" element={owner(<Leads />)} />
      <Route path="/discover" element={owner(<Discover />)} />
      <Route path="/recruiters" element={owner(<Recruiters />)} />
      <Route path="/target-company" element={<DiscoverRedirect />} />
      <Route path="/companies" element={owner(<Companies />)} />
      <Route path="/companies/:key" element={owner(<Companies />)} />
      <Route path="/library" element={owner(<LibraryOnly><Library /></LibraryOnly>)} />
      <Route path="/jobs" element={owner(<Jobs />)} />
      <Route path="/job-platforms" element={owner(<JobPlatforms />)} />
      <Route path="/rules" element={owner(<RuleEngine />)} />
      <Route path="/rules/:id" element={owner(<RulePolicy />)} />
      {/* The old Naukri page: same page, Naukri selected (a ?platform= from a
          notification link wins). */}
      <Route path="/naukri" element={<NaukriRedirect />} />
      {/* Splat route: the list, wizard and detail screens live in CampaignsRouter. */}
      <Route path="/campaigns/*" element={owner(<CampaignsRouter />)} />
      <Route path="/interviews" element={owner(<Interviews />)} />
      <Route path="/contacts" element={owner(<Contacts />)} />
      <Route path="/mailbox" element={owner(<Mailbox />)} />
      <Route path="/profile-card" element={owner(<ProfileCard />)} />
      <Route path="/add-contacts" element={owner(<AddContacts />)} />
      <Route path="/export-contacts" element={<ExportContacts />} />
      <Route path="/onboarding" element={<OwnerOnly><Onboarding /></OwnerOnly>} />
      <Route path="/admin" element={<OwnerOnly><AdminOnly><Admin /></AdminOnly></OwnerOnly>} />
      <Route path="/templates" element={owner(<Templates />)} />
      <Route path="/blocklist" element={owner(<Blocklist />)} />
      <Route path="/analytics" element={owner(<Analytics />)} />
      <Route path="/settings" element={owner(<Settings />)} />
      <Route path="/logs" element={owner(<Logs />)} />
      <Route path="/send/step1" element={owner(<Step1 />)} />
      <Route path="/send/step2" element={owner(<Step2 />)} />
      <Route path="/send/step3" element={owner(<Step3 />)} />
      <Route path="/send/done" element={owner(<Done />)} />
      <Route path="*" element={owner(<Dashboard />)} />
    </Routes>
  );
}
