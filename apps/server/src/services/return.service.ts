import {
  AppError,
  RETURN_REJECTION_CATEGORIES,
  SYS,
  type PartyRole,
  type ReturnStatus,
  canTransition,
  cleanText,
  deadlineIn,
  returnMachine,
} from '@trustedpayer/shared';
import type { Db } from '../db.js';
import { writeAudit } from './audit.service.js';
import { postMessage, sys } from './chat.service.js';
import { evaluateEscrowGate, verifyCondition } from './condition.service.js';
import { loadConfig } from './config.service.js';
import { publishAll } from './realtime.js';
import { cancelJob, scheduleJob } from './scheduler.js';
import { enqueueWebhook } from './webhooks.service.js';

async function trackOf(db: Db, disputeId: string) {
  return db.returnTrack.upsert({
    where: { disputeId },
    create: { disputeId, status: 'awaiting_buyer_dispatch' },
    update: {},
  });
}

/** Server-side regression guard: a stale client can never move the status backwards (R3). */
function assertReturnTransition(from: string, event: Parameters<typeof canTransition>[2]): void {
  if (!canTransition(returnMachine, from as ReturnStatus, event)) {
    throw new AppError('RETURN_STATUS_REGRESSION', { from, event });
  }
}

export async function submitTracking(
  db: Db,
  input: { disputeId: string; role: PartyRole; userId: string; courier: string; trackingNumber: string },
) {
  if (input.role !== 'buyer') throw new AppError('FORBIDDEN', undefined, 'Only the buyer dispatches the return.');
  const track = await trackOf(db, input.disputeId);
  const resubmission = track.status === 'return_rejected';
  assertReturnTransition(track.status, resubmission ? 'BUYER_RESUBMIT' : 'SUBMIT_TRACKING');

  const cfg = await loadConfig(db);
  const confirmDeadline = deadlineIn(cfg.int('conditionConfirmHours'));
  const updated = await db.returnTrack.update({
    where: { disputeId: input.disputeId },
    data: {
      status: 'return_in_transit',
      courier: cleanText(input.courier, 120),
      trackingNumber: cleanText(input.trackingNumber, 120),
      dispatchedAt: new Date(),
      sellerConfirmDeadline: confirmDeadline,
      attempts: { increment: 1 },
      rejectionCategory: null,
      rejectionNotes: null,
    },
  });

  await sys(
    db,
    input.disputeId,
    resubmission
      ? SYS.returnResubmitted(updated.trackingNumber!, updated.courier!)
      : SYS.returnTrackingSubmitted(updated.trackingNumber!, updated.courier!),
  );
  await scheduleJob(db, {
    kind: 'return.confirmExpiry',
    uniqueKey: `return.confirmExpiry:${input.disputeId}`,
    runAt: confirmDeadline,
    disputeId: input.disputeId,
    payload: { disputeId: input.disputeId },
  });

  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: input.role,
    actorId: input.userId,
    action: 'return.dispatched',
    payload: { courier: updated.courier, trackingNumber: updated.trackingNumber, resubmission },
  });
  publishAll(input.disputeId, 'return.dispatched', {
    status: updated.status,
    courier: updated.courier,
    trackingNumber: updated.trackingNumber,
    sellerConfirmDeadline: confirmDeadline.toISOString(),
  });
  const dispute = await db.dispute.findUniqueOrThrow({ where: { id: input.disputeId } });
  await enqueueWebhook(
    'return.dispatched',
    { disputeId: input.disputeId, ref: dispute.ref, courier: updated.courier, trackingNumber: updated.trackingNumber },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  return updated;
}

export async function confirmReceipt(
  db: Db,
  input: { disputeId: string; role: PartyRole | 'admin'; userId: string; fileIds?: string[]; auto?: boolean },
) {
  const track = await trackOf(db, input.disputeId);
  assertReturnTransition(track.status, 'SELLER_CONFIRM');
  const updated = await db.returnTrack.update({
    where: { disputeId: input.disputeId },
    data: { status: 'completed', sellerConfirmDeadline: null },
  });
  await cancelJob(db, `return.confirmExpiry:${input.disputeId}`);

  // Confirming receipt satisfies the RETURN_ITEM condition, which unlocks any chained track.
  const returnCondition = await db.condition.findFirst({
    where: {
      disputeId: input.disputeId,
      trackType: { in: ['RETURN_ITEM', 'RETURN'] },
      status: { notIn: ['verified', 'void', 'cancelled', 'waived'] },
    },
  });
  if (returnCondition) {
    await verifyCondition(db, {
      conditionId: returnCondition.id,
      byRole: input.role === 'admin' ? 'admin' : 'seller',
      actorId: input.userId,
      auto: input.auto,
    });
  } else {
    await evaluateEscrowGate(db, input.disputeId, String(input.role), input.userId);
  }

  await sys(
    db,
    input.disputeId,
    input.auto ? SYS.buyerReturnAutoVerified() : SYS.buyerReturnVerified(String(input.role)),
  );
  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: String(input.role),
    actorId: input.userId,
    action: 'return.confirmed',
    payload: { auto: !!input.auto },
  });
  publishAll(input.disputeId, 'return.confirmed', { status: updated.status, auto: !!input.auto });
  const dispute = await db.dispute.findUniqueOrThrow({ where: { id: input.disputeId } });
  await enqueueWebhook(
    'return.confirmed',
    { disputeId: input.disputeId, ref: dispute.ref, auto: !!input.auto },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  return updated;
}

export async function rejectReturn(
  db: Db,
  input: {
    disputeId: string;
    role: PartyRole;
    userId: string;
    category: string;
    notes: string;
    fileIds?: string[];
  },
) {
  if (input.role !== 'seller') throw new AppError('FORBIDDEN', undefined, 'Only the seller can reject a return.');
  const category = RETURN_REJECTION_CATEGORIES.find((c) => c.id === input.category);
  if (!category) throw new AppError('VALIDATION_FAILED', { category: 'Unknown rejection category' });
  const notes = cleanText(input.notes, 2000);
  if (notes.length < 10) {
    throw new AppError('VALIDATION_FAILED', { notes: 'Explain the rejection (min 10 chars)' });
  }
  if (category.evidenceRequired && (input.fileIds ?? []).length === 0) {
    throw new AppError('PROOF_REQUIRED', { category: category.id });
  }

  const track = await trackOf(db, input.disputeId);
  assertReturnTransition(track.status, 'SELLER_REJECT');
  const updated = await db.returnTrack.update({
    where: { disputeId: input.disputeId },
    data: {
      status: 'return_rejected',
      rejectionCategory: category.id,
      rejectionNotes: notes,
      sellerConfirmDeadline: null,
    },
  });
  await cancelJob(db, `return.confirmExpiry:${input.disputeId}`);

  await sys(db, input.disputeId, SYS.returnRejected(category.label, notes));
  if (input.fileIds?.length) {
    // Rejection evidence lands in the thread so the buyer can actually see what was claimed (R3).
    await postMessage(db, {
      disputeId: input.disputeId,
      senderRole: 'seller',
      senderId: input.userId,
      text: null,
      fileIds: input.fileIds,
      fileNote: `Return rejection evidence — ${category.short}`,
    });
  }

  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: input.role,
    actorId: input.userId,
    action: 'return.rejected',
    payload: { category: category.id, notes, files: input.fileIds?.length ?? 0 },
  });
  publishAll(input.disputeId, 'return.rejected', {
    status: updated.status,
    category: category.id,
    notes,
  });
  const dispute = await db.dispute.findUniqueOrThrow({ where: { id: input.disputeId } });
  await enqueueWebhook(
    'return.rejected',
    { disputeId: input.disputeId, ref: dispute.ref, category: category.id },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  return updated;
}

/** Seller waives the return requirement and accepts the loss (dual-track replacement). */
export async function waiveReturn(db: Db, disputeId: string, userId: string) {
  const condition = await db.condition.findFirst({
    where: { disputeId, trackType: { in: ['RETURN_ITEM', 'RETURN'] }, status: { notIn: ['verified', 'void'] } },
  });
  if (condition) {
    await db.condition.update({ where: { id: condition.id }, data: { status: 'waived' } });
    await cancelJob(db, `condition.deadline:${condition.id}`);
    const { unlockDependents } = await import('./condition.service.js');
    await unlockDependents(db, condition.id);
  }
  await db.returnTrack.updateMany({ where: { disputeId }, data: { status: 'completed' } });
  await sys(db, disputeId, SYS.buyerReturnWaived());
  await writeAudit(db, { disputeId, actorRole: 'seller', actorId: userId, action: 'return.waived', payload: {} });
  await evaluateEscrowGate(db, disputeId, 'seller', userId);
  publishAll(disputeId, 'return.confirmed', { waived: true });
}
