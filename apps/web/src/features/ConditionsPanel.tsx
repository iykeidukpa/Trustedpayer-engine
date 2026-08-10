import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ConditionDTO, DisputeDTO } from '@trustedpayer/shared';
import clsx from 'clsx';
import { useRef, useState } from 'react';
import { useToast } from '../components/Toast';
import { Countdown, Modal, Section, StatusPill } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { fileSize } from '../lib/format';

/**
 * Conditions are the engine's unit of obligation: each has an owner, a verifier, a deadline and a
 * dependency. A locked condition shows *why* it is locked rather than simply being greyed out.
 */
export function ConditionsPanel({ dispute }: { dispute: DisputeDTO }) {
  const live = dispute.conditions.filter((c) => !['void', 'cancelled'].includes(c.status));
  if (live.length === 0) return null;

  const outstanding = live.filter((c) => !['verified', 'waived'].includes(c.status)).length;

  return (
    <Section title={`Conditions (${live.length - outstanding}/${live.length} met)`}>
      <ol className="space-y-3">
        {live.map((condition, index) => (
          <ConditionRow key={condition.id} condition={condition} dispute={dispute} index={index} />
        ))}
      </ol>
      {outstanding > 0 && (
        <p className="mt-3 rounded-lg bg-ink-50 px-3 py-2 text-xs text-ink-500">
          Escrow is released only once every condition is verified.
        </p>
      )}
    </Section>
  );
}

function ConditionRow({ condition, dispute, index }: { condition: ConditionDTO; dispute: DisputeDTO; index: number }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [note, setNote] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const isOwner = condition.ownerRole === dispute.viewerRole;
  const isVerifier = condition.verifierRole === dispute.viewerRole;
  const locked = condition.status === 'pending_prereq';
  const blocker = condition.dependsOnId ? dispute.conditions.find((c) => c.id === condition.dependsOnId) : null;

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['dispute', dispute.id] });
    queryClient.invalidateQueries({ queryKey: ['messages', dispute.id] });
  };

  const submitProof = useMutation({
    mutationFn: () => api.disputes.submitProofFiles(dispute.id, condition.id, files, note.trim() || undefined),
    onSuccess: () => {
      setFiles([]);
      setNote('');
      setExpanded(false);
      refresh();
      toast.success('Proof submitted for verification.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const verify = useMutation({
    mutationFn: () => api.disputes.verifyCondition(dispute.id, condition.id),
    onSuccess: () => {
      refresh();
      toast.success('Condition verified.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const reject = useMutation({
    mutationFn: (reason: string) => api.disputes.rejectCondition(dispute.id, condition.id, reason),
    onSuccess: (res) => {
      refresh();
      setRejecting(false);
      toast.info(
        res.escalated
          ? 'Rejection limit reached — this condition now goes to binding admin review.'
          : 'Rejection recorded. The other party can resubmit.',
      );
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return (
    <li className={clsx('rounded-xl border p-4', locked ? 'border-dashed border-ink-200 bg-ink-50' : 'border-ink-200')}>
      <div className="flex items-start gap-3">
        <span
          className={clsx(
            'mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-bold',
            condition.status === 'verified' || condition.status === 'waived'
              ? 'bg-brand-600 text-white'
              : locked
                ? 'bg-ink-200 text-ink-500'
                : 'bg-ink-900 text-white',
          )}
        >
          {condition.status === 'verified' || condition.status === 'waived' ? '✓' : index + 1}
        </span>

        <div className="min-w-0 flex-1">
          <p className={clsx('text-sm text-ink-800', locked && 'text-ink-500')}>{condition.task}</p>

          <div className="mt-2 flex flex-wrap items-center gap-2">
            <StatusPill status={condition.status} />
            <span className="chip bg-ink-100 text-ink-600">
              {isOwner ? 'Your obligation' : `${condition.ownerRole} to complete`}
            </span>
            {condition.deadline && !['verified', 'waived'].includes(condition.status) && (
              <Countdown deadline={condition.deadline} prefix="Due in" />
            )}
            {condition.rejectionCount > 0 && (
              <span className="chip bg-alert-500/10 text-alert-600">{condition.rejectionCount} rejection(s)</span>
            )}
          </div>

          {locked && blocker && (
            <p className="mt-2 text-xs text-ink-500">Unlocks when step {dispute.conditions.indexOf(blocker) + 1} is verified.</p>
          )}

          {condition.status === 'admin_review' && (
            <p className="mt-2 rounded-lg bg-alert-500/10 px-3 py-2 text-xs text-alert-600">
              The rejection limit was reached. An admin will decide this condition; their decision is binding.
            </p>
          )}

          {condition.proofs.length > 0 && (
            <ul className="mt-3 space-y-2">
              {condition.proofs.map((proof) => (
                <li key={proof.id} className="rounded-lg bg-ink-50 px-3 py-2">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                    Proof from {proof.submittedByRole}
                    {proof.rejectedAt && ' · rejected'}
                  </p>
                  {proof.note && <p className="mt-1 text-sm text-ink-700">{proof.note}</p>}
                  {proof.rejectionReason && <p className="mt-1 text-xs text-alert-600">Reason: {proof.rejectionReason}</p>}
                  {proof.files.map((file) => (
                    <a
                      key={file.id}
                      href={api.platform.fileUrl(file.id)}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-1 flex items-center gap-2 text-xs font-medium text-brand-700 hover:underline"
                    >
                      {file.fileName} <span className="text-ink-400">{fileSize(file.size)}</span>
                    </a>
                  ))}
                </li>
              ))}
            </ul>
          )}

          {/* Owner: submit or resubmit proof */}
          {isOwner && ['pending', 'rejected'].includes(condition.status) && (
            <div className="mt-3">
              {!expanded ? (
                <button type="button" className="btn-primary px-3 py-1.5 text-xs" onClick={() => setExpanded(true)}>
                  {condition.status === 'rejected' ? 'Resubmit proof' : 'Submit proof'}
                </button>
              ) : (
                <div className="space-y-2 rounded-lg border border-ink-200 p-3">
                  <textarea
                    className="input min-h-20 text-sm"
                    placeholder="Describe what you did and how it satisfies the condition."
                    value={note}
                    maxLength={2000}
                    onChange={(e) => setNote(e.target.value)}
                  />
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    className="block w-full text-xs text-ink-600 file:mr-3 file:rounded-lg file:border-0 file:bg-ink-100 file:px-3 file:py-1.5 file:text-xs file:font-semibold"
                    onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
                  />
                  <div className="flex justify-end gap-2">
                    <button type="button" className="btn-ghost px-3 py-1.5 text-xs" onClick={() => setExpanded(false)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn-primary px-3 py-1.5 text-xs"
                      disabled={submitProof.isPending || (files.length === 0 && !note.trim())}
                      onClick={() => submitProof.mutate()}
                    >
                      Submit
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Verifier: accept or reject the submitted proof */}
          {isVerifier && condition.status === 'submitted' && (
            <div className="mt-3 flex gap-2">
              <button type="button" className="btn-primary px-3 py-1.5 text-xs" disabled={verify.isPending} onClick={() => verify.mutate()}>
                Verify
              </button>
              <button type="button" className="btn-secondary px-3 py-1.5 text-xs" onClick={() => setRejecting(true)}>
                Reject
              </button>
            </div>
          )}
        </div>
      </div>

      <Modal
        open={rejecting}
        onClose={() => setRejecting(false)}
        title="Reject this proof"
        description="Be specific: the other party has a limited number of attempts before an admin decides."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            reject.mutate(String(new FormData(e.currentTarget).get('reason')));
          }}
          className="space-y-3"
        >
          <textarea name="reason" className="input min-h-28" required minLength={10} maxLength={2000} placeholder="What is missing or wrong?" />
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={() => setRejecting(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-danger" disabled={reject.isPending}>
              Reject proof
            </button>
          </div>
        </form>
      </Modal>
    </li>
  );
}
