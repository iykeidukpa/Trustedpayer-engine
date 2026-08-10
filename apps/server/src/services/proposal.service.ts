import {
  AppError,
  NOTICES,
  SYS,
  buildMutualTaskChain,
  calcSplit,
  cleanText,
  counterpartyOf,
  deadlineIn,
  getTypeLabel,
  isPayoutType,
  type PartyRole,
  type ProposalTrack,
  type ResolutionType,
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
import { userIdForRole } from './dispute.service.js';

export interface ProposeInput {
  disputeId: string;
  byRole: PartyRole | 'admin';
  byUserId: string;
  track: ProposalTrack;
  type: ResolutionType;
  buyerAmount?: number;
  sellerAmount?: number;
  conditionText?: string | null;
  turnaroundHours?: number | null;
  notes?: string | null;
  supersedesId?: string | null;
  /** Set when the party knowingly switched the resolution type mid-negotiation (R10). */
  typeChangeConfirmed?: boolean;
}

/**
 * Tables a proposal (or counter-proposal). A new proposal from a party supersedes their side's
 * pending one; a counter supersedes the proposal it answers. The quota is per party per tier.
 */
export async function createProposal(db: Db, input: ProposeInput) {
  const dispute = await db.dispute.findUniqueOrThrow({
    where: { id: input.disputeId },
    include: { proposals: { where: { isActive: true, status: 'pending' } } },
  });
  const cfg = await loadConfig(db);

  if (input.byRole !== 'admin' && cfg.bool('proposalQuotaEnabled')) {
    const used = await db.proposal.count({
      where: { disputeId: dispute.id, proposedByRole: input.byRole, track: { in: ['tier1', 'proposed_changes'] } },
    });
    const max = cfg.int('maxProposalsPerParty');
    if (used >= max) throw new AppError('QUOTA_EXHAUSTED', { used, max });
  }

  const split = calcSplit(input.type, dispute.amountNgn, input.sellerAmount);
  const buyerAmount = input.buyerAmount ?? split.buyerReceives;
  const sellerAmount = input.sellerAmount ?? split.sellerReceives;
  if (buyerAmount + sellerAmount !== dispute.amountNgn) {
    throw new AppError('ALLOCATION_MISMATCH', {
      buyerAmount,
      sellerAmount,
      escrow: dispute.amountNgn,
      sum: buyerAmount + sellerAmount,
    });
  }

  // Only one live proposal per party per track: the previous one is superseded, not duplicated.
  const superseded = dispute.proposals.filter(
    (p) => p.track === input.track && (p.proposedByRole === input.byRole || p.id === input.supersedesId),
  );
  if (superseded.length) {
    await db.proposal.updateMany({
      where: { id: { in: superseded.map((p) => p.id) } },
      data: { status: 'superseded', isActive: false },
    });
    for (const p of superseded) await cancelJob(db, `proposal.consentExpiry:${p.id}`);
  }

  const conditional = !isPayoutType(input.type) || !!input.conditionText;
  const consentDeadline = conditional ? deadlineIn(cfg.int('tier2ConsentHours')) : null;
  const respondDeadline = deadlineIn(cfg.int('ackHours'));

  const proposal = await db.proposal.create({
    data: {
      disputeId: dispute.id,
      track: input.track,
      proposedByRole: input.byRole,
      type: input.type,
      buyerAmount,
      sellerAmount,
      conditionText: input.conditionText ? cleanText(input.conditionText, 2000) : null,
      turnaroundHours: input.turnaroundHours ?? null,
      notes: input.notes ? cleanText(input.notes, 2000) : null,
      status: 'pending',
      workStatus: input.track === 'work' ? 'pending_acceptance' : null,
      consentDeadline,
      respondDeadline,
      supersedesId: input.supersedesId ?? superseded[0]?.id ?? null,
      isActive: true,
    },
  });

  // The proposer is recorded as having accepted their own terms.
  await recordAcceptance(db, dispute.id, 'proposal', proposal.id, input.byRole as PartyRole, false);

  if (superseded.length) await sys(db, dispute.id, SYS.proposalSuperseded(), false);
  await sys(
    db,
    dispute.id,
    SYS.proposalSubmitted(input.byRole, getTypeLabel(input.type), buyerAmount, sellerAmount),
  );
  if (consentDeadline) {
    await scheduleJob(db, {
      kind: 'proposal.consentExpiry',
      uniqueKey: `proposal.consentExpiry:${proposal.id}`,
      runAt: consentDeadline,
      disputeId: dispute.id,
      payload: { proposalId: proposal.id },
    });
  }

  await writeAudit(db, {
    disputeId: dispute.id,
    actorRole: input.byRole,
    actorId: input.byUserId,
    action: 'proposal.created',
    payload: { proposalId: proposal.id, type: input.type, buyerAmount, sellerAmount, track: input.track },
  });
  publishAll(dispute.id, 'proposal.created', { proposalId: proposal.id, type: input.type });
  if (input.byRole !== 'admin') {
    await notify(db, {
      userId: userIdForRole(dispute, counterpartyOf(input.byRole)),
      type: 'proposal.received',
      title: `New proposal on ${dispute.ref}`,
      body: `${getTypeLabel(input.type)} — review, counter or decline.`,
      disputeId: dispute.id,
    });
  }
  return proposal;
}

/**
 * Acceptance registry. Recorded per (subjectType, subjectId, role), so accepting the admin
 * resolution can never block accepting a later counter-proposal (master prompt R8).
 */
export async function recordAcceptance(
  db: Db,
  disputeId: string,
  subjectType: 'proposal' | 'admin_resolution',
  subjectId: string,
  role: PartyRole,
  auto: boolean,
  acknowledged = true,
) {
  return db.acceptance.upsert({
    where: { subjectType_subjectId_role: { subjectType, subjectId, role } },
    create: { disputeId, subjectType, subjectId, role, auto, acknowledged },
    update: {},
  });
}

export interface AcceptInput {
  disputeId: string;
  proposalId: string;
  role: PartyRole;
  userId: string;
  /** The universal acceptance modal's mandatory clean-slate acknowledgement (v211). */
  acknowledged: boolean;
  auto?: boolean;
}

/**
 * The Universal Acceptance Controller (v211). Every acceptance route lands here so the clean-slate
 * policy, the execution track and the audit trail can never diverge between screens.
 */
export async function acceptProposal(db: Db, input: AcceptInput) {
  const proposal = await db.proposal.findUniqueOrThrow({ where: { id: input.proposalId } });
  if (proposal.disputeId !== input.disputeId) throw new AppError('NOT_FOUND');
  if (proposal.status !== 'pending') throw new AppError('INVALID_STATUS_TRANSITION', { status: proposal.status });
  if (!input.acknowledged && !input.auto) throw new AppError('ACKNOWLEDGEMENT_REQUIRED');

  const existing = await db.acceptance.findUnique({
    where: { subjectType_subjectId_role: { subjectType: 'proposal', subjectId: proposal.id, role: input.role } },
  });
  if (existing && !input.auto) throw new AppError('ALREADY_ACCEPTED');

  await recordAcceptance(db, input.disputeId, 'proposal', proposal.id, input.role, !!input.auto);
  const acceptances = await db.acceptance.findMany({
    where: { subjectType: 'proposal', subjectId: proposal.id },
  });
  const roles = new Set(acceptances.map((a) => a.role));
  await db.proposal.update({
    where: { id: proposal.id },
    data: { acceptedByBuyer: roles.has('buyer'), acceptedBySeller: roles.has('seller') },
  });

  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: input.role,
    actorId: input.userId,
    action: input.auto ? 'proposal.auto_accepted' : 'proposal.accepted',
    payload: { proposalId: proposal.id },
  });

  if (!roles.has('buyer') || !roles.has('seller')) {
    publishAll(input.disputeId, 'proposal.accepted', {
      proposalId: proposal.id,
      acceptedBy: [...roles],
      complete: false,
    });
    await notify(db, {
      userId: userIdForRole(
        await db.dispute.findUniqueOrThrow({ where: { id: input.disputeId } }),
        counterpartyOf(input.role),
      ),
      type: 'proposal.accepted',
      title: 'Proposal awaiting your acceptance',
      body: NOTICES.youAcceptedAwaitingOther,
      disputeId: input.disputeId,
    });
    return { complete: false, proposal };
  }

  return executeAcceptedProposal(db, proposal.id, input.userId);
}

/**
 * Both parties have accepted. Clean slate first, then execute the track the resolution type
 * dictates: a payout settles immediately; a work type creates the Tier-1-structured condition chain
 * that gates the escrow.
 */
export async function executeAcceptedProposal(db: Db, proposalId: string, actorId: string) {
  const proposal = await db.proposal.findUniqueOrThrow({
    where: { id: proposalId },
    include: { dispute: true },
  });
  const dispute = proposal.dispute;
  const cfg = await loadConfig(db);
  const label = getTypeLabel(proposal.type);

  await db.proposal.update({
    where: { id: proposal.id },
    data: { status: 'accepted', isActive: false, workStatus: proposal.track === 'work' ? 'in_progress' : null },
  });
  await cancelJob(db, `proposal.consentExpiry:${proposal.id}`);

  // Novatio: the new agreement overwrites every unfulfilled prior condition (R6).
  await applyCleanSlate(db, dispute.id, label, 'system');

  const version = (await db.proposal.count({ where: { disputeId: dispute.id, status: 'accepted' } })) || 1;
  await sys(
    db,
    dispute.id,
    SYS.resolutionAccepted(version, label, proposal.buyerAmount, proposal.sellerAmount, proposal.conditionText ?? ''),
  );

  if (isPayoutType(proposal.type)) {
    await finalizeSettlement(db, {
      disputeId: dispute.id,
      buyerAmount: proposal.buyerAmount,
      sellerAmount: proposal.sellerAmount,
      route: `mutual_${proposal.type}`,
      actorRole: 'system',
      actorId,
      quiet: true,
    });
    publishAll(dispute.id, 'proposal.accepted', { proposalId: proposal.id, complete: true, settled: true });
    return { complete: true, settled: true, proposal };
  }

  const hours = proposal.turnaroundHours ?? cfg.int('conditionFulfillmentHours');
  const drafts = buildMutualTaskChain(proposal.type, hours, 'mutual_appended');
  await materializeConditions(db, dispute.id, drafts, {
    tier: dispute.tier,
    verifierRole: undefined,
    actorRole: 'system',
    actorId,
  });
  await sys(
    db,
    dispute.id,
    SYS.mutualAgreementCleanSlate(drafts.map((d) => d.task), hours),
  );
  if (drafts.length > 1) await sys(db, dispute.id, SYS.sequencedExecution(), false);
  if (proposal.type === 'replacement') {
    await sys(db, dispute.id, SYS.sequentialReplacement(cfg.int('buyerReturnTrackHours')), false);
  }

  await db.dispute.update({
    where: { id: dispute.id },
    data: { status: 'accepted', tierExpiry: null, version: { increment: 1 } },
  });
  publishAll(dispute.id, 'proposal.accepted', { proposalId: proposal.id, complete: true, conditions: drafts.length });
  return { complete: true, settled: false, proposal };
}

export async function declineProposal(
  db: Db,
  input: { disputeId: string; proposalId: string; role: PartyRole; userId: string; category: string; notes?: string },
) {
  const proposal = await db.proposal.findUniqueOrThrow({ where: { id: input.proposalId } });
  if (proposal.status !== 'pending') throw new AppError('INVALID_STATUS_TRANSITION', { status: proposal.status });
  await db.proposal.update({
    where: { id: proposal.id },
    data: {
      status: 'declined',
      isActive: false,
      declineCategory: input.category,
      declineReason: input.notes ? cleanText(input.notes, 1000) : null,
    },
  });
  await cancelJob(db, `proposal.consentExpiry:${proposal.id}`);
  await sys(
    db,
    input.disputeId,
    SYS.proposalDeclined(input.role, getTypeLabel(proposal.type), input.category, input.notes ?? ''),
  );
  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: input.role,
    actorId: input.userId,
    action: 'proposal.declined',
    payload: { proposalId: proposal.id, category: input.category },
  });
  publishAll(input.disputeId, 'proposal.declined', { proposalId: proposal.id });
  return proposal;
}

/**
 * Consent SLA lapse: the counterparty said nothing within the window, so approval is assumed on
 * their behalf and the agreement executes (v210, master prompt R9).
 */
export async function autoAcceptOnConsentLapse(db: Db, proposalId: string) {
  const proposal = await db.proposal.findUnique({ where: { id: proposalId }, include: { dispute: true } });
  if (!proposal || proposal.status !== 'pending' || !proposal.isActive) return null;
  const cfg = await loadConfig(db);
  const accepted = await db.acceptance.findMany({
    where: { subjectType: 'proposal', subjectId: proposal.id },
  });
  const pendingRole: PartyRole = accepted.some((a) => a.role === 'buyer') ? 'seller' : 'buyer';

  await sys(db, proposal.disputeId, SYS.autoAcceptConsentLapsed(pendingRole, cfg.int('tier2ConsentHours')));
  await notify(db, {
    userId: userIdForRole(proposal.dispute, pendingRole),
    type: 'consent.auto_accepted',
    title: 'Consent window lapsed',
    body: 'Approval of the proposed changes was assumed on your behalf and the agreement is now in force.',
    disputeId: proposal.disputeId,
  });
  return acceptProposal(db, {
    disputeId: proposal.disputeId,
    proposalId: proposal.id,
    role: pendingRole,
    userId: userIdForRole(proposal.dispute, pendingRole),
    acknowledged: true,
    auto: true,
  });
}
