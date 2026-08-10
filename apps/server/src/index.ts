import { buildApp } from './app.js';
import { prisma } from './db.js';
import { env } from './env.js';
import { ensureConfigDefaults } from './services/config.service.js';
import { registerJobHandlers } from './services/jobs.js';
import { startScheduler, stopScheduler } from './services/scheduler.js';

async function main() {
  const app = await buildApp();

  await ensureConfigDefaults(prisma);
  registerJobHandlers();
  startScheduler(app.log);

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(
    { api: `${env.PUBLIC_API_URL}/api/v1`, docs: `${env.PUBLIC_API_URL}/docs`, web: env.PUBLIC_WEB_URL },
    'server.ready',
  );

  // Graceful shutdown: stop taking work, drain in-flight requests, then close the pool.
  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'server.shutdown');
    stopScheduler();
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Fatal boot error:', err);
  process.exit(1);
});
