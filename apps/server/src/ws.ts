import crypto from 'node:crypto';
import { AppError, isAppError } from '@trustedpayer/shared';
import type { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import { prisma } from './db.js';
import { env } from './env.js';
import { SESSION_COOKIE } from './plugins/auth.js';
import {
  joinRoom,
  leaveRoom,
  registerClient,
  unregisterClient,
  viewerRoleFor,
  type RealtimeClient,
} from './services/realtime.js';

interface ClientFrame {
  /** Preferred field — matches the SDK. Older clients may send `type` instead. */
  action?: 'join' | 'leave' | 'ping';
  type?: 'join' | 'leave' | 'ping';
  disputeId?: string;
}

/**
 * WebSocket gateway.
 *
 * Handshake: the socket authenticates with the same access token as the REST API (query parameter
 * for browsers that cannot set headers on a WS upgrade, or the session cookie). Subscription is
 * per dispute room, and the caller's role on that dispute is resolved server-side at join time —
 * the client cannot claim a role, which is what makes the sealed-vault event filtering trustworthy.
 */
export async function registerWebsocket(app: FastifyInstance): Promise<void> {
  app.get('/ws', { websocket: true }, async (socket, req) => {
    const url = new URL(req.url ?? '/ws', 'http://localhost');
    const token =
      url.searchParams.get('token') ??
      (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null) ??
      (req.cookies as Record<string, string | undefined>)?.[SESSION_COOKIE] ??
      null;

    /**
     * Writes to a socket that closed mid-handler throw, and inside a `message` listener that would
     * become an unhandled rejection. Isolate and log instead.
     */
    const send = (frame: unknown): void => {
      try {
        socket.send(JSON.stringify(frame));
      } catch (err) {
        req.log.debug({ err }, 'ws.frame_undeliverable');
      }
    };

    let userId: string;
    let role: string;
    try {
      const payload = jwt.verify(token ?? '', env.JWT_ACCESS_SECRET) as jwt.JwtPayload;
      userId = String(payload.sub);
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, active: true } });
      if (!user?.active) throw new AppError('UNAUTHENTICATED');
      role = user.role;
    } catch (err) {
      // A bad token is a client problem; a lookup failure is ours. Reporting the latter as
      // "unauthenticated" would send clients into a sign-in loop during a database outage.
      const rejected = isAppError(err) || err instanceof jwt.JsonWebTokenError;
      if (rejected) req.log.debug({ err }, 'ws.handshake_rejected');
      else req.log.error({ err }, 'ws.handshake_failed');
      send({ event: 'error', data: { code: rejected ? 'UNAUTHENTICATED' : 'INTERNAL_ERROR' } });
      socket.close(rejected ? 4401 : 1011, rejected ? 'unauthenticated' : 'internal error');
      return;
    }

    const clientId = crypto.randomUUID();
    const client: RealtimeClient = {
      id: clientId,
      userId,
      socket: socket as never,
      rooms: new Map(),
      alive: true,
    };
    registerClient(client);
    send({ event: 'connected', data: { clientId } });

    socket.on('message', (raw: Buffer | string) => {
      void (async () => {
        let frame: ClientFrame;
        try {
          frame = JSON.parse(String(raw));
        } catch (err) {
          // Tell the client its frame was unusable instead of leaving it waiting for a reply that
          // will never come.
          req.log.debug({ err }, 'ws.frame_unparseable');
          send({ event: 'error', data: { code: 'VALIDATION_FAILED', reason: 'malformed_frame' } });
          return;
        }
        const action = frame.action ?? frame.type;
        if (action === 'ping') {
          send({ event: 'pong', data: { at: new Date().toISOString() } });
          return;
        }
        // Silently dropping an unusable frame leaves the client waiting for a reply forever.
        if (action !== 'join' && action !== 'leave') {
          send({ event: 'error', data: { code: 'VALIDATION_FAILED', reason: 'unknown_action' } });
          return;
        }
        if (!frame.disputeId) {
          send({ event: 'error', data: { code: 'VALIDATION_FAILED', reason: 'disputeId_required' } });
          return;
        }

        try {
          if (action === 'join') {
            const viewer = await viewerRoleFor(frame.disputeId, userId, role);
            if (!viewer) {
              send({ event: 'error', data: { code: 'NOT_A_PARTY', disputeId: frame.disputeId } });
              return;
            }
            joinRoom(clientId, frame.disputeId, viewer);
            send({ event: 'joined', disputeId: frame.disputeId, data: { role: viewer } });
          } else if (action === 'leave') {
            leaveRoom(clientId, frame.disputeId);
          }
        } catch (err) {
          req.log.error({ err, action, disputeId: frame.disputeId }, 'ws.message.failed');
          send({ event: 'error', data: { code: 'INTERNAL_ERROR', disputeId: frame.disputeId } });
        }
      })();
    });

    socket.on('close', () => unregisterClient(clientId));
    socket.on('error', (err: Error) => {
      req.log.warn({ err, clientId }, 'ws.socket_error');
      unregisterClient(clientId);
    });
  });
}
