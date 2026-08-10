import {
  type ConditionStatus,
  type DisputeCapabilities,
  type DisputeDTO,
  type PartyRole,
  escrowHeld,
  getTypeLabel,
} from '@trustedpayer/shared';
import { prisma, type Db } from '../db.js';
import { windowState } from '../services/arbitration.service.js';
import { isVaultSealed, visibleToViewer } from '../services/evidence.service.js';
import { loadConfig } from '../services/config.service.js';

export type Viewer = PartyRole | 'admin';

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export async function loadDisputeForViewer(disputeId: string, db: Db = prisma) {
  return db.dispute.findUnique({
    where: { id: disputeId },
    include: {
      buyer: { select: { id: true, name: true, email: true } },
      seller: { select: { id: true, name: true, email: true } },
      proposals: { orderBy: { createdAt: 'desc' } },
      conditions: {
        orderBy: { orderIndex: 'asc' },
        include: { proofs: { include: { files: true }, orderBy: { createdAt: 'asc' } } },
      },
      adminResolutions: {
        where: { active: true },
        take: 1,
        include: { feeAllocations: true, issuedBy: { select: { name: true } } },
      },
      arbitration: {
        include: {
          award: { include: { rulingFile: true } },
          comms: { orderBy: { createdAt: 'asc' } },
          supplementals: { orderBy: { createdAt: 'asc' } },
        },
      },
      evidenceFiles: { where: { deletedAt: null }, include: { file: true }, orderBy: { createdAt: 'asc' } },
      returnTrack: true,
      liens: true,
      settlement: true,
    },
  });
}

export type LoadedDispute = NonNullable<Awaited<ReturnType<typeof loadDisputeForViewer>>>;

/**
 * Serializes a dispute FOR ONE VIEWER. Secrecy is applied here rather than in each route so that
 * "which endpoint asked" can never change what a party is allowed to see (master prompt §7.1,
 * defence in depth).
 */
export async function serializeDispute(d: LoadedDispute, viewer: Viewer, db: Db = prisma): Promise<DisputeDTO> {
  const cfg = await loadConfig(db);
  const arbitration = d.arbitration;
  const sealed = isVaultSealed(arbitration);
  // Two different questions, easy to conflate: `gated` is whether outstanding conditions block a
  // release, `funded` is whether the money is still in escrow at all.
  const gated = escrowHeld(d.conditions.map((c) => ({ status: c.status as ConditionStatus })));
  const funded = !d.settlement || !!d.settlement.voidedAt;
  const window = arbitration ? windowState(arbitration) : null;

  const proposals = d.proposals.map(serializeProposal);
  const activeProposal = proposals.find((p) => p.status === 'pending' && p.track !== 'work') ?? null;
  const activeWorkProposal = proposals.find((p) => p.track === 'work' && p.status === 'pending') ?? null;

  const maxProposals = cfg.int('maxProposalsPerParty');
  const quotaEnabled = cfg.bool('proposalQuotaEnabled') && d.tier < 3;
  const usedBy = (role: PartyRole) => proposals.filter((p) => p.proposedByRole === role && p.track !== 'work').length;

  const resolution = d.adminResolutions[0] ?? null;
  const evidence = visibleToViewer(d.evidenceFiles, viewer, sealed);

  return {
    id: d.id,
    ref: d.ref,
    version: d.version,
    transactionId: d.transactionId,
    status: d.status as DisputeDTO['status'],
    tier: d.tier as DisputeDTO['tier'],
    amountNgn: d.amountNgn,
    reason: d.reason,
    description: d.description,
    preferredResolution: d.preferredResolution as DisputeDTO['preferredResolution'],
    buyer: d.buyer,
    seller: d.seller,
    buyerName: d.buyer.name,
    sellerName: d.seller.name,
    viewerRole: viewer,
    tierExpiry: iso(d.tierExpiry),
    isFrozen: d.isFrozen,
    settlementStatus: d.settlementStatus,
    escrowHeld: funded,
    unreadCount: 0,
    sandbox: d.sandbox,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
    resolvedAt: iso(d.resolvedAt),
    proposalQuota: {
      buyer: { used: usedBy('buyer'), max: maxProposals, enabled: quotaEnabled },
      seller: { used: usedBy('seller'), max: maxProposals, enabled: quotaEnabled },
    },
    activeProposal,
    activeWorkProposal,
    proposals,
    conditions: d.conditions.map(serializeCondition),
    adminResolution: resolution
      ? {
          id: resolution.id,
          disputeId: d.id,
          type: resolution.type as DisputeDTO['preferredResolution'] as never,
          buyerAmount: resolution.buyerAmount,
          sellerAmount: resolution.sellerAmount,
          notes: resolution.notes,
          conditionText: resolution.conditionText,
          issuedByName: resolution.issuedBy?.name ?? 'Administrator',
          issuedAt: resolution.issuedAt.toISOString(),
          immediate: resolution.immediate,
          acceptedByBuyer: resolution.acceptedByBuyer,
          acceptedBySeller: resolution.acceptedBySeller,
          responseDeadline: iso(resolution.responseDeadline),
          feeAllocations: resolution.feeAllocations.map((f) => ({
            lienType: f.lienType as never,
            total: f.total,
            buyerBears: f.buyerBears,
            sellerBears: f.sellerBears,
            capturedAsPenalty: f.capturedAsPenalty,
            refunded: f.refunded,
          })),
        }
      : null,
    arbitration: arbitration
      ? {
          id: arbitration.id,
          disputeId: d.id,
          mode: arbitration.mode as never,
          provider: arbitration.provider,
          providerName: arbitration.providerName,
          filingFee: arbitration.filingFee,
          paidByRole: arbitration.paidByRole as never,
          initiatedByRole: arbitration.initiatedByRole as never,
          depositPaid: arbitration.depositPaid,
          status: arbitration.status as never,
          agency: arbitration.agency,
          agencyEmail: arbitration.agencyEmail,
          extRef: arbitration.extRef,
          transmittedByRole: arbitration.transmittedByRole as never,
          transmittedAt: iso(arbitration.transmittedAt),
          unsealedAt: iso(arbitration.unsealedAt),
          sealed,
          coolingOffDeadline: iso(arbitration.coolingOffDeadline),
          award: arbitration.award
            ? {
                type: arbitration.award.type as never,
                buyerAmount: arbitration.award.buyerAmount,
                sellerAmount: arbitration.award.sellerAmount,
                rationale: arbitration.award.rationale,
                feeBearerBuyer: arbitration.award.feeBearerBuyer,
                feeBearerSeller: arbitration.award.feeBearerSeller,
                fallbackType: arbitration.award.fallbackType as never,
                fallbackBuyerAmount: arbitration.award.fallbackBuyerAmount,
                fallbackSellerAmount: arbitration.award.fallbackSellerAmount,
                defiancePenalty: arbitration.award.defiancePenalty,
                rulingFile: arbitration.award.rulingFile
                  ? {
                      id: arbitration.award.rulingFile.id,
                      fileName: arbitration.award.rulingFile.fileName,
                      mimeType: arbitration.award.rulingFile.mimeType,
                      size: arbitration.award.rulingFile.size,
                      sha256: arbitration.award.rulingFile.sha256,
                      url: `/api/v1/files/${arbitration.award.rulingFile.id}`,
                    }
                  : null,
                deliveredAt: arbitration.award.deliveredAt.toISOString(),
              }
            : null,
          window: {
            initiatorRole: arbitration.initiatorRole as PartyRole,
            respondingRole: arbitration.respondingRole as PartyRole,
            openedAt: iso(arbitration.windowOpenedAt),
            deadline: iso(arbitration.windowDeadline),
            expired: window?.expired ?? false,
            initiatorSubmitted: window?.initiatorSubmitted ?? false,
            respondingSubmitted: window?.respondingSubmitted ?? false,
            transmissionUnlocked: window?.transmissionUnlocked ?? false,
          },
          comms: arbitration.comms.map((c) => ({
            id: c.id,
            direction: c.direction as 'inbound' | 'outbound',
            body: c.body,
            actorRole: c.actorRole as never,
            createdAt: c.createdAt.toISOString(),
          })),
          supplementals: arbitration.supplementals.map((s) => ({
            id: s.id,
            ref: s.ref,
            targetRole: s.targetRole as never,
            prompt: s.prompt,
            slaHours: s.slaHours,
            deadline: s.deadline.toISOString(),
            status: s.status as never,
            respondedRoles: s.respondedRoles as PartyRole[],
            createdAt: s.createdAt.toISOString(),
          })),
          createdAt: arbitration.createdAt.toISOString(),
        }
      : null,
    returnTrack: d.returnTrack
      ? {
          status: d.returnTrack.status as never,
          courier: d.returnTrack.courier,
          trackingNumber: d.returnTrack.trackingNumber,
          dispatchedAt: iso(d.returnTrack.dispatchedAt),
          sellerConfirmDeadline: iso(d.returnTrack.sellerConfirmDeadline),
          rejectionCategory: d.returnTrack.rejectionCategory,
          rejectionNotes: d.returnTrack.rejectionNotes,
          attempts: d.returnTrack.attempts,
        }
      : null,
    liens: d.liens.map((l) => ({
      id: l.id,
      type: l.type as never,
      role: l.role as PartyRole,
      amount: l.amount,
      status: l.status as never,
      capturedAmount: l.capturedAmount,
      refundedAmount: l.refundedAmount,
      createdAt: l.createdAt.toISOString(),
      settledAt: iso(l.settledAt),
    })),
    settlement: d.settlement
      ? {
          id: d.settlement.id,
          buyerGross: d.settlement.buyerGross,
          sellerGross: d.settlement.sellerGross,
          buyerFee: d.settlement.buyerFee,
          sellerFee: d.settlement.sellerFee,
          buyerNet: d.settlement.buyerNet,
          sellerNet: d.settlement.sellerNet,
          route: d.settlement.route,
          executedAt: d.settlement.executedAt.toISOString(),
        }
      : null,
    capabilities: capabilitiesFor(d, viewer, { sealed, window, evidenceCount: evidence.length }),
  };
}

type ProposalRow = LoadedDispute['proposals'][number];
type ConditionRow = LoadedDispute['conditions'][number];

function serializeProposal(p: ProposalRow) {
  return {
    id: p.id,
    disputeId: p.disputeId,
    track: p.track as never,
    proposedByRole: p.proposedByRole as never,
    type: p.type as never,
    typeLabel: getTypeLabel(p.type),
    buyerAmount: p.buyerAmount,
    sellerAmount: p.sellerAmount,
    conditionText: p.conditionText,
    turnaroundHours: p.turnaroundHours,
    notes: p.notes,
    status: p.status as never,
    workStatus: p.workStatus as never,
    consentDeadline: iso(p.consentDeadline),
    respondDeadline: iso(p.respondDeadline),
    acceptedByBuyer: p.acceptedByBuyer,
    acceptedBySeller: p.acceptedBySeller,
    supersedesId: p.supersedesId,
    declineReason: p.declineReason,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

function serializeCondition(c: ConditionRow) {
  return {
    id: c.id,
    disputeId: c.disputeId,
    ownerRole: c.ownerRole as PartyRole,
    task: c.task,
    hours: c.hours,
    deadline: iso(c.deadline),
    status: c.status as never,
    trackType: c.trackType as never,
    source: c.source as never,
    isSupplemental: c.isSupplemental,
    dependsOnId: c.dependsOnId,
    rejectionCount: c.rejectionCount,
    carriedOver: c.carriedOver,
    voidNote: c.voidNote,
    tier: c.tier as never,
    verifierRole: c.verifierRole as never,
    verifiedAt: iso(c.verifiedAt),
    verifiedByRole: c.verifiedByRole as never,
    adminReviewDeadline: iso(c.adminReviewDeadline),
    proofs: c.proofs.map((p) => ({
      id: p.id,
      submittedByRole: p.submittedByRole as PartyRole,
      note: p.note,
      files: p.files.map((f) => ({
        id: f.id,
        fileName: f.fileName,
        mimeType: f.mimeType,
        size: f.size,
        sha256: f.sha256,
        url: `/api/v1/files/${f.id}`,
      })),
      rejectedAt: iso(p.rejectedAt),
      rejectionReason: p.rejectionReason,
      createdAt: p.createdAt.toISOString(),
    })),
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

/**
 * The server decides what each viewer may do; the client only renders it. This is the "client is
 * advisory only" rule from master prompt §6 made concrete.
 */
function capabilitiesFor(
  d: LoadedDispute,
  viewer: Viewer,
  ctx: { sealed: boolean; window: ReturnType<typeof windowState> | null; evidenceCount: number },
): DisputeCapabilities {
  const open = !['resolved', 'closed'].includes(d.status);
  const tier3Locked = d.tier === 3 && d.isFrozen;
  const isParty = viewer !== 'admin';
  const arbitration = d.arbitration;
  const isInitiator = !!arbitration && arbitration.initiatorRole === viewer;
  const feePaid = !!arbitration?.depositPaid;
  const respondingExpired =
    !!arbitration &&
    arbitration.respondingRole === viewer &&
    (ctx.window?.expired ?? false) &&
    !ctx.window?.respondingSubmitted;

  return {
    canMessage: open && !tier3Locked,
    canPropose: open && !tier3Locked && isParty && d.tier < 3,
    canRequestWork: open && !tier3Locked && isParty,
    canEscalateTier2: open && isParty && d.tier === 1,
    canEscalateTier3: open && isParty && d.tier === 2,
    canUploadEvidence: !!arbitration && feePaid && (viewer === 'admin' || !respondingExpired),
    canTransmitDossier:
      !!arbitration &&
      feePaid &&
      arbitration.mode === 'external' &&
      arbitration.status === 'evidence_gathering' &&
      (viewer === 'admin' || isInitiator) &&
      (ctx.window?.transmissionUnlocked ?? false),
    canGenerateDossier: !!arbitration,
    canDeleteOwnEvidence: !!arbitration && ctx.sealed,
    canIssueRuling: viewer === 'admin' && !!arbitration && (ctx.window?.rulingUnlocked ?? false) && !arbitration.award,
    canAcceptResolution: open && isParty && !!d.adminResolutions[0],
    canSubmitReturnTracking:
      open && viewer === 'buyer' && ['awaiting_buyer_dispatch', 'return_rejected'].includes(d.returnTrack?.status ?? ''),
    canConfirmReturn: open && viewer === 'seller' && d.returnTrack?.status === 'return_in_transit',
    tier3Locked,
  };
}
