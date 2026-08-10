# ANALYSIS.md — Reverse-Engineering of `v220-deploy-candidate.html`

> **Step 1 of the master-prompt execution plan.** This document is the inventory of the single
> source of truth (`v220-deploy-candidate.html`, 5,072 lines / 748 KB, vanilla JS + `localStorage`).
> Every page, state machine, config key, timer, fee formula and validation rule found in the source
> is catalogued here with line references. The full-stack rebuild is derived from **this** document;
> where the rebuild deviates, the deviation is logged in `MIGRATION_NOTES.md`.

---

## 1. Source file topology

The file is one HTML document with an inline `<style>` block (lines 1–215) and one inline `<script>`
(lines 216–5072). Section banners in the source:

| Lines | Section |
|---|---|
| 216–228 | `App` state singleton, `REASONS`, `RES_TYPES`, `ROLE_RESOLUTION_TYPES` |
| 229–286 | v216 Global Protocol Blueprint Dictionary + dynamic sequence builder |
| 287–331 | Resolution display maps, `ARB_PROVIDERS`, `TIME_OPTIONS`, `FUL_STEPS`/`FUL_LABELS` |
| 332–377 | Helpers, `save()` 4-tier fallback ladder, `storageAutoPrune`, retention, `load()` |
| 378–443 | Legacy fulfillment migration, `sanitizeDispute`, `getSettings()` defaults |
| 444–499 | Unified Conditionality Engine |
| 500–526 | Rollback / snapshot engine |
| 527–557 | Header/nav, sample data, `initData` / `initClean` |
| 558–617 | Landing, role select, Open Dispute modal |
| 618–949 | Tier 1 chat, message renderers, proposal cards, decline flow |
| 950–1037 | Propose Changes (Tier-2 structured modal) |
| 1038–1124 | Propose Resolution (unified) |
| 1125–1201 | Revision request / pending-acceptance / counter / decline / countdown |
| 1202–1395 | v192 dual-track replacement, return logistics |
| 1396–1461 | Dispute detail, resolution view |
| 1462–1570 | Tier-2 return rejection, rectification, Tier-3 escalation |
| 1571–1604 | Conditional fulfillment, arbitration entry |
| 1605–1683 | Admin case, admin delta view, resolution forms |
| 1684–1812 | Admin settings |
| 1813–1859 | Policy screen, create-test-dispute |
| 1860–1995 | Event system (`attachEvents` dispatch table) |
| 1996–2244 | Action handlers (dispute creation, proposals, escalation) |
| 2245–2729 | **v211 Universal Acceptance Controller** + `applyMutualCleanSlate` |
| 2730–3283 | **Tier 3 arbitration module + full lifecycle desk** |
| 3284–3812 | Multi-file upload helper, return logistics handlers |
| 3813–3965 | Conditional fulfillment handlers, webhooks, create-test-dispute |
| 3966–4068 | Settings handlers, data maintenance, conditionality tracker |
| 4069–4082 | Live timers, router |
| 4083–4206 | **Fulfillment deadline engine** (5 s sweep) |
| 4207–4286 | **Background escalation timer** (5 s sweep) |
| 4287–4596 | Init, render loop, fee allocation UI |
| 4597–4863 | **Concurrent conditions engine (v185)** |
| 4864–4963 | Wallet (v177), fund separation & lien module (v178) |
| 4964–5097 | Settlement ledger (v186 model 4), `finalizeSettlement` |
| 5098–5115 | Premature release reversal (v181) |

---

## 2. Route / page inventory

`render()` (line 4074) dispatches `App.page` to a render function. There is no URL routing; the
rebuild maps each to a real route.

| `App.page` | Render fn | Rebuild route |
|---|---|---|
| `landing` | `renderLanding` | `/` |
| `roleSelect` | `renderRoleSelect` | `/app` (buyer/seller home) |
| `chat` | `renderChat` | `/disputes/:id/chat` |
| `propose` | `renderPropose` | `/disputes/:id/propose` |
| `propose-changes` | `renderProposeChanges` | `/disputes/:id/propose-changes` |
| `revision` | `renderRevision` | `/disputes/:id/revision` |
| `revision-pending-acceptance` | `renderRevisionPendingAcceptance` | `/disputes/:id/revision/pending` |
| `revision-counter` | `renderRevisionCounter` | `/disputes/:id/revision/counter` |
| `revision-reject` | `renderDeclineRevision` | `/disputes/:id/revision/decline` |
| `revision-countdown` | `renderRevisionCountdown` | `/disputes/:id/revision/progress` |
| `dispute-detail` | `renderDisputeDetail` | `/disputes/:id` |
| `resolution-view` | `renderResolutionView` | `/disputes/:id/resolution` |
| `fulfillment` | `renderFulfillmentFlow` | `/disputes/:id/fulfillment` |
| `arbitration` | `renderArbitration` | `/disputes/:id/arbitration` |
| `admin-dashboard` | `renderAdminDashboard` | `/admin` |
| `admin-case` | `renderAdminCase` | `/admin/disputes/:id` |
| `admin-settings` | `renderAdminSettings` | `/admin/settings` |
| `create-dispute` | `renderCreateDispute` | `/admin/test-dispute` |
| `policy` | `renderPolicy` | `/policy` |
| `wallet` | `renderWallet` | `/wallet` |

`render()` also implements **form-state preservation across re-renders** (line 4076): it snapshots
focus, selection range, and the value of every `#app input[id]|textarea[id]|select[id]`, restoring
text values only where the new field is empty or at its `defaultValue`. This is the client-side
mitigation for the admin-notes-wipe bug (R4); the rebuild replaces it with controlled React state
plus a body-mounted modal (see §7).

---

## 3. State machines

### 3.1 Dispute status (`d.status`)

`active` → `pending` → `accepted` → `resolved` | `closed` | `rejected`, with `arb` used by some
badge paths. Tier is tracked separately (`d.tier` ∈ 1|2|3).

| From | To | Trigger | Source |
|---|---|---|---|
| `active` (T1) | `pending` (T2) | `tierExpiry` lapse (auto-escalate) or manual escalation | 4211, 2243 |
| `pending` (T2) | `accepted` | both parties accept a conditional agreement | 2196 |
| `pending` (T2) | `resolved` | both accept a non-conditional agreement; admin auto-enforce after `autoEnforceDays` | 2207, 4232 |
| any | `pending` (T3) | `handleSelectArb` / return-rejection escalation | 2718, 1553 |
| T3 | `resolved` | disbursement, fallback default, or unpaid-fee Tier-2-binding | 3079, 4133, 4243 |

Tier-3 escalation additionally sets `isFrozen=true`, `settlementStatus='FROZEN'`,
`fulfillmentFlowStatus='LOCKED_PENDING_ARBITRATION'`, `tierExpiry=null`, and **zeroes the proposal
quota** (line 2721).

### 3.2 Arbitration (`d.arbitration.status` and `d.arbitration.t3.status`)

Two objects advance semi-independently in the source. The rebuild collapses them into one
`arbitrations.status` column (deviation logged).

`arbitration.status`: `fee_pending` → `evidence_collection` → `in_review` → `awarded`; plus
`expired_unpaid` (4243).

`t3.status`: `awaiting_fee` → `evidence_gathering` → (`awaiting_supplemental`) → `transmitted` →
`ruling_delivered` | `t3_conditional` → `executed`.

Critical v220 behaviour (lines 2902–2905): **internal arbitration never reaches `transmitted`
through the normal route**, so the ruling module unlocks on evidence completion instead:

```
rulingUnlocked = (status ∈ {transmitted, awaiting_supplemental})
              OR (isInternal AND (bothSubmitted OR respondingSlaExpired))
```

### 3.3 Condition status (canonical v205–v220 shape, line 240 of the master prompt; implemented at 4598–4862)

`pending` → `submitted` → `verified`; `submitted` → `rejected` → `pending` (resubmit);
second rejection → `admin_review`; `pending_prereq` → `pending` on prerequisite verification;
any → `void` (clean slate / admin cancel) or `waived`.

The escrow gate is a **logical AND over all non-`void`, non-`superseded*` conditions**
(`verified || waived`) — lines 4616–4626.

### 3.4 Return logistics

`awaiting_buyer_dispatch` → `return_in_transit` → `completed` | `return_rejected` → (resubmit)
`return_in_transit`. Guards: no dispatch unless `awaiting_buyer_dispatch`/`return_rejected`
(3493); no seller confirm/reject unless `return_in_transit` (3513, 3628); the cross-tab merge
refuses to regress the status (`_regress`, line 937).

### 3.5 Fulfillment (legacy single-condition track)

`FUL_STEPS` (line 329) = `pending → acknowledged → in_progress → proof_submitted → verification →
verified`, plus `failed`, `return_rejected`, `frozen`, `auto_ack`, `auto_verify`. Labels at line 330.

---

## 4. Configuration registry (from `getSettings()`, line 440)

Every key found in the defaults literal, with the admin-UI input id where one exists:

| Key | Default | Admin input | Notes |
|---|---|---|---|
| `tier1Hours` | 24 | `s-t1` | Tier-1 negotiation window |
| `tier2Days` | 7 | `s-t2` | Tier-2 response window |
| `t3EvidenceHours` | 72 | `s-t3ev` (48) **and** `s-t3ev2` (72) | **Two inputs write one key** — split in rebuild |
| `t3CoolingOffHours` | 24 | `s-t3co` | |
| `conditionFulfillmentHours` | 48 | `s-cfh` | |
| `t2EvidenceHours` | 48 | `s-t2ev` | |
| `tier2FeePercent` | 0.5 | `s-t2fp` | |
| `tier2FeeMinNGN` | 10000 | `s-t2ln` | |
| `tier2FeeCapNGN` | 25000 | `s-t2fc` | |
| `t3InternalThresholdNGN` | 500000 | `s-t3th` | Below → internal arbitration |
| `t3InternalFeePercent` | 1 | `s-t3ip` | |
| `t3InternalFeeFlatNGN` | 25000 | `s-t3if` | |
| `t3ExternalFeePercent` | 1 | `s-t3ep` | |
| `t3ExternalFeeMinNGN` | 50000 | `s-t3em` | |
| `allowConcurrentTier2Conditions` | true | toggle | Hides Append mode when false |
| `resolvedRetention` | 20 | `s-rret` | |
| `autoPurgeResolved` | false | toggle | |
| `ackHours` | 48 | `s-ack` | |
| `verifyHours` | 72 | `s-ver` | |
| `trackHours` | 72 | `s-trk` | |
| `confirmHours` | 72 | `s-cnf` | |
| `autoReleaseHours` | 48 | `s-arh` | **rendered but never saved** in source |
| `replacementAutoReleaseHours` | 72 | `s-rah` | **rendered but never saved** in source |
| `autoEscalate` | true | toggle | |
| `autoApply` | true | toggle | |
| `maxProposalsPerParty` | 2 | `s-mpp` | |
| `proposalQuotaEnabled` | true | toggle | |
| `negotiationExpiryDays` | 7 | `s-ned` | |
| `sellerAcceptWindowHours` | 48 | `s-saw` | |
| `revisionMaxCount` | 2 | `s-rmc` | |
| `revisionHoursDefault` | 168 | `s-rhd` | |
| `autoEnforceDays` | 7 | `s-aed` | |
| `tier2ChargePercent` | 10 | `s-t2c` | |
| `escalationFeeRate` | 0.0025 (duplicate key later sets 0.01) | `s-esr` | **Duplicate key in source** — rebuild uses 0.0025 |
| `escalationFeeMin` | 5000 | `s-esm` | |
| `escalationFeeCap` | 10000 | `s-esc` | |
| `tier2ConsentHours` | *absent* (`|| 24` everywhere) | `s-t2consent` | Rebuild adds it explicitly, default 24 |
| `nicarbEmail` | `submissions@nicarb.org` | — | |
| `t3Agencies` | derived | `s-t3ag` | `Name|email` per line |
| `conditionVerifyHours` | 72 | — | |
| `conditionConfirmHours` | 48 | — | |
| `maxCounterProposalsPerTier` | 2 | — | |
| `arbFees` | `{buyer:25000,seller:25000,split:50000}` | — | dead data |
| `arbTimers` | `{daysToSelectArbitrator:3,daysToPayFee:5,tier3PaymentHours:48}` | — | dead data |
| `tier3ArbitrationFeeCap` | 100000 | — | never applied in source |

---

## 5. Timers and scheduled sweeps

All timers in the source are **client-side `setInterval`** and only run while a tab is open. The
rebuild replaces every one of them with a DB-backed server scheduler (see `ARCHITECTURE.md`).

| Source timer | Period | Responsibility | Line |
|---|---|---|---|
| `timerInterval` | 1000 ms | repaint `.live-timer`; **duplicate** Tier-1 auto-escalation (hard-coded 7-day T2 expiry, no active-revision guard) | 4071 |
| `chatPollInterval` | 2000 ms | `syncFromStorage()` cross-tab merge | 4071 |
| `checkFulfillmentDeadlines` | 5000 ms (+1500 ms warm-up) | consent-window auto-accept; T3 counterparty-evidence expiry; dossier-ready; supplemental SLA expiry; cooling-off auto-disburse; condition-breach fallback; buyer-return-track SLA; ack/completion/verify deadlines; auto-verify | 4084 |
| background escalation | 5000 ms | Tier-1 expiry (with active-revision 24 h extension); admin auto-enforce; Tier-3 unpaid-fee binding; revision acceptance-window expiry; work-deadline breach flag; auto-release after inspection window | 4208 |
| transmission theatre | 3 × 1200 ms | staged button labels before commit | 2995 |
| internal auto-route | `setTimeout(…, 0)` | render-time internal "transmission" mutation | 2891 |

Deadline formulas:

| Deadline | Formula | Line |
|---|---|---|
| `tierExpiry` (T1) | `now + tier1Hours·h` | 2004 |
| `tierExpiry` (T2) | `now + tier2Days·d` | 4212 |
| `sellerAcceptDeadline` | `now + ackHours·h` | 2068 |
| `revisionDeadline` | `now + hours·h` (recomputed on counter) | 2068, 2497 |
| buyer return track | `now + 48 h` (hard-coded) | 1224 |
| `sellerConfirmDeadline` | `now + conditionConfirmHours·h` | 1290 |
| `autoReleaseDeadline` | `now + replacementAutoReleaseHours·h` | 3473 |
| `consentDeadline` | `now + tier2ConsentHours·h` | 1018 |
| T3 responding window | `now + t3EvidenceHours·h` | 3355 |
| T3 cooling-off | `now + t3CoolingOffHours·h` | 3063 |
| T3 condition | `now + value × unit(1|24|168) h` | 3049 |
| condition unlock SLA | `now + hours·h`, **starting at unlock** | 4778 |
| bounce-limit admin review | `now + 48 h` (hard-coded) | 4812 |

---

## 6. Fee formulas

| Fee | Formula | Line |
|---|---|---|
| Tier 2 | `clamp(round(TV × tier2FeePercent%), tier2FeeMinNGN, tier2FeeCapNGN)` | 4901 |
| Escalation | `clamp(round(TV × escalationFeeRate), escalationFeeMin, escalationFeeCap)` | 4903 |
| Tier 3 external | `max(round(TV × t3ExternalFeePercent%), t3ExternalFeeMinNGN)` — **no cap** | 4905 |
| Tier 3 internal | `max(round(TV × t3InternalFeePercent%), t3InternalFeeFlatNGN)` | 4906 |
| Transaction fee | `round(gross × 2.5%)` per party | 4994 |

`calcSplit(type, amount)` (line 774) — the canonical allocation:
`revision|replacement → {buyer:0, seller:amount}`; `discount_refund|cancellation → {buyer:amount, seller:0}`.

---

## 7. Validation rules (complete list is in `VALIDATION_RULES.md`)

Highlights that gate state transitions:

| Rule | Message | Line |
|---|---|---|
| Dispute description | `Describe the issue (min 10 chars)` (UI hint says 20) | 2000 |
| Admin notes | `Admin notes required (min 20 chars)` | 3688 |
| Admin condition | `Condition required (min 10 chars)` | 3686 |
| Guardrail checkbox | `Please tick the guardrail confirmation before attaching a condition.` | 3687 |
| Fee-bearer split | `Total fee allocation must equal exactly X. Current sum: Y.` / `✓ Valid — total equals X` | 2979 |
| Fee allocation rows | `Total allocation must equal exactly X. Current sum: Y.` | 4590 |
| Financial allocation | `Buyer (X) + Seller (Y) must equal escrow Z. Currently: W` | 2495 |
| Ruling confirm | `Type CONFIRM exactly to proceed.` | 3037 |
| T3 condition text | `Describe the arbitrator condition (min 10 chars) or set assignment to "No condition".` | 3050 |
| Transmit privilege | `Forbidden: dossier compilation & transmission is reserved for the requesting party (X) or an admin.` | 2986 |
| Transmit SLA lock | `Forbidden: the opposing party still has HH:MM:SS to submit evidence.` | 2994 |
| Evidence after expiry | `Your evidence window has expired — arbitration is proceeding without it.` | 3320 |
| Proof (condition) | `Attach at least one proof file or add a note.` | 4762 |
| Internal arbitration cap | `Internal arbitration is only available for disputes below X.` | 2716 |

---

## 8. Secrecy model (sealed evidence vault)

Implemented twice for defence in depth (lines 2802–2804 and 3228):

```
sealed = award exists OR t3.status ∈ {transmitted, ruling_delivered, t3_conditional, executed}
admin              → sees everything, always
party, sealed=false → sees only rows where from == own role
party, sealed=true  → sees everything
```

v218 rule (line 3216): generating a platform dossier does **not** set `evidenceBy`, does not count
toward evidence totals, and does not satisfy the both-submitted transmission/ruling gate.

Vault deletion (line 3236): allowed only while unsealed, only for your own non-dossier uploads
(admin may delete any non-dossier item).

---

## 9. Copy strings

Every user-visible string in the source has been catalogued and lifted into
`packages/shared/src/strings.ts`, which is the single i18n source consumed by the server (chat
system messages, error envelopes) and the clients (labels, toasts). Notable families:

- System chat prefixes: `[CLEAN SLATE]`, `[SEQUENCE LOCKED]`, `[AUTO-ACCEPT — CONSENT WINDOW LAPSED]`,
  `[FINAL ADJUDICATION EXECUTED]`, `[ARBITRATION DEFIED — DEFAULT RULING EXECUTED]`,
  `[CONDITION ESCALATED — REPEATED REJECTIONS]`, `[TIER 3 DISPATCH — TRUSTEDPAYER CERTIFIED]`, …
- Branding (v216): `sender_authority: "TrustedPayer Dispute Resolution Engine"`, the certification
  statement, filenames `TrustedPayer_Certified_Dossier_{id}_{ref}.json` and
  `TrustedPayer_Certified_Dossier_{id}.html`.
- Badge labels: `Evidence Submitted` / `Awaiting Evidence` / `Skipped/Expired` / `SLA EXPIRED`,
  urgent colouring under 12 h.

---

## 10. Defects found in the source

These were discovered during reverse-engineering. Each is either **preserved deliberately** (because
it is load-bearing behaviour) or **fixed** — every fix is recorded in `MIGRATION_NOTES.md`.

| # | Defect | Line | Disposition |
|---|---|---|---|
| 1 | `handleSendRevision` references an undeclared `type` → throws mid-mutation | 2419 | Fixed |
| 2 | `submitT2ReturnRejection` references undefined `_rjFiles` → throws before `save()` | 1490 | Fixed |
| 3 | `t3EvidenceHours` written by two admin inputs with different defaults | 3986/3988 | Split into two keys |
| 4 | `escalationFeeRate` declared twice in the defaults literal | 440 | Single key, 0.0025 |
| 5 | `t3SyncSuppState` restores to `'transmitted'` when `_preSuppStatus` is missing | 2750 | Fixed (monotonic `sealedAt`) |
| 6 | `awaiting_supplemental` absent from the sealed set → vault un-seals mid-case | 2803 | Fixed (`sealedAt`) |
| 7 | Evidence `fileId` (`EV_<n+1>`) collides after deletions; "hash" is `Math.random()` | 3343 | UUID + real SHA-256 |
| 8 | Disbursement records the fee split but never moves wallet money | 3079 | Fixed (ledger posts) |
| 9 | Defiance penalty deducted from the defier but credited to no one | 4132 | Credited to platform |
| 10 | `resolution.type='external_ruling'` hard-coded for internal rulings | 3081 | Fixed |
| 11 | Two divergent breach outcomes (sweeper fallback vs admin button original award) | 4121/2960 | Unified |
| 12 | `App._t3ruling` / `App.pendingT3Proof` are cross-dispute globals lost on reload | 3025 | Server-side staging |
| 13 | Auto-verify sweep releases funds without consulting `t2EscrowHold` | 4187 | Gate applied |
| 14 | Two Tier-1 escalation sweeps with different T2 expiry (7 d vs `tier2Days`) | 4071/4212 | Single scheduler job |
| 15 | `getRoleTypes()` always called with no argument → seller sees buyer labels | 954 | Role passed |
| 16 | `pq.maxAllowedPerParty` never assigned → `undefined` in four strings | 1029 | Fixed |
| 17 | Raw `innerHTML` interpolation of user text (stored XSS) | throughout | React escaping + server sanitisation |
| 18 | Base64 attachments persisted into `localStorage` | 692 | Object storage + metadata rows |
| 19 | `counter-proposal` bound twice in `attachEvents`; later binding wins | 1895/1917 | Single handler |
| 20 | Tier-3 conditional flow has no bounce limit (only Tier 2 does) | 3126 | Bounce limit applied at both tiers |
| 21 | Tier-3 lock banner renders even after the case is executed | 2809 | Gated |
| 22 | `d-pct` percentage control is never applied to any computation | 613 | Applied |
| 23 | `updateProposeCalc` inverts `calcSplit` for refund/cancellation | 614 | Single formula |
| 24 | Duplicate `discount_refund` option values in three selects | 605, 1417 | Deduped |
| 25 | Counter-proposal restarts the fulfilment clock before acceptance | 2497 | Clock starts on acceptance |

---

## 11. Entity inventory → schema mapping

| Source structure | Rebuild table |
|---|---|
| `App.transactions[]` | `transactions` |
| `App.disputes[]` | `disputes` (+ `version` for optimistic concurrency) |
| `d.chat[]` | `messages` (`text` nullable, `is_file`, `file_id`, `is_system`, `is_nodal`) |
| `d.proposals[]`, `d.activeProposal`, `d.activeRevision` | `proposals` (single-state work proposals flagged `is_active`) |
| `d.adminResolution` | `admin_resolutions` (+ `proposedChanges` → `proposals` with `track='proposed_changes'`) |
| `d.adminResolution.conditions[]`, `t3.conditions[]`, `d.t1ReturnTrack` | `conditions` (one unified table, `tier` discriminator) |
| `d.evidenceVault[]` | `evidence_files` |
| `d.arbitration` + `.t3` | `arbitrations` (+ `arbitration_comms`, `supplemental_requests`) |
| `t3.counterpartyDeadline/…` | `evidence_windows` |
| `App.settings` | `config` (key/value JSONB, audited) |
| `d.rejectionHistory[]`, chat `[TAG]` audit lines | `audit_events` |
| `Wallet` (`tp_wallet`) | `wallet_accounts` + `ledger_entries` |
| `d.tier2Lien`, `d.escalationFee` | `liens` |
| `d.settlement` (model 4) | `settlements` |
| — (new) | `users`, `api_keys`, `webhook_subscriptions`, `webhook_deliveries`, `notifications`, `idempotency_keys`, `jobs` |
