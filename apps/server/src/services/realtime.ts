import type { WebSocket } from 'ws';
import { prisma } from '../db.js';
import { logger } from '../logger.js';

export type ViewerRole = 'buyer' | 'seller' | 'admin';

export interface RealtimeClient {
  id: string;
  userId: string;
  socket: WebSocket;
  /**
   * Dispute rooms this socket has joined, each with the role the server resolved at join time.
   * Roles are per dispute because one user can be the buyer on one case and the seller on another.
   */
  rooms: Map<string, ViewerRole>;
  alive: boolean;
}

/**
 * In-process socket registry, keyed both ways so a fan-out is O(subscribers) and a disconnect is
 * O(rooms). Horizontal scaling would swap this for a Redis pub/sub adapter; the publish API
 * below is deliberately the only thing the rest of the server touches.
 */
const clientsById = new Map<string, RealtimeClient>();
const roomMembers = new Map<string, Set<string>>();

/** Per-dispute monotonic sequence so clients can discard out-of-order frames. */
const seqByDispute = new Map<string, number>();

export function registerClient(client: RealtimeClient): void {
  clientsById.set(client.id, client);
}

export function joinRoom(clientId: string, disputeId: string, role: ViewerRole): void {
  const client = clientsById.get(clientId);
  if (!client) return;
  client.rooms.set(disputeId, role);
  let members = roomMembers.get(disputeId);
  if (!members) roomMembers.set(disputeId, (members = new Set()));
  members.add(clientId);
}

export function leaveRoom(clientId: string, disputeId: string): void {
  clientsById.get(clientId)?.rooms.delete(disputeId);
  const members = roomMembers.get(disputeId);
  if (!members) return;
  members.delete(clientId);
  if (members.size === 0) roomMembers.delete(disputeId);
}

export function unregisterClient(clientId: string): void {
  const client = clientsById.get(clientId);
  if (!client) return;
  for (const room of client.rooms.keys()) leaveRoom(clientId, room);
  clientsById.delete(clientId);
}

export const connectionCount = (): number => clientsById.size;

/**
 * A send on a socket that died between the readyState check and the write throws. Isolate it so one
 * broken subscriber cannot abort the fan-out for everyone else in the room.
 */
function sendTo(client: RealtimeClient, frame: string, event: string): void {
  try {
    client.socket.send(frame);
  } catch (err) {
    logger.warn({ err, clientId: client.id, event }, 'realtime.send_failed');
  }
}

function nextSeq(disputeId: string): number {
  const n = (seqByDispute.get(disputeId) ?? 0) + 1;
  seqByDispute.set(disputeId, n);
  return n;
}

export interface PublishOptions<T> {
  disputeId: string;
  event: string;
  /**
   * Per-viewer payload builder. Returning `null` means "this role must not learn that anything
   * happened at all" — the frame is not sent. This is how the sealed evidence vault stays sealed
   * over the wire (master prompt §7.1): no event about party A's upload may reach party B.
   */
  payloadFor: (role: ViewerRole) => T | null;
}

export function publish<T>({ disputeId, event, payloadFor }: PublishOptions<T>): void {
  const members = roomMembers.get(disputeId);
  if (!members || members.size === 0) return;
  const seq = nextSeq(disputeId);
  const at = new Date().toISOString();
  // Build at most three payloads (one per role) rather than one per socket.
  const byRole = new Map<ViewerRole, string | null>();
  for (const clientId of members) {
    const client = clientsById.get(clientId);
    if (!client || client.socket.readyState !== 1) continue;
    const role = client.rooms.get(disputeId);
    if (!role) continue;
    if (!byRole.has(role)) {
      const data = payloadFor(role);
      byRole.set(role, data === null ? null : JSON.stringify({ event, disputeId, seq, at, data }));
    }
    const frame = byRole.get(role);
    if (frame) sendTo(client, frame, event);
  }
}

/** Broadcast the same payload to every role in the room. */
export function publishAll<T>(disputeId: string, event: string, data: T): void {
  publish({ disputeId, event, payloadFor: () => data });
}

/** Direct push to one user's sockets regardless of room (notifications, wallet updates). */
export function publishToUser<T>(userId: string, event: string, data: T): void {
  const frame = JSON.stringify({ event, disputeId: null, seq: 0, at: new Date().toISOString(), data });
  for (const client of clientsById.values()) {
    if (client.userId === userId && client.socket.readyState === 1) sendTo(client, frame, event);
  }
}

/** Resolves a user's role on a dispute; admins are global. */
export async function viewerRoleFor(disputeId: string, userId: string, role: string): Promise<ViewerRole | null> {
  if (role === 'admin' || role === 'superadmin') return 'admin';
  const dispute = await prisma.dispute.findUnique({
    where: { id: disputeId },
    select: { buyerId: true, sellerId: true },
  });
  if (!dispute) return null;
  if (dispute.buyerId === userId) return 'buyer';
  if (dispute.sellerId === userId) return 'seller';
  return null;
}
