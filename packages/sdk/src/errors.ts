import type { ErrorCode } from '@trustedpayer/shared';

/**
 * Every non-2xx response becomes one of these, so callers can branch on `code` rather than
 * parsing messages. `retryable` marks the failures worth attempting again unchanged.
 */
export class TrustedPayerError extends Error {
  readonly code: ErrorCode | 'NETWORK_ERROR' | 'UNKNOWN';
  readonly status: number;
  readonly details?: unknown;
  readonly requestId?: string;

  constructor(init: {
    code: ErrorCode | 'NETWORK_ERROR' | 'UNKNOWN';
    message: string;
    status: number;
    details?: unknown;
    requestId?: string;
  }) {
    super(init.message);
    this.name = 'TrustedPayerError';
    this.code = init.code;
    this.status = init.status;
    this.details = init.details;
    this.requestId = init.requestId;
  }

  get retryable(): boolean {
    return this.status === 429 || this.status >= 500 || this.code === 'NETWORK_ERROR';
  }

  /** A stale read: refetch the dispute and replay the action against the new version. */
  get isVersionConflict(): boolean {
    return this.code === 'VERSION_CONFLICT';
  }
}
