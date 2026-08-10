/**
 * Seed data.
 *
 * Reproduces the five case states the master prompt requires (§13.2): a Tier 1 negotiation, a
 * Tier 2 admin review, a Tier 3 evidence-gathering case with an ACTIVE counterparty window, a
 * Tier 3 conditional-fulfilment case, and a completed dispute. Running it twice is safe.
 */
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import {
  SYS,
  arbitrationFeeFor,
  deadlineIn,
  disputeRef,
  evidenceRef,
  shortId,
  tier2FeeFor,
  transmissionRef,
} from '@trustedpayer/shared';
import { ensureConfigDefaults, loadConfig } from '../src/services/config.service.js';

const prisma = new PrismaClient();
const PASSWORD = process.env.SEED_PASSWORD ?? 'Password123!';

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

async function upsertUser(name: string, email: string, role: string, balance: number) {
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  const user = await prisma.user.upsert({
    where: { email },
    create: { name, email, passwordHash, role },
    update: { name, role },
  });
  await prisma.walletAccount.upsert({
    where: { userId: user.id },
    create: { userId: user.id, balance },
    update: { balance },
  });
  return user;
}

async function makeTransaction(reference: string, amountNgn: number, buyerId: string, sellerId: string, description: string) {
  return prisma.transaction.upsert({
    where: { reference },
    create: { reference, amountNgn, buyerId, sellerId, description, status: 'escrow_held' },
    update: {},
  });
}

async function sys(disputeId: string, text: string, at?: Date) {
  await prisma.message.create({
    data: { disputeId, senderRole: 'system', text, isSystem: true, isNodal: true, ...(at ? { createdAt: at } : {}) },
  });
}

async function chat(disputeId: string, senderRole: 'buyer' | 'seller' | 'admin', senderId: string, text: string, at?: Date) {
  await prisma.message.create({
    data: { disputeId, senderRole, senderId, text, ...(at ? { createdAt: at } : {}) },
  });
}

async function main() {
  console.log('Seeding TrustedPayer Dispute Resolution Engine…');
  await ensureConfigDefaults(prisma);
  const cfg = await loadConfig(prisma, true);

  const admin = await upsertUser('Amara Okonkwo (Admin)', 'admin@trustedpayer.test', 'admin', 0);
  const arbitrator = await upsertUser('Senior Arbitrator', 'arbitrator@trustedpayer.test', 'superadmin', 0);
  const buyer = await upsertUser('Chidi Balogun', 'buyer@trustedpayer.test', 'buyer', 250_000);
  const seller = await upsertUser('Ngozi Ventures Ltd', 'seller@trustedpayer.test', 'seller', 180_000);
  const buyer2 = await upsertUser('Tunde Adeyemi', 'buyer2@trustedpayer.test', 'buyer', 400_000);
  const seller2 = await upsertUser('Sahara Fabrics', 'seller2@trustedpayer.test', 'seller', 300_000);
  const integrator = await upsertUser('Kola Integrations', 'integrator@trustedpayer.test', 'integrator', 0);

  // ── 1. Tier 1 — live negotiation ───────────────────────────────────────────
  const tx1 = await makeTransaction('TXN-1001', 185_000, buyer.id, seller.id, 'Custom tailored agbada set');
  const d1 =
    (await prisma.dispute.findFirst({ where: { transactionId: tx1.id } })) ??
    (await prisma.dispute.create({
      data: {
        ref: disputeRef(),
        transactionId: tx1.id,
        buyerId: buyer.id,
        sellerId: seller.id,
        amountNgn: tx1.amountNgn,
        reason: 'Quality Dispute',
        description: 'The embroidery does not match the approved design sample and the sizing is off at the shoulders.',
        preferredResolution: 'revision',
        status: 'active',
        tier: 1,
        tierExpiry: deadlineIn(cfg.int('tier1Hours')),
        createdAt: hoursAgo(6),
      },
    }));
  if ((await prisma.message.count({ where: { disputeId: d1.id } })) === 0) {
    await sys(d1.id, SYS.disputeOpened(d1.reason, cfg.int('tier1Hours')), hoursAgo(6));
    await sys(d1.id, SYS.tier2ChargeWarning(cfg.num('tier2FeePercent'), cfg.int('tier2FeeMinNGN')), hoursAgo(6));
    await chat(d1.id, 'buyer', buyer.id, 'The shoulders are two inches wider than the measurements I sent.', hoursAgo(5));
    await chat(d1.id, 'seller', seller.id, 'I can re-cut the shoulders and redo the embroidery within 5 days.', hoursAgo(4));
    await prisma.proposal.create({
      data: {
        disputeId: d1.id,
        track: 'tier1',
        proposedByRole: 'seller',
        type: 'revision',
        buyerAmount: 0,
        sellerAmount: d1.amountNgn,
        conditionText: 'Re-cut shoulders to the submitted measurements and redo the sleeve embroidery.',
        turnaroundHours: 120,
        notes: 'No additional charge; courier both ways at my cost.',
        status: 'pending',
        consentDeadline: deadlineIn(cfg.int('tier2ConsentHours')),
        respondDeadline: deadlineIn(cfg.int('ackHours')),
      },
    });
    await prisma.acceptance.create({
      data: { disputeId: d1.id, subjectType: 'proposal', subjectId: (await prisma.proposal.findFirstOrThrow({ where: { disputeId: d1.id } })).id, role: 'seller' },
    });
    await sys(d1.id, SYS.proposalSubmitted('seller', 'Work Revision', 0, d1.amountNgn), hoursAgo(4));
  }

  // ── 2. Tier 2 — admin review with staged conditions ────────────────────────
  const tx2 = await makeTransaction('TXN-1002', 420_000, buyer2.id, seller2.id, 'Bulk ankara fabric order (40 yards)');
  let d2 = await prisma.dispute.findFirst({ where: { transactionId: tx2.id } });
  if (!d2) {
    d2 = await prisma.dispute.create({
      data: {
        ref: disputeRef(),
        transactionId: tx2.id,
        buyerId: buyer2.id,
        sellerId: seller2.id,
        amountNgn: tx2.amountNgn,
        reason: 'Wrong Item Sent',
        description: 'Twelve of the forty yards delivered are a different print from the one ordered and paid for.',
        preferredResolution: 'replacement',
        status: 'pending',
        tier: 2,
        tierExpiry: deadlineIn(cfg.int('tier2Days') * 24),
        escalationReason: 'DISAGREEMENT_ON_TERMS',
        createdAt: hoursAgo(72),
      },
    });
    const tier2Fee = tier2FeeFor(d2.amountNgn, cfg);
    await prisma.lien.create({
      data: { disputeId: d2.id, userId: buyer2.id, role: 'buyer', type: 'tier2_fee', amount: tier2Fee, status: 'held' },
    });
    await prisma.walletAccount.update({ where: { userId: buyer2.id }, data: { locked: tier2Fee } });

    await sys(d2.id, SYS.disputeOpened(d2.reason, cfg.int('tier1Hours')), hoursAgo(72));
    await chat(d2.id, 'buyer', buyer2.id, 'Twelve yards are the wrong print. I need the correct fabric or a partial refund.', hoursAgo(70));
    await chat(d2.id, 'seller', seller2.id, 'Our warehouse says the full order shipped correctly. Please send photographs.', hoursAgo(66));
    await sys(d2.id, SYS.escalationCharges('buyer', 1_050, tier2Fee), hoursAgo(48));
    await sys(d2.id, SYS.tier1Expired(), hoursAgo(48));

    const resolution = await prisma.adminResolution.create({
      data: {
        disputeId: d2.id,
        type: 'replacement',
        buyerAmount: 0,
        sellerAmount: d2.amountNgn,
        notes:
          'Photographic evidence supports the buyer: twelve yards differ from the approved swatch. Seller to dispatch the correct print after the buyer returns the mismatched yardage.',
        conditionText: 'Buyer — return the twelve mismatched yards to the seller (courier tracking required).',
        mode: 'append',
        issuedById: admin.id,
        responseDeadline: deadlineIn(cfg.int('autoEnforceDays') * 24),
        issuedAt: hoursAgo(24),
      },
    });
    const c1 = await prisma.condition.create({
      data: {
        disputeId: d2.id,
        ownerRole: 'buyer',
        verifierRole: 'seller',
        task: 'Buyer — return the twelve mismatched yards to the seller (courier tracking required).',
        hours: 48,
        deadline: deadlineIn(48),
        status: 'pending',
        trackType: 'RETURN_ITEM',
        source: 'admin_original',
        tier: 2,
        orderIndex: 0,
        unlockedAt: new Date(),
      },
    });
    await prisma.condition.create({
      data: {
        disputeId: d2.id,
        ownerRole: 'seller',
        verifierRole: 'buyer',
        task: 'Seller — dispatch the correct print (twelve yards) with courier tracking.',
        hours: 72,
        status: 'pending_prereq',
        trackType: 'DISPATCH_REPLACEMENT',
        source: 'admin_original',
        dependsOnId: c1.id,
        tier: 2,
        orderIndex: 1,
      },
    });
    await prisma.returnTrack.create({ data: { disputeId: d2.id, status: 'awaiting_buyer_dispatch' } });
    await sys(d2.id, SYS.sequencedExecution(), hoursAgo(24));
    await sys(d2.id, SYS.sequentialReplacement(cfg.int('buyerReturnTrackHours')), hoursAgo(24));
    await prisma.auditEvent.create({
      data: {
        disputeId: d2.id,
        actorRole: 'admin',
        actorId: admin.id,
        action: 'admin_resolution.issued',
        payload: { resolutionId: resolution.id, type: 'replacement' },
      },
    });
  }

  // ── 3. Tier 3 — evidence gathering, responding window ACTIVE ───────────────
  const tx3 = await makeTransaction('TXN-1003', 950_000, buyer.id, seller2.id, 'Commercial espresso machine (refurbished)');
  let d3 = await prisma.dispute.findFirst({ where: { transactionId: tx3.id } });
  if (!d3) {
    d3 = await prisma.dispute.create({
      data: {
        ref: disputeRef(),
        transactionId: tx3.id,
        buyerId: buyer.id,
        sellerId: seller2.id,
        amountNgn: tx3.amountNgn,
        reason: 'Damaged Product',
        description: 'The machine arrived with a cracked boiler housing and will not hold pressure. Seller disputes the damage occurred in transit.',
        preferredResolution: 'cancellation',
        status: 'pending',
        tier: 3,
        isFrozen: true,
        settlementStatus: 'FROZEN',
        fulfillmentFlowStatus: 'LOCKED_PENDING_ARBITRATION',
        createdAt: hoursAgo(200),
      },
    });
    const filingFee = arbitrationFeeFor(d3.amountNgn, 'external', cfg);
    const windowDeadline = deadlineIn(Math.max(6, cfg.int('t3EvidenceHours') - 12));
    const arbitration = await prisma.arbitration.create({
      data: {
        disputeId: d3.id,
        mode: 'external',
        provider: 'nicarb',
        providerName: 'Nigerian Chartered Institute of Arbitrators',
        filingFee,
        initiatedByRole: 'buyer',
        initiatorRole: 'buyer',
        respondingRole: 'seller',
        paidByRole: 'buyer',
        depositPaid: true,
        status: 'evidence_gathering',
        initiatorSubmittedAt: hoursAgo(12),
        windowOpenedAt: hoursAgo(12),
        windowDeadline,
      },
    });
    const evidenceFile = await prisma.fileObject.create({
      data: {
        disputeId: d3.id,
        uploaderId: buyer.id,
        kind: 'evidence',
        fileName: 'boiler-housing-crack.jpg',
        mimeType: 'image/jpeg',
        size: 482_133,
        sha256: 'seed'.padEnd(64, '0'),
        storagePath: 'seed/boiler-housing-crack.jpg',
      },
    });
    await prisma.evidenceFile.create({
      data: {
        disputeId: d3.id,
        arbitrationId: arbitration.id,
        uploaderRole: 'buyer',
        uploaderId: buyer.id,
        category: 'Photo Evidence',
        ref: evidenceRef(),
        fileId: evidenceFile.id,
      },
    });
    await sys(d3.id, SYS.tier3EscalationExternal('Nigerian Chartered Institute of Arbitrators'), hoursAgo(24));
    await sys(d3.id, SYS.escrowFrozen(), hoursAgo(24));
    await sys(d3.id, SYS.feeDeposited(filingFee), hoursAgo(18));
    await sys(d3.id, SYS.evidenceWindowNotice('seller', 'buyer', cfg.int('t3EvidenceHours'), windowDeadline.toISOString()), hoursAgo(12));
    await prisma.job.create({
      data: {
        kind: 'arbitration.windowExpiry',
        uniqueKey: `arbitration.windowExpiry:${arbitration.id}`,
        runAt: windowDeadline,
        disputeId: d3.id,
        payload: { arbitrationId: arbitration.id },
      },
    });
  }

  // ── 4. Tier 3 — ruling delivered, conditional fulfilment running ───────────
  const tx4 = await makeTransaction('TXN-1004', 640_000, buyer2.id, seller.id, 'Bespoke office furniture set');
  let d4 = await prisma.dispute.findFirst({ where: { transactionId: tx4.id } });
  if (!d4) {
    d4 = await prisma.dispute.create({
      data: {
        ref: disputeRef(),
        transactionId: tx4.id,
        buyerId: buyer2.id,
        sellerId: seller.id,
        amountNgn: tx4.amountNgn,
        reason: 'Service Not Delivered',
        description: 'Only four of the six commissioned desks were delivered, three months past the agreed date.',
        preferredResolution: 'discount_refund',
        status: 'pending',
        tier: 3,
        isFrozen: true,
        settlementStatus: 'FROZEN',
        fulfillmentFlowStatus: 'LOCKED_PENDING_ARBITRATION',
        createdAt: hoursAgo(400),
      },
    });
    const filingFee = arbitrationFeeFor(d4.amountNgn, 'external', cfg);
    const ref = transmissionRef();
    const arbitration = await prisma.arbitration.create({
      data: {
        disputeId: d4.id,
        mode: 'external',
        provider: 'aaa',
        providerName: 'American Arbitration Association',
        filingFee,
        initiatedByRole: 'buyer',
        initiatorRole: 'buyer',
        respondingRole: 'seller',
        paidByRole: 'buyer',
        depositPaid: true,
        status: 't3_conditional',
        agency: 'American Arbitration Association',
        extRef: ref,
        transmittedByRole: 'buyer',
        transmittedAt: hoursAgo(72),
        unsealedAt: hoursAgo(72),
        initiatorSubmittedAt: hoursAgo(120),
        respondingSubmittedAt: hoursAgo(100),
        windowOpenedAt: hoursAgo(120),
        windowDeadline: hoursAgo(72),
        windowExpired: true,
      },
    });
    await prisma.arbitrationAward.create({
      data: {
        arbitrationId: arbitration.id,
        type: 'external_ruling',
        buyerAmount: 256_000,
        sellerAmount: 384_000,
        rationale:
          'Four of six desks were delivered and accepted. The seller retains 60% of the contract value; the balance is refunded, conditional on collection of the two undelivered frames.',
        feeBearerBuyer: Math.round(filingFee * 0.4),
        feeBearerSeller: filingFee - Math.round(filingFee * 0.4),
        fallbackType: 'full_refund',
        defiancePenalty: 25_000,
        deliveredAt: hoursAgo(24),
      },
    });
    await prisma.condition.create({
      data: {
        disputeId: d4.id,
        arbitrationId: arbitration.id,
        ownerRole: 'seller',
        verifierRole: 'admin',
        task: 'Seller — collect the two incomplete desk frames from the buyer premises and provide signed collection proof.',
        hours: 72,
        deadline: deadlineIn(48),
        status: 'pending',
        source: 't3_ruling',
        tier: 3,
        orderIndex: 0,
        unlockedAt: new Date(),
      },
    });
    await sys(d4.id, SYS.tier3Dispatch('American Arbitration Association', ref, 6, 4), hoursAgo(72));
    await sys(d4.id, SYS.rulingDelivered(ref, 256_000, 384_000), hoursAgo(24));
    await sys(
      d4.id,
      SYS.tier3ConditionsActive('seller', 'Collect the two incomplete desk frames and provide signed collection proof.', 72),
      hoursAgo(24),
    );
  }

  // ── 5. Completed dispute ───────────────────────────────────────────────────
  const tx5 = await makeTransaction('TXN-1005', 95_000, buyer.id, seller.id, 'Wedding photography deposit');
  let d5 = await prisma.dispute.findFirst({ where: { transactionId: tx5.id } });
  if (!d5) {
    d5 = await prisma.dispute.create({
      data: {
        ref: disputeRef(),
        transactionId: tx5.id,
        buyerId: buyer.id,
        sellerId: seller.id,
        amountNgn: tx5.amountNgn,
        reason: 'Quality Dispute',
        description: 'Half of the delivered gallery was out of focus and the agreed drone footage was missing entirely.',
        preferredResolution: 'discount_refund',
        status: 'resolved',
        tier: 1,
        settlementStatus: 'SETTLED',
        createdAt: hoursAgo(600),
        resolvedAt: hoursAgo(560),
      },
    });
    await prisma.settlement.create({
      data: {
        disputeId: d5.id,
        buyerGross: 38_000,
        sellerGross: 57_000,
        buyerFee: 950,
        sellerFee: 1_425,
        buyerNet: 37_050,
        sellerNet: 55_575,
        route: 'mutual_discount_refund',
        executedAt: hoursAgo(560),
      },
    });
    await prisma.transaction.update({ where: { id: tx5.id }, data: { status: 'released' } });
    await sys(d5.id, SYS.disputeOpened(d5.reason, cfg.int('tier1Hours')), hoursAgo(600));
    await sys(d5.id, SYS.resolutionAccepted(1, 'Financial Discount / Refund', 38_000, 57_000, ''), hoursAgo(560));
    await sys(d5.id, SYS.allConditionsVerifiedReleased(38_000, 57_000), hoursAgo(560));
  }

  // ── Sandbox integrator ─────────────────────────────────────────────────────
  const existingKey = await prisma.apiKey.findFirst({ where: { ownerId: integrator.id } });
  if (!existingKey) {
    const prefix = shortId('', 12).toLowerCase();
    await prisma.apiKey.create({
      data: {
        integratorName: 'Kola Integrations (demo)',
        ownerId: integrator.id,
        prefix,
        // Demo key secret is "demo"; regenerate a real one from the sandbox console.
        keyHash: '2a97516c354b68848cdbd8f54a226a0a55b21ed138e207ad6c5cbb9c00aa5aea',
        scopes: ['disputes:read', 'disputes:write', 'webhooks:manage'],
        sandbox: true,
      },
    });
    console.log(`  sandbox API key: tp_test_${prefix}_demo`);
  }

  console.log('\nSeed complete. Demo accounts (password: %s):', PASSWORD);
  for (const u of [admin, arbitrator, buyer, seller, buyer2, seller2, integrator]) {
    console.log(`  ${u.role.padEnd(11)} ${u.email}`);
  }
  const disputes = await prisma.dispute.findMany({ select: { ref: true, status: true, tier: true } });
  console.log('\nDisputes:');
  for (const d of disputes) console.log(`  ${d.ref}  tier ${d.tier}  ${d.status}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
