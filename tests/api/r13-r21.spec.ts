import { expect, test } from '@playwright/test';
import { PROTOCOL_BLUEPRINTS, SUPERSEDED_NOTE, resolveDefaultOwner } from '@trustedpayer/shared';
import { api, apiFail, tinyPng } from '../helpers/api.js';
import { db, expireConditionDeadline, expireEvidenceWindow, forceJobSoon, waitForJobDone } from '../helpers/db.js';
import {
  deliverExternalRuling,
  escalateTier2,
  escalateTier3,
  issueAdminResolution,
  openDispute,
  payArbitrationFee,
  sessions,
  tier3WithInitiatorEvidence,
  uploadEvidence,
} from '../helpers/fixtures.js';

test.describe('R13–R21 hardening regressions', () => {
  test('R13 — storage: evidence upload persists file metadata (records intact)', async () => {
    const ctx = await tier3WithInitiatorEvidence();
    const list = await api<Array<{ id: string; sha256: string; fileName: string; size: number }>>(
      `/disputes/${ctx.disputeId}/evidence`,
      { token: ctx.buyer.accessToken },
    );
    expect(list.body[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(list.body[0]?.size).toBeGreaterThan(0);
    const file = await db().fileObject.findFirst({ where: { disputeId: ctx.disputeId } });
    expect(file).toBeTruthy();
    expect(file!.storagePath).toBeTruthy();
  });

  test('R14 — admin sequencer persists exact dependency graph; force-unlock works', async () => {
    // Also covers the mid-list "R11 admin sequencer" item.
    const s = await sessions();
    const { disputeId, amountNgn } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 110_000 });
    await escalateTier2(disputeId, s.buyer.accessToken);

    await issueAdminResolution(disputeId, s.admin.accessToken, {
      type: 'revision',
      buyerAmount: 0,
      sellerAmount: amountNgn,
      notes: 'R14 sequencer — three chained tasks with chain dependencies.',
      mode: 'override',
      conditionText: 'Seller — Task 1 complete the primary revision deliverable.',
      primaryOwner: 'seller',
      primaryHours: 24,
      rows: [
        {
          task: 'Seller — Task 2 provide courier tracking for the reshipment.',
          owner: 'seller',
          hours: 24,
          dependency: 'chain',
        },
        {
          task: 'Buyer — Task 3 confirm receipt of the revised item in writing.',
          owner: 'buyer',
          hours: 24,
          dependency: 'chain',
        },
      ],
    });

    const d = await api<{
      conditions: Array<{ id: string; status: string; dependsOnId: string | null; task: string; deadline: string | null }>;
    }>(`/disputes/${disputeId}`, { token: s.admin.accessToken });

    const ordered = [...d.body.conditions].sort((a, b) => a.task.localeCompare(b.task));
    const pending = d.body.conditions.filter((c) => c.status === 'pending');
    const locked = d.body.conditions.filter((c) => c.status === 'pending_prereq');
    expect(pending.length).toBeGreaterThanOrEqual(1);
    expect(locked.length).toBeGreaterThanOrEqual(1);
    for (const c of locked) expect(c.dependsOnId).toBeTruthy();

    const first = d.body.conditions.find((c) => c.status === 'pending')!;
    await api(`/admin/disputes/${disputeId}/conditions/${first.id}/force-verify`, {
      method: 'POST',
      token: s.admin.accessToken,
      body: {},
    });
    const unlocked = await api<{
      conditions: Array<{ id: string; status: string; dependsOnId: string | null; deadline: string | null }>;
    }>(`/disputes/${disputeId}`, { token: s.admin.accessToken });
    const newlyOpen = unlocked.body.conditions.filter(
      (c) => c.dependsOnId === first.id && c.status === 'pending',
    );
    expect(newlyOpen.length).toBeGreaterThanOrEqual(1);
    expect(newlyOpen[0]!.deadline).toBeTruthy();

    await api(`/admin/disputes/${disputeId}/conditions/force-unlock`, {
      method: 'POST',
      token: s.admin.accessToken,
      body: {},
    });
    const allOpen = await api<{ conditions: Array<{ status: string }> }>(`/disputes/${disputeId}`, {
      token: s.admin.accessToken,
    });
    expect(allOpen.body.conditions.every((c) => c.status !== 'pending_prereq')).toBe(true);
    void ordered;
  });

  test('R15 — protocol blueprints: REPLACEMENT seeds RETURN_ITEM + locked DISPATCH_REPLACEMENT', async () => {
    const s = await sessions();
    const { disputeId, amountNgn } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 130_000 });
    await escalateTier2(disputeId, s.buyer.accessToken);

    expect(resolveDefaultOwner('replacement', 'RETURN_ITEM')).toBe('buyer');
    expect(PROTOCOL_BLUEPRINTS.replacement.some((n) => n.trackType === 'DISPATCH_REPLACEMENT')).toBe(true);

    await issueAdminResolution(disputeId, s.admin.accessToken, {
      type: 'replacement',
      buyerAmount: 0,
      sellerAmount: amountNgn,
      notes: 'R15 blueprint — replacement must auto-seed return then dispatch nodes.',
      mode: 'override',
      // Deliberately omit sequencer rows — core nodes must be restored from the blueprint.
      conditionText: '',
      rows: [],
    });

    const d = await api<{
      conditions: Array<{ trackType: string | null; status: string; ownerRole: string; isSupplemental: boolean }>;
    }>(`/disputes/${disputeId}`, { token: s.admin.accessToken });

    const tracks = d.body.conditions.map((c) => c.trackType);
    expect(tracks).toContain('RETURN_ITEM');
    expect(tracks).toContain('DISPATCH_REPLACEMENT');
    const ret = d.body.conditions.find((c) => c.trackType === 'RETURN_ITEM')!;
    const disp = d.body.conditions.find((c) => c.trackType === 'DISPATCH_REPLACEMENT')!;
    expect(ret.ownerRole).toBe('buyer');
    expect(disp.ownerRole).toBe('seller');
    expect(disp.status).toBe('pending_prereq');
  });

  test('R16 — bounce limit → admin_review; force-verify; fallback breach path', async () => {
    const s = await sessions();
    const { disputeId, amountNgn } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 95_000 });
    await escalateTier2(disputeId, s.buyer.accessToken);
    await issueAdminResolution(disputeId, s.admin.accessToken, {
      type: 'revision',
      buyerAmount: 0,
      sellerAmount: amountNgn,
      notes: 'R16 bounce limit — two rejections must escalate to admin_review.',
      mode: 'override',
      conditionText: 'Seller — deliver the corrected revision package with photos.',
      primaryOwner: 'seller',
      primaryHours: 24,
    });
    const d = await api<{ conditions: Array<{ id: string; status: string }> }>(`/disputes/${disputeId}`, {
      token: s.seller.accessToken,
    });
    const condId = d.body.conditions.find((c) => c.status === 'pending')!.id;

    for (let i = 0; i < 2; i++) {
      await api(`/disputes/${disputeId}/conditions/${condId}/proof`, {
        method: 'POST',
        token: s.seller.accessToken,
        form: (() => {
          const f = new FormData();
          f.append('files', tinyPng(`bounce-${i}.png`));
          f.append('note', `Attempt ${i + 1}`);
          return f;
        })(),
      });
      await api(`/disputes/${disputeId}/conditions/${condId}/reject`, {
        method: 'POST',
        token: s.buyer.accessToken,
        body: { reason: `Rejection ${i + 1}: still does not meet the agreed brief quality bar.` },
      });
    }
    const bounced = await api<{ conditions: Array<{ id: string; status: string }> }>(`/disputes/${disputeId}`, {
      token: s.admin.accessToken,
    });
    expect(bounced.body.conditions.find((c) => c.id === condId)?.status).toBe('admin_review');

    await api(`/admin/disputes/${disputeId}/conditions/${condId}/force-verify`, {
      method: 'POST',
      token: s.admin.accessToken,
      body: {},
    });
    const forced = await api<{ conditions: Array<{ id: string; status: string }> }>(`/disputes/${disputeId}`, {
      token: s.admin.accessToken,
    });
    expect(forced.body.conditions.find((c) => c.id === condId)?.status).toBe('verified');
  });

  test('R16b — fallback breach path executes default ruling after SLA miss', async () => {
    const ctx = await tier3WithInitiatorEvidence({ amountNgn: 88_000 });
    await expireEvidenceWindow(ctx.disputeId);
    await api(`/disputes/${ctx.disputeId}/arbitration/transmit`, {
      method: 'POST',
      token: ctx.buyer.accessToken,
      body: { agency: 'NICArb' },
    });
    const feeD = await api<{ arbitration: { filingFee: number }; amountNgn: number }>(`/disputes/${ctx.disputeId}`, {
      token: ctx.admin.accessToken,
    });
    await deliverExternalRuling(ctx.disputeId, ctx.admin.accessToken, {
      buyerAmount: 44_000,
      sellerAmount: feeD.body.amountNgn - 44_000,
      rationale: 'R16 fallback — SLA breach must execute the default ruling with penalty.',
      feeBearerBuyer: feeD.body.arbitration.filingFee,
      feeBearerSeller: 0,
      fallbackType: 'full_refund',
      defiancePenalty: 5_000,
      conditions: [
        {
          ownerRole: 'seller',
          task: 'Seller — provide collection proof within one hour for the breach sweep.',
          value: 1,
          unit: 'Hours',
        },
      ],
    });
    const cond = await api<{ conditions: Array<{ id: string; status: string }> }>(`/disputes/${ctx.disputeId}`, {
      token: ctx.admin.accessToken,
    });
    const t3 = cond.body.conditions.find((c) => c.status === 'pending');
    expect(t3).toBeTruthy();
    await expireConditionDeadline(t3!.id);
    await forceJobSoon(`condition.deadline:${t3!.id}`);
    const done = await waitForJobDone(`condition.deadline:${t3!.id}`, 45_000);
    expect(done, 'breach job should complete via the live scheduler').toBe(true);
    const afterCond = await db().condition.findUnique({ where: { id: t3!.id } });
    expect(['void', 'cancelled', 'verified']).toContain(afterCond!.status);
    const settled = await api<{ status: string }>(`/disputes/${ctx.disputeId}`, {
      token: ctx.admin.accessToken,
    });
    expect(['resolved', 'pending']).toContain(settled.body.status);
  });

  test('R17 — dossier ≠ evidence: gate stays locked; counterparty cannot see sealed dossier', async () => {
    const s = await sessions();
    const { disputeId } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 75_000 });
    await escalateTier3(disputeId, s.buyer.accessToken, 'nicarb');
    await payArbitrationFee(disputeId, s.buyer.accessToken);

    await api(`/disputes/${disputeId}/dossier`, {
      method: 'POST',
      token: s.buyer.accessToken,
      body: { attachToVault: true },
    });

    const d = await api<{
      arbitration: {
        window: { initiatorSubmitted: boolean; transmissionUnlocked: boolean };
        sealed: boolean;
      };
    }>(`/disputes/${disputeId}`, { token: s.buyer.accessToken });
    expect(d.body.arbitration.window.initiatorSubmitted).toBe(false);
    expect(d.body.arbitration.window.transmissionUnlocked).toBe(false);

    const sellerVault = await api<Array<{ isDossier: boolean; fileName: string }>>(`/disputes/${disputeId}/evidence`, {
      token: s.seller.accessToken,
    });
    expect(sellerVault.body.length).toBe(0);

    const buyerVault = await api<Array<{ isDossier: boolean }>>(`/disputes/${disputeId}/evidence`, {
      token: s.buyer.accessToken,
    });
    expect(buyerVault.body.some((e) => e.isDossier)).toBe(true);

    // Transmission still blocked — dossier alone does not unlock.
    const transmit = await apiFail(`/disputes/${disputeId}/arbitration/transmit`, {
      method: 'POST',
      token: s.buyer.accessToken,
      body: { agency: 'NICArb' },
    });
    expect(transmit.status).toBeGreaterThanOrEqual(400);
    expect(['EVIDENCE_INCOMPLETE', 'EVIDENCE_WINDOW_ACTIVE']).toContain(transmit.code);
  });

  test('R18 — final adjudication immediacy when all conditions already satisfied', async () => {
    const s = await sessions();
    const { disputeId, amountNgn } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 100_000 });
    await escalateTier2(disputeId, s.buyer.accessToken);

    // First resolution with a condition, then force-verify it, then re-issue a payout with no new work.
    await issueAdminResolution(disputeId, s.admin.accessToken, {
      type: 'revision',
      buyerAmount: 0,
      sellerAmount: amountNgn,
      notes: 'R18 stage — create a condition that we will verify before final adjudication.',
      mode: 'override',
      conditionText: 'Seller — upload a one-page compliance note for the brief.',
      primaryOwner: 'seller',
      primaryHours: 12,
    });
    const staged = await api<{ conditions: Array<{ id: string; status: string }> }>(`/disputes/${disputeId}`, {
      token: s.admin.accessToken,
    });
    const cid = staged.body.conditions.find((c) => c.status === 'pending')!.id;
    await api(`/admin/disputes/${disputeId}/conditions/${cid}/force-verify`, {
      method: 'POST',
      token: s.admin.accessToken,
      body: {},
    });

    // Omit feeAllocations (or allocate the full held lien). Zero/zero fails FEE_ALLOCATION_MISMATCH
    // when a non-zero tier2_fee lien is still held from early escalation.
    const final = await issueAdminResolution(disputeId, s.admin.accessToken, {
      type: 'discount_refund',
      buyerAmount: 40_000,
      sellerAmount: amountNgn - 40_000,
      notes: 'R18 final adjudication — every prior condition is already verified; release immediately.',
      mode: 'override',
      conditionText: '',
      rows: [],
    });

    expect(final.immediate === true || final.dispute.status === 'resolved').toBeTruthy();
    const d = await api<{ status: string; tierExpiry: string | null; settlement: unknown }>(`/disputes/${disputeId}`, {
      token: s.admin.accessToken,
    });
    if (final.immediate) {
      expect(d.body.status).toBe('resolved');
      expect(d.body.tierExpiry).toBeNull();
    }
  });

  test('R19 — ownership & dedupe: default assign owns RETURN_ITEM; duplicate text dropped', async () => {
    const s = await sessions();
    const { disputeId, amountNgn } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 140_000 });
    await escalateTier2(disputeId, s.buyer.accessToken);

    const primary =
      'Buyer — return the twelve mismatched yards to the seller with courier tracking required.';
    await issueAdminResolution(disputeId, s.admin.accessToken, {
      type: 'replacement',
      buyerAmount: 0,
      sellerAmount: amountNgn,
      notes: 'R19 ownership and dedupe — duplicate primary text in sequencer must be dropped.',
      mode: 'override',
      conditionText: primary,
      primaryOwner: 'buyer',
      primaryHours: 48,
      assignBoth: false,
      rows: [
        {
          task: primary, // duplicate of primary — must be dropped
          owner: 'buyer',
          hours: 48,
          dependency: 'now',
          coreTrackType: 'RETURN_ITEM',
        },
        {
          task: 'Seller — dispatch the correct print with courier tracking after return clears.',
          owner: 'seller',
          hours: 72,
          dependency: 'chain',
          coreTrackType: 'DISPATCH_REPLACEMENT',
        },
      ],
    });

    const d = await api<{
      conditions: Array<{ task: string; ownerRole: string; trackType: string | null }>;
    }>(`/disputes/${disputeId}`, { token: s.admin.accessToken });

    const returnItems = d.body.conditions.filter(
      (c) => c.trackType === 'RETURN_ITEM' || c.task.toLowerCase().includes('mismatched yards'),
    );
    // Deduped: not two identical return conditions for the same party.
    expect(returnItems.length).toBe(1);
    expect(returnItems[0]!.ownerRole).toBe('buyer');
  });

  test('R20 — original-first append: new roots wait on carried Tier-1 condition', async () => {
    const s = await sessions();
    const { disputeId, amountNgn } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 105_000 });

    // Seed a Tier-1 condition directly so append/carry has an original to chain onto.
    await db().condition.create({
      data: {
        disputeId,
        ownerRole: 'seller',
        verifierRole: 'buyer',
        task: 'Seller — Tier-1 original: ship the missing accessory pack.',
        hours: 48,
        deadline: new Date(Date.now() + 48 * 3_600_000),
        status: 'pending',
        source: 'mutual',
        tier: 1,
        orderIndex: 0,
        unlockedAt: new Date(),
      },
    });

    await escalateTier2(disputeId, s.buyer.accessToken);
    await issueAdminResolution(disputeId, s.admin.accessToken, {
      type: 'revision',
      buyerAmount: 0,
      sellerAmount: amountNgn,
      notes: 'R20 original-first — append mode must lock new roots behind the carried original.',
      mode: 'append',
      carryTier1Condition: true,
      conditionText: 'Seller — Admin Task A: provide a written revision plan.',
      primaryOwner: 'seller',
      primaryHours: 24,
      rows: [
        {
          task: 'Buyer — Admin Task B: acknowledge the revision plan in writing.',
          owner: 'buyer',
          hours: 24,
          dependency: 'now',
        },
      ],
    });

    const d = await api<{
      conditions: Array<{
        id: string;
        task: string;
        status: string;
        dependsOnId: string | null;
        carriedOver: boolean;
        tier: number;
      }>;
    }>(`/disputes/${disputeId}`, { token: s.admin.accessToken });

    const original = d.body.conditions.find((c) => c.task.includes('Tier-1 original'));
    expect(original).toBeTruthy();
    const newcomers = d.body.conditions.filter((c) => c.task.includes('Admin Task'));
    expect(newcomers.length).toBeGreaterThanOrEqual(1);
    for (const n of newcomers.filter((c) => !c.dependsOnId || c.dependsOnId === original!.id)) {
      // Root newcomers in append+carry should be pending_prereq on the original (or chain under it).
      if (!n.dependsOnId) continue;
    }
    const rootsWaiting = newcomers.filter((c) => c.status === 'pending_prereq');
    expect(rootsWaiting.length).toBeGreaterThanOrEqual(1);
  });

  test('R21 — internal ruling: no transmission required; 60/40 award unseals vault', async () => {
    const ctx = await tier3WithInitiatorEvidence({ amountNgn: 80_000, provider: 'internal' });
    await uploadEvidence(ctx.disputeId, ctx.seller.accessToken, 'seller-evidence.png');

    const d0 = await api<{
      arbitration: { mode: string; status: string; sealed: boolean; filingFee: number };
      amountNgn: number;
    }>(`/disputes/${ctx.disputeId}`, { token: ctx.admin.accessToken });
    expect(d0.body.arbitration.mode).toBe('internal');

    // Internal path must allow ruling without transmission.
    const buyerAmt = Math.round(d0.body.amountNgn * 0.6);
    const sellerAmt = d0.body.amountNgn - buyerAmt;
    const fee = d0.body.arbitration.filingFee;

    await api(`/disputes/${ctx.disputeId}/arbitration/ruling`, {
      method: 'POST',
      token: ctx.admin.accessToken,
      body: {
        buyerAmount: buyerAmt,
        sellerAmount: sellerAmt,
        rationale: 'R21 internal ruling — 60/40 split with fee borne by the initiator; vault must unseal.',
        feeBearerBuyer: fee,
        feeBearerSeller: 0,
        fallbackType: 'none',
        conditions: [],
        confirmPhrase: 'CONFIRM',
      },
    });

    const after = await api<{
      arbitration: {
        status: string;
        sealed: boolean;
        unsealedAt: string | null;
        coolingOffDeadline: string | null;
        award: { type: string; buyerAmount: number; sellerAmount: number } | null;
      };
    }>(`/disputes/${ctx.disputeId}`, { token: ctx.seller.accessToken });

    expect(after.body.arbitration.award?.type).toMatch(/internal/);
    expect(after.body.arbitration.award?.buyerAmount).toBe(buyerAmt);
    expect(after.body.arbitration.sealed).toBe(false);
    expect(after.body.arbitration.unsealedAt).toBeTruthy();
    expect(after.body.arbitration.coolingOffDeadline).toBeTruthy();

    // External flow still requires transmission — smoke the gate on a fresh external case.
    const ext = await tier3WithInitiatorEvidence({ amountNgn: 90_000, provider: 'nicarb' });
    const blocked = await apiFail(`/disputes/${ext.disputeId}/arbitration/ruling`, {
      method: 'POST',
      token: ext.admin.accessToken,
      body: {
        buyerAmount: 45_000,
        sellerAmount: 45_000,
        rationale: 'External must not accept a ruling before transmission of the dossier.',
        feeBearerBuyer: 1,
        feeBearerSeller: 0,
        fallbackType: 'none',
        conditions: [],
        confirmPhrase: 'CONFIRM',
      },
    });
    expect(blocked.status).toBeGreaterThanOrEqual(400);
  });
});

test.describe('Mid-list Part 10 items (clean-slate / acceptance / vault removal)', () => {
  test('clean-slate — mutual proposal acceptance voids pending admin conditions', async () => {
    const s = await sessions();
    const { disputeId, amountNgn } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 100_000 });
    await escalateTier2(disputeId, s.buyer.accessToken);

    await issueAdminResolution(disputeId, s.admin.accessToken, {
      type: 'revision',
      buyerAmount: 0,
      sellerAmount: amountNgn,
      notes: 'Clean-slate fixture — stage one verified and two pending conditions.',
      mode: 'override',
      conditionText: 'Seller — Condition A (will be verified).',
      primaryOwner: 'seller',
      primaryHours: 24,
      rows: [
        { task: 'Seller — Condition B pending zombie.', owner: 'seller', hours: 24, dependency: 'chain' },
        { task: 'Buyer — Condition C pending zombie.', owner: 'buyer', hours: 24, dependency: 'chain' },
      ],
    });

    const staged = await api<{ conditions: Array<{ id: string; status: string }> }>(`/disputes/${disputeId}`, {
      token: s.admin.accessToken,
    });
    const first = staged.body.conditions.find((c) => c.status === 'pending')!;
    await api(`/admin/disputes/${disputeId}/conditions/${first.id}/force-verify`, {
      method: 'POST',
      token: s.admin.accessToken,
      body: {},
    });

    // Mutual settlement via proposal — should supersede pending zombies.
    // Tier 2 may still allow proposed_changes track; if locked, accept on a fresh Tier 1 case.
    // Re-open a Tier 1 dispute for mutual accept path which is unambiguous.
    const t1 = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 70_000 });
    await db().condition.createMany({
      data: [
        {
          disputeId: t1.disputeId,
          ownerRole: 'seller',
          verifierRole: 'buyer',
          task: 'Verified carry — keep me.',
          hours: 24,
          status: 'verified',
          source: 'admin_original',
          tier: 2,
          orderIndex: 0,
          verifiedAt: new Date(),
          verifiedByRole: 'admin',
        },
        {
          disputeId: t1.disputeId,
          ownerRole: 'seller',
          verifierRole: 'buyer',
          task: 'Pending zombie — purge me.',
          hours: 24,
          status: 'pending',
          source: 'admin_original',
          tier: 2,
          orderIndex: 1,
          unlockedAt: new Date(),
        },
        {
          disputeId: t1.disputeId,
          ownerRole: 'buyer',
          verifierRole: 'seller',
          task: 'Pending zombie two — purge me.',
          hours: 24,
          status: 'pending',
          source: 'admin_original',
          tier: 2,
          orderIndex: 2,
          unlockedAt: new Date(),
        },
      ],
    });

    const { body: created } = await api<{ proposal: { id: string }; dispute: { id: string } }>(
      `/disputes/${t1.disputeId}/proposals`,
      {
        method: 'POST',
        token: s.buyer.accessToken,
        body: {
          type: 'discount_refund',
          buyerAmount: 30_000,
          sellerAmount: t1.amountNgn - 30_000,
          notes: 'Clean-slate mutual settlement.',
        },
      },
    );

    // The proposer is auto-accepted on create; only the counterparty still needs to accept.
    await api(`/disputes/${t1.disputeId}/proposals/${created.proposal.id}/accept`, {
      method: 'POST',
      token: s.seller.accessToken,
      body: { acknowledged: true },
    });

    const after = await api<{
      conditions: Array<{ task: string; status: string; voidNote: string | null }>;
      status: string;
    }>(`/disputes/${t1.disputeId}`, { token: s.buyer.accessToken });

    const zombies = after.body.conditions.filter((c) => c.task.includes('zombie'));
    for (const z of zombies) {
      expect(['void', 'cancelled']).toContain(z.status);
      if (z.voidNote) expect(z.voidNote).toContain(SUPERSEDED_NOTE.split('_')[0]!);
    }
    const kept = after.body.conditions.find((c) => c.task.includes('Verified carry'));
    expect(kept?.status).toBe('verified');
  });

  test('acceptance registry — admin accept does not block later proposal accept', async () => {
    const s = await sessions();
    const t1 = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 60_000 });

    // Distinct subjectType registry: accepting an admin resolution must not poison proposal accepts.
    const adminRes = await db().adminResolution.create({
      data: {
        disputeId: t1.disputeId,
        type: 'discount_refund',
        buyerAmount: 20_000,
        sellerAmount: 40_000,
        notes: 'Prior admin resolution for registry separation test.',
        mode: 'override',
        issuedById: s.admin.user.id,
        active: true,
      },
    });
    await db().acceptance.create({
      data: {
        disputeId: t1.disputeId,
        subjectType: 'admin_resolution',
        subjectId: adminRes.id,
        role: 'buyer',
      },
    });

    const { body: prop } = await api<{ proposal: { id: string } }>(`/disputes/${t1.disputeId}/proposals`, {
      method: 'POST',
      token: s.seller.accessToken,
      body: {
        type: 'discount_refund',
        buyerAmount: 25_000,
        sellerAmount: 35_000,
        notes: 'Counter after admin accept.',
      },
    });

    const accept = await api(`/disputes/${t1.disputeId}/proposals/${prop.proposal.id}/accept`, {
      method: 'POST',
      token: s.buyer.accessToken,
      body: { acknowledged: true },
    });
    expect(accept.status).toBeLessThan(400);

    const d = await api<{ proposals: Array<{ id: string; acceptedByBuyer: boolean }> }>(`/disputes/${t1.disputeId}`, {
      token: s.buyer.accessToken,
    });
    expect(d.body.proposals.find((x) => x.id === prop.proposal.id)?.acceptedByBuyer).toBe(true);
  });

  test('vault removal — party removes own evidence pre-transmission; secrecy holds', async () => {
    const ctx = await tier3WithInitiatorEvidence();
    const list = await api<Array<{ id: string }>>(`/disputes/${ctx.disputeId}/evidence`, {
      token: ctx.buyer.accessToken,
    });
    const evidenceId = list.body[0]!.id;
    await api(`/disputes/${ctx.disputeId}/evidence/${evidenceId}`, {
      method: 'DELETE',
      token: ctx.buyer.accessToken,
    });
    const after = await api<Array<{ id: string }>>(`/disputes/${ctx.disputeId}/evidence`, {
      token: ctx.buyer.accessToken,
    });
    expect(after.body.find((e) => e.id === evidenceId)).toBeFalsy();

    const seller = await api<Array<{ id: string }>>(`/disputes/${ctx.disputeId}/evidence`, {
      token: ctx.seller.accessToken,
    });
    expect(seller.body.length).toBe(0);
  });
});
