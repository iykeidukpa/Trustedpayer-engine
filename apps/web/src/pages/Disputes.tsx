import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Countdown, EmptyState, ErrorNote, Spinner, StatusPill, TierBadge } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { money, relativeTime } from '../lib/format';

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Open' },
  { id: 'pending', label: 'Awaiting action' },
  { id: 'resolved', label: 'Resolved' },
] as const;

export function DisputesPage() {
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['id']>('all');
  const [search, setSearch] = useState('');

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['disputes', filter, search],
    queryFn: () =>
      api.disputes.list({
        status: filter === 'all' ? undefined : filter,
        search: search || undefined,
        pageSize: 50,
      }),
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold text-ink-900">Your disputes</h1>
        <Link to="/disputes/new" className="btn-primary px-3 py-2 text-xs">
          Open a dispute
        </Link>
      </div>

      <input
        className="input"
        placeholder="Search by reference or reason…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        aria-label="Search disputes"
      />

      <div className="flex gap-2 overflow-x-auto pb-1">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setFilter(f.id)}
            className={clsx(
              'whitespace-nowrap rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors',
              filter === f.id ? 'bg-ink-900 text-white' : 'bg-white text-ink-600 ring-1 ring-ink-200',
            )}
          >
            {f.label}
          </button>
        ))}
      </div>

      {isLoading && <Spinner />}
      {error && <ErrorNote message={errorMessage(error)} onRetry={() => void refetch()} />}

      {data && data.data.length === 0 && (
        <EmptyState
          title="Nothing here yet"
          hint="When you open a dispute on an escrow transaction it will appear here with its live deadline."
          action={
            <Link to="/disputes/new" className="btn-primary mt-2">
              Open your first dispute
            </Link>
          }
        />
      )}

      <ul className="space-y-3">
        {data?.data.map((dispute) => (
          <li key={dispute.id}>
            <Link
              to={`/disputes/${dispute.id}`}
              className="card block p-4 transition-shadow hover:shadow-md focus:outline-none focus:ring-2 focus:ring-brand-500/40"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-ink-900">{dispute.reason}</p>
                  <p className="mt-0.5 font-mono text-[11px] uppercase tracking-wide text-ink-400">{dispute.ref}</p>
                </div>
                <p className="shrink-0 text-right text-sm font-semibold text-ink-900">{money(dispute.amountNgn)}</p>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <TierBadge tier={dispute.tier} />
                <StatusPill status={dispute.status} />
                {dispute.isFrozen && <span className="chip bg-alert-500/15 text-alert-600">Escrow frozen</span>}
              </div>

              <div className="mt-3 flex items-center justify-between text-xs text-ink-500">
                <span className="truncate">
                  {dispute.buyerName} ↔ {dispute.sellerName}
                </span>
                {dispute.tierExpiry ? (
                  <Countdown deadline={dispute.tierExpiry} prefix="Deadline" />
                ) : (
                  <span>{relativeTime(dispute.updatedAt)}</span>
                )}
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
