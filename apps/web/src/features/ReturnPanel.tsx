import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { DisputeDTO } from '@trustedpayer/shared';
import { useState } from 'react';
import { useToast } from '../components/Toast';
import { Countdown, Modal, Section, StatusPill } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { dateTime } from '../lib/format';
import { usePublicConfig } from '../lib/useConfig';

/** Return logistics: dispatch, confirmation, rejection with evidence, and the seller's waiver. */
export function ReturnPanel({ dispute }: { dispute: DisputeDTO }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data: cfg } = usePublicConfig();
  const [dispatching, setDispatching] = useState(false);
  const [rejecting, setRejecting] = useState(false);

  const track = dispute.returnTrack;

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['dispute', dispute.id] });
    queryClient.invalidateQueries({ queryKey: ['messages', dispute.id] });
  };

  const submitTracking = useMutation({
    mutationFn: (body: { courier: string; trackingNumber: string }) => api.disputes.submitReturnTracking(dispute.id, body),
    onSuccess: () => {
      refresh();
      setDispatching(false);
      toast.success('Tracking submitted. The seller has been notified.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const confirm = useMutation({
    mutationFn: () => api.disputes.confirmReturn(dispute.id),
    onSuccess: () => {
      refresh();
      toast.success('Receipt confirmed.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const reject = useMutation({
    mutationFn: (body: { category: string; notes: string }) => api.disputes.rejectReturn(dispute.id, body),
    onSuccess: () => {
      refresh();
      setRejecting(false);
      toast.info('Return rejected. The case moves to admin review.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const waive = useMutation({
    mutationFn: () => api.disputes.waiveReturn(dispute.id),
    onSuccess: () => {
      refresh();
      toast.success('Return requirement waived.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (!track) return null;

  return (
    <Section title="Return logistics">
      <div className="flex items-center justify-between gap-3">
        <StatusPill status={track.status}>{track.status.replace(/_/g, ' ')}</StatusPill>
        {track.sellerConfirmDeadline && track.status === 'return_in_transit' && (
          <Countdown deadline={track.sellerConfirmDeadline} prefix="Seller must confirm in" />
        )}
      </div>

      {track.courier && (
        <dl className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-ink-50 px-3 py-2 text-xs">
          <div>
            <dt className="text-ink-500">Courier</dt>
            <dd className="font-medium text-ink-800">{track.courier}</dd>
          </div>
          <div>
            <dt className="text-ink-500">Tracking</dt>
            <dd className="font-mono font-medium text-ink-800">{track.trackingNumber}</dd>
          </div>
          {track.dispatchedAt && (
            <div className="col-span-2">
              <dt className="text-ink-500">Dispatched</dt>
              <dd className="font-medium text-ink-800">{dateTime(track.dispatchedAt)}</dd>
            </div>
          )}
        </dl>
      )}

      {track.rejectionCategory && (
        <div className="mt-3 rounded-lg bg-alert-500/10 px-3 py-2 text-xs text-alert-600">
          <p className="font-semibold">Return rejected: {track.rejectionCategory.replace(/_/g, ' ').toLowerCase()}</p>
          {track.rejectionNotes && <p className="mt-1">{track.rejectionNotes}</p>}
        </div>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        {dispute.capabilities.canSubmitReturnTracking && (
          <button type="button" className="btn-primary px-3 py-2 text-xs" onClick={() => setDispatching(true)}>
            {track.attempts > 0 ? 'Resubmit tracking' : 'Submit tracking'}
          </button>
        )}
        {dispute.capabilities.canConfirmReturn && (
          <>
            <button type="button" className="btn-primary px-3 py-2 text-xs" disabled={confirm.isPending} onClick={() => confirm.mutate()}>
              Confirm receipt
            </button>
            <button type="button" className="btn-secondary px-3 py-2 text-xs" onClick={() => setRejecting(true)}>
              Reject return
            </button>
          </>
        )}
        {dispute.viewerRole === 'seller' && track.status === 'awaiting_buyer_dispatch' && (
          <button type="button" className="btn-ghost px-3 py-2 text-xs" disabled={waive.isPending} onClick={() => waive.mutate()}>
            Waive the return
          </button>
        )}
      </div>

      <Modal open={dispatching} onClose={() => setDispatching(false)} title="Submit return tracking">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            submitTracking.mutate({ courier: String(form.get('courier')), trackingNumber: String(form.get('trackingNumber')) });
          }}
          className="space-y-3"
        >
          <div>
            <label className="label" htmlFor="courier">
              Courier
            </label>
            <input id="courier" name="courier" className="input" required minLength={2} placeholder="e.g. GIG Logistics" />
          </div>
          <div>
            <label className="label" htmlFor="trackingNumber">
              Tracking number
            </label>
            <input id="trackingNumber" name="trackingNumber" className="input" required minLength={3} />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={() => setDispatching(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-primary" disabled={submitTracking.isPending}>
              Submit
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={rejecting}
        onClose={() => setRejecting(false)}
        title="Reject the return"
        description="This is a serious step: the case goes to admin review with your evidence attached."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            reject.mutate({ category: String(form.get('category')), notes: String(form.get('notes')) });
          }}
          className="space-y-3"
        >
          <div>
            <label className="label" htmlFor="return-category">
              What happened?
            </label>
            <select id="return-category" name="category" className="input" required defaultValue="">
              <option value="" disabled>
                Select…
              </option>
              {(cfg?.returnRejectionCategories ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="return-notes">
              Details
            </label>
            <textarea id="return-notes" name="notes" className="input min-h-28" required minLength={10} maxLength={2000} />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={() => setRejecting(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-danger" disabled={reject.isPending}>
              Reject return
            </button>
          </div>
        </form>
      </Modal>
    </Section>
  );
}
