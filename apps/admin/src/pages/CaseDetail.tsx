import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConditionDTO, DisputeDTO } from '@trustedpayer/shared';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useToast } from '../components/Toast';
import { Countdown, ErrorNote, Section, Spinner, StatusPill, TierBadge } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { dateTime, money } from '../lib/format';

export function CaseDetailPage() {
  const { id } = useParams<{ id: string }>();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [closeReason, setCloseReason] = useState('');
  const [notes, setNotes] = useState('');
  const [buyerAmount, setBuyerAmount] = useState('');
  const [sellerAmount, setSellerAmount] = useState('');

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['admin', 'case', id],
    queryFn: () => api.admin.case(id!),
    enabled: !!id,
  });

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ['admin', 'case', id] });
    await queryClient.invalidateQueries({ queryKey: ['admin', 'queue'] });
  };

  const forceVerify = useMutation({
    mutationFn: (conditionId: string) => api.admin.forceVerifyCondition(id!, conditionId),
    onSuccess: async () => {
      toast.success('Condition force-verified.');
      await invalidate();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const confirmInvalid = useMutation({
    mutationFn: (conditionId: string) => api.admin.confirmConditionInvalid(id!, conditionId),
    onSuccess: async () => {
      toast.success('Proof marked invalid.');
      await invalidate();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const cancelCondition = useMutation({
    mutationFn: (conditionId: string) => api.admin.cancelCondition(id!, conditionId, 'Cancelled by admin'),
    onSuccess: async () => {
      toast.success('Condition cancelled.');
      await invalidate();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const forceUnlock = useMutation({
    mutationFn: () => api.admin.forceUnlockConditions(id!),
    onSuccess: async (res) => {
      toast.success(`Unlocked ${res.unlocked} condition(s).`);
      await invalidate();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const closeCase = useMutation({
    mutationFn: () => api.admin.closeDispute(id!, closeReason.trim()),
    onSuccess: async () => {
      toast.success('Case closed.');
      setCloseReason('');
      await invalidate();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const issueResolution = useMutation({
    mutationFn: () => {
      const buyer = Math.round(Number(buyerAmount) || 0);
      const seller = Math.round(Number(sellerAmount) || 0);
      return api.admin.issueResolution(id!, {
        type: 'discount_refund',
        buyerAmount: buyer,
        sellerAmount: seller,
        notes: notes.trim(),
        mode: 'override',
        conditionText: '',
        rows: [],
        guardrailAcknowledged: true,
      });
    },
    onSuccess: async (res) => {
      toast.success(res.immediate ? 'Final adjudication released.' : 'Admin resolution issued.');
      setNotes('');
      await invalidate();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const exportCase = useMutation({
    mutationFn: async () => {
      const dossier = await api.admin.exportCaseFile(id!);
      const blob = new Blob([JSON.stringify(dossier, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `TrustedPayer_CaseFile_${data?.ref ?? id}.json`;
      a.click();
      URL.revokeObjectURL(url);
    },
    onSuccess: () => toast.success('Case file downloaded.'),
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (isLoading) return <Spinner label="Loading case…" />;
  if (error) return <ErrorNote message={errorMessage(error)} onRetry={() => void refetch()} />;
  if (!data) return null;

  const escrow = data.amountNgn;

  return (
    <div className="space-y-4">
      <Link to="/queue" className="inline-flex text-xs font-semibold text-ink-500 hover:text-ink-800">
        ← Back to queue
      </Link>

      <header className="card p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold text-ink-900">{data.reason}</h1>
            <p className="mt-1 font-mono text-[11px] uppercase tracking-wide text-ink-400">{data.ref}</p>
            <p className="mt-2 text-sm text-ink-600">{data.description}</p>
          </div>
          <div className="text-right">
            <p className="text-xl font-semibold tabular-nums text-ink-900">{money(data.amountNgn)}</p>
            <p className="text-xs text-ink-500">{data.escrowHeld ? 'held in escrow' : 'released'}</p>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <TierBadge tier={data.tier} />
          <StatusPill status={data.status} />
          {data.isFrozen && <span className="chip bg-alert-500/15 text-alert-600">Frozen</span>}
          {data.tierExpiry && data.status !== 'resolved' && data.status !== 'closed' && (
            <Countdown deadline={data.tierExpiry} prefix="Deadline" />
          )}
        </div>
        <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-ink-400">Buyer</dt>
            <dd className="text-ink-800">
              {data.buyer.name} · {data.buyer.email}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-ink-400">Seller</dt>
            <dd className="text-ink-800">
              {data.seller.name} · {data.seller.email}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-ink-400">Opened</dt>
            <dd className="text-ink-800">{dateTime(data.createdAt)}</dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-ink-400">Updated</dt>
            <dd className="text-ink-800">{dateTime(data.updatedAt)}</dd>
          </div>
        </dl>
      </header>

      <Section
        title="Conditions"
        action={
          <button type="button" className="btn-ghost text-xs" onClick={() => forceUnlock.mutate()} disabled={forceUnlock.isPending}>
            Force-unlock all
          </button>
        }
      >
        {data.conditions.length === 0 ? (
          <p className="text-sm text-ink-500">No conditions on this case.</p>
        ) : (
          <ul className="space-y-3">
            {data.conditions.map((c) => (
              <ConditionRow
                key={c.id}
                condition={c}
                busy={forceVerify.isPending || confirmInvalid.isPending || cancelCondition.isPending}
                onForceVerify={() => forceVerify.mutate(c.id)}
                onConfirmInvalid={() => confirmInvalid.mutate(c.id)}
                onCancel={() => cancelCondition.mutate(c.id)}
              />
            ))}
          </ul>
        )}
      </Section>

      {data.adminResolution && (
        <Section title="Active admin resolution">
          <p className="text-sm text-ink-800">
            <span className="font-semibold capitalize">{data.adminResolution.type.replace(/_/g, ' ')}</span>
            {' · '}
            Buyer {money(data.adminResolution.buyerAmount)} / Seller {money(data.adminResolution.sellerAmount)}
          </p>
          <p className="mt-2 whitespace-pre-wrap text-sm text-ink-600">{data.adminResolution.notes}</p>
        </Section>
      )}

      {data.arbitration && (
        <Section title="Arbitration">
          <div className="flex flex-wrap gap-2 text-sm">
            <StatusPill status={data.arbitration.status} />
            <span className="chip bg-ink-100 text-ink-600">{data.arbitration.mode}</span>
            {data.arbitration.provider && (
              <span className="chip bg-ink-100 text-ink-600">{data.arbitration.provider}</span>
            )}
            <span className="text-ink-600">Filing fee {money(data.arbitration.filingFee)}</span>
          </div>
        </Section>
      )}

      <Section title="Issue Tier 2 resolution">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="buyerAmount">
              Buyer amount (NGN)
            </label>
            <input
              id="buyerAmount"
              className="input"
              inputMode="numeric"
              value={buyerAmount}
              placeholder={String(Math.round(escrow / 2))}
              onChange={(e) => setBuyerAmount(e.target.value)}
            />
          </div>
          <div>
            <label className="label" htmlFor="sellerAmount">
              Seller amount (NGN)
            </label>
            <input
              id="sellerAmount"
              className="input"
              inputMode="numeric"
              value={sellerAmount}
              placeholder={String(escrow - Math.round(escrow / 2))}
              onChange={(e) => setSellerAmount(e.target.value)}
            />
          </div>
        </div>
        <div className="mt-3">
          <label className="label" htmlFor="adminNotes">
            Admin notes (min 20 characters)
          </label>
          <textarea
            id="adminNotes"
            className="input min-h-24"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Explain the allocation and any conditions for the parties…"
          />
        </div>
        <button
          type="button"
          className="btn-primary mt-3"
          disabled={issueResolution.isPending || notes.trim().length < 20}
          onClick={() => issueResolution.mutate()}
        >
          {issueResolution.isPending ? 'Issuing…' : 'Issue resolution'}
        </button>
      </Section>

      <Section title="Case actions">
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-secondary" onClick={() => exportCase.mutate()} disabled={exportCase.isPending}>
            Export case file
          </button>
        </div>
        <div className="mt-4 grid gap-2 sm:grid-cols-[1fr_auto]">
          <input
            className="input"
            placeholder="Close reason (min 5 characters)"
            value={closeReason}
            onChange={(e) => setCloseReason(e.target.value)}
          />
          <button
            type="button"
            className="btn-ghost text-alert-600"
            disabled={closeCase.isPending || closeReason.trim().length < 5}
            onClick={() => closeCase.mutate()}
          >
            Close case
          </button>
        </div>
      </Section>

      <SettlementBlock dispute={data} />
    </div>
  );
}

function ConditionRow({
  condition,
  busy,
  onForceVerify,
  onConfirmInvalid,
  onCancel,
}: {
  condition: ConditionDTO;
  busy: boolean;
  onForceVerify: () => void;
  onConfirmInvalid: () => void;
  onCancel: () => void;
}) {
  const actionable = ['pending', 'submitted', 'admin_review', 'pending_prereq'].includes(condition.status);
  return (
    <li className="rounded-xl border border-ink-200 bg-ink-50/60 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium text-ink-900">{condition.task}</p>
          <p className="mt-1 text-xs text-ink-500">
            Owner {condition.ownerRole}
            {condition.trackType ? ` · ${condition.trackType}` : ''}
            {condition.deadline ? ` · due ${dateTime(condition.deadline)}` : ''}
          </p>
        </div>
        <StatusPill status={condition.status} />
      </div>
      {actionable && (
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className="btn-ghost text-xs" disabled={busy} onClick={onForceVerify}>
            Force-verify
          </button>
          <button type="button" className="btn-ghost text-xs" disabled={busy} onClick={onConfirmInvalid}>
            Confirm invalid
          </button>
          <button type="button" className="btn-ghost text-xs text-alert-600" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        </div>
      )}
    </li>
  );
}

function SettlementBlock({ dispute }: { dispute: DisputeDTO }) {
  if (!dispute.settlement) return null;
  const s = dispute.settlement;
  return (
    <Section title="Settlement">
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-ink-500">Buyer net</dt>
          <dd className="font-semibold text-ink-900">{money(s.buyerNet)}</dd>
        </div>
        <div>
          <dt className="text-ink-500">Seller net</dt>
          <dd className="font-semibold text-ink-900">{money(s.sellerNet)}</dd>
        </div>
        <div>
          <dt className="text-ink-500">Route</dt>
          <dd className="text-ink-800">{s.route}</dd>
        </div>
        <div>
          <dt className="text-ink-500">Executed</dt>
          <dd className="text-ink-800">{dateTime(s.executedAt)}</dd>
        </div>
      </dl>
    </Section>
  );
}
