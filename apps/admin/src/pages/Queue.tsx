import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Countdown, EmptyState, ErrorNote, Spinner, StatusPill, TierBadge } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { money, relativeTime } from '../lib/format';

const FILTERS = [
  { id: 'open', label: 'Open', tier: undefined as 1 | 2 | 3 | undefined, status: undefined as string | undefined },
  { id: 't2', label: 'Tier 2', tier: 2 as const, status: undefined },
  { id: 't3', label: 'Tier 3', tier: 3 as const, status: undefined },
  { id: 'pending', label: 'Pending', tier: undefined, status: 'pending' },
] as const;

export function QueuePage() {
  const [filterId, setFilterId] = useState<(typeof FILTERS)[number]['id']>('open');
  const [search, setSearch] = useState('');
  const filter = FILTERS.find((f) => f.id === filterId) ?? FILTERS[0];

  const overview = useQuery({
    queryKey: ['admin', 'overview'],
    queryFn: () => api.admin.overview(),
  });

  const queue = useQuery({
    queryKey: ['admin', 'queue', filterId, search],
    queryFn: () =>
      api.admin.queue({
        tier: filter.tier,
        status: filter.status,
        search: search || undefined,
        pageSize: 50,
      }),
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-ink-900">Case queue</h1>
          <p className="mt-1 text-sm text-ink-500">Open disputes ordered by tier urgency and SLA deadline.</p>
        </div>
        <button type="button" className="btn-ghost text-xs" onClick={() => void queue.refetch()}>
          Refresh
        </button>
      </div>

      {overview.isLoading && <Spinner label="Loading overview…" />}
      {overview.error && <ErrorNote message={errorMessage(overview.error)} onRetry={() => void overview.refetch()} />}

      {overview.data && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <StatCard label="Open cases" value={overview.data.open} />
          <StatCard label="SLA breaches" value={overview.data.slaBreaches} tone="alert" />
          <StatCard label="Admin review" value={overview.data.conditionsAwaitingAdminReview} tone="warn" />
          <StatCard label="Resolved" value={overview.data.resolved} />
        </div>
      )}

      <input
        className="input max-w-xl"
        placeholder="Search by reference or reason…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        aria-label="Search queue"
      />

      <div className="flex gap-2 overflow-x-auto pb-1">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setFilterId(f.id)}
            className={clsx(
              'whitespace-nowrap rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors',
              filterId === f.id ? 'bg-ink-900 text-white' : 'bg-white text-ink-600 ring-1 ring-ink-200',
            )}
          >
            {f.label}
          </button>
        ))}
      </div>

      {queue.isLoading && <Spinner />}
      {queue.error && <ErrorNote message={errorMessage(queue.error)} onRetry={() => void queue.refetch()} />}

      {queue.data && queue.data.data.length === 0 && (
        <EmptyState title="Queue is clear" hint="No open cases match this filter." />
      )}

      <ul className="space-y-3">
        {queue.data?.data.map((item) => (
          <li key={item.id}>
            <Link
              to={`/cases/${item.id}`}
              className="card block p-4 transition-shadow hover:shadow-md focus:outline-none focus:ring-2 focus:ring-brand-500/40"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-ink-900">{item.reason}</p>
                  <p className="mt-0.5 font-mono text-[11px] uppercase tracking-wide text-ink-400">{item.ref}</p>
                </div>
                <p className="shrink-0 text-right text-sm font-semibold text-ink-900">{money(item.amountNgn)}</p>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <TierBadge tier={item.tier} />
                <StatusPill status={item.status} />
                {item.slaBreached && <span className="chip bg-alert-500/15 text-alert-600">SLA breached</span>}
                {item.awaitingAdminReview && (
                  <span className="chip bg-warn-400/20 text-warn-500">Condition review</span>
                )}
                {item.isFrozen && <span className="chip bg-alert-500/15 text-alert-600">Frozen</span>}
              </div>

              <div className="mt-3 flex items-center justify-between text-xs text-ink-500">
                <span className="truncate">
                  {item.buyerName} ↔ {item.sellerName}
                </span>
                {item.tierExpiry ? (
                  <Countdown deadline={item.tierExpiry} prefix="Deadline" />
                ) : (
                  <span>{relativeTime(item.updatedAt)}</span>
                )}
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function StatCard({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: 'alert' | 'warn';
}) {
  return (
    <div className="card p-4">
      <p className="text-xs font-semibold uppercase tracking-wide text-ink-500">{label}</p>
      <p
        className={clsx(
          'mt-1 text-2xl font-semibold tabular-nums',
          tone === 'alert' ? 'text-alert-600' : tone === 'warn' ? 'text-warn-500' : 'text-ink-900',
        )}
      >
        {value}
      </p>
    </div>
  );
}
