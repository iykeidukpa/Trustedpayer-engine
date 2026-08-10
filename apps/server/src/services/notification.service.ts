import type { NotificationType } from '@trustedpayer/shared';
import { prisma, type Db } from '../db.js';
import { env } from '../env.js';
import { publishToUser } from './realtime.js';

export interface NotifyInput {
  userId: string;
  type: NotificationType | string;
  title: string;
  body: string;
  disputeId?: string | null;
  payload?: Record<string, unknown>;
}

/**
 * In-app notification + realtime push + (optionally) email. Notification text is built from
 * `packages/shared/strings.ts`, and `body` is always a string — the v220 bug where a file-only
 * message produced "undefined" in a toast is impossible here (master prompt R5).
 */
export async function notify(db: Db, input: NotifyInput): Promise<void> {
  const row = await db.notification.create({
    data: {
      userId: input.userId,
      type: input.type,
      title: input.title,
      body: input.body ?? '',
      disputeId: input.disputeId ?? null,
      payload: (input.payload ?? {}) as never,
    },
  });
  publishToUser(input.userId, 'notification.created', {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    disputeId: row.disputeId,
    createdAt: row.createdAt.toISOString(),
  });
  if (env.EMAIL_DRIVER === 'console') {
    // Deliberately a structured log, not a side channel: swap the driver in OPERATIONS.md.
    console.info(
      JSON.stringify({ msg: 'email.dispatch', to: input.userId, subject: input.title, body: input.body }),
    );
  }
}

export async function notifyMany(db: Db, inputs: NotifyInput[]): Promise<void> {
  for (const input of inputs) await notify(db, input);
}

export async function listNotifications(userId: string, unreadOnly: boolean, db: Db = prisma) {
  const rows = await db.notification.findMany({
    where: { userId, ...(unreadOnly ? { readAt: null } : {}) },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    title: r.title,
    body: r.body,
    disputeId: r.disputeId,
    readAt: r.readAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function markRead(userId: string, ids: string[] | null, db: Db = prisma): Promise<number> {
  const res = await db.notification.updateMany({
    where: { userId, readAt: null, ...(ids && ids.length ? { id: { in: ids } } : {}) },
    data: { readAt: new Date() },
  });
  return res.count;
}
