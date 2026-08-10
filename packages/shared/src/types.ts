/**
 * Wire DTOs — the exact shapes the API returns and the SDK/clients consume.
 *
 * These are hand-written (rather than generated from Prisma) on purpose: the persistence model and
 * the public contract must be free to diverge, and the SDK must not depend on the ORM.
 */

import type {
  ArbitrationMode,
  ArbitrationStatus,
  AwardType,
  ConditionSource,
  ConditionStatus,
  ConditionTrackType,
  DisputeStatus,
  EvidenceCategory,
  FallbackRulingType,
  LienStatus,
  LienType,
  NotificationType,
  PartyRole,
  ProposalStatus,
  ProposalTrack,
  ResolutionType,
  ReturnStatus,
  Role,
  SupplementalStatus,
  Tier,
  WorkProposalStatus,
} from './enums.js';

export interface UserDTO {
  id: string;
  name: string;
  email: string;
  role: Role;
  createdAt: string;
}

export interface TransactionDTO {
  id: string;
  reference: string;
  amountNgn: number;
  description: string | null;
  status: string;
  buyer: Pick<UserDTO, 'id' | 'name'>;
  seller: Pick<UserDTO, 'id' | 'name'>;
  sandbox: boolean;
  createdAt: string;
}

export interface MessageDTO {
  id: string;
  disputeId: string;
  senderRole: PartyRole | 'admin' | 'system';
  senderName: string | null;
  /** Null for pure attachment messages — every renderer must handle this (master prompt §5). */
  text: string | null;
  isSystem: boolean;
  /** System messages that mark a state transition, rendered as full-width nodal cards. */
  isNodal: boolean;
  isFile: boolean;
  fileNote: string | null;
  files: FileRefDTO[];
  createdAt: string;
}

export interface FileRefDTO {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  sha256: string;
  url: string;
}

export interface ProposalDTO {
  id: string;
  disputeId: string;
  track: ProposalTrack;
  proposedByRole: PartyRole | 'admin';
  type: ResolutionType;
  typeLabel: string;
  buyerAmount: number;
  sellerAmount: number;
  conditionText: string | null;
  turnaroundHours: number | null;
  notes: string | null;
  status: ProposalStatus;
  workStatus: WorkProposalStatus | null;
  /** Consent SLA on conditional counter-proposals; non-response auto-accepts. */
  consentDeadline: string | null;
  respondDeadline: string | null;
  acceptedByBuyer: boolean;
  acceptedBySeller: boolean;
  supersedesId: string | null;
  declineReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConditionDTO {
  id: string;
  disputeId: string;
  ownerRole: PartyRole;
  task: string;
  hours: number;
  deadline: string | null;
  status: ConditionStatus;
  trackType: ConditionTrackType | null;
  source: ConditionSource;
  isSupplemental: boolean;
  dependsOnId: string | null;
  rejectionCount: number;
  carriedOver: boolean;
  voidNote: string | null;
  tier: Tier;
  verifierRole: PartyRole | 'admin';
  verifiedAt: string | null;
  verifiedByRole: PartyRole | 'admin' | null;
  adminReviewDeadline: string | null;
  proofs: ConditionProofDTO[];
  createdAt: string;
  updatedAt: string;
}

export interface ConditionProofDTO {
  id: string;
  submittedByRole: PartyRole;
  note: string | null;
  files: FileRefDTO[];
  rejectedAt: string | null;
  rejectionReason: string | null;
  createdAt: string;
}

export interface EvidenceFileDTO {
  id: string;
  disputeId: string;
  uploaderRole: PartyRole | 'admin' | 'system';
  category: EvidenceCategory | string;
  fileName: string;
  size: number;
  sha256: string;
  ref: string;
  /** Platform-certified record, never party evidence (v218). */
  isDossier: boolean;
  verified: boolean;
  url: string | null;
  createdAt: string;
}

export interface EvidenceWindowDTO {
  initiatorRole: PartyRole;
  respondingRole: PartyRole;
  /** Null until the initiator submits their first evidence item. */
  openedAt: string | null;
  deadline: string | null;
  expired: boolean;
  initiatorSubmitted: boolean;
  respondingSubmitted: boolean;
  /** True when the dossier may be compiled and transmitted. */
  transmissionUnlocked: boolean;
}

export interface SupplementalRequestDTO {
  id: string;
  ref: string;
  targetRole: PartyRole | 'both';
  prompt: string;
  slaHours: number;
  deadline: string;
  status: SupplementalStatus;
  respondedRoles: PartyRole[];
  createdAt: string;
}

export interface ArbitrationAwardDTO {
  type: AwardType;
  buyerAmount: number;
  sellerAmount: number;
  rationale: string;
  feeBearerBuyer: number;
  feeBearerSeller: number;
  fallbackType: FallbackRulingType;
  fallbackBuyerAmount: number | null;
  fallbackSellerAmount: number | null;
  defiancePenalty: number;
  rulingFile: FileRefDTO | null;
  deliveredAt: string;
}

export interface ArbitrationDTO {
  id: string;
  disputeId: string;
  mode: ArbitrationMode;
  provider: string;
  providerName: string;
  filingFee: number;
  paidByRole: PartyRole | null;
  initiatedByRole: PartyRole;
  depositPaid: boolean;
  status: ArbitrationStatus;
  agency: string | null;
  agencyEmail: string | null;
  extRef: string | null;
  transmittedByRole: PartyRole | 'admin' | null;
  transmittedAt: string | null;
  /** Monotonic: once set the vault never re-seals (source defect #6). */
  unsealedAt: string | null;
  sealed: boolean;
  coolingOffDeadline: string | null;
  award: ArbitrationAwardDTO | null;
  window: EvidenceWindowDTO;
  comms: ArbitrationCommDTO[];
  supplementals: SupplementalRequestDTO[];
  createdAt: string;
}

export interface ArbitrationCommDTO {
  id: string;
  direction: 'outbound' | 'inbound';
  body: string;
  actorRole: PartyRole | 'admin' | 'system';
  createdAt: string;
}

export interface ReturnTrackDTO {
  status: ReturnStatus;
  courier: string | null;
  trackingNumber: string | null;
  dispatchedAt: string | null;
  sellerConfirmDeadline: string | null;
  rejectionCategory: string | null;
  rejectionNotes: string | null;
  attempts: number;
}

export interface AdminResolutionDTO {
  id: string;
  disputeId: string;
  type: ResolutionType;
  buyerAmount: number;
  sellerAmount: number;
  notes: string;
  conditionText: string | null;
  issuedByName: string;
  issuedAt: string;
  /** Immediate = post-condition final adjudication; no acceptance window applies (R18). */
  immediate: boolean;
  acceptedByBuyer: boolean;
  acceptedBySeller: boolean;
  responseDeadline: string | null;
  feeAllocations: FeeAllocationDTO[];
}

export interface FeeAllocationDTO {
  lienType: LienType;
  total: number;
  buyerBears: number;
  sellerBears: number;
  capturedAsPenalty: number;
  refunded: number;
}

export interface LienDTO {
  id: string;
  type: LienType;
  role: PartyRole;
  amount: number;
  status: LienStatus;
  capturedAmount: number;
  refundedAmount: number;
  createdAt: string;
  settledAt: string | null;
}

export interface SettlementDTO {
  id: string;
  buyerGross: number;
  sellerGross: number;
  buyerFee: number;
  sellerFee: number;
  buyerNet: number;
  sellerNet: number;
  route: string;
  executedAt: string;
}

export interface DisputeSummaryDTO {
  id: string;
  ref: string;
  status: DisputeStatus;
  tier: Tier;
  amountNgn: number;
  reason: string;
  preferredResolution: ResolutionType | null;
  buyerName: string;
  sellerName: string;
  tierExpiry: string | null;
  isFrozen: boolean;
  unreadCount: number;
  sandbox: boolean;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface DisputeDTO extends DisputeSummaryDTO {
  version: number;
  transactionId: string;
  description: string;
  buyer: Pick<UserDTO, 'id' | 'name' | 'email'>;
  seller: Pick<UserDTO, 'id' | 'name' | 'email'>;
  /** Viewer-scoped: the role this payload was serialized for. */
  viewerRole: PartyRole | 'admin';
  settlementStatus: string;
  escrowHeld: boolean;
  proposalQuota: Record<PartyRole, { used: number; max: number; enabled: boolean }>;
  activeProposal: ProposalDTO | null;
  activeWorkProposal: ProposalDTO | null;
  proposals: ProposalDTO[];
  conditions: ConditionDTO[];
  adminResolution: AdminResolutionDTO | null;
  arbitration: ArbitrationDTO | null;
  returnTrack: ReturnTrackDTO | null;
  liens: LienDTO[];
  settlement: SettlementDTO | null;
  /** Everything the UI must gate on, computed server-side so the client stays advisory. */
  capabilities: DisputeCapabilities;
}

/** Server-computed permission surface — the client never decides what is allowed. */
export interface DisputeCapabilities {
  canMessage: boolean;
  canPropose: boolean;
  canRequestWork: boolean;
  canEscalateTier2: boolean;
  canEscalateTier3: boolean;
  canUploadEvidence: boolean;
  canTransmitDossier: boolean;
  canGenerateDossier: boolean;
  canDeleteOwnEvidence: boolean;
  canIssueRuling: boolean;
  canAcceptResolution: boolean;
  canSubmitReturnTracking: boolean;
  canConfirmReturn: boolean;
  tier3Locked: boolean;
}

export interface AuditEventDTO {
  id: string;
  disputeId: string | null;
  actorRole: Role | 'system';
  actorName: string | null;
  action: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface NotificationDTO {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  disputeId: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface WalletDTO {
  userId: string;
  balance: number;
  locked: number;
  available: number;
  entries: LedgerEntryDTO[];
}

export interface LedgerEntryDTO {
  id: string;
  type: string;
  amount: number;
  direction: 'credit' | 'debit';
  disputeId: string | null;
  memo: string;
  createdAt: string;
}

// ── Envelopes ────────────────────────────────────────────────────────────────

export interface Paginated<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface RealtimeEvent<T = unknown> {
  event: string;
  disputeId: string | null;
  /** Monotonic per dispute; clients drop out-of-order frames. */
  seq: number;
  at: string;
  data: T;
}
