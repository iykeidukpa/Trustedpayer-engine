import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { prisma } from './db.js';
import { env } from './env.js';
import { openapiDocument } from './openapi.js';
import { authPlugin } from './plugins/auth.js';
import { errorHandlerPlugin } from './plugins/errorHandler.js';
import { idempotencyPlugin } from './plugins/idempotency.js';
import { adminRoutes } from './routes/admin.routes.js';
import { arbitrationRoutes } from './routes/arbitration.routes.js';
import { authRoutes } from './routes/auth.routes.js';
import { disputeRoutes } from './routes/disputes.routes.js';
import { miscRoutes } from './routes/misc.routes.js';
import { sandboxRoutes } from './routes/sandbox.routes.js';
import { connectionCount } from './services/realtime.js';
import { registerWebsocket } from './ws.js';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      // Structured JSON logs with a request id on every line (master prompt §12 observability).
      redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]'],
    },
    trustProxy: true,
    bodyLimit: env.MAX_FILE_BYTES + 1_048_576,
    genReqId: () => `req_${Math.random().toString(36).slice(2, 12)}`,
  });

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: false });
  await app.register(cors, {
    // Disallowed origins simply get no CORS headers (the browser then blocks the read);
    // throwing here would turn a policy decision into a 500.
    origin: (origin, cb) => cb(null, !origin || env.corsOrigins.includes('*') || env.corsOrigins.includes(origin)),
    credentials: true,
    exposedHeaders: ['idempotent-replay', 'x-content-sha256'],
  });
  await app.register(cookie, { secret: env.SESSION_COOKIE_SECRET });
  await app.register(multipart, {
    limits: { fileSize: env.MAX_FILE_BYTES, files: 10 },
    attachFieldsToBody: false,
  });
  await app.register(rateLimit, {
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW,
    keyGenerator: (req) => req.user?.id ?? (req.headers['x-api-key'] as string) ?? req.ip,
  });
  await app.register(websocket, { options: { maxPayload: 1_048_576 } });

  await app.register(errorHandlerPlugin);
  await app.register(authPlugin);
  await app.register(idempotencyPlugin);

  await app.register(swagger, { mode: 'static', specification: { document: openapiDocument as never } });
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true },
  });

  // ── Health & readiness ─────────────────────────────────────────────────────
  app.get('/healthz', async () => ({ status: 'ok', uptime: process.uptime(), sockets: connectionCount() }));
  app.get('/readyz', async (req, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { status: 'ready', database: 'up' };
    } catch (err) {
      req.log.error({ err }, 'readyz.database_unreachable');
      return reply.status(503).send({ status: 'degraded', database: 'down', error: (err as Error).message });
    }
  });
  app.get('/', async () => ({
    name: 'TrustedPayer Dispute Resolution Engine',
    version: '1.0.0',
    api: '/api/v1',
    docs: '/docs',
    openapi: '/openapi.json',
    websocket: '/ws',
  }));
  app.get('/openapi.json', async () => openapiDocument);

  // ── Sandbox request log (powers the console's live traffic view) ───────────
  app.addHook('onResponse', async (req, reply) => {
    if (!req.apiKey) return;
    try {
      await prisma.apiRequestLog.create({
        data: {
          apiKeyId: req.apiKey.id,
          method: req.method,
          path: req.url,
          status: reply.statusCode,
          durationMs: Math.round(reply.elapsedTime),
          requestId: String(req.id),
        },
      });
    } catch (err) {
      // The response has already been sent; losing a log row must not fail the request, but a
      // persistently failing insert has to be visible in the logs.
      req.log.warn({ err, apiKeyId: req.apiKey.id }, 'sandbox.request_log_failed');
    }
  });

  await app.register(
    async (api) => {
      await api.register(authRoutes);
      await api.register(miscRoutes);
      await api.register(disputeRoutes);
      await api.register(arbitrationRoutes);
      await api.register(adminRoutes);
      await api.register(sandboxRoutes);
    },
    { prefix: '/api/v1' },
  );

  await registerWebsocket(app);
  return app;
}
