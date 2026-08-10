import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DisputeDTO } from '@trustedpayer/shared';
import { useState } from 'react';
import { useToast } from '../components/Toast';
import { Countdown, EmptyState, Modal, Section, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { dateTime, fileSize } from '../lib/format';
import { usePublicConfig } from '../lib/useConfig';

/**
 * The sealed evidence vault.
 *
 * Before transmission each party sees only their own submissions — the server enforces this and the
 * UI states it plainly, because "I can't see theirs" would otherwise read as a bug.
 */
export function EvidencePanel({ dispute }: { dispute: DisputeDTO }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data: cfg } = usePublicConfig();
  const [uploading, setUploading] = useState(false);
  const [transmitting, setTransmitting] = useState(false);

  const { data: evidence, isLoading } = useQuery({
    queryKey: ['evidence', dispute.id],
    queryFn: () => api.arbitration.evidence(dispute.id),
  });

  const arbitration = dispute.arbitration;
  const sealed = arbitration?.sealed ?? true;
  const window = arbitration?.window;

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['evidence', dispute.id] });
    queryClient.invalidateQueries({ queryKey: ['dispute', dispute.id] });
    queryClient.invalidateQueries({ queryKey: ['messages', dispute.id] });
  };

  const upload = useMutation({
    mutationFn: ({ files, category }: { files: File[]; category: string }) =>
      api.arbitration.uploadEvidence(dispute.id, files, category),
    onSuccess: () => {
      refresh();
      setUploading(false);
      toast.success('Evidence sealed into the vault.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const remove = useMutation({
    mutationFn: (evidenceId: string) => api.arbitration.removeEvidence(dispute.id, evidenceId),
    onSuccess: () => {
      refresh();
      toast.info('Evidence withdrawn.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const dossier = useMutation({
    mutationFn: () => api.arbitration.generateDossier(dispute.id),
    onSuccess: (res) => {
      refresh();
      toast.success(`Platform dossier ${res.ref} generated.`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const transmit = useMutation({
    mutationFn: (body: { agency: string; agencyEmail?: string }) => api.arbitration.transmit(dispute.id, body),
    onSuccess: () => {
      refresh();
      setTransmitting(false);
      toast.success('Dossier transmitted. The vault is now unsealed for both parties.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (!arbitration) return null;

  return (
    <Section
      title="Evidence vault"
      action={
        dispute.capabilities.canUploadEvidence && (
          <button type="button" className="btn-primary px-3 py-1.5 text-xs" onClick={() => setUploading(true)}>
            Add evidence
          </button>
        )
      }
    >
      <div className={sealed ? 'rounded-xl bg-ink-900 px-4 py-3 text-white' : 'rounded-xl bg-brand-50 px-4 py-3'}>
        <p className={sealed ? 'text-sm font-semibold' : 'text-sm font-semibold text-brand-900'}>
          {sealed ? 'Vault sealed' : 'Vault unsealed'}
        </p>
        <p className={sealed ? 'mt-0.5 text-xs text-ink-300' : 'mt-0.5 text-xs text-brand-800'}>
          {sealed
            ? 'Each party sees only their own submissions. Nothing is revealed to the other side until the dossier is transmitted.'
            : `Transmitted ${dateTime(arbitration.transmittedAt)}. All submissions are now visible to both parties and the arbitrator.`}
        </p>
      </div>

      {window && sealed && (
        <div className="mt-3 rounded-xl border border-ink-200 p-3 text-xs">
          <div className="flex items-center justify-between gap-3">
            <span className="font-semibold text-ink-700">Response window · {window.respondingRole}</span>
            {window.deadline && !window.expired ? (
              <Countdown deadline={window.deadline} prefix="Closes in" />
            ) : (
              <span className="font-semibold text-ink-500">
                {window.openedAt
                  ? 'Closed'
                  : `Window not started (opens on first submission, then the response SLA runs)`}
              </span>
            )}
          </div>
          <div className="mt-2 flex gap-4 text-ink-500">
            <span>{window.initiatorSubmitted ? '✓' : '○'} {window.initiatorRole} submitted</span>
            <span>{window.respondingSubmitted ? '✓' : '○'} {window.respondingRole} submitted</span>
          </div>
          {!window.transmissionUnlocked && (
            <p className="mt-2 text-ink-500">
              Transmission unlocks once both parties have submitted, or when the response window closes.
            </p>
          )}
        </div>
      )}

      {isLoading && <Spinner />}

      {evidence && evidence.length === 0 && (
        <div className="mt-3">
          <EmptyState
            title={sealed ? 'You have not submitted anything yet' : 'No evidence on file'}
            hint={sealed ? 'What you upload here is visible only to you and the arbitrator until transmission.' : undefined}
          />
        </div>
      )}

      <ul className="mt-3 space-y-2">
        {evidence?.map((item) => (
          <li key={item.id} className="flex items-start justify-between gap-3 rounded-xl border border-ink-200 p-3">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-ink-800">{item.fileName}</p>
              <p className="mt-0.5 text-xs text-ink-500">
                {item.category} · {fileSize(item.size)} · <span className="font-mono">{item.ref}</span>
              </p>
              <p className="mt-0.5 text-[11px] text-ink-400">
                {item.isDossier ? 'Platform-certified record' : `Submitted by ${item.uploaderRole}`} · {dateTime(item.createdAt)}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {item.url && (
                <a href={api.platform.fileUrl(item.id)} target="_blank" rel="noreferrer" className="btn-ghost px-2 py-1 text-xs">
                  Open
                </a>
              )}
              {dispute.capabilities.canDeleteOwnEvidence && !item.isDossier && item.uploaderRole === dispute.viewerRole && (
                <button type="button" className="btn-ghost px-2 py-1 text-xs text-alert-600" onClick={() => remove.mutate(item.id)}>
                  Withdraw
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>

      <div className="mt-4 flex flex-wrap gap-2">
        {dispute.capabilities.canGenerateDossier && (
          <button type="button" className="btn-secondary px-3 py-2 text-xs" disabled={dossier.isPending} onClick={() => dossier.mutate()}>
            Generate platform dossier
          </button>
        )}
        {dispute.capabilities.canTransmitDossier && (
          <button type="button" className="btn-primary px-3 py-2 text-xs" onClick={() => setTransmitting(true)}>
            Compile &amp; transmit to arbitrator
          </button>
        )}
      </div>
      {dispute.capabilities.canGenerateDossier && (
        <p className="hint">
          The dossier is a certified platform record of the case. It is not party evidence and does not satisfy the transmission gate.
        </p>
      )}

      <Modal open={uploading} onClose={() => setUploading(false)} title="Add evidence" description="Sealed until transmission.">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            const files = form.getAll('files').filter((f): f is File => f instanceof File && f.size > 0);
            if (files.length === 0) return;
            upload.mutate({ files, category: String(form.get('category')) });
          }}
          className="space-y-3"
        >
          <div>
            <label className="label" htmlFor="evidence-category">
              Category
            </label>
            <select id="evidence-category" name="category" className="input" defaultValue="Other">
              {(cfg?.evidenceCategories ?? []).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="evidence-files">
              Files
            </label>
            <input id="evidence-files" name="files" type="file" multiple required className="input" />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={() => setUploading(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-primary" disabled={upload.isPending}>
              {upload.isPending ? 'Uploading…' : 'Seal into vault'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={transmitting}
        onClose={() => setTransmitting(false)}
        title="Transmit the dossier"
        description="This unseals every submission to both parties and hands the case to the arbitrator. It cannot be undone."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            transmit.mutate({
              agency: String(form.get('agency')),
              agencyEmail: String(form.get('agencyEmail') || '') || undefined,
            });
          }}
          className="space-y-3"
        >
          <div>
            <label className="label" htmlFor="agency">
              Arbitration body
            </label>
            <input id="agency" name="agency" className="input" required minLength={2} defaultValue={arbitration.providerName} />
          </div>
          <div>
            <label className="label" htmlFor="agencyEmail">
              Contact email <span className="font-normal text-ink-400">(optional)</span>
            </label>
            <input id="agencyEmail" name="agencyEmail" type="email" className="input" />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={() => setTransmitting(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-primary" disabled={transmit.isPending}>
              Transmit
            </button>
          </div>
        </form>
      </Modal>
    </Section>
  );
}
