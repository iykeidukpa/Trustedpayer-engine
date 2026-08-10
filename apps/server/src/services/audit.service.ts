import { prisma, type Db } from '../db.js';

export interface AuditInput {
  disputeId?: string | null;
  actorRole: string;
  actorId?: string | null;
  action: string;
  payload?: Record<string, unknown>;
  ip?: string | null;
}

/**
 * Every state transition writes an audit row (master prompt §5). Audit writes participate in the
 * caller's transaction so a rolled-back mutation never leaves a phantom trail.
 */
export async function writeAudit(db: Db, input: AuditInput): Promise<void> {
  await db.auditEvent.create({
    data: {
      disputeId: input.disputeId ?? null,
      actorRole: input.actorRole,
      actorId: input.actorId ?? null,
      action: input.action,
      payload: (input.payload ?? {}) as never,
      ip: input.ip ?? null,
    },
  });
}

export async function listAudit(
  filter: { disputeId?: string; action?: string; page: number; pageSize: number },
  db: Db = prisma,
) {
  const where = {
    ...(filter.disputeId ? { disputeId: filter.disputeId } : {}),
    ...(filter.action ? { action: filter.action } : {}),
  };
  const [rows, total] = await Promise.all([
    db.auditEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (filter.page - 1) * filter.pageSize,
      take: filter.pageSize,
      include: { actor: { select: { name: true } } },
    }),
    db.auditEvent.count({ where }),
  ]);
  return {
    data: rows.map((r) => ({
      id: r.id,
      disputeId: r.disputeId,
      actorRole: r.actorRole,
      actorName: r.actor?.name ?? null,
      action: r.action,
      payload: r.payload as Record<string, unknown>,
      createdAt: r.createdAt.toISOString(),
    })),
    page: filter.page,
    pageSize: filter.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / filter.pageSize)),
  };
}
