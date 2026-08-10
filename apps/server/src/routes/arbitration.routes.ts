import {
  ARBITRATION_PROVIDERS,
  AppError,
  EVIDENCE_CATEGORIES,
  FALLBACK_RULING_TYPES,
  arbitrationFeeFor,
  isInternalArbitrationEligible,
} from '@trustedpayer/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { currentUser, isAdmin } from '../plugins/auth.js';
import { loadDisputeForViewer, serializeDispute, type Viewer } from '../serializers/dispute.serializer.js';
import {
  addComm,
  deliverRuling,
  disburseAward,
  escalateToTier3,
  getArbitrationOrThrow,
  payFilingFee,
  requestSupplemental,
  transmitDossier,
} from '../services/arbitration.service.js';
import { loadConfig } from '../services/config.service.js';
import { roleOn } from '../services/dispute.service.js';
import { addEvidence, generateDossier, listEvidence, removeEvidence } from '../services/evidence.service.js';
import { consumeUpload } from '../services/upload.service.js';

const idParam = z.object({ id: z.string().uuid() });

async function context(req: FastifyRequest, disputeId: string) {
  const user = currentUser(req);
  const dispute = await prisma.dispute.findUnique({ where: { id: disputeId } });
  if (!dispute) throw new AppError('DISPUTE_NOT_FOUND');
  const viewer: Viewer = roleOn(dispute, user);
  return { user, dispute, viewer };
}

async function respond(disputeId: string, viewer: Viewer) {
  const loaded = await loadDisputeForViewer(disputeId);
  if (!loaded) throw new AppError('DISPUTE_NOT_FOUND');
  return serializeDispute(loaded, viewer);
}

export async function arbitrationRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  /** Quote before committing: which providers are open and what the fee would be. */
  app.get('/disputes/:id/arbitration/options', async (req) => {
    const { id } = idParam.parse(req.params);
    const { dispute } = await context(req, id);
    const cfg = await loadConfig();
    const internalEligible = isInternalArbitrationEligible(dispute.amountNgn, cfg);
    return {
      internalEligible,
      internalThreshold: cfg.int('t3InternalThresholdNGN'),
      providers: ARBITRATION_PROVIDERS.map((p) => ({
        id: p.id,
        name: p.name,
        full: p.full,
        time: p.time,
        pros: p.pros,
        available: p.id === 'internal' ? internalEligible : true,
        filingFee: arbitrationFeeFor(dispute.amountNgn, p.id === 'internal' ? 'internal' : 'external', cfg),
      })),
    };
  });

  app.post('/disputes/:id/arbitration', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { user, viewer } = await context(req, id);
    if (viewer === 'admin') throw new AppError('FORBIDDEN', undefined, 'A party must initiate arbitration.');
    const body = z.object({ provider: z.string().min(2), reason: z.string().max(2000).nullish() }).parse(req.body);

    await escalateToTier3(prisma, {
      disputeId: id,
      byRole: viewer,
      userId: user.id,
      provider: body.provider,
      reason: body.reason ?? null,
    });
    return reply.status(201).send(await respond(id, viewer));
  });

  app.post('/disputes/:id/arbitration/fee', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, viewer } = await context(req, id);
    if (viewer === 'admin') throw new AppError('FORBIDDEN', undefined, 'The filing fee is paid by a party.');
    await payFilingFee(prisma, id, viewer, user.id);
    return respond(id, viewer);
  });

  // ── Sealed evidence vault ──────────────────────────────────────────────────
  app.get('/disputes/:id/evidence', async (req) => {
    const { id } = idParam.parse(req.params);
    const { viewer } = await context(req, id);
    return listEvidence(prisma, id, viewer);
  });

  app.post('/disputes/:id/evidence', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { user, viewer } = await context(req, id);

    let fileIds: string[] = [];
    let category = 'Other';
    let supplementalId: string | null = null;
    if (req.isMultipart()) {
      const { files, fields } = await consumeUpload(req, { disputeId: id, uploaderId: user.id, kind: 'evidence' });
      fileIds = files.map((f) => f.id);
      category = fields.category ?? 'Other';
      supplementalId = fields.supplementalId || null;
    } else {
      const body = z
        .object({
          fileIds: z.array(z.string().uuid()).min(1),
          category: z.enum(EVIDENCE_CATEGORIES).default('Other'),
          supplementalId: z.string().uuid().nullish(),
        })
        .parse(req.body);
      fileIds = body.fileIds;
      category = body.category;
      supplementalId = body.supplementalId ?? null;
    }

    await addEvidence(prisma, { disputeId: id, role: viewer, userId: user.id, category, fileIds, supplementalId });
    return reply.status(201).send(await listEvidence(prisma, id, viewer));
  });

  app.delete('/disputes/:id/evidence/:evidenceId', async (req) => {
    const { id } = idParam.parse(req.params);
    const { evidenceId } = z.object({ evidenceId: z.string().uuid() }).parse(req.params);
    const { user, viewer } = await context(req, id);
    await removeEvidence(prisma, evidenceId, viewer, user.id);
    return listEvidence(prisma, id, viewer);
  });

  /**
   * Generates the certified platform dossier. It is a platform record, not party evidence: it never
   * unlocks the transmission gate and stays scoped to its generator while the vault is sealed.
   */
  app.post('/disputes/:id/dossier', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, viewer } = await context(req, id);
    const body = z.object({ attachToVault: z.boolean().default(true) }).parse(req.body ?? {});
    const dossier = await generateDossier(prisma, {
      disputeId: id,
      role: viewer,
      userId: user.id,
      attachToVault: body.attachToVault,
    });
    return { ref: dossier.ref, sha256: dossier.sha256, fileId: dossier.fileId, url: `/api/v1/files/${dossier.fileId}` };
  });

  app.post('/disputes/:id/arbitration/transmit', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, viewer } = await context(req, id);
    const body = z.object({ agency: z.string().min(2).max(200), agencyEmail: z.string().email().nullish() }).parse(req.body);
    await transmitDossier(prisma, {
      disputeId: id,
      actorRole: viewer,
      actorId: user.id,
      agency: body.agency,
      agencyEmail: body.agencyEmail ?? null,
    });
    return respond(id, viewer);
  });

  // ── Arbitrator desk (admin) ────────────────────────────────────────────────
  app.post('/disputes/:id/arbitration/comms', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, viewer } = await context(req, id);
    if (!isAdmin(user)) throw new AppError('ADMIN_ONLY');
    const body = z
      .object({ direction: z.enum(['inbound', 'outbound']).default('inbound'), body: z.string().min(2).max(4000) })
      .parse(req.body);
    await addComm(prisma, {
      disputeId: id,
      direction: body.direction,
      body: body.body,
      actorRole: 'admin',
      actorId: user.id,
    });
    return respond(id, viewer);
  });

  app.post('/disputes/:id/arbitration/supplemental', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { user, viewer } = await context(req, id);
    if (!isAdmin(user)) throw new AppError('ADMIN_ONLY');
    const body = z
      .object({
        targetRole: z.enum(['buyer', 'seller', 'both']),
        prompt: z.string().min(10).max(2000),
        slaHours: z.number().int().min(1).max(720).optional(),
      })
      .parse(req.body);
    await requestSupplemental(prisma, {
      disputeId: id,
      targetRole: body.targetRole,
      prompt: body.prompt,
      slaHours: body.slaHours,
      actorId: user.id,
    });
    return reply.status(201).send(await respond(id, viewer));
  });

  app.post('/disputes/:id/arbitration/ruling', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { user, viewer } = await context(req, id);
    if (!isAdmin(user)) throw new AppError('ADMIN_ONLY');
    const body = z
      .object({
        buyerAmount: z.number().int().min(0),
        sellerAmount: z.number().int().min(0),
        rationale: z.string().min(10).max(4000),
        feeBearerBuyer: z.number().int().min(0),
        feeBearerSeller: z.number().int().min(0),
        fallbackType: z.enum(FALLBACK_RULING_TYPES).default('none'),
        fallbackBuyerAmount: z.number().int().min(0).nullish(),
        fallbackSellerAmount: z.number().int().min(0).nullish(),
        defiancePenalty: z.number().int().min(0).default(0),
        rulingFileId: z.string().uuid().nullish(),
        conditions: z
          .array(
            z.object({
              ownerRole: z.enum(['buyer', 'seller']),
              task: z.string().min(10).max(1000),
              value: z.number().int().min(1).max(1000),
              unit: z.enum(['Hours', 'Days', 'Weeks']),
            }),
          )
          .default([]),
        confirmPhrase: z.string(),
      })
      .parse(req.body);

    await deliverRuling(prisma, { disputeId: id, actorId: user.id, ...body });
    return reply.status(201).send(await respond(id, viewer));
  });

  app.post('/disputes/:id/arbitration/disburse', async (req) => {
    const { id } = idParam.parse(req.params);
    const { user, viewer } = await context(req, id);
    if (!isAdmin(user)) throw new AppError('ADMIN_ONLY');
    const arbitration = await getArbitrationOrThrow(prisma, id);
    await disburseAward(prisma, arbitration.id, user.id);
    return respond(id, viewer);
  });

  /** Uploads the signed ruling document ahead of issuing the award. */
  app.post('/disputes/:id/arbitration/ruling-document', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { user } = await context(req, id);
    if (!isAdmin(user)) throw new AppError('ADMIN_ONLY');
    const { files } = await consumeUpload(req, { disputeId: id, uploaderId: user.id, kind: 'ruling' });
    if (files.length === 0) throw new AppError('RULING_DOCUMENT_REQUIRED');
    return reply.status(201).send(files[0]);
  });
}
