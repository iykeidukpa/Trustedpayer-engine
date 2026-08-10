import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, isSessionRejected, readSession, writeSession, type StoredSession } from './api';

interface AuthState {
  session: StoredSession | null;
  user: StoredSession['user'] | null;
  ready: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (input: { name: string; email: string; password: string; role: 'buyer' | 'seller' }) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<StoredSession | null>(() => readSession());
  const [ready, setReady] = useState(false);

  // Validate the stored token once on boot: an expired token should land the user on sign-in
  // rather than on a dashboard that fails every request.
  useEffect(() => {
    let cancelled = false;
    if (!session) {
      setReady(true);
      return;
    }
    api.auth
      .me()
      .then((res) => {
        if (cancelled) return;
        const next = { ...session, user: res.user as StoredSession['user'] };
        writeSession(next);
        setSession(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Only a rejected token ends the session. A network drop or a 5xx says nothing about the
        // token, and clearing it there would sign the admin out on every transient blip.
        if (!isSessionRejected(err)) {
          console.warn('Session check failed; keeping the stored session.', err);
          return;
        }
        writeSession(null);
        setSession(null);
      })
      .finally(() => !cancelled && setReady(true));
    return () => {
      cancelled = true;
    };
    // Runs once on mount by design; later changes come from signIn/signOut.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const adopt = useCallback((next: StoredSession) => {
    writeSession(next);
    setSession(next);
  }, []);

  const signIn = useCallback(
    async (email: string, password: string) => {
      const res = await api.auth.login({ email, password });
      adopt(res as unknown as StoredSession);
    },
    [adopt],
  );

  const signUp = useCallback(
    async (input: { name: string; email: string; password: string; role: 'buyer' | 'seller' }) => {
      const res = await api.auth.register(input);
      adopt(res as unknown as StoredSession);
    },
    [adopt],
  );

  const signOut = useCallback(async () => {
    try {
      const res = await api.auth.logout();
      // The server reports when it could not revoke the refresh token: the local session is gone
      // either way, but a still-valid token must not be reported as a clean sign-out.
      if (res?.revoked === false) {
        console.warn('Sign-out completed locally, but the server could not revoke the refresh token.');
      }
    } catch (err) {
      // The local session is cleared regardless so the admin is not trapped in the app.
      console.warn('Sign-out request failed; clearing the local session anyway.', err);
    }
    writeSession(null);
    setSession(null);
  }, []);

  const value = useMemo<AuthState>(
    () => ({ session, user: session?.user ?? null, ready, signIn, signUp, signOut }),
    [session, ready, signIn, signUp, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
