import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { DisputeDTO } from '@trustedpayer/shared';
import { useState } from 'react';
import { useToast } from '../components/Toast';
import { Countdown, Modal, MoneySplit, Section } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { dateTime, money } from '../lib/format';

/** The admin's Tier 2 determination, and the party's response to it. */
export function AdminResolutionPanel({ dispute }: { dispute: DisputeDTO }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [reviewing, setReviewing] = useState(false);
  const resolution = dispute.adminResolution;

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['dispute', dispute.id] });
    queryClient.invalidateQueries({ queryKey: ['messages', dispute.id] });
  };

  const accept = useMutation({
    mutationFn: () => api.disputes.acceptResolution(dispute.id, resolution!.id),
    onSuccess: () => {
      refresh();
      toast.success('Resolution accepted.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const review = useMutation({
    mutationFn: (reason: string) => api.disputes.requestResolutionReview(dispute.id, reason),
    onSuccess: () => {
      refresh();
      setReviewing(false);
      toast.info('Review requested. An admin will look at this again.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (!resolution) return null;

  const iAccepted = dispute.viewerRole === 'buyer' ? resolution.acceptedByBuyer : resolution.acceptedBySeller;

  return (
    <Section title="Admin resolution">
      <div className="rounded-xl border-l-4 border-warn-500 bg-warn-400/5 p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-ink-900">{resolution.type.replace(/_/g, ' ')}</p>
            <p className="text-xs text-ink-500">
              Issued by {resolution.issuedByName} · {dateTime(resolution.issuedAt)}
            </p>
          </div>
          {resolution.responseDeadline && !iAccepted && <Countdown deadline={resolution.responseDeadline} prefix="Respond by" />}
        </div>

        <div className="mt-3">
          <MoneySplit buyer={resolution.buyerAmount} seller={resolution.sellerAmount} escrow={dispute.amountNgn} />
          <div className="mt-2 flex justify-between text-xs text-ink-600">
            <span>Buyer {money(resolution.buyerAmount)}</span>
            <span>Seller {money(resolution.sellerAmount)}</span>
          </div>
        </div>

        <p className="mt-3 whitespace-pre-wrap text-sm text-ink-700">{resolution.notes}</p>

        {resolution.conditionText && (
          <div className="mt-3 rounded-lg bg-white px-3 py-2">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-500">Condition</p>
            <p className="mt-0.5 text-sm text-ink-700">{resolution.conditionText}</p>
          </div>
        )}

        {resolution.feeAllocations.length > 0 && (
          <div className="mt-3 rounded-lg bg-white px-3 py-2 text-xs">
            <p className="mb-1 font-semibold uppercase tracking-wide text-ink-500">Fee allocation</p>
            {resolution.feeAllocations.map((fee) => (
              <div key={fee.lienType} className="flex justify-between text-ink-600">
                <span>{fee.lienType.replace(/_/g, ' ')}</span>
                <span className="tabular-nums">
                  buyer {money(fee.buyerBears)} · seller {money(fee.sellerBears)}
                </span>
              </div>
            ))}
          </div>
        )}

        {resolution.immediate && (
          <p className="mt-3 rounded-lg bg-ink-900 px-3 py-2 text-xs text-white">
            Final adjudication — every condition had already been met, so this took effect immediately without an acceptance window.
          </p>
        )}

        <div className="mt-3 flex items-center gap-3 text-xs">
          <span className={resolution.acceptedByBuyer ? 'font-semibold text-brand-700' : 'text-ink-400'}>
            {resolution.acceptedByBuyer ? '✓' : '○'} Buyer accepted
          </span>
          <span className={resolution.acceptedBySeller ? 'font-semibold text-brand-700' : 'text-ink-400'}>
            {resolution.acceptedBySeller ? '✓' : '○'} Seller accepted
          </span>
        </div>

        {dispute.capabilities.canAcceptResolution && !iAccepted && (
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <button type="button" className="btn-primary flex-1 py-2 text-xs" disabled={accept.isPending} onClick={() => accept.mutate()}>
              Accept resolution
            </button>
            <button type="button" className="btn-secondary flex-1 py-2 text-xs" onClick={() => setReviewing(true)}>
              Request a review
            </button>
          </div>
        )}

        {!iAccepted && resolution.responseDeadline && (
          <p className="hint">
            If neither party responds before the deadline, this resolution is enforced automatically.
          </p>
        )}
      </div>

      <Modal
        open={reviewing}
        onClose={() => setReviewing(false)}
        title="Request a review"
        description="Explain what the admin appears to have missed. This does not pause the deadline."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            review.mutate(String(new FormData(e.currentTarget).get('reason')));
          }}
          className="space-y-3"
        >
          <textarea name="reason" className="input min-h-32" required minLength={10} maxLength={2000} />
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={() => setReviewing(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-primary" disabled={review.isPending}>
              Send request
            </button>
          </div>
        </form>
      </Modal>
    </Section>
  );
}

/** The Tier 3 award: the binding outcome and, where applicable, its conditions. */
export function AwardPanel({ dispute }: { dispute: DisputeDTO }) {
  const award = dispute.arbitration?.award;
  if (!award) return null;

  return (
    <Section title="Arbitration award">
      <div className="rounded-xl border-l-4 border-ink-900 bg-ink-50 p-4">
        <p className="text-xs font-semibold uppercase tracking-wide text-ink-500">
          Binding ruling · {dateTime(award.deliveredAt)}
        </p>

        <div className="mt-3">
          <MoneySplit buyer={award.buyerAmount} seller={award.sellerAmount} escrow={dispute.amountNgn} />
          <div className="mt-2 flex justify-between text-xs text-ink-600">
            <span>Buyer {money(award.buyerAmount)}</span>
            <span>Seller {money(award.sellerAmount)}</span>
          </div>
        </div>

        <p className="mt-3 whitespace-pre-wrap text-sm text-ink-700">{award.rationale}</p>

        <div className="mt-3 rounded-lg bg-white px-3 py-2 text-xs text-ink-600">
          <div className="flex justify-between">
            <span>Filing fee borne by buyer</span>
            <span className="tabular-nums">{money(award.feeBearerBuyer)}</span>
          </div>
          <div className="flex justify-between">
            <span>Filing fee borne by seller</span>
            <span className="tabular-nums">{money(award.feeBearerSeller)}</span>
          </div>
        </div>

        {award.fallbackType !== 'none' && (
          <p className="mt-3 rounded-lg bg-alert-500/10 px-3 py-2 text-xs text-alert-600">
            If the conditions attached to this award are not met, the default ruling applies
            {award.defiancePenalty > 0 && ` with a ${money(award.defiancePenalty)} defiance penalty`}.
          </p>
        )}

        {award.rulingFile && (
          <a
            href={api.platform.fileUrl(award.rulingFile.id)}
            target="_blank"
            rel="noreferrer"
            className="btn-secondary mt-3 px-3 py-1.5 text-xs"
          >
            Download the signed ruling
          </a>
        )}
      </div>
    </Section>
  );
}
