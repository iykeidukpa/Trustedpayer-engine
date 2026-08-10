import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { useToast } from '../components/Toast';
import { EmptyState, ErrorNote, Section, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { dateTime, money, titleCase } from '../lib/format';

export function WalletPage() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ['wallet'], queryFn: () => api.platform.wallet() });

  const topUp = useMutation({
    mutationFn: (amount: number) => api.platform.topUp(amount),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['wallet'] });
      toast.success('Wallet topped up.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (isLoading) return <Spinner />;
  // A failed load used to fall through to `!data` and spin forever with no way to retry.
  if (error || !data) return <ErrorNote message={errorMessage(error)} onRetry={() => void refetch()} />;

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold text-ink-900">Wallet</h1>

      <div className="card overflow-hidden">
        <div className="bg-brand-800 px-5 py-6 text-white">
          <p className="text-xs uppercase tracking-wide text-brand-200">Available to spend</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums">{money(data.available)}</p>
          <div className="mt-4 flex gap-6 text-xs">
            <span>
              <span className="block text-brand-200">Total balance</span>
              <span className="font-semibold tabular-nums">{money(data.balance)}</span>
            </span>
            <span>
              <span className="block text-brand-200">Locked in escrow &amp; liens</span>
              <span className="font-semibold tabular-nums">{money(data.locked)}</span>
            </span>
          </div>
        </div>
        <div className="flex gap-2 px-5 py-4">
          {[25_000, 100_000, 500_000].map((amount) => (
            <button
              key={amount}
              type="button"
              className="btn-secondary flex-1 px-2 py-2 text-xs"
              disabled={topUp.isPending}
              onClick={() => topUp.mutate(amount)}
            >
              +{money(amount)}
            </button>
          ))}
        </div>
        <p className="px-5 pb-4 text-xs text-ink-500">
          Top-ups are simulated in this environment. In production this is where your payment provider settles funds into the wallet.
        </p>
      </div>

      <Section title="Ledger">
        {data.entries.length === 0 ? (
          <EmptyState title="No movements yet" hint="Escrow holds, fees, liens and settlements will all be itemised here." />
        ) : (
          <ul className="divide-y divide-ink-100">
            {data.entries.map((entry) => (
              <li key={entry.id} className="flex items-start justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-ink-800">{titleCase(entry.type)}</p>
                  <p className="truncate text-xs text-ink-500">{entry.memo}</p>
                  <p className="mt-0.5 text-[11px] text-ink-400">{dateTime(entry.createdAt)}</p>
                </div>
                <p
                  className={clsx(
                    'shrink-0 text-sm font-semibold tabular-nums',
                    entry.direction === 'credit' ? 'text-brand-700' : 'text-alert-600',
                  )}
                >
                  {entry.direction === 'credit' ? '+' : '−'}
                  {money(entry.amount)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
