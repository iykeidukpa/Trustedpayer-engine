/**
 * Pure helpers shared by the server and every client.
 *
 * Nothing here may touch the DOM, `localStorage`, `process.env` or the network — the module is
 * imported by the Fastify server, the React apps, the Expo app and the embeddable widget.
 */

// ── Time ─────────────────────────────────────────────────────────────────────

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export const hours = (n: number): number => n * HOUR_MS;
export const days = (n: number): number => n * DAY_MS;

/** Absolute deadline `n` hours from `from`. */
export const deadlineIn = (n: number, from: Date = new Date()): Date =>
  new Date(from.getTime() + hours(n));

export const isPast = (d: Date | string | null | undefined, at: Date = new Date()): boolean =>
  !!d && new Date(d).getTime() <= at.getTime();

export const msUntil = (d: Date | string | null | undefined, at: Date = new Date()): number =>
  d ? new Date(d).getTime() - at.getTime() : 0;

export const hoursUntil = (d: Date | string | null | undefined, at: Date = new Date()): number =>
  msUntil(d, at) / HOUR_MS;

/** `12:04:59` style countdown; clamps at zero. Mirrors the v220 `.live-timer` renderer. */
export function countdown(target: Date | string | null | undefined, at: Date = new Date()): string {
  const ms = Math.max(0, msUntil(target, at));
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

/** Human phrase used in notices: `2d 4h`, `4h 12m`, `9m`, `expired`. */
export function humanRemaining(target: Date | string | null | undefined, at: Date = new Date()): string {
  const ms = msUntil(target, at);
  if (ms <= 0) return 'expired';
  const d = Math.floor(ms / DAY_MS);
  const h = Math.floor((ms % DAY_MS) / HOUR_MS);
  const m = Math.floor((ms % HOUR_MS) / 60_000);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

const DT = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'UTC',
});

/** `09 Aug 2026, 14:05 UTC` — the v220 `fmtDT`, pinned to UTC so server and client agree. */
export const fmtDT = (d: Date | string | null | undefined): string =>
  d ? `${DT.format(new Date(d))} UTC` : '—';

const T = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'UTC',
});

/** `14:05` — the v220 `fmtT`. */
export const fmtT = (d: Date | string | null | undefined): string => (d ? T.format(new Date(d)) : '—');

/** ISO-8601 with millisecond precision, used in dossier stamps and audit payloads. */
export const iso = (d: Date | string | number = new Date()): string => new Date(d).toISOString();

/** `2026-08-09 22:14:07 UTC` — the dossier certification stamp format. */
export const utcStamp = (d: Date | string = new Date()): string =>
  new Date(d).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');

// ── Identifiers ──────────────────────────────────────────────────────────────

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32, no I/L/O/U

/**
 * Short, human-quotable, collision-resistant id (`DSP-7K2M9QF4`).
 * Uses `crypto.getRandomValues` where available and falls back to `Math.random` only in
 * environments that expose neither (never the server).
 */
export function shortId(prefix = '', length = 8): string {
  const bytes = new Uint8Array(length);
  const g = globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } };
  if (g.crypto?.getRandomValues) g.crypto.getRandomValues(bytes);
  else for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i]! % ALPHABET.length];
  return prefix ? `${prefix}${out}` : out;
}

export const disputeRef = (): string => `DSP-${shortId('', 8)}`;
export const evidenceRef = (): string => `EV-${shortId('', 10)}`;
export const dossierRef = (): string => `DOS-${shortId('', 10)}`;
export const transmissionRef = (): string => `TP-${shortId('', 10)}`;
export const supplementalRef = (): string => `SUP-${shortId('', 6)}`;

// ── Text ─────────────────────────────────────────────────────────────────────

/**
 * Collapse whitespace and strip control characters. Applied to every stored free-text field —
 * XSS defence is React escaping plus this, never HTML string building (source defect #17).
 */
export function cleanText(input: string | null | undefined, maxLength = 5000): string {
  if (input == null) return '';
  return String(input)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, maxLength);
}

/** Length check against the trimmed value, the way every v220 validator meant to work. */
export const minLength = (v: string | null | undefined, n: number): boolean =>
  cleanText(v).length >= n;

/** `report-2026.PDF` → `report-2026.pdf`, stripped of path separators and traversal. */
export function safeFileName(name: string): string {
  const base = String(name).split(/[\\/]/).pop() ?? 'file';
  return base.replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').slice(0, 180) || 'file';
}

/** `1.4 MB` */
export function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const v = bytes / 1024 ** i;
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}

/** Join file names for a chat/system line: `a.pdf, b.png and 2 more`. */
export function listNames(names: readonly string[], max = 3): string {
  if (names.length === 0) return 'no files';
  if (names.length <= max) return names.join(', ');
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

export const titleCase = (s: string): string =>
  s.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** `awaiting_buyer_dispatch` → `Awaiting Buyer Dispatch` for badges. */
export const statusLabel = (s: string | null | undefined): string => (s ? titleCase(s) : '—');

// ── Collections ──────────────────────────────────────────────────────────────

export const byId = <T extends { id: string }>(rows: readonly T[]): Record<string, T> =>
  Object.fromEntries(rows.map((r) => [r.id, r]));

export const uniq = <T>(rows: readonly T[]): T[] => [...new Set(rows)];

export function groupBy<T, K extends string>(rows: readonly T[], key: (row: T) => K): Record<K, T[]> {
  const out = {} as Record<K, T[]>;
  for (const row of rows) (out[key(row)] ??= []).push(row);
  return out;
}

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** Deep-freeze used on the blueprint dictionaries so no caller can mutate shared constants. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

// ── Concurrency helpers ──────────────────────────────────────────────────────

/** Exponential backoff with full jitter, used by the webhook dispatcher and the job runner. */
export function backoffMs(attempt: number, baseMs = 1000, capMs = 6 * HOUR_MS): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(exp / 2 + Math.random() * (exp / 2));
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
