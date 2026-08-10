import { SYS, transactionFeeFor } from '@trustedpayer/shared';
import type { Db } from '../db.js';
import { writeAudit } from './audit.service.js';
import { sys } from './chat.service.js';
import { loadConfig } from './config.service.js';
import { publishAll } from './realtime.js';
import { credit, recoverCredit, releaseLien } from './wallet.service.js';
import { enqueueWebhook } from './webhooks.service.js';

export interface SettleInput {
  disputeId: string;
  buyerAmount: number;
  sellerAmount: number;
  /** How settlement was reached — recorded verbatim on the ledger for the audit trail. */
  route: string;
  actorRole: string;
  actorId?: string | null;
  /** Suppress the standard closing chat line when the caller narrates its own. */
  quiet?: boolean;
}

/**
 * The one and only path money leaves escrow (v186 model 4). Gross amounts are what the resolution
 * awarded; the platform transaction fee is deducted from each party's gross and the net is credited
 * to their wallet. The v220 disbursement recorded a split but never moved money (defect #8).
 */
export async function finalizeSettlement(db: Db, input: SettleInput) {
  const dispute = await db.dispute.findUniqueOrThrow({
    where: { id: input.disputeId },
    include: { liens: true, settlement: true },
  });
  if (dispute.settlement && !dispute.settlement.voidedAt) return dispute.settlement;

  const cfg = await loadConfig(db);
  const buyerGross = Math.max(0, Math.round(input.buyerAmount));
  const sellerGross = Math.max(0, Math.round(input.sellerAmount));
  const buyerFee = transactionFeeFor(buyerGross, cfg);
  const sellerFee = transactionFeeFor(sellerGross, cfg);
  const buyerNet = buyerGross - buyerFee;
  const sellerNet = sellerGross - sellerFee;

  if (buyerNet > 0) {
    await credit(db, {
      userId: dispute.buyerId,
      type: 'award_credit',
      amount: buyerNet,
      memo: `Dispute ${dispute.ref} settlement (${input.route})`,
      disputeId: dispute.id,
    });
  }
  if (sellerNet > 0) {
    await credit(db, {
      userId: dispute.sellerId,
      type: 'award_credit',
      amount: sellerNet,
      memo: `Dispute ${dispute.ref} settlement (${input.route})`,
      disputeId: dispute.id,
    });
  }

  // Any hold nobody adjudicated is released rather than silently kept.
  for (const lien of dispute.liens.filter((l) => l.status === 'held')) {
    await releaseLien(db, lien.id);
  }

  const settlement = dispute.settlement
    ? await db.settlement.update({
        where: { id: dispute.settlement.id },
        data: {
          buyerGross,
          sellerGross,
          buyerFee,
          sellerFee,
          buyerNet,
          sellerNet,
          route: input.route,
          executedAt: new Date(),
          voidedAt: null,
        },
      })
    : await db.settlement.create({
        data: {
          disputeId: dispute.id,
          buyerGross,
          sellerGross,
          buyerFee,
          sellerFee,
          buyerNet,
          sellerNet,
          route: input.route,
        },
      });

  await db.dispute.update({
    where: { id: dispute.id },
    data: {
      status: 'resolved',
      settlementStatus: 'SETTLED',
      isFrozen: false,
      tierExpiry: null,
      resolvedAt: new Date(),
      version: { increment: 1 },
    },
  });
  await db.transaction.update({
    where: { id: dispute.transactionId },
    data: { status: buyerGross > 0 && sellerGross === 0 ? 'refunded' : 'released' },
  });
  await db.job.updateMany({
    where: { disputeId: dispute.id, status: 'pending' },
    data: { status: 'cancelled' },
  });

  if (!input.quiet) {
    await sys(db, dispute.id, SYS.allConditionsVerifiedReleased(buyerGross, sellerGross));
  }
  await writeAudit(db, {
    disputeId: dispute.id,
    actorRole: input.actorRole,
    actorId: input.actorId,
    action: 'settlement.executed',
    payload: { buyerGross, sellerGross, buyerFee, sellerFee, buyerNet, sellerNet, route: input.route },
  });
  publishAll(dispute.id, 'disbursement.executed', {
    buyerGross,
    sellerGross,
    buyerNet,
    sellerNet,
    route: input.route,
  });
  await enqueueWebhook(
    'disbursement.executed',
    { disputeId: dispute.id, ref: dispute.ref, buyerAmount: buyerGross, sellerAmount: sellerGross, route: input.route },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  await enqueueWebhook(
    'dispute.closed',
    { disputeId: dispute.id, ref: dispute.ref, status: 'resolved' },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  return settlement;
}

/**
 * v181 premature-release reversal. Recovers the wallet credits, voids the settlement and re-locks
 * the principal in arbitration. The Tier-3 filing fee stays paid — it bought a service that was
 * rendered.
 */
export async function reversePrematureRelease(db: Db, disputeId: string, actorName: string, actorId: string) {
  const dispute = await db.dispute.findUniqueOrThrow({
    where: { id: disputeId },
    include: { settlement: true },
  });
  const settlement = dispute.settlement;
  if (!settlement || settlement.voidedAt) return null;

  if (settlement.buyerNet > 0) {
    await recoverCredit(db, {
      userId: dispute.buyerId,
      type: 'award_reversal',
      amount: settlement.buyerNet,
      memo: `Reversal of premature settlement on ${dispute.ref}`,
      disputeId: dispute.id,
    });
  }
  if (settlement.sellerNet > 0) {
    await recoverCredit(db, {
      userId: dispute.sellerId,
      type: 'award_reversal',
      amount: settlement.sellerNet,
      memo: `Reversal of premature settlement on ${dispute.ref}`,
      disputeId: dispute.id,
    });
  }

  await db.settlement.update({ where: { id: settlement.id }, data: { voidedAt: new Date() } });
  await db.dispute.update({
    where: { id: dispute.id },
    data: {
      status: 'pending',
      tier: 3,
      isFrozen: true,
      settlementStatus: 'FROZEN',
      fulfillmentFlowStatus: 'LOCKED_PENDING_ARBITRATION',
      resolvedAt: null,
      version: { increment: 1 },
    },
  });
  await sys(db, dispute.id, SYS.prematureReleaseReversed(actorName));
  await writeAudit(db, {
    disputeId: dispute.id,
    actorRole: 'admin',
    actorId,
    action: 'settlement.reversed',
    payload: { settlementId: settlement.id },
  });
  publishAll(dispute.id, 'dispute.updated', { reason: 'settlement_reversed' });
  return settlement;
}
