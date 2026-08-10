import { AppError, DISPUTE_REASONS, WEBHOOK_EVENTS, cleanText, shortId } from '@trustedpayer/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { currentUser, generateApiKey, hashPassword, requireScope } from '../plugins/auth.js';
import { loadDisputeForViewer, serializeDispute } from '../serializers/dispute.serializer.js';
import { createDispute } from '../services/dispute.service.js';
import { enqueueWebhook, newWebhookSecret } from '../services/webhooks.service.js';
import { ensureWallet } from '../services/wallet.service.js';

/**
 * Sandbox & third-party integration surface (master prompt Part 8).
 *
 * Two audiences share this file: signed-in integrators managing their keys and webhooks through
 * the console, and machine callers hitting `/sandbox/v1/*` with an API key. Everything created
 * here is flagged `sandbox: true` and never mixes with production records.
 */
export async function sandboxRoutes(app: FastifyInstance) {
  // ── Integrator console (session auth) ──────────────────────────────────────
  app.get('/sandbox/keys', { preHandler: [app.authenticate] }, async (req) => {
    const user = currentUser(req);
    const keys = await prisma.apiKey.findMany({
      where: { ownerId: user.id },
      orderBy: { createdAt: 'desc' },
      include: { subscriptions: true },
    });
    return keys.map((k) => ({
      id: k.id,
      integratorName: k.integratorName,
      prefix: k.prefix,
      masked: `tp_${k.sandbox ? 'test' : 'live'}_${k.prefix}_${'•'.repeat(12)}`,
      scopes: k.scopes,
      sandbox: k.sandbox,
      lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
      revokedAt: k.revokedAt?.toISOString() ?? null,
      createdAt: k.createdAt.toISOString(),
      webhooks: k.subscriptions.map((s) => ({ id: s.id, url: s.url, events: s.events, active: s.active })),
    }));
  });

  /** Self-serve issuance. The plaintext key is returned exactly once. */
  app.post('/sandbox/keys', { preHandler: [app.authenticate] }, async (req, reply) => {
    const user = currentUser(req);
    const body = z
      .object({
        integratorName: z.string().min(2).max(120),
        scopes: z.array(z.string()).default(['disputes:read', 'disputes:write', 'webhooks:manage']),
      })
      .parse(req.body);

    const { plain, prefix, hash } = generateApiKey(true);
    const key = await prisma.apiKey.create({
      data: {
        integratorName: cleanText(body.integratorName, 120),
        ownerId: user.id,
        prefix,
        keyHash: hash,
        scopes: body.scopes,
        sandbox: true,
      },
    });
    return reply.status(201).send({
      id: key.id,
      apiKey: plain,
      prefix,
      scopes: key.scopes,
      warning: 'Store this key now — it is never shown again.',
    });
  });

  app.delete('/sandbox/keys/:keyId', { preHandler: [app.authenticate] }, async (req) => {
    const { keyId } = z.object({ keyId: z.string().uuid() }).parse(req.params);
    const user = currentUser(req);
    const key = await prisma.apiKey.findUnique({ where: { id: keyId } });
    if (!key || key.ownerId !== user.id) throw new AppError('NOT_FOUND');
    await prisma.apiKey.update({ where: { id: keyId }, data: { revokedAt: new Date() } });
    return { revoked: true };
  });

  app.post('/sandbox/keys/:keyId/webhooks', { preHandler: [app.authenticate] }, async (req, reply) => {
    const { keyId } = z.object({ keyId: z.string().uuid() }).parse(req.params);
    const user = currentUser(req);
    const body = z
      .object({ url: z.string().url(), events: z.array(z.enum(WEBHOOK_EVENTS)).default([]) })
      .parse(req.body);
    const key = await prisma.apiKey.findUnique({ where: { id: keyId } });
    if (!key || key.ownerId !== user.id) throw new AppError('NOT_FOUND');

    const subscription = await prisma.webhookSubscription.create({
      data: { apiKeyId: keyId, url: body.url, events: body.events, secret: newWebhookSecret() },
    });
    return reply.status(201).send({
      id: subscription.id,
      url: subscription.url,
      events: subscription.events,
      secret: subscription.secret,
      note: 'Verify the x-trustedpayer-signature header with this secret (see docs/INTEGRATION.md).',
    });
  });

  app.delete('/sandbox/webhooks/:subscriptionId', { preHandler: [app.authenticate] }, async (req) => {
    const { subscriptionId } = z.object({ subscriptionId: z.string().uuid() }).parse(req.params);
    const user = currentUser(req);
    const sub = await prisma.webhookSubscription.findUnique({ where: { id: subscriptionId }, include: { apiKey: true } });
    if (!sub || sub.apiKey.ownerId !== user.id) throw new AppError('NOT_FOUND');
    await prisma.webhookSubscription.delete({ where: { id: subscriptionId } });
    return { deleted: true };
  });

  /** Live traffic for the sandbox console: recent API calls and webhook deliveries. */
  app.get('/sandbox/traffic', { preHandler: [app.authenticate] }, async (req) => {
    const user = currentUser(req);
    const keys = await prisma.apiKey.findMany({ where: { ownerId: user.id }, select: { id: true } });
    const keyIds = keys.map((k) => k.id);
    const [requests, deliveries] = await Promise.all([
      prisma.apiRequestLog.findMany({
        where: { apiKeyId: { in: keyIds } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.webhookDelivery.findMany({
        where: { subscription: { apiKeyId: { in: keyIds } } },
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: { subscription: { select: { url: true } } },
      }),
    ]);
    return {
      requests: requests.map((r) => ({
        id: r.id,
        method: r.method,
        path: r.path,
        status: r.status,
        durationMs: r.durationMs,
        createdAt: r.createdAt.toISOString(),
      })),
      deliveries: deliveries.map((d) => ({
        id: d.id,
        event: d.event,
        url: d.subscription.url,
        status: d.status,
        attempts: d.attempts,
        responseStatus: d.responseStatus,
        lastError: d.lastError,
        createdAt: d.createdAt.toISOString(),
        deliveredAt: d.deliveredAt?.toISOString() ?? null,
      })),
    };
  });

  app.post('/sandbox/webhooks/:subscriptionId/test', { preHandler: [app.authenticate] }, async (req) => {
    const { subscriptionId } = z.object({ subscriptionId: z.string().uuid() }).parse(req.params);
    const sub = await prisma.webhookSubscription.findUnique({ where: { id: subscriptionId } });
    if (!sub) throw new AppError('NOT_FOUND');
    await prisma.webhookDelivery.create({
      data: {
        subscriptionId,
        event: 'dispute.status_changed',
        payload: {
          id: `evt_test_${shortId('', 6)}`,
          type: 'dispute.status_changed',
          createdAt: new Date().toISOString(),
          data: { disputeId: 'test', ref: 'DSP-TESTTEST', status: 'pending', tier: 2, test: true },
        } as never,
        nextAttemptAt: new Date(),
      },
    });
    return { queued: true };
  });

  // ── Machine API (`x-api-key`) ──────────────────────────────────────────────
  app.register(async (api) => {
    api.addHook('preHandler', api.authenticateApiKey);

    api.get('/sandbox/v1/ping', async (req) => ({
      ok: true,
      integrator: req.apiKey!.integratorName,
      sandbox: req.apiKey!.sandbox,
      apiBase: `${env.PUBLIC_API_URL}/api/v1`,
    }));

    /**
     * Creates a sandbox transaction plus its two demo counterparties, so an integrator can go from
     * a fresh key to a live dispute in two calls.
     */
    api.post('/sandbox/v1/transactions', async (req, reply) => {
      requireScope(req, 'disputes:write');
      const body = z
        .object({
          reference: z.string().min(3).max(80).optional(),
          amountNgn: z.number().int().min(1),
          description: z.string().max(500).optional(),
          buyer: z.object({ name: z.string().min(2), email: z.string().email() }),
          seller: z.object({ name: z.string().min(2), email: z.string().email() }),
          meta: z.record(z.unknown()).default({}),
        })
        .parse(req.body);

      const password = await hashPassword(env.SEED_PASSWORD);
      const upsertParty = async (party: { name: string; email: string }, role: 'buyer' | 'seller') => {
        const user = await prisma.user.upsert({
          where: { email: party.email.toLowerCase() },
          create: { name: party.name, email: party.email.toLowerCase(), passwordHash: password, role, sandbox: true },
          update: {},
        });
        await ensureWallet(prisma, user.id);
        return user;
      };
      const buyer = await upsertParty(body.buyer, 'buyer');
      const seller = await upsertParty(body.seller, 'seller');

      const transaction = await prisma.transaction.create({
        data: {
          reference: body.reference ?? `SBX-${shortId('', 8)}`,
          amountNgn: body.amountNgn,
          description: body.description ?? null,
          buyerId: buyer.id,
          sellerId: seller.id,
          sandbox: true,
          apiKeyId: req.apiKey!.id,
          meta: body.meta as never,
        },
      });
      return reply.status(201).send({
        id: transaction.id,
        reference: transaction.reference,
        amountNgn: transaction.amountNgn,
        buyer: { id: buyer.id, email: buyer.email },
        seller: { id: seller.id, email: seller.email },
        loginPassword: env.SEED_PASSWORD,
      });
    });

    api.post('/sandbox/v1/disputes', async (req, reply) => {
      requireScope(req, 'disputes:write');
      const body = z
        .object({
          transactionId: z.string().uuid(),
          reason: z.enum(DISPUTE_REASONS),
          description: z.string().min(10).max(4000),
          openedBy: z.enum(['buyer', 'seller']).default('buyer'),
          preferredResolution: z.string().nullish(),
        })
        .parse(req.body);

      const transaction = await prisma.transaction.findUnique({ where: { id: body.transactionId } });
      if (!transaction) throw new AppError('TRANSACTION_NOT_FOUND');
      if (!transaction.sandbox) throw new AppError('SANDBOX_ONLY');

      const dispute = await createDispute(prisma, {
        transactionId: transaction.id,
        reason: body.reason,
        description: body.description,
        preferredResolution: body.preferredResolution ?? null,
        openedByRole: body.openedBy,
        openedById: body.openedBy === 'buyer' ? transaction.buyerId : transaction.sellerId,
        apiKeyId: req.apiKey!.id,
      });
      const loaded = await loadDisputeForViewer(dispute.id);
      return reply.status(201).send(await serializeDispute(loaded!, 'admin'));
    });

    api.get('/sandbox/v1/disputes/:id', async (req) => {
      requireScope(req, 'disputes:read');
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const dispute = await prisma.dispute.findUnique({ where: { id } });
      if (!dispute || dispute.apiKeyId !== req.apiKey!.id) throw new AppError('DISPUTE_NOT_FOUND');
      const loaded = await loadDisputeForViewer(id);
      return serializeDispute(loaded!, 'admin');
    });

    api.get('/sandbox/v1/disputes', async (req) => {
      requireScope(req, 'disputes:read');
      const rows = await prisma.dispute.findMany({
        where: { apiKeyId: req.apiKey!.id },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      return rows.map((d) => ({
        id: d.id,
        ref: d.ref,
        status: d.status,
        tier: d.tier,
        amountNgn: d.amountNgn,
        reason: d.reason,
        createdAt: d.createdAt.toISOString(),
      }));
    });

    /** Fires a real (signed) webhook for the integrator's endpoint so they can test verification. */
    api.post('/sandbox/v1/simulate/:event', async (req) => {
      requireScope(req, 'webhooks:manage');
      const { event } = z.object({ event: z.enum(WEBHOOK_EVENTS) }).parse(req.params);
      const body = z.record(z.unknown()).default({}).parse(req.body ?? {});
      const queued = await enqueueWebhook(event, { simulated: true, ...body }, { sandbox: true, apiKeyId: req.apiKey!.id });
      return { queued };
    });
  });
}
