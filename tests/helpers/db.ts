/**
 * Direct Prisma access for time-travel and fixtures that the public API cannot express
 * (e.g. expiring an evidence window mid-test). Uses the same DATABASE_URL as the running server.
 *
 * Resolved through the server package so the root workspace does not need its own Prisma install.
 */
import { config as loadEnv } from 'dotenv';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

loadEnv({ path: resolve(process.cwd(), '.env') });

const require = createRequire(resolve(process.cwd(), 'apps/server/package.json'));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PrismaClient } = require('@prisma/client') as {
  PrismaClient: new (args?: object) => import('@prisma/client').PrismaClient;
};

type Db = InstanceType<typeof PrismaClient>;
let client: Db | null = null;

export function db(): Db {
  if (!client) client = new PrismaClient();
  return client;
}

/** Force the responding party's evidence window closed so transmission unlocks. */
export async function expireEvidenceWindow(disputeId: string): Promise<void> {
  const arb = await db().arbitration.findUnique({ where: { disputeId } });
  if (!arb) throw new Error(`No arbitration for ${disputeId}`);
  await db().arbitration.update({
    where: { id: arb.id },
    data: {
      windowDeadline: new Date(Date.now() - 60_000),
      windowExpired: true,
    },
  });
  // Cancel any pending expiry job so the scheduler does not double-fire.
  await db().job.updateMany({
    where: { uniqueKey: `arbitration.windowExpiry:${arb.id}`, status: 'pending' },
    data: { status: 'cancelled' },
  });
}

/** Jump a condition deadline into the past so breach sweeps can fire. */
export async function expireConditionDeadline(conditionId: string): Promise<void> {
  await db().condition.update({
    where: { id: conditionId },
    data: { deadline: new Date(Date.now() - 60_000) },
  });
  await db().job.updateMany({
    where: { uniqueKey: `condition.deadline:${conditionId}`, status: 'pending' },
    data: { runAt: new Date(Date.now() - 1_000) },
  });
}

/** Run a pending job immediately by setting runAt to the past (scheduler polls ~15s). */
export async function forceJobSoon(uniqueKey: string): Promise<void> {
  await db().job.updateMany({
    where: { uniqueKey, status: 'pending' },
    data: { runAt: new Date(Date.now() - 1_000) },
  });
}

export async function waitForJobDone(uniqueKey: string, timeoutMs = 45_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const job = await db().job.findFirst({ where: { uniqueKey } });
    if (!job) return false;
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      return job.status === 'done';
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return false;
}
