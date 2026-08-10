import crypto from 'node:crypto';
import {
  ARBITRATION_UNSEALED_STATUSES,
  AppError,
  BRANDING,
  PLATFORM_DOSSIER_CATEGORY,
  SYS,
  type ArbitrationStatus,
  type PartyRole,
  dossierRef,
  evidenceRef,
  listNames,
  utcStamp,
} from '@trustedpayer/shared';
import type { Db } from '../db.js';
import { logger } from '../logger.js';
import { writeAudit } from './audit.service.js';
import { sys } from './chat.service.js';
import { noteEvidenceSubmission, noteSupplementalResponse } from './arbitration.service.js';
import { publish } from './realtime.js';
import { storage } from './storage.service.js';

export type Viewer = PartyRole | 'admin';

/**
 * The vault is sealed until the dossier is transmitted or an award exists. `unsealedAt` is
 * monotonic, so a later status change can never re-seal it (source defect #6).
 */
export function isVaultSealed(
  arbitration: { status: string; unsealedAt: Date | null } | null | undefined,
): boolean {
  if (!arbitration) return true;
  if (arbitration.unsealedAt) return false;
  return !(ARBITRATION_UNSEALED_STATUSES as readonly string[]).includes(arbitration.status as ArbitrationStatus);
}

/**
 * The read-layer filter (master prompt §7.1, defence in depth). Every endpoint, serializer and
 * realtime frame runs the vault through this — including party-generated platform dossiers, which
 * are scoped to their generator while sealed (v218).
 */
export function visibleToViewer<T extends { uploaderRole: string }>(
  rows: readonly T[],
  viewer: Viewer,
  sealed: boolean,
): T[] {
  if (viewer === 'admin') return [...rows];
  if (!sealed) return [...rows];
  return rows.filter((r) => r.uploaderRole === viewer);
}

export async function listEvidence(db: Db, disputeId: string, viewer: Viewer) {
  const [rows, arbitration] = await Promise.all([
    db.evidenceFile.findMany({
      where: { disputeId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      include: { file: true },
    }),
    db.arbitration.findUnique({ where: { disputeId }, select: { status: true, unsealedAt: true } }),
  ]);
  const sealed = isVaultSealed(arbitration);
  return visibleToViewer(rows, viewer, sealed).map((r) => ({
    id: r.id,
    disputeId: r.disputeId,
    uploaderRole: r.uploaderRole,
    category: r.category,
    fileName: r.file.fileName,
    size: r.file.size,
    sha256: r.file.sha256,
    ref: r.ref,
    isDossier: r.isDossier,
    verified: r.verified,
    url: `/api/v1/files/${r.fileId}`,
    createdAt: r.createdAt.toISOString(),
  }));
}

export interface AddEvidenceInput {
  disputeId: string;
  role: PartyRole | 'admin';
  userId: string;
  category: string;
  fileIds: string[];
  supplementalId?: string | null;
}

export async function addEvidence(db: Db, input: AddEvidenceInput) {
  const arbitration = await db.arbitration.findUnique({ where: { disputeId: input.disputeId } });
  if (!arbitration) throw new AppError('ARBITRATION_NOT_FOUND');
  if (!arbitration.depositPaid) throw new AppError('FEE_UNPAID');

  // The responding party may upload any time before expiry; after it, their uploads are refused.
  if (input.role === arbitration.respondingRole && !arbitration.respondingSubmittedAt) {
    const expired =
      arbitration.windowExpired ||
      (!!arbitration.windowDeadline && arbitration.windowDeadline.getTime() <= Date.now());
    if (expired) throw new AppError('EVIDENCE_WINDOW_EXPIRED');
  }

  const files = await db.fileObject.findMany({ where: { id: { in: input.fileIds } } });
  if (files.length === 0) throw new AppError('PROOF_REQUIRED');

  const created = await Promise.all(
    files.map((file) =>
      db.evidenceFile.create({
        data: {
          disputeId: input.disputeId,
          arbitrationId: arbitration.id,
          uploaderRole: input.role,
          uploaderId: input.userId,
          category: input.category,
          ref: evidenceRef(),
          fileId: file.id,
          supplementalId: input.supplementalId ?? null,
        },
        include: { file: true },
      }),
    ),
  );

  await sys(
    db,
    input.disputeId,
    SYS.evidenceReceived(
      String(input.role),
      created.length,
      listNames(created.map((c) => c.file.fileName)),
      created.map((c) => c.ref).join(', '),
    ),
    false,
  );

  if (input.role !== 'admin') {
    if (input.supplementalId) {
      await noteSupplementalResponse(db, input.supplementalId, input.role, created.map((c) => c.ref).join(', '));
    } else {
      await noteEvidenceSubmission(db, input.disputeId, input.role);
    }
  }

  await writeAudit(db, {
    disputeId: input.disputeId,
    actorRole: input.role,
    actorId: input.userId,
    action: 'evidence.uploaded',
    payload: { count: created.length, refs: created.map((c) => c.ref), category: input.category },
  });

  // Realtime secrecy: while sealed, the counterparty is told nothing at all — not even that an
  // upload happened. Admins always see it. This is the R1 regression.
  const fresh = await db.arbitration.findUniqueOrThrow({
    where: { id: arbitration.id },
    select: { status: true, unsealedAt: true },
  });
  const sealed = isVaultSealed(fresh);
  publish({
    disputeId: input.disputeId,
    event: 'evidence.uploaded',
    payloadFor: (role) => {
      if (role === 'admin' || !sealed || role === input.role) {
        return { count: created.length, uploaderRole: input.role, refs: created.map((c) => c.ref) };
      }
      return null;
    },
  });
  return created;
}

/** Vault removal: only your own, only non-dossier, only while sealed (R12). */
export async function removeEvidence(db: Db, evidenceId: string, viewer: Viewer, userId: string) {
  const row = await db.evidenceFile.findUnique({
    where: { id: evidenceId },
    include: { file: true, dispute: { select: { id: true } } },
  });
  if (!row || row.deletedAt) throw new AppError('FILE_NOT_FOUND');
  const arbitration = await db.arbitration.findUnique({
    where: { disputeId: row.disputeId },
    select: { status: true, unsealedAt: true },
  });
  if (!isVaultSealed(arbitration)) throw new AppError('VAULT_SEALED');
  if (row.isDossier) throw new AppError('DOSSIER_NOT_REMOVABLE');
  if (viewer !== 'admin' && row.uploaderRole !== viewer) throw new AppError('FORBIDDEN');

  await db.evidenceFile.update({ where: { id: evidenceId }, data: { deletedAt: new Date() } });
  try {
    await storage.delete(row.file.storagePath);
  } catch (err) {
    // The row is already soft-deleted, so the vault is correct either way; the object is now an
    // orphan that only a log can point housekeeping at.
    logger.warn({ err, evidenceId, storagePath: row.file.storagePath }, 'evidence.object_delete_failed');
  }
  await sys(db, row.disputeId, SYS.evidenceRemoved(String(viewer), row.file.fileName), false);
  await writeAudit(db, {
    disputeId: row.disputeId,
    actorRole: viewer,
    actorId: userId,
    action: 'evidence.removed',
    payload: { evidenceId, ref: row.ref },
  });
  publish({
    disputeId: row.disputeId,
    event: 'evidence.removed',
    payloadFor: (role) => (role === 'admin' || role === row.uploaderRole ? { evidenceId } : null),
  });
  return row;
}

// ── Platform dossier (v216 branding, v218 semantics) ─────────────────────────

export interface DossierPayload {
  document: string;
  ref: string;
  sha256: string;
  fileId: string;
}

/**
 * Compiles the certified Platform Activity Dossier: the full, hash-stamped case record.
 *
 * A dossier is a platform record, NOT party evidence (master prompt §7.1a): it never sets the
 * generating party's `evidenceBy` flag, never counts toward evidence totals and never satisfies
 * the both-submitted transmission gate. While the vault is sealed it is visible only to its
 * generator and to admins.
 */
export async function generateDossier(
  db: Db,
  input: { disputeId: string; role: Viewer; userId: string; attachToVault: boolean },
): Promise<DossierPayload> {
  const dispute = await db.dispute.findUniqueOrThrow({
    where: { id: input.disputeId },
    include: {
      buyer: { select: { name: true, email: true } },
      seller: { select: { name: true, email: true } },
      transaction: true,
      messages: { orderBy: { createdAt: 'asc' }, include: { files: true } },
      proposals: { orderBy: { createdAt: 'asc' } },
      conditions: { orderBy: { orderIndex: 'asc' }, include: { proofs: { include: { files: true } } } },
      adminResolutions: { orderBy: { issuedAt: 'asc' }, include: { feeAllocations: true } },
      evidenceFiles: { where: { deletedAt: null }, include: { file: true } },
      arbitration: { include: { award: true, comms: true, supplementals: true } },
      auditEvents: { orderBy: { createdAt: 'asc' } },
      returnTrack: true,
      liens: true,
      settlement: true,
    },
  });

  const generatedAt = new Date();
  const body = {
    schema: 'trustedpayer.dossier/v1',
    certification: BRANDING.certification,
    certifyingAuthority: BRANDING.certifyingAuthority,
    senderAuthority: BRANDING.senderAuthority,
    verified_platform_record: true,
    generatedAt: generatedAt.toISOString(),
    generatedByRole: input.role,
    dispute: {
      id: dispute.id,
      ref: dispute.ref,
      status: dispute.status,
      tier: dispute.tier,
      amountNgn: dispute.amountNgn,
      reason: dispute.reason,
      description: dispute.description,
      createdAt: dispute.createdAt.toISOString(),
      resolvedAt: dispute.resolvedAt?.toISOString() ?? null,
      buyer: dispute.buyer,
      seller: dispute.seller,
      transaction: {
        reference: dispute.transaction.reference,
        amountNgn: dispute.transaction.amountNgn,
        status: dispute.transaction.status,
      },
    },
    chat: dispute.messages.map((m) => ({
      at: m.createdAt.toISOString(),
      from: m.senderRole,
      text: m.text,
      system: m.isSystem,
      attachments: m.files.map((f) => ({ name: f.fileName, sha256: f.sha256, size: f.size })),
    })),
    proposals: dispute.proposals.map((p) => ({
      at: p.createdAt.toISOString(),
      by: p.proposedByRole,
      type: p.type,
      buyerAmount: p.buyerAmount,
      sellerAmount: p.sellerAmount,
      status: p.status,
      condition: p.conditionText,
    })),
    conditions: dispute.conditions.map((c) => ({
      id: c.id,
      owner: c.ownerRole,
      task: c.task,
      status: c.status,
      deadline: c.deadline?.toISOString() ?? null,
      dependsOn: c.dependsOnId,
      source: c.source,
      rejectionCount: c.rejectionCount,
      proofs: c.proofs.map((p) => ({
        at: p.createdAt.toISOString(),
        by: p.submittedByRole,
        note: p.note,
        files: p.files.map((f) => ({ name: f.fileName, sha256: f.sha256 })),
        rejectedAt: p.rejectedAt?.toISOString() ?? null,
      })),
    })),
    adminResolutions: dispute.adminResolutions.map((r) => ({
      at: r.issuedAt.toISOString(),
      type: r.type,
      buyerAmount: r.buyerAmount,
      sellerAmount: r.sellerAmount,
      notes: r.notes,
      immediate: r.immediate,
      feeAllocations: r.feeAllocations,
    })),
    evidence: dispute.evidenceFiles.map((e) => ({
      ref: e.ref,
      uploader: e.uploaderRole,
      category: e.category,
      fileName: e.file.fileName,
      sha256: e.file.sha256,
      size: e.file.size,
      isDossier: e.isDossier,
      at: e.createdAt.toISOString(),
    })),
    arbitration: dispute.arbitration
      ? {
          mode: dispute.arbitration.mode,
          provider: dispute.arbitration.providerName,
          status: dispute.arbitration.status,
          filingFee: dispute.arbitration.filingFee,
          extRef: dispute.arbitration.extRef,
          transmittedAt: dispute.arbitration.transmittedAt?.toISOString() ?? null,
          award: dispute.arbitration.award,
          comms: dispute.arbitration.comms.map((c) => ({
            at: c.createdAt.toISOString(),
            direction: c.direction,
            body: c.body,
          })),
          supplementals: dispute.arbitration.supplementals.map((s) => ({
            ref: s.ref,
            target: s.targetRole,
            prompt: s.prompt,
            deadline: s.deadline.toISOString(),
            status: s.status,
          })),
        }
      : null,
    returnTrack: dispute.returnTrack,
    liens: dispute.liens,
    settlement: dispute.settlement,
    auditTrail: dispute.auditEvents.map((a) => ({
      at: a.createdAt.toISOString(),
      actor: a.actorRole,
      action: a.action,
      payload: a.payload,
    })),
  };

  const serialized = JSON.stringify(body, null, 2);
  const sha256 = crypto.createHash('sha256').update(serialized).digest('hex');
  const stamp = BRANDING.dossierStamp(utcStamp(generatedAt));
  const document = JSON.stringify(
    { ...body, integrityHash: sha256, stamp, footer: BRANDING.dossierFooter(stamp) },
    null,
    2,
  );
  const ref = dossierRef();

  const stored = await storage.put(
    BRANDING.transmittedFilename(dispute.ref, ref),
    Buffer.from(document, 'utf8'),
    'application/json',
  );
  const file = await db.fileObject.create({
    data: {
      disputeId: dispute.id,
      uploaderId: input.userId,
      kind: 'dossier',
      fileName: BRANDING.transmittedFilename(dispute.ref, ref),
      mimeType: 'application/json',
      size: stored.size,
      sha256: stored.sha256,
      storagePath: stored.storagePath,
    },
  });

  if (input.attachToVault) {
    await db.evidenceFile.create({
      data: {
        disputeId: dispute.id,
        arbitrationId: dispute.arbitration?.id ?? null,
        uploaderRole: input.role,
        uploaderId: input.userId,
        category: PLATFORM_DOSSIER_CATEGORY,
        ref,
        fileId: file.id,
        isDossier: true,
        verified: true,
      },
    });
    await sys(db, dispute.id, SYS.platformDossierGenerated(String(input.role), ref, sha256.slice(0, 16)), false);
  }

  await writeAudit(db, {
    disputeId: dispute.id,
    actorRole: input.role,
    actorId: input.userId,
    action: 'dossier.generated',
    payload: { ref, sha256, attached: input.attachToVault },
  });
  publish({
    disputeId: dispute.id,
    event: 'dossier.generated',
    payloadFor: (role) => (role === 'admin' || role === input.role ? { ref, sha256 } : null),
  });

  return { document, ref, sha256, fileId: file.id };
}
