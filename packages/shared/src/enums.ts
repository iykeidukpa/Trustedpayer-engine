/**
 * Domain enums, transcribed from the v220 source.
 * Values are the on-the-wire contract: renaming one is a breaking API change.
 */

export const ROLES = ['buyer', 'seller', 'admin', 'superadmin', 'integrator'] as const;
export type Role = (typeof ROLES)[number];

/** The two roles that can be a party to a dispute. */
export const PARTY_ROLES = ['buyer', 'seller'] as const;
export type PartyRole = (typeof PARTY_ROLES)[number];

export const isPartyRole = (v: unknown): v is PartyRole =>
  v === 'buyer' || v === 'seller';

export const isAdminRole = (v: unknown): v is 'admin' | 'superadmin' =>
  v === 'admin' || v === 'superadmin';

/** The opposite party. */
export const counterpartyOf = (r: PartyRole): PartyRole =>
  r === 'buyer' ? 'seller' : 'buyer';

// ── Dispute ──────────────────────────────────────────────────────────────────

export const DISPUTE_STATUSES = [
  'active',   // Tier 1 negotiation open
  'pending',  // awaiting admin (T2) or arbitration (T3) action
  'accepted', // agreement reached, conditions outstanding
  'resolved', // settled and disbursed
  'closed',   // archived
  'rejected', // claim rejected
] as const;
export type DisputeStatus = (typeof DISPUTE_STATUSES)[number];

export const TIERS = [1, 2, 3] as const;
export type Tier = (typeof TIERS)[number];

/** `reason` options on the Open Dispute form (source line 218). */
export const DISPUTE_REASONS = [
  'Damaged Product',
  'Wrong Item Sent',
  'Service Not Delivered',
  'Quality Dispute',
  'Non-Delivery',
  'Other',
] as const;
export type DisputeReason = (typeof DISPUTE_REASONS)[number];

// ── Resolution types ─────────────────────────────────────────────────────────

export const RESOLUTION_TYPES = [
  'cancellation',
  'revision',
  'replacement',
  'discount_refund',
] as const;
export type ResolutionType = (typeof RESOLUTION_TYPES)[number];

export interface ResolutionTypeDef {
  id: ResolutionType;
  label: string;
  /** Work types carry follow-up conditions; `discount_refund` settles immediately. */
  hasConditions: boolean;
  defaultTurnaroundDays: number;
  description: string;
}

/** Source line 219–224. */
export const RESOLUTION_TYPE_DEFS: readonly ResolutionTypeDef[] = [
  {
    id: 'cancellation',
    label: 'Cancellation & Return',
    hasConditions: true,
    defaultTurnaroundDays: 5,
    description: 'Order cancellation with item return and condition validation',
  },
  {
    id: 'revision',
    label: 'Work Revision',
    hasConditions: true,
    defaultTurnaroundDays: 3,
    description: 'Correction of work with proof submission and validation',
  },
  {
    id: 'replacement',
    label: 'Item / Work Replacement',
    hasConditions: true,
    defaultTurnaroundDays: 7,
    description: 'Replacement dispatch with tracking and acceptance',
  },
  {
    id: 'discount_refund',
    label: 'Financial Discount / Refund',
    hasConditions: false,
    defaultTurnaroundDays: 0,
    description: 'Direct financial settlement without logistics or redo',
  },
] as const;

/**
 * Role-specific phrasing (source line 225–228).
 * The source always called `getRoleTypes()` with no argument, so sellers saw buyer wording;
 * the rebuild passes the role (MIGRATION_NOTES #15).
 */
export const ROLE_RESOLUTION_LABELS: Record<PartyRole, Record<ResolutionType, string>> = {
  buyer: {
    discount_refund: 'Financial Discount / Refund',
    revision: 'Request Work Revision',
    replacement: 'Request Replacement',
    cancellation: 'Cancellation & Return',
  },
  seller: {
    discount_refund: 'Financial Discount / Refund',
    revision: 'Propose Work Revision',
    replacement: 'Propose Replacement',
    cancellation: 'Cancellation & Return',
  },
};

export const getTypeLabel = (t: ResolutionType | string | null | undefined): string =>
  RESOLUTION_TYPE_DEFS.find((r) => r.id === t)?.label ?? (t ? String(t) : 'Unknown');

export const isWorkType = (t: ResolutionType | string | null | undefined): boolean =>
  RESOLUTION_TYPE_DEFS.find((r) => r.id === t)?.hasConditions ?? false;

export const isPayoutType = (t: ResolutionType | string | null | undefined): boolean =>
  t === 'discount_refund';

/** Legacy type-id migration (source line 434). */
const LEGACY_TYPE_MAP: Record<string, ResolutionType> = {
  partial_refund: 'discount_refund',
  full_refund: 'discount_refund',
  refund: 'discount_refund',
  revision_request: 'revision',
  replace: 'replacement',
  cancel: 'cancellation',
};
export const migrateTypeId = (t: string): string => LEGACY_TYPE_MAP[t] ?? t;

// ── Proposals ────────────────────────────────────────────────────────────────

export const PROPOSAL_STATUSES = [
  'pending',
  'accepted',
  'declined',
  'rejected',
  'superseded',
  'withdrawn',
] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/**
 * Which negotiation track a proposal belongs to.
 * `work` proposals are single-state (the v220 `activeRevision`); only one may be live per dispute.
 */
export const PROPOSAL_TRACKS = ['tier1', 'work', 'proposed_changes'] as const;
export type ProposalTrack = (typeof PROPOSAL_TRACKS)[number];

/** Work-proposal (`activeRevision`) lifecycle. */
export const WORK_PROPOSAL_STATUSES = [
  'pending_acceptance',
  'counter_proposed',
  'awaiting_return',
  'in_progress',
  'proof_submitted',
  'completed',
  'auto_released',
  'rejected',
  'expired',
  'voided_by_counter',
  'voided_by_admin',
  'superseded_by_mutual',
  'resolved_via_proposal',
] as const;
export type WorkProposalStatus = (typeof WORK_PROPOSAL_STATUSES)[number];

// ── Conditions ───────────────────────────────────────────────────────────────

/** Canonical condition status set (master prompt §5, source 4598–4862). */
export const CONDITION_STATUSES = [
  'pending',
  'pending_prereq',
  'submitted',
  'rejected',
  'admin_review',
  'verified',
  'waived',
  'void',
  'cancelled',
] as const;
export type ConditionStatus = (typeof CONDITION_STATUSES)[number];

/** Statuses that satisfy the escrow release gate. */
export const CONDITION_SATISFIED: readonly ConditionStatus[] = ['verified', 'waived', 'cancelled'];

/** Statuses excluded entirely from the escrow gate and from progress math. */
export const CONDITION_INERT: readonly ConditionStatus[] = ['void'];

/** Statuses a clean slate voids. */
export const CONDITION_SUPERSEDABLE: readonly ConditionStatus[] = [
  'pending',
  'submitted',
  'rejected',
  'pending_prereq',
];

export const CONDITION_TRACK_TYPES = [
  'RETURN_ITEM',
  'DISPATCH_REPLACEMENT',
  'SUBMIT_REVISION',
  'RETURN',
  'WORK',
] as const;
export type ConditionTrackType = (typeof CONDITION_TRACK_TYPES)[number];

export const CONDITION_SOURCES = [
  'admin_original',
  'admin_supplemental',
  'mutual_appended',
  't2_work_track',
  'tier1_carried',
  't3_ruling',
] as const;
export type ConditionSource = (typeof CONDITION_SOURCES)[number];

export const EVIDENCE_TYPES = ['FILE_UPLOAD', 'TRACKING_NUMBER', 'TEXT_PROOF'] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

/** Admin condition-issuance modes. */
export const CONDITION_MODES = ['append', 'amend', 'override'] as const;
export type ConditionMode = (typeof CONDITION_MODES)[number];

// ── Arbitration ──────────────────────────────────────────────────────────────

export const ARBITRATION_MODES = ['internal', 'external'] as const;
export type ArbitrationMode = (typeof ARBITRATION_MODES)[number];

/**
 * Unified Tier-3 lifecycle. The source split this across `arbitration.status` and
 * `arbitration.t3.status`; the rebuild uses one column (MIGRATION_NOTES #A).
 */
export const ARBITRATION_STATUSES = [
  'fee_pending',
  'evidence_gathering',
  'awaiting_supplemental',
  'transmitted',
  'internal_deliberation',
  'ruling_delivered',
  't3_conditional',
  'executed',
  'expired_unpaid',
] as const;
export type ArbitrationStatus = (typeof ARBITRATION_STATUSES)[number];

/**
 * Statuses in which the evidence vault is unsealed for both parties.
 * A monotonic `sealedAt`/`unsealedAt` column backs this so the vault can never re-seal
 * (source defect #6).
 */
export const ARBITRATION_UNSEALED_STATUSES: readonly ArbitrationStatus[] = [
  'transmitted',
  'ruling_delivered',
  't3_conditional',
  'executed',
];

export const EVIDENCE_CATEGORIES = [
  'Contract',
  'Receipt',
  'Inspection Report',
  'Photo Evidence',
  'Expert Opinion',
  'Communication Log',
  'Other',
] as const;
export type EvidenceCategory = (typeof EVIDENCE_CATEGORIES)[number];

/** Categories reserved for platform-generated records (never party evidence, v218). */
export const PLATFORM_DOSSIER_CATEGORY = 'Platform Dossier';

export const AWARD_TYPES = ['internal_ruling', 'external_ruling'] as const;
export type AwardType = (typeof AWARD_TYPES)[number];

export const FALLBACK_RULING_TYPES = ['none', 'full_refund', 'full_release', 'split'] as const;
export type FallbackRulingType = (typeof FALLBACK_RULING_TYPES)[number];

export const FALLBACK_TRIGGER = 'SLA_EXPIRATION_OR_EXPLICIT_REJECTION' as const;

export const SUPPLEMENTAL_STATUSES = ['awaiting', 'partial', 'submitted', 'expired'] as const;
export type SupplementalStatus = (typeof SUPPLEMENTAL_STATUSES)[number];

/** External agency directory (source line 328). `feeRate`/`minFee` were dead data. */
export const ARBITRATION_PROVIDERS = [
  {
    id: 'internal',
    name: 'TrustedPayer Internal Arbitration',
    full: 'TrustedPayer Senior Internal Arbitrator',
    time: '3-5 business days',
    pros: [
      'Reduced filing fee',
      'Senior admin arbitrator — final, unappealable ruling',
      'Supports pre-disbursement conditions with admin verification',
    ],
  },
  {
    id: 'nicarb',
    name: 'NICARB',
    full: 'Nigerian Chartered Institute of Arbitrators',
    time: '10-15 days',
    pros: ['Local Nigerian expertise', 'NGN fees (no FX risk)', 'Understands local market'],
  },
  {
    id: 'aaa',
    name: 'AAA',
    full: 'American Arbitration Association',
    time: '5-7 days',
    pros: ['Global recognition', 'Faster processing', 'Established procedures'],
  },
  {
    id: 'jams',
    name: 'JAMS',
    full: 'Judicial Arbitration and Mediation Services',
    time: '7-10 days',
    pros: ['Commercial specialists', 'Flexible scheduling', 'High settlement rate'],
  },
] as const;
export type ArbitrationProviderId = (typeof ARBITRATION_PROVIDERS)[number]['id'];

// ── Return logistics ─────────────────────────────────────────────────────────

export const RETURN_STATUSES = [
  'awaiting_buyer_dispatch',
  'return_in_transit',
  'return_rejected',
  'completed',
] as const;
export type ReturnStatus = (typeof RETURN_STATUSES)[number];

/** Seller rejection categories (source line 3630). */
export const RETURN_REJECTION_CATEGORIES = [
  { id: 'NOT_RECEIVED_DELIVERY_FAILED', label: 'Package Not Delivered / Wrong Address', short: 'Package Not Delivered', evidenceRequired: false },
  { id: 'ITEM_DAMAGED_ON_ARRIVAL', label: 'Item Arrived Damaged / Broken', short: 'Item Arrived Damaged', evidenceRequired: true },
  { id: 'INCORRECT_ITEM_RETURNED', label: 'Wrong Item Returned (Fraud Attempt)', short: 'Wrong Item Returned', evidenceRequired: true },
  { id: 'MISSING_COMPONENTS', label: 'Missing Parts / Incomplete Return', short: 'Missing Parts', evidenceRequired: true },
] as const;
export type ReturnRejectionCategory = (typeof RETURN_REJECTION_CATEGORIES)[number]['id'];

/** Chat attachment id prefixes, encoding provenance (source §2.4). */
export const FILE_ID_PREFIXES = {
  RETURN_REJECTION: 'RJ_',
  RETURN_TRACKING: 'RT_',
  RETURN_RESUBMIT: 'RS_',
  RETURN_RECEIPT: 'RU_',
  EVIDENCE: 'EV_',
  DOSSIER: 'EV_DOS_',
} as const;

// ── Escalation reasons ───────────────────────────────────────────────────────

export const TIER2_ESCALATION_REASONS = [
  { id: 'COUNTERPARTY_UNRESPONSIVE', label: 'Counterparty unresponsive' },
  { id: 'INVALID_RETURN_TRACKING', label: 'Invalid return tracking' },
  { id: 'RETURNED_ITEM_DAMAGED', label: 'Returned item damaged' },
  { id: 'DISAGREEMENT_ON_TERMS', label: 'Disagreement on terms' },
  { id: 'OTHER', label: 'Other' },
] as const;

export const DECLINE_REASONS = [
  { id: 'UNACCEPTABLE_TERMS', label: 'Terms unacceptable' },
  { id: 'WORK_QUALITY', label: 'Quality concerns' },
  { id: 'QUOTA_EXHAUSTED', label: 'No further concessions' },
  { id: 'COMMUNICATION', label: 'Communication breakdown' },
  { id: 'OTHER', label: 'Other' },
] as const;

export const TIER3_ESCALATION_REASONS = [
  { id: 'SELLER_FALSE_CLAIM', label: 'The seller made a false claim about the return' },
  { id: 'EVIDENCE_DISPUTE', label: 'I dispute the evidence provided' },
  { id: 'SELLER_UNRESPONSIVE', label: 'The seller is unresponsive' },
  { id: 'OTHER', label: 'Other' },
] as const;

// ── Notifications & webhooks ─────────────────────────────────────────────────

export const WEBHOOK_EVENTS = [
  'dispute.created',
  'dispute.status_changed',
  'tier.escalated',
  'evidence.window_opened',
  'evidence.window_expired',
  'dossier.transmitted',
  'ruling.issued',
  'condition.proof_submitted',
  'condition.verified',
  'condition.rejected',
  'disbursement.executed',
  'dispute.closed',
  'return.dispatched',
  'return.confirmed',
  'return.rejected',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const NOTIFICATION_TYPES = [
  ...WEBHOOK_EVENTS,
  'message.received',
  'proposal.received',
  'proposal.accepted',
  'sla.warning',
  'consent.auto_accepted',
  'condition.unlocked',
  'condition.escalated',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

// ── Ledger ───────────────────────────────────────────────────────────────────

export const LEDGER_ENTRY_TYPES = [
  'escrow_lock',
  'escrow_release',
  'award_credit',
  'transaction_fee',
  'tier2_lien_hold',
  'tier2_lien_capture',
  'tier2_lien_refund',
  'escalation_fee',
  'escalation_fee_refund',
  'arbitration_fee',
  'arbitration_fee_refund',
  'defiance_penalty',
  'topup',
] as const;
export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[number];

export const LIEN_TYPES = ['tier2_fee', 'escalation_fee', 'arbitration_fee'] as const;
export type LienType = (typeof LIEN_TYPES)[number];

export const LIEN_STATUSES = ['held', 'captured', 'refunded', 'partially_captured'] as const;
export type LienStatus = (typeof LIEN_STATUSES)[number];

/** Admin lien verdicts (source `rt-feeliab`). */
export const LIEN_VERDICTS = ['escalating', 'refund', 'other', 'split'] as const;
export type LienVerdict = (typeof LIEN_VERDICTS)[number];
