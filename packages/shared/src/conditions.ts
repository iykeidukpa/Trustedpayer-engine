/**
 * Condition engine primitives — blueprints, the condition factory router, the escrow AND gate,
 * dependency sanitising, dedupe and clean-slate semantics.
 *
 * These are pure functions over plain objects so the server can enforce them inside a
 * transaction and the clients can preview the same result without a round trip.
 */

import {
  CONDITION_INERT,
  CONDITION_SATISFIED,
  CONDITION_SUPERSEDABLE,
  LIABLE_PARTY_BY_TYPE_KEYS,
} from './internal.js';
import type {
  ConditionSource,
  ConditionStatus,
  ConditionTrackType,
  EvidenceType,
  PartyRole,
  ResolutionType,
} from './enums.js';

// ── Blueprints (v216 Global Protocol Blueprint Dictionary, source line 232) ──

export interface BlueprintNode {
  trackType: ConditionTrackType;
  owner: PartyRole;
  task: string;
  evidenceType: EvidenceType;
}

/**
 * Immutable core structural nodes per resolution type. Admins may edit instructions, SLA and
 * assignee and may append supplemental tasks, but a core node can never go missing —
 * `restoreMissingCoreNodes` puts it back at submit time.
 */
export const PROTOCOL_BLUEPRINTS: Record<ResolutionType, readonly BlueprintNode[]> = {
  discount_refund: [],
  cancellation: [
    {
      trackType: 'RETURN_ITEM',
      owner: 'buyer',
      task: 'Buyer — return the item to the seller (courier tracking / hand-off proof)',
      evidenceType: 'TRACKING_NUMBER',
    },
  ],
  replacement: [
    {
      trackType: 'RETURN_ITEM',
      owner: 'buyer',
      task: 'Buyer — return the original item (courier tracking / hand-off proof)',
      evidenceType: 'TRACKING_NUMBER',
    },
    {
      trackType: 'DISPATCH_REPLACEMENT',
      owner: 'seller',
      task: 'Seller — dispatch the replacement (courier tracking / hand-off proof)',
      evidenceType: 'TRACKING_NUMBER',
    },
  ],
  revision: [
    {
      trackType: 'SUBMIT_REVISION',
      owner: 'seller',
      task: 'Seller — complete the agreed work and submit proof of completion',
      evidenceType: 'FILE_UPLOAD',
    },
  ],
};

// ── The condition record ─────────────────────────────────────────────────────

export interface ConditionDraft {
  /** Client-side or pre-persist identifier used to wire `dependsOn` before ids exist. */
  refId: string;
  owner: PartyRole;
  task: string;
  hours: number;
  status: ConditionStatus;
  dependsOn: string | null;
  trackType: ConditionTrackType | null;
  evidenceType: EvidenceType;
  isSupplemental: boolean;
  source: ConditionSource;
  carriedOver?: boolean;
}

export interface ConditionLike {
  id: string;
  owner: PartyRole;
  task: string;
  status: ConditionStatus;
  dependsOn: string | null;
  hours: number;
  trackType?: ConditionTrackType | null;
}

// ── Escrow gate ──────────────────────────────────────────────────────────────

const isInert = (s: ConditionStatus | string): boolean =>
  (CONDITION_INERT as readonly string[]).includes(s) || String(s).startsWith('superseded');

const isSatisfied = (s: ConditionStatus | string): boolean =>
  (CONDITION_SATISFIED as readonly string[]).includes(s);

/** The conditions that actually gate the escrow — void and superseded items are ignored. */
export function activeConditions<T extends { status: ConditionStatus }>(conditions: readonly T[]): T[] {
  return conditions.filter((c) => !isInert(c.status));
}

/**
 * The escrow smart-release gate: a logical AND over the entire active condition set.
 * Zombie (staged-but-superseded) conditions must never block release — this is the v209
 * "SETTLEMENT HOLD with all conditions fulfilled" fix.
 */
export function escrowHeld(conditions: readonly { status: ConditionStatus }[]): boolean {
  const active = activeConditions(conditions);
  if (active.length === 0) return false;
  return !active.every((c) => isSatisfied(c.status));
}

export function allConditionsVerified(conditions: readonly { status: ConditionStatus }[]): boolean {
  return !escrowHeld(conditions);
}

/** Progress math for the tracker; voided items are excluded from both numerator and denominator. */
export function conditionProgress(conditions: readonly { status: ConditionStatus }[]): {
  total: number;
  met: number;
  pending: number;
  percent: number;
} {
  const active = activeConditions(conditions);
  const met = active.filter((c) => isSatisfied(c.status)).length;
  const total = active.length;
  return {
    total,
    met,
    pending: total - met,
    percent: total === 0 ? 100 : Math.round((met / total) * 100),
  };
}

/** Conditions grouped for the tracker UI: Active / Locked (sequential) / superseded archive. */
export function groupConditionsForTracker<T extends { status: ConditionStatus }>(conditions: readonly T[]) {
  return {
    active: conditions.filter((c) => !isInert(c.status) && c.status !== 'pending_prereq'),
    locked: conditions.filter((c) => c.status === 'pending_prereq'),
    superseded: conditions.filter((c) => isInert(c.status)),
  };
}

// ── Clean slate (novatio policy, v205–v220 §A) ───────────────────────────────

export const SUPERSEDED_NOTE = 'SUPERSEDED_BY_MUTUAL_AGREEMENT';

/**
 * Which conditions a mutual agreement voids. `verified` and `waived` are NEVER touched —
 * audit history is preserved.
 */
export function conditionsToSupersede<T extends { id: string; status: ConditionStatus }>(
  conditions: readonly T[],
): T[] {
  return conditions.filter((c) => (CONDITION_SUPERSEDABLE as readonly string[]).includes(c.status));
}

// ── Condition Factory router (v211 §B) ───────────────────────────────────────

export interface FactoryTask {
  owner: PartyRole;
  task: string;
  trackType: ConditionTrackType;
  evidenceType: EvidenceType;
}

/**
 * Generates the Tier-1-structured task set for an accepted resolution type.
 *  - replacement  → [buyer return, then seller dispatch]  (chained)
 *  - cancellation → [buyer return]
 *  - revision     → [seller completes work]
 *  - refund       → [] (straight to settlement)
 */
export function conditionFactory(type: ResolutionType | string): FactoryTask[] {
  const nodes = PROTOCOL_BLUEPRINTS[type as ResolutionType] ?? [];
  return nodes.map((n) => ({
    owner: n.owner,
    task: n.task,
    trackType: n.trackType,
    evidenceType: n.evidenceType,
  }));
}

/**
 * Build the chained draft set a mutual acceptance creates. Multi-task chains use
 * `pending_prereq` + `dependsOn`; each task's SLA clock starts only when it unlocks.
 */
export function buildMutualTaskChain(
  type: ResolutionType | string,
  hours: number,
  source: ConditionSource = 'mutual_appended',
): ConditionDraft[] {
  const tasks = conditionFactory(type);
  return tasks.map((t, ix) => ({
    refId: `MC_${ix}`,
    owner: t.owner,
    task: t.task,
    hours,
    status: ix === 0 ? 'pending' : 'pending_prereq',
    dependsOn: ix === 0 ? null : `MC_${ix - 1}`,
    trackType: t.trackType,
    evidenceType: t.evidenceType,
    isSupplemental: false,
    source,
  }));
}

// ── Admin sequencer (v215–v218) ──────────────────────────────────────────────

export type DependencyChoice = 'chain' | 'now' | 't1' | `r${number}`;

export interface SequencerRow {
  task: string;
  owner: PartyRole;
  hours: number;
  dependency: DependencyChoice;
  /** Set when the row was seeded from a blueprint core node. */
  coreTrackType?: ConditionTrackType | null;
}

/**
 * The "Depends On" options for row `index`. Only EARLIER tasks are ever listed, so circular
 * dependencies are structurally impossible (array-index guard).
 */
export function dependencyOptionsFor(
  index: number,
  primaryTask: string,
  rows: readonly { task: string }[],
): { value: DependencyChoice; label: string }[] {
  const truncate = (s: string) => (s.length > 50 ? s.slice(0, 50) + '\u2026' : s);
  const opts: { value: DependencyChoice; label: string }[] = [
    { value: 'chain', label: 'Wait for previous task (sequential chain \u2014 default)' },
    { value: 'now', label: 'Start Immediately (Concurrent)' },
    { value: 't1', label: `Wait for Task 1: ${truncate(primaryTask || 'Primary condition')}` },
  ];
  for (let k = 0; k < index; k++) {
    const t = rows[k]?.task?.trim() || `Task ${k + 2}`;
    opts.push({ value: `r${k}` as DependencyChoice, label: `Wait for Task ${k + 2}: ${truncate(t)}` });
  }
  return opts;
}

/** Default owner for a newly added sequencer row: the opposite of the previous row (v218). */
export function nextRowDefaultOwner(rows: readonly { owner: PartyRole }[]): PartyRole {
  const prev = rows.length ? rows[rows.length - 1].owner : 'seller';
  return prev === 'seller' ? 'buyer' : 'seller';
}

/**
 * "Assign Condition To = Default (per resolution type)" resolution (v218).
 * Blueprint core owner first, then the per-type liable-party map. It must never silently fall
 * back to a hard-coded party.
 */
export function resolveDefaultOwner(
  type: ResolutionType | string,
  coreTrackType?: ConditionTrackType | null,
): PartyRole {
  if (coreTrackType) {
    const node = (PROTOCOL_BLUEPRINTS[type as ResolutionType] ?? []).find(
      (n) => n.trackType === coreTrackType,
    );
    if (node) return node.owner;
  }
  return LIABLE_PARTY_BY_TYPE_KEYS[type as ResolutionType] ?? 'seller';
}

/** Resolve a sequencer row's `dependency` choice into a concrete earlier refId. */
export function resolveDependency(
  choice: DependencyChoice,
  index: number,
  refIds: readonly string[],
): string | null {
  if (choice === 'now') return null;
  if (choice === 't1') return refIds[0] ?? null;
  if (choice === 'chain') return index === 0 ? refIds[0] ?? null : refIds[index] ?? null;
  const m = /^r(\d+)$/.exec(choice);
  if (m) {
    const k = Number(m[1]);
    return refIds[k + 1] ?? null;
  }
  return null;
}

/**
 * Submit-time sanitising: every `dependsOn` must reference a task appearing EARLIER in the
 * array. Anything else is nulled and the task is activated.
 */
export function sanitizeDependencies(drafts: ConditionDraft[]): ConditionDraft[] {
  const seen = new Set<string>();
  for (const d of drafts) {
    if (d.dependsOn && !seen.has(d.dependsOn)) {
      d.dependsOn = null;
      if (d.status === 'pending_prereq') d.status = 'pending';
    }
    seen.add(d.refId);
  }
  return drafts;
}

const normalizeTask = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Submit-time dedupe (v218): a sequenced task whose normalised text matches an earlier task in
 * the same submission is dropped and its dependents re-rooted. Skipped when the admin explicitly
 * chose "Assign = Both parties", where two-party duplication is intentional.
 */
export function dedupeDrafts(
  drafts: ConditionDraft[],
  opts: { allowDuplicates?: boolean } = {},
): { kept: ConditionDraft[]; dropped: ConditionDraft[] } {
  if (opts.allowDuplicates) return { kept: drafts, dropped: [] };
  const seen = new Map<string, string>(); // normalised text → refId kept
  const kept: ConditionDraft[] = [];
  const dropped: ConditionDraft[] = [];
  const remap = new Map<string, string>(); // droppedRefId → keptRefId

  for (const d of drafts) {
    const key = normalizeTask(d.task);
    const existing = seen.get(key);
    if (existing) {
      dropped.push(d);
      remap.set(d.refId, existing);
      continue;
    }
    seen.set(key, d.refId);
    kept.push(d);
  }
  for (const d of kept) {
    if (d.dependsOn && remap.has(d.dependsOn)) {
      d.dependsOn = remap.get(d.dependsOn)!;
    }
    if (d.dependsOn && !kept.some((k) => k.refId === d.dependsOn)) {
      d.dependsOn = null;
      if (d.status === 'pending_prereq') d.status = 'pending';
    }
  }
  return { kept, dropped };
}

/**
 * Amendment integrity (v216): auto-restore any blueprint core node the admin deleted, chained at
 * the front of the sequence. Removing a core node requires changing the resolution type itself.
 */
export function restoreMissingCoreNodes(
  type: ResolutionType | string,
  drafts: ConditionDraft[],
  hoursForRestored: number,
): { drafts: ConditionDraft[]; restored: ConditionTrackType[] } {
  const blueprint = PROTOCOL_BLUEPRINTS[type as ResolutionType] ?? [];
  if (blueprint.length === 0) return { drafts, restored: [] };

  const present = new Set(drafts.map((d) => d.trackType).filter(Boolean) as ConditionTrackType[]);
  const missing = blueprint.filter((n) => !present.has(n.trackType));
  if (missing.length === 0) return { drafts, restored: [] };

  const restoredDrafts: ConditionDraft[] = missing.map((n, ix) => ({
    refId: `CORE_${n.trackType}_${ix}`,
    owner: n.owner,
    task: n.task,
    hours: hoursForRestored,
    status: 'pending',
    dependsOn: null,
    trackType: n.trackType,
    evidenceType: n.evidenceType,
    isSupplemental: false,
    source: 'admin_original',
  }));

  // Chain the restored nodes at the FRONT; existing roots then hang off the last restored node.
  for (let i = 1; i < restoredDrafts.length; i++) {
    restoredDrafts[i].dependsOn = restoredDrafts[i - 1].refId;
    restoredDrafts[i].status = 'pending_prereq';
  }
  const anchor = restoredDrafts[restoredDrafts.length - 1].refId;
  for (const d of drafts) {
    if (!d.dependsOn) {
      d.dependsOn = anchor;
      d.status = 'pending_prereq';
    }
  }
  return {
    drafts: [...restoredDrafts, ...drafts],
    restored: missing.map((n) => n.trackType),
  };
}

/**
 * Original-first sequencing (v218 §M): in Append mode with a carried Tier-1 condition, every new
 * root condition is chained onto the original so it is ALWAYS fulfilled first.
 */
export function chainOntoOriginal(drafts: ConditionDraft[], originalRefId: string): ConditionDraft[] {
  for (const d of drafts) {
    if (d.refId === originalRefId) continue;
    if (!d.dependsOn) {
      d.dependsOn = originalRefId;
      d.status = 'pending_prereq';
    }
  }
  return drafts;
}

/** Which conditions unlock when `verifiedId` is verified. */
export function dependentsOf<T extends ConditionLike>(conditions: readonly T[], verifiedId: string): T[] {
  return conditions.filter((c) => c.dependsOn === verifiedId && c.status === 'pending_prereq');
}
