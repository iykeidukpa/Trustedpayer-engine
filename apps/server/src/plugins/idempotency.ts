import crypto from 'node:crypto';
import { AppError } from '@trustedpayer/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { prisma } from '../db.js';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Idempotency-Key support on every mutating endpoint (master prompt §6).
 *
 * A repeated key with the same body replays the first response verbatim, so a double-clicked
 * "Transmit dossier" or a retried mobile request can never fire the action twice. A repeated key
 * with a *different* body is a client bug and is rejected outright.
 */
export const idempotencyPlugin = fp(async (app: FastifyInstance) => {
  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!MUTATING.has(req.method)) return;
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length === 0) return;

    const scope = req.user?.id ?? req.apiKey?.id ?? req.ip;
    const requestHash = crypto
      .createHash('sha256')
      .update(`${req.method}:${req.url}:${JSON.stringify(req.body ?? null)}`)
      .digest('hex');

    const existing = await prisma.idempotencyKey.findUnique({ where: { scope_key: { scope, key } } });
    if (existing) {
      if (existing.requestHash !== requestHash) throw new AppError('DUPLICATE_IDEMPOTENCY_KEY');
      if (existing.completedAt && existing.responseStatus) {
        reply.header('idempotent-replay', 'true');
        return reply.status(existing.responseStatus).send(existing.responseBody);
      }
      // First call still in flight: tell the client to retry rather than double-executing.
      throw new AppError(
        'DUPLICATE_IDEMPOTENCY_KEY',
        { state: 'in_flight' },
        'A request with this idempotency key is still being processed. Retry shortly.',
      );
    }

    await prisma.idempotencyKey.create({
      data: { scope, key, method: req.method, path: req.url, requestHash },
    });
    req.idempotency = { scope, key };
  });

  app.addHook('onSend', async (req, reply, payload) => {
    if (!req.idempotency) return payload;
    const status = reply.statusCode;
    if (status >= 500) {
      // Do not memoise server errors — the caller must be able to retry.
      try {
        await prisma.idempotencyKey.delete({
          where: { scope_key: { scope: req.idempotency.scope, key: req.idempotency.key } },
        });
      } catch (err) {
        // The row is left behind, so a retry with the same key is rejected as still in flight until
        // it is reaped. Log loudly rather than leaving the caller with an unexplainable 409.
        req.log.error({ err, key: req.idempotency.key }, 'idempotency.release_failed');
      }
      return payload;
    }
    let body: unknown = null;
    try {
      body = typeof payload === 'string' ? JSON.parse(payload) : null;
    } catch (err) {
      // A replay would answer with a null body, so record why the response could not be captured.
      req.log.warn({ err, key: req.idempotency.key }, 'idempotency.response_not_json');
      body = null;
    }
    try {
      await prisma.idempotencyKey.update({
        where: { scope_key: { scope: req.idempotency.scope, key: req.idempotency.key } },
        data: { responseStatus: status, responseBody: body as never, completedAt: new Date() },
      });
    } catch (err) {
      // The action succeeded but was not memoised: a retry of the same key now gets the in-flight
      // rejection instead of the original response. Operators need to see this.
      req.log.error({ err, key: req.idempotency.key, status }, 'idempotency.memoise_failed');
    }
    return payload;
  });
});

declare module 'fastify' {
  interface FastifyRequest {
    idempotency?: { scope: string; key: string };
  }
}
