import { useQueryClient } from '@tanstack/react-query';
import type { RealtimeClient } from '@trustedpayer/sdk';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from './api';
import { useAuth } from './auth';

interface RealtimeState {
  client: RealtimeClient | null;
  connected: boolean;
}

const RealtimeContext = createContext<RealtimeState>({ client: null, connected: false });

export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { session } = useAuth();
  const queryClient = useQueryClient();
  const [connected, setConnected] = useState(false);
  const [client, setClient] = useState<RealtimeClient | null>(null);

  useEffect(() => {
    if (!session) {
      setClient(null);
      setConnected(false);
      return;
    }
    // Prefer a direct API WebSocket in dev. Vite's `/ws` proxy has been observed to drop the
    // socket immediately after `join`, which breaks R11 multi-session sync.
    const wsUrl =
      import.meta.env.VITE_WS_URL ??
      (import.meta.env.VITE_API_URL
        ? `${String(import.meta.env.VITE_API_URL).replace(/^http/, 'ws')}/ws`
        : 'ws://localhost:4000/ws');
    const next = api.realtime({
      url: wsUrl,
      onOpen: () => setConnected(true),
      onClose: () => setConnected(false),
      // Socket and subscriber failures would otherwise be dropped by the SDK's default no-op.
      onError: (err) => console.warn('Realtime error.', err),
    });
    setClient(next);

    // Server events are treated as invalidation signals rather than as state patches: the
    // authoritative, role-filtered payload always comes from a refetch.
    const off = next.on('*', (frame) => {
      if (frame.disputeId) {
        // Apply chat frames immediately so the counterparty UI updates without waiting on a
        // refetch race (R11 multi-session sync).
        if (frame.event === 'message.created' && frame.data) {
          queryClient.setQueryData<unknown[]>(['messages', frame.disputeId], (prev) => {
            const list = Array.isArray(prev) ? prev : [];
            const incoming = frame.data as { id?: string };
            if (incoming?.id && list.some((m) => (m as { id?: string }).id === incoming.id)) return list;
            return [...list, frame.data];
          });
        }
        void queryClient.invalidateQueries({ queryKey: ['dispute', frame.disputeId] });
        void queryClient.invalidateQueries({ queryKey: ['messages', frame.disputeId] });
        void queryClient.invalidateQueries({ queryKey: ['evidence', frame.disputeId] });
      }
      void queryClient.invalidateQueries({ queryKey: ['disputes'] });
      void queryClient.invalidateQueries({ queryKey: ['notifications'] });
      if (frame.event.startsWith('settlement') || frame.event.startsWith('wallet')) {
        void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      }
    });

    next.connect();
    return () => {
      off();
      next.close();
      setClient(null);
      setConnected(false);
    };
    // Depend on the access token string, not the session object identity — auth boot
    // refresh replaces the session object and must not tear down a healthy socket.
  }, [session?.accessToken, queryClient]);

  const value = useMemo<RealtimeState>(() => ({ client, connected }), [client, connected]);
  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

export function useRealtime(): RealtimeState {
  return useContext(RealtimeContext);
}

/**
 * Joins a dispute room for the lifetime of the component.
 *
 * Important: do not `leave()` when the socket briefly disconnects — that clears the client's
 * room set and prevents the SDK from re-joining on reconnect (R11). Only leave on unmount or
 * when the dispute id changes; re-assert join whenever `connected` becomes true.
 */
export function useDisputeRoom(disputeId: string | undefined): void {
  const { client, connected } = useRealtime();
  useEffect(() => {
    if (!client || !disputeId) return;
    client.join(disputeId);
    return () => client.leave(disputeId);
  }, [client, disputeId]);

  useEffect(() => {
    if (!client || !disputeId || !connected) return;
    client.join(disputeId);
  }, [client, disputeId, connected]);
}
