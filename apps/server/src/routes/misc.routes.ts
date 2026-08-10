import { AppError, ARBITRATION_PROVIDERS, DISPUTE_REASONS, RESOLUTION_TYPE_DEFS, RETURN_REJECTION_CATEGORIES, DECLINE_REASONS, TIER2_ESCALATION_REASONS, TIER3_ESCALATION_REASONS, EVIDENCE_CATEGORIES } from '@trustedpayer/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { currentUser, isAdmin } from '../plugins/auth.js';
import { loadConfig } from '../services/config.service.js';
import { listNotifications, markRead } from '../services/notification.service.js';
import { storage } from '../services/storage.service.js';
import { walletView, credit } from '../services/wallet.service.js';
import { isVaultSealed } from '../services/evidence.service.js';

export async function miscRoutes(app: FastifyInstance) {
  /** Everything a client needs to render the forms without hard-coding domain constants. */
  app.get('/config/public', async () => {
    const cfg = await loadConfig();
    return {
      config: cfg.publicView(),
      reasons: DISPUTE_REASONS,
      resolutionTypes: RESOLUTION_TYPE_DEFS,
      arbitrationProviders: ARBITRATION_PROVIDERS,
      returnRejectionCategories: RETURN_REJECTION_CATEGORIES,
      declineReasons: DECLINE_REASONS,
      tier2EscalationReasons: TIER2_ESCALATION_REASONS,
      tier3EscalationReasons: TIER3_ESCALATION_REASONS,
      evidenceCategories: EVIDENCE_CATEGORIES,
    };
  });

  // ── Transactions (the integration seam with the host escrow platform) ──────
  app.get('/transactions', { preHandler: [app.authenticate] }, async (req) => {
    const user = currentUser(req);
    const rows = await prisma.transaction.findMany({
      where: isAdmin(user) ? {} : { OR: [{ buyerId: user.id }, { sellerId: user.id }] },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        buyer: { select: { id: true, name: true } },
        seller: { select: { id: true, name: true } },
        disputes: { select: { id: true, status: true } },
      },
    });
    return rows.map((t) => ({
      id: t.id,
      reference: t.reference,
      amountNgn: t.amountNgn,
      description: t.description,
      status: t.status,
      buyer: t.buyer,
      seller: t.seller,
      sandbox: t.sandbox,
      openDisputeId: t.disputes.find((d) => !['resolved', 'closed'].includes(d.status))?.id ?? null,
      createdAt: t.createdAt.toISOString(),
    }));
  });

  // ── Files ──────────────────────────────────────────────────────────────────
  /**
   * File download. Access is re-derived here from the dispute and vault state: an evidence file is
   * only served to its uploader (or an admin) while the vault is sealed, whatever URL was shared.
   */
  app.get('/files/:fileId', { preHandler: [app.authenticate] }, async (req, reply) => {
    const { fileId } = z.object({ fileId: z.string().uuid() }).parse(req.params);
    const user = currentUser(req);
    const file = await prisma.fileObject.findUnique({
      where: { id: fileId },
      include: { dispute: { select: { buyerId: true, sellerId: true } }, evidenceFile: true },
    });
    if (!file) throw new AppError('FILE_NOT_FOUND');

    const admin = isAdmin(user);
    if (!admin && file.dispute) {
      const viewer =
        file.dispute.buyerId === user.id ? 'buyer' : file.dispute.sellerId === user.id ? 'seller' : null;
      if (!viewer) throw new AppError('NOT_A_PARTY');
      if (file.evidenceFile) {
        const arbitration = await prisma.arbitration.findUnique({
          where: { disputeId: file.disputeId! },
          select: { status: true, unsealedAt: true },
        });
        if (isVaultSealed(arbitration) && file.evidenceFile.uploaderRole !== viewer) {
          throw new AppError('FORBIDDEN');
        }
      }
    } else if (!admin && !file.dispute && file.uploaderId !== user.id) {
      throw new AppError('FORBIDDEN');
    }

    const body = await storage.get(file.storagePath);
    return reply
      .header('content-type', file.mimeType)
      .header('content-length', String(file.size))
      .header('content-disposition', `inline; filename="${file.fileName}"`)
      .header('x-content-sha256', file.sha256)
      .send(body);
  });

  // ── Wallet ─────────────────────────────────────────────────────────────────
  app.get('/wallet', { preHandler: [app.authenticate] }, async (req) => walletView(currentUser(req).id));

  /** Demo/sandbox top-up so a party can actually afford an escalation fee. */
  app.post('/wallet/topup', { preHandler: [app.authenticate] }, async (req) => {
    const user = currentUser(req);
    const body = z.object({ amount: z.number().int().min(1).max(10_000_000) }).parse(req.body);
    await credit(prisma, { userId: user.id, type: 'topup', amount: body.amount, memo: 'Wallet top-up' });
    return walletView(user.id);
  });

  // ── Notifications ──────────────────────────────────────────────────────────
  app.get('/notifications', { preHandler: [app.authenticate] }, async (req) => {
    const query = z.object({ unreadOnly: z.coerce.boolean().default(false) }).parse(req.query);
    return listNotifications(currentUser(req).id, query.unreadOnly);
  });

  app.post('/notifications/read', { preHandler: [app.authenticate] }, async (req) => {
    const body = z.object({ ids: z.array(z.string().uuid()).nullish() }).parse(req.body ?? {});
    const count = await markRead(currentUser(req).id, body.ids ?? null);
    return { marked: count };
  });
}
