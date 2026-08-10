import { AppError, safeFileName } from '@trustedpayer/shared';
import type { FastifyRequest } from 'fastify';
import { prisma, type Db } from '../db.js';
import { loadConfig } from './config.service.js';
import { storage } from './storage.service.js';

export interface UploadedFile {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  sha256: string;
  url: string;
}

export interface ConsumeOptions {
  disputeId?: string | null;
  uploaderId: string;
  kind: 'attachment' | 'evidence' | 'proof' | 'ruling' | 'dossier';
}

/**
 * Streams a multipart request into object storage and returns metadata rows.
 *
 * Nothing is ever inlined into a JSON column, and a storage failure raises an explicit error rather
 * than silently dropping the write — the exact failure mode that made v220 lose user actions
 * (master prompt §7.5, R5).
 */
export async function consumeUpload(
  req: FastifyRequest,
  opts: ConsumeOptions,
  db: Db = prisma,
): Promise<{ files: UploadedFile[]; fields: Record<string, string> }> {
  const cfg = await loadConfig(db);
  const maxBytes = cfg.int('maxFileBytes');
  const maxFiles = cfg.int('maxFilesPerUpload');
  const allowed = cfg.json<string[]>('allowedMimeTypes');

  const files: UploadedFile[] = [];
  const fields: Record<string, string> = {};

  for await (const part of req.parts()) {
    if (part.type === 'field') {
      fields[part.fieldname] = String(part.value);
      continue;
    }
    if (files.length >= maxFiles) throw new AppError('TOO_MANY_FILES', { max: maxFiles });
    if (!allowed.includes(part.mimetype)) {
      throw new AppError('UNSUPPORTED_MEDIA_TYPE', { mimeType: part.mimetype, allowed });
    }

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of part.file) {
      size += chunk.length;
      if (size > maxBytes) throw new AppError('FILE_TOO_LARGE', { maxBytes });
      chunks.push(chunk as Buffer);
    }
    if (part.file.truncated) throw new AppError('FILE_TOO_LARGE', { maxBytes });

    const buffer = Buffer.concat(chunks);
    const fileName = safeFileName(part.filename || 'upload');
    let stored;
    try {
      stored = await storage.put(fileName, buffer, part.mimetype);
    } catch (err) {
      throw new AppError('STORAGE_WRITE_FAILED', { reason: (err as Error).message });
    }

    const row = await db.fileObject.create({
      data: {
        disputeId: opts.disputeId ?? null,
        uploaderId: opts.uploaderId,
        kind: opts.kind,
        fileName,
        mimeType: part.mimetype,
        size: stored.size,
        sha256: stored.sha256,
        storagePath: stored.storagePath,
      },
    });
    files.push({
      id: row.id,
      fileName: row.fileName,
      mimeType: row.mimeType,
      size: row.size,
      sha256: row.sha256,
      url: `/api/v1/files/${row.id}`,
    });
  }

  return { files, fields };
}
