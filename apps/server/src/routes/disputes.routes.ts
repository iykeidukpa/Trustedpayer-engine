import {
  AppError,
  DISPUTE_REASONS,
  RESOLUTION_TYPES,
  cleanText,
  type PartyRole,
} from '@trustedpayer/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { currentUser, isAdmin } from '../plugins/auth.js';
import { loadDisputeForViewer, serializeDispute, type Viewer } from '../serializers/dispute.serializer.js';
import { acceptAdminResolution, requestAdminReview } from '../services/adminResolution.service.js';
import { postMessage } from '../services/chat.service.js';
import { rejectCondition, submitProof, verifyCondition } from '../services/condition.service.js';
import {
  assertNotTier3Locked,
  assertOpen,
  assertVersion,
  createDispute,
  escalateToTier2,
  roleOn,
} from '../services/dispute.service.js';
import { acceptProposal, createProposal, declineProposal } from '../services/proposal.service.js';
import { confirmReceipt, rejectReturn, submitTracking, waiveReturn } from '../services/return.service.js';
import { consumeUpload } from '../services/upload.service.js';

const idParam = z.object({ id: z.string().uuid() });

/** Loads the dispute and the caller's role on it in one step; throws if they are not a party. */
async function context(req: FastifyRequest, disputeId: string) {
  const user = currentUser(req);
  const dispute = await prisma.dispute.findUnique({ where: { id: disputeId } });
  if (!dispute) throw new AppError('DISPUTE_NOT_FOUND');
  const viewer: Viewer = roleOn(dispute, user);
  return { user, dispute, viewer };
}

async function respondWithDispute(disputeId: string, viewer: Viewer) {
  const loaded = await loadDisputeForViewer(disputeId);
  if (!loaded) throw new AppError('DISPUTE_NOT_FOUND');
  return serializeDispute(loaded, viewer);
}

export async function disputeRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  // ── Collection ─────────────────────────────────────────────────────────────
  app.get('/disputes', async (req) => {
    const user = currentUser(req);
    const query = z
      .object({
        status: z.string().optional(),
        tier: z.coerce.number().int().min(1).max(3).optional(),
        role: z.enum(['buyer', 'seller']).optional(),
        search: z.string().optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
      })
      .parse(req.query);

    const scope = isAdmin(user)
      ? {}
      : query.role === 'buyer'
        ? { buyerId: user.id }
        : query.role === 'seller'
          ? { sellerId: user.id }
          : { OR: [{ buyerId: user.id }, { sellerId: user.id }] };

    const where = {
      ...scope,
      ...(query.status ? { status: query.status } : {}),
      ...(query.tier ? { tier: query.tier } : {}),
      ...(query.search
        ? { OR: [{ ref: { contains: query.search, mode: 'insensitive' as const } }, { reason: { contains: query.search, mode: 'insensitive' as const } }] }
        : {}),
    };

    const [rows, total] = await Promise.all([
      prisma.dispute.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        include: { buyer: { select: { name: true } }, seller: { select: { name: true } } },
      }),
      prisma.dispute.count({ where }),
    ]);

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
      })),
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  });

  app.post('/disputes', async (req, reply) => {
    const user = currentUser(req);
    const body = z
      .object({
        transactionId: z.string().uuid(),
        reason: z.enum(DISPUTE_REASONS),
        description: z.string().min(10, 'Describe the issue (min 10 chars)'),
        preferredResolution: z.enum(RESOLUTION_TYPES).nullish(),
      })
      .parse(req.body);

    const transaction = await prisma.transaction.findUnique({ where: { id: body.transactionId } });
    if (!transaction) throw new AppError('TRANSACTION_NOT_FOUND');
    const openedByRole: PartyRole =
      transaction.buyerId === user.id ? 'buyer' : transaction.sellerId === user.id ? 'seller' : (() => {
        throw new AppError('NOT_A_PARTY');
      })();

    const dispute = await createDispute(prisma, {
      transactionId: body.transactionId,
      reason: body.reason,
      description: body.description,
      preferredResolution: body.preferredResolution ?? null,
      openedByRole,
      openedById: user.id,
    });
    return reply.status(201).send(await respondWithDispute(dispute.id, openedByRole));
  });

  app.get('/disputes/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    const { viewer } = await context(req, id);
    return respondWithDispute(id, viewer);
  });

  // ── Chat ───────────────────────────────────────────────────────────────────
  app.get('/disputes/:id/messages', async (req) => {
    const { id } = idParam.parse(req.params);
    await context(req, id);
    const query = z
      .object({ before: z.string().datetime().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) })
      .parse(req.query);

    const rows = await prisma.message.findMany({
      where: { disputeId: id, ...(query.before ? { createdAt: { lt: new Date(query.before) } } : {}) },
      orderBy: { createdAt: 'desc' },
      take: query.limit,
      include: { files: true, sender: { select: { name: true } } },
    });
    return rows.reverse().map((m) => ({
      id: m.id,
      disputeId: m.disputeId,
      senderRole: m.senderRole,
      senderName: m.sender?.name ?? null,
      text: m.text,
      isSystem: m.isSystem,
      isNodal: m.isNodal,
      isFile: m.isFile,
      fileNote: m.fileNote,
      files: m.files.map((f) => ({
        id: f.id,
        fileName: f.fileName,
        mimeType: f.mimeType,
        size: f.size,
        sha256: f.sha256,
        url: `/api/v1/files/${f.id}`,
      })),
      createdAt: m.createdAt.toISOString(),
    }));
  });

  app.post('/disputes/:id/messages', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    assertNotTier3Locked(dispute);

    // Multipart when there are attachments, JSON otherwise — both land in the same writer.
    if (req.isMultipart()) {
      const { files, fields } = await consumeUpload(req, { disputeId: id, uploaderId: user.id, kind: 'attachment' });
      if (files.length === 0 && !fields.text) throw new AppError('PROOF_REQUIRED');
      const message = await postMessage(prisma, {
        disputeId: id,
        senderRole: viewer,
        senderId: user.id,
        text: fields.text ? cleanText(fields.text, 4000) : null,
        fileIds: files.map((f) => f.id),
        fileNote: fields.fileNote ?? null,
      });
      return reply.status(201).send(message);
    }

    const body = z.object({ text: z.string().min(1).max(4000) }).parse(req.body);
    const message = await postMessage(prisma, {
      disputeId: id,
      senderRole: viewer,
      senderId: user.id,
      text: body.text,
    });
    return reply.status(201).send(message);
  });

  // ── Proposals ──────────────────────────────────────────────────────────────
  app.post('/disputes/:id/proposals', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    assertNotTier3Locked(dispute);
    if (viewer === 'admin') throw new AppError('FORBIDDEN', undefined, 'Admins issue resolutions, not proposals.');

    const body = z
      .object({
        track: z.enum(['tier1', 'work', 'proposed_changes']).default('tier1'),
        type: z.enum(RESOLUTION_TYPES),
        buyerAmount: z.number().int().min(0).optional(),
        sellerAmount: z.number().int().min(0).optional(),
        conditionText: z.string().max(2000).nullish(),
        turnaroundHours: z.number().int().min(1).max(8760).nullish(),
        notes: z.string().max(2000).nullish(),
        supersedesId: z.string().uuid().nullish(),
        version: z.number().int().optional(),
      })
      .parse(req.body);
    assertVersion(dispute, body.version);

    const proposal = await createProposal(prisma, {
      disputeId: id,
      byRole: viewer,
      byUserId: user.id,
      track: body.track,
      type: body.type,
      buyerAmount: body.buyerAmount,
      sellerAmount: body.sellerAmount,
      conditionText: body.conditionText ?? null,
      turnaroundHours: body.turnaroundHours ?? null,
      notes: body.notes ?? null,
      supersedesId: body.supersedesId ?? null,
    });
    return reply.status(201).send({ proposal, dispute: await respondWithDispute(id, viewer) });
  });

  app.post('/disputes/:id/proposals/:proposalId/accept', async (req) => {
    const { id } = idParam.parse(req.params);
    const { proposalId } = z.object({ proposalId: z.string().uuid() }).parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    if (viewer === 'admin') throw new AppError('FORBIDDEN');
    const body = z.object({ acknowledged: z.boolean() }).parse(req.body);

    const result = await acceptProposal(prisma, {
      disputeId: id,
      proposalId,
      role: viewer,
      userId: user.id,
      acknowledged: body.acknowledged,
    });
    return { ...result, dispute: await respondWithDispute(id, viewer) };
  });

  app.post('/disputes/:id/proposals/:proposalId/decline', async (req) => {
    const { id } = idParam.parse(req.params);
    const { proposalId } = z.object({ proposalId: z.string().uuid() }).parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    if (viewer === 'admin') throw new AppError('FORBIDDEN');
    const body = z.object({ category: z.string().min(2), notes: z.string().max(1000).optional() }).parse(req.body);

    await declineProposal(prisma, {
      disputeId: id,
      proposalId,
      role: viewer,
      userId: user.id,
      category: body.category,
      notes: body.notes,
    });
    return respondWithDispute(id, viewer);
  });

  // ── Escalation ─────────────────────────────────────────────────────────────
  app.post('/disputes/:id/escalate', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    if (viewer === 'admin') throw new AppError('FORBIDDEN', undefined, 'Escalation is a party action.');
    const body = z
      .object({ reason: z.string().max(200).optional(), notes: z.string().max(2000).optional() })
      .parse(req.body ?? {});

    await escalateToTier2(prisma, {
      disputeId: id,
      byRole: viewer,
      byUserId: user.id,
      reason: body.reason ?? null,
      notes: body.notes ?? null,
      // Escalating while the Tier-1 clock is still running is the paid, early route.
      early: !!dispute.tierExpiry && dispute.tierExpiry.getTime() > Date.now(),
    });
    return respondWithDispute(id, viewer);
  });

  // ── Admin resolution responses ─────────────────────────────────────────────
  app.post('/disputes/:id/resolution/accept', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    if (viewer === 'admin') throw new AppError('FORBIDDEN');
    const body = z.object({ resolutionId: z.string().uuid(), acknowledged: z.boolean() }).parse(req.body);

    const result = await acceptAdminResolution(prisma, {
      disputeId: id,
      resolutionId: body.resolutionId,
      role: viewer,
      userId: user.id,
      acknowledged: body.acknowledged,
    });
    return { ...result, dispute: await respondWithDispute(id, viewer) };
  });

  app.post('/disputes/:id/resolution/review', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    if (viewer === 'admin') throw new AppError('FORBIDDEN');
    const body = z.object({ reason: z.string().min(10).max(2000) }).parse(req.body);
    await requestAdminReview(prisma, { disputeId: id, role: viewer, userId: user.id, reason: body.reason });
    return respondWithDispute(id, viewer);
  });

  // ── Conditions ─────────────────────────────────────────────────────────────
  app.post('/disputes/:id/conditions/:conditionId/proof', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { conditionId } = z.object({ conditionId: z.string().uuid() }).parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    if (viewer === 'admin') throw new AppError('FORBIDDEN', undefined, 'Only the assigned party submits proof.');

    let fileIds: string[] = [];
    let note: string | null = null;
    if (req.isMultipart()) {
      const { files, fields } = await consumeUpload(req, { disputeId: id, uploaderId: user.id, kind: 'proof' });
      fileIds = files.map((f) => f.id);
      note = fields.note ?? null;
    } else {
      const body = z.object({ fileIds: z.array(z.string().uuid()).default([]), note: z.string().max(2000).nullish() }).parse(req.body);
      fileIds = body.fileIds;
      note = body.note ?? null;
    }

    await submitProof(prisma, { conditionId, role: viewer, note, fileIds, actorId: user.id });
    return reply.status(201).send(await respondWithDispute(id, viewer));
  });

  app.post('/disputes/:id/conditions/:conditionId/verify', async (req) => {
    const { id } = idParam.parse(req.params);
    const { conditionId } = z.object({ conditionId: z.string().uuid() }).parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    await verifyCondition(prisma, { conditionId, byRole: viewer, actorId: user.id });
    return respondWithDispute(id, viewer);
  });

  app.post('/disputes/:id/conditions/:conditionId/reject', async (req) => {
    const { id } = idParam.parse(req.params);
    const { conditionId } = z.object({ conditionId: z.string().uuid() }).parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    const body = z.object({ reason: z.string().min(10).max(2000) }).parse(req.body);
    const result = await rejectCondition(prisma, { conditionId, byRole: viewer, reason: body.reason, actorId: user.id });
    return { ...result, dispute: await respondWithDispute(id, viewer) };
  });

  // ── Return logistics ───────────────────────────────────────────────────────
  app.post('/disputes/:id/return/tracking', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    if (viewer === 'admin') throw new AppError('FORBIDDEN');
    const body = z.object({ courier: z.string().min(2).max(120), trackingNumber: z.string().min(3).max(120) }).parse(req.body);
    await submitTracking(prisma, {
      disputeId: id,
      role: viewer,
      userId: user.id,
      courier: body.courier,
      trackingNumber: body.trackingNumber,
    });
    return respondWithDispute(id, viewer);
  });

  app.post('/disputes/:id/return/confirm', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    await confirmReceipt(prisma, { disputeId: id, role: viewer, userId: user.id });
    return respondWithDispute(id, viewer);
  });

  app.post('/disputes/:id/return/reject', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    if (viewer === 'admin') throw new AppError('FORBIDDEN');

    let fileIds: string[] = [];
    let category = '';
    let notes = '';
    if (req.isMultipart()) {
      const { files, fields } = await consumeUpload(req, { disputeId: id, uploaderId: user.id, kind: 'attachment' });
      fileIds = files.map((f) => f.id);
      category = fields.category ?? '';
      notes = fields.notes ?? '';
    } else {
      const body = z
        .object({ category: z.string().min(2), notes: z.string().min(10).max(2000), fileIds: z.array(z.string().uuid()).default([]) })
        .parse(req.body);
      category = body.category;
      notes = body.notes;
      fileIds = body.fileIds;
    }

    await rejectReturn(prisma, { disputeId: id, role: viewer, userId: user.id, category, notes, fileIds });
    return respondWithDispute(id, viewer);
  });

  app.post('/disputes/:id/return/waive', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, dispute, viewer } = await context(req, id);
    assertOpen(dispute);
    if (viewer !== 'seller') throw new AppError('FORBIDDEN', undefined, 'Only the seller can waive the return.');
    await waiveReturn(prisma, id, user.id);
    return respondWithDispute(id, viewer);
  });
}
