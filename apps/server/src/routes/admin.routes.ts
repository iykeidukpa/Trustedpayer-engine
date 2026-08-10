import { AppError, CONDITION_MODES, RESOLUTION_TYPES } from '@trustedpayer/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { currentUser } from '../plugins/auth.js';
import { loadDisputeForViewer, serializeDispute } from '../serializers/dispute.serializer.js';
import { issueAdminResolution } from '../services/adminResolution.service.js';
import { listAudit } from '../services/audit.service.js';
import {
  cancelCondition,
  confirmProofInvalid,
  forceUnlockAll,
  verifyCondition,
} from '../services/condition.service.js';
import { describeConfig, setConfigValues } from '../services/config.service.js';
import { closeDispute } from '../services/dispute.service.js';
import { generateDossier } from '../services/evidence.service.js';
import { reversePrematureRelease } from '../services/settlement.service.js';

const idParam = z.object({ id: z.string().uuid() });

const sequencerRow = z.object({
  task: z.string().min(10).max(1000),
  owner: z.enum(['buyer', 'seller']),
  hours: z.number().int().min(1).max(8760),
  dependency: z.string().default('chain'),
  coreTrackType: z.enum(['RETURN_ITEM', 'DISPATCH_REPLACEMENT', 'SUBMIT_REVISION', 'RETURN', 'WORK']).nullish(),
});

export async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticateAdmin);

  app.get('/admin/overview', async () => {
    const [byStatus, byTier, open, resolved, slaBreaches, pendingReview] = await Promise.all([
      prisma.dispute.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.dispute.groupBy({ by: ['tier'], _count: { _all: true } }),
      prisma.dispute.count({ where: { status: { notIn: ['resolved', 'closed'] } } }),
      prisma.dispute.count({ where: { status: 'resolved' } }),
      prisma.dispute.count({
        where: { tierExpiry: { lt: new Date() }, status: { notIn: ['resolved', 'closed'] } },
      }),
      prisma.condition.count({ where: { status: 'admin_review' } }),
    ]);
    return {
      open,
      resolved,
      slaBreaches,
      conditionsAwaitingAdminReview: pendingReview,
      byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])),
      byTier: Object.fromEntries(byTier.map((r) => [String(r.tier), r._count._all])),
    };
  });

  /** Admin case queue: open disputes ordered by urgency (SLA breach → Tier 2/3 → recency). */
  app.get('/admin/queue', async (req) => {
    const query = z
      .object({
        tier: z.coerce.number().int().min(1).max(3).optional(),
        status: z.string().optional(),
        search: z.string().optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(50),
      })
      .parse(req.query);

    const where = {
      status: query.status ?? { notIn: ['resolved', 'closed'] },
      ...(query.tier ? { tier: query.tier } : {}),
      ...(query.search
        ? {
            OR: [
              { ref: { contains: query.search, mode: 'insensitive' as const } },
              { reason: { contains: query.search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [rows, total, overview] = await Promise.all([
      prisma.dispute.findMany({
        where,
        orderBy: [{ tier: 'desc' }, { tierExpiry: 'asc' }, { updatedAt: 'desc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        include: {
          buyer: { select: { name: true } },
          seller: { select: { name: true } },
          conditions: {
            where: { status: { in: ['admin_review', 'pending', 'submitted'] } },
            select: { id: true, status: true },
          },
        },
      }),
      prisma.dispute.count({ where }),
      prisma.condition.count({ where: { status: 'admin_review' } }),
    ]);

    const now = Date.now();
    return {
      data: rows.map((d) => ({
        id: d.id,
        ref: d.ref,
        status: d.status,
        tier: d.tier,
        amountNgn: d.amountNgn,
        reason: d.reason,
        preferredResolution: d.preferredResolution,
        buyerName: d.buyer.name,
        sellerName: d.seller.name,
        tierExpiry: d.tierExpiry?.toISOString() ?? null,
        isFrozen: d.isFrozen,
        unreadCount: 0,
        sandbox: d.sandbox,
        createdAt: d.createdAt.toISOString(),
        updatedAt: d.updatedAt.toISOString(),
        resolvedAt: d.resolvedAt?.toISOString() ?? null,
        slaBreached: !!d.tierExpiry && d.tierExpiry.getTime() < now,
        conditionsNeedingAttention: d.conditions.length,
        awaitingAdminReview: d.conditions.some((c) => c.status === 'admin_review'),
      })),
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      meta: { conditionsAwaitingAdminReview: overview },
    };
  });

  const loadAdminCase = async (id: string) => {
    const loaded = await loadDisputeForViewer(id);
    if (!loaded) throw new AppError('DISPUTE_NOT_FOUND');
    return serializeDispute(loaded, 'admin');
  };

  app.get('/admin/disputes/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    return loadAdminCase(id);
  });

  /** Alias used by the admin portal case detail route. */
  app.get('/admin/cases/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    return loadAdminCase(id);
  });

  /** Issue (or re-issue) the Tier 2 resolution, with the full condition sequencer. */
  app.post('/admin/disputes/:id/resolution', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const user = currentUser(req);
    const body = z
      .object({
        type: z.enum(RESOLUTION_TYPES),
        buyerAmount: z.number().int().min(0),
        sellerAmount: z.number().int().min(0),
        notes: z.string().min(20, 'Admin notes required (min 20 chars)').max(4000),
        conditionText: z.string().max(2000).nullish(),
        mode: z.enum(CONDITION_MODES).default('append'),
        rows: z.array(sequencerRow).default([]),
        primaryOwner: z.enum(['buyer', 'seller']).nullish(),
        primaryHours: z.number().int().min(1).max(8760).optional(),
        assignBoth: z.boolean().default(false),
        guardrailAcknowledged: z.boolean().default(false),
        carryTier1Condition: z.boolean().default(false),
        feeAllocations: z
          .array(
            z.object({
              lienType: z.string(),
              buyerBears: z.number().int().min(0),
              sellerBears: z.number().int().min(0),
              capturedAsPenalty: z.number().int().min(0),
            }),
          )
          .default([]),
      })
      .parse(req.body);

    const result = await issueAdminResolution(prisma, {
      disputeId: id,
      adminId: user.id,
      ...body,
      rows: body.rows as never,
    });
    const loaded = await loadDisputeForViewer(id);
    return reply.status(201).send({ immediate: result.immediate, dispute: await serializeDispute(loaded!, 'admin') });
  });

  // ── Condition overrides ────────────────────────────────────────────────────
  app.post('/admin/disputes/:id/conditions/:conditionId/force-verify', async (req) => {
    const { id } = idParam.parse(req.params);
    const { conditionId } = z.object({ conditionId: z.string().uuid() }).parse(req.params);
    const user = currentUser(req);
    await verifyCondition(prisma, { conditionId, byRole: 'admin', actorId: user.id, override: true });
    const loaded = await loadDisputeForViewer(id);
    return serializeDispute(loaded!, 'admin');
  });

  app.post('/admin/disputes/:id/conditions/:conditionId/confirm-invalid', async (req) => {
    const { id } = idParam.parse(req.params);
    const { conditionId } = z.object({ conditionId: z.string().uuid() }).parse(req.params);
    await confirmProofInvalid(prisma, conditionId, currentUser(req).id);
    const loaded = await loadDisputeForViewer(id);
    return serializeDispute(loaded!, 'admin');
  });

  app.post('/admin/disputes/:id/conditions/:conditionId/cancel', async (req) => {
    const { id } = idParam.parse(req.params);
    const { conditionId } = z.object({ conditionId: z.string().uuid() }).parse(req.params);
    const body = z.object({ note: z.string().max(500).optional() }).parse(req.body ?? {});
    await cancelCondition(prisma, conditionId, currentUser(req).id, body.note);
    const loaded = await loadDisputeForViewer(id);
    return serializeDispute(loaded!, 'admin');
  });

  app.post('/admin/disputes/:id/conditions/force-unlock', async (req) => {
    const { id } = idParam.parse(req.params);
    const unlocked = await forceUnlockAll(prisma, id, currentUser(req).id);
    const loaded = await loadDisputeForViewer(id);
    return { unlocked, dispute: await serializeDispute(loaded!, 'admin') };
  });

  // ── Case administration ────────────────────────────────────────────────────
  app.post('/admin/disputes/:id/reverse-settlement', async (req) => {
    const { id } = idParam.parse(req.params);
    const user = currentUser(req);
    await reversePrematureRelease(prisma, id, user.name, user.id);
    const loaded = await loadDisputeForViewer(id);
    return serializeDispute(loaded!, 'admin');
  });

  app.post('/admin/disputes/:id/close', async (req) => {
    const { id } = idParam.parse(req.params);
    const body = z.object({ reason: z.string().min(5).max(500) }).parse(req.body);
    const user = currentUser(req);
    await closeDispute(prisma, id, 'admin', user.id, body.reason);
    const loaded = await loadDisputeForViewer(id);
    return serializeDispute(loaded!, 'admin');
  });

  /** Export case file: the dossier JSON, doubling as the migration/portability format (§12). */
  app.get('/admin/disputes/:id/export', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const user = currentUser(req);
    const dossier = await generateDossier(prisma, {
      disputeId: id,
      role: 'admin',
      userId: user.id,
      attachToVault: false,
    });
    const dispute = await prisma.dispute.findUniqueOrThrow({ where: { id }, select: { ref: true } });
    return reply
      .header('content-type', 'application/json')
      .header('content-disposition', `attachment; filename="TrustedPayer_CaseFile_${dispute.ref}.json"`)
      .send(dossier.document);
  });

  // ── Config registry ────────────────────────────────────────────────────────
  app.get('/admin/config', async () => ({ registry: await describeConfig() }));

  app.patch('/admin/config', async (req) => {
    // Accept either `{ values: { key: value } }` (SDK) or a flat record of keys.
    const parsed = z
      .union([z.object({ values: z.record(z.unknown()) }), z.record(z.unknown())])
      .parse(req.body ?? {});
    const values =
      parsed && typeof parsed === 'object' && 'values' in parsed && parsed.values && typeof parsed.values === 'object'
        ? (parsed.values as Record<string, unknown>)
        : (parsed as Record<string, unknown>);
    const user = currentUser(req);
    const applied = await setConfigValues(values, user.id);
    return { applied, registry: await describeConfig() };
  });

  // ── Observability ──────────────────────────────────────────────────────────
  app.get('/admin/audit', async (req) => {
    const query = z
      .object({
        disputeId: z.string().uuid().optional(),
        action: z.string().optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(req.query);
    return listAudit(query);
  });

  app.get('/admin/jobs', async (req) => {
    const query = z.object({ status: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    return prisma.job.findMany({
      where: query.status ? { status: query.status } : {},
      orderBy: { runAt: 'asc' },
      take: query.limit,
    });
  });

  app.get('/admin/users', async () => {
    const users = await prisma.user.findMany({
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, email: true, role: true, sandbox: true, createdAt: true },
    });
    return users;
  });
}
