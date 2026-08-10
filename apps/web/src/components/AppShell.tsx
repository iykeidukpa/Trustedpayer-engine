import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { initials } from '../lib/format';
import { useRealtime } from '../lib/realtime';

const NAV = [
  { to: '/disputes', label: 'Disputes', icon: 'M4 6h16M4 12h16M4 18h10' },
  { to: '/wallet', label: 'Wallet', icon: 'M3 8h18v10a2 2 0 01-2 2H5a2 2 0 01-2-2V8zm0 0l2-4h14l2 4M16 13h2' },
  { to: '/notifications', label: 'Alerts', icon: 'M12 4a5 5 0 015 5v3l1.5 3h-13L7 12V9a5 5 0 015-5zm-2 14a2 2 0 004 0' },
];

function Icon({ path, className }: { path: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className={className} aria-hidden="true">
      <path d={path} />
    </svg>
  );
}

export function AppShell() {
  const { user, signOut } = useAuth();
  const { connected } = useRealtime();
  const navigate = useNavigate();

  const { data: notifications } = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api.platform.notifications(),
    refetchInterval: 60_000,
  });
  const unread = (notifications ?? []).filter((n) => !n.readAt).length;

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-3xl flex-col bg-ink-50">
      <header className="sticky top-0 z-30 border-b border-ink-200 bg-white/90 backdrop-blur">
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <button type="button" onClick={() => navigate('/disputes')} className="flex items-center gap-2 text-left">
            <span className="grid h-8 w-8 place-items-center rounded-lg bg-brand-700 text-sm font-bold text-white">TP</span>
            <span>
              <span className="block text-sm font-semibold leading-tight text-ink-900">TrustedPayer</span>
              <span className="block text-[11px] leading-tight text-ink-500">Dispute Resolution</span>
            </span>
          </button>

          <div className="flex items-center gap-3">
            <span
              title={connected ? 'Live updates connected' : 'Reconnecting…'}
              className={clsx('h-2 w-2 rounded-full', connected ? 'bg-brand-500' : 'bg-warn-400 animate-pulse')}
            />
            <div className="flex items-center gap-2">
              <span className="grid h-8 w-8 place-items-center rounded-full bg-ink-200 text-xs font-semibold text-ink-700">
                {initials(user?.name ?? '?')}
              </span>
              <button type="button" onClick={() => void signOut()} className="text-xs font-semibold text-ink-500 hover:text-ink-800">
                Sign out
              </button>
            </div>
          </div>
        </div>
      </header>

      <main className="flex-1 px-4 py-4 pb-24 sm:pb-6">
        <Outlet />
      </main>

      <nav className="fixed inset-x-0 bottom-0 z-30 border-t border-ink-200 bg-white/95 backdrop-blur sm:hidden">
        <div className="mx-auto flex max-w-3xl">
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) =>
                clsx(
                  'relative flex flex-1 flex-col items-center gap-1 py-2.5 text-[11px] font-medium',
                  isActive ? 'text-brand-700' : 'text-ink-500',
                )
              }
            >
              <Icon path={item.icon} className="h-5 w-5" />
              {item.label}
              {item.to === '/notifications' && unread > 0 && (
                <span className="absolute right-[28%] top-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-alert-500 px-1 text-[10px] font-bold text-white">
                  {unread}
                </span>
              )}
            </NavLink>
          ))}
        </div>
        <div className="h-[env(safe-area-inset-bottom)]" />
      </nav>

      <nav className="hidden border-t border-ink-200 bg-white px-4 py-3 sm:flex sm:gap-2">
        {NAV.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            className={({ isActive }) =>
              clsx('rounded-lg px-3 py-1.5 text-sm font-medium', isActive ? 'bg-brand-50 text-brand-800' : 'text-ink-600 hover:bg-ink-100')
            }
          >
            {item.label}
            {item.to === '/notifications' && unread > 0 && (
              <span className="ml-2 rounded-full bg-alert-500 px-1.5 text-[10px] font-bold text-white">{unread}</span>
            )}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}
