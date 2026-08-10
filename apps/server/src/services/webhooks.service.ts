import crypto from 'node:crypto';
import { backoffMs, type WebhookEvent } from '@trustedpayer/shared';
import { prisma, type Db } from '../db.js';
import { env } from '../env.js';
import { logger } from '../logger.js';

/**
 * `t=<unix>,v1=<hex>` over `${timestamp}.${body}` — the same construction Stripe uses, so
 * integrators can reuse familiar verification code. Documented in docs/INTEGRATION.md.
 */
export function signPayload(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const mac = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

export function verifySignature(secret: string, body: string, header: string, toleranceSec = 300): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const ts = Number(parts.t);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > toleranceSec) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(parts.v1 ?? '');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const newWebhookSecret = (): string => `whsec_${crypto.randomBytes(24).toString('hex')}`;

/**
 * Queues one delivery row per matching subscription. Delivery itself is done by the scheduler so
 * a slow integrator endpoint can never slow down (or fail) a dispute mutation.
 */
export async function enqueueWebhook(
  event: WebhookEvent | string,
  payload: Record<string, unknown>,
  opts: { sandbox: boolean; apiKeyId?: string | null } = { sandbox: false },
  db: Db = prisma,
): Promise<number> {
  const subs = await db.webhookSubscription.findMany({
    where: {
      active: true,
      apiKey: { revokedAt: null, sandbox: opts.sandbox, ...(opts.apiKeyId ? { id: opts.apiKeyId } : {}) },
    },
    select: { id: true, events: true },
  });
  const targets = subs.filter((s) => s.events.length === 0 || s.events.includes(event));
  if (targets.length === 0) return 0;
  const body = { id: `evt_${crypto.randomUUID()}`, type: event, createdAt: new Date().toISOString(), data: payload };
  await db.webhookDelivery.createMany({
    data: targets.map((s) => ({
      subscriptionId: s.id,
      event,
      payload: body as never,
      nextAttemptAt: new Date(),
    })),
  });
  return targets.length;
}

/** Called by the scheduler tick. Sends everything due, with exponential backoff on failure. */
export async function deliverDueWebhooks(limit = 25, db: Db = prisma): Promise<number> {
  const due = await db.webhookDelivery.findMany({
    where: { status: 'pending', nextAttemptAt: { lte: new Date() } },
    take: limit,
    orderBy: { nextAttemptAt: 'asc' },
    include: { subscription: true },
  });
  let sent = 0;
  for (const delivery of due) {
    const body = JSON.stringify(delivery.payload);
    const attempts = delivery.attempts + 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.WEBHOOK_TIMEOUT_MS);
    try {
      const res = await fetch(delivery.subscription.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'TrustedPayer-Webhooks/1.0',
          'x-trustedpayer-event': delivery.event,
          'x-trustedpayer-delivery': delivery.id,
          'x-trustedpayer-signature': signPayload(delivery.subscription.secret, body),
        },
        body,
        signal: controller.signal,
      });
      const text = (await res.text()).slice(0, 2000);
      if (res.ok) {
        sent++;
        await db.webhookDelivery.update({
          where: { id: delivery.id },
          data: {
            status: 'delivered',
            attempts,
            responseStatus: res.status,
            responseBody: text,
            deliveredAt: new Date(),
            nextAttemptAt: null,
          },
        });
      } else {
        await failDelivery(db, delivery.id, attempts, res.status, text, `HTTP ${res.status}`);
      }
    } catch (err) {
      // Bookkeeping for one delivery must not abort the rest of the batch, so its own failure is
      // caught and reported instead of escaping into the scheduler tick.
      try {
        await failDelivery(db, delivery.id, attempts, null, null, (err as Error).message);
      } catch (bookkeepingErr) {
        logger.error(
          { err: bookkeepingErr, cause: err, deliveryId: delivery.id },
          'webhook.delivery_state_not_recorded',
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }
  return sent;
}

async function failDelivery(
  db: Db,
  id: string,
  attempts: number,
  status: number | null,
  body: string | null,
  error: string,
): Promise<void> {
  const exhausted = attempts >= env.WEBHOOK_MAX_ATTEMPTS;
  logger[exhausted ? 'error' : 'warn'](
    { deliveryId: id, attempts, status, error, exhausted },
    'webhook.delivery_failed',
  );
  await db.webhookDelivery.update({
    where: { id },
    data: {
      attempts,
      status: exhausted ? 'failed' : 'pending',
      responseStatus: status,
      responseBody: body,
      lastError: error,
      nextAttemptAt: exhausted ? null : new Date(Date.now() + backoffMs(attempts, 5_000)),
    },
  });
}
