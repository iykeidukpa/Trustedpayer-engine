import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { EmptyState, ErrorNote, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { relativeTime } from '../lib/format';

export function NotificationsPage() {
  const queryClient = useQueryClient();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api.platform.notifications(),
  });

  const markRead = useMutation({
    mutationFn: () => api.platform.markNotificationsRead(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['notifications'] }),
    // Acknowledgement is implicit, so a failure has no UI of its own; it still must be traceable.
    onError: (err) => console.warn('Marking notifications read failed.', err),
  });

  // Opening the screen is the acknowledgement; no separate "mark all read" ritual.
  useEffect(() => {
    if (data?.some((n) => !n.readAt)) markRead.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  if (isLoading) return <Spinner />;
  // Without this the failure renders as "all caught up", which is indistinguishable from success.
  if (error) return <ErrorNote message={errorMessage(error)} onRetry={() => void refetch()} />;

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold text-ink-900">Notifications</h1>

      {(!data || data.length === 0) && (
        <EmptyState title="You're all caught up" hint="Deadline warnings, proposals and rulings will appear here." />
      )}

      <ul className="space-y-2">
        {data?.map((n) => {
          const body = (
            <div className={clsx('card p-4', !n.readAt && 'border-brand-300 bg-brand-50/40')}>
              <div className="flex items-start justify-between gap-3">
                <p className="text-sm font-semibold text-ink-900">{n.title}</p>
                <span className="shrink-0 text-[11px] text-ink-400">{relativeTime(n.createdAt)}</span>
              </div>
              <p className="mt-1 text-sm text-ink-600">{n.body}</p>
            </div>
          );
          return <li key={n.id}>{n.disputeId ? <Link to={`/disputes/${n.disputeId}`}>{body}</Link> : body}</li>;
        })}
      </ul>
    </div>
  );
}
