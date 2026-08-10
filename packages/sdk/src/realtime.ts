import type { RealtimeEvent } from '@trustedpayer/shared';

export interface RealtimeOptions {
  url: string;
  token: string | (() => string | null | undefined);
  /** Reconnect backoff ceiling in ms. Default 15s. */
  maxBackoffMs?: number;
  onOpen?: () => void;
  onClose?: (code: number) => void;
  onError?: (err: unknown) => void;
  WebSocketImpl?: typeof WebSocket;
}

type Handler = (event: RealtimeEvent) => void;

/**
 * Realtime client for the dispute gateway.
 *
 * Rooms are re-joined automatically after a reconnect, and out-of-order frames are dropped using
 * the per-dispute `seq`, so a client that misses frames during a drop can detect the gap and refetch.
 */
export class RealtimeClient {
  private socket: WebSocket | null = null;
  private readonly rooms = new Set<string>();
  private readonly handlers = new Map<string, Set<Handler>>();
  private readonly lastSeq = new Map<string, number>();
  private attempts = 0;
  private closedByUser = false;
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: RealtimeOptions) {}

  private get WS(): typeof WebSocket {
    const impl = this.opts.WebSocketImpl ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    if (!impl) throw new Error('No WebSocket implementation available; pass WebSocketImpl.');
    return impl;
  }

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  connect(): void {
    this.closedByUser = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Replace any existing socket so a double-connect cannot leave an orphan that
    // schedules a second reconnect loop.
    if (this.socket) {
      try {
        this.socket.onclose = null;
        this.socket.close();
      } catch (err) {
        this.opts.onError?.(err);
      }
      this.socket = null;
    }

    const token = typeof this.opts.token === 'function' ? this.opts.token() : this.opts.token;
    const url = new URL(this.opts.url);
    if (token) url.searchParams.set('token', token);

    const socket = new this.WS(url.toString());
    this.socket = socket;

    socket.onopen = () => {
      this.attempts = 0;
      for (const disputeId of this.rooms) this.send({ action: 'join', disputeId });
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => this.send({ action: 'ping' }), 25_000);
      this.opts.onOpen?.();
    };

    socket.onmessage = (raw: MessageEvent) => {
      let frame: RealtimeEvent;
      try {
        frame = JSON.parse(String(raw.data));
      } catch (err) {
        this.opts.onError?.(err);
        return;
      }
      if (!frame?.event) {
        this.opts.onError?.(new Error('Realtime frame had no event name'));
        return;
      }

      if (frame.disputeId && typeof frame.seq === 'number') {
        const seen = this.lastSeq.get(frame.disputeId) ?? -1;
        if (frame.seq <= seen) return;
        this.lastSeq.set(frame.disputeId, frame.seq);
      }
      this.dispatch(this.handlers.get(frame.event), frame);
      this.dispatch(this.handlers.get('*'), frame);
    };

    socket.onerror = (err: Event) => this.opts.onError?.(err);

    socket.onclose = (ev: CloseEvent) => {
      if (this.socket !== socket) return;
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = null;
      this.opts.onClose?.(ev.code);
      if (this.closedByUser) return;
      const delay = Math.min(this.opts.maxBackoffMs ?? 15_000, 2 ** this.attempts * 500);
      this.attempts += 1;
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    };
  }

  /**
   * One throwing subscriber must not stop the remaining subscribers from seeing the frame, and its
   * error must not vanish into the socket's message callback where nothing can catch it.
   */
  private dispatch(handlers: Set<Handler> | undefined, frame: RealtimeEvent): void {
    for (const handler of handlers ?? []) {
      try {
        handler(frame);
      } catch (err) {
        this.opts.onError?.(err);
      }
    }
  }

  private send(payload: unknown): void {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(payload));
  }

  join(disputeId: string): void {
    this.rooms.add(disputeId);
    this.send({ action: 'join', disputeId });
  }

  leave(disputeId: string): void {
    this.rooms.delete(disputeId);
    this.lastSeq.delete(disputeId);
    this.send({ action: 'leave', disputeId });
  }

  /** Subscribe to an event name, or `*` for everything. Returns an unsubscribe function. */
  on(event: string, handler: Handler): () => void {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler);
    return () => this.handlers.get(event)?.delete(handler);
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.socket) {
      try {
        this.socket.onclose = null;
        this.socket.close();
      } catch (err) {
        this.opts.onError?.(err);
      }
      this.socket = null;
    }
  }
}
