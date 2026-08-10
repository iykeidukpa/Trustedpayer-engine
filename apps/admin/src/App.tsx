import clsx from 'clsx';
import type { ReactElement } from 'react';
import { NavLink, Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { Spinner } from './components/ui';
import { useAuth } from './lib/auth';
import { AuditPage } from './pages/Audit';
import { CaseDetailPage } from './pages/CaseDetail';
import { ConfigPage } from './pages/Config';
import { QueuePage } from './pages/Queue';
import { SignInPage } from './pages/SignIn';

const NAV = [
  { to: '/queue', label: 'Queue' },
  { to: '/config', label: 'Configuration' },
  { to: '/audit', label: 'Audit trail' },
];

function Shell() {
  const { user, signOut } = useAuth();

  return (
    <div className="min-h-screen bg-ink-100">
      <header className="border-b border-ink-800 bg-ink-950 text-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-6 py-3">
          <div className="flex items-center gap-6">
            <span className="flex items-center gap-2">
              <span className="grid h-7 w-7 place-items-center rounded-md bg-brand-600 text-xs font-bold">TP</span>
              <span className="text-sm font-semibold">Admin Portal</span>
            </span>
            <nav className="flex gap-1">
              {NAV.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={({ isActive }) =>
                    clsx(
                      'rounded-lg px-3 py-1.5 text-sm font-medium transition-colors',
                      isActive ? 'bg-ink-800 text-white' : 'text-ink-300 hover:bg-ink-900 hover:text-white',
                    )
                  }
                >
                  {item.label}
                </NavLink>
              ))}
            </nav>
          </div>
          <div className="flex items-center gap-3 text-xs">
            <span className="text-ink-300">
              {user?.name} · <span className="uppercase tracking-wide text-brand-300">{user?.role}</span>
            </span>
            <button type="button" onClick={() => void signOut()} className="rounded-lg bg-ink-800 px-3 py-1.5 font-semibold hover:bg-ink-700">
              Sign out
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-6 py-6">
        <Outlet />
      </main>
    </div>
  );
}

function RequireAdmin({ children }: { children: ReactElement }) {
  const { session, ready, user } = useAuth();
  if (!ready) return <Spinner label="Checking your credentials…" />;
  if (!session) return <Navigate to="/signin" replace />;
  if (user && !['admin', 'superadmin'].includes(user.role)) {
    return (
      <div className="grid min-h-screen place-items-center p-6">
        <div className="card max-w-md p-6 text-center">
          <h1 className="text-lg font-semibold text-ink-900">Not an admin account</h1>
          <p className="mt-2 text-sm text-ink-600">
            This portal is restricted to platform staff. Sign in with an admin account to continue.
          </p>
        </div>
      </div>
    );
  }
  return children;
}

export default function App() {
  const { session } = useAuth();

  return (
    <Routes>
      <Route path="/signin" element={session ? <Navigate to="/queue" replace /> : <SignInPage />} />
      <Route
        element={
          <RequireAdmin>
            <Shell />
          </RequireAdmin>
        }
      >
        <Route path="/" element={<Navigate to="/queue" replace />} />
        <Route path="/queue" element={<QueuePage />} />
        <Route path="/cases/:id" element={<CaseDetailPage />} />
        <Route path="/config" element={<ConfigPage />} />
        <Route path="/audit" element={<AuditPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/queue" replace />} />
    </Routes>
  );
}
