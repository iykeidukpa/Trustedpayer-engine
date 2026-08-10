import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DisputeDTO } from '@trustedpayer/shared';
import clsx from 'clsx';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useToast } from '../components/Toast';
import { Countdown, ErrorNote, Section, Spinner, StatusPill, TierBadge } from '../components/ui';
import { ChatThread } from '../features/ChatThread';
import { Composer } from '../features/Composer';
import { ConditionsPanel } from '../features/ConditionsPanel';
import { EscalateTier2Button, EscalateTier3Button } from '../features/EscalationPanel';
import { EvidencePanel } from '../features/EvidencePanel';
import { ProposalPanel } from '../features/ProposalPanel';
import { AdminResolutionPanel, AwardPanel } from '../features/ResolutionPanel';
import { ReturnPanel } from '../features/ReturnPanel';
import { api, errorMessage } from '../lib/api';
import { dateTime, money } from '../lib/format';
import { useDisputeRoom } from '../lib/realtime';

type Tab = 'thread' | 'resolution' | 'evidence' | 'case';

export function DisputeDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [tab, setTab] = useState<Tab>('thread');
  useDisputeRoom(id);

  const {
    data: dispute,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['dispute', id],
    queryFn: () => api.disputes.get(id!),
    enabled: !!id,
  });

  const {
    data: messages,
    error: messagesError,
    refetch: refetchMessages,
  } = useQuery({
    queryKey: ['messages', id],
    queryFn: () => api.disputes.messages(id!),
    enabled: !!id,
  });

  if (isLoading) return <Spinner label="Loading the case…" />;
  if (error) return <ErrorNote message={errorMessage(error)} onRetry={() => void refetch()} />;
  if (!dispute) return null;

  const tabs: Array<{ id: Tab; label: string; show: boolean }> = [
    { id: 'thread', label: 'Thread', show: true },
    { id: 'resolution', label: 'Resolution', show: true },
    { id: 'evidence', label: 'Evidence', show: dispute.tier === 3 },
    { id: 'case', label: 'Case file', show: true },
  ];

  return (
    <div className="space-y-4">
      <Link to="/disputes" className="inline-flex items-center gap-1 text-xs font-semibold text-ink-500 hover:text-ink-800">
        ← All disputes
      </Link>

      <header className="card p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="truncate text-lg font-semibold text-ink-900">{dispute.reason}</h1>
            <p className="font-mono text-[11px] uppercase tracking-wide text-ink-400">{dispute.ref}</p>
          </div>
          <p className="shrink-0 text-right">
            <span className="block text-lg font-semibold tabular-nums text-ink-900">{money(dispute.amountNgn)}</span>
            <span className="block text-[11px] text-ink-500">{dispute.escrowHeld ? 'held in escrow' : 'released'}</span>
          </p>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <TierBadge tier={dispute.tier} />
          <StatusPill status={dispute.status} />
          {dispute.isFrozen && <span className="chip bg-alert-500/15 text-alert-600">Frozen</span>}
          <span className="chip bg-ink-100 text-ink-600">You are the {dispute.viewerRole}</span>
        </div>

        {dispute.tierExpiry && dispute.status !== 'resolved' && (
          <div className="mt-3 flex items-center justify-between rounded-lg bg-ink-50 px-3 py-2">
            <span className="text-xs text-ink-600">
              {dispute.tier === 1 ? 'Negotiation window closes' : 'Tier deadline'}
            </span>
            <Countdown deadline={dispute.tierExpiry} />
          </div>
        )}
      </header>

      <nav className="flex gap-1 overflow-x-auto rounded-xl bg-ink-100 p-1">
        {tabs
          .filter((t) => t.show)
          .map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={clsx(
                'flex-1 whitespace-nowrap rounded-lg px-3 py-2 text-xs font-semibold transition-colors',
                tab === t.id ? 'bg-white text-ink-900 shadow-sm' : 'text-ink-500 hover:text-ink-700',
              )}
            >
              {t.label}
            </button>
          ))}
      </nav>

      {tab === 'thread' && (
        <div className="space-y-4">
          {/* An empty thread and an unreachable thread must not look the same. */}
          {messagesError && (
            <ErrorNote message={errorMessage(messagesError)} onRetry={() => void refetchMessages()} />
          )}
          <div className="card p-4">
            <ChatThread messages={messages ?? []} dispute={dispute} />
          </div>
          <div className="sticky bottom-20 z-20 rounded-2xl bg-ink-50/95 py-2 backdrop-blur sm:bottom-2">
            <Composer dispute={dispute} />
          </div>
        </div>
      )}

      {tab === 'resolution' && (
        <div className="space-y-4">
          <AdminResolutionPanel dispute={dispute} />
          <AwardPanel dispute={dispute} />
          <ProposalPanel dispute={dispute} />
          <ConditionsPanel dispute={dispute} />
          <ReturnPanel dispute={dispute} />
          <SettlementSummary dispute={dispute} />

          <Section title="Escalation">
            <div className="space-y-2">
              <EscalateTier2Button dispute={dispute} />
              <EscalateTier3Button dispute={dispute} />
              {!dispute.capabilities.canEscalateTier2 && !dispute.capabilities.canEscalateTier3 && (
                <p className="text-sm text-ink-500">
                  {dispute.tier === 3
                    ? 'This case is already with the arbitrator. There is no further tier.'
                    : 'No escalation is available from the current state.'}
                </p>
              )}
            </div>
          </Section>
        </div>
      )}

      {tab === 'evidence' && (
        <div className="space-y-4">
          <ArbitrationStatusCard dispute={dispute} />
          <EvidencePanel dispute={dispute} />
        </div>
      )}

      {tab === 'case' && <CaseFile dispute={dispute} />}
    </div>
  );
}

function ArbitrationStatusCard({ dispute }: { dispute: DisputeDTO }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const arbitration = dispute.arbitration;

  const payFee = useMutation({
    mutationFn: () => api.arbitration.payFee(dispute.id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['dispute', dispute.id] });
      queryClient.invalidateQueries({ queryKey: ['messages', dispute.id] });
      queryClient.invalidateQueries({ queryKey: ['wallet'] });
      toast.success('Filing fee deposited. The evidence window is open.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (!arbitration) return null;

  return (
    <Section title="Arbitration">
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt className="text-xs text-ink-500">Body</dt>
          <dd className="font-medium text-ink-800">{arbitration.providerName}</dd>
        </div>
        <div>
          <dt className="text-xs text-ink-500">Filing fee</dt>
          <dd className="font-medium tabular-nums text-ink-800">{money(arbitration.filingFee)}</dd>
        </div>
        <div>
          <dt className="text-xs text-ink-500">Stage</dt>
          <dd className="font-medium text-ink-800">{arbitration.status.replace(/_/g, ' ')}</dd>
        </div>
        <div>
          <dt className="text-xs text-ink-500">Reference</dt>
          <dd className="font-mono text-xs font-medium text-ink-800">{arbitration.extRef ?? 'not yet transmitted'}</dd>
        </div>
      </dl>

      {!arbitration.depositPaid && dispute.viewerRole === arbitration.initiatedByRole && (
        <div className="mt-4 rounded-xl border border-warn-400/40 bg-warn-400/10 p-3">
          <p className="text-sm font-semibold text-ink-900">Filing fee outstanding</p>
          <p className="mt-1 text-xs text-ink-600">
            The evidence window only opens once the fee is deposited. If it lapses, the Tier 2 decision becomes final.
          </p>
          <button type="button" className="btn-primary mt-3 px-3 py-2 text-xs" disabled={payFee.isPending} onClick={() => payFee.mutate()}>
            Deposit {money(arbitration.filingFee)}
          </button>
        </div>
      )}

      {arbitration.supplementals.length > 0 && (
        <div className="mt-4 space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-ink-500">Arbitrator requests</p>
          {arbitration.supplementals.map((req) => (
            <div key={req.id} className="rounded-xl border border-ink-200 p-3">
              <div className="flex items-start justify-between gap-2">
                <p className="text-sm text-ink-800">{req.prompt}</p>
                <Countdown deadline={req.deadline} />
              </div>
              <p className="mt-1 text-[11px] text-ink-400">
                {req.ref} · for {req.targetRole} · {req.status.replace(/_/g, ' ')}
              </p>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

function SettlementSummary({ dispute }: { dispute: DisputeDTO }) {
  const settlement = dispute.settlement;
  if (!settlement) return null;

  return (
    <Section title="Settlement">
      <table className="w-full text-sm">
        <tbody className="divide-y divide-ink-100">
          <tr>
            <td className="py-2 text-ink-600">Buyer gross</td>
            <td className="py-2 text-right tabular-nums text-ink-800">{money(settlement.buyerGross)}</td>
          </tr>
          <tr>
            <td className="py-2 text-ink-600">Buyer platform fee</td>
            <td className="py-2 text-right tabular-nums text-alert-600">−{money(settlement.buyerFee)}</td>
          </tr>
          <tr>
            <td className="py-2 font-semibold text-ink-800">Buyer net</td>
            <td className="py-2 text-right font-semibold tabular-nums text-ink-900">{money(settlement.buyerNet)}</td>
          </tr>
          <tr>
            <td className="py-2 text-ink-600">Seller gross</td>
            <td className="py-2 text-right tabular-nums text-ink-800">{money(settlement.sellerGross)}</td>
          </tr>
          <tr>
            <td className="py-2 text-ink-600">Seller platform fee</td>
            <td className="py-2 text-right tabular-nums text-alert-600">−{money(settlement.sellerFee)}</td>
          </tr>
          <tr>
            <td className="py-2 font-semibold text-ink-800">Seller net</td>
            <td className="py-2 text-right font-semibold tabular-nums text-ink-900">{money(settlement.sellerNet)}</td>
          </tr>
        </tbody>
      </table>
      <p className="hint">
        Settled {dateTime(settlement.executedAt)} · route: {settlement.route.replace(/_/g, ' ')}
      </p>
    </Section>
  );
}

function CaseFile({ dispute }: { dispute: DisputeDTO }) {
  return (
    <div className="space-y-4">
      <Section title="Dispute">
        <dl className="space-y-3 text-sm">
          <div>
            <dt className="text-xs text-ink-500">Description</dt>
            <dd className="mt-0.5 whitespace-pre-wrap text-ink-800">{dispute.description}</dd>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <dt className="text-xs text-ink-500">Buyer</dt>
              <dd className="text-ink-800">{dispute.buyer.name}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-500">Seller</dt>
              <dd className="text-ink-800">{dispute.seller.name}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-500">Opened</dt>
              <dd className="text-ink-800">{dateTime(dispute.createdAt)}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-500">Settlement state</dt>
              <dd className="text-ink-800">{dispute.settlementStatus.replace(/_/g, ' ').toLowerCase()}</dd>
            </div>
          </div>
        </dl>
      </Section>

      {dispute.liens.length > 0 && (
        <Section title="Liens on your funds">
          <ul className="divide-y divide-ink-100 text-sm">
            {dispute.liens.map((lien) => (
              <li key={lien.id} className="flex items-center justify-between py-2">
                <div>
                  <p className="text-ink-800">{lien.type.replace(/_/g, ' ')}</p>
                  <p className="text-xs text-ink-500">
                    {lien.role} · {lien.status}
                  </p>
                </div>
                <p className="tabular-nums text-ink-800">{money(lien.amount)}</p>
              </li>
            ))}
          </ul>
          <p className="hint">A held lien is locked, not spent. It is released or captured when the case settles.</p>
        </Section>
      )}

      {dispute.proposals.length > 0 && (
        <Section title="Proposal history">
          <ul className="space-y-2 text-sm">
            {dispute.proposals.map((p) => (
              <li key={p.id} className="flex items-start justify-between gap-3 border-b border-ink-100 pb-2 last:border-0">
                <div>
                  <p className="text-ink-800">{p.typeLabel}</p>
                  <p className="text-xs text-ink-500">
                    by {p.proposedByRole} · {dateTime(p.createdAt)}
                    {p.declineReason && ` · declined: ${p.declineReason}`}
                  </p>
                </div>
                <StatusPill status={p.status} />
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}
