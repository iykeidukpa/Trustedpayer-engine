/**
 * Webhook signature verification for integrators.
 *
 * The engine signs `${timestamp}.${rawBody}` with HMAC-SHA256 and sends
 * `x-trustedpayer-signature: t=<unix>,v1=<hex>`. Verify against the *raw* body: re-serialising
 * the JSON will change the bytes and the signature will not match.
 */

export interface VerifyOptions {
  /** Raw request body exactly as received. */
  payload: string;
  /** Value of the `x-trustedpayer-signature` header. */
  header: string;
  /** Subscription secret shown once at creation time. */
  secret: string;
  /** Replay window in seconds. Default 300. */
  toleranceSeconds?: number;
}

function parseHeader(header: string): { timestamp: number; signature: string } | null {
  const parts = Object.fromEntries(
    header
      .split(',')
      .map((p) => p.trim().split('='))
      .filter((kv): kv is [string, string] => kv.length === 2),
  );
  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp) || !parts.v1) return null;
  return { timestamp, signature: parts.v1 };
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const subtle = (globalThis.crypto as Crypto | undefined)?.subtle;
  if (subtle) {
    const enc = new TextEncoder();
    const key = await subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await subtle.sign('HMAC', key, enc.encode(message));
    return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  const { createHmac } = await import('node:crypto');
  return createHmac('sha256', secret).update(message).digest('hex');
}

/** Constant-time comparison so a mismatch does not leak its position through timing. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyWebhookSignature(opts: VerifyOptions): Promise<boolean> {
  const parsed = parseHeader(opts.header);
  if (!parsed) return false;

  const tolerance = opts.toleranceSeconds ?? 300;
  const age = Math.abs(Math.floor(Date.now() / 1000) - parsed.timestamp);
  if (age > tolerance) return false;

  const expected = await hmacHex(opts.secret, `${parsed.timestamp}.${opts.payload}`);
  return timingSafeEqual(expected, parsed.signature);
}

export interface WebhookEnvelope<T = unknown> {
  id: string;
  event: string;
  createdAt: string;
  data: T;
}

/** Verifies and parses in one step; throws when the signature is invalid or stale. */
export async function constructWebhookEvent<T = unknown>(opts: VerifyOptions): Promise<WebhookEnvelope<T>> {
  if (!(await verifyWebhookSignature(opts))) {
    throw new Error('Invalid or expired webhook signature');
  }
  return JSON.parse(opts.payload) as WebhookEnvelope<T>;
}
