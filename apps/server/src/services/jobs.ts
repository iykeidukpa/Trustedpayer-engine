import { SYS, escrowHeld, type ConditionStatus } from '@trustedpayer/shared';
import { prisma } from '../db.js';
import { autoEnforce } from './adminResolution.service.js';
import {
  disburseAward,
  executeBreachDefault,
  expireEvidenceWindow,
  expireSupplemental,
  expireUnpaidFee,
} from './arbitration.service.js';
import { sys } from './chat.service.js';
import { evaluateEscrowGate, verifyCondition } from './condition.service.js';
import { loadConfig } from './config.service.js';
import { escalateToTier2 } from './dispute.service.js';
import { notify } from './notification.service.js';
import { autoAcceptOnConsentLapse } from './proposal.service.js';
import { publishAll } from './realtime.js';
import { confirmReceipt } from './return.service.js';
import { registerJobHandler } from './scheduler.js';

/**
 * Every SLA in the engine, as a scheduler handler.
 *
 * The v220 build ran these as two `setInterval` sweeps in the browser, so a deadline only fired if
 * someone happened to have a tab open — and the two sweeps disagreed about the Tier-2 window
 * (source defects #13, #14). Here each deadline is one row, one handler, one outcome.
 */
export function registerJobHandlers(): void {
  // ── Tier 1 → Tier 2 ────────────────────────────────────────────────────────
  registerJobHandler('dispute.tier1Expiry', async (payload) => {
    const disputeId = String(payload.disputeId);
    const dispute = await prisma.dispute.findUnique({
      where: { id: disputeId },
      include: { proposals: { where: { isActive: true, track: 'work' } } },
    });
    if (!dispute || dispute.tier !== 1 || ['resolved', 'closed'].includes(dispute.status)) return;
    const cfg = await loadConfig();
    if (!cfg.bool('autoEscalate')) return;

    // An in-flight work track buys 24 more hours rather than escalating mid-fulfilment.
    const activeWork = dispute.proposals.find((p) =>
      ['in_progress', 'proof_submitted', 'awaiting_return'].includes(p.workStatus ?? ''),
    );
    if (activeWork) {
      const extended = new Date(Date.now() + 24 * 3600_000);
      await prisma.dispute.update({ where: { id: disputeId }, data: { tierExpiry: extended } });
      await prisma.job.updateMany({
        where: { uniqueKey: `dispute.tier1Expiry:${disputeId}` },
        data: { status: 'pending', runAt: extended },
      });
      await sys(prisma, disputeId, SYS.tier1Extended(activeWork.workStatus ?? 'in progress'), false);
      return;
    }
    await escalateToTier2(prisma, { disputeId, byRole: 'system', early: false });
  });

  // ── Tier 2 window ─────────────────────────────────────────────────────────
  registerJobHandler('dispute.tier2Expiry', async (payload) => {
    const disputeId = String(payload.disputeId);
    const dispute = await prisma.dispute.findUnique({
      where: { id: disputeId },
      include: { adminResolutions: { where: { active: true }, take: 1 } },
    });
    if (!dispute || ['resolved', 'closed'].includes(dispute.status) || dispute.tier !== 2) return;
    const resolution = dispute.adminResolutions[0];
    if (resolution) {
      await autoEnforce(prisma, resolution.id);
      return;
    }
    // No resolution was ever issued — surface it rather than letting the case rot silently.
    const admins = await prisma.user.findMany({ where: { role: { in: ['admin', 'superadmin'] } } });
    for (const admin of admins) {
      await notify(prisma, {
        userId: admin.id,
        type: 'sla.warning',
        title: `Tier 2 SLA breached on ${dispute.ref}`,
        body: 'The Tier 2 response window lapsed with no admin resolution issued.',
        disputeId,
      });
    }
  });

  registerJobHandler('adminResolution.autoEnforce', async (payload) => {
    await autoEnforce(prisma, String(payload.resolutionId));
  });

  // ── Proposals ─────────────────────────────────────────────────────────────
  registerJobHandler('proposal.consentExpiry', async (payload) => {
    await autoAcceptOnConsentLapse(prisma, String(payload.proposalId));
  });

  // ── Conditions ────────────────────────────────────────────────────────────
  registerJobHandler('condition.deadline', async (payload) => {
    const conditionId = String(payload.conditionId);
    const condition = await prisma.condition.findUnique({
      where: { id: conditionId },
      include: { dispute: true },
    });
    if (!condition) return;
    if (['verified', 'waived', 'void', 'cancelled', 'submitted', 'admin_review'].includes(condition.status)) return;

    if (condition.tier === 3) {
      await executeBreachDefault(prisma, conditionId);
      return;
    }
    // Tier 1/2: the waiting party may report non-fulfilment; the case does not self-resolve.
    await sys(
      prisma,
      condition.disputeId,
      SYS.fulfillmentDeadlineBreached(condition.trackType ?? 'condition', condition.ownerRole),
    );
    await notify(prisma, {
      userId: condition.ownerRole === 'buyer' ? condition.dispute.buyerId : condition.dispute.sellerId,
      type: 'sla.warning',
      title: 'Fulfilment deadline missed',
      body: `The deadline for "${condition.task}" has passed. The other party may now report non-fulfilment.`,
      disputeId: condition.disputeId,
    });
    publishAll(condition.disputeId, 'conditions.updated', { breached: conditionId });
  });

  registerJobHandler('condition.autoVerify', async (payload) => {
    const conditionId = String(payload.conditionId);
    const condition = await prisma.condition.findUnique({ where: { id: conditionId } });
    if (!condition || condition.status !== 'submitted') return;

    const siblings = await prisma.condition.findMany({ where: { disputeId: condition.disputeId } });
    const others = siblings.filter((c) => c.id !== condition.id);
    await verifyCondition(prisma, {
      conditionId,
      byRole: condition.verifierRole === 'admin' ? 'admin' : (condition.verifierRole as 'buyer' | 'seller'),
      actorId: 'system',
      auto: true,
    });
    // The v220 sweep released funds here without consulting the rest of the stack (defect #13).
    if (escrowHeld(others.map((c) => ({ status: c.status as ConditionStatus })))) {
      await sys(prisma, condition.disputeId, SYS.autoReleaseHeld());
    }
  });

  registerJobHandler('condition.adminReviewDue', async (payload) => {
    const condition = await prisma.condition.findUnique({ where: { id: String(payload.conditionId) } });
    if (!condition || condition.status !== 'admin_review') return;
    const admins = await prisma.user.findMany({ where: { role: { in: ['admin', 'superadmin'] } } });
    for (const admin of admins) {
      await notify(prisma, {
        userId: admin.id,
        type: 'condition.escalated',
        title: 'Condition awaiting binding admin verification',
        body: `"${condition.task}" hit the rejection bounce limit and the review deadline has now passed.`,
        disputeId: condition.disputeId,
      });
    }
  });

  // ── Return logistics ──────────────────────────────────────────────────────
  registerJobHandler('return.confirmExpiry', async (payload) => {
    const disputeId = String(payload.disputeId);
    const track = await prisma.returnTrack.findUnique({ where: { disputeId } });
    if (!track || track.status !== 'return_in_transit') return;
    await confirmReceipt(prisma, { disputeId, role: 'seller', userId: 'system', auto: true });
  });

  // ── Tier 3 ────────────────────────────────────────────────────────────────
  registerJobHandler('arbitration.feeExpiry', async (payload) => {
    await expireUnpaidFee(prisma, String(payload.arbitrationId));
  });

  registerJobHandler('arbitration.windowExpiry', async (payload) => {
    await expireEvidenceWindow(prisma, String(payload.arbitrationId));
  });

  registerJobHandler('arbitration.supplementalExpiry', async (payload) => {
    await expireSupplemental(prisma, String(payload.requestId));
  });

  registerJobHandler('arbitration.coolingOff', async (payload) => {
    await disburseAward(prisma, String(payload.arbitrationId));
  });

  // ── Housekeeping ──────────────────────────────────────────────────────────
  registerJobHandler('dispute.evaluateGate', async (payload) => {
    await evaluateEscrowGate(prisma, String(payload.disputeId), 'system');
  });
}
