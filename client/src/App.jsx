import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { Component, useEffect, lazy, Suspense } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ModalProvider } from './components/Modal';

// Error boundary that prevents a blank screen when a route component throws.
// Shows the error message + a Back/Reload pair instead of dying silently.
class RouteErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    console.error('Route error boundary caught:', error, info);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="page-content" style={{ padding: 24, textAlign: 'center' }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>Something went wrong</h2>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 20 }}>
            {String(this.state.error?.message || this.state.error)}
          </p>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
            <button
              onClick={() => window.history.back()}
              style={{
                padding: '10px 20px', borderRadius: 10, border: 'none',
                background: 'var(--accent)', color: '#fff',
                fontSize: 14, fontWeight: 700, cursor: 'pointer',
              }}
            >Back</button>
            <button
              onClick={() => window.location.reload()}
              style={{
                padding: '10px 20px', borderRadius: 10,
                border: '1px solid var(--divider)', background: 'transparent',
                color: 'var(--text-primary)',
                fontSize: 14, fontWeight: 600, cursor: 'pointer',
              }}
            >Reload</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
import BottomNav from './components/BottomNav';
import InstallPrompt from './components/InstallPrompt';
import ConsentGate from './components/ConsentGate';
import PhoneReminderLinks, { OpenPhoneReminder } from './components/PhoneReminderLinks';
import { isReminderLink } from './lib/reminderLinks';
import Login from './pages/auth/Login';
import Register from './pages/auth/Register';
import ForgotPassword from './pages/auth/ForgotPassword';
import ResetPassword from './pages/auth/ResetPassword';
import Welcome from './pages/auth/Welcome';
// RolePicker removed - login handles coach-vs-client routing by the role
// on the account, no need to ask the user which they are.
import Privacy from './pages/legal/Privacy';
import Terms from './pages/legal/Terms';
import Home from './pages/client/Home';
import Events from './pages/client/Events';
import Explore from './pages/client/Explore';
import Messages from './pages/client/Messages';
import Progress from './pages/client/Progress';
import FeedbackForm from './pages/client/FeedbackForm';
const BuildWorkout = lazy(() => import('./pages/client/BuildWorkout'));
const InstallGuide = lazy(() => import('./pages/client/InstallGuide'));
import Challenges from './pages/client/Challenges';
import BenchmarkDetail from './pages/client/BenchmarkDetail';
import OnboardingQuestionnaire from './pages/client/OnboardingQuestionnaire';
import PackageSelection from './pages/client/PackageSelection';
import PlansPage from './pages/client/PlansPage';
import NutritionHub from './pages/client/NutritionHub';
import Profile from './pages/client/Profile';
import LogOtherWorkout from './pages/client/LogOtherWorkout';
import WorkoutPlanner from './pages/client/WorkoutPlanner';
// Coach + admin pages are lazy-loaded so the ~700kB of coach-only code
// (huge admin ClientProfile + WorkoutBuilder + ContentManager) isn't shipped
// to clients. Same for a couple of heavy client pages used post-onboarding.
const CoachMobileHome = lazy(() => import('./pages/coach/CoachHome'));
const CoachMessages = lazy(() => import('./pages/coach/CoachMessages'));
const CoachGroups = lazy(() => import('./pages/coach/CoachGroups'));
const CoachCheckins = lazy(() => import('./pages/coach/CoachCheckins'));
const CoachLive = lazy(() => import('./pages/coach/CoachLive'));
const CoachMore = lazy(() => import('./pages/coach/CoachMore'));
import { FavouritesProvider } from './context/FavouritesContext';
import { ThemeProvider } from './context/ThemeContext';
import FavouritesPage from './pages/client/FavouritesPage';
const AdminLayout = lazy(() => import('./pages/admin/AdminLayout'));

// Banner shown above client routes when a coach has paused or archived the account.
// Status lives on profile.status (loaded in AuthContext via /auth/me).
function ClientStatusBanner() {
  const { user, profile } = useAuth();
  if (user?.role !== 'client' || !profile) return null;
  const status = profile.status || 'active';
  if (status === 'active') return null;

  const copy = status === 'paused'
    ? {
        title: 'Your coaching is paused',
        body: profile.status_note || 'Your coach has paused your subscription. Reach out to them to resume.',
        bg: 'rgba(255,156,51,0.15)', accent: 'var(--accent)', border: 'var(--accent)',
      }
    : {
        title: 'Coaching has ended',
        body: profile.status_note || 'Your coaching relationship has ended. Your history is preserved if you return.',
        bg: 'rgba(255,69,58,0.12)', accent: '#FF5E5E', border: '#FF5E5E',
      };

  return (
    <div style={{
      background: copy.bg, borderLeft: `3px solid ${copy.border}`,
      padding: '10px 14px', margin: '8px 8px 0 8px', borderRadius: 8,
    }}>
      <p style={{ fontSize: 13, fontWeight: 700, color: copy.accent, marginBottom: 2 }}>{copy.title}</p>
      <p style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.4 }}>{copy.body}</p>
    </div>
  );
}

function ProtectedRoute({ children }) {
  const { user, profile, loading } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <div className="loading-screen">
        <img src="/logo.png" alt="AM" style={{ width: 64, height: 64, borderRadius: '50%' }} />
        <div className="spinner" />
      </div>
    );
  }
  if (!user) {
    const state = isReminderLink(location.pathname) ? { reminderReturn: location.pathname } : undefined;
    return <Navigate to="/login" state={state} replace />;
  }
  // Slim-signup gate: a logged-in client whose onboarding never
  // finalised gets bounced to /onboarding regardless of which URL they
  // typed. The questionnaire's finalize endpoint flips this flag and
  // refreshProfile() lets them through. Coaches don't onboard.
  // /onboarding/* sub-routes (Packages step) are exempt - they're part
  // of the same flow, redirecting them would be a loop.
  if (
    user.role === 'client'
    && profile
    && !profile.onboarding_complete
    && !location.pathname.startsWith('/onboarding')
  ) {
    return <Navigate to="/onboarding" replace />;
  }
  return (
    <>
      <ClientStatusBanner />
      {children}
    </>
  );
}

function WorkoutReminderRoute() {
  const { workoutId } = useParams();
  const { state } = useLocation();
  const destination = /^[1-9]\d*$/.test(workoutId) ? `/explore?workout=${workoutId}` : '/home';
  return <Navigate to={destination} state={state} replace />;
}

// Decides what /onboarding renders depending on auth state:
//  - Coach → bounce to admin/coach default
//  - Client with onboarding_complete = 1 → bounce to /home (already done)
//  - Client with onboarding_complete = 0 → run the questionnaire
//  - Logged-out → run the anonymous fallback (legacy / deep-link)
// Centralising this here means the questionnaire itself doesn't have
// to second-guess whether it should be running.
function OnboardingGate() {
  const { user, profile, loading } = useAuth();
  if (loading) {
    return (
      <div className="loading-screen">
        <img src="/logo.png" alt="AM" style={{ width: 64, height: 64, borderRadius: '50%' }} />
        <div className="spinner" />
      </div>
    );
  }
  if (user?.role === 'coach') {
    const isNarrow = typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches;
    return <Navigate to={isNarrow ? '/coach/home' : '/admin'} replace />;
  }
  if (user && profile?.onboarding_complete) {
    return <Navigate to="/home" replace />;
  }
  return <OnboardingQuestionnaire />;
}

// Coach-only route guard. Redirects non-coach users back to /home.
// Used to lock the /admin surface so a client account can't land on it
// and see broken screens where role-gated API calls silently return 403.
function CoachRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="loading-screen">
        <img src="/logo.png" alt="AM" style={{ width: 64, height: 64, borderRadius: '50%' }} />
        <div className="spinner" />
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== 'coach') return <Navigate to="/home" replace />;
  return children;
}

function AppRoutes() {
  const { user, loading } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  // Reset scroll on every navigation so a new page always opens at the top.
  // Watches search too (opening a workout/program is a ?query change on the
  // same path), resets every scroll candidate (window, scrollingElement and
  // ALL .page-content containers). Runs at sync, next frame, and 150/500ms
  // because some pages fetch data after mount and only render their content
  // after the promise resolves - without the delayed passes those pages can
  // land mid-scroll (the previous page's offset retained while the new one
  // is empty, then content grows under it).
  useEffect(() => {
    const reset = () => {
      window.scrollTo(0, 0);
      // In this app the body is the actual scroll container (the .page-content
      // child fits its parent), so scrollingElement.scrollTop alone doesn't
      // snap the page. Reset body explicitly + every page-content + the html
      // root so it works regardless of which element the browser treats as
      // the viewport scroller.
      if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
      if (document.documentElement) document.documentElement.scrollTop = 0;
      if (document.body) document.body.scrollTop = 0;
      document.querySelectorAll('.page-content').forEach(el => { el.scrollTop = 0; });
    };
    reset();
    const raf = requestAnimationFrame(reset);
    const t1 = setTimeout(reset, 150);
    const t2 = setTimeout(reset, 500);
    return () => { cancelAnimationFrame(raf); clearTimeout(t1); clearTimeout(t2); };
  }, [location.pathname, location.search]);

  if (loading) {
    return (
      <div className="loading-screen">
        <img src="/logo.png" alt="AM" style={{ width: 64, height: 64, borderRadius: '50%' }} />
        <div className="spinner" />
      </div>
    );
  }

  // Coaches land on desktop admin when on a wide screen, otherwise the mobile
  // Home dashboard. Width threshold matches the app-shell max (480px).
  const isNarrow = typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches;
  const defaultRoute = user?.role === 'coach'
    ? (isNarrow ? '/coach/home' : '/admin')
    : '/home';

  const reminderReturn = user?.role === 'client' && isReminderLink(location.state?.reminderReturn)
    ? location.state.reminderReturn : null;

  return (
    <div className="app-shell">
      {user && location.state?.fromBottomNav && !location.search && (
        <div className="tab-back-bar">
          <button type="button" onClick={() => navigate(-1)} className="player-back" aria-label="Back to previous page">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
        </div>
      )}
      <RouteErrorBoundary key={location.pathname}>
      {/* Suspense fallback covers the brief gap while a lazy-loaded route
          chunk downloads. Minimal centered spinner - matches the loading
          screen so users don't see a jarring blank. */}
      <Suspense fallback={
        <div className="loading-screen" style={{ minHeight: '60vh' }}>
          <div className="spinner" />
        </div>
      }>
      <Routes>
        {/* Auth */}
        <Route path="/" element={user ? <Navigate to={defaultRoute} replace /> : <Welcome />} />
        <Route path="/welcome" element={user ? <Navigate to={defaultRoute} replace /> : <Welcome />} />
        {/* /welcome/role redirect - role picker removed. Login handles
            coach-vs-client routing via the role on the account. */}
        <Route path="/welcome/role" element={<Navigate to="/onboarding" replace />} />
        <Route path="/login" element={user ? <Navigate to={reminderReturn || defaultRoute} replace /> : <Login />} />
        <Route path="/register" element={user ? <Navigate to={defaultRoute} replace /> : <Register />} />
        <Route path="/forgot-password" element={user ? <Navigate to={defaultRoute} replace /> : <ForgotPassword />} />
        {/* Reset link works regardless of auth state - the token is what
            authorises it, not a session. */}
        <Route path="/reset-password" element={<ResetPassword />} />
        <Route path="/privacy" element={<Privacy />} />
        <Route path="/terms" element={<Terms />} />

        {/* Onboarding - runs AFTER slim signup. Logged-in clients with
            onboarding_complete = 0 land here (forced by the routing
            guard in ProtectedRoute). Logged-out users still get the
            anonymous funnel as a fallback, but Welcome's "Get Started"
            now points at /register first. Coaches and clients who've
            already completed onboarding bounce back to /home. */}
        <Route path="/onboarding" element={<OnboardingGate />} />
        <Route path="/onboarding/packages" element={<ProtectedRoute><PackageSelection /></ProtectedRoute>} />
        <Route path="/plans" element={<ProtectedRoute><PlansPage /></ProtectedRoute>} />

        {/* Client Routes */}
        <Route path="/home" element={<ProtectedRoute><Home /></ProtectedRoute>} />
        <Route path="/reminders/open/:id" element={<ProtectedRoute><OpenPhoneReminder /></ProtectedRoute>} />
        <Route path="/events" element={<ProtectedRoute><Events /></ProtectedRoute>} />
        <Route path="/explore" element={<ProtectedRoute><Explore /></ProtectedRoute>} />
        <Route path="/workout/:workoutId" element={<ProtectedRoute><WorkoutReminderRoute /></ProtectedRoute>} />
        <Route path="/messages" element={<ProtectedRoute><Messages /></ProtectedRoute>} />
        <Route path="/progress" element={<ProtectedRoute><Progress /></ProtectedRoute>} />
        <Route path="/feedback" element={<ProtectedRoute><FeedbackForm /></ProtectedRoute>} />
        <Route path="/build-workout" element={<ProtectedRoute><BuildWorkout /></ProtectedRoute>} />
        <Route path="/install" element={<ProtectedRoute><InstallGuide /></ProtectedRoute>} />
        <Route path="/challenges" element={<ProtectedRoute><Challenges /></ProtectedRoute>} />
        <Route path="/challenges/:slug" element={<ProtectedRoute><BenchmarkDetail /></ProtectedRoute>} />
        <Route path="/nutrition" element={<ProtectedRoute><NutritionHub /></ProtectedRoute>} />
        <Route path="/profile" element={<ProtectedRoute><Profile onBack={() => window.history.back()} /></ProtectedRoute>} />
        <Route path="/favourites" element={<ProtectedRoute><FavouritesPage /></ProtectedRoute>} />
        <Route path="/log-workout" element={<ProtectedRoute><LogOtherWorkout onClose={() => window.history.back()} /></ProtectedRoute>} />
        <Route path="/workout-planner" element={<ProtectedRoute><WorkoutPlanner onBack={() => window.history.back()} /></ProtectedRoute>} />

        {/* Admin Panel (desktop) */}
        <Route path="/admin" element={<CoachRoute><AdminLayout /></CoachRoute>} />

        {/* Coach Routes */}
        <Route path="/coach/home" element={<ProtectedRoute><CoachMobileHome /></ProtectedRoute>} />
        <Route path="/coach/messages" element={<ProtectedRoute><CoachMessages /></ProtectedRoute>} />
        <Route path="/coach/groups" element={<ProtectedRoute><CoachGroups /></ProtectedRoute>} />
        <Route path="/coach/checkins" element={<ProtectedRoute><CoachCheckins /></ProtectedRoute>} />
        <Route path="/coach/live" element={<ProtectedRoute><CoachLive /></ProtectedRoute>} />
        <Route path="/coach/more" element={<ProtectedRoute><CoachMore /></ProtectedRoute>} />

        {/* Catch-all */}
        <Route path="*" element={<Navigate to={user ? defaultRoute : '/welcome'} replace />} />
      </Routes>
      </Suspense>
      </RouteErrorBoundary>

      {user
        && !location.pathname.startsWith('/admin')
        // Onboarding is a guided funnel - the bottom nav distracts from
        // the question flow and the tier-pick step. Hide it everywhere
        // under /onboarding and on the auth funnel pages too.
        && !location.pathname.startsWith('/onboarding')
        && !location.pathname.startsWith('/welcome')
        && location.pathname !== '/login'
        && location.pathname !== '/register'
        && <BottomNav />}
      {user?.role === 'client' && <PhoneReminderLinks key={user.id} />}
      {user && <InstallPrompt />}
      {user && <ConsentGate />}
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <ThemeProvider>
        <AuthProvider>
          <FavouritesProvider>
            <ModalProvider>
              <AppRoutes />
            </ModalProvider>
          </FavouritesProvider>
        </AuthProvider>
      </ThemeProvider>
    </BrowserRouter>
  );
}
