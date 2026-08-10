/**
 * Money, fee formulas and the escrow allocation rules.
 * All amounts are integer NGN (kobo is not modelled — the source used whole naira throughout).
 */

import type { ConfigView } from './config.js';
import type { PartyRole, ResolutionType } from './enums.js';

/** `fmtN()` from the source, upgraded to the real naira sign. */
export const fmtN = (n: number | null | undefined): string =>
  '\u20A6' + Number(n ?? 0).toLocaleString('en-NG');

/** ASCII variant for contexts that cannot render ₦ (emails, plain-text webhooks). */
export const fmtNAscii = (n: number | null | undefined): string =>
  'NGN ' + Number(n ?? 0).toLocaleString('en-NG');

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

// ── Fee formulas (source lines 4901–4906) ────────────────────────────────────

/** Tier 2 fee: clamp(TV × pct%, min, cap). */
export function tier2FeeFor(amount: number, cfg: ConfigView): number {
  const pct = cfg.num('tier2FeePercent') / 100;
  return clamp(
    Math.round((amount || 0) * pct),
    cfg.int('tier2FeeMinNGN'),
    cfg.int('tier2FeeCapNGN'),
  );
}

/** Early-escalation fee: clamp(TV × rate, min, cap). `escalationFeeRate` is a fraction. */
export function escalationFeeFor(amount: number, cfg: ConfigView): number {
  return clamp(
    Math.round((amount || 0) * cfg.num('escalationFeeRate')),
    cfg.int('escalationFeeMin'),
    cfg.int('escalationFeeCap'),
  );
}

/** External arbitration filing fee: max(TV × pct%, floor), optionally capped. */
export function tier3ExternalFeeFor(amount: number, cfg: ConfigView): number {
  const raw = Math.max(
    Math.round((amount || 0) * (cfg.num('t3ExternalFeePercent') / 100)),
    cfg.int('t3ExternalFeeMinNGN'),
  );
  const cap = cfg.int('t3ArbitrationFeeCapNGN');
  return cap > 0 ? Math.min(raw, cap) : raw;
}

/** Internal arbitration filing fee: max(TV × pct%, flat), optionally capped. */
export function tier3InternalFeeFor(amount: number, cfg: ConfigView): number {
  const raw = Math.max(
    Math.round((amount || 0) * (cfg.num('t3InternalFeePercent') / 100)),
    cfg.int('t3InternalFeeFlatNGN'),
  );
  const cap = cfg.int('t3ArbitrationFeeCapNGN');
  return cap > 0 ? Math.min(raw, cap) : raw;
}

/** Internal arbitration is available strictly below the routing threshold. */
export function isInternalArbitrationEligible(amount: number, cfg: ConfigView): boolean {
  return (amount || 0) < cfg.int('t3InternalThresholdNGN');
}

export function arbitrationFeeFor(amount: number, mode: 'internal' | 'external', cfg: ConfigView): number {
  return mode === 'internal' ? tier3InternalFeeFor(amount, cfg) : tier3ExternalFeeFor(amount, cfg);
}

/** Platform transaction fee charged against each party's gross award. */
export function transactionFeeFor(gross: number, cfg: ConfigView): number {
  return Math.round(Math.max(0, gross || 0) * (cfg.num('transactionFeePercent') / 100));
}

// ── Allocation ───────────────────────────────────────────────────────────────

export interface Split {
  buyerReceives: number;
  sellerReceives: number;
}

/**
 * `calcSplit` from source line 774 — the canonical default allocation per resolution type.
 * Work types pay the seller in full; refund and cancellation return the escrow to the buyer.
 */
export function calcSplit(type: ResolutionType | string, amount: number, customSellerAmount?: number): Split {
  if (type === 'revision' || type === 'replacement') {
    return { buyerReceives: 0, sellerReceives: amount };
  }
  if (type === 'discount_refund' || type === 'cancellation') {
    return { buyerReceives: amount, sellerReceives: 0 };
  }
  const sr =
    customSellerAmount !== undefined
      ? clamp(customSellerAmount, 0, amount)
      : Math.round(amount * 0.8);
  return { buyerReceives: amount - sr, sellerReceives: sr };
}

/** The party liable by default for a given resolution type (v218 ownership map). */
export const LIABLE_PARTY_BY_TYPE: Record<ResolutionType, PartyRole> = {
  cancellation: 'buyer',
  replacement: 'buyer',
  revision: 'seller',
  discount_refund: 'seller',
};

/** Buyer + seller must equal the escrow, within a 1-naira rounding tolerance. */
export function allocationBalances(buyer: number, seller: number, escrow: number): boolean {
  return Math.abs((buyer || 0) + (seller || 0) - escrow) <= 1;
}

/**
 * Filing-fee bearer split. Editing one side auto-complements the other; the pair must sum
 * to the fee exactly (source `t3FeeAuto` / `t3FeeValidate`).
 */
export function complementFeeShare(fee: number, edited: number): number {
  return fee - clamp(Math.round(edited || 0), 0, fee);
}

export function feeSplitValid(fee: number, buyerBears: number, sellerBears: number): boolean {
  if (fee <= 0) return true;
  return Math.round(buyerBears || 0) + Math.round(sellerBears || 0) === Math.round(fee);
}

/** Fund allocation from the ruling slider: buyer % of escrow, seller gets the remainder. */
export function allocateByPercent(escrow: number, buyerPercent: number): Split {
  const p = clamp(Math.round(buyerPercent), 0, 100);
  const buyerReceives = Math.round(escrow * (p / 100));
  return { buyerReceives, sellerReceives: escrow - buyerReceives };
}

/** Fallback default ruling allocations (v216 defiance protocol). */
export function fallbackAllocation(
  type: 'full_refund' | 'full_release' | 'split',
  escrow: number,
): Split {
  if (type === 'full_refund') return { buyerReceives: escrow, sellerReceives: 0 };
  if (type === 'full_release') return { buyerReceives: 0, sellerReceives: escrow };
  const b = Math.round(escrow / 2);
  return { buyerReceives: b, sellerReceives: escrow - b };
}

// ── Duration input (R9) ──────────────────────────────────────────────────────

export const DURATION_UNITS = { Hours: 1, Days: 24, Weeks: 168 } as const;
export type DurationUnit = keyof typeof DURATION_UNITS;

/** Structured duration (value + unit) → absolute hours. Always at least 1 hour. */
export function durationToHours(value: number, unit: DurationUnit): number {
  return Math.max(1, Math.round(value || 0)) * DURATION_UNITS[unit];
}

/** Structured duration → absolute deadline. */
export function durationToDeadline(value: number, unit: DurationUnit, from: Date = new Date()): Date {
  return new Date(from.getTime() + durationToHours(value, unit) * 3600_000);
}
