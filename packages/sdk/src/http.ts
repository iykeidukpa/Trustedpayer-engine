import { TrustedPayerError } from './errors.js';

export interface ClientOptions {
  /** Origin of the API, with or without the `/api/v1` suffix. */
  baseUrl: string;
  /** Bearer token for user sessions. May be a getter so rotation is picked up automatically. */
  token?: string | (() => string | null | undefined);
  /** Integrator key for the sandbox surface. */
  apiKey?: string;
  /** Send cookies (browser session auth). */
  credentials?: RequestCredentials;
  /** Retries for transient failures (429 / 5xx / network). Default 2. */
  maxRetries?: number;
  fetch?: typeof fetch;
  onUnauthorized?: () => void | Promise<void>;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  /** Replay protection for mutations. Generated automatically for writes when omitted. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** Return the raw Response instead of parsed JSON (file downloads). */
  raw?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const randomKey = () =>
  `idem_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

export class HttpClient {
  private readonly base: string;
  private readonly opts: ClientOptions;
  private readonly doFetch: typeof fetch;

  constructor(opts: ClientOptions) {
    const trimmed = opts.baseUrl.replace(/\/+$/, '');
    this.base = trimmed.endsWith('/api/v1') ? trimmed : `${trimmed}/api/v1`;
    this.opts = opts;
    this.doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
    if (!this.doFetch) throw new Error('No fetch implementation available; pass one via options.');
  }

  get origin(): string {
    return this.base.replace(/\/api\/v1$/, '');
  }

  private token(): string | undefined {
    const t = typeof this.opts.token === 'function' ? this.opts.token() : this.opts.token;
    return t ?? undefined;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const method = options.method ?? 'GET';
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }

    const headers: Record<string, string> = { accept: 'application/json' };
    const token = this.token();
    if (token) headers.authorization = `Bearer ${token}`;
    if (this.opts.apiKey) headers['x-api-key'] = this.opts.apiKey;

    const isForm = typeof FormData !== 'undefined' && options.body instanceof FormData;
    if (options.body !== undefined && !isForm) headers['content-type'] = 'application/json';
    if (method !== 'GET') headers['idempotency-key'] = options.idempotencyKey ?? randomKey();

    const maxRetries = this.opts.maxRetries ?? 2;
    let lastError: TrustedPayerError | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let res: Response;
      try {
        res = await this.doFetch(url.toString(), {
          method,
          headers,
          credentials: this.opts.credentials,
          signal: options.signal,
          body: options.body === undefined ? undefined : isForm ? (options.body as FormData) : JSON.stringify(options.body),
        });
      } catch (err) {
        lastError = new TrustedPayerError({
          code: 'NETWORK_ERROR',
          message: (err as Error).message || 'Network request failed',
          status: 0,
        });
        if (attempt < maxRetries) {
          await sleep(2 ** attempt * 250);
          continue;
        }
        throw lastError;
      }

      if (res.status === 401) {
        try {
          await this.opts.onUnauthorized?.();
        } catch {
          // The caller's sign-out hook must not replace the 401 the caller is waiting for.
        }
      }

      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        const envelope = (payload as { error?: { code?: string; message?: string; details?: unknown; requestId?: string } } | null)?.error;
        lastError = new TrustedPayerError({
          code: (envelope?.code as never) ?? 'UNKNOWN',
          message: envelope?.message ?? `Request failed with status ${res.status}`,
          status: res.status,
          details: envelope?.details,
          requestId: envelope?.requestId,
        });
        // Retrying a mutation is safe: the idempotency key is stable across attempts.
        if (lastError.retryable && attempt < maxRetries) {
          await sleep(2 ** attempt * 250);
          continue;
        }
        throw lastError;
      }

      if (options.raw) return res as unknown as T;
      if (res.status === 204) return undefined as T;
      const text = await res.text();
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch (err) {
        // A 2xx body that is not JSON usually means a proxy or error page answered instead of the
        // API. Surface it as a TrustedPayerError so callers can branch on `code` as they do for
        // every other failure, rather than catching a bare SyntaxError.
        throw new TrustedPayerError({
          code: 'UNKNOWN',
          message: `Malformed JSON in response: ${(err as Error).message}`,
          status: res.status,
          details: { body: text.slice(0, 500) },
        });
      }
    }

    throw lastError ?? new TrustedPayerError({ code: 'UNKNOWN', message: 'Request failed', status: 0 });
  }
}
