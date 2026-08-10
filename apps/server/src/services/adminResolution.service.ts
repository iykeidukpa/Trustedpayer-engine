import {
  AppError,
  SYS,
  type ConditionDraft,
  type ConditionMode,
  type ConditionStatus,
  type ConditionTrackType,
  type PartyRole,
  type ResolutionType,
  type SequencerRow,
  PROTOCOL_BLUEPRINTS,
  chainOntoOriginal,
  cleanText,
  conditionsToSupersede,
  deadlineIn,
  dedupeDrafts,
  escrowHeld,
  feeSplitValid,
  getTypeLabel,
  isPayoutType,
  minLength,
  resolveDefaultOwner,
  resolveDependency,
  restoreMissingCoreNodes,
  sanitizeDependencies,
} from '@trustedpayer/shared';
import type { Db } from '../db.js';
import { writeAudit } from './audit.service.js';
import { sys } from './chat.service.js';
import { applyCleanSlate, materializeConditions } from './condition.service.js';
import { loadConfig } from './config.service.js';
import { notify } from './notification.service.js';
import { publishAll } from './realtime.js';
import { cancelJob, scheduleJob } from './scheduler.js';
import { finalizeSettlement } from './settlement.service.js';
import { settleLien } from './wallet.service.js';

export interface FeeAllocationInput {
  lienType: string;
  buyerBears: number;
  sellerBears: number;
  /** Portion of the hold kept as a penalty; the remainder returns to the payer. */
  capturedAsPenalty: number;
}

export interface IssueResolutionInput {
  disputeId: string;
  adminId: string;
  type: ResolutionType;
  buyerAmount: number;
  sellerAmount: number;
  notes: string;
  conditionText?: string | null;
  mode: ConditionMode;
  /** Additional sequencer rows (v215–v218); the primary condition is `conditionText`. */
  rows?: SequencerRow[];
  primaryOwner?: PartyRole | null;
  primaryHours?: number;
  /** "Assign = Both parties" — duplicate task text across two owners is intentional (R19). */
  assignBoth?: boolean;
  guardrailAcknowledged?: boolean;
  feeAllocations?: FeeAllocationInput[];
  /** Carry the Tier-1 condition forward and chain new work behind it (R20 original-first). */
  carryTier1Condition?: boolean;
}

/**
 * Issues (or re-issues) the Tier-2 admin resolution.
 *
 * Everything the v220 admin screen could express is here: the three condition modes, the dynamic
 * sequencer with its dependency graph, blueprint core-node restoration, duplicate-row dedupe and
 * the fee/penalty allocation. The `immediate` path (R18) fires when the conditions are already
 * satisfied and only the fee adjudication was outstanding.
 */
export async function issueAdminResolution(db: Db, input: IssueResolutionInput) {
  const dispute = await db.dispute.findUniqueOrThrow({
    where: { id: input.disputeId },
    include: { conditions: true, liens: true },
  });
  const notes = cleanText(input.notes, 4000);
  if (!minLength(notes, 20)) {
    throw new AppError('VALIDATION_FAILED', { notes: 'Admin notes required (min 20 chars)' });
  }
  if (input.conditionText != null && input.conditionText !== '' && !minLength(input.conditionText, 10)) {
    throw new AppError('VALIDATION_FAILED', { conditionText: 'Condition required (min 10 chars)' });
  }
  if (input.buyerAmount + input.sellerAmount !== dispute.amountNgn) {
    throw new AppError('ALLOCATION_MISMATCH', {
      buyerAmount: input.buyerAmount,
      sellerAmount: input.sellerAmount,
      escrow: dispute.amountNgn,
      sum: input.buyerAmount + input.sellerAmount,
    });
  }

  const rows = input.rows ?? [];
  const hasConditionWork = rows.length > 0 || !!input.conditionText;
  if (hasConditionWork && !input.guardrailAcknowledged) throw new AppError('GUARDRAIL_REQUIRED');

  const cfg = await loadConfig(db);
  const allowConcurrent = cfg.bool('allowConcurrentTier2Conditions');
  const mode: ConditionMode = allowConcurrent ? input.mode : 'override';

  // Validate the fee allocation against the actual held liens before anything mutates.
  const heldLiens = dispute.liens.filter((l) => l.status === 'held');
  const allocations = input.feeAllocations ?? [];
  for (const alloc of allocations) {
    const lien = heldLiens.find((l) => l.type === alloc.lienType);
    if (!lien) continue;
    if (!feeSplitValid(lien.amount, alloc.buyerBears, alloc.sellerBears)) {
      throw new AppError('FEE_ALLOCATION_MISMATCH', {
        lienType: alloc.lienType,
        total: lien.amount,
        sum: alloc.buyerBears + alloc.sellerBears,
      });
    }
  }

  await db.adminResolution.updateMany({ where: { disputeId: dispute.id, active: true }, data: { active: false } });

  const priorActive = dispute.conditions.filter(
    (c) => !['void', 'cancelled'].includes(c.status) && c.status !== 'verified',
  );
  const originalCondition = dispute.conditions.find((c) => c.carriedOver || c.tier === 1) ?? null;

  if (mode === 'override' && priorActive.length > 0) {
    const doomed = conditionsToSupersede(
      dispute.conditions.map((c) => ({ id: c.id, status: c.status as ConditionStatus })),
    );
    if (doomed.length) {
      await db.condition.updateMany({
        where: { id: { in: doomed.map((c) => c.id) } },
        data: { status: 'void', voidNote: 'NULLIFIED_BY_ADMIN_OVERRIDE' },
      });
      for (const c of doomed) await cancelJob(db, `condition.deadline:${c.id}`);
      await sys(db, dispute.id, SYS.conditionOverride(doomed.length));
    }
  } else if (mode === 'amend') {
    await sys(db, dispute.id, SYS.conditionAmended(), false);
  } else if (mode === 'append' && priorActive.length > 0) {
    await sys(db, dispute.id, SYS.concurrentConditions(priorActive.length), false);
  }

  // ── Build the draft set: primary condition first, then the sequencer rows ──
  const defaultHours = cfg.int('conditionFulfillmentHours');
  const raw = buildDrafts({
    type: input.type,
    primaryTask: input.conditionText ?? null,
    primaryOwner: input.primaryOwner ?? null,
    primaryHours: input.primaryHours ?? defaultHours,
    rows,
    defaultHours,
  });
  const dedupe = dedupeDrafts(raw, { allowDuplicates: input.assignBoth ?? false });
  const restored = restoreMissingCoreNodes(input.type, dedupe.kept, defaultHours);
  const drafts = sanitizeDependencies(restored.drafts);

  if (input.carryTier1Condition && originalCondition && mode === 'append') {
    chainOntoOriginal(drafts, originalCondition.id);
    await sys(db, dispute.id, SYS.sequenceLocked(), false);
    await sys(db, dispute.id, SYS.tier1ConditionCarried(originalCondition.task), false);
  }

  const resolution = await db.adminResolution.create({
    data: {
      disputeId: dispute.id,
      type: input.type,
      buyerAmount: input.buyerAmount,
      sellerAmount: input.sellerAmount,
      notes,
      conditionText: input.conditionText ? cleanText(input.conditionText, 2000) : null,
      mode,
      issuedById: input.adminId,
      immediate: false,
      active: true,
      feeAllocations: {
        create: allocations.map((a) => {
          const lien = heldLiens.find((l) => l.type === a.lienType);
          return {
            lienType: a.lienType,
            total: lien?.amount ?? a.buyerBears + a.sellerBears,
            buyerBears: a.buyerBears,
            sellerBears: a.sellerBears,
            capturedAsPenalty: a.capturedAsPenalty,
            refunded: Math.max(0, (lien?.amount ?? 0) - a.capturedAsPenalty),
          };
        }),
      },
    },
    include: { feeAllocations: true },
  });

  if (drafts.length) {
    await materializeConditions(db, dispute.id, drafts, {
      tier: 2,
      actorRole: 'admin',
      actorId: input.adminId,
    });
    if (restored.restored.length) {
      await sys(db, dispute.id, SYS.coreNodesRestored(restored.restored as string[]), false);
    }
    await sys(
      db,
      dispute.id,
      SYS.conditionStackUpdated(getTypeLabel(input.type), drafts.map((d) => d.trackType ?? 'WORK')),
      false,
    );
  }

  // ── Immediate final adjudication (R18) ──────────────────────────────────
  const conditionsNow = await db.condition.findMany({ where: { disputeId: dispute.id } });
  const stillHeld = escrowHeld(conditionsNow.map((c) => ({ status: c.status as ConditionStatus })));

  if (!stillHeld && (heldLiens.length > 0 || isPayoutType(input.type))) {
    await settleFeeAllocations(db, dispute.id, resolution.id);
    await db.adminResolution.update({ where: { id: resolution.id }, data: { immediate: true } });
    await sys(db, dispute.id, SYS.finalAdjudicationExecuted(input.buyerAmount, input.sellerAmount));
    await finalizeSettlement(db, {
      disputeId: dispute.id,
      buyerAmount: input.buyerAmount,
      sellerAmount: input.sellerAmount,
      route: 'admin_final_adjudication',
      actorRole: 'admin',
      actorId: input.adminId,
      quiet: true,
    });
    await writeAudit(db, {
      disputeId: dispute.id,
      actorRole: 'admin',
      actorId: input.adminId,
      action: 'admin_resolution.final_adjudication',
      payload: { resolutionId: resolution.id },
    });
    publishAll(dispute.id, 'dispute.updated', { reason: 'final_adjudication' });
    return { resolution, immediate: true };
  }

  // ── Normal Tier-2 flow: parties get the response window ─────────────────
  const responseDeadline = deadlineIn(cfg.int('autoEnforceDays') * 24);
  await db.adminResolution.update({ where: { id: resolution.id }, data: { responseDeadline } });
  await db.dispute.update({
    where: { id: dispute.id },
    data: { status: 'pending', tier: Math.max(2, dispute.tier), tierExpiry: responseDeadline, version: { increment: 1 } },
  });
  if (cfg.bool('autoApply')) {
    await scheduleJob(db, {
      kind: 'adminResolution.autoEnforce',
      uniqueKey: `adminResolution.autoEnforce:${resolution.id}`,
      runAt: responseDeadline,
      disputeId: dispute.id,
      payload: { resolutionId: resolution.id },
    });
  }

  await writeAudit(db, {
    disputeId: dispute.id,
    actorRole: 'admin',
    actorId: input.adminId,
    action: 'admin_resolution.issued',
    payload: { resolutionId: resolution.id, type: input.type, mode, conditions: drafts.length },
  });
  publishAll(dispute.id, 'admin_resolution.issued', { resolutionId: resolution.id, type: input.type });
  for (const userId of [dispute.buyerId, dispute.sellerId]) {
    await notify(db, {
      userId,
      type: 'dispute.status_changed',
      title: `Admin resolution issued on ${dispute.ref}`,
      body: `${getTypeLabel(input.type)}. Review and accept, or escalate to Tier 3 arbitration.`,
      disputeId: dispute.id,
    });
  }
  return { resolution, immediate: false };
}

/**
 * Maps the admin form to condition drafts. The primary condition is always ref `P` and the
 * sequencer rows are `R0…Rn`, which is exactly the index space `resolveDependency` expects: a row
 * can only ever depend on something earlier, so a dependency cycle is structurally impossible.
 */
function buildDrafts(args: {
  type: ResolutionType;
  primaryTask: string | null;
  primaryOwner: PartyRole | null;
  primaryHours: number;
  rows: SequencerRow[];
  defaultHours: number;
}): ConditionDraft[] {
  const drafts: ConditionDraft[] = [];
  const refIds = ['P', ...args.rows.map((_, i) => `R${i}`)];

  if (args.primaryTask && args.primaryTask.trim()) {
    drafts.push({
      refId: 'P',
      owner: args.primaryOwner ?? resolveDefaultOwner(args.type),
      task: cleanText(args.primaryTask, 1000),
      hours: args.primaryHours || args.defaultHours,
      status: 'pending',
      dependsOn: null,
      trackType: (PROTOCOL_BLUEPRINTS[args.type]?.[0]?.trackType ?? null) as ConditionTrackType | null,
      evidenceType: 'FILE_UPLOAD',
      isSupplemental: false,
      source: 'admin_original',
    });
  }

  for (const [index, row] of args.rows.entries()) {
    const dependsOn = resolveDependency(row.dependency, index, refIds);
    drafts.push({
      refId: `R${index}`,
      owner: row.owner,
      task: cleanText(row.task, 1000),
      hours: row.hours || args.defaultHours,
      status: dependsOn === null ? 'pending' : 'pending_prereq',
      dependsOn,
      trackType: (row.coreTrackType ?? null) as ConditionTrackType | null,
      evidenceType: 'FILE_UPLOAD',
      isSupplemental: !row.coreTrackType,
      source: 'admin_supplemental',
    });
  }
  return drafts;
}

/** Applies the admin's lien verdicts: capture the penalty share, release the rest. */
export async function settleFeeAllocations(db: Db, disputeId: string, resolutionId: string) {
  const [allocations, liens] = await Promise.all([
    db.feeAllocation.findMany({ where: { adminResolutionId: resolutionId } }),
    db.lien.findMany({ where: { disputeId, status: 'held' } }),
  ]);
  for (const lien of liens) {
    const alloc = allocations.find((a) => a.lienType === lien.type);
    const settled = await settleLien(db, lien.id, alloc?.capturedAsPenalty ?? 0);
    if (lien.type === 'tier2_fee') {
      await sys(
        db,
        disputeId,
        SYS.lienAdjudicated(lien.amount, settled.capturedAmount, settled.refundedAmount, lien.role),
        false,
      );
    } else if (lien.type === 'escalation_fee' && settled.refundedAmount > 0) {
      await sys(db, disputeId, SYS.escalationFeeRefunded(settled.refundedAmount, lien.role), false);
    }
  }
}

/** A party accepts the admin resolution. Both acceptances (or the auto-enforce SLA) settle it. */
export async function acceptAdminResolution(
  db: Db,
  input: { disputeId: string; resolutionId: string; role: PartyRole; userId: string; acknowledged: boolean },
) {
  if (!input.acknowledged) throw new AppError('ACKNOWLEDGEMENT_REQUIRED');
  const resolution = await db.adminResolution.findUniqueOrThrow({ where: { id: input.resolutionId } });
  if (!resolution.active) throw new AppError('INVALID_STATUS_TRANSITION', { reason: 'superseded resolution' });

  const existing = await db.acceptance.findUnique({
    where: {
      subjectType_subjectId_role: { subjectType: 'admin_resolution', subjectId: resolution.id, role: input.role },
    },
  });
  if (existing) throw new AppError('ALREADY_ACCEPTED');

  await db.acceptance.create({
    data: {
      disputeId: input.disputeId,
      subjectType: 'admin_resolution',
      subjectId: resolution.id,
      role: input.role,
      acknowledged: true,
    },
  });
  const accepted = await db.acceptance.findMany({
    where: { subjectType: 'admin_resolution', subjectId: resolution.id },
  });
  const roles = new Set(accepted.map((a) => a.role));
  await db.adminResolution.update({
    where: { id: resolution.id },
    data: { acceptedByBuyer: roles.has('buyer'), acceptedBySeller: roles.has('seller') },
  });
  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: input.role,
    actorId: input.userId,
    action: 'admin_resolution.accepted',
    payload: { resolutionId: resolution.id },
  });
  publishAll(input.disputeId, 'admin_resolution.accepted', {
    resolutionId: resolution.id,
    acceptedBy: [...roles],
  });

  if (!roles.has('buyer') || !roles.has('seller')) return { complete: false };
  return enforceAdminResolution(db, resolution.id, 'both_parties_accepted', input.userId);
}

/**
 * Executes an admin resolution — either because both parties accepted, or because the
 * auto-enforce window lapsed with no response from either side.
 */
export async function enforceAdminResolution(db: Db, resolutionId: string, route: string, actorId?: string | null) {
  const resolution = await db.adminResolution.findUniqueOrThrow({
    where: { id: resolutionId },
    include: { dispute: { include: { conditions: true } } },
  });
  const dispute = resolution.dispute;
  await settleFeeAllocations(db, dispute.id, resolution.id);
  await cancelJob(db, `adminResolution.autoEnforce:${resolution.id}`);

  const held = escrowHeld(dispute.conditions.map((c) => ({ status: c.status as ConditionStatus })));
  if (held) {
    // Conditions still gate the money; the resolution is in force but escrow stays locked.
    await db.dispute.update({
      where: { id: dispute.id },
      data: { status: 'accepted', tierExpiry: null, version: { increment: 1 } },
    });
    await sys(db, dispute.id, SYS.settlementHoldConditionStack());
    publishAll(dispute.id, 'dispute.updated', { reason: 'conditions_outstanding' });
    return { complete: true, settled: false };
  }

  await finalizeSettlement(db, {
    disputeId: dispute.id,
    buyerAmount: resolution.buyerAmount,
    sellerAmount: resolution.sellerAmount,
    route,
    actorRole: 'admin',
    actorId,
    quiet: true,
  });
  return { complete: true, settled: true };
}

/** Scheduler path: nobody responded within `autoEnforceDays`. */
export async function autoEnforce(db: Db, resolutionId: string) {
  const resolution = await db.adminResolution.findUnique({
    where: { id: resolutionId },
    include: { dispute: true },
  });
  if (!resolution || !resolution.active) return null;
  if (resolution.acceptedByBuyer && resolution.acceptedBySeller) return null;
  if (['resolved', 'closed'].includes(resolution.dispute.status)) return null;
  if (resolution.dispute.tier === 3) return null;

  const cfg = await loadConfig(db);
  await sys(
    db,
    resolution.disputeId,
    SYS.autoEnforced(
      cfg.int('autoEnforceDays'),
      getTypeLabel(resolution.type),
      resolution.buyerAmount,
      resolution.sellerAmount,
    ),
  );
  return enforceAdminResolution(db, resolution.id, 'auto_enforced_no_response');
}

/**
 * A party rejects the admin resolution while already at Tier 2. No escalation fee applies — paid
 * escalation is only ever to Tier 3 (source line 1553).
 */
export async function requestAdminReview(
  db: Db,
  input: { disputeId: string; role: PartyRole; userId: string; reason: string },
) {
  await sys(db, input.disputeId, SYS.adminReviewNoCharge(input.role));
  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: input.role,
    actorId: input.userId,
    action: 'admin_resolution.review_requested',
    payload: { reason: input.reason },
  });
  publishAll(input.disputeId, 'dispute.updated', { reason: 'admin_review_requested' });
}
