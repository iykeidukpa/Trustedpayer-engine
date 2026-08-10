import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';

const DEMO = [
  { label: 'Buyer', email: 'buyer@trustedpayer.test' },
  { label: 'Seller', email: 'seller@trustedpayer.test' },
  { label: 'Admin', email: 'admin@trustedpayer.test' },
];

export function SignInPage() {
  const { signIn } = useAuth();
  const navigate = useNavigate();
  const location = useLocation() as { state?: { from?: string } };
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(email.trim(), password);
      navigate(location.state?.from ?? '/disputes', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col justify-center bg-ink-50 px-4 py-10">
      <div className="mx-auto w-full max-w-sm">
        <div className="mb-8 text-center">
          <span className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-2xl bg-brand-700 text-lg font-bold text-white">TP</span>
          <h1 className="text-2xl font-semibold text-ink-900">Welcome back</h1>
          <p className="mt-1 text-sm text-ink-500">Sign in to manage your disputes.</p>
        </div>

        <form onSubmit={submit} className="card space-y-4 p-5">
          <div>
            <label className="label" htmlFor="email">
              Email
            </label>
            <input
              id="email"
              type="email"
              autoComplete="email"
              required
              className="input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
            />
          </div>

          <div>
            <label className="label" htmlFor="password">
              Password
            </label>
            <input
              id="password"
              type="password"
              autoComplete="current-password"
              required
              className="input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />
          </div>

          {error && <p className="rounded-lg bg-alert-500/10 px-3 py-2 text-sm text-alert-600">{error}</p>}

          <button type="submit" className="btn-primary w-full" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>

          <p className="text-center text-sm text-ink-500">
            No account?{' '}
            <Link to="/signup" className="font-semibold text-brand-700 hover:underline">
              Create one
            </Link>
          </p>
        </form>

        <div className="mt-6 rounded-2xl border border-dashed border-ink-200 p-4">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-500">Demo accounts</p>
          <div className="flex flex-wrap gap-2">
            {DEMO.map((d) => (
              <button
                key={d.email}
                type="button"
                className="btn-secondary px-3 py-1.5 text-xs"
                onClick={() => {
                  setEmail(d.email);
                  setPassword('Password123!');
                }}
              >
                {d.label}
              </button>
            ))}
          </div>
          <p className="hint">Password for all demo accounts: Password123!</p>
        </div>
      </div>
    </div>
  );
}
