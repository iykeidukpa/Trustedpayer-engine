import { api, evidenceForm, login, refreshSession, tinyPng, type Session } from './api.js';
import { db } from './db.js';

export interface PartySessions {
  buyer: Session;
  seller: Session;
  admin: Session;
}

let cached: PartySessions | null = null;
let funded = false;
let lastRefreshAt = 0;

export async function sessions(): Promise<PartySessions> {
  if (!cached) {
    const [buyer, seller, admin] = await Promise.all([
      login('buyer@trustedpayer.test'),
      login('seller@trustedpayer.test'),
      login('admin@trustedpayer.test'),
    ]);
    cached = { buyer, seller, admin };
    lastRefreshAt = Date.now();
    return cached;
  }
  // Long Neon suites outlive short access tokens — rotate every 10 minutes.
  if (Date.now() - lastRefreshAt > 10 * 60_000) {
    await Promise.all([
      refreshSession(cached.buyer),
      refreshSession(cached.seller),
      refreshSession(cached.admin),
    ]);
    lastRefreshAt = Date.now();
  }
  return cached;
}

async function ensureFunds(token: string): Promise<void> {
  if (funded) return;
  await api('/wallet/topup', { method: 'POST', token, body: { amount: 2_000_000 } });
  funded = true;
}

/**
 * Creates a fresh escrow transaction + Tier 1 dispute owned by the seeded buyer/seller.
 * Amount defaults below the internal-arbitration threshold so R21 can escalate internally.
 */
export async function openDispute(opts: {
  buyer: Session;
  seller: Session;
  amountNgn?: number;
  reason?: string;
  description?: string;
}): Promise<{ transactionId: string; disputeId: string; amountNgn: number; ref: string }> {
  const amountNgn = opts.amountNgn ?? 80_000;
  const reference = `TXN-QA-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 10)}`;

  const tx = await db().transaction.create({
    data: {
      reference,
      amountNgn,
      buyerId: opts.buyer.user.id,
      sellerId: opts.seller.user.id,
      description: `QA fixture ${reference}`,
      status: 'escrow_held',
    },
  });

  const { body: dispute } = await api<{ id: string; ref: string; amountNgn: number }>('/disputes', {
    method: 'POST',
    token: opts.buyer.accessToken,
    body: {
      transactionId: tx.id,
      reason: opts.reason ?? 'Quality Dispute',
      description: opts.description ?? 'Automated QA fixture — item does not match the agreed specification.',
      preferredResolution: 'discount_refund',
    },
  });

  return { transactionId: tx.id, disputeId: dispute.id, amountNgn: dispute.amountNgn, ref: dispute.ref };
}

export async function escalateTier2(disputeId: string, token: string): Promise<void> {
  await ensureFunds(token);
  await api(`/disputes/${disputeId}/escalate`, {
    method: 'POST',
    token,
    body: { reason: 'DISAGREEMENT_ON_TERMS', notes: 'QA escalation to Tier 2 for regression coverage.' },
  });
}

export async function escalateTier3(
  disputeId: string,
  token: string,
  provider: 'internal' | 'external' | 'nicarb' | 'aaa' = 'nicarb',
): Promise<void> {
  await ensureFunds(token);
  await api(`/disputes/${disputeId}/arbitration`, {
    method: 'POST',
    token,
    body: { provider, reason: 'Evidence dispute — QA Tier 3 fixture.' },
  });
}

export async function payArbitrationFee(disputeId: string, token: string): Promise<void> {
  await ensureFunds(token);
  await api(`/disputes/${disputeId}/arbitration/fee`, { method: 'POST', token, body: {} });
}

export async function uploadEvidence(disputeId: string, token: string, name = 'proof.png'): Promise<unknown> {
  // Multipart bodies are single-use; rebuild FormData on each attempt for Neon/API blips.
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const { body } = await api(`/disputes/${disputeId}/evidence`, {
        method: 'POST',
        token,
        form: evidenceForm([tinyPng(name)]),
        _retries: 0,
      });
      return body;
    } catch (err) {
      last = err;
      const transient =
        err instanceof Error &&
        (/fetch failed|ECONNRESET|ECONNREFUSED|socket|INTERNAL_ERROR|Something went wrong/i.test(
          err.message,
        ) ||
          (typeof (err as { code?: string }).code === 'string' &&
            ['INTERNAL_ERROR', 'RATE_LIMITED'].includes((err as { code: string }).code)));
      if (!transient || attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 1_500 * (attempt + 1)));
    }
  }
  throw last;
}

/** External awards require a signed ruling document (R21 / deliverRuling). */
export async function uploadRulingDocument(disputeId: string, adminToken: string): Promise<string> {
  const form = new FormData();
  form.append('files', tinyPng('ruling.png'));
  const { body } = await api<{ id: string }>(`/disputes/${disputeId}/arbitration/ruling-document`, {
    method: 'POST',
    token: adminToken,
    form,
  });
  return body.id;
}

export async function deliverExternalRuling(
  disputeId: string,
  adminToken: string,
  body: Record<string, unknown>,
): Promise<void> {
  const rulingFileId = await uploadRulingDocument(disputeId, adminToken);
  await api(`/disputes/${disputeId}/arbitration/ruling`, {
    method: 'POST',
    token: adminToken,
    body: { ...body, rulingFileId, confirmPhrase: body.confirmPhrase ?? 'CONFIRM' },
  });
}

/** Drive a dispute into Tier 3 evidence_gathering with the initiator's evidence already in. */
export async function tier3WithInitiatorEvidence(opts?: {
  amountNgn?: number;
  provider?: 'internal' | 'nicarb';
}): Promise<PartySessions & { disputeId: string; amountNgn: number }> {
  const s = await sessions();
  await ensureFunds(s.buyer.accessToken);
  const { disputeId, amountNgn } = await openDispute({
    buyer: s.buyer,
    seller: s.seller,
    amountNgn: opts?.amountNgn ?? 80_000,
  });
  // Tier 3 can be opened directly from Tier 1 — skipping Tier 2 halves fixture latency on Neon.
  await escalateTier3(disputeId, s.buyer.accessToken, opts?.provider ?? 'nicarb');
  await payArbitrationFee(disputeId, s.buyer.accessToken);
  await uploadEvidence(disputeId, s.buyer.accessToken, 'buyer-evidence.png');
  return { ...s, disputeId, amountNgn };
}

export async function issueAdminResolution(
  disputeId: string,
  adminToken: string,
  body: Record<string, unknown>,
): Promise<{ immediate?: boolean; dispute: { id: string; status: string; conditions: Array<Record<string, unknown>> } }> {
  const { body: res } = await api<{
    immediate?: boolean;
    dispute: { id: string; status: string; conditions: Array<Record<string, unknown>> };
  }>(`/admin/disputes/${disputeId}/resolution`, {
    method: 'POST',
    token: adminToken,
    body: {
      type: 'discount_refund',
      buyerAmount: 40_000,
      sellerAmount: 40_000,
      notes: 'QA admin resolution notes — at least twenty characters for validation.',
      mode: 'override',
      rows: [],
      guardrailAcknowledged: true,
      ...body,
    },
  });
  return res;
}
