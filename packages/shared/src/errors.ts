/**
 * Machine-readable error catalogue. Every API failure returns
 * `{ error: { code, message, details? } }` with a code from this table.
 */

export const ERROR_CODES = {
  // Auth / access
  UNAUTHENTICATED: { status: 401, message: 'Authentication required.' },
  INVALID_CREDENTIALS: { status: 401, message: 'Email or password is incorrect.' },
  TOKEN_EXPIRED: { status: 401, message: 'Your session has expired. Sign in again.' },
  FORBIDDEN: { status: 403, message: 'You do not have permission to perform this action.' },
  NOT_A_PARTY: { status: 403, message: 'You are not a party to this dispute.' },
  ADMIN_ONLY: { status: 403, message: 'Admin only.' },
  NOT_REQUESTING_PARTY: {
    status: 403,
    message:
      'Forbidden: dossier compilation & transmission is reserved for the requesting party or an admin. You can only submit your own evidence.',
  },
  NOT_CONDITION_OWNER: { status: 403, message: 'Only the assigned party can submit proof for this condition.' },
  NOT_COUNTERPARTY: { status: 403, message: 'Only the counterparty can review this fulfilment.' },
  TIER3_LOCKED: {
    status: 403,
    message: 'Tier 3 lock active: chat, proposals and revisions are frozen. Only evidence uploads are permitted.',
  },
  SANDBOX_ONLY: { status: 403, message: 'This endpoint is available in sandbox mode only.' },
  API_KEY_SCOPE: { status: 403, message: 'Your API key does not carry the required scope.' },

  // Not found
  NOT_FOUND: { status: 404, message: 'Resource not found.' },
  DISPUTE_NOT_FOUND: { status: 404, message: 'Dispute not found.' },
  TRANSACTION_NOT_FOUND: { status: 404, message: 'Transaction not found.' },
  CONDITION_NOT_FOUND: { status: 404, message: 'Condition not found.' },
  FILE_NOT_FOUND: { status: 404, message: 'File not found.' },
  ARBITRATION_NOT_FOUND: { status: 404, message: 'No arbitration record for this dispute.' },

  // Validation
  VALIDATION_FAILED: { status: 422, message: 'Request validation failed.' },
  ALLOCATION_MISMATCH: { status: 422, message: 'Buyer + Seller allocation must equal the escrow amount.' },
  FEE_SPLIT_MISMATCH: { status: 422, message: 'Filing-fee bearer split (buyer + seller) must equal the fee exactly.' },
  FEE_ALLOCATION_MISMATCH: { status: 422, message: 'Fee allocation (buyer + seller) must equal the total exactly.' },
  CONFIRMATION_PHRASE_REQUIRED: { status: 422, message: 'Type CONFIRM exactly to proceed.' },
  ACKNOWLEDGEMENT_REQUIRED: { status: 422, message: 'You must tick the acknowledgement before confirming.' },
  GUARDRAIL_REQUIRED: { status: 422, message: 'Please tick the guardrail confirmation before attaching a condition.' },
  RESOLUTION_TYPE_REQUIRED: {
    status: 422,
    message: 'Select the adjudicated resolution type before submitting — an empty/default ruling is not allowed.',
  },
  RULING_DOCUMENT_REQUIRED: { status: 422, message: 'Upload the official ruling document first.' },
  PROOF_REQUIRED: { status: 422, message: 'Attach at least one proof file or add a note.' },
  FILE_TOO_LARGE: { status: 413, message: 'File exceeds the maximum permitted size.' },
  TOO_MANY_FILES: { status: 422, message: 'Too many files in a single upload.' },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, message: 'This file type is not permitted.' },

  // Conflicts / state machine
  INVALID_STATUS_TRANSITION: { status: 409, message: 'That action is not legal from the current status.' },
  VERSION_CONFLICT: { status: 409, message: 'The dispute changed since you loaded it. Reload and retry.' },
  EVIDENCE_WINDOW_ACTIVE: {
    status: 409,
    message:
      'Transmission is locked while the responding party still has time to submit evidence. It unlocks when they submit or the SLA expires.',
  },
  EVIDENCE_WINDOW_EXPIRED: {
    status: 409,
    message: 'Your evidence window has expired — arbitration is proceeding without it.',
  },
  EVIDENCE_INCOMPLETE: {
    status: 409,
    message:
      'Transmission is locked until both parties have submitted evidence or the responding party\u2019s evidence window expires.',
  },
  VAULT_SEALED: { status: 409, message: 'The vault is sealed — evidence can only be removed before transmission.' },
  DOSSIER_NOT_REMOVABLE: { status: 409, message: 'Platform dossiers cannot be removed.' },
  ALREADY_ACCEPTED: {
    status: 409,
    message: 'You already accepted this proposal — waiting for the other party. It finalizes automatically once they accept.',
  },
  ALREADY_ESCALATED: { status: 409, message: 'Already escalated to Tier 3 — the case is frozen in arbitration.' },
  ALREADY_RESOLVED: { status: 409, message: 'Cannot act on a resolved or closed dispute.' },
  FEE_ALREADY_PAID: { status: 409, message: 'Fee already deposited.' },
  FEE_UNPAID: { status: 409, message: 'The filing fee must be paid before this action.' },
  AWARD_ALREADY_ISSUED: { status: 409, message: 'Ruling already delivered — proceed via the disbursement step.' },
  CONDITIONS_OUTSTANDING: {
    status: 409,
    message: 'Conditions remain unfulfilled. Verify them or execute the breach default.',
  },
  COOLING_OFF_ACTIVE: { status: 409, message: 'The cooling-off window has not elapsed yet.' },
  QUOTA_EXHAUSTED: {
    status: 409,
    message: 'Proposal quota exhausted. Accept the current terms or escalate.',
  },
  PROPOSAL_PENDING: {
    status: 409,
    message:
      'You already have a proposal awaiting a response. It must be accepted, declined, withdrawn or rejected before you can table a new one.',
  },
  RESOLUTION_TYPE_LOCKED: {
    status: 409,
    message:
      'Forbidden: the active resolution cannot be switched mid-fulfilment. Resolution type changes are an admin decision.',
  },
  INTERNAL_ARBITRATION_THRESHOLD: {
    status: 409,
    message: 'Internal arbitration is only available for disputes below the routing threshold. Select an external provider.',
  },
  INSUFFICIENT_FUNDS: {
    status: 409,
    message: 'Insufficient unlocked balance. Top up your wallet to proceed.',
  },
  DUPLICATE_IDEMPOTENCY_KEY: {
    status: 409,
    message: 'This idempotency key was used with a different request body.',
  },
  RETURN_STATUS_REGRESSION: { status: 409, message: 'A stale update cannot regress the return status.' },

  // Rate limits / server
  RATE_LIMITED: { status: 429, message: 'Too many requests. Slow down and try again.' },
  STORAGE_WRITE_FAILED: {
    status: 507,
    message: 'The file could not be stored. Nothing was saved — retry or contact support.',
  },
  INTERNAL_ERROR: { status: 500, message: 'Something went wrong on our side.' },
  NOT_IMPLEMENTED: { status: 501, message: 'Not implemented.' },
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export interface ApiErrorBody {
  error: {
    code: ErrorCode | string;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode | string;
  readonly details?: unknown;

  constructor(code: ErrorCode, details?: unknown, messageOverride?: string) {
    const def = ERROR_CODES[code];
    super(messageOverride ?? def.message);
    this.name = 'AppError';
    this.code = code;
    this.status = def.status;
    this.details = details;
  }

  toBody(requestId?: string): ApiErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details !== undefined ? { details: this.details } : {}),
        ...(requestId ? { requestId } : {}),
      },
    };
  }
}

export const isAppError = (e: unknown): e is AppError =>
  e instanceof AppError || (typeof e === 'object' && e !== null && (e as AppError).name === 'AppError');
