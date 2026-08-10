import { AppError, InvalidTransitionError, isAppError } from '@trustedpayer/shared';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { ZodError } from 'zod';

/**
 * One error envelope for the whole API: `{ error: { code, message, details?, requestId } }`.
 * Codes come from the shared catalogue so clients and integrators can branch on them.
 */
export const errorHandlerPlugin = fp(async (app: FastifyInstance) => {
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({
      error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.url}`, requestId: req.id },
    });
  });

  app.setErrorHandler((err, req, reply) => {
    if (isAppError(err)) {
      const e = err as AppError;
      if (e.status >= 500) req.log.error({ err, code: e.code }, 'request.failed');
      else req.log.info({ code: e.code, path: req.url }, 'request.rejected');
      return reply.status(e.status).send(e.toBody(String(req.id)));
    }

    if (err instanceof ZodError) {
      return reply.status(422).send({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Request validation failed.',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          requestId: req.id,
        },
      });
    }

    if (err instanceof InvalidTransitionError) {
      return reply.status(409).send({
        error: { code: 'INVALID_STATUS_TRANSITION', message: err.message, requestId: req.id },
      });
    }

    // Prisma surfaces these as tagged errors; map the ones with an obvious HTTP meaning.
    const code = (err as { code?: string }).code;
    if (code === 'P2025') {
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Resource not found.', requestId: req.id } });
    }
    if (code === 'P2002') {
      return reply.status(409).send({
        error: {
          code: 'INVALID_STATUS_TRANSITION',
          message: 'That record already exists.',
          details: (err as { meta?: unknown }).meta,
          requestId: req.id,
        },
      });
    }
    if ((err as { statusCode?: number }).statusCode === 429) {
      return reply.status(429).send({
        error: { code: 'RATE_LIMITED', message: 'Too many requests. Slow down and try again.', requestId: req.id },
      });
    }
    if ((err as { statusCode?: number }).statusCode === 413) {
      return reply.status(413).send({
        error: { code: 'FILE_TOO_LARGE', message: 'File exceeds the maximum permitted size.', requestId: req.id },
      });
    }

    req.log.error({ err }, 'request.unhandled');
    return reply.status(500).send({
      error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.', requestId: req.id },
    });
  });
});
