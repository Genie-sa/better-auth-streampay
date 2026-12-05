# Payments state machines

This document lists every state machine in the payments engine (`src/payments/`), including the
ones that exist only as a combination of columns or JSON journals: the states, the transitions and
the code that performs each. The rules behind the transitions are in
[`payments-design.md`](payments-design.md); P1 to P8 are its [money rules](payments-design.md#money-rules).
It mirrors `docs/state-machines.md`, which covers the StreamPay plugin.

Keep this file in sync with the code. A change to a status value, a journal rule, a lease rule or a
version-guarded write updates the matching table here and adds a regression test under
`tests/payments/`.

## Conventions

- **Guarded write** means `mutateOrder` (`plugins/order-store.ts`): read the row, compute a patch
  from it, and write with `adapter.incrementOne` where `version` equals the version read. A miss
  re-reads and recomputes, up to three times. Every order write except the first insert goes
  through it, and every guarded write keeps the due-work columns in step (section 9).
- **Unique insert** means `insertUnique` (`plugins/order-store.ts`): insert, then read the key back.
  The oldest row wins and a younger duplicate deletes itself; a unique-constraint violation
  (`core/unique.ts`) is a lost race, never an error. The schema declares `orderReferenceId`,
  `returnTokenHash` and the webhook `dedupKey` unique, so SQL databases settle the race; the memory
  adapter, which enforces nothing, is settled by the read-back.
- **Fact** means a verified statement about money or status, produced by `snapshotFacts` or
  `operationFact` (`plugins/reconcile.ts`) and applied by `reduceFacts` (`plugins/order.ts`) inside
  the guarded commit (`plugins/commit.ts`).
- **Ledger key** means `${provider}:${kind}:${operationId}` (`core/ledger.ts`). The ledger lives in
  `gccPaymentOrder.appliedOperations`: the provider's latest accepted non-money status, whether the
  provider ever closed the payment, one entry per ledger key, what the `voided` callbacks announced,
  a standing discrepancy block, the discovery marker, and the operator audit lists
  (`plugins/ledger.ts`).
- **Request key** means the idempotency key the engine derives for a provider request and persists
  before dispatch: for the checkout (`checkoutAttempt.requestKey`) and per money command
  (`moneyCommands[].requestKey`). Adapters report it back (`PaymentOrderState.requestKey`).
- **Stored formats.** Every journal reader accepts only the current format and throws on anything
  else, so an unreadable journal stops money from moving.

## Inventory

| # | Machine | Kind | State lives in | Main code |
| --- | --- | --- | --- | --- |
| 1 | Order status | Explicit `status` | `gccPaymentOrder.status` | `core/status.ts`, `plugins/order.ts` |
| 2 | Money balances and ledger | Derived from the ledger | amount columns, `appliedOperations` | `plugins/ledger.ts`, `plugins/order.ts`, `plugins/discrepancy.ts` |
| 3 | Refund lifecycle | Explicit per refund | refund ledger entries | `plugins/ledger.ts`, `plugins/money-state.ts`, `plugins/reconcile.ts` |
| 4 | Checkout | JSON journal plus claim | `checkoutAttempt` | `plugins/checkout-attempt.ts`, `plugins/checkout.ts` |
| 5 | Money command | JSON journal plus dispatch lease | `gccPaymentOrder.moneyCommands` | `plugins/money-command.ts`, `plugins/refund-command.ts`, `plugins/admin.ts` |
| 6 | Webhook inbox event | Explicit `status`, plus lease | `gccPaymentWebhookEvent` | `plugins/webhook-events.ts`, `plugins/webhooks.ts` |
| 7 | Callback outbox | JSON queue plus lease, due column | `callbacks`, `callbacksDueAt` | `plugins/callbacks.ts` |
| 8 | Return redirect | Request-scoped decision | return token hash, `redirectUrls` | `plugins/checkout.ts` (`resolveReturnDestination`) |
| 9 | Due work | Indexed due columns | `nextReconcileAt`, `reconcileAttempts`, `callbacksDueAt` | `plugins/schedule.ts`, `plugins/sweeper.ts` |

## 1. Order status

| Class | Status | Meaning |
| --- | --- | --- |
| Open | `new` | Checkout reserved or created; payable. Failed attempts on a payable checkout stay `new`. |
| Open | `approved`, `updated` | Provider-reported intermediate states. |
| Paid | `authorised` | Authorised, not captured (manual capture). |
| Paid | `partially_captured`, `fully_captured` | Derived from captured money. |
| Paid | `partially_refunded`, `fully_refunded` | Derived from settled refunds. |
| Dead | `declined`, `expired`, `canceled` | The checkout can no longer be paid. |
| Terminal | `voided` | An authorised or captured payment was reversed. A sink. |
| Terminal | `closed` | The provider reports no further money operations. Once reported it holds; only a reversal outranks it. |

`canTransition` (`core/status.ts`) is the only transition table for provider statuses. A status fact
is recorded as the provider's status only when `canTransition(current, target)` allows it from the
status derived so far; otherwise a regression is logged and the status kept. Money statuses are
never written by a status fact: they are derived. A `closed` report is recorded on the ledger
(`closed: true`) whenever it arrives and is never undone.

`deriveStatus` computes the status in every write, after all of the batch's facts are merged. The
first match wins:

1. any recorded reversal: `voided`, whatever was refunded beside it;
2. a provider `closed` report, ever: `closed`;
3. refunded money: `partially_refunded` or `fully_refunded`;
4. captured money: `partially_captured` or `fully_captured`;
5. otherwise the provider's latest accepted status.

Money outranks a stale dead status, and paid statuses never move back to `new`, `declined` or
`expired`. Steps 1 to 4 read only the merged ledger, so the same facts give the same status in any
order; step 5 depends on the order of non-money reports. A refunded and voided payment reads
`voided` with both balances (a 10,000 capture, a 3,000 refund and a 7,000 void read
`refundedAmountMinor: 3000`, `voidedAmountMinor: 7000`). `onAuthorized` is owed when the order became
authorised; `onDeclined`, `onExpired` and `onCanceled` only when the batch ends in that status.
Nothing moves a status back to `new`: an order reference has one provider checkout (section 4).

## 2. Money balances and ledger

The ledger keeps the latest evidence about each provider operation by native ID. The amount
columns are a pure function of the ledger and the money command journal (`deriveMoney`),
recomputed and written in every guarded write and never incremented.

| Balance | Formula |
| --- | --- |
| `captured` | Sum of every capture's booking (its largest reported amount, or the proven amount while disputed) |
| `refunded` | Sum of every refund's settled money (its floor while it has a money state) |
| `pendingRefund` | Sum of every open refund's largest open amount, plus the unsettled rest of every partial success and the reserved part of every disputed claim |
| `voided` | Sum of the void shares below |
| `canceled` | `amountMinor − captured` once any void is recorded, else 0 |

**Voids book what remains.** Let `claimed` be the amount of pending refund commands, operator refund
holds not yet recorded, and completed refund commands whose attribution is `unproven` (section 5),
and `available = captured − refunded − pendingRefund − claimed`. Voids with an explicit amount take,
in ledger-key order, `min(amount, available left)`. A void reported only through the status is
recorded under `<paymentId>:status-void` and takes everything left, but only while no explicit void
is recorded. A void that an open refund or claim kept from booking stays an obligation: once that
refund fails or the claim is released, the same write books the rest. A refund recorded after a void
lowers the void's share, and the next `voided` callback reports the negative change. A Moyasar void
is one `voided` operation at the payment's amount: with nothing captured the order becomes `voided`
with no money moved.

Invariants, enforced inside `reduceFacts` (a violation throws and nothing is written):

- `captured + canceled ≤ amountMinor`;
- `refunded + pendingRefund ≤ captured`, and `voided ≤ captured − refunded − pendingRefund` by
  construction;
- every operation is in the order currency (`AMOUNT_MISMATCH` otherwise).

`refundableMinor(order)` is `captured − refunded − pendingRefund − voided − claimed`, less a standing
unexplained refund hold. A pending command whose operation the ledger shows but cannot attribute
counts twice, and so does an unproven command, until the attribution is resolved. An order is paid
(`isPaidOrder`) while `captured − voided` is above 0 or it is `authorised`; the checkout answer and
the return redirect decide "paid" by this alone. A checkout's `expiresAt` only moves earlier
(`earlierExpiry`).

`snapshotFacts` rejects a snapshot that does not describe this order: another `providerOrderId` or
`requestKey` (`assertReconcileTarget`), or another amount or currency (`AMOUNT_MISMATCH`, no block).
It raises a discrepancy for more captured than the amount (also `AMOUNT_MISMATCH`), totals that
disagree with the operations (for an incomplete snapshot, only operations above the totals), and
money without operation IDs. Command recovery runs the same checks before it uses a snapshot.

**Order independence, and its limits.** Merging a report is commutative, associative and idempotent:
the largest amount wins, a success outranks a failure, failure reports are kept whole as a set, an
explicit void amount outranks a status-only report, two values of an identity field are kept as a
conflict, and two commands reported for one refund are kept as a dispute. A reference-only
attribution is not merged: every write derives it again. So the same reports in any order, repeated
or split across writes, end in the same balances, money status and refundable amount. What can
differ:

- **Provider statuses**, as above.
- **The journal's shape.** A command a reference-only match completed before a second candidate
  appeared is `completed` and `unproven`; one whose write saw both is still `pending`. Both reserve
  the same amount.
- **Intermediate callbacks.** A delivered callback is never taken back, so the sequence depends on
  what each write saw. The sums converge: the `voided` deltas add up to `voidedAmountMinor`, the
  capture and refund deltas to each operation's final amount, and the last callback's `totals` are
  the final balances.
- **Discrepancies.** Whether a block is raised depends on what one read reports. A block never
  changes a balance.

**Discrepancy block** (`discrepancy`, P8). One block per order, with parts that clear separately:

| Part | Raised by | Cleared by |
| --- | --- | --- |
| Required IDs and evidence (`refundIds`, `voidIds`, `refundEvidence`, `voidEvidence`) | a rejected observation's live money, a typed error's IDs and `evidence`, a settlement write the stored money rejects | a complete pass planned against the generation that covers each ID, or the operator lift |
| `unexplained.{refunds,voids}` | totals above the operations a read lists | the operator lift only |
| `unshown` | a complete read that omits or underreports settled refunds booked before it | a complete read that shows them again, or the lift, which acknowledges them |
| `captures[id]` | copies that disagree on a gross capture | a confirming whole pass, or `resolve-capture`; never a lift |

Every raise mints a new `generation` and joins its evidence into the standing block. The block goes
when its last part goes. `reason` and `observedAt` describe the latest raise. While it stands, new
refunds and voids and every re-send answer 409 `PROVIDER_DISCREPANCY`, and the order stays due.

**Discovery marker** (`incompleteRead { generation, observedAt, confirmedAt? }`, design
"Eventual discovery"):

| From | Event | To |
| --- | --- | --- |
| none | an incomplete read, a lookup without a usable order, an incomplete rejected observation, or dropped capture evidence that differs from the booking | unconfirmed |
| unconfirmed | another incomplete read | unchanged (nothing written) |
| unconfirmed | a complete pass planned against its generation | confirmed (`confirmedAt`) |
| confirmed | a complete pass planned with that confirmation, started at least 5 minutes after it | none |
| confirmed | an incomplete read | unconfirmed, new generation |

## 3. Refund lifecycle

One ledger entry per native refund ID, keyed `<provider>:refunded:<id>`. The entry keeps its
evidence per state instead of a single state:

- `open`: the largest amount reported `pending` or `unknown`, marked `unknown` once any open report
  said so, with the request key and merchant reference those reports recorded;
- `succeeded`: the largest amount reported `succeeded`, with its merged identity;
- `failed`: every distinct failure report kept whole, `{ amountMinor, requestKey?, reference? }`;
- `request`: the engine command the refund answers (P5): `{ key, reference }` when evidence ties it
  (the command's own reply, its key, a lookup that proves it, an operator's naming);
  `{ key, reference, inferred: true }` when a merchant reference alone does, derived again in every
  write; `null` for a dispute between two commands;
- `owner`: an operator's ownership decision (a command, or none), which outranks `request`;
- `money`: the refund's money state, absent while the evidence alone decides the refund;
- `announced`: what its callbacks announced, so each is owed once.

The money state (`RefundMoney`), changed only by `transitionRefund`:

- `floorMinor`: money durably settled, what the refund callbacks announced. It never decreases.
- `claimMinor`: the largest credible claim, at least the floor.
- `generation`: changes whenever the claim grows, the floor changes or a contradiction appears.
- `disputed`: the evidence contradicted itself (design "Disputed refunds"). The floor stays
  settled, the rest of the claim is reserved, and only an operator's decision on the current
  generation ends it.
- `resolvedMinor`: the claim a resolution covered. The floor settles it and the rest is released;
  money claimed above it later stays reserved until its own evidence or decision.
- `decision { settledMinor, coveredMinor, basis, generation, superseded? }`: the latest
  `resolve-refund` decision (design "Final-settlement decisions").
- `omitted { observedAt, claimMinor, generation }`: a whole pass no longer listed this open refund.
  Any later report of it removes the mark.
- `acknowledged { resolution, amountMinor }`: a lift acknowledged this settled refund as unshown, at
  most at the amount the hold reviewed.

In stored JSON, `succeeded` is the figure the order books settled; when the provider's own success
report differs (a frozen dispute whose floor is below it), the report is stored under `reported` and
read back as the evidence.

`refundView` derives the state from all of it. A failure counts only when one report suffices
(P2).

| Evidence | Derived state | Money |
| --- | --- | --- |
| a success at the largest live amount | `succeeded` | in `refunded` |
| a success below the largest live amount, no sufficient failure | `succeeded`; the rest stays reserved | success in `refunded`, rest in `pendingRefund` |
| a partial success and a sufficient failure | `succeeded`; the rest is released | success in `refunded` |
| a partial success at exactly a `partial` decision | `succeeded`; the rest of the covered claim is released | success in `refunded`, any uncovered part in `pendingRefund` |
| a disputed claim | `pending` at the claim | floor in `refunded`, claim − floor in `pendingRefund` |
| a dispute decided on its current generation | `succeeded` at the floor, or `failed` when the whole claim failed with nothing settled | floor in `refunded`; the rest of the resolved claim released |
| an omitted open refund and an `omitted` decision | `failed` at 0, or `succeeded` at the floor | floor in `refunded`; the omitted claim released |
| open reports and a sufficient failure | `failed` | the reservation is released |
| failure reports only | `failed` | none |
| open reports, no sufficient failure | `pending` or `unknown` | in `pendingRefund` |

The requested amount is the largest live report; a failure report never raises it. A failure that
proves nothing stays recorded and the money stays reserved. Because each state's evidence only grows
and the derived state reads all of it, reports in any order give the same state.

| Callback | Owed when | ID |
| --- | --- | --- |
| `refundPending` | the refund is first open | `<provider>:refunded:<id>:pending` |
| `refunded` | the refund succeeds; again with the delta if a larger success is reported | `…:succeeded`, then `…:succeeded:<total>` |
| `refundFailed` | a failure releases money (the requested amount, none when 0, or the unsettled rest); again with the delta if a later report releases more | `…:failed`, then `…:failed:<total>` |

A native ID names one refund for its whole life (design "Contract"), so a refund never reopens: a
refund after a failed one has its own ID.

Open refunds settle only on provider evidence (P2). Each reconciliation reads them with
`fetchRefund` and, for each that names its engine request, asks `findRefund` (P5); `absent` is not
failure. A refund with no `request` (a dashboard refund) or a disputed one is logged on every pass
and settles only through provider evidence. The refund allowance (`refundAllowanceUsed`) is used by
any refund that is not `failed`, and by an unresolved refund command. When
`capabilities.multipleRefunds` is false (Moyasar), a second refund is refused with
`REFUND_LIMIT_REACHED`.

## 4. Checkout

An order reference has exactly one provider checkout. `checkoutAttempt` holds
`{ hash, requestKey, tokenNonce, startedAt, result?, hooked?, processingToken?, processingUntil? }`.
`hash` fingerprints the canonical request, owner and redirect destinations. `startedAt` is the first
create and anchors the provider's create replay window. The return token is derived from
`tokenNonce` with the server secret, so only the nonce and the token's hash are stored, and an
identical create can be replayed with the same return URL.

| State | Shape | Entered by | Next |
| --- | --- | --- | --- |
| Reserved | no `result`, live claim | `reserveCheckoutOrder` inserts the row (unique insert on `orderReferenceId`) with the amount, currency, owner, reference, URLs, request key and token hash | create |
| Rejected | row deleted | the provider definitively refused the initial create (`discardRejectedCheckout`) | the reference is free |
| Uncertain | no `result`, claim lapsed | the create call's outcome was lost | `recoverCheckout` |
| Created | `result`, not `hooked` | `recordCheckoutResult` records the provider IDs (create-result CAS on the claim and request key) | `deliverCreatedHook` |
| Finished | `result`, `hooked` | the hook ran (or none is configured, or the checkout was declined or dead) | every later request is a replay |

- Same reference, same hash: answer about the same checkout. Same reference, other hash, owner,
  provider, amount or currency: `CHECKOUT_CONFLICT`.
- The response is a union on `outcome`, classified from the current row: `payable` (with
  `checkoutUrl`), `paid`, `pending`, or `closed` (`status` is `declined`, `expired`, `canceled`,
  `voided` or `closed`). An unverifiable read answers `pending`, or 409 once the checkout is past its
  expiry. A create response that is not plainly payable (captured or declined at create, or a replay
  reporting the charge's current state) is reconciled before the answer.
- Recovering an uncertain create starts from a provider order a webhook already bound to the row,
  then from `findCheckoutsByReference`, then from a same-key replay inside the window (design
  "Create idempotency"); otherwise the answer is 409 with the reason. A recovered checkout is
  recorded like a fresh one (`onCheckoutCreated` runs with `recovered: true`) and then reconciled.
- A create-time decline goes through `reduceFacts` and the outbox, so `onDeclined` fires once even
  when a webhook reports the same decline.
- The integration hook (`onCheckoutCreated`) runs under the attempt's claim (`processingToken`, 5
  minutes), renewed every 100 seconds while the hook runs, so a retry of the same checkout answers
  409 instead of starting a second invocation.

## 5. Money command

`moneyCommands` is a JSON list of `{ key, hash, id, state: "pending" | "completed" | "released", ... }`,
keyed by operation and merchant reference (`merchantRefundId` for refunds, at most 50 characters;
the provider order for void and cancel). `id` is the reservation's own ID: operators resolve a
command by it, because a released reference can name a new command. `hash` fingerprints the
canonical input, which includes the target provider order.

- A pending entry persists its identity in the reserving write, before dispatch: `operation`,
  `reference`, target `providerOrderId`, `requestKey`, `amountMinor`, `currency`, `reason`,
  `reservedAt` (never moves; it anchors the replay window), and the dispatch lease `token` and
  `leaseUntil`.
- A completed entry carries its saved response. An operator hold adds `awaiting` (the target, the
  named `refundId`/`refundIds`, `rejectedRefundIds`, and `reopened` for a hold the engine reopened).
  A reference-only completion adds `binding` (target, reference, request key, amount) and
  `unproven: true` while the reference no longer singles out the result's IDs. A refund saved as
  failed, or settled at live parts below its amount, keeps `failedTarget`.
- A released entry is keyed `released:<id>`, so it no longer holds the reference, and keeps any
  `disownedRefundIds`, `unshownRefundIds` and `actor`.

Every write that changes the journal re-derives the order (section 2).

| From | Event | To |
| --- | --- | --- |
| none | `reserve` with the same key and another hash, or a pending entry for another provider order | 409 `MONEY_COMMAND_CONFLICT` (P4) |
| none | `reserve`, and `check` passes on the latest row (balance, allowance, method rules; no block for a refund or void) | `pending`, holding the dispatch lease |
| `pending` | first dispatch definitively refused (throttling included) | removed, reference free; the same write re-derives the order and owed callbacks are delivered |
| `pending` | the call throws a typed discrepancy before dispatch | block recorded, then removed; 409 `PROVIDER_DISCREPANCY` without `commandId` |
| `pending` | reply verified, and the fresh row lets this command take its operations | `completed` with the saved response, in the write that records the facts |
| `pending` | the refund call answers `failed` with the requested amount or 0 | `completed`, `state: "failed"` (P2) |
| `pending` | a void reply names the reversal, or a void or cancel reply's observed order completes it | `completed`; 200 even when the follow-up read fails or a block stands after it (P7) |
| `pending` | outcome lost (thrown error, timeout, 5xx, `unknown`, inconsistent, or `failed` with another amount), or a void or cancel whose verifying read fails or lags | unchanged, lease ended; 409 `REFUND_OUTCOME_UNKNOWN`, `VOID_OUTCOME_UNKNOWN` or `CANCEL_OUTCOME_UNKNOWN` with `commandId` |
| `pending` | a reply after another worker took over, or after the reservation changed | unchanged; the reply's facts are recorded (P7) |
| `pending` | a reply or recovered result names an operation another command owns, or one the ledger keeps disputed | unchanged; money recorded without attribution; 409 `MONEY_COMMAND_CONFLICT` |
| `pending` | a typed discrepancy after dispatch, from the verifying read or a recovery lookup, or a settlement write the stored money rejects | unchanged; block recorded; 409 `PROVIDER_DISCREPANCY` with `commandId` (P8) |
| `pending` | a re-send claim or a recovery finds a standing block | unchanged, nothing sent; 409 `PROVIDER_DISCREPANCY` with `commandId` |
| `pending` | the ledger proves it (a void, a cancel, a refund carrying its key or identity, an ownership decision) | `completed` with the verified native IDs |
| `pending` | failures under its confirmed key prove the request failed, and no live refund carries the key | `completed`, `state: "failed"`, with `failedTarget` |
| `pending` | only a merchant reference ties a refund to it, on a keyed provider | unchanged |
| `pending` | only a unique merchant reference ties a refund to it, on a provider that takes several refunds | `completed` with `binding` and `unproven: true` |
| `pending` | only a unique merchant reference ties a refund to it, on a single-refund provider | `completed` with `binding`; the claim is released |
| `pending` | any read completes it while its dispatch may be active | `completed`, keeping the dispatch's token, lease and `reservedAt` until a read after the grace |
| `pending` | a `found` answer or reply on a refund another request's confirmed key claims | unchanged; both keys recorded as confirmed; an operator decides |
| `pending` | a read confirms its key on a refund disowned for a released command with the same key | unchanged |
| `pending` | recovery inside the lease or grace, no block | unchanged; 409 `REFUND_OUTCOME_UNKNOWN` |
| `pending` | recovery: `absent` or `inconclusive`, and a re-send is safe (P3) | dispatch claimed, balance and window re-checked, the identical request sent again |
| `pending` | recovery: the balance no longer supports the re-send, or the window closed | unchanged, read-only; 409 |
| `pending` | re-send definitively refused | fresh lookup: `found` completes it; otherwise unchanged, 409 `REFUND_OUTCOME_UNKNOWN` (P2) |
| `pending` | recovery: anything else | unchanged; 409 naming the operator |
| `pending` | an admin retry of a void or cancel inside the grace | unchanged; 409 `VOID_OUTCOME_UNKNOWN` or `CANCEL_OUTCOME_UNKNOWN` with `commandId` (P1) |
| `pending` | operator `not_applied`, no live carrier of its key (every observed-only carrier disowned) | `released` under its ID |
| `pending` | operator `not_applied` while a live refund carries its key, or `disownRefundIds` that name a confirmed carrier or leave an observed one out | unchanged; 409 `MONEY_COMMAND_CONFLICT` |
| `pending` | operator `applied` | `completed` with `resolvedByOperator` and `awaiting`; cleared in the same write when the ledger already matches |
| `pending` | operator `applied` naming IDs that conflict (P6), or a single recorded failure nothing proves | unchanged; 409 `MONEY_COMMAND_CONFLICT` |
| `pending` | operator `applied` naming a refund another request's confirmed key claims | `completed`, with an ownership decision (`overruledKeys`) |
| `pending` | `resolve-refund-owner` assigns refunds to it | decision recorded; completes when the refunds carry it (in full, as failed, or at the live parts) |
| `pending` | `resolve-refund-owner` assigns a carrier of its key elsewhere | the refund stops counting for it |
| `pending`, or completed with the dispatch fields | any operator decision during the lease or grace | unchanged; 409 `MONEY_COMMAND_CONFLICT` with `commandId` |
| `completed` + `awaiting` | the ledger records what clears the hold (P6) | `awaiting` cleared; the verified IDs saved |
| `completed` + `awaiting` | evidence that does not clear it (an anonymous failure, another request's record, a disputed record, a reference where P6 forbids it, a keyless named refund on a keyed provider) | unchanged |
| `completed` + `awaiting` | operator `applied` with new IDs (as a set) that nothing contradicts | `awaiting` and the result name them; `command: "updated"` |
| `completed` + `awaiting` | the command's own late reply or lookup | facts recorded; the result is not refreshed |
| `completed` + `awaiting`, every named refund moved no money, or reopened without named IDs | operator `not_applied` with no live carrier of its key | `released` (P6); while a carrier stands, 409 `MONEY_COMMAND_CONFLICT` naming it |
| `completed` with `failedTarget`, no `binding` | a live refund carrying its confirmed key that no other command owns and the result does not name | reopened: `awaiting` with `reopened: true`, result `pending`, amount reserved again, listed as `awaiting_reconciliation` |
| `completed` + `awaiting` with `reopened` | the live carriers add up, or an operator names or assigns every part | `completed` at the live parts |
| `completed` + `awaiting` with `reopened` | `resolve-refund-owner` gives the live carriers to no command | `completed`, `state: "failed"` again |
| `completed` with `failedTarget` | operator `applied` naming an ID the result does not name | a hold on the named refunds; `command: "updated"` |
| `completed` + `binding` | the reference still singles out the result's IDs | unchanged; the command's key reaching them drops the binding |
| `completed` + `binding` | operations carrying its key, or its own reply | the result names them; `binding` and `unproven` dropped |
| `completed` + `binding` | the reference no longer singles them out | `unproven: true`; amount reserved again, order due |
| `completed` + `unproven` | the reference singles them out again, on a single-refund provider | `unproven` cleared |
| `completed` + `binding` | operator `applied` naming exactly its IDs | an operator hold on them, cleared in the same write; `command: "updated"` |
| `completed` + `binding` | operator `applied` naming other IDs that nothing contradicts | a hold on them, the provisional IDs in `rejectedRefundIds` |
| `completed` + `binding` | operator `not_applied`, no live carrier | `released`; the provisional refunds stay booked |
| `completed` | retry with the same reference and input | the saved response replayed; no provider call |
| `completed` | operator `applied` with no IDs, or the IDs the result names | unchanged (an ownership decision when a read confirmed another key on a named refund) |
| `completed` without `awaiting` | operator `applied` with an ID the result does not name | 409 `MONEY_COMMAND_CONFLICT` |
| `completed` without `binding`, other than the releasable holds | operator `not_applied` | 409 ("already has a verified result") |
| `released` | operator `not_applied` / `applied` | unchanged / 409 |
| any | a refund ID with `not_applied`, or an ID `refundIdCarriesMoney` refuses | unchanged; 400 |
| any refund command | `resolve-refund-owner` naming an unrecorded refund, a released command, or a refund another command's result or hold names | unchanged; 409 (404 for an unknown command) |

**Dispatch lease (P1).** The reserving write takes a 60-second lease (`leaseUntil`) under a fresh
`token`. The sending worker renews it every 20 seconds while the provider call runs, only while the
entry still carries its token, and ends it when the call returns or throws. Every re-send first
claims the dispatch (`claimDispatch`): a guarded write that matches the entry's `token` and `hash`,
finds no live lease, no in-flight grace and no block, re-checks the operation (`checkRefund`,
`checkVoid`, `checkCancel`), and writes a fresh token and lease. Of two concurrent retries only the
winner sends. A release or completion matches the token it read, so evidence gathered for an older
dispatch never resolves a newer one.

Admin retries and the sweeper share one recovery (`recoverRefundCommand`). A void or cancel is
re-sent only by an admin retry; the sweeper settles them only from a verified read. While any
command on the order is `pending`, no other command sends a provider request
(`MONEY_COMMAND_CONFLICT`, naming the pending command's `commandId`). An operator hold or an unproven
command does not block new commands; it counts against the refundable balance, the single-refund
allowance and voiding instead. A refund the provider accepted as `pending` completes the command and
reserves the money (section 3), so the journal is not held while the refund settles. When two
workers settle the same command, the first write wins and the other answers with its saved result.

## 6. Webhook inbox event

`gccPaymentWebhookEvent.status`: `received`, `processing`, `processed`, `failed`, `ignored`.
`dedupKey` is `JSON.stringify([provider, deliveryId])` and is unique (unique insert).

| From | Event | To |
| --- | --- | --- |
| none | verified, not a handshake, payload recognised | `received` (sanitized payload only) |
| `received` / `failed` / lapsed `processing` | `claimWebhookEvent` (5-minute lease; the write also requires the stored lease to have lapsed) | `processing` |
| live `processing` | another copy of the delivery | unchanged (503 `WEBHOOK_PROCESSING`) |
| `processing` | every named order reconciled | `processed` |
| `processing` | no named order is known | `ignored` (200 `{ received, ignored }`) |
| `processing` | the provider throttled a re-read | `failed` (503 `PROVIDER_RATE_LIMITED`, a warning) |
| `processing` | any other failure | `failed` (500 `WEBHOOK_HANDLER_FAILED`) |
| `processing` | another worker took this worker's lease | unchanged, owned by the other worker (503 `WEBHOOK_PROCESSING`; this worker writes nothing more and never enters `onPayload`) |
| `processed` / `ignored` | redelivery | unchanged (200 `{ duplicate: true }`) |

Before anything is recorded, an unverified delivery gets 401, an unrecognised payload 400, and a
handshake 200 `{ handshake: true }`; the handshake's secret data goes to `handleWebhookHandshake` in
the same request and is never stored or logged.

Processing works from the stored payload, projected again on every read, so a retry or an operator
replay acts on what was verified, never on a new body. It resolves targets first:
`resolveWebhookTarget` when the adapter has it (`null` means no checkout; the resolved provider order
and local reference replace the payload's on the inbox row, which stays empty until the resolver
answers), then the order by provider order, then adoption of an unrecorded create response that
reports this order's reference and exactly its request key. A delivery with no known target is
ignored before any merchant code runs. Each target is re-read through `reconcileOrder`, the path
returns, refreshes, admin reconciles and the sweeper use.

The lease is renewed every 100 seconds with its token while the engine works on the delivery and
while `onPayload` runs. Immediately before `onPayload` starts, a write fenced by the token renews
it, so a worker that lost the lease never enters the hook. A renewal that fails while the hook runs
is logged and the hook continues; delivery stays at-least-once. `onPayload` runs once per delivery,
checkpointed in `deliveryState.payload` across retries.

## 7. Callback outbox

`callbacks` holds `{ owed: OwedCallback[], lease?, failures? }`. `reduceFacts` appends owed callbacks
in the same guarded write as the facts that cause them, and only for configured handlers. Each
callback names the order's provider order. IDs are stable:

- captures and refunds use `<provider>:<kind>:<native ID>[:<event>][:<total>]`, every variable
  segment percent-encoded (`fake:captured:pay_1`, `fake:refunded:re_1:pending`). The first
  announcement has no total; a follow-up carries the cumulative total, which only grows, and its
  `amountMinor` is the delta. After a capture correction, capture movements are numbered
  (`…:moved:<n>`, `…:corrected:<n>`);
- voids are announced for the order. A `voided` callback is owed whenever the booked void total
  differs from the total the last one announced (`announcedVoid { total, count }`). Its
  `amountMinor` is the signed change, its `voidId` names the reversal that books most of the total
  (ties go to the lowest ledger key), and its ID is `<provider>:voided:<voidId>`, then `:<n>` from
  the second one on. A reversal with nothing captured owes one `voided` callback of 0;
- status changes use `${provider}:${orderReferenceId}:v${version}:status` or `:${target}`, whose last
  segment is a word, so no native ID or reference makes two IDs collide.

Every callback carries `totals { capturedAmountMinor, refundedAmountMinor, voidedAmountMinor }`: the
order's booked balances once the write that owed it committed. A later write can change the order
without owing a callback, so `totals` describes its own write. Merchants reconcile against `totals`;
`amountMinor` is informational.

Every path that records a change drains the outbox (`deliverOwedCallbacks`), with no provider read.
The claim is one guarded write: an empty queue is cleared, a queue whose `callbacksDueAt` is in the
future is left alone (`deferred`), and otherwise the queue takes a 60-second lease, renewed every 20
seconds while a handler runs, only if the token still matches. The claim, every renewal and every
per-callback write move `callbacksDueAt` to the lease's end, so a leased queue cannot take a sweep
slot from another order. Callbacks run in order, each removed with its own guarded write. A handler
that throws or rejects (with any value, `undefined` included) keeps it and every later callback
owed; the same write releases the lease, counts the failure and sets `callbacksDueAt` with backoff
(due at once after the first failure, then 30 s, 90 s, 210 s and so on, capped at an hour). Merchants
dedupe on `callbackId`.

## 8. Return redirect

`GET /gcc-payments/return/:provider/:token` and `.../:token/cancel`. The token is 128 bits; only
`hashReturnToken(token)` is stored. URLs resolve against `ctx.context.baseURL`, never the request.

| Condition | Destination |
| --- | --- |
| Malformed token, unknown token, or provider mismatch | configured pending page (no reference) |
| `tap_id` names another provider order | configured pending page, without a provider read or the reference |
| Reconciliation throws `AMOUNT_MISMATCH` (wrong amount, currency, or an overpayment) | failure, `code=AMOUNT_MISMATCH` |
| Reconciliation throws anything else | pending |
| Paid, holding less than the amount, and `acceptPartialPayment` does not accept it | failure, `code=UNDERPAID` |
| Paid | success |
| `canceled` | cancel |
| `declined`, `expired`, `voided` | failure |
| Still payable, `/cancel` path | cancel |
| Still payable | pending (never failure) |

A settled order skips the provider read, except a checkout that ended unpaid (`declined`,
`expired`, `canceled` with nothing captured): a capture the payer just made supersedes that end, so
it is read, and a failed read sends the payer to pending. Owed callbacks are delivered either way,
and the answer is chosen from the row as it stands after delivery. Stored destinations are checked
again against the allowed origins (`baseURL`, `trustedRedirectOrigins`, configured URLs). Any error
ends in a redirect to pending, never a 500. An underpaid order keeps the status its money implies;
only the payer's destination differs.

## 9. Due work and the sweeper

Two indexed columns make background work queryable without scanning journals
(`plugins/schedule.ts`):

- `nextReconcileAt`: the order needs a provider read. That is an open checkout, a refund with open
  money, an unresolved command, an operator hold, an unproven command, a discrepancy block, or a
  discovery marker. The column holds the time the work became due; new money work (a command, a
  hold, an open refund) pulls a later value back to now.
- `callbacksDueAt`: callbacks are owed (or, while a delivery holds the lease, when it ends).

Every guarded write sets a column when its work appears and clears it when the work is gone, so the
columns never drift from the journals.

The sweeper is the bound server action `auth.api.gccPaymentsReconcilePending({ body: {} })`
(`SERVER_ONLY`, not reachable over HTTP). Each run:

1. drains due callbacks (no provider read);
2. reads the orders whose `nextReconcileAt` is at least `staleAfterMinutes` old (default 15), oldest
   first, filtered in the query before `limit` (default 25);
3. for each order runs three independent steps: the provider read (a failure is recorded and the
   row reloaded); recovery from the latest row (each pending refund command through the shared
   recovery, and each operator-held refund through `findRefund`); and callback delivery;
4. pushes `nextReconcileAt` forward after every order: due at once after a change, cleared when no
   work is left, otherwise with backoff (`reconcileAttempts`: 5 minutes doubling, capped at 6
   hours). An open checkout created more than `maxAgeDays` ago (default 30) whose read changed
   nothing is read again a week later; the week is the delay between reads, never a reason to skip
   one. That decision is taken in the guarded write, so an order that gained money work meanwhile
   keeps the normal schedule.

The result reports `checked`, `changed`, `failed`, `commands { settled, unresolved }` (pending
commands and operator holds), `unproven` (completed refund commands left `unproven`, counted on every
run while they wait for an operator) and `callbacks { orders, delivered, failed }`.
