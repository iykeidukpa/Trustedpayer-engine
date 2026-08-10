import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DisputeDTO } from '@trustedpayer/shared';
import { useState } from 'react';
import { useToast } from '../components/Toast';
import { Modal } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { money } from '../lib/format';
import { configNumber, usePublicConfig } from '../lib/useConfig';

/** Tier 1 → Tier 2 escalation. The cost is stated before the button, never after. */
export function EscalateTier2Button({ dispute }: { dispute: DisputeDTO }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data: cfg } = usePublicConfig();
  const [open, setOpen] = useState(false);

  const escalate = useMutation({
    mutationFn: (body: { reason?: string; notes?: string }) => api.disputes.escalateToTier2(dispute.id, body),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['dispute', dispute.id] });
      queryClient.invalidateQueries({ queryKey: ['messages', dispute.id] });
      queryClient.invalidateQueries({ queryKey: ['wallet'] });
      setOpen(false);
      toast.success('Escalated. An admin will review the case file.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (!dispute.capabilities.canEscalateTier2) return null;

  const early = !!dispute.tierExpiry && new Date(dispute.tierExpiry).getTime() > Date.now();
  const escalationFee = Math.round(dispute.amountNgn * (configNumber(cfg, 'escalationFeePercent', 0.6) / 100));
  const tier2Fee = Math.max(
    configNumber(cfg, 'tier2FeeMinNGN', 2500),
    Math.round(dispute.amountNgn * (configNumber(cfg, 'tier2FeePercent', 2.5) / 100)),
  );

  return (
    <>
      <button type="button" className="btn-secondary w-full" onClick={() => setOpen(true)}>
        Escalate to admin review
      </button>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Escalate to Tier 2"
        description="An admin reviews the full case file and issues a binding resolution."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            escalate.mutate({ reason: String(form.get('reason') || '') || undefined, notes: String(form.get('notes') || '') || undefined });
          }}
          className="space-y-3"
        >
          <div className="rounded-xl border border-warn-400/40 bg-warn-400/10 px-4 py-3 text-sm">
            <p className="font-semibold text-ink-900">What this costs</p>
            <ul className="mt-2 space-y-1 text-ink-700">
              {early && (
                <li className="flex justify-between">
                  <span>Early escalation fee</span>
                  <span className="font-semibold tabular-nums">{money(escalationFee)}</span>
                </li>
              )}
              <li className="flex justify-between">
                <span>Tier 2 review fee (held as a lien)</span>
                <span className="font-semibold tabular-nums">{money(tier2Fee)}</span>
              </li>
            </ul>
            <p className="mt-2 text-xs text-ink-600">
              The review fee is locked, not spent. Where the admin finds you were not at fault it is returned in full.
            </p>
          </div>

          <div>
            <label className="label" htmlFor="escalate-reason">
              Why are you escalating?
            </label>
            <select id="escalate-reason" name="reason" className="input" defaultValue="">
              <option value="">Select a reason…</option>
              {(cfg?.tier2EscalationReasons ?? []).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="label" htmlFor="escalate-notes">
              Anything the admin should know first?
            </label>
            <textarea id="escalate-notes" name="notes" className="input min-h-24" maxLength={2000} />
          </div>

          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-primary" disabled={escalate.isPending}>
              {escalate.isPending ? 'Escalating…' : 'Escalate'}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}

/** Tier 2 → Tier 3 escalation: provider choice, filing fee, and the freeze warning. */
export function EscalateTier3Button({ dispute }: { dispute: DisputeDTO }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data: cfg } = usePublicConfig();
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState<string>('');

  const { data: options } = useQuery({
    queryKey: ['arbitration-options', dispute.id],
    queryFn: () => api.arbitration.options(dispute.id),
    enabled: open,
  });

  const initiate = useMutation({
    mutationFn: (reason?: string) => api.arbitration.initiate(dispute.id, { provider, reason }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['dispute', dispute.id] });
      queryClient.invalidateQueries({ queryKey: ['messages', dispute.id] });
      setOpen(false);
      toast.success('Arbitration initiated. Deposit the filing fee to open the evidence window.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (!dispute.capabilities.canEscalateTier3) return null;

  return (
    <>
      <button type="button" className="btn-danger w-full" onClick={() => setOpen(true)}>
        Escalate to binding arbitration
      </button>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Escalate to Tier 3"
        description="Binding arbitration. The ruling is final and cannot be appealed on this platform."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!provider) return;
            initiate.mutate(String(new FormData(e.currentTarget).get('reason') || '') || undefined);
          }}
          className="space-y-3"
        >
          <div className="rounded-xl border border-alert-500/40 bg-alert-500/5 px-4 py-3 text-sm text-ink-700">
            <p className="font-semibold text-alert-600">This freezes the case</p>
            <p className="mt-1 text-xs">
              Chat, proposals and revisions stop. The escrow principal is frozen and any remaining proposal quota is voided. Evidence is
              submitted into a sealed vault that neither party can read until the dossier is transmitted.
            </p>
          </div>

          <fieldset className="space-y-2">
            <legend className="label">Choose an arbitration body</legend>
            {(options?.providers ?? []).map((p) => (
              <button
                key={p.id}
                type="button"
                disabled={!p.available}
                onClick={() => setProvider(p.id)}
                className={
                  provider === p.id
                    ? 'w-full rounded-xl border-2 border-brand-600 bg-brand-50 p-3 text-left'
                    : 'w-full rounded-xl border border-ink-200 p-3 text-left enabled:hover:bg-ink-50 disabled:opacity-50'
                }
              >
                <span className="flex items-start justify-between gap-3">
                  <span className="text-sm font-semibold text-ink-900">{p.name}</span>
                  <span className="shrink-0 text-sm font-semibold tabular-nums text-ink-800">{money(p.filingFee)}</span>
                </span>
                <span className="mt-0.5 block text-xs text-ink-500">{p.time}</span>
                {!p.available && (
                  <span className="mt-1 block text-xs text-alert-600">
                    Unavailable above {money(options?.internalThreshold ?? 0)}.
                  </span>
                )}
              </button>
            ))}
          </fieldset>

          <div>
            <label className="label" htmlFor="t3-reason">
              Grounds for arbitration
            </label>
            <select id="t3-reason" name="reason" className="input" defaultValue="">
              <option value="">Select…</option>
              {(cfg?.tier3EscalationReasons ?? []).map((r) => (
                <option key={r.id} value={r.label}>
                  {r.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-danger" disabled={initiate.isPending || !provider}>
              {initiate.isPending ? 'Initiating…' : 'Initiate arbitration'}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
