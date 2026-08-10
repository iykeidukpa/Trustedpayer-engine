import {
  AppError,
  SUPERSEDED_NOTE,
  SYS,
  type ConditionDraft,
  type ConditionStatus,
  type PartyRole,
  assertTransition,
  conditionMachine,
  conditionsToSupersede,
  counterpartyOf,
  deadlineIn,
  escrowHeld,
  fmtDT,
  listNames,
} from '@trustedpayer/shared';
import type { Db } from '../db.js';
import { writeAudit } from './audit.service.js';
import { sys } from './chat.service.js';
import { loadConfig } from './config.service.js';
import { cancelJob, scheduleJob } from './scheduler.js';
import { finalizeSettlement } from './settlement.service.js';
import { publishAll } from './realtime.js';
import { enqueueWebhook } from './webhooks.service.js';

type ConditionRow = {
  id: string;
  disputeId: string;
  ownerRole: string;
  verifierRole: string;
  task: string;
  hours: number;
  status: string;
  deadline: Date | null;
  dependsOnId: string | null;
  rejectionCount: number;
  trackType: string | null;
  tier: number;
};

// ── Creation ─────────────────────────────────────────────────────────────────

export interface MaterializeOptions {
  tier: number;
  /** Who signs off. Tier-3 ruling conditions are admin-verified and unappealable. */
  verifierRole?: PartyRole | 'admin';
  arbitrationId?: string | null;
  actorRole: string;
  actorId?: string | null;
}

/**
 * Persists a draft set, resolving `dependsOn` refIds to real ids in one pass. Only rows that start
 * unlocked (`pending`) get a deadline — a `pending_prereq` row's SLA clock starts when it unlocks,
 * never at issuance (master prompt §5).
 */
export async function materializeConditions(
  db: Db,
  disputeId: string,
  drafts: ConditionDraft[],
  opts: MaterializeOptions,
) {
  const existingCount = await db.condition.count({ where: { disputeId } });
  const refToId = new Map<string, string>();
  const created: ConditionRow[] = [];

  for (const [ix, draft] of drafts.entries()) {
    const unlocked = draft.status !== 'pending_prereq';
    const row = await db.condition.create({
      data: {
        disputeId,
        arbitrationId: opts.arbitrationId ?? null,
        ownerRole: draft.owner,
        verifierRole: opts.verifierRole ?? counterpartyOf(draft.owner),
        task: draft.task,
        hours: draft.hours,
        status: draft.status,
        deadline: unlocked ? deadlineIn(draft.hours) : null,
        unlockedAt: unlocked ? new Date() : null,
        trackType: draft.trackType,
        source: draft.source,
        isSupplemental: draft.isSupplemental,
        carriedOver: draft.carriedOver ?? false,
        tier: opts.tier,
        orderIndex: existingCount + ix,
        dependsOnId: draft.dependsOn ? (refToId.get(draft.dependsOn) ?? draft.dependsOn) : null,
      },
    });
    refToId.set(draft.refId, row.id);
    created.push(row as ConditionRow);
    if (unlocked) await scheduleConditionDeadline(db, row.id, row.deadline);
  }

  // Second pass: drafts may reference a refId defined later in the array only via explicit ids.
  for (const row of created) {
    if (row.dependsOnId && refToId.has(row.dependsOnId)) {
      await db.condition.update({
        where: { id: row.id },
        data: { dependsOnId: refToId.get(row.dependsOnId)! },
      });
    }
  }

  await writeAudit(db, {
    disputeId,
    actorRole: opts.actorRole,
    actorId: opts.actorId,
    action: 'conditions.created',
    payload: { count: created.length, tier: opts.tier, ids: created.map((c) => c.id) },
  });
  publishAll(disputeId, 'conditions.updated', { count: created.length });
  return created;
}

const scheduleConditionDeadline = (db: Db, conditionId: string, deadline: Date | null) =>
  deadline
    ? scheduleJob(db, {
        kind: 'condition.deadline',
        uniqueKey: `condition.deadline:${conditionId}`,
        runAt: deadline,
        payload: { conditionId },
      })
    : Promise.resolve(null);

// ── Proof submission & review ────────────────────────────────────────────────

export async function submitProof(
  db: Db,
  input: { conditionId: string; role: PartyRole; note?: string | null; fileIds: string[]; actorId: string },
) {
  const condition = await db.condition.findUnique({
    where: { id: input.conditionId },
    include: { dispute: { select: { id: true, ref: true, sandbox: true, apiKeyId: true } } },
  });
  if (!condition) throw new AppError('CONDITION_NOT_FOUND');
  if (condition.ownerRole !== input.role) throw new AppError('NOT_CONDITION_OWNER');
  if (input.fileIds.length === 0 && !input.note?.trim()) throw new AppError('PROOF_REQUIRED');
  assertTransition(conditionMachine, condition.status as ConditionStatus, 'SUBMIT_PROOF');

  const proof = await db.conditionProof.create({
    data: {
      conditionId: condition.id,
      submittedByRole: input.role,
      note: input.note ?? null,
      ...(input.fileIds.length ? { files: { connect: input.fileIds.map((id) => ({ id })) } } : {}),
    },
    include: { files: true },
  });
  await db.condition.update({ where: { id: condition.id }, data: { status: 'submitted' } });

  await sys(
    db,
    condition.disputeId,
    SYS.conditionProof(
      condition.ownerRole,
      condition.task,
      proof.files.length,
      listNames(proof.files.map((f) => f.fileName)),
      input.note ?? '',
    ),
  );
  // The verifier has a bounded window; silence auto-verifies (source 4187, now server-side).
  const cfg = await loadConfig(db);
  const verifyBy = deadlineIn(cfg.int('verifyHours'));
  await scheduleJob(db, {
    kind: 'condition.autoVerify',
    uniqueKey: `condition.autoVerify:${condition.id}`,
    runAt: verifyBy,
    payload: { conditionId: condition.id },
    disputeId: condition.disputeId,
  });
  await cancelJob(db, `condition.deadline:${condition.id}`);

  await writeAudit(db, {
    disputeId: condition.disputeId,
    actorRole: input.role,
    actorId: input.actorId,
    action: 'condition.proof_submitted',
    payload: { conditionId: condition.id, files: proof.files.length },
  });
  publishAll(condition.disputeId, 'condition.proof_submitted', {
    conditionId: condition.id,
    verifyDeadline: verifyBy.toISOString(),
  });
  await enqueueWebhook(
    'condition.proof_submitted',
    { disputeId: condition.disputeId, conditionId: condition.id, ownerRole: condition.ownerRole },
    { sandbox: condition.dispute.sandbox, apiKeyId: condition.dispute.apiKeyId },
    db,
  );
  return proof;
}

export async function verifyCondition(
  db: Db,
  input: {
    conditionId: string;
    byRole: PartyRole | 'admin';
    actorId: string;
    /** `admin_override` bypasses the normal verifier check (R7). */
    override?: boolean;
    auto?: boolean;
  },
) {
  const condition = await db.condition.findUnique({
    where: { id: input.conditionId },
    include: { dispute: true },
  });
  if (!condition) throw new AppError('CONDITION_NOT_FOUND');
  const isAdmin = input.byRole === 'admin';
  if (!isAdmin && !input.auto && condition.verifierRole !== input.byRole) throw new AppError('NOT_COUNTERPARTY');
  assertTransition(
    conditionMachine,
    condition.status as ConditionStatus,
    isAdmin && input.override ? 'ADMIN_FORCE_VERIFY' : 'VERIFY',
  );

  await db.condition.update({
    where: { id: condition.id },
    data: {
      status: 'verified',
      verifiedAt: new Date(),
      verifiedByRole: input.byRole,
      adminReviewDeadline: null,
    },
  });
  await cancelJob(db, `condition.autoVerify:${condition.id}`);
  await cancelJob(db, `condition.deadline:${condition.id}`);

  const unlocked = await unlockDependents(db, condition.id);
  const all = await db.condition.findMany({ where: { disputeId: condition.disputeId } });
  const stillHeld = escrowHeld(all.map((c) => ({ status: c.status as ConditionStatus })));

  if (input.override && isAdmin) {
    await sys(db, condition.disputeId, SYS.adminForceVerified(condition.task, !stillHeld));
  } else {
    await sys(
      db,
      condition.disputeId,
      SYS.conditionVerified(condition.ownerRole, condition.task, input.auto ? 'system (SLA lapse)' : input.byRole, !stillHeld),
    );
  }
  for (const dep of unlocked) {
    await sys(
      db,
      condition.disputeId,
      SYS.conditionUnlocked(dep.ownerRole, dep.task, fmtDT(dep.deadline)),
      false,
    );
  }

  await writeAudit(db, {
    disputeId: condition.disputeId,
    actorRole: input.byRole,
    actorId: input.actorId,
    action: 'condition.verified',
    payload: { conditionId: condition.id, override: !!input.override, auto: !!input.auto },
  });
  publishAll(condition.disputeId, 'condition.verified', { conditionId: condition.id, escrowHeld: stillHeld });
  await enqueueWebhook(
    'condition.verified',
    { disputeId: condition.disputeId, conditionId: condition.id },
    { sandbox: condition.dispute.sandbox, apiKeyId: condition.dispute.apiKeyId },
    db,
  );

  await evaluateEscrowGate(db, condition.disputeId, input.byRole, input.actorId);
  return { escrowHeld: stillHeld, unlocked };
}

/**
 * Rejection with a bounce limit. Past the limit the condition is LOCKED PENDING ADMIN VERIFICATION
 * at both Tier 2 and Tier 3 — the v220 engine only did this at Tier 2 (defect #20).
 */
export async function rejectCondition(
  db: Db,
  input: { conditionId: string; byRole: PartyRole | 'admin'; reason: string; actorId: string },
) {
  const condition = await db.condition.findUnique({
    where: { id: input.conditionId },
    include: { dispute: true, proofs: { orderBy: { createdAt: 'desc' }, take: 1 } },
  });
  if (!condition) throw new AppError('CONDITION_NOT_FOUND');
  if (input.byRole !== 'admin' && condition.verifierRole !== input.byRole) throw new AppError('NOT_COUNTERPARTY');
  const cfg = await loadConfig(db);
  const limit = cfg.int('conditionRejectionLimit');
  const count = condition.rejectionCount + 1;
  const escalate = count > limit;
  // Second (and further) rejections take the bounce-limit edge; the first uses REJECT.
  assertTransition(
    conditionMachine,
    condition.status as ConditionStatus,
    escalate ? 'REJECT_SECOND' : 'REJECT',
  );

  const latest = condition.proofs[0];
  if (latest) {
    await db.conditionProof.update({
      where: { id: latest.id },
      data: { rejectedAt: new Date(), rejectionReason: input.reason },
    });
  }

  if (escalate) {
    const reviewBy = deadlineIn(cfg.int('conditionAdminReviewHours'));
    await db.condition.update({
      where: { id: condition.id },
      data: { status: 'admin_review', rejectionCount: count, adminReviewDeadline: reviewBy },
    });
    await sys(
      db,
      condition.disputeId,
      SYS.conditionEscalatedRepeatedRejections(
        String(input.byRole),
        condition.ownerRole,
        count,
        cfg.int('conditionAdminReviewHours'),
      ),
    );
    await scheduleJob(db, {
      kind: 'condition.adminReviewDue',
      uniqueKey: `condition.adminReviewDue:${condition.id}`,
      runAt: reviewBy,
      payload: { conditionId: condition.id },
      disputeId: condition.disputeId,
    });
  } else {
    const deadline = deadlineIn(condition.hours);
    await db.condition.update({
      where: { id: condition.id },
      data: { status: 'rejected', rejectionCount: count, deadline },
    });
    await sys(
      db,
      condition.disputeId,
      SYS.conditionRejected(String(input.byRole), condition.ownerRole, count, limit),
    );
    await scheduleConditionDeadline(db, condition.id, deadline);
  }
  await cancelJob(db, `condition.autoVerify:${condition.id}`);

  await writeAudit(db, {
    disputeId: condition.disputeId,
    actorRole: input.byRole,
    actorId: input.actorId,
    action: 'condition.rejected',
    payload: { conditionId: condition.id, rejectionCount: count, escalated: escalate, reason: input.reason },
  });
  publishAll(condition.disputeId, 'condition.rejected', {
    conditionId: condition.id,
    rejectionCount: count,
    escalated: escalate,
  });
  await enqueueWebhook(
    'condition.rejected',
    { disputeId: condition.disputeId, conditionId: condition.id, escalated: escalate },
    { sandbox: condition.dispute.sandbox, apiKeyId: condition.dispute.apiKeyId },
    db,
  );
  return { escalated: escalate, rejectionCount: count };
}

/** Admin verdict on a bounced condition: the proof was genuinely invalid — reset the clock. */
export async function confirmProofInvalid(db: Db, conditionId: string, actorId: string) {
  const condition = await db.condition.findUniqueOrThrow({ where: { id: conditionId } });
  const cfg = await loadConfig(db);
  const deadline = deadlineIn(condition.hours || cfg.int('conditionFulfillmentHours'));
  await db.condition.update({
    where: { id: conditionId },
    data: { status: 'pending', deadline, adminReviewDeadline: null, rejectionCount: 0 },
  });
  await scheduleConditionDeadline(db, conditionId, deadline);
  await cancelJob(db, `condition.adminReviewDue:${conditionId}`);
  await sys(db, condition.disputeId, SYS.adminConfirmedInvalid(condition.ownerRole, condition.hours));
  await writeAudit(db, {
    disputeId: condition.disputeId,
    actorRole: 'admin',
    actorId,
    action: 'condition.confirmed_invalid',
    payload: { conditionId },
  });
  publishAll(condition.disputeId, 'conditions.updated', { conditionId });
}

/** Admin cancels a condition outright; cancelled conditions count as satisfied (R7). */
export async function cancelCondition(db: Db, conditionId: string, actorId: string, note?: string) {
  const condition = await db.condition.findUniqueOrThrow({ where: { id: conditionId } });
  await db.condition.update({
    where: { id: conditionId },
    data: { status: 'cancelled', voidNote: note ?? 'Cancelled by admin' },
  });
  await cancelJob(db, `condition.deadline:${conditionId}`);
  await cancelJob(db, `condition.autoVerify:${conditionId}`);
  await unlockDependents(db, conditionId);
  await sys(db, condition.disputeId, SYS.adminOverrideCancel(condition.task, condition.ownerRole));
  await writeAudit(db, {
    disputeId: condition.disputeId,
    actorRole: 'admin',
    actorId,
    action: 'condition.cancelled',
    payload: { conditionId },
  });
  await evaluateEscrowGate(db, condition.disputeId, 'admin', actorId);
}

/** Admin force-unlock: every locked condition starts running concurrently (R11). */
export async function forceUnlockAll(db: Db, disputeId: string, actorId: string) {
  const locked = await db.condition.findMany({ where: { disputeId, status: 'pending_prereq' } });
  for (const c of locked) {
    const deadline = deadlineIn(c.hours);
    await db.condition.update({
      where: { id: c.id },
      data: { status: 'pending', deadline, unlockedAt: new Date(), dependsOnId: null },
    });
    await scheduleConditionDeadline(db, c.id, deadline);
  }
  if (locked.length) {
    await sys(db, disputeId, SYS.adminForceUnlock(locked.length));
    await writeAudit(db, {
      disputeId,
      actorRole: 'admin',
      actorId,
      action: 'conditions.force_unlocked',
      payload: { count: locked.length },
    });
    publishAll(disputeId, 'conditions.updated', { forceUnlocked: locked.length });
  }
  return locked.length;
}

/** Starts the SLA clock on everything that was waiting for `conditionId`. */
export async function unlockDependents(db: Db, conditionId: string) {
  const dependents = await db.condition.findMany({
    where: { dependsOnId: conditionId, status: 'pending_prereq' },
  });
  const unlocked: { id: string; ownerRole: string; task: string; deadline: Date }[] = [];
  for (const dep of dependents) {
    const deadline = deadlineIn(dep.hours);
    await db.condition.update({
      where: { id: dep.id },
      data: { status: 'pending', deadline, unlockedAt: new Date() },
    });
    await scheduleConditionDeadline(db, dep.id, deadline);
    unlocked.push({ id: dep.id, ownerRole: dep.ownerRole, task: dep.task, deadline });
  }
  return unlocked;
}

// ── Clean slate ──────────────────────────────────────────────────────────────

/**
 * Novatio: a mutual agreement supersedes every unfulfilled condition, whatever route produced it.
 * Verified and waived rows survive untouched so the audit history stays intact (R6).
 */
export async function applyCleanSlate(db: Db, disputeId: string, label: string, actorRole: string, actorId?: string) {
  const conditions = await db.condition.findMany({ where: { disputeId } });
  const doomed = conditionsToSupersede(conditions.map((c) => ({ id: c.id, status: c.status as ConditionStatus })));
  if (doomed.length === 0) return 0;
  await db.condition.updateMany({
    where: { id: { in: doomed.map((c) => c.id) } },
    data: { status: 'void', voidNote: SUPERSEDED_NOTE },
  });
  for (const c of doomed) {
    await cancelJob(db, `condition.deadline:${c.id}`);
    await cancelJob(db, `condition.autoVerify:${c.id}`);
    await cancelJob(db, `condition.adminReviewDue:${c.id}`);
  }
  await sys(db, disputeId, SYS.cleanSlate(label, doomed.length));
  await writeAudit(db, {
    disputeId,
    actorRole,
    actorId,
    action: 'conditions.clean_slate',
    payload: { superseded: doomed.length, note: SUPERSEDED_NOTE, label },
  });
  publishAll(disputeId, 'conditions.updated', { cleanSlate: doomed.length });
  return doomed.length;
}

// ── The escrow gate ──────────────────────────────────────────────────────────

/**
 * Runs after any condition state change. Escrow releases only when the AND-gate over all active
 * conditions is satisfied AND every fee lien has been adjudicated — otherwise the case surfaces
 * the "final adjudication required" state instead of quietly releasing (R18).
 */
export async function evaluateEscrowGate(db: Db, disputeId: string, actorRole: string, actorId?: string | null) {
  const dispute = await db.dispute.findUniqueOrThrow({
    where: { id: disputeId },
    include: {
      conditions: true,
      liens: true,
      adminResolutions: { where: { active: true }, orderBy: { issuedAt: 'desc' }, take: 1 },
      arbitration: { include: { award: true } },
      settlement: true,
    },
  });
  if (dispute.status === 'resolved' || (dispute.settlement && !dispute.settlement.voidedAt)) return { released: false };

  const held = escrowHeld(dispute.conditions.map((c) => ({ status: c.status as ConditionStatus })));
  if (held) return { released: false };

  const unsettledLiens = dispute.liens.filter((l) => l.status === 'held');
  const award = dispute.arbitration?.award;
  const resolution = dispute.adminResolutions[0];

  // A Tier-3 award is self-executing: the arbitrator already allocated fees.
  if (award) {
    await finalizeSettlement(db, {
      disputeId,
      buyerAmount: award.buyerAmount,
      sellerAmount: award.sellerAmount,
      route: 'tier3_conditional_fulfilment',
      actorRole,
      actorId,
      quiet: true,
    });
    return { released: true };
  }

  if (unsettledLiens.length > 0) {
    await sys(
      db,
      disputeId,
      SYS.allConditionsVerifiedFeesOutstanding(unsettledLiens.map((l) => l.type.replace(/_/g, ' '))),
    );
    await db.dispute.update({
      where: { id: disputeId },
      data: { fulfillmentFlowStatus: 'AWAITING_FINAL_ADJUDICATION', version: { increment: 1 } },
    });
    publishAll(disputeId, 'dispute.updated', { reason: 'final_adjudication_required' });
    return { released: false, awaitingFinalAdjudication: true };
  }

  const buyerAmount = resolution?.buyerAmount ?? 0;
  const sellerAmount = resolution?.sellerAmount ?? dispute.amountNgn;
  await finalizeSettlement(db, {
    disputeId,
    buyerAmount,
    sellerAmount,
    route: resolution ? 'admin_resolution_conditions_met' : 'mutual_conditions_met',
    actorRole,
    actorId,
  });
  return { released: true };
}
