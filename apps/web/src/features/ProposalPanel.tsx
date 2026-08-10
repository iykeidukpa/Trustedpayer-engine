import { useMutation, useQueryClient } from '@tanstack/react-query';
import { calcSplit, type DisputeDTO, type ProposalDTO, type ResolutionType } from '@trustedpayer/shared';
import { useMemo, useState } from 'react';
import { useToast } from '../components/Toast';
import { Countdown, Modal, MoneySplit, Section } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { money } from '../lib/format';
import { usePublicConfig } from '../lib/useConfig';

export function ProposalPanel({ dispute }: { dispute: DisputeDTO }) {
  const [composing, setComposing] = useState(false);
  const live = dispute.proposals.filter((p) => p.status === 'pending');
  const quota = dispute.viewerRole !== 'admin' ? dispute.proposalQuota?.[dispute.viewerRole] : undefined;

  return (
    <Section
      title="Proposals"
      action={
        dispute.capabilities.canPropose && (
          <button type="button" className="btn-primary px-3 py-1.5 text-xs" onClick={() => setComposing(true)}>
            New proposal
          </button>
        )
      }
    >
      {quota?.enabled && (
        <p className="mb-3 text-xs text-ink-500">
          You have used {quota.used} of {quota.max} proposals on this case.
          {quota.used >= quota.max && ' Your quota is exhausted — escalation is the remaining route.'}
        </p>
      )}

      {live.length === 0 ? (
        <p className="text-sm text-ink-500">
          No proposal is on the table. {dispute.capabilities.canPropose ? 'Table one to move the case forward.' : ''}
        </p>
      ) : (
        <ul className="space-y-3">
          {live.map((proposal) => (
            <ProposalCard key={proposal.id} proposal={proposal} dispute={dispute} />
          ))}
        </ul>
      )}

      <ComposeProposalModal open={composing} onClose={() => setComposing(false)} dispute={dispute} />
    </Section>
  );
}

function ProposalCard({ proposal, dispute }: { proposal: ProposalDTO; dispute: DisputeDTO }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [declining, setDeclining] = useState(false);
  const { data: cfg } = usePublicConfig();

  const mine = proposal.proposedByRole === dispute.viewerRole;
  const iAccepted = dispute.viewerRole === 'buyer' ? proposal.acceptedByBuyer : proposal.acceptedBySeller;
  const theyAccepted = dispute.viewerRole === 'buyer' ? proposal.acceptedBySeller : proposal.acceptedByBuyer;

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['dispute', dispute.id] });
    queryClient.invalidateQueries({ queryKey: ['messages', dispute.id] });
  };

  const accept = useMutation({
    mutationFn: () => api.disputes.acceptProposal(dispute.id, proposal.id),
    onSuccess: (res) => {
      refresh();
      toast.success(res.bothAccepted ? 'Both parties have accepted. The resolution is now in force.' : 'Acceptance recorded.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const decline = useMutation({
    mutationFn: (body: { category: string; notes?: string }) => api.disputes.declineProposal(dispute.id, proposal.id, body),
    onSuccess: () => {
      refresh();
      setDeclining(false);
      toast.info('Proposal declined.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return (
    <li className="rounded-xl border border-ink-200 p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-semibold text-ink-900">{proposal.typeLabel}</p>
          <p className="text-xs text-ink-500">
            Proposed by {mine ? 'you' : proposal.proposedByRole}
            {proposal.track === 'work' && ' · work track'}
          </p>
        </div>
        {proposal.consentDeadline && <Countdown deadline={proposal.consentDeadline} prefix="Consent" />}
      </div>

      <div className="mt-3 space-y-2">
        <MoneySplit buyer={proposal.buyerAmount} seller={proposal.sellerAmount} escrow={dispute.amountNgn} />
        <div className="flex justify-between text-xs text-ink-600">
          <span>Buyer receives {money(proposal.buyerAmount)}</span>
          <span>Seller receives {money(proposal.sellerAmount)}</span>
        </div>
      </div>

      {proposal.conditionText && (
        <div className="mt-3 rounded-lg bg-ink-50 px-3 py-2">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-500">Condition</p>
          <p className="mt-0.5 text-sm text-ink-700">{proposal.conditionText}</p>
          {proposal.turnaroundHours && <p className="hint">Turnaround: {proposal.turnaroundHours} hours</p>}
        </div>
      )}

      {proposal.notes && <p className="mt-3 whitespace-pre-wrap text-sm text-ink-600">{proposal.notes}</p>}

      <div className="mt-3 flex items-center gap-3 text-xs">
        <span className={proposal.acceptedByBuyer ? 'font-semibold text-brand-700' : 'text-ink-400'}>
          {proposal.acceptedByBuyer ? '✓' : '○'} Buyer
        </span>
        <span className={proposal.acceptedBySeller ? 'font-semibold text-brand-700' : 'text-ink-400'}>
          {proposal.acceptedBySeller ? '✓' : '○'} Seller
        </span>
      </div>

      {dispute.viewerRole !== 'admin' && !iAccepted && dispute.capabilities.canPropose && (
        <div className="mt-4 flex gap-2">
          <button type="button" className="btn-primary flex-1 py-2 text-xs" disabled={accept.isPending} onClick={() => accept.mutate()}>
            {theyAccepted ? 'Accept & settle' : 'Accept'}
          </button>
          {!mine && (
            <button type="button" className="btn-secondary flex-1 py-2 text-xs" onClick={() => setDeclining(true)}>
              Decline
            </button>
          )}
        </div>
      )}

      {iAccepted && !theyAccepted && (
        <p className="mt-3 rounded-lg bg-brand-50 px-3 py-2 text-xs text-brand-800">
          You have accepted. Waiting on the other party — if they do not respond before the deadline, the terms take effect
          automatically.
        </p>
      )}

      <Modal
        open={declining}
        onClose={() => setDeclining(false)}
        title="Decline this proposal"
        description="Tell the other party why, so the next offer can address it."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            decline.mutate({ category: String(form.get('category')), notes: String(form.get('notes') || '') || undefined });
          }}
          className="space-y-3"
        >
          <div>
            <label className="label" htmlFor="decline-category">
              Reason
            </label>
            <select id="decline-category" name="category" className="input" required defaultValue="">
              <option value="" disabled>
                Select a reason…
              </option>
              {(cfg?.declineReasons ?? []).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="decline-notes">
              Notes <span className="font-normal text-ink-400">(optional)</span>
            </label>
            <textarea id="decline-notes" name="notes" className="input min-h-24" maxLength={1000} />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={() => setDeclining(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-danger" disabled={decline.isPending}>
              Decline proposal
            </button>
          </div>
        </form>
      </Modal>
    </li>
  );
}

function ComposeProposalModal({ open, onClose, dispute }: { open: boolean; onClose: () => void; dispute: DisputeDTO }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data: cfg } = usePublicConfig();

  const [type, setType] = useState<ResolutionType>('discount_refund');
  const [buyerAmount, setBuyerAmount] = useState(0);
  const [conditionText, setConditionText] = useState('');
  const [turnaround, setTurnaround] = useState(72);
  const [notes, setNotes] = useState('');

  const definition = useMemo(() => cfg?.resolutionTypes.find((t) => t.id === type), [cfg, type]);
  const sellerAmount = dispute.amountNgn - buyerAmount;

  // Selecting a type seeds the canonical default split; the slider then fine-tunes it.
  const applyType = (next: ResolutionType) => {
    setType(next);
    setBuyerAmount(calcSplit(next, dispute.amountNgn).buyerReceives);
  };

  const create = useMutation({
    mutationFn: () =>
      api.disputes.createProposal(dispute.id, {
        type,
        buyerAmount,
        sellerAmount,
        conditionText: definition?.hasConditions ? conditionText.trim() || null : null,
        turnaroundHours: definition?.hasConditions ? turnaround : null,
        notes: notes.trim() || null,
        version: dispute.version,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['dispute', dispute.id] });
      queryClient.invalidateQueries({ queryKey: ['messages', dispute.id] });
      toast.success('Proposal sent.');
      onClose();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return (
    <Modal open={open} onClose={onClose} title="Table a proposal" description="Both parties must accept before it takes effect.">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
        className="space-y-4"
      >
        <div>
          <span className="label">Resolution type</span>
          <div className="grid gap-2 sm:grid-cols-2">
            {(cfg?.resolutionTypes ?? []).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => applyType(t.id as ResolutionType)}
                className={
                  type === t.id
                    ? 'rounded-xl border-2 border-brand-600 bg-brand-50 p-3 text-left'
                    : 'rounded-xl border border-ink-200 p-3 text-left hover:bg-ink-50'
                }
              >
                <span className="block text-sm font-semibold text-ink-900">{t.label}</span>
                <span className="mt-0.5 block text-xs text-ink-500">{t.description}</span>
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="label" htmlFor="allocation">
            Allocation of the {money(dispute.amountNgn)} escrow
          </label>
          <input
            id="allocation"
            type="range"
            min={0}
            max={dispute.amountNgn}
            step={500}
            value={buyerAmount}
            onChange={(e) => setBuyerAmount(Number(e.target.value))}
            className="w-full accent-brand-600"
          />
          <div className="mt-2 grid grid-cols-2 gap-3">
            <label className="text-xs text-ink-600">
              Buyer receives
              <input
                type="number"
                className="input mt-1"
                min={0}
                max={dispute.amountNgn}
                value={buyerAmount}
                onChange={(e) => setBuyerAmount(Math.min(dispute.amountNgn, Math.max(0, Number(e.target.value))))}
              />
            </label>
            <label className="text-xs text-ink-600">
              Seller receives
              <input type="number" className="input mt-1 bg-ink-50" value={sellerAmount} readOnly />
            </label>
          </div>
        </div>

        {definition?.hasConditions && (
          <>
            <div>
              <label className="label" htmlFor="condition">
                What must be done?
              </label>
              <textarea
                id="condition"
                className="input min-h-24"
                maxLength={2000}
                value={conditionText}
                onChange={(e) => setConditionText(e.target.value)}
                placeholder="e.g. Re-cut the shoulders to the submitted measurements and redo the sleeve embroidery."
              />
            </div>
            <div>
              <label className="label" htmlFor="turnaround">
                Turnaround (hours)
              </label>
              <input
                id="turnaround"
                type="number"
                className="input"
                min={1}
                max={8760}
                value={turnaround}
                onChange={(e) => setTurnaround(Number(e.target.value))}
              />
              <p className="hint">A deadline starts the moment both parties accept.</p>
            </div>
          </>
        )}

        <div>
          <label className="label" htmlFor="notes">
            Notes <span className="font-normal text-ink-400">(optional)</span>
          </label>
          <textarea id="notes" className="input min-h-20" maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>

        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={create.isPending}>
            {create.isPending ? 'Sending…' : 'Send proposal'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
