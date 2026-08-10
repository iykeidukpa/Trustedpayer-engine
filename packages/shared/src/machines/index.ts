/**
 * Declarative state machines — ONE definition, consumed by both the server (enforcement)
 * and the clients (UI gating). Adding a transition here is the only way to make it legal.
 *
 * Each machine is a plain transition table so it can be serialised, diffed, documented and
 * rendered as a table in VALIDATION_RULES.md without executing any code.
 */

import type {
  ArbitrationStatus,
  ConditionStatus,
  DisputeStatus,
  ReturnStatus,
  WorkProposalStatus,
} from '../enums.js';

export interface Transition<S extends string, E extends string> {
  from: S;
  event: E;
  to: S;
  /** Human description used verbatim in the generated docs. */
  note: string;
}

export interface StateMachine<S extends string, E extends string> {
  id: string;
  initial: S;
  states: readonly S[];
  events: readonly E[];
  transitions: readonly Transition<S, E>[];
  /** States from which no further transition is legal. */
  terminal: readonly S[];
}

// ── Dispute ──────────────────────────────────────────────────────────────────

export const DISPUTE_EVENTS = [
  'ESCALATE_TIER2',
  'ADMIN_RESOLUTION_ISSUED',
  'MUTUAL_ACCEPT_CONDITIONAL',
  'MUTUAL_ACCEPT_FINAL',
  'ALL_CONDITIONS_VERIFIED',
  'ADMIN_AUTO_ENFORCE',
  'ESCALATE_TIER3',
  'ARBITRATION_DISBURSED',
  'ARBITRATION_FALLBACK_EXECUTED',
  'TIER2_RULING_BINDING',
  'CLAIM_REJECTED',
  'ARCHIVE',
  'REVERSE_PREMATURE_RELEASE',
] as const;
export type DisputeEvent = (typeof DISPUTE_EVENTS)[number];

export const disputeMachine: StateMachine<DisputeStatus, DisputeEvent> = {
  id: 'dispute',
  initial: 'active',
  states: ['active', 'pending', 'accepted', 'resolved', 'closed', 'rejected'],
  events: DISPUTE_EVENTS,
  terminal: ['closed'],
  transitions: [
    { from: 'active', event: 'ESCALATE_TIER2', to: 'pending', note: 'Tier 1 window lapsed or a party escalated manually.' },
    { from: 'active', event: 'MUTUAL_ACCEPT_FINAL', to: 'resolved', note: 'Parties settled in Tier 1 with no outstanding conditions.' },
    { from: 'active', event: 'MUTUAL_ACCEPT_CONDITIONAL', to: 'accepted', note: 'Tier 1 settlement with work conditions attached.' },
    { from: 'active', event: 'ESCALATE_TIER3', to: 'pending', note: 'Direct arbitration request.' },

    { from: 'pending', event: 'ADMIN_RESOLUTION_ISSUED', to: 'pending', note: 'Admin issued/revised a resolution; the 7-day acceptance window (re)starts.' },
    { from: 'pending', event: 'MUTUAL_ACCEPT_CONDITIONAL', to: 'accepted', note: 'Both parties accepted an agreement carrying conditions.' },
    { from: 'pending', event: 'MUTUAL_ACCEPT_FINAL', to: 'resolved', note: 'Both parties accepted a condition-free agreement.' },
    { from: 'pending', event: 'ADMIN_AUTO_ENFORCE', to: 'resolved', note: 'No party responded within autoEnforceDays; the admin resolution is enforced.' },
    { from: 'pending', event: 'ALL_CONDITIONS_VERIFIED', to: 'resolved', note: 'Final adjudication executes immediately (v218/v219) — no fresh acceptance window.' },
    { from: 'pending', event: 'ESCALATE_TIER3', to: 'pending', note: 'Escalated to arbitration; the dispute freezes.' },
    { from: 'pending', event: 'ARBITRATION_DISBURSED', to: 'resolved', note: 'Tier 3 award disbursed.' },
    { from: 'pending', event: 'ARBITRATION_FALLBACK_EXECUTED', to: 'resolved', note: 'Arbitration defied; the default fallback ruling executed.' },
    { from: 'pending', event: 'TIER2_RULING_BINDING', to: 'resolved', note: 'Tier 3 filing fee unpaid before the Tier 2 window expired.' },
    { from: 'pending', event: 'CLAIM_REJECTED', to: 'rejected', note: 'Admin rejected the claim outright.' },

    { from: 'accepted', event: 'ALL_CONDITIONS_VERIFIED', to: 'resolved', note: 'Every active condition verified or waived; escrow released.' },
    { from: 'accepted', event: 'ESCALATE_TIER3', to: 'pending', note: 'Fulfilment broke down and a party escalated to arbitration.' },
    { from: 'accepted', event: 'ADMIN_RESOLUTION_ISSUED', to: 'pending', note: 'Admin re-opened adjudication after a failed fulfilment.' },
    { from: 'accepted', event: 'ARBITRATION_DISBURSED', to: 'resolved', note: 'Tier 3 award disbursed after escalation from fulfilment.' },

    { from: 'resolved', event: 'ARCHIVE', to: 'closed', note: 'Retention policy or manual archive.' },
    { from: 'resolved', event: 'REVERSE_PREMATURE_RELEASE', to: 'pending', note: 'Admin reversed an erroneous release; the case returns to frozen Tier 3.' },
    { from: 'rejected', event: 'ARCHIVE', to: 'closed', note: 'Retention policy or manual archive.' },
  ],
};

// ── Arbitration (Tier 3) ─────────────────────────────────────────────────────

export const ARBITRATION_EVENTS = [
  'FEE_DEPOSITED',
  'SUPPLEMENTAL_REQUESTED',
  'SUPPLEMENTAL_CLOSED',
  'TRANSMIT',
  'ROUTE_INTERNAL',
  'DELIVER_RULING',
  'DELIVER_RULING_CONDITIONAL',
  'DISBURSE',
  'FEE_WINDOW_EXPIRED',
] as const;
export type ArbitrationEvent = (typeof ARBITRATION_EVENTS)[number];

export const arbitrationMachine: StateMachine<ArbitrationStatus, ArbitrationEvent> = {
  id: 'arbitration',
  initial: 'fee_pending',
  states: [
    'fee_pending',
    'evidence_gathering',
    'awaiting_supplemental',
    'transmitted',
    'internal_deliberation',
    'ruling_delivered',
    't3_conditional',
    'executed',
    'expired_unpaid',
  ],
  events: ARBITRATION_EVENTS,
  terminal: ['executed', 'expired_unpaid'],
  transitions: [
    { from: 'fee_pending', event: 'FEE_DEPOSITED', to: 'evidence_gathering', note: 'Filing fee charged to the requesting party; evidence collection opens.' },
    { from: 'fee_pending', event: 'FEE_WINDOW_EXPIRED', to: 'expired_unpaid', note: 'Tier 2 window lapsed with the filing fee unpaid; the Tier 2 ruling becomes binding.' },

    { from: 'evidence_gathering', event: 'SUPPLEMENTAL_REQUESTED', to: 'awaiting_supplemental', note: 'Arbitrator requested supplemental evidence with an SLA.' },
    { from: 'evidence_gathering', event: 'TRANSMIT', to: 'transmitted', note: 'External dossier compiled and transmitted to the agency.' },
    { from: 'evidence_gathering', event: 'ROUTE_INTERNAL', to: 'internal_deliberation', note: 'Internal case: evidence phase complete, file routed to the senior arbitrator queue.' },
    // v220: internal cases must be able to reach a ruling without ever being `transmitted`.
    { from: 'evidence_gathering', event: 'DELIVER_RULING', to: 'ruling_delivered', note: 'Internal ruling delivered straight from a complete evidence phase (v220 unlock).' },
    { from: 'evidence_gathering', event: 'DELIVER_RULING_CONDITIONAL', to: 't3_conditional', note: 'Internal ruling with pre-disbursement conditions (v220 unlock).' },

    { from: 'awaiting_supplemental', event: 'SUPPLEMENTAL_CLOSED', to: 'evidence_gathering', note: 'All supplemental requests satisfied or expired; prior phase restored.' },
    { from: 'awaiting_supplemental', event: 'TRANSMIT', to: 'transmitted', note: 'Transmitted while supplemental requests were outstanding (arbitrator discretion).' },
    { from: 'awaiting_supplemental', event: 'DELIVER_RULING', to: 'ruling_delivered', note: 'Arbitrator ruled despite outstanding supplemental requests.' },
    { from: 'awaiting_supplemental', event: 'DELIVER_RULING_CONDITIONAL', to: 't3_conditional', note: 'Conditional ruling issued despite outstanding supplemental requests.' },

    { from: 'internal_deliberation', event: 'DELIVER_RULING', to: 'ruling_delivered', note: 'Senior internal arbitrator issued the award.' },
    { from: 'internal_deliberation', event: 'DELIVER_RULING_CONDITIONAL', to: 't3_conditional', note: 'Senior internal arbitrator issued a conditional award.' },
    { from: 'internal_deliberation', event: 'SUPPLEMENTAL_REQUESTED', to: 'awaiting_supplemental', note: 'Arbitrator requested more evidence mid-deliberation.' },

    { from: 'transmitted', event: 'SUPPLEMENTAL_REQUESTED', to: 'awaiting_supplemental', note: 'Agency requested supplemental evidence.' },
    { from: 'transmitted', event: 'DELIVER_RULING', to: 'ruling_delivered', note: 'External ruling received and executed into the platform.' },
    { from: 'transmitted', event: 'DELIVER_RULING_CONDITIONAL', to: 't3_conditional', note: 'External ruling attaching pre-disbursement conditions.' },

    { from: 'ruling_delivered', event: 'DISBURSE', to: 'executed', note: 'Cooling-off lapsed or admin disbursed manually.' },
    { from: 't3_conditional', event: 'DISBURSE', to: 'executed', note: 'All ruling conditions verified/cancelled, or the breach default executed.' },
  ],
};

// ── Condition ────────────────────────────────────────────────────────────────

export const CONDITION_EVENTS = [
  'UNLOCK',
  'SUBMIT_PROOF',
  'VERIFY',
  'REJECT',
  'REJECT_SECOND',
  'ADMIN_FORCE_VERIFY',
  'ADMIN_CONFIRM_INVALID',
  'WAIVE',
  'CANCEL',
  'SUPERSEDE',
] as const;
export type ConditionEvent = (typeof CONDITION_EVENTS)[number];

export const conditionMachine: StateMachine<ConditionStatus, ConditionEvent> = {
  id: 'condition',
  initial: 'pending',
  states: [
    'pending',
    'pending_prereq',
    'submitted',
    'rejected',
    'admin_review',
    'verified',
    'waived',
    'void',
    'cancelled',
  ],
  events: CONDITION_EVENTS,
  terminal: ['verified', 'waived', 'void', 'cancelled'],
  transitions: [
    { from: 'pending_prereq', event: 'UNLOCK', to: 'pending', note: 'Prerequisite verified; the SLA clock starts NOW, not at issuance.' },
    { from: 'pending_prereq', event: 'SUPERSEDE', to: 'void', note: 'Mutual clean slate voided the locked task.' },
    { from: 'pending_prereq', event: 'CANCEL', to: 'cancelled', note: 'Admin cancelled the task; counts as satisfied.' },

    { from: 'pending', event: 'SUBMIT_PROOF', to: 'submitted', note: 'Owner uploaded proof/notes.' },
    { from: 'pending', event: 'ADMIN_FORCE_VERIFY', to: 'verified', note: 'Admin override, no proof required.' },
    { from: 'pending', event: 'WAIVE', to: 'waived', note: 'Counterparty waived the requirement (accepting liability).' },
    { from: 'pending', event: 'CANCEL', to: 'cancelled', note: 'Admin cancelled the condition.' },
    { from: 'pending', event: 'SUPERSEDE', to: 'void', note: 'Mutual clean slate.' },

    { from: 'submitted', event: 'VERIFY', to: 'verified', note: 'Counterparty or admin accepted the proof; dependents unlock.' },
    { from: 'submitted', event: 'REJECT', to: 'rejected', note: 'First rejection (1 of 2). Proof cleared; owner must resubmit.' },
    { from: 'submitted', event: 'REJECT_SECOND', to: 'admin_review', note: 'Bounce limit hit: LOCKED PENDING ADMIN VERIFICATION with a 48h review deadline.' },
    { from: 'submitted', event: 'ADMIN_FORCE_VERIFY', to: 'verified', note: 'Admin override.' },
    { from: 'submitted', event: 'CANCEL', to: 'cancelled', note: 'Admin cancelled the condition.' },
    { from: 'submitted', event: 'SUPERSEDE', to: 'void', note: 'Mutual clean slate.' },

    { from: 'rejected', event: 'SUBMIT_PROOF', to: 'submitted', note: 'Owner amended and resubmitted.' },
    { from: 'rejected', event: 'ADMIN_FORCE_VERIFY', to: 'verified', note: 'Admin override.' },
    { from: 'rejected', event: 'CANCEL', to: 'cancelled', note: 'Admin cancelled the condition.' },
    { from: 'rejected', event: 'SUPERSEDE', to: 'void', note: 'Mutual clean slate.' },

    { from: 'admin_review', event: 'ADMIN_FORCE_VERIFY', to: 'verified', note: 'Force Verify & Proceed — overrides the rejections and unlocks dependents.' },
    { from: 'admin_review', event: 'ADMIN_CONFIRM_INVALID', to: 'pending', note: 'Confirm Invalid & Reset — proof cleared, SLA and rejection count reset.' },
    { from: 'admin_review', event: 'CANCEL', to: 'cancelled', note: 'Admin cancelled the condition.' },
  ],
};

// ── Return logistics ─────────────────────────────────────────────────────────

export const RETURN_EVENTS = [
  'SUBMIT_TRACKING',
  'SELLER_CONFIRM',
  'SELLER_REJECT',
  'BUYER_RESUBMIT',
] as const;
export type ReturnEvent = (typeof RETURN_EVENTS)[number];

export const returnMachine: StateMachine<ReturnStatus, ReturnEvent> = {
  id: 'return',
  initial: 'awaiting_buyer_dispatch',
  states: ['awaiting_buyer_dispatch', 'return_in_transit', 'return_rejected', 'completed'],
  events: RETURN_EVENTS,
  terminal: ['completed'],
  transitions: [
    { from: 'awaiting_buyer_dispatch', event: 'SUBMIT_TRACKING', to: 'return_in_transit', note: 'Buyer submitted courier + tracking (stored as "<courier> | <tracking>").' },
    { from: 'return_in_transit', event: 'SELLER_CONFIRM', to: 'completed', note: 'Seller confirmed receipt; the refund is processed.' },
    { from: 'return_in_transit', event: 'SELLER_REJECT', to: 'return_rejected', note: 'Seller reported an issue with evidence; pushed to chat with the RJ_ prefix.' },
    { from: 'return_rejected', event: 'BUYER_RESUBMIT', to: 'return_in_transit', note: 'Buyer supplied revised dispatch proof (RS_ prefix).' },
    { from: 'return_rejected', event: 'SUBMIT_TRACKING', to: 'return_in_transit', note: 'Alias of BUYER_RESUBMIT for clients that reuse the dispatch form.' },
  ],
};

// ── Work proposal (the v220 `activeRevision`) ────────────────────────────────

export const WORK_PROPOSAL_EVENTS = [
  'ACCEPT',
  'ACCEPT_REPLACEMENT',
  'COUNTER',
  'DECLINE',
  'TYPE_PIVOT',
  'RETURN_SETTLED',
  'SUBMIT_PROOF',
  'VERIFY',
  'AUTO_RELEASE',
  'ACCEPT_WINDOW_EXPIRED',
  'ADMIN_VOID',
  'MUTUAL_SUPERSEDE',
  'WITHDRAW',
] as const;
export type WorkProposalEvent = (typeof WORK_PROPOSAL_EVENTS)[number];

export const workProposalMachine: StateMachine<WorkProposalStatus, WorkProposalEvent> = {
  id: 'work_proposal',
  initial: 'pending_acceptance',
  states: [
    'pending_acceptance',
    'counter_proposed',
    'awaiting_return',
    'in_progress',
    'proof_submitted',
    'completed',
    'auto_released',
    'rejected',
    'expired',
    'voided_by_counter',
    'voided_by_admin',
    'superseded_by_mutual',
    'resolved_via_proposal',
  ],
  events: WORK_PROPOSAL_EVENTS,
  terminal: [
    'completed',
    'auto_released',
    'rejected',
    'expired',
    'voided_by_counter',
    'voided_by_admin',
    'superseded_by_mutual',
    'resolved_via_proposal',
  ],
  transitions: [
    { from: 'pending_acceptance', event: 'ACCEPT', to: 'in_progress', note: 'Responder accepted; the turnaround countdown starts now.' },
    { from: 'pending_acceptance', event: 'ACCEPT_REPLACEMENT', to: 'awaiting_return', note: 'Replacement accepted: buyer return track (48h) runs first.' },
    { from: 'pending_acceptance', event: 'COUNTER', to: 'counter_proposed', note: 'Responder countered with adjusted terms.' },
    { from: 'pending_acceptance', event: 'DECLINE', to: 'rejected', note: 'Responder declined with a reason (min 10 chars).' },
    { from: 'pending_acceptance', event: 'TYPE_PIVOT', to: 'voided_by_counter', note: 'Counter changed the resolution type; the thread closes and a new proposal opens.' },
    { from: 'pending_acceptance', event: 'ACCEPT_WINDOW_EXPIRED', to: 'expired', note: 'sellerAcceptDeadline lapsed with no response.' },
    { from: 'pending_acceptance', event: 'WITHDRAW', to: 'voided_by_counter', note: 'Requester cancelled their own request.' },
    { from: 'pending_acceptance', event: 'ADMIN_VOID', to: 'voided_by_admin', note: 'Admin override condition nullified the track.' },
    { from: 'pending_acceptance', event: 'MUTUAL_SUPERSEDE', to: 'superseded_by_mutual', note: 'A mutual clean slate replaced the track.' },

    { from: 'counter_proposed', event: 'ACCEPT', to: 'in_progress', note: 'Counter accepted.' },
    { from: 'counter_proposed', event: 'ACCEPT_REPLACEMENT', to: 'awaiting_return', note: 'Replacement counter accepted; buyer return runs first.' },
    { from: 'counter_proposed', event: 'COUNTER', to: 'counter_proposed', note: 'Counter-back, subject to the proposal quota.' },
    { from: 'counter_proposed', event: 'DECLINE', to: 'rejected', note: 'Counter declined.' },
    { from: 'counter_proposed', event: 'TYPE_PIVOT', to: 'voided_by_counter', note: 'Type changed; thread closed.' },
    { from: 'counter_proposed', event: 'ADMIN_VOID', to: 'voided_by_admin', note: 'Admin override.' },
    { from: 'counter_proposed', event: 'MUTUAL_SUPERSEDE', to: 'superseded_by_mutual', note: 'Mutual clean slate.' },

    { from: 'awaiting_return', event: 'RETURN_SETTLED', to: 'in_progress', note: 'Buyer return verified or waived; the seller dispatch countdown begins.' },
    { from: 'awaiting_return', event: 'MUTUAL_SUPERSEDE', to: 'superseded_by_mutual', note: 'Mutual clean slate.' },
    { from: 'awaiting_return', event: 'ADMIN_VOID', to: 'voided_by_admin', note: 'Admin override.' },

    { from: 'in_progress', event: 'SUBMIT_PROOF', to: 'proof_submitted', note: 'Doer submitted proof/dispatch; the verification SLA starts.' },
    { from: 'in_progress', event: 'MUTUAL_SUPERSEDE', to: 'superseded_by_mutual', note: 'Mutual clean slate.' },
    { from: 'in_progress', event: 'ADMIN_VOID', to: 'voided_by_admin', note: 'Admin override.' },

    { from: 'proof_submitted', event: 'VERIFY', to: 'completed', note: 'Verifier accepted; escrow releases if the whole condition stack is satisfied.' },
    { from: 'proof_submitted', event: 'AUTO_RELEASE', to: 'auto_released', note: 'Verification SLA lapsed; funds auto-release (subject to the escrow gate).' },
    { from: 'proof_submitted', event: 'MUTUAL_SUPERSEDE', to: 'superseded_by_mutual', note: 'Mutual clean slate.' },
  ],
};

// ── Registry + guards ────────────────────────────────────────────────────────

export const MACHINES = {
  dispute: disputeMachine,
  arbitration: arbitrationMachine,
  condition: conditionMachine,
  return: returnMachine,
  work_proposal: workProposalMachine,
} as const;

export type MachineId = keyof typeof MACHINES;

/** True when `from --event--> to` is declared. */
export function canTransition<S extends string, E extends string>(
  machine: StateMachine<S, E>,
  from: S,
  event: E,
): boolean {
  return machine.transitions.some((t) => t.from === from && t.event === event);
}

/** Resolve the target state for a transition, or `null` when it is illegal. */
export function nextState<S extends string, E extends string>(
  machine: StateMachine<S, E>,
  from: S,
  event: E,
): S | null {
  return machine.transitions.find((t) => t.from === from && t.event === event)?.to ?? null;
}

/** Every event legal from a state — used by clients to gate buttons. */
export function allowedEvents<S extends string, E extends string>(
  machine: StateMachine<S, E>,
  from: S,
): E[] {
  return [...new Set(machine.transitions.filter((t) => t.from === from).map((t) => t.event))];
}

export function isTerminal<S extends string, E extends string>(
  machine: StateMachine<S, E>,
  state: S,
): boolean {
  return machine.terminal.includes(state);
}

/**
 * Throwing variant. The server wraps the thrown value into a 409
 * `INVALID_STATUS_TRANSITION` error envelope.
 */
export class InvalidTransitionError extends Error {
  readonly code = 'INVALID_STATUS_TRANSITION';
  constructor(
    readonly machineId: string,
    readonly from: string,
    readonly event: string,
  ) {
    super(`Illegal transition on "${machineId}": ${from} --${event}--> (no target declared)`);
    this.name = 'InvalidTransitionError';
  }
}

export function assertTransition<S extends string, E extends string>(
  machine: StateMachine<S, E>,
  from: S,
  event: E,
): S {
  const to = nextState(machine, from, event);
  if (to === null) throw new InvalidTransitionError(machine.id, from, event);
  return to;
}
