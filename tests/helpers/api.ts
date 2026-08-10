/**
 * Thin fetch wrapper for Part 10 API regressions against a live server.
 */
export const API = process.env.PLAYWRIGHT_API_URL ?? 'http://localhost:4000';
export const WEB = process.env.PLAYWRIGHT_WEB_URL ?? 'http://localhost:5173';
export const PASSWORD = process.env.SEED_PASSWORD ?? 'Password123!';

export interface Session {
  accessToken: string;
  refreshToken: string;
  user: { id: string; name: string; email: string; role: string };
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public body: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function api<T = unknown>(
  path: string,
  opts: {
    method?: string;
    token?: string;
    body?: unknown;
    form?: FormData;
    headers?: Record<string, string>;
    /** Internal: remaining transient retries (Neon blips / pooler resets). */
    _retries?: number;
    /** Stable across retries so mutating POSTs do not double-apply. */
    _idempotencyKey?: string;
  } = {},
): Promise<{ status: number; body: T }> {
  const retries = opts._retries ?? 3;
  const method = opts.method ?? 'GET';
  const idempotencyKey =
    opts._idempotencyKey ??
    (method !== 'GET' ? `test_${Date.now()}_${Math.random().toString(36).slice(2, 10)}` : undefined);
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined && !opts.form) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;

  let res: Response;
  try {
    res = await fetch(`${API}/api/v1${path}`, {
      method,
      headers,
      // FormData can only be consumed once — never reuse across retries.
      body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    });
  } catch (err) {
    if (retries > 0 && !opts.form) {
      await new Promise((r) => setTimeout(r, 1_500));
      return api(path, { ...opts, _retries: retries - 1, _idempotencyKey: idempotencyKey });
    }
    throw err;
  }

  const text = await res.text();
  let body: T;
  try {
    body = text ? (JSON.parse(text) as T) : (undefined as T);
  } catch {
    body = text as unknown as T;
  }

  // Retry only safe/transient statuses. Never retry 500 on mutations — the write may have
  // already committed (that caused "That record already exists" under parallel suite load).
  const retryable =
    res.status === 429 ||
    res.status === 502 ||
    res.status === 503 ||
    (res.status === 500 && method === 'GET');
  if (retryable && retries > 0 && !opts.form) {
    await new Promise((r) => setTimeout(r, res.status === 429 ? 2_000 : 1_500));
    return api(path, { ...opts, _retries: retries - 1, _idempotencyKey: idempotencyKey });
  }

  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string } })?.error;
    throw new ApiError(res.status, err?.code ?? 'UNKNOWN', err?.message ?? `HTTP ${res.status}`, body);
  }
  return { status: res.status, body };
}

/** Rotate access token via refresh; used when a long suite outlives ACCESS_TOKEN_TTL. */
export async function refreshSession(session: Session): Promise<Session> {
  const { body } = await api<Session>('/auth/refresh', {
    method: 'POST',
    body: { refreshToken: session.refreshToken },
    _retries: 1,
  });
  session.accessToken = body.accessToken;
  session.refreshToken = body.refreshToken;
  session.user = body.user;
  return session;
}

/** Like `api` but returns the error envelope instead of throwing. */
export async function apiFail(
  path: string,
  opts: { method?: string; token?: string; body?: unknown; form?: FormData } = {},
): Promise<{ status: number; code: string; message: string; body: unknown }> {
  try {
    const res = await api(path, opts);
    return { status: res.status, code: 'UNEXPECTED_SUCCESS', message: 'expected failure', body: res.body };
  } catch (e) {
    if (e instanceof ApiError) {
      return { status: e.status, code: e.code, message: e.message, body: e.body };
    }
    throw e;
  }
}

export async function login(email: string, password = PASSWORD): Promise<Session> {
  const { body } = await api<Session>('/auth/login', { method: 'POST', body: { email, password } });
  return body;
}

export const accounts = {
  buyer: 'buyer@trustedpayer.test',
  seller: 'seller@trustedpayer.test',
  buyer2: 'buyer2@trustedpayer.test',
  seller2: 'seller2@trustedpayer.test',
  admin: 'admin@trustedpayer.test',
};

/** Tiny PNG used as multipart evidence / proof. */
export function tinyPng(name = 'evidence.png'): File {
  // 1×1 PNG
  const bytes = Uint8Array.from(
    atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    ),
    (c) => c.charCodeAt(0),
  );
  return new File([bytes], name, { type: 'image/png' });
}

export function evidenceForm(files: File[], category = 'Photo Evidence'): FormData {
  const form = new FormData();
  for (const f of files) form.append('files', f);
  form.append('category', category);
  return form;
}
