import crypto from 'node:crypto';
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

    let userId: string;
    let role: string;
    try {
      const payload = jwt.verify(token ?? '', env.JWT_ACCESS_SECRET) as jwt.JwtPayload;
      userId = String(payload.sub);
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, active: true } });
      if (!user?.active) throw new Error('inactive');
      role = user.role;
    } catch {
      socket.send(JSON.stringify({ event: 'error', data: { code: 'UNAUTHENTICATED' } }));
      socket.close(4401, 'unauthenticated');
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
    socket.send(JSON.stringify({ event: 'connected', data: { clientId } }));

    socket.on('message', (raw: Buffer | string) => {
      void (async () => {
        let frame: ClientFrame;
        try {
          frame = JSON.parse(String(raw));
        } catch {
          return;
        }
        const action = frame.action ?? frame.type;
        if (action === 'ping') {
          socket.send(JSON.stringify({ event: 'pong', data: { at: new Date().toISOString() } }));
          return;
        }
        if (!frame.disputeId) return;

        try {
          if (action === 'join') {
            const viewer = await viewerRoleFor(frame.disputeId, userId, role);
            if (!viewer) {
              socket.send(
                JSON.stringify({ event: 'error', data: { code: 'NOT_A_PARTY', disputeId: frame.disputeId } }),
              );
              return;
            }
            joinRoom(clientId, frame.disputeId, viewer);
            socket.send(JSON.stringify({ event: 'joined', disputeId: frame.disputeId, data: { role: viewer } }));
          } else if (action === 'leave') {
            leaveRoom(clientId, frame.disputeId);
          }
        } catch (err) {
          req.log.error({ err, action, disputeId: frame.disputeId }, 'ws.message.failed');
          try {
            socket.send(
              JSON.stringify({
                event: 'error',
                data: { code: 'INTERNAL_ERROR', disputeId: frame.disputeId },
              }),
            );
          } catch {
            /* socket already closing */
          }
        }
      })();
    });

    socket.on('close', () => unregisterClient(clientId));
    socket.on('error', () => unregisterClient(clientId));
  });
}
