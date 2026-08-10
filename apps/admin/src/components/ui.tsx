import clsx from 'clsx';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { countdown } from '../lib/format';

// ── Status vocabulary ────────────────────────────────────────────────────────

const STATUS_STYLES: Record<string, string> = {
  active: 'bg-brand-100 text-brand-800',
  pending: 'bg-warn-400/20 text-warn-500',
  accepted: 'bg-brand-100 text-brand-800',
  resolved: 'bg-ink-200 text-ink-700',
  closed: 'bg-ink-200 text-ink-700',
  rejected: 'bg-alert-500/15 text-alert-600',
  verified: 'bg-brand-100 text-brand-800',
  submitted: 'bg-warn-400/20 text-warn-500',
  pending_prereq: 'bg-ink-100 text-ink-500',
  admin_review: 'bg-alert-500/15 text-alert-600',
  void: 'bg-ink-100 text-ink-500 line-through',
  cancelled: 'bg-ink-100 text-ink-500 line-through',
  waived: 'bg-ink-100 text-ink-600',
};

export function StatusPill({ status, children }: { status: string; children?: ReactNode }) {
  return (
    <span className={clsx('chip', STATUS_STYLES[status] ?? 'bg-ink-100 text-ink-600')}>
      {children ?? status.replace(/_/g, ' ')}
    </span>
  );
}

export function TierBadge({ tier }: { tier: number }) {
  const label = tier === 3 ? 'Tier 3 · Arbitration' : tier === 2 ? 'Tier 2 · Admin review' : 'Tier 1 · Negotiation';
  const tone = tier === 3 ? 'bg-alert-500/15 text-alert-600' : tier === 2 ? 'bg-warn-400/20 text-warn-500' : 'bg-brand-100 text-brand-800';
  return <span className={clsx('chip', tone)}>{label}</span>;
}

// ── Countdown ────────────────────────────────────────────────────────────────

/**
 * Ticks locally but is driven by an absolute server deadline, so a slow tab or a sleeping phone
 * cannot drift: the value is always recomputed from the timestamp.
 */
export function Countdown({ deadline, className, prefix }: { deadline: string | null; className?: string; prefix?: string }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!deadline) return;
    const id = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(id);
  }, [deadline]);

  if (!deadline) return null;
  const remaining = new Date(deadline).getTime() - Date.now();
  const expired = remaining <= 0;
  const urgent = !expired && remaining < 6 * 3_600_000;

  return (
    <span
      className={clsx(
        'font-mono text-xs font-semibold tabular-nums',
        expired ? 'text-alert-600' : urgent ? 'text-warn-500' : 'text-ink-600',
        className,
      )}
    >
      {prefix ? `${prefix} ` : ''}
      {countdown(deadline)}
    </span>
  );
}

// ── Layout helpers ───────────────────────────────────────────────────────────

export function Section({ title, action, children, className }: { title?: string; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={clsx('card p-4 sm:p-5', className)}>
      {(title || action) && (
        <header className="mb-3 flex items-center justify-between gap-3">
          {title && <h2 className="text-sm font-semibold uppercase tracking-wide text-ink-500">{title}</h2>}
          {action}
        </header>
      )}
      {children}
    </section>
  );
}

export function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-ink-200 px-6 py-10 text-center">
      <p className="font-medium text-ink-700">{title}</p>
      {hint && <p className="max-w-sm text-sm text-ink-500">{hint}</p>}
      {action}
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-3 py-10 text-sm text-ink-500">
      <span className="h-4 w-4 animate-spin rounded-full border-2 border-ink-300 border-t-brand-600" />
      {label ?? 'Loading…'}
    </div>
  );
}

export function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="rounded-xl border border-alert-500/30 bg-alert-500/5 px-4 py-3 text-sm text-alert-600">
      <p>{message}</p>
      {onRetry && (
        <button type="button" className="mt-2 text-xs font-semibold underline" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}

// ── Modal ────────────────────────────────────────────────────────────────────

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    ref.current?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-ink-950/40 p-0 animate-fade-in sm:items-center sm:p-4">
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-3xl bg-white p-5 shadow-xl outline-none animate-slide-up sm:rounded-2xl"
      >
        <div className="mb-4">
          <h3 className="text-lg font-semibold text-ink-900">{title}</h3>
          {description && <p className="mt-1 text-sm text-ink-500">{description}</p>}
        </div>
        {children}
        {footer && <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">{footer}</div>}
      </div>
    </div>
  );
}

// ── Money display ────────────────────────────────────────────────────────────

export function MoneySplit({ buyer, seller, escrow }: { buyer: number; seller: number; escrow?: number }) {
  const total = escrow ?? buyer + seller;
  const buyerPct = total > 0 ? Math.round((buyer / total) * 100) : 0;
  return (
    <div>
      <div className="flex h-2 overflow-hidden rounded-full bg-ink-100">
        <div className="bg-brand-500" style={{ width: `${buyerPct}%` }} />
        <div className="flex-1 bg-ink-400" />
      </div>
      <div className="mt-2 flex justify-between text-xs">
        <span className="font-medium text-brand-700">Buyer {buyerPct}%</span>
        <span className="font-medium text-ink-600">Seller {100 - buyerPct}%</span>
      </div>
    </div>
  );
}
