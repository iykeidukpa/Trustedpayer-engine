import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { EmptyState, ErrorNote, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { dateTime } from '../lib/format';

export function AuditPage() {
  const [action, setAction] = useState('');
  const [disputeId, setDisputeId] = useState('');
  const [page, setPage] = useState(1);

  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['admin', 'audit', action, disputeId, page],
    queryFn: () =>
      api.admin.audit({
        action: action.trim() || undefined,
        disputeId: disputeId.trim() || undefined,
        page,
        pageSize: 50,
      }),
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-ink-900">Audit trail</h1>
        <p className="mt-1 text-sm text-ink-500">Immutable log of state transitions and admin actions.</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <label className="label" htmlFor="audit-action">
            Action contains
          </label>
          <input
            id="audit-action"
            className="input"
            value={action}
            onChange={(e) => {
              setPage(1);
              setAction(e.target.value);
            }}
            placeholder="e.g. resolution.issued"
          />
        </div>
        <div>
          <label className="label" htmlFor="audit-dispute">
            Dispute ID
          </label>
          <input
            id="audit-dispute"
            className="input font-mono text-sm"
            value={disputeId}
            onChange={(e) => {
              setPage(1);
              setDisputeId(e.target.value);
            }}
            placeholder="UUID"
          />
        </div>
        <div className="flex items-end">
          <button type="button" className="btn-ghost w-full" onClick={() => void refetch()} disabled={isFetching}>
            {isFetching ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {isLoading && <Spinner label="Loading audit events…" />}
      {error && <ErrorNote message={errorMessage(error)} onRetry={() => void refetch()} />}

      {data && data.data.length === 0 && (
        <EmptyState title="No events" hint="Try clearing filters or wait for activity on a case." />
      )}

      {data && data.data.length > 0 && (
        <>
          <div className="overflow-x-auto rounded-2xl border border-ink-200 bg-white">
            <table className="min-w-full text-left text-sm">
              <thead className="border-b border-ink-200 bg-ink-50 text-xs uppercase tracking-wide text-ink-500">
                <tr>
                  <th className="px-4 py-3 font-semibold">When</th>
                  <th className="px-4 py-3 font-semibold">Action</th>
                  <th className="px-4 py-3 font-semibold">Actor</th>
                  <th className="px-4 py-3 font-semibold">Case</th>
                  <th className="px-4 py-3 font-semibold">Payload</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {data.data.map((row) => (
                  <tr key={row.id} className="align-top hover:bg-ink-50/70">
                    <td className="whitespace-nowrap px-4 py-3 text-ink-600">{dateTime(row.createdAt)}</td>
                    <td className="px-4 py-3 font-mono text-xs font-semibold text-ink-900">{row.action}</td>
                    <td className="px-4 py-3 text-ink-700">
                      <span className="font-medium">{row.actorName ?? '—'}</span>
                      <span className="mt-0.5 block text-xs uppercase tracking-wide text-ink-400">{row.actorRole}</span>
                    </td>
                    <td className="px-4 py-3">
                      {row.disputeId ? (
                        <Link to={`/cases/${row.disputeId}`} className="font-mono text-xs text-brand-700 hover:underline">
                          {row.disputeId.slice(0, 8)}…
                        </Link>
                      ) : (
                        <span className="text-ink-400">—</span>
                      )}
                    </td>
                    <td className="max-w-md px-4 py-3">
                      <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] text-ink-500">
                        {JSON.stringify(row.payload ?? {}, null, 0)}
                      </pre>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between text-sm text-ink-600">
            <span>
              Page {data.page} of {data.totalPages} · {data.total} events
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                className="btn-ghost"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </button>
              <button
                type="button"
                className="btn-ghost"
                disabled={page >= data.totalPages}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
