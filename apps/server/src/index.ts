import { buildApp } from './app.js';
import { prisma } from './db.js';
import { env } from './env.js';
import { logger } from './logger.js';
import { ensureConfigDefaults } from './services/config.service.js';
import { registerJobHandlers } from './services/jobs.js';
import { startScheduler, stopScheduler } from './services/scheduler.js';

const SHUTDOWN_TIMEOUT_MS = 15_000;

async function main() {
  const app = await buildApp();

  await ensureConfigDefaults(prisma);
  registerJobHandlers();
  startScheduler(app.log);

  // A rejection nobody handled is a bug, not a warning: surface it with its stack. Node's default
  // is to kill the process on `unhandledRejection`, which would take the API down without a trace.
  process.on('unhandledRejection', (reason) => {
    app.log.error({ err: reason }, 'process.unhandled_rejection');
  });
  process.on('uncaughtException', (err) => {
    // The process state is no longer trustworthy after this, so log and let the supervisor restart.
    app.log.fatal({ err }, 'process.uncaught_exception');
    process.exit(1);
  });

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(
    { api: `${env.PUBLIC_API_URL}/api/v1`, docs: `${env.PUBLIC_API_URL}/docs`, web: env.PUBLIC_WEB_URL },
    'server.ready',
  );

  // Graceful shutdown: stop taking work, drain in-flight requests, then close the pool.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'server.shutdown');
    // Never hang forever draining: a stuck connection must not block the restart.
    const guard = setTimeout(() => {
      app.log.error({ signal, timeoutMs: SHUTDOWN_TIMEOUT_MS }, 'server.shutdown_timeout');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    guard.unref?.();
    let code = 0;
    try {
      stopScheduler();
      await app.close();
      await prisma.$disconnect();
    } catch (err) {
      // An unclean shutdown must be visible and must exit non-zero, otherwise the orchestrator
      // records a healthy stop while connections were dropped mid-flight.
      app.log.error({ err, signal }, 'server.shutdown_failed');
      code = 1;
    }
    clearTimeout(guard);
    process.exit(code);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'server.boot_failed');
  process.exit(1);
});
