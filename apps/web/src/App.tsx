import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { Spinner } from './components/ui';
import { useAuth } from './lib/auth';
import { DisputeDetailPage } from './pages/DisputeDetail';
import { DisputesPage } from './pages/Disputes';
import { NewDisputePage } from './pages/NewDispute';
import { NotificationsPage } from './pages/Notifications';
import { SignInPage } from './pages/SignIn';
import { SignUpPage } from './pages/SignUp';
import { WalletPage } from './pages/Wallet';

function RequireAuth({ children }: { children: JSX.Element }) {
  const { session, ready } = useAuth();
  const location = useLocation();
  if (!ready) return <Spinner label="Restoring your session…" />;
  if (!session) return <Navigate to="/signin" replace state={{ from: location.pathname }} />;
  return children;
}

export default function App() {
  const { session, ready } = useAuth();

  return (
    <Routes>
      <Route path="/signin" element={session && ready ? <Navigate to="/disputes" replace /> : <SignInPage />} />
      <Route path="/signup" element={session && ready ? <Navigate to="/disputes" replace /> : <SignUpPage />} />

      <Route
        element={
          <RequireAuth>
            <AppShell />
          </RequireAuth>
        }
      >
        <Route path="/" element={<Navigate to="/disputes" replace />} />
        <Route path="/disputes" element={<DisputesPage />} />
        <Route path="/disputes/new" element={<NewDisputePage />} />
        <Route path="/disputes/:id" element={<DisputeDetailPage />} />
        <Route path="/wallet" element={<WalletPage />} />
        <Route path="/notifications" element={<NotificationsPage />} />
      </Route>

      <Route path="*" element={<Navigate to="/disputes" replace />} />
    </Routes>
  );
}
