import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { WebSocketProvider, useWebSocket } from './contexts/WebSocketContext';
import { PWAUpdateProvider } from './contexts/PWAUpdateContext';
import { ToastProvider } from './contexts/ToastContext';
import { SettingsProvider } from './contexts/SettingsContext';
import { SmartCacheProvider } from './contexts/SmartCacheContext';
import { CheckInsProvider } from './contexts/CheckInsContext';
import LoginPage from './pages/LoginPage';
import SignupPage from './pages/SignupPage';
import GuidedOnboardingPage from './pages/GuidedOnboardingPage';
import OnboardingGate from './components/onboarding/OnboardingGate';
import AttendancePage from './pages/AttendancePage';
import ReportsPage from './pages/ReportsPage';
import ManageGatheringsPage from './pages/ManageGatheringsPage';
import PeoplePage from './pages/PeoplePage';
import UsersPage from './pages/UsersPage';
// Retired: OnboardingPage
// Retired: AcceptInvitationPage, FirstLoginSetupPage, NonAdminSetupPage
import SettingsPage from './pages/SettingsPage';
import NotificationRulesPage from './pages/NotificationRulesPage';
import TokenClearPage from './pages/TokenClearPage';
import Layout from './components/Layout';
// ProfilePage retired: content moved to Settings > My Info tab
import WebSocketTestPage from './pages/WebSocketTestPage';
import AiInsightsPage from './pages/AiInsightsPage';
import CheckInsPage from './pages/CheckInsPage';
import PeopleSyncBatchReviewPage from './pages/PeopleSyncBatchReviewPage';
import PeopleSyncAuthorityReviewPage from './pages/PeopleSyncAuthorityReviewPage';
import PendingApprovalPage from './pages/PendingApprovalPage';
// Dev-only prototype; the DEV guard keeps it (and its local fixture) out of production builds.
const SyncDecisionPrototypePage = import.meta.env.DEV
  ? React.lazy(() => import('./dev/SyncDecisionPrototypePage'))
  : null;
const HouseholdRosterPreview = import.meta.env.DEV
  ? React.lazy(() => import('./dev/HouseholdRosterPreview'))
  : null;
import LoadingSpinner from './components/LoadingSpinner';
import ToastContainer from './components/ToastContainer';
import PWAUpdateNotification from './components/PWAUpdateNotification';


// Protected Route component
const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { isAuthenticated, isLoading, user } = useAuth();

  if (isLoading) {
    return <LoadingSpinner />;
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  if (user && user.isChurchApproved === false) {
    return <Navigate to="/pending-approval" replace />;
  }

  return <>{children}</>;
};

// Default App Route component
const DefaultAppRoute: React.FC = () => {
  const { user } = useAuth();
  const hasGatherings = user?.gatheringAssignments && user.gatheringAssignments.length > 0;
  const defaultRoute = hasGatherings ? '/app/attendance' : '/app/gatherings';
  return <Navigate to={defaultRoute} replace />;
};

// Role-based Protected Route component
export const RoleProtectedRoute: React.FC<{
  children: React.ReactNode;
  allowedRoles: string[];
}> = ({ children, allowedRoles }) => {
  const { user } = useAuth();

  if (!user || !allowedRoles.includes(user.role)) {
    return <Navigate to="/app/attendance" replace />;
  }

  return <>{children}</>;
};

// Public Route component (redirects based on user role if authenticated)
const PublicRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { isAuthenticated, isLoading, user } = useAuth();

  if (isLoading) {
    return <LoadingSpinner />;
  }

  if (isAuthenticated && user) {
    if (user.isChurchApproved === false) {
      return <Navigate to="/pending-approval" replace />;
    }

    const hasGatherings = user.gatheringAssignments && user.gatheringAssignments.length > 0;
    const defaultRoute = hasGatherings ? '/app/attendance' : '/app/gatherings';
    return <Navigate to={defaultRoute} replace />;
  }

  return <>{children}</>;
};

// WebSocket Connection Wrapper - no longer blocks app, WebSocket connects in background
// With cache-first loading, the app can start immediately with cached data
const WebSocketConnectionWrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // WebSocket connects in background, app loads immediately from cache
  // Connection status is shown via OfflineStatus component in the app
  return <>{children}</>;
};

function App() {
  return (
    <AuthProvider>
      <WebSocketProvider>
        <SettingsProvider>
          <SmartCacheProvider>
            <CheckInsProvider>
            <PWAUpdateProvider>
              <ToastContainer>
              <Router>
            <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
              <Routes>
                <Route
                  path="/signup"
                  element={
                    <PublicRoute>
                      <SignupPage />
                    </PublicRoute>
                  }
                />
                <Route
                  path="/login"
                  element={
                    <PublicRoute>
                      <LoginPage />
                    </PublicRoute>
                  }
                />
                {/* Onboarding route retired */}
                {/* Retired routes: first-login-setup, non-admin-setup, accept-invitation */}
                <Route
                  path="/pending-approval"
                  element={<PendingApprovalPage />}
                />
                <Route
                  path="/clear-token"
                  element={<TokenClearPage />}
                />
                <Route
                  path="/websocket-test"
                  element={
                    <ProtectedRoute>
                      <WebSocketConnectionWrapper>
                        <WebSocketTestPage />
                      </WebSocketConnectionWrapper>
                    </ProtectedRoute>
                  }
                />
                <Route
                  path="/"
                  element={<Navigate to="/login" replace />}
                />
                <Route
                  path="/app"
                  element={
                    <ProtectedRoute>
                      <WebSocketConnectionWrapper>
                        <OnboardingGate><Layout /></OnboardingGate>
                      </WebSocketConnectionWrapper>
                    </ProtectedRoute>
                  }
                >
                  <Route path="onboarding" element={<RoleProtectedRoute allowedRoles={['admin']}><GuidedOnboardingPage /></RoleProtectedRoute>} />
                  <Route index element={
                    <ProtectedRoute>
                      <DefaultAppRoute />
                    </ProtectedRoute>
                  } />
                  <Route path="attendance" element={<AttendancePage />} />
                  <Route path="people" element={<PeoplePage />} />
                  <Route path="gatherings" element={<ManageGatheringsPage />} />
                  <Route path="reports" element={<ReportsPage />} />
                  <Route 
                    path="users" 
                    element={
                      <RoleProtectedRoute allowedRoles={['admin', 'coordinator']}>
                        <UsersPage />
                      </RoleProtectedRoute>
                    } 
                  />
                  <Route path="settings" element={<SettingsPage />} />
                  <Route
                    path="settings/integrations/:provider/authority-review"
                    element={
                      <RoleProtectedRoute allowedRoles={['admin']}>
                        <PeopleSyncAuthorityReviewPage />
                      </RoleProtectedRoute>
                    }
                  />
                  <Route
                    path="settings/integrations/planning-center/setup-review"
                    element={
                      <RoleProtectedRoute allowedRoles={['admin']}>
                        <PeopleSyncBatchReviewPage integrationWide setupReview />
                      </RoleProtectedRoute>
                    }
                  />
                  <Route
                    path="settings/integrations/planning-center/review"
                    element={
                      <RoleProtectedRoute allowedRoles={['admin']}>
                        <PeopleSyncBatchReviewPage integrationWide />
                      </RoleProtectedRoute>
                    }
                  />
                  <Route
                    path="settings/integrations/:provider/batches/:batchId/review"
                    element={
                      <RoleProtectedRoute allowedRoles={['admin']}>
                        <PeopleSyncBatchReviewPage />
                      </RoleProtectedRoute>
                    }
                  />
                  {HouseholdRosterPreview && (
                    <Route path="dev/households" element={
                      <RoleProtectedRoute allowedRoles={['admin']}>
                        <React.Suspense fallback={<LoadingSpinner />}><HouseholdRosterPreview /></React.Suspense>
                      </RoleProtectedRoute>
                    } />
                  )}
                  {SyncDecisionPrototypePage && (
                    <Route
                      path="dev/sync-review"
                      element={
                        <RoleProtectedRoute allowedRoles={['admin']}>
                          <React.Suspense fallback={<LoadingSpinner />}>
                            <SyncDecisionPrototypePage />
                          </React.Suspense>
                        </RoleProtectedRoute>
                      }
                    />
                  )}
                  <Route path="profile" element={<Navigate to="/app/settings?tab=myinfo" replace />} />
                  <Route
                    path="ai-insights"
                    element={
                      <RoleProtectedRoute allowedRoles={['admin']}>
                        <AiInsightsPage />
                      </RoleProtectedRoute>
                    }
                  />
                  <Route path="checkins" element={<CheckInsPage />} />
                  <Route path="kiosk" element={<Navigate to="/app/checkins" replace />} />
                  <Route path="websocket-test" element={<WebSocketTestPage />} />
                  <Route path="notification-rules" element={
                    <RoleProtectedRoute allowedRoles={['admin', 'coordinator']}>
                      <NotificationRulesPage />
                    </RoleProtectedRoute>
                  } />
                </Route>
              </Routes>
            </div>
            <PWAUpdateNotification />
              </Router>
              </ToastContainer>
            </PWAUpdateProvider>
            </CheckInsProvider>
          </SmartCacheProvider>
        </SettingsProvider>
      </WebSocketProvider>
    </AuthProvider>
  );
}

export default App;
