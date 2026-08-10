import { createClient, TrustedPayerError } from '@trustedpayer/sdk';

// Distinct from the buyer/seller app's key so an admin session on the same host is never
// confused with a party session.
const STORAGE_KEY = 'tp.admin.session';

export interface StoredSession {
  accessToken: string;
  refreshToken: string;
  user: { id: string; name: string; email: string; role: string };
}

export function readSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as StoredSession) : null;
  } catch {
    return null;
  }
}

export function writeSession(session: StoredSession | null): void {
  if (session) localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  else localStorage.removeItem(STORAGE_KEY);
}

/**
 * One client for the whole app. The token is read lazily on each request so a refresh or a
 * sign-out takes effect immediately without rebuilding the client.
 */
export const api = createClient({
  baseUrl: import.meta.env.VITE_API_URL ?? window.location.origin,
  token: () => readSession()?.accessToken,
  credentials: 'include',
});

/** Turns any thrown value into a sentence worth showing a user. */
export function errorMessage(err: unknown): string {
  if (err instanceof TrustedPayerError) {
    if (err.code === 'NETWORK_ERROR') return 'Cannot reach the server. Check your connection and try again.';
    return err.message;
  }
  return err instanceof Error ? err.message : 'Something went wrong.';
}

export function errorCode(err: unknown): string | null {
  return err instanceof TrustedPayerError ? err.code : null;
}
