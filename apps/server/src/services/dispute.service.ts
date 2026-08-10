import {
  AppError,
  SYS,
  type DisputeStatus,
  type PartyRole,
  cleanText,
  deadlineIn,
  disputeRef,
  escalationFeeFor,
  minLength,
  tier2FeeFor,
} from '@trustedpayer/shared';
import { prisma, type Db } from '../db.js';
import type { AuthUser } from '../plugins/auth.js';
import { writeAudit } from './audit.service.js';
import { sys } from './chat.service.js';
import { loadConfig } from './config.service.js';
import { notify } from './notification.service.js';
import { publishAll } from './realtime.js';
import { cancelDisputeJobs, scheduleJob } from './scheduler.js';
import { placeLien, debit } from './wallet.service.js';
import { enqueueWebhook } from './webhooks.service.js';

export type ViewerRole = PartyRole | 'admin';

export interface DisputeWithParties {
  id: string;
  ref: string;
  buyerId: string;
  sellerId: string;
  status: string;
  tier: number;
  version: number;
  isFrozen: boolean;
  sandbox: boolean;
  apiKeyId: string | null;
  amountNgn: number;
}

/** Resolves the caller's role on a dispute, or throws. Admins are always `admin`. */
export function roleOn(dispute: { buyerId: string; sellerId: string }, user: AuthUser): ViewerRole {
  if (user.role === 'admin' || user.role === 'superadmin') return 'admin';
  if (dispute.buyerId === user.id) return 'buyer';
  if (dispute.sellerId === user.id) return 'seller';
  throw new AppError('NOT_A_PARTY');
}

export function partyRoleOn(dispute: { buyerId: string; sellerId: string }, user: AuthUser): PartyRole {
  const role = roleOn(dispute, user);
  if (role === 'admin') throw new AppError('FORBIDDEN', undefined, 'This action must be taken by a party to the dispute.');
  return role;
}

export const userIdForRole = (dispute: { buyerId: string; sellerId: string }, role: PartyRole): string =>
  role === 'buyer' ? dispute.buyerId : dispute.sellerId;

export async function getDisputeOrThrow(id: string, db: Db = prisma) {
  const dispute = await db.dispute.findUnique({ where: { id } });
  if (!dispute) throw new AppError('DISPUTE_NOT_FOUND');
  return dispute;
}

/**
 * Optimistic concurrency. Clients send the version they read; a mismatch means someone else moved
 * the case underneath them. Unlike the v220 cross-tab merge, a stale write is refused rather than
 * silently reconciled (master prompt §6, §7.4).
 */
export function assertVersion(dispute: { version: number }, expected?: number | null): void {
  if (expected == null) return;
  if (dispute.version !== expected) {
    throw new AppError('VERSION_CONFLICT', { current: dispute.version, provided: expected });
  }
}

/** Tier 3 freezes chat, proposals and revisions; only evidence flows (master prompt §4.4, R12). */
export function assertNotTier3Locked(dispute: { tier: number; isFrozen: boolean; status: string }): void {
  if (dispute.tier === 3 && dispute.isFrozen) throw new AppError('TIER3_LOCKED');
}

export function assertOpen(dispute: { status: string }): void {
  if (dispute.status === 'resolved' || dispute.status === 'closed') throw new AppError('ALREADY_RESOLVED');
}

// ── Creation ─────────────────────────────────────────────────────────────────

export interface CreateDisputeInput {
  transactionId: string;
  reason: string;
  description: string;
  preferredResolution?: string | null;
  openedByRole: PartyRole;
  openedById: string;
  apiKeyId?: string | null;
}

export async function createDispute(db: Db, input: CreateDisputeInput) {
  const description = cleanText(input.description, 4000);
  if (!minLength(description, 10)) {
    throw new AppError('VALIDATION_FAILED', { description: 'Describe the issue (min 10 chars)' });
  }
  const transaction = await db.transaction.findUnique({ where: { id: input.transactionId } });
  if (!transaction) throw new AppError('TRANSACTION_NOT_FOUND');

  const open = await db.dispute.findFirst({
    where: { transactionId: transaction.id, status: { notIn: ['resolved', 'closed'] } },
  });
  if (open) {
    throw new AppError('INVALID_STATUS_TRANSITION', { disputeId: open.id }, 'This transaction already has an open dispute.');
  }

  const cfg = await loadConfig(db);
  const dispute = await db.dispute.create({
    data: {
      ref: disputeRef(),
      transactionId: transaction.id,
      buyerId: transaction.buyerId,
      sellerId: transaction.sellerId,
      amountNgn: transaction.amountNgn,
      reason: input.reason,
      description,
      preferredResolution: input.preferredResolution ?? null,
      status: 'active',
      tier: 1,
      tierExpiry: deadlineIn(cfg.int('tier1Hours')),
      sandbox: transaction.sandbox,
      apiKeyId: input.apiKeyId ?? transaction.apiKeyId,
    },
  });
  await db.transaction.update({ where: { id: transaction.id }, data: { status: 'disputed' } });

  await sys(db, dispute.id, SYS.disputeOpened(input.reason, cfg.int('tier1Hours')));
  await sys(
    db,
    dispute.id,
    SYS.tier2ChargeWarning(cfg.num('tier2FeePercent'), cfg.int('tier2FeeMinNGN')),
    false,
  );

  await scheduleJob(db, {
    kind: 'dispute.tier1Expiry',
    uniqueKey: `dispute.tier1Expiry:${dispute.id}`,
    runAt: dispute.tierExpiry!,
    disputeId: dispute.id,
    payload: { disputeId: dispute.id },
  });

  await writeAudit(db, {
    disputeId: dispute.id,
    actorRole: input.openedByRole,
    actorId: input.openedById,
    action: 'dispute.created',
    payload: { reason: input.reason, amountNgn: dispute.amountNgn },
  });
  const counterpartyId = input.openedByRole === 'buyer' ? dispute.sellerId : dispute.buyerId;
  await notify(db, {
    userId: counterpartyId,
    type: 'dispute.created',
    title: `Dispute opened on ${transaction.reference}`,
    body: `${input.reason}. You have ${cfg.int('tier1Hours')} hours to resolve this directly before Tier 2 escalation.`,
    disputeId: dispute.id,
  });
  await enqueueWebhook(
    'dispute.created',
    {
      disputeId: dispute.id,
      ref: dispute.ref,
      transactionId: transaction.id,
      transactionReference: transaction.reference,
      amountNgn: dispute.amountNgn,
      reason: dispute.reason,
      openedByRole: input.openedByRole,
    },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  return dispute;
}

// ── Status transitions ───────────────────────────────────────────────────────

export async function setStatus(
  db: Db,
  disputeId: string,
  status: DisputeStatus,
  actorRole: string,
  actorId?: string | null,
  extra: Record<string, unknown> = {},
) {
  const dispute = await db.dispute.update({
    where: { id: disputeId },
    data: { status, version: { increment: 1 }, ...extra },
  });
  await writeAudit(db, {
    disputeId,
    actorRole,
    actorId,
    action: 'dispute.status_changed',
    payload: { status, ...extra },
  });
  publishAll(disputeId, 'dispute.status_changed', { status, tier: dispute.tier, version: dispute.version });
  await enqueueWebhook(
    'dispute.status_changed',
    { disputeId, ref: dispute.ref, status, tier: dispute.tier },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  return dispute;
}

export interface EscalateTier2Input {
  disputeId: string;
  byRole: PartyRole | 'system';
  byUserId?: string | null;
  reason?: string | null;
  notes?: string | null;
  /** A party escalating before the Tier-1 window lapses pays the early-escalation fee. */
  early: boolean;
}

/**
 * Tier 1 → Tier 2. A party escalating early pays the escalation fee outright and has the Tier-2
 * fee placed as a lien; the scheduler's automatic escalation charges neither. Both charges draw on
 * unlocked wallet balance only — locked escrow is untouchable (source line 4880).
 */
export async function escalateToTier2(db: Db, input: EscalateTier2Input) {
  const dispute = await getDisputeOrThrow(input.disputeId, db);
  if (dispute.tier >= 2) throw new AppError('INVALID_STATUS_TRANSITION', { tier: dispute.tier });
  assertOpen(dispute);
  const cfg = await loadConfig(db);

  if (input.early && input.byRole !== 'system') {
    const payer = userIdForRole(dispute, input.byRole);
    const escalationFee = escalationFeeFor(dispute.amountNgn, cfg);
    const tier2Fee = tier2FeeFor(dispute.amountNgn, cfg);
    await debit(db, {
      userId: payer,
      type: 'escalation_fee',
      amount: escalationFee,
      memo: `Early escalation fee on ${dispute.ref}`,
      disputeId: dispute.id,
    });
    await placeLien(db, {
      disputeId: dispute.id,
      userId: payer,
      role: input.byRole,
      type: 'tier2_fee',
      amount: tier2Fee,
    });
    await sys(db, dispute.id, SYS.escalationCharges(input.byRole, escalationFee, tier2Fee));
  } else {
    await sys(db, dispute.id, SYS.tier1Expired());
  }

  const tierExpiry = deadlineIn(cfg.int('tier2Days') * 24);
  const updated = await db.dispute.update({
    where: { id: dispute.id },
    data: {
      tier: 2,
      status: 'pending',
      tierExpiry,
      escalationReason: input.reason ?? null,
      escalationNotes: input.notes ? cleanText(input.notes, 2000) : null,
      version: { increment: 1 },
    },
  });
  await scheduleJob(db, {
    kind: 'dispute.tier2Expiry',
    uniqueKey: `dispute.tier2Expiry:${dispute.id}`,
    runAt: tierExpiry,
    disputeId: dispute.id,
    payload: { disputeId: dispute.id },
  });

  await writeAudit(db, {
    disputeId: dispute.id,
    actorRole: input.byRole,
    actorId: input.byUserId,
    action: 'tier.escalated',
    payload: { to: 2, early: input.early, reason: input.reason },
  });
  publishAll(dispute.id, 'tier.escalated', { tier: 2, tierExpiry: tierExpiry.toISOString() });
  await enqueueWebhook(
    'tier.escalated',
    { disputeId: dispute.id, ref: dispute.ref, tier: 2, reason: input.reason ?? null },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  for (const userId of [dispute.buyerId, dispute.sellerId]) {
    await notify(db, {
      userId,
      type: 'tier.escalated',
      title: `Dispute ${dispute.ref} escalated to Tier 2`,
      body: 'An administrator will review the case and issue a resolution.',
      disputeId: dispute.id,
    });
  }
  return updated;
}

/** Closes a dispute without settlement (withdrawal / admin archive). */
export async function closeDispute(db: Db, disputeId: string, actorRole: string, actorId: string, reason: string) {
  await cancelDisputeJobs(db, disputeId);
  const dispute = await db.dispute.update({
    where: { id: disputeId },
    data: { status: 'closed', closedAt: new Date(), tierExpiry: null, version: { increment: 1 } },
  });
  await writeAudit(db, { disputeId, actorRole, actorId, action: 'dispute.closed', payload: { reason } });
  publishAll(disputeId, 'dispute.status_changed', { status: 'closed' });
  await enqueueWebhook(
    'dispute.closed',
    { disputeId, ref: dispute.ref, status: 'closed', reason },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  return dispute;
}
