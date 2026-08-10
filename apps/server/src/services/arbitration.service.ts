import {
  ARBITRATION_PROVIDERS,
  AppError,
  BRANDING,
  NOTICES,
  SYS,
  type ArbitrationMode,
  type ArbitrationStatus,
  type ConditionDraft,
  type ConditionStatus,
  type DurationUnit,
  type FallbackRulingType,
  type PartyRole,
  arbitrationFeeFor,
  assertTransition,
  arbitrationMachine,
  cleanText,
  counterpartyOf,
  deadlineIn,
  durationToHours,
  escrowHeld,
  fallbackAllocation,
  feeSplitValid,
  fmtDT,
  isInternalArbitrationEligible,
  minLength,
  supplementalRef,
  transmissionRef,
} from '@trustedpayer/shared';
import type { Db } from '../db.js';
import { writeAudit } from './audit.service.js';
import { sys } from './chat.service.js';
import { materializeConditions } from './condition.service.js';
import { loadConfig } from './config.service.js';
import { userIdForRole } from './dispute.service.js';
import { notify } from './notification.service.js';
import { publishAll } from './realtime.js';
import { cancelJob, scheduleJob } from './scheduler.js';
import { finalizeSettlement } from './settlement.service.js';
import { debit } from './wallet.service.js';
import { enqueueWebhook } from './webhooks.service.js';

// ── Escalation ───────────────────────────────────────────────────────────────

export interface EscalateTier3Input {
  disputeId: string;
  byRole: PartyRole;
  userId: string;
  provider: string;
  reason?: string | null;
}

/**
 * Tier 2 → Tier 3. Escalation freezes everything except evidence: chat, proposals and revisions
 * are locked, the escrow principal is frozen, and both parties' proposal quotas are voided.
 */
export async function escalateToTier3(db: Db, input: EscalateTier3Input) {
  const dispute = await db.dispute.findUniqueOrThrow({
    where: { id: input.disputeId },
    include: { arbitration: true },
  });
  if (dispute.arbitration) throw new AppError('ALREADY_ESCALATED');
  if (dispute.status === 'resolved' || dispute.status === 'closed') throw new AppError('ALREADY_RESOLVED');

  const cfg = await loadConfig(db);
  const mode: ArbitrationMode = input.provider === 'internal' ? 'internal' : 'external';
  if (mode === 'internal' && !isInternalArbitrationEligible(dispute.amountNgn, cfg)) {
    throw new AppError('INTERNAL_ARBITRATION_THRESHOLD', {
      threshold: cfg.int('t3InternalThresholdNGN'),
      amount: dispute.amountNgn,
    });
  }
  const providerDef = ARBITRATION_PROVIDERS.find((p) => p.id === input.provider);
  if (!providerDef) throw new AppError('VALIDATION_FAILED', { provider: 'Unknown arbitration provider' });

  const filingFee = arbitrationFeeFor(dispute.amountNgn, mode, cfg);
  const respondingRole = counterpartyOf(input.byRole);

  const arbitration = await db.arbitration.create({
    data: {
      disputeId: dispute.id,
      mode,
      provider: providerDef.id,
      providerName: providerDef.full,
      filingFee,
      initiatedByRole: input.byRole,
      initiatorRole: input.byRole,
      respondingRole,
      status: 'fee_pending',
    },
  });

  await db.dispute.update({
    where: { id: dispute.id },
    data: {
      tier: 3,
      status: 'pending',
      isFrozen: true,
      settlementStatus: 'FROZEN',
      fulfillmentFlowStatus: 'LOCKED_PENDING_ARBITRATION',
      tierExpiry: null,
      escalationReason: input.reason ?? null,
      version: { increment: 1 },
    },
  });
  // Quotas are voided: no proposal survives escalation (source line 2721).
  await db.proposal.updateMany({
    where: { disputeId: dispute.id, isActive: true },
    data: { status: 'superseded', isActive: false },
  });
  await db.job.updateMany({
    where: { disputeId: dispute.id, status: 'pending', kind: { in: ['dispute.tier1Expiry', 'dispute.tier2Expiry'] } },
    data: { status: 'cancelled' },
  });

  await sys(
    db,
    dispute.id,
    mode === 'internal' ? SYS.tier3EscalationInternal(filingFee) : SYS.tier3EscalationExternal(providerDef.full),
  );
  await sys(db, dispute.id, SYS.arbitrationFeeNotice(filingFee), false);
  await sys(db, dispute.id, SYS.escrowFrozen(), false);

  const feeDeadline = deadlineIn(cfg.int('t3FeePaymentHours'));
  await scheduleJob(db, {
    kind: 'arbitration.feeExpiry',
    uniqueKey: `arbitration.feeExpiry:${arbitration.id}`,
    runAt: feeDeadline,
    disputeId: dispute.id,
    payload: { arbitrationId: arbitration.id },
  });

  await writeAudit(db, {
    disputeId: dispute.id,
    actorRole: input.byRole,
    actorId: input.userId,
    action: 'tier.escalated',
    payload: { to: 3, mode, provider: providerDef.id, filingFee },
  });
  publishAll(dispute.id, 'tier.escalated', { tier: 3, mode, provider: providerDef.id, filingFee });
  await enqueueWebhook(
    'tier.escalated',
    { disputeId: dispute.id, ref: dispute.ref, tier: 3, mode, provider: providerDef.id },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  for (const userId of [dispute.buyerId, dispute.sellerId]) {
    await notify(db, {
      userId,
      type: 'tier.escalated',
      title: `Dispute ${dispute.ref} escalated to Tier 3`,
      body: NOTICES.tier3Lock,
      disputeId: dispute.id,
    });
  }
  return arbitration;
}

export async function payFilingFee(db: Db, disputeId: string, role: PartyRole, userId: string) {
  const arbitration = await getArbitrationOrThrow(db, disputeId);
  if (arbitration.depositPaid) throw new AppError('FEE_ALREADY_PAID');
  const dispute = await db.dispute.findUniqueOrThrow({ where: { id: disputeId } });

  await debit(db, {
    userId,
    type: 'arbitration_fee',
    amount: arbitration.filingFee,
    memo: `Tier 3 filing fee on ${dispute.ref}`,
    disputeId,
  });
  assertTransition(arbitrationMachine, arbitration.status as ArbitrationStatus, 'FEE_DEPOSITED');
  const updated = await db.arbitration.update({
    where: { id: arbitration.id },
    data: { depositPaid: true, paidByRole: role, status: 'evidence_gathering' },
  });
  await cancelJob(db, `arbitration.feeExpiry:${arbitration.id}`);
  await sys(db, disputeId, SYS.feeDeposited(arbitration.filingFee));
  await writeAudit(db, {
    disputeId,
    actorRole: role,
    actorId: userId,
    action: 'arbitration.fee_paid',
    payload: { amount: arbitration.filingFee },
  });
  publishAll(disputeId, 'arbitration.updated', { status: updated.status });
  return updated;
}

export async function getArbitrationOrThrow(db: Db, disputeId: string) {
  const arbitration = await db.arbitration.findUnique({ where: { disputeId } });
  if (!arbitration) throw new AppError('ARBITRATION_NOT_FOUND');
  return arbitration;
}

// ── Evidence window & transmission gate ──────────────────────────────────────

export interface WindowState {
  initiatorSubmitted: boolean;
  respondingSubmitted: boolean;
  expired: boolean;
  openedAt: Date | null;
  deadline: Date | null;
  transmissionUnlocked: boolean;
  /** Internal arbitration never transmits; the ruling module unlocks on the same conditions. */
  rulingUnlocked: boolean;
}

export function windowState(a: {
  mode: string;
  status: string;
  initiatorSubmittedAt: Date | null;
  respondingSubmittedAt: Date | null;
  windowOpenedAt: Date | null;
  windowDeadline: Date | null;
  windowExpired: boolean;
}): WindowState {
  const expired = a.windowExpired || (!!a.windowDeadline && a.windowDeadline.getTime() <= Date.now());
  const initiatorSubmitted = !!a.initiatorSubmittedAt;
  const respondingSubmitted = !!a.respondingSubmittedAt;
  const unlocked = initiatorSubmitted && (respondingSubmitted || expired);
  const isInternal = a.mode === 'internal';
  return {
    initiatorSubmitted,
    respondingSubmitted,
    expired,
    openedAt: a.windowOpenedAt,
    deadline: a.windowDeadline,
    transmissionUnlocked: unlocked,
    rulingUnlocked:
      ['transmitted', 'awaiting_supplemental', 'internal_deliberation'].includes(a.status) ||
      (isInternal && unlocked),
  };
}

/**
 * Opens the responding party's SLA window on the initiator's FIRST evidence submission — never
 * before, which is why the UI shows "window not started" until then (R8).
 */
export async function noteEvidenceSubmission(db: Db, disputeId: string, role: PartyRole) {
  const arbitration = await getArbitrationOrThrow(db, disputeId);
  const cfg = await loadConfig(db);
  const isInitiator = arbitration.initiatorRole === role;

  if (isInitiator && !arbitration.initiatorSubmittedAt) {
    const deadline = deadlineIn(cfg.int('t3EvidenceHours'));
    await db.arbitration.update({
      where: { id: arbitration.id },
      data: { initiatorSubmittedAt: new Date(), windowOpenedAt: new Date(), windowDeadline: deadline },
    });
    await sys(
      db,
      disputeId,
      SYS.evidenceWindowNotice(
        arbitration.respondingRole,
        arbitration.initiatorRole,
        cfg.int('t3EvidenceHours'),
        fmtDT(deadline),
      ),
    );
    await scheduleJob(db, {
      kind: 'arbitration.windowExpiry',
      uniqueKey: `arbitration.windowExpiry:${arbitration.id}`,
      runAt: deadline,
      disputeId,
      payload: { arbitrationId: arbitration.id },
    });
    await enqueueWebhook(
      'evidence.window_opened',
      { disputeId, respondingRole: arbitration.respondingRole, deadline: deadline.toISOString() },
      { sandbox: false },
      db,
    );
    publishAll(disputeId, 'evidence.window_opened', {
      respondingRole: arbitration.respondingRole,
      deadline: deadline.toISOString(),
    });
  } else if (!isInitiator && !arbitration.respondingSubmittedAt) {
    await db.arbitration.update({
      where: { id: arbitration.id },
      data: { respondingSubmittedAt: new Date() },
    });
    await sys(db, disputeId, SYS.dossierReady());
    await cancelJob(db, `arbitration.windowExpiry:${arbitration.id}`);
    await maybeRouteInternal(db, disputeId);
  }
}

/** Scheduler path: the responding party ran out of time. */
export async function expireEvidenceWindow(db: Db, arbitrationId: string) {
  const arbitration = await db.arbitration.findUnique({ where: { id: arbitrationId } });
  if (!arbitration || arbitration.windowExpired || arbitration.respondingSubmittedAt) return null;
  await db.arbitration.update({ where: { id: arbitrationId }, data: { windowExpired: true } });
  await sys(db, arbitration.disputeId, SYS.evidenceWindowExpired(arbitration.respondingRole));
  await enqueueWebhook(
    'evidence.window_expired',
    { disputeId: arbitration.disputeId, respondingRole: arbitration.respondingRole },
    { sandbox: false },
    db,
  );
  publishAll(arbitration.disputeId, 'evidence.window_expired', { respondingRole: arbitration.respondingRole });
  await maybeRouteInternal(db, arbitration.disputeId);
  return arbitration;
}

/**
 * Internal arbitration has no external recipient, so it never reaches `transmitted`. Once evidence
 * is complete the case file moves to the senior internal arbitrator and the ruling module unlocks —
 * the v220 code papered over this with a render-time `setTimeout` mutation (defect: source 2891).
 */
async function maybeRouteInternal(db: Db, disputeId: string) {
  const arbitration = await getArbitrationOrThrow(db, disputeId);
  if (arbitration.mode !== 'internal' || arbitration.status !== 'evidence_gathering') return;
  const state = windowState(arbitration);
  if (!state.transmissionUnlocked) return;
  assertTransition(arbitrationMachine, arbitration.status as ArbitrationStatus, 'ROUTE_INTERNAL');
  const ref = transmissionRef();
  await db.arbitration.update({
    where: { id: arbitration.id },
    data: { status: 'internal_deliberation', extRef: ref, unsealedAt: arbitration.unsealedAt ?? new Date() },
  });
  await sys(db, disputeId, SYS.internalRouted(ref));
  publishAll(disputeId, 'arbitration.updated', { status: 'internal_deliberation', extRef: ref });
}

/**
 * Compile & transmit the dossier.
 *
 * 403 unless the caller is the requesting party or an admin; 409 while the responding party's
 * unexpired window is still open and they have not submitted (master prompt §7.2, R2).
 */
export async function transmitDossier(
  db: Db,
  input: { disputeId: string; actorRole: PartyRole | 'admin'; actorId: string; agency: string; agencyEmail?: string | null },
) {
  const arbitration = await getArbitrationOrThrow(db, input.disputeId);
  const dispute = await db.dispute.findUniqueOrThrow({ where: { id: input.disputeId } });
  if (input.actorRole !== 'admin' && input.actorRole !== arbitration.initiatorRole) {
    throw new AppError('NOT_REQUESTING_PARTY', { requestingParty: arbitration.initiatorRole });
  }
  if (!arbitration.depositPaid) throw new AppError('FEE_UNPAID');

  const state = windowState(arbitration);
  if (!state.initiatorSubmitted) throw new AppError('EVIDENCE_INCOMPLETE');
  if (!state.transmissionUnlocked) {
    throw new AppError('EVIDENCE_WINDOW_ACTIVE', {
      respondingRole: arbitration.respondingRole,
      deadline: arbitration.windowDeadline?.toISOString() ?? null,
    });
  }
  assertTransition(arbitrationMachine, arbitration.status as ArbitrationStatus, 'TRANSMIT');

  const ref = transmissionRef();
  const [evidenceCount, mediaCount] = await Promise.all([
    db.evidenceFile.count({ where: { disputeId: input.disputeId, isDossier: false, deletedAt: null } }),
    db.message.count({ where: { disputeId: input.disputeId, isFile: true } }),
  ]);

  const updated = await db.arbitration.update({
    where: { id: arbitration.id },
    data: {
      status: 'transmitted',
      agency: input.agency,
      agencyEmail: input.agencyEmail ?? null,
      extRef: ref,
      transmittedByRole: input.actorRole,
      transmittedAt: new Date(),
      // Monotonic — the vault can never re-seal (source defect #6).
      unsealedAt: arbitration.unsealedAt ?? new Date(),
    },
  });
  await db.arbitrationComm.create({
    data: {
      arbitrationId: arbitration.id,
      direction: 'outbound',
      actorRole: input.actorRole,
      body: `${BRANDING.senderAuthority} transmitted the certified dossier to ${input.agency}. Tracking ref ${ref}.`,
    },
  });
  await sys(db, input.disputeId, SYS.tier3Dispatch(input.agency, ref, evidenceCount, mediaCount));

  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: input.actorRole,
    actorId: input.actorId,
    action: 'dossier.transmitted',
    payload: { ref, agency: input.agency, evidenceCount, mediaCount },
  });
  publishAll(input.disputeId, 'dossier.transmitted', { ref, agency: input.agency, unsealed: true });
  await enqueueWebhook(
    'dossier.transmitted',
    { disputeId: input.disputeId, ref: dispute.ref, trackingRef: ref, agency: input.agency },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  return updated;
}

// ── Supplemental evidence requests ───────────────────────────────────────────

export async function requestSupplemental(
  db: Db,
  input: { disputeId: string; targetRole: PartyRole | 'both'; prompt: string; slaHours?: number; actorId: string },
) {
  const arbitration = await getArbitrationOrThrow(db, input.disputeId);
  const cfg = await loadConfig(db);
  const slaHours = input.slaHours ?? cfg.int('t3SupplementalSlaHours');
  const deadline = deadlineIn(slaHours);
  const ref = supplementalRef();

  const request = await db.supplementalRequest.create({
    data: {
      arbitrationId: arbitration.id,
      ref,
      targetRole: input.targetRole,
      prompt: cleanText(input.prompt, 2000),
      slaHours,
      deadline,
      status: 'awaiting',
    },
  });
  await db.arbitration.update({ where: { id: arbitration.id }, data: { status: 'awaiting_supplemental' } });
  await sys(
    db,
    input.disputeId,
    SYS.arbitratorEvidenceRequest(ref, input.targetRole, request.prompt, slaHours, fmtDT(deadline)),
  );
  await scheduleJob(db, {
    kind: 'arbitration.supplementalExpiry',
    uniqueKey: `arbitration.supplementalExpiry:${request.id}`,
    runAt: deadline,
    disputeId: input.disputeId,
    payload: { requestId: request.id },
  });
  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: 'admin',
    actorId: input.actorId,
    action: 'arbitration.supplemental_requested',
    payload: { ref, targetRole: input.targetRole, slaHours },
  });
  publishAll(input.disputeId, 'arbitration.updated', { supplementalRef: ref });
  return request;
}

export async function noteSupplementalResponse(db: Db, requestId: string, role: PartyRole, refs: string) {
  const request = await db.supplementalRequest.findUniqueOrThrow({
    where: { id: requestId },
    include: { arbitration: true },
  });
  const responded = [...new Set([...request.respondedRoles, role])];
  const complete = request.targetRole === 'both' ? responded.length >= 2 : responded.includes(request.targetRole);
  await db.supplementalRequest.update({
    where: { id: requestId },
    data: { respondedRoles: responded, status: complete ? 'submitted' : 'partial' },
  });
  await sys(db, request.arbitration.disputeId, SYS.supplementalReceived(role, refs));
  if (complete) {
    await cancelJob(db, `arbitration.supplementalExpiry:${requestId}`);
    await db.arbitration.update({
      where: { id: request.arbitrationId },
      data: { status: request.arbitration.mode === 'internal' ? 'internal_deliberation' : 'transmitted' },
    });
  }
}

/** SLA breach on a supplemental request enables an adverse inference against the defaulter. */
export async function expireSupplemental(db: Db, requestId: string) {
  const request = await db.supplementalRequest.findUnique({
    where: { id: requestId },
    include: { arbitration: true },
  });
  if (!request || request.status === 'submitted') return null;
  const missing =
    request.targetRole === 'both'
      ? (['buyer', 'seller'] as PartyRole[]).filter((r) => !request.respondedRoles.includes(r))
      : request.respondedRoles.includes(request.targetRole)
        ? []
        : [request.targetRole];
  await db.supplementalRequest.update({ where: { id: requestId }, data: { status: 'expired' } });
  if (missing.length) {
    await sys(db, request.arbitration.disputeId, SYS.autoDefaultBreach(request.ref, missing.join(', ')));
  }
  await db.arbitration.update({
    where: { id: request.arbitrationId },
    data: { status: request.arbitration.mode === 'internal' ? 'internal_deliberation' : 'transmitted' },
  });
  publishAll(request.arbitration.disputeId, 'arbitration.updated', { supplementalExpired: request.ref });
  return request;
}

// ── Ruling ───────────────────────────────────────────────────────────────────

export interface RulingConditionInput {
  ownerRole: PartyRole;
  task: string;
  value: number;
  unit: DurationUnit;
}

export interface DeliverRulingInput {
  disputeId: string;
  actorId: string;
  buyerAmount: number;
  sellerAmount: number;
  rationale: string;
  feeBearerBuyer: number;
  feeBearerSeller: number;
  fallbackType: FallbackRulingType;
  fallbackBuyerAmount?: number | null;
  fallbackSellerAmount?: number | null;
  defiancePenalty?: number;
  rulingFileId?: string | null;
  conditions?: RulingConditionInput[];
  confirmPhrase: string;
}

/**
 * Delivers the binding award. Funds are NOT disbursed here: either pre-disbursement conditions
 * attach (admin is the sole verifier, unappealable) or the mandatory cooling-off window runs.
 * Delivery unseals the vault for both parties.
 */
export async function deliverRuling(db: Db, input: DeliverRulingInput) {
  if (input.confirmPhrase !== 'CONFIRM') throw new AppError('CONFIRMATION_PHRASE_REQUIRED');
  const arbitration = await getArbitrationOrThrow(db, input.disputeId);
  const dispute = await db.dispute.findUniqueOrThrow({ where: { id: input.disputeId } });
  if (arbitration.status === 'executed') throw new AppError('AWARD_ALREADY_ISSUED');

  const state = windowState(arbitration);
  if (!state.rulingUnlocked) throw new AppError('EVIDENCE_INCOMPLETE');
  if (!input.rulingFileId && arbitration.mode === 'external') throw new AppError('RULING_DOCUMENT_REQUIRED');
  if (!minLength(input.rationale, 10)) {
    throw new AppError('VALIDATION_FAILED', { rationale: 'Describe the basis of the ruling (min 10 chars).' });
  }
  if (input.buyerAmount + input.sellerAmount !== dispute.amountNgn) {
    throw new AppError('ALLOCATION_MISMATCH', {
      buyerAmount: input.buyerAmount,
      sellerAmount: input.sellerAmount,
      escrow: dispute.amountNgn,
      sum: input.buyerAmount + input.sellerAmount,
    });
  }
  if (!feeSplitValid(arbitration.filingFee, input.feeBearerBuyer, input.feeBearerSeller)) {
    throw new AppError('FEE_SPLIT_MISMATCH', {
      fee: arbitration.filingFee,
      sum: input.feeBearerBuyer + input.feeBearerSeller,
    });
  }
  for (const condition of input.conditions ?? []) {
    if (!minLength(condition.task, 10)) {
      throw new AppError('VALIDATION_FAILED', {
        condition:
          'Describe the arbitrator condition (min 10 chars) or set assignment to "No condition".',
      });
    }
  }

  const conditions = input.conditions ?? [];
  assertTransition(
    arbitrationMachine,
    arbitration.status as ArbitrationStatus,
    conditions.length ? 'DELIVER_RULING_CONDITIONAL' : 'DELIVER_RULING',
  );
  const award = await db.arbitrationAward.create({
    data: {
      arbitrationId: arbitration.id,
      type: arbitration.mode === 'internal' ? 'internal_ruling' : 'external_ruling',
      buyerAmount: input.buyerAmount,
      sellerAmount: input.sellerAmount,
      rationale: cleanText(input.rationale, 4000),
      feeBearerBuyer: input.feeBearerBuyer,
      feeBearerSeller: input.feeBearerSeller,
      fallbackType: input.fallbackType,
      fallbackBuyerAmount: input.fallbackBuyerAmount ?? null,
      fallbackSellerAmount: input.fallbackSellerAmount ?? null,
      defiancePenalty: input.defiancePenalty ?? 0,
      rulingFileId: input.rulingFileId ?? null,
    },
  });

  const cfg = await loadConfig(db);
  const nextStatus: ArbitrationStatus = conditions.length ? 't3_conditional' : 'ruling_delivered';
  const coolingOffDeadline = conditions.length ? null : deadlineIn(cfg.int('t3CoolingOffHours'));

  await db.arbitration.update({
    where: { id: arbitration.id },
    data: {
      status: nextStatus,
      coolingOffDeadline,
      unsealedAt: arbitration.unsealedAt ?? new Date(),
    },
  });

  await sys(db, input.disputeId, SYS.rulingDelivered(arbitration.extRef ?? '—', input.buyerAmount, input.sellerAmount));

  if (conditions.length) {
    const drafts: ConditionDraft[] = conditions.map((c, ix) => ({
      refId: `T3_${ix}`,
      owner: c.ownerRole,
      task: cleanText(c.task, 1000),
      hours: durationToHours(c.value, c.unit),
      status: 'pending',
      dependsOn: null,
      trackType: null,
      evidenceType: 'FILE_UPLOAD',
      isSupplemental: false,
      source: 't3_ruling',
    }));
    await materializeConditions(db, input.disputeId, drafts, {
      tier: 3,
      // The admin is the sole verifier of ruling conditions; the decision is unappealable.
      verifierRole: 'admin',
      arbitrationId: arbitration.id,
      actorRole: 'admin',
      actorId: input.actorId,
    });
    for (const [ix, c] of conditions.entries()) {
      await sys(
        db,
        input.disputeId,
        SYS.tier3ConditionsActive(c.ownerRole, drafts[ix]!.task, drafts[ix]!.hours),
        false,
      );
    }
  } else {
    await sys(db, input.disputeId, SYS.coolingOff(cfg.int('t3CoolingOffHours')), false);
    await scheduleJob(db, {
      kind: 'arbitration.coolingOff',
      uniqueKey: `arbitration.coolingOff:${arbitration.id}`,
      runAt: coolingOffDeadline!,
      disputeId: input.disputeId,
      payload: { arbitrationId: arbitration.id },
    });
  }

  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: 'admin',
    actorId: input.actorId,
    action: 'ruling.issued',
    payload: {
      awardId: award.id,
      type: award.type,
      buyerAmount: award.buyerAmount,
      sellerAmount: award.sellerAmount,
      conditions: conditions.length,
    },
  });
  publishAll(input.disputeId, 'ruling.issued', {
    type: award.type,
    buyerAmount: award.buyerAmount,
    sellerAmount: award.sellerAmount,
    status: nextStatus,
    unsealed: true,
  });
  await enqueueWebhook(
    'ruling.issued',
    {
      disputeId: input.disputeId,
      ref: dispute.ref,
      type: award.type,
      buyerAmount: award.buyerAmount,
      sellerAmount: award.sellerAmount,
    },
    { sandbox: dispute.sandbox, apiKeyId: dispute.apiKeyId },
    db,
  );
  for (const userId of [dispute.buyerId, dispute.sellerId]) {
    await notify(db, {
      userId,
      type: 'ruling.issued',
      title: `Arbitration ruling delivered on ${dispute.ref}`,
      body: conditions.length
        ? 'Pre-disbursement conditions apply. Upload proof before the deadline.'
        : NOTICES.coolingOffPanel(award.buyerAmount, award.sellerAmount, cfg.int('t3CoolingOffHours')),
      disputeId: input.disputeId,
    });
  }
  return award;
}

/** Cooling-off lapsed with no conditions outstanding: disburse. */
export async function disburseAward(db: Db, arbitrationId: string, actorId?: string | null) {
  const arbitration = await db.arbitration.findUnique({
    where: { id: arbitrationId },
    include: { award: true, dispute: { include: { conditions: true } } },
  });
  if (!arbitration?.award) return null;
  if (arbitration.status === 'executed') return null;
  const held = escrowHeld(arbitration.dispute.conditions.map((c) => ({ status: c.status as ConditionStatus })));
  if (held) throw new AppError('CONDITIONS_OUTSTANDING');

  await db.arbitration.update({ where: { id: arbitrationId }, data: { status: 'executed' } });
  await sys(
    db,
    arbitration.disputeId,
    SYS.tier3Disbursement(
      arbitration.agency ?? arbitration.providerName,
      arbitration.extRef ?? '—',
      arbitration.award.buyerAmount,
      arbitration.award.sellerAmount,
    ),
  );
  await finalizeSettlement(db, {
    disputeId: arbitration.disputeId,
    buyerAmount: arbitration.award.buyerAmount,
    sellerAmount: arbitration.award.sellerAmount,
    route: arbitration.award.type,
    actorRole: 'admin',
    actorId,
    quiet: true,
  });
  return arbitration;
}

/**
 * A ruling condition's deadline lapsed. If the award named a default fallback it executes
 * immediately (plus any defiance penalty); otherwise the case parks in
 * `AWAITING_ADMIN_DEFAULT_PENALTY` for an officer to impose a policy default (R16).
 */
export async function executeBreachDefault(db: Db, conditionId: string) {
  const condition = await db.condition.findUnique({
    where: { id: conditionId },
    include: { dispute: { include: { arbitration: { include: { award: true } } } } },
  });
  if (!condition) return null;
  const dispute = condition.dispute;
  const award = dispute.arbitration?.award;
  if (!award || dispute.status === 'resolved') return null;
  if (['verified', 'waived', 'cancelled', 'void'].includes(condition.status)) return null;

  await db.condition.update({ where: { id: conditionId }, data: { status: 'void', voidNote: 'BREACHED' } });

  if (award.fallbackType === 'none') {
    await db.dispute.update({
      where: { id: dispute.id },
      data: { fulfillmentFlowStatus: 'AWAITING_ADMIN_DEFAULT_PENALTY', version: { increment: 1 } },
    });
    await sys(db, dispute.id, SYS.arbitrationDefiedNoFallback());
    publishAll(dispute.id, 'dispute.updated', { reason: 'awaiting_admin_default_penalty' });
    return null;
  }

  // A custom split recorded on the award wins over the standard fallback table.
  const base =
    award.fallbackBuyerAmount !== null && award.fallbackSellerAmount !== null
      ? { buyerReceives: award.fallbackBuyerAmount, sellerReceives: award.fallbackSellerAmount }
      : fallbackAllocation(award.fallbackType as 'full_refund' | 'full_release' | 'split', dispute.amountNgn);

  // The defiance penalty moves value from the defying party to the compliant one.
  const penalty = award.defiancePenalty ?? 0;
  const defier = condition.ownerRole as PartyRole;
  const shift = defier === 'buyer' ? -Math.min(penalty, base.buyerReceives) : Math.min(penalty, base.sellerReceives);
  const adjusted = { buyer: base.buyerReceives + shift, seller: base.sellerReceives - shift };

  await db.arbitration.update({ where: { id: dispute.arbitration!.id }, data: { status: 'executed' } });
  await sys(db, dispute.id, SYS.arbitrationDefiedFallback(defier, adjusted.buyer, adjusted.seller, penalty));
  await finalizeSettlement(db, {
    disputeId: dispute.id,
    buyerAmount: adjusted.buyer,
    sellerAmount: adjusted.seller,
    route: 'tier3_default_fallback',
    actorRole: 'system',
    quiet: true,
  });
  await writeAudit(db, {
    disputeId: dispute.id,
    actorRole: 'system',
    action: 'arbitration.default_executed',
    payload: { conditionId, fallbackType: award.fallbackType, penalty },
  });
  return adjusted;
}

/**
 * The Tier 3 filing fee was never deposited. The Tier 2 admin decision becomes legally binding and
 * final, and settlement executes automatically (source line 4243).
 */
export async function expireUnpaidFee(db: Db, arbitrationId: string) {
  const arbitration = await db.arbitration.findUnique({
    where: { id: arbitrationId },
    include: { dispute: { include: { adminResolutions: { where: { active: true }, take: 1 } } } },
  });
  if (!arbitration || arbitration.depositPaid) return null;
  const dispute = arbitration.dispute;
  if (['resolved', 'closed'].includes(dispute.status)) return null;

  await db.arbitration.update({ where: { id: arbitrationId }, data: { status: 'expired_unpaid' } });
  await db.dispute.update({
    where: { id: dispute.id },
    data: { isFrozen: false, settlementStatus: 'PENDING', fulfillmentFlowStatus: null },
  });
  await sys(db, dispute.id, SYS.tier2RulingBinding());

  const resolution = dispute.adminResolutions[0];
  if (resolution) {
    const { enforceAdminResolution } = await import('./adminResolution.service.js');
    await enforceAdminResolution(db, resolution.id, 'tier2_binding_fee_unpaid');
  }
  publishAll(dispute.id, 'arbitration.updated', { status: 'expired_unpaid' });
  return arbitration;
}

export async function addComm(
  db: Db,
  input: { disputeId: string; direction: 'inbound' | 'outbound'; body: string; actorRole: string; actorId: string },
) {
  const arbitration = await getArbitrationOrThrow(db, input.disputeId);
  const comm = await db.arbitrationComm.create({
    data: {
      arbitrationId: arbitration.id,
      direction: input.direction,
      body: cleanText(input.body, 4000),
      actorRole: input.actorRole,
    },
  });
  await sys(db, input.disputeId, SYS.agencyComms(comm.body), false);
  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: input.actorRole,
    actorId: input.actorId,
    action: 'arbitration.comm_logged',
    payload: { direction: input.direction },
  });
  publishAll(input.disputeId, 'arbitration.updated', { comm: comm.id });
  return comm;
}
