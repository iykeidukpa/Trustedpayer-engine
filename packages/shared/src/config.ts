/**
 * Server-side configuration registry.
 *
 * Every tunable that lived in the v220 `getSettings()` literal (source line 440) becomes an
 * admin-editable, validated, audited config key. Each entry declares its type, default, range and
 * effect so `CONFIGURATION.md` and the admin UI can both be generated from this one table.
 */

import { z } from 'zod';

export type ConfigValueType = 'int' | 'float' | 'bool' | 'string' | 'json';

export interface ConfigDef<T = unknown> {
  key: string;
  type: ConfigValueType;
  default: T;
  min?: number;
  max?: number;
  /** What the value controls, in one sentence. */
  effect: string;
  /** Where it surfaces in the admin UI. */
  group: 'timers' | 'negotiation' | 'fees' | 'arbitration' | 'files' | 'retention' | 'integrations';
  /** Exposed on the unauthenticated `/api/v1/config/public` endpoint. */
  public: boolean;
  /** The v220 admin input id this replaces, for traceability. */
  legacyInputId?: string;
}

const def = <T>(d: ConfigDef<T>): ConfigDef<T> => d;

export const CONFIG_REGISTRY = [
  // ── Timers ─────────────────────────────────────────────────────────────────
  def({ key: 'tier1Hours', type: 'int', default: 24, min: 1, max: 720, effect: 'Length of the Tier 1 peer-to-peer negotiation window before auto-escalation.', group: 'timers', public: true, legacyInputId: 's-t1' }),
  def({ key: 'tier2Days', type: 'int', default: 7, min: 1, max: 90, effect: 'Party response window on an admin resolution, and the Tier 2 SLA deadline.', group: 'timers', public: true, legacyInputId: 's-t2' }),
  def({ key: 'ackHours', type: 'int', default: 48, min: 1, max: 720, effect: 'Window for the responder to accept/decline/counter a work proposal, and to acknowledge a condition.', group: 'timers', public: true, legacyInputId: 's-ack' }),
  def({ key: 'verifyHours', type: 'int', default: 72, min: 1, max: 720, effect: 'Window for the verifier to review submitted proof before auto-verification.', group: 'timers', public: true, legacyInputId: 's-ver' }),
  def({ key: 'trackHours', type: 'int', default: 72, min: 1, max: 720, effect: 'Validity window for a submitted return tracking number.', group: 'timers', public: true, legacyInputId: 's-trk' }),
  def({ key: 'confirmHours', type: 'int', default: 72, min: 1, max: 720, effect: 'Window for the seller to confirm receipt of a returned item.', group: 'timers', public: true, legacyInputId: 's-cnf' }),
  def({ key: 'conditionConfirmHours', type: 'int', default: 48, min: 1, max: 720, effect: 'Seller confirmation window on the Tier 1 buyer-return track before auto-verification.', group: 'timers', public: true }),
  def({ key: 'conditionVerifyHours', type: 'int', default: 72, min: 1, max: 720, effect: 'Default verification SLA on an individual condition.', group: 'timers', public: true }),
  def({ key: 'conditionFulfillmentHours', type: 'int', default: 48, min: 1, max: 8760, effect: 'Default turnaround offered when an admin or arbitrator attaches a condition.', group: 'timers', public: true, legacyInputId: 's-cfh' }),
  def({ key: 'autoReleaseHours', type: 'int', default: 48, min: 1, max: 720, effect: 'Buyer inspection window after proof submission before funds auto-release.', group: 'timers', public: true, legacyInputId: 's-arh' }),
  def({ key: 'replacementAutoReleaseHours', type: 'int', default: 72, min: 1, max: 720, effect: 'Buyer inspection window specifically after a replacement dispatch.', group: 'timers', public: true, legacyInputId: 's-rah' }),
  def({ key: 'buyerReturnTrackHours', type: 'int', default: 48, min: 1, max: 720, effect: 'Buyer return deadline on the dual-track replacement flow (was hard-coded 48h in v220).', group: 'timers', public: true }),
  def({ key: 'conditionAdminReviewHours', type: 'int', default: 48, min: 1, max: 720, effect: 'Admin review deadline after a condition hits the rejection bounce limit (was hard-coded 48h).', group: 'timers', public: true }),
  def({ key: 'autoEnforceDays', type: 'int', default: 7, min: 1, max: 90, effect: 'Days of party silence after which an admin resolution is auto-enforced.', group: 'timers', public: true, legacyInputId: 's-aed' }),
  def({ key: 'tier2ConsentHours', type: 'int', default: 24, min: 1, max: 720, effect: 'Consent window on a conditional counter-proposal; non-response auto-accepts.', group: 'timers', public: true, legacyInputId: 's-t2consent' }),
  def({ key: 'sellerAcceptWindowHours', type: 'int', default: 48, min: 1, max: 720, effect: 'Alias window for seller acceptance where a flow distinguishes it from ackHours.', group: 'timers', public: true, legacyInputId: 's-saw' }),
  def({ key: 'adminReviewSlaHours', type: 'int', default: 48, min: 1, max: 720, effect: 'Final admin review SLA after a party rejects fulfilment.', group: 'timers', public: true }),

  // ── Negotiation rules ──────────────────────────────────────────────────────
  def({ key: 'maxProposalsPerParty', type: 'int', default: 2, min: 1, max: 20, effect: 'Counter-proposals each party may table per tier before the quota is exhausted.', group: 'negotiation', public: true, legacyInputId: 's-mpp' }),
  def({ key: 'proposalQuotaEnabled', type: 'bool', default: true, effect: 'Master switch for the proposal quota system.', group: 'negotiation', public: true }),
  def({ key: 'maxCounterProposalsPerTier', type: 'int', default: 2, min: 1, max: 20, effect: 'Hard ceiling on counter-proposals within one tier.', group: 'negotiation', public: true }),
  def({ key: 'negotiationExpiryDays', type: 'int', default: 7, min: 1, max: 90, effect: 'Days before an unanswered negotiation expires.', group: 'negotiation', public: true, legacyInputId: 's-ned' }),
  def({ key: 'revisionMaxCount', type: 'int', default: 2, min: 1, max: 10, effect: 'Maximum work-revision requests per dispute.', group: 'negotiation', public: true, legacyInputId: 's-rmc' }),
  def({ key: 'revisionHoursDefault', type: 'int', default: 168, min: 1, max: 8760, effect: 'Default turnaround offered on a revision request.', group: 'negotiation', public: true, legacyInputId: 's-rhd' }),
  def({ key: 'allowConcurrentTier2Conditions', type: 'bool', default: true, effect: 'When ON the admin may Append conditions alongside existing ones; when OFF every issuance is an Override.', group: 'negotiation', public: true }),
  def({ key: 'autoEscalate', type: 'bool', default: true, effect: 'Scheduler escalates Tier 1 disputes when their window lapses.', group: 'negotiation', public: true }),
  def({ key: 'autoApply', type: 'bool', default: true, effect: 'Scheduler auto-enforces unanswered admin resolutions.', group: 'negotiation', public: true }),

  // ── Fees ───────────────────────────────────────────────────────────────────
  def({ key: 'transactionFeePercent', type: 'float', default: 2.5, min: 0, max: 100, effect: 'Platform transaction fee applied to each party gross award at settlement.', group: 'fees', public: true }),
  def({ key: 'tier2FeePercent', type: 'float', default: 0.5, min: 0, max: 100, effect: 'Tier 2 fee as a percentage of transaction value.', group: 'fees', public: true, legacyInputId: 's-t2fp' }),
  def({ key: 'tier2FeeMinNGN', type: 'int', default: 10000, min: 0, effect: 'Tier 2 fee floor in NGN.', group: 'fees', public: true, legacyInputId: 's-t2ln' }),
  def({ key: 'tier2FeeCapNGN', type: 'int', default: 25000, min: 0, effect: 'Tier 2 fee ceiling in NGN.', group: 'fees', public: true, legacyInputId: 's-t2fc' }),
  def({ key: 'tier2ChargePercent', type: 'float', default: 10, min: 0, max: 100, effect: 'Legacy Tier 2 service-charge display percentage used in intake warnings.', group: 'fees', public: true, legacyInputId: 's-t2c' }),
  def({ key: 'escalationFeeRate', type: 'float', default: 0.0025, min: 0, max: 1, effect: 'Early-escalation fee as a fraction of transaction value (0.0025 = 0.25%).', group: 'fees', public: true, legacyInputId: 's-esr' }),
  def({ key: 'escalationFeeMin', type: 'int', default: 5000, min: 0, effect: 'Escalation fee floor in NGN.', group: 'fees', public: true, legacyInputId: 's-esm' }),
  def({ key: 'escalationFeeCap', type: 'int', default: 10000, min: 0, effect: 'Escalation fee ceiling in NGN.', group: 'fees', public: true, legacyInputId: 's-esc' }),

  // ── Arbitration ────────────────────────────────────────────────────────────
  def({ key: 't3InternalThresholdNGN', type: 'int', default: 500000, min: 0, effect: 'Disputes strictly below this value route to internal arbitration; at or above requires an external provider.', group: 'arbitration', public: true, legacyInputId: 's-t3th' }),
  def({ key: 't3InternalFeePercent', type: 'float', default: 1, min: 0, max: 100, effect: 'Internal arbitration filing fee percentage.', group: 'arbitration', public: true, legacyInputId: 's-t3ip' }),
  def({ key: 't3InternalFeeFlatNGN', type: 'int', default: 25000, min: 0, effect: 'Internal arbitration filing fee floor in NGN.', group: 'arbitration', public: true, legacyInputId: 's-t3if' }),
  def({ key: 't3ExternalFeePercent', type: 'float', default: 1, min: 0, max: 100, effect: 'External arbitration filing fee percentage.', group: 'arbitration', public: true, legacyInputId: 's-t3ep' }),
  def({ key: 't3ExternalFeeMinNGN', type: 'int', default: 50000, min: 0, effect: 'External arbitration filing fee floor in NGN.', group: 'arbitration', public: true, legacyInputId: 's-t3em' }),
  def({ key: 't3ArbitrationFeeCapNGN', type: 'int', default: 0, min: 0, effect: 'Optional filing fee ceiling; 0 disables the cap (v220 declared a cap but never applied it).', group: 'arbitration', public: true }),
  // v220 defect #3: two admin inputs wrote one key. Split into two explicit keys.
  def({ key: 't3EvidenceHours', type: 'int', default: 48, min: 1, max: 720, effect: 'Responding-party evidence window, opened when the requesting party submits their first evidence.', group: 'arbitration', public: true, legacyInputId: 's-t3ev' }),
  def({ key: 't3SupplementalSlaHours', type: 'int', default: 72, min: 1, max: 720, effect: 'Default SLA on an arbitrator supplemental-evidence request.', group: 'arbitration', public: true, legacyInputId: 's-t3ev2' }),
  def({ key: 't3FeePaymentHours', type: 'int', default: 48, min: 1, max: 720, effect: 'Window to deposit the Tier 3 filing fee; on lapse the Tier 2 admin decision becomes binding and final.', group: 'arbitration', public: true }),
  def({ key: 't3CoolingOffHours', type: 'int', default: 24, min: 0, max: 720, effect: 'Mandatory transparency window between ruling delivery and disbursement when no conditions attach.', group: 'arbitration', public: true, legacyInputId: 's-t3co' }),
  def({ key: 't3UrgentBadgeHours', type: 'int', default: 12, min: 1, max: 720, effect: 'Evidence countdowns switch to urgent colouring below this many hours remaining.', group: 'arbitration', public: true }),
  def({ key: 't2EvidenceHours', type: 'int', default: 48, min: 1, max: 720, effect: 'Tier 2 evidence upload window.', group: 'arbitration', public: true, legacyInputId: 's-t2ev' }),
  def({ key: 'conditionRejectionLimit', type: 'int', default: 1, min: 0, max: 10, effect: 'Free proof rejections before a condition escalates to binding admin review (1 = "1 of 2").', group: 'arbitration', public: true }),
  def({ key: 't3Agencies', type: 'json', default: [{ name: 'NICARB', email: 'submissions@nicarb.org' }, { name: 'Nigeria Police Force (Fraud/Theft)', email: '' }, { name: 'Court Mandated Representative', email: '' }], effect: 'Preloaded recipients for Tier 3 dossier transmission. Custom agencies can still be typed at transmission time.', group: 'arbitration', public: false }),
  def({ key: 'nicarbEmail', type: 'string', default: 'submissions@nicarb.org', effect: 'Default NICARB submission address.', group: 'arbitration', public: false }),

  // ── Files ──────────────────────────────────────────────────────────────────
  def({ key: 'maxFileBytes', type: 'int', default: 10 * 1024 * 1024, min: 1024, effect: 'Maximum size of a single uploaded file.', group: 'files', public: true }),
  def({ key: 'maxFilesPerUpload', type: 'int', default: 5, min: 1, max: 50, effect: 'Maximum files accepted in one upload batch.', group: 'files', public: true }),
  def({ key: 'imageCompressThresholdBytes', type: 'int', default: 1024 * 1024, min: 0, effect: 'Images larger than this are re-compressed server-side.', group: 'files', public: true }),
  def({ key: 'allowedMimeTypes', type: 'json', default: ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'video/mp4', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain'], effect: 'MIME allowlist for evidence, proof and ruling uploads.', group: 'files', public: true }),

  // ── Retention ──────────────────────────────────────────────────────────────
  def({ key: 'autoPurgeResolved', type: 'bool', default: false, effect: 'When ON only the most recent N resolved disputes are retained; older ones are archived automatically.', group: 'retention', public: false }),
  def({ key: 'resolvedRetention', type: 'int', default: 20, min: 1, max: 100000, effect: 'Number of resolved disputes retained when auto-purge is enabled.', group: 'retention', public: false, legacyInputId: 's-rret' }),

  // ── Integrations ───────────────────────────────────────────────────────────
  def({ key: 'webhookMaxAttempts', type: 'int', default: 6, min: 1, max: 20, effect: 'Delivery attempts before a webhook is marked permanently failed.', group: 'integrations', public: false }),
  def({ key: 'sandboxAutoSeed', type: 'bool', default: true, effect: 'Seed a fresh demo dispute set for each new sandbox integrator.', group: 'integrations', public: false }),
] as const satisfies readonly ConfigDef[];

export type ConfigKey = (typeof CONFIG_REGISTRY)[number]['key'];

export const CONFIG_BY_KEY: Record<string, ConfigDef> = Object.fromEntries(
  CONFIG_REGISTRY.map((c) => [c.key, c as ConfigDef]),
);

/** All defaults as a plain object — the fallback whenever the DB has no override. */
export const DEFAULT_CONFIG: Record<string, unknown> = Object.fromEntries(
  CONFIG_REGISTRY.map((c) => [c.key, c.default]),
);

export const PUBLIC_CONFIG_KEYS: string[] = CONFIG_REGISTRY.filter((c) => c.public).map((c) => c.key);

/** Validate one config value against its declaration. Returns the coerced value. */
export function validateConfigValue(key: string, raw: unknown): unknown {
  const d = CONFIG_BY_KEY[key];
  if (!d) throw new Error(`Unknown config key: ${key}`);
  switch (d.type) {
    case 'int': {
      const n = z.coerce.number().int().parse(raw);
      if (d.min !== undefined && n < d.min) throw new Error(`${key} must be >= ${d.min}`);
      if (d.max !== undefined && n > d.max) throw new Error(`${key} must be <= ${d.max}`);
      return n;
    }
    case 'float': {
      const n = z.coerce.number().parse(raw);
      if (d.min !== undefined && n < d.min) throw new Error(`${key} must be >= ${d.min}`);
      if (d.max !== undefined && n > d.max) throw new Error(`${key} must be <= ${d.max}`);
      return n;
    }
    case 'bool':
      return z.coerce.boolean().parse(raw);
    case 'string':
      return z.string().parse(raw);
    case 'json':
      return raw;
  }
}

/** Typed accessor used across the server. */
export class ConfigView {
  constructor(private readonly values: Record<string, unknown>) {}
  int(key: ConfigKey | string): number {
    return Number(this.values[key] ?? DEFAULT_CONFIG[key] ?? 0);
  }
  num(key: ConfigKey | string): number {
    return Number(this.values[key] ?? DEFAULT_CONFIG[key] ?? 0);
  }
  bool(key: ConfigKey | string): boolean {
    return Boolean(this.values[key] ?? DEFAULT_CONFIG[key] ?? false);
  }
  str(key: ConfigKey | string): string {
    return String(this.values[key] ?? DEFAULT_CONFIG[key] ?? '');
  }
  json<T>(key: ConfigKey | string): T {
    return (this.values[key] ?? DEFAULT_CONFIG[key]) as T;
  }
  hours(key: ConfigKey | string): number {
    return this.int(key) * 3600_000;
  }
  all(): Record<string, unknown> {
    return { ...DEFAULT_CONFIG, ...this.values };
  }
  publicView(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const k of PUBLIC_CONFIG_KEYS) out[k] = this.values[k] ?? DEFAULT_CONFIG[k];
    return out;
  }
}
