import crypto from 'node:crypto';
import { backoffMs } from '@trustedpayer/shared';
import { prisma, type Db } from '../db.js';
import { env } from '../env.js';
import { logger } from '../logger.js';
import { deliverDueWebhooks } from './webhooks.service.js';

/**
 * DB-backed job scheduler.
 *
 * Every SLA the v220 client enforced with `setInterval` lives here as a row, so deadlines fire
 * whether or not a tab is open, survive restarts, and cannot double-fire across instances (rows are
 * claimed with a conditional update). Handlers are registered by `jobs.ts` at boot to keep this
 * module free of service imports (and therefore free of import cycles).
 */

export type JobHandler = (payload: Record<string, unknown>, jobId: string) => Promise<void>;

const handlers = new Map<string, JobHandler>();
const workerId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

export function registerJobHandler(kind: string, handler: JobHandler): void {
  handlers.set(kind, handler);
}

export interface ScheduleInput {
  kind: string;
  runAt: Date;
  /** Natural key making scheduling idempotent; re-scheduling the same key moves the deadline. */
  uniqueKey?: string;
  payload?: Record<string, unknown>;
  disputeId?: string | null;
}

export async function scheduleJob(db: Db, input: ScheduleInput) {
  const data = {
    kind: input.kind,
    runAt: input.runAt,
    payload: (input.payload ?? {}) as never,
    disputeId: input.disputeId ?? (input.payload?.disputeId as string | undefined) ?? null,
    status: 'pending',
    attempts: 0,
    lockedAt: null,
    lockedBy: null,
  };
  if (!input.uniqueKey) return db.job.create({ data });
  return db.job.upsert({
    where: { uniqueKey: input.uniqueKey },
    create: { ...data, uniqueKey: input.uniqueKey },
    update: data,
  });
}

export async function cancelJob(db: Db, uniqueKey: string): Promise<void> {
  await db.job.updateMany({
    where: { uniqueKey, status: { in: ['pending', 'running'] } },
    data: { status: 'cancelled' },
  });
}

export async function cancelDisputeJobs(db: Db, disputeId: string): Promise<void> {
  await db.job.updateMany({ where: { disputeId, status: 'pending' }, data: { status: 'cancelled' } });
}

/** Claims one due job atomically. Returns null when nothing is due. */
async function claimNext() {
  const candidates = await prisma.job.findMany({
    where: { status: 'pending', runAt: { lte: new Date() } },
    orderBy: { runAt: 'asc' },
    take: 10,
    select: { id: true },
  });
  for (const candidate of candidates) {
    const claimed = await prisma.job.updateMany({
      where: { id: candidate.id, status: 'pending' },
      data: { status: 'running', lockedAt: new Date(), lockedBy: workerId },
    });
    if (claimed.count === 1) return prisma.job.findUnique({ where: { id: candidate.id } });
  }
  return null;
}

const MAX_ATTEMPTS = 5;

export async function runDueJobs(max = 50): Promise<number> {
  let processed = 0;
  for (let i = 0; i < max; i++) {
    const job = await claimNext();
    if (!job) break;
    const handler = handlers.get(job.kind);
    processed++;
    if (!handler) {
      logger.error({ jobId: job.id, kind: job.kind }, 'scheduler.job_no_handler');
      await prisma.job.update({
        where: { id: job.id },
        data: { status: 'failed', lastError: `No handler registered for kind "${job.kind}"` },
      });
      continue;
    }
    try {
      await handler((job.payload ?? {}) as Record<string, unknown>, job.id);
      await prisma.job.update({ where: { id: job.id }, data: { status: 'done', lockedBy: null } });
    } catch (err) {
      const attempts = job.attempts + 1;
      const message = err instanceof Error ? err.message : String(err);
      // The DB row keeps the message, but only a log keeps the stack — an SLA that silently
      // exhausts its retries is exactly the failure mode the DB-backed scheduler exists to prevent.
      const exhausted = attempts >= MAX_ATTEMPTS;
      logger[exhausted ? 'error' : 'warn'](
        { err, jobId: job.id, kind: job.kind, attempts, exhausted },
        'scheduler.job_failed',
      );
      await prisma.job.update({
        where: { id: job.id },
        data:
          exhausted
            ? { status: 'failed', attempts, lastError: message, lockedBy: null }
            : {
                status: 'pending',
                attempts,
                lastError: message,
                lockedBy: null,
                runAt: new Date(Date.now() + backoffMs(attempts, 2_000, 15 * 60_000)),
              },
      });
    }
  }
  return processed;
}

/** Re-queues jobs whose worker died mid-flight. */
async function reclaimStuckJobs(): Promise<void> {
  const cutoff = new Date(Date.now() - 5 * 60_000);
  await prisma.job.updateMany({
    where: { status: 'running', lockedAt: { lt: cutoff } },
    data: { status: 'pending', lockedBy: null, lockedAt: null },
  });
}

let timer: NodeJS.Timeout | null = null;
let ticking = false;

export function startScheduler(log: { info: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void }) {
  if (!env.SCHEDULER_ENABLED || timer) return;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await reclaimStuckJobs();
      const jobs = await runDueJobs();
      const hooks = await deliverDueWebhooks();
      if (jobs || hooks) log.info({ jobs, webhooks: hooks }, 'scheduler.tick');
    } catch (err) {
      // Log the error object, not just its message: the stack is what identifies which sweep broke.
      log.error({ err }, 'scheduler.tick_failed');
    } finally {
      ticking = false;
    }
  };
  timer = setInterval(tick, env.SCHEDULER_TICK_MS);
  timer.unref?.();
  void tick();
  log.info({ tickMs: env.SCHEDULER_TICK_MS, workerId }, 'scheduler.started');
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
