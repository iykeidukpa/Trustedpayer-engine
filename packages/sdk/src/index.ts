/**
 * `@trustedpayer/sdk` — typed client for the Dispute Resolution Engine.
 *
 *   const tp = createClient({ baseUrl: 'https://api.example.com', token: () => store.accessToken });
 *   const { data } = await tp.disputes.list({ tier: 1 });
 *   await tp.disputes.postMessage(data[0].id, { text: 'Sending photos now.' });
 *
 * Every method maps to one documented endpoint; the response types come from `@trustedpayer/shared`
 * so the client and server cannot drift.
 */
import type {
  AuditEventDTO,
  ConditionDTO,
  DisputeDTO,
  DisputeSummaryDTO,
  EvidenceFileDTO,
  FileRefDTO,
  MessageDTO,
  NotificationDTO,
  Paginated,
  PartyRole,
  ProposalDTO,
  ResolutionType,
  TransactionDTO,
  UserDTO,
  WalletDTO,
} from '@trustedpayer/shared';
import { TrustedPayerError } from './errors.js';
import { HttpClient, type ClientOptions, type RequestOptions } from './http.js';
import { RealtimeClient } from './realtime.js';

export * from './errors.js';
export * from './realtime.js';
export * from './webhooks.js';
export type { ClientOptions, RequestOptions } from './http.js';

export interface SessionResponse {
  accessToken: string;
  refreshToken: string;
  user: UserDTO;
}

export interface DisputeListQuery {
  status?: string;
  tier?: 1 | 2 | 3;
  role?: PartyRole;
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface AdminOverview {
  open: number;
  resolved: number;
  slaBreaches: number;
  conditionsAwaitingAdminReview: number;
  byStatus: Record<string, number>;
  byTier: Record<string, number>;
}

export interface AdminQueueItem extends DisputeSummaryDTO {
  slaBreached: boolean;
  conditionsNeedingAttention: number;
  awaitingAdminReview: boolean;
}

export interface AdminQueueResponse extends Paginated<AdminQueueItem> {
  meta: { conditionsAwaitingAdminReview: number };
}

export interface ConfigRegistryEntry {
  key: string;
  type: 'int' | 'float' | 'bool' | 'string' | 'json';
  group: string;
  effect: string;
  min: number | null;
  max: number | null;
  public: boolean;
  legacyInputId: string | null;
  default: string | number | boolean | unknown;
  value: string | number | boolean | unknown;
  overridden: boolean;
}

export interface CreateProposalInput {
  track?: 'tier1' | 'work' | 'proposed_changes';
  type: ResolutionType;
  buyerAmount?: number;
  sellerAmount?: number;
  conditionText?: string | null;
  turnaroundHours?: number | null;
  notes?: string | null;
  supersedesId?: string | null;
  /** Optimistic concurrency: pass the version you rendered from. */
  version?: number;
}

export interface RulingInput {
  buyerAmount: number;
  sellerAmount: number;
  rationale: string;
  feeBearerBuyer: number;
  feeBearerSeller: number;
  fallbackType?: 'none' | 'full_refund' | 'full_release' | 'split';
  fallbackBuyerAmount?: number | null;
  fallbackSellerAmount?: number | null;
  defiancePenalty?: number;
  rulingFileId?: string | null;
  conditions?: Array<{ ownerRole: PartyRole; task: string; value: number; unit: 'Hours' | 'Days' | 'Weeks' }>;
  /** Must be the literal string `CONFIRM`; the server rejects anything else. */
  confirmPhrase: string;
}

export class TrustedPayerClient {
  readonly http: HttpClient;

  constructor(private readonly options: ClientOptions) {
    this.http = new HttpClient(options);
  }

  // ── Auth ───────────────────────────────────────────────────────────────────
  readonly auth = {
    register: (body: { name: string; email: string; password: string; role?: 'buyer' | 'seller' | 'integrator' }) =>
      this.http.request<SessionResponse>('/auth/register', { method: 'POST', body }),
    login: (body: { email: string; password: string }) =>
      this.http.request<SessionResponse>('/auth/login', { method: 'POST', body }),
    refresh: (refreshToken?: string) =>
      this.http.request<SessionResponse>('/auth/refresh', { method: 'POST', body: refreshToken ? { refreshToken } : {} }),
    /** `revoked: false` means the local session is gone but the refresh token is still live. */
    logout: () => this.http.request<{ ok: boolean; revoked: boolean }>('/auth/logout', { method: 'POST', body: {} }),
    me: () => this.http.request<{ user: UserDTO; wallet: WalletDTO }>('/auth/me'),
  };

  // ── Platform ───────────────────────────────────────────────────────────────
  readonly platform = {
    /** Domain vocabularies and tunable numbers. Pass your own shape to get it typed. */
    publicConfig: <T = Record<string, unknown>>() => this.http.request<T>('/config/public'),
    transactions: () => this.http.request<TransactionDTO[]>('/transactions'),
    wallet: () => this.http.request<WalletDTO>('/wallet'),
    topUp: (amount: number) => this.http.request<WalletDTO>('/wallet/topup', { method: 'POST', body: { amount } }),
    notifications: () => this.http.request<NotificationDTO[]>('/notifications'),
    markNotificationsRead: (ids?: string[]) =>
      this.http.request<{ updated: number }>('/notifications/read', { method: 'POST', body: { ids } }),
    fileUrl: (fileId: string) => `${this.http.origin}/api/v1/files/${fileId}`,
    downloadFile: (fileId: string) => this.http.request<Response>(`/files/${fileId}`, { raw: true }),
  };

  // ── Disputes ───────────────────────────────────────────────────────────────
  readonly disputes = {
    list: (query: DisputeListQuery = {}) =>
      this.http.request<Paginated<DisputeSummaryDTO>>('/disputes', { query: query as Record<string, string | number> }),

    get: (id: string) => this.http.request<DisputeDTO>(`/disputes/${id}`),

    create: (body: { transactionId: string; reason: string; description: string; preferredResolution?: ResolutionType | null }) =>
      this.http.request<DisputeDTO>('/disputes', { method: 'POST', body }),

    messages: (id: string) => this.http.request<MessageDTO[]>(`/disputes/${id}/messages`),

    postMessage: (id: string, body: { text: string }) =>
      this.http.request<MessageDTO>(`/disputes/${id}/messages`, { method: 'POST', body }),

    /** Attachment-only messages are legal: `text` may be omitted entirely. */
    postAttachment: (id: string, files: File[], opts: { text?: string; fileNote?: string } = {}) => {
      const form = new FormData();
      for (const f of files) form.append('files', f);
      if (opts.text) form.append('text', opts.text);
      if (opts.fileNote) form.append('fileNote', opts.fileNote);
      return this.http.request<MessageDTO>(`/disputes/${id}/messages`, { method: 'POST', body: form });
    },

    createProposal: (id: string, body: CreateProposalInput) =>
      this.http.request<{ proposal: ProposalDTO; dispute: DisputeDTO }>(`/disputes/${id}/proposals`, { method: 'POST', body }),

    acceptProposal: (id: string, proposalId: string) =>
      this.http.request<{ dispute: DisputeDTO; bothAccepted?: boolean }>(`/disputes/${id}/proposals/${proposalId}/accept`, {
        method: 'POST',
        body: { acknowledged: true },
      }),

    declineProposal: (id: string, proposalId: string, body: { category: string; notes?: string }) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/proposals/${proposalId}/decline`, { method: 'POST', body }),

    escalateToTier2: (id: string, body: { reason?: string; notes?: string } = {}) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/escalate`, { method: 'POST', body }),

    acceptResolution: (id: string, resolutionId: string) =>
      this.http.request<{ dispute: DisputeDTO }>(`/disputes/${id}/resolution/accept`, {
        method: 'POST',
        body: { resolutionId, acknowledged: true },
      }),

    requestResolutionReview: (id: string, reason: string) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/resolution/review`, { method: 'POST', body: { reason } }),

    submitProof: (id: string, conditionId: string, body: { fileIds?: string[]; note?: string | null }) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/conditions/${conditionId}/proof`, { method: 'POST', body }),

    submitProofFiles: (id: string, conditionId: string, files: File[], note?: string) => {
      const form = new FormData();
      for (const f of files) form.append('files', f);
      if (note) form.append('note', note);
      return this.http.request<DisputeDTO>(`/disputes/${id}/conditions/${conditionId}/proof`, { method: 'POST', body: form });
    },

    verifyCondition: (id: string, conditionId: string) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/conditions/${conditionId}/verify`, { method: 'POST', body: {} }),

    rejectCondition: (id: string, conditionId: string, reason: string) =>
      this.http.request<{ dispute: DisputeDTO; condition: ConditionDTO; escalated?: boolean }>(
        `/disputes/${id}/conditions/${conditionId}/reject`,
        { method: 'POST', body: { reason } },
      ),

    submitReturnTracking: (id: string, body: { courier: string; trackingNumber: string }) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/return/tracking`, { method: 'POST', body }),
    confirmReturn: (id: string) => this.http.request<DisputeDTO>(`/disputes/${id}/return/confirm`, { method: 'POST', body: {} }),
    rejectReturn: (id: string, body: { category: string; notes: string; fileIds?: string[] }) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/return/reject`, { method: 'POST', body }),
    waiveReturn: (id: string) => this.http.request<DisputeDTO>(`/disputes/${id}/return/waive`, { method: 'POST', body: {} }),
  };

  // ── Arbitration ────────────────────────────────────────────────────────────
  readonly arbitration = {
    options: (id: string) =>
      this.http.request<{
        internalEligible: boolean;
        internalThreshold: number;
        providers: Array<{ id: string; name: string; full: string; time: string; pros: string[]; available: boolean; filingFee: number }>;
      }>(`/disputes/${id}/arbitration/options`),

    initiate: (id: string, body: { provider: string; reason?: string | null }) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/arbitration`, { method: 'POST', body }),

    payFee: (id: string) => this.http.request<DisputeDTO>(`/disputes/${id}/arbitration/fee`, { method: 'POST', body: {} }),

    evidence: (id: string) => this.http.request<EvidenceFileDTO[]>(`/disputes/${id}/evidence`),

    addEvidence: (id: string, body: { fileIds: string[]; category?: string; supplementalId?: string | null }) =>
      this.http.request<EvidenceFileDTO[]>(`/disputes/${id}/evidence`, { method: 'POST', body }),

    uploadEvidence: (id: string, files: File[], category = 'Other', supplementalId?: string) => {
      const form = new FormData();
      for (const f of files) form.append('files', f);
      form.append('category', category);
      if (supplementalId) form.append('supplementalId', supplementalId);
      return this.http.request<EvidenceFileDTO[]>(`/disputes/${id}/evidence`, { method: 'POST', body: form });
    },

    removeEvidence: (id: string, evidenceId: string) =>
      this.http.request<EvidenceFileDTO[]>(`/disputes/${id}/evidence/${evidenceId}`, { method: 'DELETE' }),

    generateDossier: (id: string, attachToVault = true) =>
      this.http.request<{ ref: string; sha256: string; fileId: string; url: string }>(`/disputes/${id}/dossier`, {
        method: 'POST',
        body: { attachToVault },
      }),

    transmit: (id: string, body: { agency: string; agencyEmail?: string | null }) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/arbitration/transmit`, { method: 'POST', body }),

    addComm: (id: string, body: { direction?: 'inbound' | 'outbound'; body: string }) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/arbitration/comms`, { method: 'POST', body }),

    requestSupplemental: (id: string, body: { targetRole: PartyRole | 'both'; prompt: string; slaHours?: number }) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/arbitration/supplemental`, { method: 'POST', body }),

    uploadRulingDocument: (id: string, file: File) => {
      const form = new FormData();
      form.append('files', file);
      return this.http.request<FileRefDTO>(`/disputes/${id}/arbitration/ruling-document`, { method: 'POST', body: form });
    },

    deliverRuling: (id: string, body: RulingInput) =>
      this.http.request<DisputeDTO>(`/disputes/${id}/arbitration/ruling`, { method: 'POST', body }),

    disburse: (id: string) => this.http.request<DisputeDTO>(`/disputes/${id}/arbitration/disburse`, { method: 'POST', body: {} }),
  };

  // ── Admin ──────────────────────────────────────────────────────────────────
  readonly admin = {
    overview: () => this.http.request<AdminOverview>('/admin/overview'),
    queue: (query: DisputeListQuery = {}) =>
      this.http.request<AdminQueueResponse>('/admin/queue', {
        query: {
          status: query.status,
          tier: query.tier,
          search: query.search,
          page: query.page,
          pageSize: query.pageSize,
        },
      }),
    dispute: (id: string) => this.http.request<DisputeDTO>(`/admin/disputes/${id}`),
    /** Alias of `dispute` — matches the admin portal `/cases/:id` route. */
    case: (id: string) => this.http.request<DisputeDTO>(`/admin/cases/${id}`),
    issueResolution: (id: string, body: Record<string, unknown>) =>
      this.http.request<{ immediate?: boolean; dispute: DisputeDTO }>(`/admin/disputes/${id}/resolution`, {
        method: 'POST',
        body,
      }),
    forceVerifyCondition: (id: string, conditionId: string, note?: string) =>
      this.http.request<DisputeDTO>(`/admin/disputes/${id}/conditions/${conditionId}/force-verify`, {
        method: 'POST',
        body: { note },
      }),
    confirmConditionInvalid: (id: string, conditionId: string, note?: string) =>
      this.http.request<DisputeDTO>(`/admin/disputes/${id}/conditions/${conditionId}/confirm-invalid`, {
        method: 'POST',
        body: { note },
      }),
    cancelCondition: (id: string, conditionId: string, note?: string) =>
      this.http.request<DisputeDTO>(`/admin/disputes/${id}/conditions/${conditionId}/cancel`, {
        method: 'POST',
        body: { note },
      }),
    forceUnlockConditions: (id: string) =>
      this.http.request<{ unlocked: number; dispute: DisputeDTO }>(`/admin/disputes/${id}/conditions/force-unlock`, {
        method: 'POST',
        body: {},
      }),
    reverseSettlement: (id: string, reason: string) =>
      this.http.request<DisputeDTO>(`/admin/disputes/${id}/reverse-settlement`, { method: 'POST', body: { reason } }),
    closeDispute: (id: string, reason: string) =>
      this.http.request<DisputeDTO>(`/admin/disputes/${id}/close`, { method: 'POST', body: { reason } }),
    exportCaseFile: (id: string) => this.http.request<Record<string, unknown>>(`/admin/disputes/${id}/export`),
    config: () => this.http.request<{ registry: ConfigRegistryEntry[] }>('/admin/config'),
    updateConfig: (values: Record<string, string | number | boolean | unknown>) =>
      this.http.request<{ applied: Array<{ key: string; value: unknown }>; registry: ConfigRegistryEntry[] }>(
        '/admin/config',
        { method: 'PATCH', body: { values } },
      ),
    audit: (query: { disputeId?: string; action?: string; page?: number; pageSize?: number } = {}) =>
      this.http.request<Paginated<AuditEventDTO>>('/admin/audit', { query }),
    jobs: (query: { status?: string } = {}) => this.http.request<Array<Record<string, unknown>>>('/admin/jobs', { query }),
    users: () => this.http.request<UserDTO[]>('/admin/users'),
  };

  // ── Sandbox ────────────────────────────────────────────────────────────────
  readonly sandbox = {
    keys: () => this.http.request<Array<Record<string, unknown>>>('/sandbox/keys'),
    createKey: (body: { integratorName: string; scopes?: string[] }) =>
      this.http.request<{ key: string; prefix: string; scopes: string[] }>('/sandbox/keys', { method: 'POST', body }),
    revokeKey: (keyId: string) => this.http.request<void>(`/sandbox/keys/${keyId}`, { method: 'DELETE' }),
    createWebhook: (keyId: string, body: { url: string; events?: string[] }) =>
      this.http.request<{ id: string; secret: string }>(`/sandbox/keys/${keyId}/webhooks`, { method: 'POST', body }),
    deleteWebhook: (subscriptionId: string) => this.http.request<void>(`/sandbox/webhooks/${subscriptionId}`, { method: 'DELETE' }),
    testWebhook: (subscriptionId: string) =>
      this.http.request<{ delivered: boolean }>(`/sandbox/webhooks/${subscriptionId}/test`, { method: 'POST', body: {} }),
    traffic: () => this.http.request<{ requests: unknown[]; deliveries: unknown[] }>('/sandbox/traffic'),
  };

  /** Opens a realtime connection. Remember to `join(disputeId)` for each case you render. */
  realtime(
    options: { url?: string; onOpen?: () => void; onClose?: (code: number) => void; onError?: (err: unknown) => void } = {},
  ): RealtimeClient {
    const token = typeof this.options.token === 'function' ? this.options.token : () => this.options.token as string;
    const url = options.url ?? `${this.http.origin.replace(/^http/, 'ws')}/ws`;
    return new RealtimeClient({ url, token, onOpen: options.onOpen, onClose: options.onClose, onError: options.onError });
  }
}

export function createClient(options: ClientOptions): TrustedPayerClient {
  return new TrustedPayerClient(options);
}

export { TrustedPayerError as ApiError };
