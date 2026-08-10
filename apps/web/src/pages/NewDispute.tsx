import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useToast } from '../components/Toast';
import { ErrorNote, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { money } from '../lib/format';
import { configNumber, usePublicConfig } from '../lib/useConfig';

export function NewDisputePage() {
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();

  const { data: cfg } = usePublicConfig();
  const {
    data: transactions,
    isLoading,
    error,
    refetch,
  } = useQuery({ queryKey: ['transactions'], queryFn: () => api.platform.transactions() });

  const [transactionId, setTransactionId] = useState('');
  const [reason, setReason] = useState('');
  const [description, setDescription] = useState('');
  const [preferred, setPreferred] = useState('');

  const eligible = (transactions ?? []).filter((t) => t.status === 'escrow_held');
  const selected = eligible.find((t) => t.id === transactionId);

  const create = useMutation({
    mutationFn: () =>
      api.disputes.create({
        transactionId,
        reason,
        description: description.trim(),
        preferredResolution: (preferred || null) as never,
      }),
    onSuccess: (dispute) => {
      queryClient.invalidateQueries({ queryKey: ['disputes'] });
      toast.success('Dispute opened. The other party has been notified.');
      navigate(`/disputes/${dispute.id}`, { replace: true });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };

  if (isLoading) return <Spinner />;
  // Otherwise a failed load renders as "no eligible transactions", which blames the user's data.
  if (error) return <ErrorNote message={errorMessage(error)} onRetry={() => void refetch()} />;

  return (
    <form onSubmit={submit} className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-ink-900">Open a dispute</h1>
        <p className="mt-1 text-sm text-ink-500">
          Both parties get {configNumber(cfg, 'tier1Hours', 72)} hours to reach agreement before this can be escalated to a paid admin
          review.
        </p>
      </div>

      <div className="card space-y-4 p-5">
        <div>
          <label className="label" htmlFor="transaction">
            Transaction
          </label>
          {eligible.length === 0 ? (
            <ErrorNote message="You have no transactions with funds still held in escrow. A dispute can only be opened while escrow is held." />
          ) : (
            <select id="transaction" className="input" required value={transactionId} onChange={(e) => setTransactionId(e.target.value)}>
              <option value="">Select a transaction…</option>
              {eligible.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.reference} — {money(t.amountNgn)} — {t.description ?? 'No description'}
                </option>
              ))}
            </select>
          )}
          {selected && (
            <p className="hint">
              Counterparty: {selected.buyer.name} ↔ {selected.seller.name}. Escrow held: {money(selected.amountNgn)}.
            </p>
          )}
        </div>

        <div>
          <label className="label" htmlFor="reason">
            What went wrong?
          </label>
          <select id="reason" className="input" required value={reason} onChange={(e) => setReason(e.target.value)}>
            <option value="">Select a reason…</option>
            {(cfg?.reasons ?? []).map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="label" htmlFor="description">
            Describe the issue
          </label>
          <textarea
            id="description"
            className="input min-h-32 resize-y"
            required
            minLength={10}
            maxLength={4000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Be specific: what was agreed, what was delivered, and what is missing or wrong."
          />
          <p className="hint">{description.length}/4000 · minimum 10 characters</p>
        </div>

        <div>
          <label className="label" htmlFor="preferred">
            Preferred outcome <span className="font-normal text-ink-400">(optional)</span>
          </label>
          <select id="preferred" className="input" value={preferred} onChange={(e) => setPreferred(e.target.value)}>
            <option value="">No preference</option>
            {(cfg?.resolutionTypes ?? []).map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
          <p className="hint">This is a signal to the other party, not a binding choice.</p>
        </div>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
        <button type="button" className="btn-secondary" onClick={() => navigate(-1)}>
          Cancel
        </button>
        <button type="submit" className="btn-primary" disabled={create.isPending || eligible.length === 0}>
          {create.isPending ? 'Opening…' : 'Open dispute'}
        </button>
      </div>
    </form>
  );
}
