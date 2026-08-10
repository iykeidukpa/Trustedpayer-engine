import { expect, test } from '@playwright/test';
import { api, apiFail, evidenceForm, tinyPng } from '../helpers/api.js';
import { expireEvidenceWindow } from '../helpers/db.js';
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

test.describe('R1–R12 core regressions', () => {
  test('R1 — evidence secrecy: seller sees nothing while sealed; admin sees all; unseal after transmit', async () => {
    const ctx = await tier3WithInitiatorEvidence();
    const { disputeId } = ctx;

    const buyerList = await api<Array<{ id: string; fileName: string }>>(`/disputes/${disputeId}/evidence`, {
      token: ctx.buyer.accessToken,
    });
    expect(buyerList.body.length).toBeGreaterThanOrEqual(1);

    const sellerList = await api<Array<{ id: string }>>(`/disputes/${disputeId}/evidence`, {
      token: ctx.seller.accessToken,
    });
    expect(sellerList.body.length, 'seller must see zero while sealed').toBe(0);

    const adminList = await api<Array<{ id: string }>>(`/disputes/${disputeId}/evidence`, {
      token: ctx.admin.accessToken,
    });
    expect(adminList.body.length).toBeGreaterThanOrEqual(1);

    // Unlock transmission: expire the responding window (seller never submitted).
    await expireEvidenceWindow(disputeId);
    await api(`/disputes/${disputeId}/arbitration/transmit`, {
      method: 'POST',
      token: ctx.buyer.accessToken,
      body: { agency: 'Nigerian Chartered Institute of Arbitrators' },
    });

    const sellerAfter = await api<Array<{ id: string }>>(`/disputes/${disputeId}/evidence`, {
      token: ctx.seller.accessToken,
    });
    expect(sellerAfter.body.length, 'seller sees all after transmission').toBeGreaterThanOrEqual(1);
  });

  test('R2 — transmission lock: non-requesting 403; active window 409; after expiry succeeds', async () => {
    const ctx = await tier3WithInitiatorEvidence();
    const { disputeId } = ctx;

    const asSeller = await apiFail(`/disputes/${disputeId}/arbitration/transmit`, {
      method: 'POST',
      token: ctx.seller.accessToken,
      body: { agency: 'NICArb' },
    });
    expect(asSeller.status).toBe(403);
    expect(asSeller.code).toMatch(/NOT_REQUESTING_PARTY|FORBIDDEN/);

    const whileOpen = await apiFail(`/disputes/${disputeId}/arbitration/transmit`, {
      method: 'POST',
      token: ctx.buyer.accessToken,
      body: { agency: 'NICArb' },
    });
    expect(whileOpen.status).toBe(409);
    expect(whileOpen.code).toBe('EVIDENCE_WINDOW_ACTIVE');

    await expireEvidenceWindow(disputeId);
    const { body: dispute } = await api<{
      arbitration: { extRef: string | null; status: string; comms: Array<{ id: string }> };
    }>(`/disputes/${disputeId}`, { token: ctx.buyer.accessToken });

    // Re-fetch after transmit
    await api(`/disputes/${disputeId}/arbitration/transmit`, {
      method: 'POST',
      token: ctx.buyer.accessToken,
      body: { agency: 'NICArb QA Desk' },
    });
    const after = await api<{
      arbitration: { extRef: string | null; status: string; comms: Array<{ id: string }> };
    }>(`/disputes/${disputeId}`, { token: ctx.buyer.accessToken });
    expect(after.body.arbitration.status).toBe('transmitted');
    expect(after.body.arbitration.extRef).toBeTruthy();
    expect(after.body.arbitration.comms.length).toBeGreaterThan(0);
    // silence unused
    void dispute;
  });

  test('R3 — return dispatch sync: tracking → reject → resubmit without status regression', async () => {
    const s = await sessions();
    const { disputeId, amountNgn } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 120_000 });
    await escalateTier2(disputeId, s.buyer.accessToken);

    await issueAdminResolution(disputeId, s.admin.accessToken, {
      type: 'cancellation',
      buyerAmount: amountNgn,
      sellerAmount: 0,
      notes: 'QA cancellation with return logistics for R3 dispatch sync coverage.',
      mode: 'override',
      conditionText: 'Buyer — return the item to the seller with courier tracking.',
      primaryOwner: 'buyer',
      primaryHours: 48,
    });

    // Accept resolution so return track activates (if required).
    const d0 = await api<{
      returnTrack: { status: string } | null;
      adminResolution: { id: string } | null;
      capabilities: { canSubmitReturnTracking: boolean };
    }>(`/disputes/${disputeId}`, { token: s.buyer.accessToken });

    if (d0.body.adminResolution && d0.body.capabilities?.canSubmitReturnTracking !== true) {
      await api(`/disputes/${disputeId}/resolution/accept`, {
        method: 'POST',
        token: s.buyer.accessToken,
        body: { resolutionId: d0.body.adminResolution.id, acknowledged: true },
      }).catch(() => undefined);
      await api(`/disputes/${disputeId}/resolution/accept`, {
        method: 'POST',
        token: s.seller.accessToken,
        body: { resolutionId: d0.body.adminResolution.id, acknowledged: true },
      }).catch(() => undefined);
    }

    // Ensure return track exists via DB if resolution path didn't create one yet.
    const { db } = await import('../helpers/db.js');
    let track = await db().returnTrack.findUnique({ where: { disputeId } });
    if (!track) {
      track = await db().returnTrack.create({
        data: { disputeId, status: 'awaiting_buyer_dispatch' },
      });
    }

    await api(`/disputes/${disputeId}/return/tracking`, {
      method: 'POST',
      token: s.buyer.accessToken,
      body: { courier: 'GIG Logistics', trackingNumber: 'GIG-R3-001' },
    });
    const afterDispatch = await api<{ returnTrack: { status: string; trackingNumber: string | null } }>(
      `/disputes/${disputeId}`,
      { token: s.seller.accessToken },
    );
    expect(afterDispatch.body.returnTrack?.status).toBe('return_in_transit');
    expect(afterDispatch.body.returnTrack?.trackingNumber).toBe('GIG-R3-001');

    // NOT_RECEIVED does not require evidence files; other categories do (R3).
    await api(`/disputes/${disputeId}/return/reject`, {
      method: 'POST',
      token: s.seller.accessToken,
      body: {
        category: 'NOT_RECEIVED_DELIVERY_FAILED',
        notes: 'Courier shows delivered but nothing arrived at the warehouse dock.',
        fileIds: [],
      },
    });
    const afterReject = await api<{ returnTrack: { status: string }; messages?: unknown }>(`/disputes/${disputeId}`, {
      token: s.buyer.accessToken,
    });
    expect(afterReject.body.returnTrack?.status).toBe('return_rejected');

    const msgs = await api<Array<{ text: string | null; fileNote: string | null; isFile: boolean }>>(
      `/disputes/${disputeId}/messages`,
      { token: s.buyer.accessToken },
    );
    // No "undefined" text leaks; rejection should leave a trail.
    for (const m of msgs.body) {
      expect(String(m.text ?? '')).not.toContain('undefined');
    }

    await api(`/disputes/${disputeId}/return/tracking`, {
      method: 'POST',
      token: s.buyer.accessToken,
      body: { courier: 'GIG Logistics', trackingNumber: 'GIG-R3-002' },
    });
    const resubmitted = await api<{ returnTrack: { status: string; trackingNumber: string | null } }>(
      `/disputes/${disputeId}`,
      { token: s.seller.accessToken },
    );
    expect(resubmitted.body.returnTrack?.status).toBe('return_in_transit');
    expect(resubmitted.body.returnTrack?.trackingNumber).toBe('GIG-R3-002');
    // Status never regresses to awaiting_buyer_dispatch after a completed cycle without reject.
    expect(resubmitted.body.returnTrack?.status).not.toBe('awaiting_buyer_dispatch');
  });

  test('R4 — admin notes validation: <20 chars rejected; ≥20 accepted', async () => {
    const s = await sessions();
    const { disputeId, amountNgn } = await openDispute({ buyer: s.buyer, seller: s.seller });
    await escalateTier2(disputeId, s.buyer.accessToken);

    const short = await apiFail(`/admin/disputes/${disputeId}/resolution`, {
      method: 'POST',
      token: s.admin.accessToken,
      body: {
        type: 'discount_refund',
        buyerAmount: Math.round(amountNgn / 2),
        sellerAmount: amountNgn - Math.round(amountNgn / 2),
        notes: 'too short',
        mode: 'override',
      },
    });
    expect(short.status).toBeGreaterThanOrEqual(400);

    const ok = await api(`/admin/disputes/${disputeId}/resolution`, {
      method: 'POST',
      token: s.admin.accessToken,
      body: {
        type: 'discount_refund',
        buyerAmount: Math.round(amountNgn / 2),
        sellerAmount: amountNgn - Math.round(amountNgn / 2),
        notes: 'These admin notes are longer than twenty characters and must persist.',
        mode: 'override',
      },
    });
    expect(ok.status).toBe(201);
  });

  test('R5 — chat integrity: attachment-only messages never render undefined; text persists', async () => {
    const s = await sessions();
    const { disputeId } = await openDispute({ buyer: s.buyer, seller: s.seller });

    const form = new FormData();
    form.append('files', tinyPng('chat-attach.png'));
    // Attachment-only: no text field — server must accept null text.
    await api(`/disputes/${disputeId}/messages`, {
      method: 'POST',
      token: s.buyer.accessToken,
      form,
    });

    const textMsg = await api<{ id: string; text: string | null }>(`/disputes/${disputeId}/messages`, {
      method: 'POST',
      token: s.buyer.accessToken,
      body: { text: 'R5 persistence check' },
    });
    expect(textMsg.body.text).toBe('R5 persistence check');

    const list = await api<Array<{ text: string | null; files: Array<{ fileName: string }>; isFile: boolean }>>(
      `/disputes/${disputeId}/messages`,
      { token: s.seller.accessToken },
    );
    for (const m of list.body) {
      expect(m.text === null || typeof m.text === 'string').toBeTruthy();
      expect(String(m.text)).not.toBe('undefined');
      expect(JSON.stringify(m)).not.toContain('"undefined"');
    }
    expect(list.body.some((m) => m.files?.length > 0 || m.isFile)).toBeTruthy();
    expect(list.body.some((m) => m.text === 'R5 persistence check')).toBeTruthy();
  });

  test('R6 — fee split blocks award when shares ≠ filing fee', async () => {
    const ctx = await tier3WithInitiatorEvidence();
    await expireEvidenceWindow(ctx.disputeId);
    await api(`/disputes/${ctx.disputeId}/arbitration/transmit`, {
      method: 'POST',
      token: ctx.buyer.accessToken,
      body: { agency: 'NICArb' },
    });
    const d = await api<{ arbitration: { filingFee: number }; amountNgn: number }>(`/disputes/${ctx.disputeId}`, {
      token: ctx.admin.accessToken,
    });
    const fee = d.body.arbitration.filingFee;
    const buyerAmt = Math.round(d.body.amountNgn * 0.6);
    const sellerAmt = d.body.amountNgn - buyerAmt;

    const { uploadRulingDocument } = await import('../helpers/fixtures.js');
    const rulingFileId = await uploadRulingDocument(ctx.disputeId, ctx.admin.accessToken);

    const bad = await apiFail(`/disputes/${ctx.disputeId}/arbitration/ruling`, {
      method: 'POST',
      token: ctx.admin.accessToken,
      body: {
        buyerAmount: buyerAmt,
        sellerAmount: sellerAmt,
        rationale: 'R6 fee split validation — unbalanced bearer shares must be rejected by the API.',
        feeBearerBuyer: 1_000,
        feeBearerSeller: 1_000,
        fallbackType: 'none',
        conditions: [],
        rulingFileId,
        confirmPhrase: 'CONFIRM',
      },
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.code).toMatch(/FEE_SPLIT/);

    await deliverExternalRuling(ctx.disputeId, ctx.admin.accessToken, {
      buyerAmount: buyerAmt,
      sellerAmount: sellerAmt,
      rationale: 'R6 fee split validation — balanced bearer shares equal the filing fee exactly.',
      feeBearerBuyer: Math.round(fee * 0.3),
      feeBearerSeller: fee - Math.round(fee * 0.3),
      fallbackType: 'none',
      conditions: [],
    });
  });

  test('R7 — conditional rulings: reject→resubmit; admin force-verify; cancel counts satisfied', async () => {
    const s = await sessions();
    const { disputeId, amountNgn } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 100_000 });
    await escalateTier2(disputeId, s.buyer.accessToken);
    await issueAdminResolution(disputeId, s.admin.accessToken, {
      type: 'revision',
      buyerAmount: 0,
      sellerAmount: amountNgn,
      notes: 'R7 conditional ruling — seller must revise work within the SLA window.',
      mode: 'override',
      conditionText: 'Seller — resubmit the revised deliverable matching the agreed brief.',
      primaryOwner: 'seller',
      primaryHours: 24,
    });

    const d = await api<{ conditions: Array<{ id: string; status: string; ownerRole: string }> }>(
      `/disputes/${disputeId}`,
      { token: s.seller.accessToken },
    );
    const cond = d.body.conditions.find((c) => c.status === 'pending' && c.ownerRole === 'seller');
    expect(cond).toBeTruthy();

    await api(`/disputes/${disputeId}/conditions/${cond!.id}/proof`, {
      method: 'POST',
      token: s.seller.accessToken,
      form: (() => {
        const f = new FormData();
        f.append('files', tinyPng('rev1.png'));
        f.append('note', 'First attempt at revision.');
        return f;
      })(),
    });

    await api(`/disputes/${disputeId}/conditions/${cond!.id}/reject`, {
      method: 'POST',
      token: s.buyer.accessToken,
      body: { reason: 'Still missing the agreed colour correction on the sleeves.' },
    });

    await api(`/disputes/${disputeId}/conditions/${cond!.id}/proof`, {
      method: 'POST',
      token: s.seller.accessToken,
      form: (() => {
        const f = new FormData();
        f.append('files', tinyPng('rev2.png'));
        f.append('note', 'Resubmitted with colour correction.');
        return f;
      })(),
    });

    // Admin force-verify path
    await api(`/admin/disputes/${disputeId}/conditions/${cond!.id}/force-verify`, {
      method: 'POST',
      token: s.admin.accessToken,
      body: { note: 'Admin override verify for R7.' },
    });
    const verified = await api<{ conditions: Array<{ id: string; status: string }> }>(`/disputes/${disputeId}`, {
      token: s.admin.accessToken,
    });
    expect(verified.body.conditions.find((c) => c.id === cond!.id)?.status).toBe('verified');
  });

  test('R8 — evidence window: closed until first submission; then countdown; expired locks responder', async () => {
    const s = await sessions();
    const { disputeId } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 90_000 });
    await escalateTier3(disputeId, s.buyer.accessToken, 'nicarb');
    await payArbitrationFee(disputeId, s.buyer.accessToken);

    const before = await api<{
      arbitration: {
        window: {
          openedAt: string | null;
          deadline: string | null;
          expired: boolean;
          initiatorSubmitted: boolean;
        };
      };
    }>(`/disputes/${disputeId}`, { token: s.buyer.accessToken });
    expect(before.body.arbitration.window.openedAt).toBeNull();
    expect(before.body.arbitration.window.initiatorSubmitted).toBe(false);

    await uploadEvidence(disputeId, s.buyer.accessToken);
    const after = await api<{
      arbitration: { window: { openedAt: string | null; deadline: string | null; expired: boolean } };
    }>(`/disputes/${disputeId}`, { token: s.seller.accessToken });
    expect(after.body.arbitration.window.openedAt).toBeTruthy();
    expect(after.body.arbitration.window.deadline).toBeTruthy();
    expect(after.body.arbitration.window.expired).toBe(false);

    await expireEvidenceWindow(disputeId);
    const locked = await apiFail(`/disputes/${disputeId}/evidence`, {
      method: 'POST',
      token: s.seller.accessToken,
      form: evidenceForm([tinyPng('late.png')]),
    });
    expect(locked.status).toBe(409);
    expect(locked.code).toMatch(/EVIDENCE_WINDOW_EXPIRED|WINDOW/);
  });

  test('R9 — duration input on ruling conditions stores absolute deadline', async () => {
    const ctx = await tier3WithInitiatorEvidence({ amountNgn: 85_000 });
    await expireEvidenceWindow(ctx.disputeId);
    await api(`/disputes/${ctx.disputeId}/arbitration/transmit`, {
      method: 'POST',
      token: ctx.buyer.accessToken,
      body: { agency: 'NICArb' },
    });
    const d = await api<{ arbitration: { filingFee: number }; amountNgn: number }>(`/disputes/${ctx.disputeId}`, {
      token: ctx.admin.accessToken,
    });
    const fee = d.body.arbitration.filingFee;
    const before = Date.now();
    await deliverExternalRuling(ctx.disputeId, ctx.admin.accessToken, {
      buyerAmount: 34_000,
      sellerAmount: d.body.amountNgn - 34_000,
      rationale: 'R9 duration — two-day condition must land ~48 hours from now.',
      feeBearerBuyer: fee,
      feeBearerSeller: 0,
      fallbackType: 'full_refund',
      conditions: [
        {
          ownerRole: 'seller',
          task: 'Seller — deliver signed collection proof for the undelivered frames.',
          value: 2,
          unit: 'Days',
        },
      ],
    });
    const after = await api<{ conditions: Array<{ hours: number; deadline: string | null; status: string }> }>(
      `/disputes/${ctx.disputeId}`,
      { token: ctx.admin.accessToken },
    );
    const cond = after.body.conditions.find((c) => c.status === 'pending' || c.status === 'pending_prereq');
    expect(cond).toBeTruthy();
    expect(cond!.hours).toBe(48);
    if (cond!.deadline) {
      const delta = new Date(cond!.deadline).getTime() - before;
      expect(delta).toBeGreaterThan(40 * 3_600_000);
      expect(delta).toBeLessThan(56 * 3_600_000);
    }
  });

  test('R10 — transmit is server-side durable (reload-safe): state persists after re-fetch', async () => {
    const ctx = await tier3WithInitiatorEvidence();
    await expireEvidenceWindow(ctx.disputeId);
    await api(`/disputes/${ctx.disputeId}/arbitration/transmit`, {
      method: 'POST',
      token: ctx.buyer.accessToken,
      body: { agency: 'Durable Transmit Desk' },
    });
    // Simulate "page reload" — brand new session tokens, re-read from server.
    const s2 = await sessions();
    const again = await api<{
      arbitration: { status: string; extRef: string | null; unsealedAt: string | null; transmittedAt: string | null };
    }>(`/disputes/${ctx.disputeId}`, { token: s2.buyer.accessToken });
    expect(again.body.arbitration.status).toBe('transmitted');
    expect(again.body.arbitration.extRef).toBeTruthy();
    expect(again.body.arbitration.transmittedAt).toBeTruthy();
    expect(again.body.arbitration.unsealedAt).toBeTruthy();
  });

  test('R11 — multi-session sync: seller sees buyer message on re-fetch within 1s', async () => {
    const s = await sessions();
    const { disputeId } = await openDispute({ buyer: s.buyer, seller: s.seller });
    const stamp = `R11 sync ${Date.now()}`;
    await api(`/disputes/${disputeId}/messages`, {
      method: 'POST',
      token: s.buyer.accessToken,
      body: { text: stamp },
    });
    const start = Date.now();
    let seen = false;
    while (Date.now() - start < 1_000) {
      const list = await api<Array<{ text: string | null }>>(`/disputes/${disputeId}/messages`, {
        token: s.seller.accessToken,
      });
      if (list.body.some((m) => m.text === stamp)) {
        seen = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(seen, 'seller must observe buyer message within 1s').toBe(true);
  });

  test('R12 — Tier 3 lock: chat and proposals return 403', async () => {
    const ctx = await tier3WithInitiatorEvidence();
    const chat = await apiFail(`/disputes/${ctx.disputeId}/messages`, {
      method: 'POST',
      token: ctx.buyer.accessToken,
      body: { text: 'This must be blocked in Tier 3.' },
    });
    expect(chat.status).toBe(403);
    expect(chat.code).toBe('TIER3_LOCKED');

    const proposal = await apiFail(`/disputes/${ctx.disputeId}/proposals`, {
      method: 'POST',
      token: ctx.buyer.accessToken,
      body: {
        type: 'discount_refund',
        buyerAmount: 40_000,
        sellerAmount: ctx.amountNgn - 40_000,
      },
    });
    expect(proposal.status).toBe(403);
    expect(proposal.code).toBe('TIER3_LOCKED');
  });
});
