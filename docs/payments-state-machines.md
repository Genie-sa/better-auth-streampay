# Payments state machines

This document lists every state machine in the `better-auth-gcc-payments` engine
(`src/payments/`), including the ones that exist only as a combination of columns or JSON
journals. Each section gives the states, the invariants, and the code that performs each
transition. It mirrors `docs/state-machines.md`, which covers the StreamPay plugin.

Keep this file in sync with the code. A change to a status value, a journal rule, a lease rule, or
a version-guarded write must update the matching table here and add a regression test under
`tests/payments/`.

## Conventions

- **Guarded write** means `mutateOrder` (`plugins/order-store.ts`): read the row, compute a patch
  from it, and write with `adapter.incrementOne` where `version` equals the version read. A miss
  re-reads and recomputes, up to three times. Every order write except the first insert goes
  through it. `gccPayments()` refuses to start on an adapter without `incrementOne`. Every guarded
  write also keeps the due-work columns in step (see "Due work").
- **Unique insert** means `insertUnique` (`plugins/order-store.ts`): insert, then read the key back.
  The oldest row wins and a younger duplicate deletes itself; a unique-constraint violation
  (`core/unique.ts`) is a lost race, never an error. The schema declares `orderReferenceId`,
  `returnTokenHash` and the webhook `dedupKey` unique, so SQL databases settle the race; the
  memory adapter, which enforces nothing, is settled by the read-back.
- **Provider** means the configured adapter (Moyasar, Tap, or a custom `PaymentProvider`).
  Provider state is always fetched again with the secret key. Webhook bodies and return-redirect
  query parameters are triggers, never facts.
- **Fact** means a verified statement about money or status, produced by `snapshotFacts` or
  `operationFact` (`plugins/reconcile.ts`) and applied by `reduceFacts` (`plugins/order.ts`).
- **Ledger key** means `${provider}:${kind}:${operationId}` (`core/ledger.ts`). The ledger lives
  in `gccPaymentOrder.appliedOperations`: `{ status?, closed?, entries, announcedVoid?,
  discrepancy? }`. That is the provider's latest accepted non-money status, whether the provider
  ever closed the payment, one entry per ledger key holding that operation's merged evidence and
  what its callbacks announced, what the order's `voided` callbacks announced, and a standing
  discrepancy block (`plugins/ledger.ts`, section 2).
- **Request key** means the idempotency key the engine derives for a provider request and persists
  before dispatch: for the order's checkout (`checkoutAttempt.requestKey`) and per money command
  (`moneyCommands[].requestKey`). Adapters report it back (`PaymentOrderState.requestKey`), so a
  read can be tied to the exact request that created it.
- **Stored formats.** Every journal reader accepts only the current format and throws on anything
  else, so an unreadable journal stops money from moving. Rows written by pre-release builds (an
  older failed-refund shape, a pending callback without `totals`, a discrepancy block without a
  `generation`) are refused with an error that
  says so, never migrated: nothing was released with them.

## Inventory

| # | Machine | Kind | State lives in | Main code |
| --- | --- | --- | --- | --- |
| 1 | Order status | Explicit `status` | `gccPaymentOrder.status` | `core/status.ts`, `plugins/order.ts` (`reduceFacts`) |
| 2 | Money balances and ledger | Derived from the ledger | `captured/refunded/pendingRefund/voided/canceledAmountMinor`, `appliedOperations` | `plugins/ledger.ts`, `plugins/order.ts` |
| 3 | Refund lifecycle | Explicit per refund | `gccPaymentOrder.refunds` (JSON map by ledger key) | `plugins/order.ts`, `plugins/reconcile.ts` |
| 4 | Checkout | JSON journal plus claim | `checkoutAttempt` | `plugins/checkout-attempt.ts`, `plugins/checkout.ts` |
| 5 | Money command | JSON journal plus dispatch lease | `gccPaymentOrder.moneyCommands` | `plugins/money-command.ts`, `plugins/refund-command.ts`, `plugins/admin.ts` |
| 6 | Webhook inbox event | Explicit `status`, plus lease | `gccPaymentWebhookEvent` | `plugins/webhook-events.ts`, `plugins/webhooks.ts` |
| 7 | Callback outbox | JSON queue plus lease, due column | `callbacks`, `callbacksDueAt` | `plugins/callbacks.ts` |
| 8 | Return redirect | Request-scoped decision | Return token hash, `redirectUrls` | `plugins/checkout.ts` (`resolveReturnDestination`) |
| 9 | Due work | Indexed due columns | `nextReconcileAt`, `reconcileAttempts`, `callbacksDueAt` | `plugins/schedule.ts`, `plugins/sweeper.ts` |

## 1. Order status

### States

| Class | Status | Meaning |
| --- | --- | --- |
| Open | `new` | Checkout reserved or created; payable. Failed attempts on a payable checkout stay `new`. |
| Open | `approved`, `updated` | Provider-reported intermediate states. |
| Paid | `authorised` | Authorised, not captured (manual capture). |
| Paid | `partially_captured`, `fully_captured` | Derived from captured money. |
| Paid | `partially_refunded`, `fully_refunded` | Derived from settled refunds. |
| Dead | `declined`, `expired`, `canceled` | The checkout can no longer be paid. |
| Terminal | `voided` | An authorised or captured payment was reversed. A sink. |
| Terminal | `closed` | Provider reports no further money operations. Durable: once reported it holds; only a reversal outranks it. |

`canTransition` (`core/status.ts`) is the only transition table for provider statuses.
`reduceFacts` records a status fact as the provider's status only when `canTransition(current,
target)` allows it from the status derived so far. Otherwise it logs a regression and keeps the
current status. Money statuses (`*_captured`, `*_refunded`, `voided`) are never written by a
status fact: they are derived. `closed` is the exception to the table: a `closed` report is recorded
on the ledger (`closed: true`) whenever it arrives and is never undone, so it does not depend on
what was applied before it.

### Rules

- **Status is a function of the facts, by fixed precedence.** `deriveStatus` computes the status
  in every write, after all of the batch's facts are merged. The first match wins:
  1. any recorded reversal: `voided` (a sink), whatever was refunded beside it;
  2. a provider `closed` report, ever: `closed`, whatever was captured or refunded before or after
     it;
  3. refunded money: `partially_refunded` or `fully_refunded`;
  4. captured money: `partially_captured` or `fully_captured`;
  5. otherwise the provider's latest accepted status (`new`, `approved`, `updated`, `authorised`,
     `declined`, `expired`, `canceled`).

  Money therefore outranks a stale dead status (a refund before its capture, a stale `canceled`
  next to a capture), and paid statuses never move back to `new`, `declined` or `expired`. Steps 1
  to 4 read only the merged ledger, so the same facts give the same status in any order and any
  write split (`tests/payments/round7.test.ts`, "status is a pure function of the facts"). Step 5
  is the one order-dependent part: a non-money provider status is accepted only when
  `canTransition` allows it from the status at that moment.
- **A refunded and voided payment is `voided`, with both balances.** The mixed state is
  representable: a 10,000 capture with a 3,000 refund and a 7,000 void reads `voided`,
  `refundedAmountMinor: 3000`, `voidedAmountMinor: 7000`, whichever report came first.
- **Status callbacks follow the final status.** `onAuthorized` is owed when the order became
  authorised; `onDeclined`, `onExpired` and `onCanceled` only when the batch ends in that status,
  so a stale terminal status next to money owes nothing.
- **Nothing moves a status back to `new`.** An order reference has one provider checkout
  (section 4), so a dead checkout stays dead; a later verified capture still records its money and
  the status follows it.

## 2. Money balances and ledger

An order has one provider checkout, so it has one ledger and one set of balances. The ledger
(`appliedOperations`, `plugins/ledger.ts`) keeps the latest evidence about each provider operation
by native ID (section 3 for refunds). The five amount columns are a pure function of the ledger
and the money command journal (pending commands, operator holds, and completed commands whose
attribution is unproven, section 5) (`deriveMoney`), recomputed and written in every guarded
write. They are never incremented.

| Balance | Formula |
| --- | --- |
| `captured` | Sum of every capture's largest reported amount |
| `refunded` | Sum of every refund whose derived state is `succeeded` (its largest success) |
| `pendingRefund` | Sum of every refund whose derived state is `pending` or `unknown` (its largest open amount), plus the unsettled rest of every partial success (`remainderMinor`, section 3) |
| `voided` | Sum of the void shares below |
| `canceled` | `amountMinor − captured` once any void is recorded (a reversal releases what was never captured), else 0 |

**Voids book what remains.** Let `claimed` be the amount of pending refund commands, operator
refund holds not yet recorded, and completed refund commands whose reference-only attribution is
`unproven` (section 5), and `available = captured − refunded − pendingRefund − claimed`. Voids with an explicit amount take, in ledger-key order, `min(amount, available left)`.
A void reported only through the status (no amount) is recorded under `<paymentId>:status-void`,
so it never shares an ID with the capture, and takes everything left, but only while no
explicit void is recorded; next to one it books nothing, and a sparse repeat of a quantified void
(same ID) keeps the explicit amount. So refunds count first and a void books up to what the payment
still holds: a 10,000 capture with a 3,000 refund and a 10,000 void books 7,000 voided, in any
delivery order. A void that part of an open refund or claim kept from booking stays a
reconciliation obligation: the reservation keeps the order scheduled, and once that refund fails or
the claim is released the same write books the rest, without the provider reporting the void
again. A refund recorded after a void was booked lowers the void's share instead, and the next
`voided` callback reports the negative change (section 7).

Invariants, enforced inside `reduceFacts` (a violation throws and nothing is written):

- `captured + canceled ≤ amountMinor`, capped by `snapshotFacts`.
- `refunded + pendingRefund ≤ captured`; `voided ≤ captured − refunded − pendingRefund` holds by
  construction.
- Every operation is in the order currency. Otherwise `AMOUNT_MISMATCH`.

**Discrepancy block (money rule P8).** A provider read whose money does not add up is not a fact
to record.

| Phase | Rule |
| --- | --- |
| Entry | The write that would apply the read throws (more captured than the order amount, refunds beyond the capture, snapshot totals that disagree with its operations, money without operation IDs), or an adapter read throws `PaymentProviderError` with `discrepancy: true` (`fetchOrder`, `fetchRefund`, a reconciliation's `findRefund`, a recovery's `findRefund` or snapshot, an admin void's or cancel's follow-up read, a refund or void reply, or a refund preflight the adapter wraps as rejected before dispatch), or the write that settles a verified refund reply or recovery lookup finds the stored money cannot take it (a stale local reservation). Nothing from that observation is recorded about the inconsistent money; the guarded write stores `discrepancy { reason, observedAt, generation, refundIds?, voidIds?, refundEvidence?, voidEvidence?, unexplained? }` on the ledger, logged as a warning: the same write that records the outcome and releases or keeps a command's reservation when the observation came with one (round 15, finding 9), a write of its own otherwise. When the rejected observation was incomplete, the same write records the incomplete-read marker under a new generation, withdrawing an earlier confirmation (round 13, B2). Every raise mints a new `generation`. `refundIds` gains every refund that reported live money in the rejected observation (from the snapshot, a refund's own read, a command's reply or a lookup), every refund whose own read threw a typed discrepancy in that pass, also when the aggregate write threw first, and every refund ID a typed provider error names (`PaymentProviderError.refundIds`, on every path that records one); `voidIds` gains every void it reported and every void ID the typed error names. `refundEvidence` keeps, per refund that showed live money and per source (`detail`, the refund's own record: `fetchRefund`, a reply; `list`, a snapshot entry or a lookup), what the ledger would keep: the largest success and the largest open request independently, stored as the strongest state and amount plus, beside a success, the largest open request reported (`requestedMinor`), kept whether it is larger or smaller than the success: a partial success never erases the request it settled part of (round 11, B3), and a smaller request survives too, since an operator waiver can later discount the success (round 13). `voidEvidence` keeps the largest amount reported for each void (round 11, I6). A typed provider error's own money (`PaymentProviderError.evidence`: every owned refund and void its rejected observation established with live money, siblings included, with the adapter's source, `detail` for the refund's own read and `list` for a list row or embedded entry) joins `refundIds`, `voidIds` and `refundEvidence` by the same rule as a rejected snapshot's operations (`typedEvidence`), on every path that records the error. `observedAt` is the time of the latest raise, for display. A raise keeps the latest reason, the union of the IDs, the joined evidence per source and the largest void amounts. A pass that met several typed errors records the union of all their IDs and money, whichever write throws first (round 11, I2). Ordinary transport and parsing errors record nothing and stay retryable. Recording the block is best effort: after exhausted version conflicts or a database error only the error log remains, the rejected write committed nothing, and the next read that sees the inconsistency raises it again. |
| What it blocks | Every refund or void dispatch that may be effective: a new refund (`checkRefund`, before any balance) or void (`checkVoid`, after its already-voided check) answers 409 `PROVIDER_DISCREPANCY` with the reason; the guarded dispatch claim of any refund or void re-send reads the block in its own write, before the in-flight grace, and refuses (`claimDispatch`), so a pending void retried past a block is never sent. The same claim runs the operation's own checks again on the latest row (`checkVoid`, `checkCancel`, `checkRefund`, the block's unexplained holds included), so a void re-send after a refund was booked is refused too, answering the operation's unknown-outcome code with the command's ID (round 11, B1). A command the block keeps unresolved answers 409 `PROVIDER_DISCREPANCY` with its `commandId` on every path, ahead of the operation's unknown-outcome code: refund recovery (also inside the in-flight grace and after a typed lookup discrepancy), a refund settlement whose write the block's evidence rejected, a void or cancel whose verifying read lags, fails (a timeout included) or is rejected, a re-send claim. A first dispatch refused before it was sent releases its command, so that 409 has no `commandId`. Cancels, reads, callback delivery, recovery of commands from evidence and operator resolutions continue. The order stays due (`nextReconcileAt`). |
| What clears it | Only a `reconcileOrder` write, and never by a clock. The pass plans its reads from the row it loaded and reads every refund the block on that row requires with `fetchRefund`, named or not. Its write clears the block (`clearsDiscrepancy: <generation>`) only when the plan's row already carried the block's generation; every required refund is covered (a kept success needs a read of at least the smaller of it and the refund's capacity: the capture the write books, less each other refund's settled money as the write books it, both computed on the ledger the write's own reducer produces from the guarded row with every capture and refund fact of the write, whichever read of the pass reported it (round 17; round 22: a sibling the write freezes counts as its floor, and a read's raw success counts only once the write books it); pending requests and voids do not lower it; round 12, F9-1; round 13, B5), every required void is listed in the complete snapshot with at least its `voidEvidence` amount, and the block holds no unexplained money (no read clears a hold, round 14, decision 2: a pass that covers everything else leaves the block holding only the unexplained part); no named refund's read failed; no read threw a discrepancy; no read of the pass is incomplete (the snapshot, and the orders its refund reads and lookups returned, a lookup's routine `"scope"` aside; round 17); the snapshot is the pass's own; and the guarded write finds the same generation still standing. Coverage, the kept requests and the held operator decisions are taken from the row that write commits (round 12, B7). A clean pass that finds another generation (it planned from a row loaded before the block, or a newer raise landed) leaves the block and plans once more from the stored row. A snapshot a caller supplied, command replies, operator resolutions and re-derivations never clear it. A required refund whose read keeps failing, or that the provider no longer acknowledges, keeps it. The one operator exit, `POST .../resolve-discrepancy` with `{ generation, reason }`, is the same pass with the money coverage waived: it lifts the block only when the pass is complete or bounded (every shortfall of every read in it is a `"limit"`, rounds 15 and 17), no read in it reported a gap (the primary read, the refund reads and the orders its lookups observed; a lookup's routine `"scope"` does not count), it was planned against that generation, still finds it standing, and read every required refund and void; it books the read plus the kept open requests and decisions (an operator decision applies even where a rejected read claimed more, round 13, B6), releases nothing, waives the unexplained holds, and appends `discrepancyResolutions` with an `id`, the admin as `actor`, `covered`, the shortfalls, the capped refunds, the unexplained money and, on a bounded pass, every bound its reads stopped at as `partialRead` (design, P8). A generation mismatch answers 409 `DISCREPANCY_CHANGED` without planning again; only the caller whose write landed answers 200 (`outcome: "lifted"` or `"covered"`), another caller that finds that resolution answers 409 `DISCREPANCY_CHANGED`, and a call whose block an ordinary pass cleared meanwhile answers 404 `DISCREPANCY_NOT_FOUND` (round 13, I5, I6). Nothing else clears a block. |
| Covering a required refund | Only the provider's own record of the refund in this pass covers it: its `fetchRefund` (on a provider without `fetchRefund`, its entry in the complete snapshot). A reconciliation's `findRefund` never covers: it may answer from the same lagging collection. A readable ID alone is not an explanation: a read must carry money evidence (a failure, or live money; `unknown` or `pending` with 0 carries none, which is what an older Moyasar invoice answers), and it must account for what `refundEvidence` kept. A kept success: a success of at least that amount; a lower success, an open state or `unknown` does not. Kept open money: live money of at least that amount, a smaller success, or a failure. The clearing write records the largest kept open request beside every covering read, so the ledger decides as if the rejected observations had been accepted: the unsettled rest of a partial settlement stays reserved, and a failure releases the request only when one report suffices (0, the whole request, or the rest after a success; round 11, I3). A failure accounts for a success kept from a `list` source only, and only when it reports 0 or the whole request (the list-only exception); a success the refund's own record reported stays uncovered by a later failure. On a provider without `fetchRefund` the substitute is the entry in another complete snapshot. A refund required without money (its read threw, or a typed error named it) is covered by any read with money evidence. |

**Incomplete snapshots.** An adapter that knows a snapshot may be missing operations sets
`PaymentOrderState.incomplete` (Tap: a failed or capped refund list, a withheld or foreign embedded
entry, a refund that changed between reads) and its kind, `incompleteKind` (round 15): `"gap"` (money
may be missing; it stops a refund re-send and an operator lift), `"limit"` (a documented read bound,
such as Tap's 1,000 refunds; an operator may lift on it, audited as `partialRead`) or `"scope"` (a read
narrower than the order by design: a refund search, a create response). Without a kind it counts as a
gap. *Rounds 16 and 17:* only a pass whose every read is complete proves anything without a person:
it clears a block, ends discovery and verifies the balance an unattended refund re-send needs. One set
of observations decides proof, the lift, its `partialRead` audit and the re-send: the order's own
read, each order a refund's own read (`fetchRefund`'s `order`) or a refund lookup returned, and, when
the pass planned once more from the stored row, the reads of the first plan too. A `"gap"` in any of
them allows neither the lift nor a re-send. A `"limit"` in any of them (the order read's, or a
refund read's bounded history) allows only the audited operator lift, which records every such bound
as `partialRead`, and defers a re-send like a gap. A `"scope"` on the order's own read allows neither;
a refund lookup's or refund read's routine `"scope"` counts for nothing once the complete order read
backs it. A summary above what a read cut at the bound identifies is a `"limit"` (Tap reads the first
page again, and only a head with the same rows, in the same order, the same length and the same
pagination keeps it one, round 17). Reading again from the head cannot promise to discover an older
refund that only the list shows, once it is past the bound: an operator books such refunds by ID
with `POST .../verify-refunds` (round 17, below). Complete means no money is omitted: states may lag
toward pending, never the reverse. An incomplete snapshot's operations are recorded, its totals cover
what it lists plus money it saw without an operation it can name (never less than it lists, which
stays a discrepancy), and it never clears a block, covers a required ID or shows that a refund is
absent.
Admin reads return the reason on `remote.incomplete`; buyer reads omit it. A refund lookup that
returns the order it read (`findRefund`'s `order`, round 13, finding A) is applied like a snapshot in
the lookup's write; a lookup without one, or with an incomplete one, records the marker below.

The write records an `incompleteRead { generation, observedAt, confirmedAt? }` marker on the ledger,
which keeps the order due even when nothing else is open (section 9). The first complete read planned
against its generation sets `confirmedAt`; a complete read planned against the same generation with
that same `confirmedAt` on its plan clears it when the read started at least `DISCOVERY_CONFIRM_MS`
(5 minutes) after the confirmation (round 11, I1: one recovered list can still lag). "Started" is the
time the pass began its provider read (taken before `fetchOrder`), not the time its write commits, so
a stale pass that commits late cannot clear the marker (round 12, B2). An incomplete read of an
unconfirmed marker writes nothing; one after a confirmation withdraws it under a new generation. The
verifying read of a void or cancel command records the marker too when its snapshot is incomplete
(round 12, I2). An operator lift on a bounded pass clears the block, not the marker: such an order
stays due for discovery. A provider with no list freshness guarantee can still omit a refund past
this window, and a refund the plugin has never seen, that no list or embedded copy shows yet, cannot
be read by ID (a provider limitation, accepted): another read, a webhook naming the refund, a manual
refresh or `verify-refunds` brings it in. A refund the plugin already booked that a list read to its
end omits is read on its own (`ProviderContext.knownRefunds`); a failed read makes the read a gap
(round 17), and one the adapter's documented read budget leaves unread makes it a `"limit"` (round
18: the audited lift may take it and `verify-refunds` books it; Tap rotates those reads across
passes, so each known ID is read again within ceil(n / 25) passes while the indexes are unchanged).
Kinds count as they contribute (`incompleteKinds`, round 18): a `"scope"` on the order's own read
refuses the lift even beside a `"limit"`, and an order read bounded only by a `"limit"` beside a
lookup's routine `"scope"` may be lifted, with both in `partialRead`.

**Verifying named refunds (round 17).** `POST .../verify-refunds` with `{ refundIds, reason? }` (at
most 50 items as submitted, before duplicates are removed; the same admin authorization as
`resolve-discrepancy`; the adapter's `fetchRefund` required) reads each ID on its own and checks it
like a reconciliation's refund read: a refund of that ID, of this provider order, in the order's
currency. One guarded fact write books every verified refund (idempotently: a refund already booked
in that state changes nothing), the orders the reads returned or attached (round 18: checked like any
observation, booked ahead of the named refunds, with their discovery marker when incomplete or
unusable), any block a read raised or an attached order showed (round 18: in that same write,
requiring the named ID when the discrepancy is attributable to it), and appends `refundVerifications
{ id, actor, verifiedAt, reason?, refunds[{ id, outcome, state?, amountMinor? }] }` (`outcome`:
`booked`, `inconclusive` for a zero-money read that is not a failure, `unreadable`, `foreign` for the
engine's checks and an adapter's identity refusal); the callbacks the booked facts owe are owed in
the same write. The public answer names each refund `refundId`. It never dispatches money, never
clears or lifts a block, and never ends discovery: what it books is provider evidence, which the next
reconciliation (or the operator exit) weighs like any read. Verified refunds that do not add up with
the order (more refunded than captured) book nothing and write no audit: the block is recorded with
the reads as evidence in a write of its own (best effort), and the 409 `PROVIDER_DISCREPANCY` says
whether that write succeeded. The unattended re-send guard is unchanged: a pass bounded by a
`"limit"` still never re-sends.

Every snapshot's totals also reach the reducer (an `unexplained` fact from `snapshotFacts`; a read the
engine rejected as a discrepancy adds its valid totals in the block's write, round 12, B5; a typed
provider error adds `PaymentProviderError.unexplained`). Money a read reports beyond what it lists
raises a hold on the discrepancy block, `discrepancy.unexplained.{refunds,voids} { requiredMinor,
unexplainedMinor, raisedAt }` (round 13, finding C): the requirement is the money booked once the
read's listed operations apply, plus the unexplained amount. A reversal reported only through the
`voided` status books the rest of the payment, but that share is left out of the booked money the
requirement starts from, so the hold asks for listed voids (round 12, B6). A hold only rises, under a
new generation, and a requirement above what the payment can hold is kept and flagged
`exceedsCeiling` (a sum beyond safe integer precision is stored as `Number.MAX_SAFE_INTEGER`, flagged
the same way, so the block always persists; round 14, decision 4). While it stands, refunds and voids
answer 409 `PROVIDER_DISCREPANCY`, `refundableMinor` subtracts `unexplainedMinor`, and a
single-refund provider's allowance counts as used. No read clears a hold (round 14, decision 2): only
the operator exit lifts it, auditing every hold it lifted with the required money against what the
operator's fresh read counted (`countedMinor`), reached or not. A clearing pass that covers the rest
of a mixed block clears that rest and leaves the block holding only the unexplained part. `raisedAt`
and operations' `createdAt` are informational. No older read lowers a hold, and no clock clears it.
A second hold, `discrepancy.unshown { refundIds, shortfallMinor, raisedAt }` (live sandbox round 11,
F11-1), records settled refunds the ledger booked before a reconciliation's own complete read started
that the read omits or shows with less settled money (a booked success shown pending at the same
amount is a lagging read). Raised under a new generation (a repeat of the same finding writes
nothing); nothing booked is retracted; refunds and voids answer 409 `PROVIDER_DISCREPANCY` while it
stands. An ordinary clearing pass keeps it; a complete read that shows every expected refund again
drops it, and the block with it when nothing else stands on it; the operator exit lifts it and marks
each named refund acknowledged on its money state (`money.acknowledged`: the lift's ID and the settled
amount acknowledged, capped since round 20 at the amount the hold reviewed for that ID,
`unshown.amountsMinor`; audited as `resolution.unshown`), so later reads expect them no more at that
amount and the `knownRefunds` hint leaves them out; a refund that later books more settled money is expected and hinted again (round
19). Incomplete reads raise nothing. Round 19: the raise, the clear and the lift are judged against
the plan the pass started from (`refundPlan`: per refund, its booked state, settled amount, dispute
generation and acknowledged amount), so a read planned before a refund was booked or grew neither
raises nor clears on its account, and a pass whose own write raised the hold does not re-read for it.
A third kind, `discrepancy.captures` (round 20), records a payment whose copies disagree on its gross
capture (Moyasar's payment detail and its invoice, `PaymentProviderError.captures`): per payment,
`provenMinor` (the smaller amount every copy supports, which the ledger books) and `claimedMinor` (the
larger one), and since round 21 its `generation`. The difference is held out of refundable capacity
and callbacks, and while the block disputes the capture no captured fact books more than
max(proven, booked) (a larger booking made before the dispute stays). Round 21 (freeze and decide):
the engine passes the disputed IDs to `fetchOrder` (`ProviderContext.disputedCaptures`), and a pass
covers the capture only when it is complete and reports it in `corroboratedCaptures` (the payment's
own record and the invoice agree) at exactly `provenMinor`, with the order booking exactly that.
Anything else, two sources agreeing on the larger amount included, waits for the operator:
`POST .../resolve-capture` with `{ captureId, capturedAmount, generation }` books exactly the stated
amount in [proven, claimed], removes the capture from the block (the block goes once nothing else
holds it) and appends `captureDecisions`; below the previous booking it is a correction (a negative
capture callback with `correction: true`). A stale generation answers 409 `DECISION_STALE` with the
scope, a capture nothing disputes 409 `NOTHING_TO_RESOLVE`, an unknown one 404 `CAPTURE_NOT_FOUND`. A
lift never decides a capture: it leaves `captures` on the block. A captured report above a decided
capture's covered claim disputes it again.
Round 22 gives each capture the refund's money-state shape, through one transition
(`transitionCapture`): the entry holds the booking, a plan `revision`, the latest `decision` (with
the amount the operator reviewed) and a persisted `confirmation`; the block holds the range (proven,
claim, generation). Every change to the dispute moves the revision; a read records the revisions it
planned against, and at commit its captured facts and typed conflicts from an older revision are
dropped, so a slow read never undoes a decision or a confirmation. A capture clears on its own only in
a pass complete as a whole (no bound, no gap, every planned refund read answered) whose every
accepted observation of it (the snapshot and every order a refund read or lookup returned) reports
exactly the proven amount, with both sources corroborating and the write booking exactly that; the
confirmation is persisted with its revision. A larger credible report widens the claim under a new
generation and keeps the booking; both sources and every observation of a complete pass agreeing on
less move the proven amount down, under a new generation. A decision may state `0`. Its range starts
at the larger of the proven amount and the refund floor (booked refunds plus reservations, less every
other capture's booking); when that is above the claim the range is `null` with `shortfallMinor` and a
decision answers 409 `CAPTURE_BELOW_REFUNDS`. A typed conflict reopens a decided capture only outside
the range the operator reviewed. An unattached typed conflict books the proven amount in the write
that records the block.
Round 23 routes every write that consumes provider evidence through one guarded commit
(`commitEvidence`): reconciliation, attached orders, failed reads' attachments, named refund
verification, money-command replies and recovery, and typed blocks on every path (then through a
helper that round 24 folded into `commitBlock`). Each such write carries the plan its row had before
the provider I/O. On every
attempt the commit drops capture facts and typed capture conflicts whose capture revision moved on
since (a capture's own revision counts even when the block's generation is unchanged). It confirms
or lowers a capture only when every read of the call was whole: a rejected attachment, a scheduled
read unread or failed, an unusable observation or a raised discovery marker disqualifies it, across
replans. It books a typed block's in-currency proven captures in the same write, and reduces through
`transitionRefund` and `transitionCapture`. An explicit zero observation is real and lowers the
range. The refund floor counts every refund reservation (`refundReservedMinor`: refunded, pending,
claimed and held unexplained refunds). A refund command whose reply throws after its attachment
completed the command answers its saved result. The operator decisions (`resolve-command`, `resolve-refund`,
`resolve-capture`) answer 409 `BALANCE_INVARIANT` instead of applying a decision that would leave
refunds above the captured money.
Round 24 makes that literal. The plan (`EvidencePlan`) is a required argument of the commit, and only
`evidencePlan(row)` and `ledgerPlan(ledger)` make one. Each read takes it from its row before the
provider I/O and carries it through binding, recovery, verification and fallbacks: checkout creation
and lost-reply recovery, void and cancel verification, refund replies, lookups and re-sends, named
verification, reconciliation, attached orders and webhooks. The guarded commit (`commitEvidence`) is
the common entry for every write of provider-derived money: it books the facts and raises the block a
write's own evidence carries (a named verification batch, a reconciliation, a typed reply). The
standalone rejection writer is `commitBlock`, for a block raised beside a failed read or a refused
write. It writes the block together with the facts the block proves, or, when that proof cannot fit
beside the order's money, the block alone, with the cause in its reason. Round 25 adds a middle step:
when the facts that came with the proof (an attached order repeating a refused refund) cannot fit, the
block and its independent proof are written without them, and they stay on the block as evidence.
Operator decisions re-derive the order (`rederivePatch`) and consume no evidence. A source test fails
if anything but the commit imports the reducer or the block patch, under any name.
Round 25 also makes dropped evidence recoverable and keeps every block decidable. A refund re-send and
a post-refusal lookup take their own plans right before their requests. When the commit drops capture
evidence as stale and that evidence differs from what the row books, the same write raises the
incomplete-discovery marker, so a read stays due until complete reads clear it. A disputed capture's
decidable range stops at what the order can capture (`ceilingMinor`: the order's amount less canceled
money and the other captures' bookings). When even the proven amount exceeds it, `decidable` is
`null` and `rejectable` is the decision that rejects the evidence (`rejectedEvidence` in
`captureDecisions`); round 26 narrows it to the refund floor alone (below). A decided capture that no dispute
holds can be amended (`amend-capture`): the operator names the latest decision and a reason, the
booking moves to the amended amount within the refund floor and the ceiling, the decision keeps the
range it reviewed, and the signed difference is owed once as a capture callback. A retry of the
original `resolve-capture` stays `unchanged` and never reverts the amendment.
A decided capture reopens only on evidence outside the range the operator reviewed
(`CaptureDecisionState`: `coveredMinor`, the claim reviewed, is `captureDecisions[].claimedMinor`;
`reviewedMinor` is the proven amount reviewed). A read reporting more than the reviewed claim
disputes the capture again, from the decided amount up to the new claim, under a new generation. A
typed conflict whose proven amount is below the reviewed one does the same. A read that shows the
reviewed claim again, from any source, never reopens it. A decision below the provider's later reads
of that same claim is final (live run N13-1): the operator reviewed that claim. This matches refunds,
where only growth above the decided claim disputes again.
Round 26 separates rejecting evidence from choosing an amount. A rejection books only the refund
floor: `rejectable` is `{ fromMinor: refundFloorMinor, toMinor: refundFloorMinor }`, and any other
amount answers 400 `INVALID_AMOUNT`. A positive gross capture from a verified statement is an
`amend-capture` with a reason, once the rejection stands. A rejection covers values, not a range: it
records the observations it rejected (`rejectedMinor`), and only those values, or a report at or
below its booking, stay final. Any other later amount, a feasible capture after a rejection at 0 for
instance, is booked or disputes the capture again. The ceiling (`ceilingMinor`) is the order's amount
less the other captures' bookings: the money a reversal releases is derived from the gross capture,
so it never lowers the ceiling, and a decision lowered after a void can be restored. When settled
refunds alone need more than every claim, nothing can release them, and the view offers the
floor-preserving rejection. When the excess is held by reservations an operator can still release,
the range stays `null` with `shortfallMinor` and `releasableMinor`, and 409 `CAPTURE_BELOW_REFUNDS`
names the releasable amount. A typed conflict's proofs are judged one at a time: a proof the order
cannot hold beside its other captures books nothing and stays disputed, without blocking another
capture's proof; feasible proofs that compete for the same capacity book none.
Round 27 makes capture coverage set-based and the floor split by who can release it. A dispute keeps
every distinct value it has seen (`observedMinor`: each copy of each typed conflict, and each report
read while it is held), and its generation changes whenever that set or the order's booking changes,
so a token prepared before a new value answers `DECISION_STALE`. A rejection records the whole set,
and the rejection and every amendment of it cover exactly that set and the current booking (round 26's
"at or below its booking" and an amendment's historical high no longer cover anything else). A repeat
of any subset of the rejected values stays final; any other value is booked or disputes the capture
again. A decision on evidence keeps reviewed-range semantics: a typed conflict outside the reviewed
range reopens it, and a single report reopens it only above the range (a single report never lowers a
booked capture). A rejection stored before round 27, with no recorded set, is recognized through the
audited decision ancestry, and its proven and claimed amounts stand in for the set. Joint capacity
counts each candidate's effective addition: a capture a standing decision covers adds nothing. The
refund floor splits into the part no operator can release (settled refunds, and refunds the provider
still shows open) and the rest (`releasableMinor`). When the fixed part alone exceeds every claim, the
view offers the floor-preserving rejection, and amendments stay at or above the floor; otherwise 409
`CAPTURE_BELOW_REFUNDS` carries `shortfallMinor`, `releasableMinor` and, for the part only the
provider can clear, `awaitingProviderMinor`, with a message built from the same numbers.
Round 28 closes four gaps that needed inconsistent provider evidence. An explicit 0 is a capture
value like any other: on a held capture it joins the observed values and changes the generation, and
on a decided capture it reopens what the decision did not cover; a capture a read omits still supplies
nothing. A rejection of a capture whose decision is already a rejection lineage carries the earlier
rejected values forward, so the lineage covers their union until a decision that accepts evidence ends
it. The fixed part of the floor also counts command claims no operator can release: a command marked
applied whose receipt is still outstanding, and a command a confirmed key carrier pins. A decision
scope carries `observedMinor`, so a stale token's scope always shows the input that moved.
On the refund side, an identity whose reports disagree on the request key keeps every key with its
strength (`requestKeys`) instead of collapsing to an unnamed conflict: the one confirmed key owns the
refund, a confirmed key always refuses releasing its command as never applied, and with none or
several confirmed an operator adjudicates. A command tied to a refund only by an observed key can be
released with `not_applied` and `disownRefundIds`, re-checked against the latest ledger in the same
write. An inconclusive lookup never completes a command through its attached order, and a failure
report whose observed key could prove the request failed triggers the same inline lookup as a live
one.
Round 29 gives refund ownership one model. An operator decision on a refund entry (`owner`: a
command, or none) outranks every report and attribution on every claim. It is recorded by naming a
refund that another confirmed key also claims (`applied`), or explicitly with `resolve-refund-owner`,
and audited in `refundOwnership`. Settlement and hold recovery check the combined confirmed keys of
the stored receipt, the answer and its attachment: a receipt with two confirmed owners completes
nothing, and when the answer is the request's own, its key is recorded as confirmed beside the
other one. A refund disowned for a released command never settles a later command with the same
key automatically. Named and disowned sets take up to 1,000 IDs, and a named split may include
failed parts that settle the command at the sum of its live parts.
Before a refund re-send, recovery applies the lookup's own order, then verifies the balance with it
when it is complete or with a fresh full reconciliation otherwise, and considers the re-send only
after that write committed; a failed verification or write sends nothing (round 12, B1, B3; round
14), and neither does a fresh read that reports a gap (round 15). A wrong provider total keeps refunds and voids paused until provider support confirms it and an
operator lifts the block, and a refund booked while the hold stands is counted twice until then. An
earlier pre-release build kept a separate spending bound; it never shipped, nothing reads or clears
it, and a stored ledger still carrying that field (`spendingBound`) is refused, never migrated.

Command recovery runs the same snapshot checks before it uses a snapshot as evidence: an
inconsistent one is `inconclusive`, never `found`. A snapshot for another amount or currency is
`AMOUNT_MISMATCH` without a block: it describes another object, not inconsistent money on this one.
A partial success the provider treats as final keeps its rest reserved beside a later success, which
can keep a block standing on stable provider totals: an operator resolves it with `resolve-refund`
(section 3). When the refund exists only in the block's `refundEvidence` (its clearing write keeps
failing on the kept request, round 11, I5), the same decision rules run against the refund that
evidence describes; the decision is held on the block (`refundEvidence[id].finalSettled`, with
corrections in `supersededFinalSettled`) and the clearing write carries it onto the refund's money
state (`money.decision`, basis `partial`), where the exact-match rule applies. A refund the ledger records while the block also keeps money for
it is judged against both joined (the larger request and success; round 12, I1), and the decision
stays on the ledger entry. No server clock takes part in raising or clearing a block.

**Order independence, and its limits.** Merging a report into the ledger is commutative,
associative and idempotent: the largest amount wins, a success outranks a failure, failure reports
are kept whole as a set, an explicit void amount outranks a status-only report, two different
values of an identity field are kept as a conflict, and two commands reported for one refund are
kept as a dispute. An attribution that rests on a merchant reference alone is not merged at all:
every write drops it and derives it again from the whole ledger (section 3). The balances, the
money status and the refundable amount are functions of the merged ledger and the journal, so the
same reports in any order, repeated, or split across any number of writes end in the same balances,
money status and refundable amount (`tests/payments/ledger-properties.test.ts` checks every
permutation and every write split of its scenarios). What can differ:

- **Provider statuses.** A non-money status is applied only when the transition table allows it at
  that moment (section 1). `closed` is not affected.
- **The journal's shape.** A command that a reference-only match completed before a second
  candidate appeared is `completed` and `unproven`; one whose write saw both candidates is still
  `pending`. Both reserve the same amount; the pending one can be re-sent, and both can be released
  by an operator's verified `not_applied` (only while no live refund carries its key).
  When the later candidate carries the command's key, or is the command's own reply, it supersedes
  the provisional match in the write that records it, so every schedule ends with the same result
  and availability.
- **Intermediate callbacks.** A delivered callback is never taken back, so the sequence of
  callbacks depends on what each write saw. A failure seen before a partial success announces
  `refundFailed` for the whole request, then the success. A void booked before an overlapping
  refund announces more than it finally books, and a later `voided` callback reports the negative
  change. The sums that matter converge: the `voided` deltas add up to `voidedAmountMinor`, the
  `onCaptured` and `onRefunded` deltas add up to each operation's final amount, and the last
  callback's `totals` are the final balances (section 7).
- **Discrepancies.** Whether a block is raised depends on what one read reports (above). A block
  never changes a balance.

A Moyasar void is reported as a single `voided` operation at the payment's amount. With no capture
recorded the order becomes `voided` with no money moved and no `onCaptured`; after a capture the
reversal is what the payment still holds, and after a refund the order is `voided` with both the
refund and the void's remaining share recorded.

`refundableMinor(order)` is `captured − refunded − pendingRefund − voided − claimed`, computed from
the ledger and the money command journal, not the status. A pending refund command whose operation
the ledger already shows but cannot attribute (P5 ambiguity) counts twice, which keeps the money
reserved until it is resolved. So does a completed refund command whose reference-only attribution
became `unproven` (section 5): its amount is claimed again beside the money its operations book,
until the reference singles out the same native IDs again (another command takes the other
candidate, say) or an operator confirms them by naming their IDs. The unsettled rest of a partial
success stays in `pendingRefund` until a failure report proves it. An operator-confirmed void that no read has recorded leaves 0. A
partial void leaves the rest refundable. An order is paid (`isPaidOrder`) while `captured − voided`
is above 0 or it is `authorised`: refunds do not unpay it, and a fully voided payment is not paid.
The checkout answer and the return redirect decide "paid" by this alone, never by a status: a
`closed` order with no money goes to `failureUrl` (it stays a settled status), and one that holds
money goes to `successUrl`. A checkout's `expiresAt` only moves earlier: a read reporting a later
deadline never extends the stored one (`earlierExpiry`), whatever the provider.

`snapshotFacts` rejects a snapshot that does not describe this order:

- another `providerOrderId`, or a `requestKey` other than the checkout's (`assertReconcileTarget`);
- another amount or currency (`AMOUNT_MISMATCH`, so the order is never marked paid; no block, since
  the snapshot describes something else);
- more captured than the amount (`AMOUNT_MISMATCH`: an overpayment is never recorded), a
  discrepancy;
- totals that disagree with the operations, including `voidedAmountMinor` when the provider reports
  it, a discrepancy (for a snapshot marked `incomplete`, only operations above the totals);
- money reported without operation IDs, a discrepancy.

## 3. Refund lifecycle

One ledger entry per native refund ID, keyed `<provider>:refunded:<id>`. The entry keeps its
evidence per state instead of a single state:

- `open`: the largest amount reported `pending` or `unknown`, marked `unknown` once any open report
  said so, with the request key and merchant reference those reports recorded (two different values
  are kept as a conflict);
- `succeeded`: the largest amount reported `succeeded`, with its merged identity;
- `failed`: every distinct failure report kept whole, `{ amountMinor, requestKey?, reference? }`,
  so the amount of one report is never combined with the identity of another;
- `request`: the engine command the refund answers (P5), in one of three forms:
  - `{ key, reference }` rests on evidence: the provider answered that command's own request with
    it, it carries the command's key, a `findRefund` lookup by the command's identity returned it
    carrying that key (or from a provider that keeps no request identity, section 5), or an operator
    named it;
  - `{ key, reference, inferred: true }` rests on a merchant reference alone. Every write drops it
    and derives it again from the whole ledger, so it lasts only while the reference singles the
    operation out. It is never derived for a command sent with a key on a provider whose refunds
    carry the key (`refundsCarryRequestKey`, Tap): a refund without that key is not the command's;
  - `null` is a dispute: two commands were reported for the refund. Its money is booked once, and
    it is nobody's proof and nobody's to own: it never answers a live claim, even when the provider
    reports the claim's key on it;
- `money` (round 20): the refund's one money state, which replaces the separate dispute, decision,
  contested-failure, omission and acknowledgement fields of rounds 18 and 19. Absent while the
  evidence alone decides the refund (the ordinary case). One reducer changes it for every path.
  - `floorMinor`: money durably settled, what the refund callbacks announced. It never decreases.
  - `claimMinor`: the largest credible claim, at least the floor (a success first seen during a
    dispute included).
  - `generation`: changes whenever the claim grows, the floor changes or a contradiction appears.
  - `disputed`: the refund's evidence contradicted itself (round 21, `contradictsEvidence`, judged on
    what changed in the write): opposite final states on any path, copies inside one write included;
    a failure that does not account for the claim (consistent only at 0, at the whole claim with
    nothing settled, or at exactly the positive unsettled rest); a success above a decided floor or a
    claim above a decided claim; or an adapter's `disputed` mark (after a decision, only when its
    claim is above the covered claim). The floor stays settled and the rest of the claim is
    `pending`, whatever `succeeded` or `failed` reports the entry holds or receives: the money stays
    reserved and no terminal callback is owed. While it stands a read may only raise the claim (new
    generation); it never releases money, raises the floor or ends the dispute. Only an operator's
    decision naming the current generation resolves it (round 20 also let a complete pass resolve
    it; round 21 removed that), and a lift never does;
  - `resolvedMinor`: the claim a resolution covered. The floor settles it and the rest of it is
    released; money claimed above it later stays reserved until its own evidence or decision;
  - `decision`: the latest operator decision (`resolve-refund`): `{ settledMinor, coveredMinor,
    basis, generation, superseded? }`. Not provider evidence. `partial` (P6) releases the unsettled
    rest of the claim it covered only while the recorded success is exactly `settledMinor`, and never
    moves the floor; `superseded` keeps earlier amounts an operator corrected once the recorded
    success stopped matching them, for audit only. `dispute` states what the refund settled, from the
    floor to the claim: the floor becomes that amount and the claim is resolved. `omitted` states that
    it settled the floor (0 for an open refund with nothing settled) and releases only the claim the
    omitting read confirmed. The same decision for the same covered claim answers `unchanged`. A
    `partial` decision repeated without a generation is a retry: `unchanged`, covering the claim it
    covered however far the claim grew (round 22); extending it to a larger claim names the refund's
    current money generation (the block's for a decision held on the block), audited. Round 23 binds
    that token to the effective claim: `<generation>@<claimMinor>` when only the block's evidence
    raises the claim. The decision stores the token it reviewed (`scope`), so a replay with it
    answers `unchanged` and a grown claim answers 409 `DECISION_STALE` with the new token. Every decision is audited in the ledger's `refundDecisions`;
  - `contradiction`: every copy of a complete pass reported the refund failed while the floor was
    settled. The floor stays; the unshown-refund hold asks an operator to check the provider;
  - `omitted { observedAt, claimMinor, generation }`: a pass complete as a whole (round 21: complete,
    and every refund read it planned answered; a provider's "no such refund" counts as an answer),
    planned with this open refund known at that claim and generation, no longer listed it. Releases nothing; it lets an operator
    record what the confirmed claim settled (`basis: "omitted"`) only while the claim and generation
    still match. Any later report of the refund removes it;
  - `acknowledged { resolution, amountMinor }`: a lift acknowledged this settled refund as unshown,
    at most the amount the hold reviewed.

The refund's state is derived from all of it (`refundView`). A failure counts only when one report
is sufficient on its own: it reports 0, the requested amount, or (after a partial success) exactly
the unsettled rest, and it names no other request key or merchant reference than the refund's live
reports and its attribution.

| Evidence | Derived state | Money |
| --- | --- | --- |
| a `succeeded` report at the largest live amount | `succeeded`, at the largest success | in `refunded` |
| a `succeeded` report below the largest live amount (a partial success), no sufficient failure | `succeeded`; the rest (`remainderMinor`) stays reserved | success in `refunded`, rest in `pendingRefund` |
| a partial success and a sufficient failure | `succeeded`; the rest is released (`releasedMinor`) | success in `refunded` |
| a partial success at exactly the operator's `partial` decision | `succeeded`; the rest of the claim the decision covered is released (`releasedMinor`) | success in `refunded`; any uncovered part stays in `pendingRefund` |
| a disputed claim (round 20) | `pending` at the claim; the floor settled | floor in `refunded`, claim − floor in `pendingRefund` |
| a dispute decided on its current generation (round 21: no read resolves it) | `succeeded` at the floor, or `failed` when the whole claim failed with nothing settled | floor in `refunded`; the rest of the resolved claim released |
| an omitted open refund and an operator's `omitted` decision | `failed` at 0, or `succeeded` at the floor | floor in `refunded`; the omitted claim released |
| open reports and a sufficient failure | `failed` | releases the reservation |
| failure reports only, no live report | `failed` | none |
| open reports, no sufficient failure | `pending` or `unknown` | in `pendingRefund` |

The requested amount is the largest live report; a failure report never raises it. Any other
failure is kept but proves nothing, and the money stays reserved: a 1,000 failure next to a 3,000
open refund, one larger than the refund, one recording another request key or merchant reference,
or an anonymous zero failure next to a keyed failure of the wrong amount (neither report is
sufficient alone). A disputed attribution names no request, so a failure report carrying a request
key is never sufficient under it. One carrying no key and no other reference still fails the
operation, because it is a fact about the operation, but it never releases a command (section 5).
Because each state's evidence only grows and the derived state reads all of it, reports in any
order give the same state: a success outranks a failure whenever it arrives, and a sufficient
failure seen before the open report still fails the refund.

| Callback | Owed when | ID |
| --- | --- | --- |
| `refundPending` | the refund is first open | `<provider>:refunded:<id>:pending` |
| `refunded` | the refund succeeds; again with the delta if a larger success is reported | `…:succeeded`, then `…:succeeded:<total>` |
| `refundFailed` | a failure releases money: the requested amount (none when that is 0), or the unsettled rest of a partial success; again with the delta if a later report releases more | `…:failed`, then `…:failed:<total>` |

The entry records what it announced (`announced`), so each callback is owed once. Every callback
also carries the order's booked totals (section 7). **A native ID
names one refund for its whole life** (Contract in `docs/payments-design.md`), so there is no
reopening: a refund after a failed one has its own ID. Moyasar keeps `<paymentId>:refund` for its
one successful refund and names a failed or unknown request
`<paymentId>:refund-attempt:<requestKey>`.

**Settling an open refund.** A provider may keep answering `unknown` while the payment could still
take the refund (Moyasar does, because a timed-out synchronous refund can still land). For every
entry with open money (an open refund, or the unsettled rest of a partial success) that names its
request, and when the provider has `findRefund`, `reconcileOrder` asks `findRefund` with the
request key, merchant reference, requested amount and order currency. It runs independently of
`fetchRefund`, so an individual read that fails never hides what the lookup finds. Only `found` for
the same native ID is applied, through the same validator as every read. For an attribution that
rests on evidence, `found` confirms it; for an inferred one it records the operation and the
attribution is derived again, because a lookup that matched by merchant reference proves no more
than the reference did. `absent` is not failure (money rule P2): a request whose response was lost
can still land, so the refund stays reserved until the provider reports an outcome, and each
reconciliation logs why. An entry without `request` (made by a provider read, such as a dashboard
refund), or with a disputed one, is logged the same way and has no operator exit for its failure:
nothing ties an operator's word to that native operation, so only provider evidence (a snapshot or
`fetchRefund`) settles it. The one operator decision about an operation rather than a command is a
final partial settlement: `POST .../resolve-refund` with `{ refundId, settledAmount }`, for any
refund with open money (listed in the admin order's `openRefunds`). Input is checked first: an
amount of 0 or less, or not below the requested amount, is 400 `INVALID_AMOUNT` whatever the
refund's state, and an ID neither the ledger nor a standing block's `refundEvidence` knows is
`REFUND_NOT_FOUND` (a block-only refund is decided against the refund its evidence describes and the
decision is held on the block, section 2). A disputed or omitted refund is decided on its own branch
(`basis: "dispute"` or `"omitted"`, naming `generation`; a stale or missing one is 409
`DECISION_STALE` with the current scope, round 21), and a refund that reserves nothing and holds no
dispute or omission (a closed one, a decided one included) is 409 `NOTHING_TO_RESOLVE` (round 21). It
then records the `partial` decision when the
refund still reserves money and the amount is no less than any recorded success
(`MONEY_COMMAND_CONFLICT` otherwise), answers `refund: "unchanged"` on a repeat (a conflict once the
recorded success has passed the repeated amount, since it can never fire again), and refuses another
amount with a conflict unless the recorded success no longer matches the stated amount. Then it
records the correction (`refund: "corrected"`, the earlier amount in `decision.superseded`): no
smaller than the success when the success grew past the stated amount, exactly the success when the
stated amount was entered too high. The rest is released in the write that first holds both the
decision and a success of exactly that amount: the decision's own write when the success is already
recorded, otherwise the follow-up read or a later one. The response's `releasedAmountMinor` is what
the committed order released when the call answers (0 until such a success), and
`pendingReleaseAmountMinor` what the decision can still release, from the refund as the follow-up
read left it: at most what the refund still reserves, and 0 once the decision can no longer fire. Tap's `findRefund` never answers `absent` (its
lists lag).

`fetchRefund` re-reads on every reconciliation (`reconcileOrder`): webhooks, returns, order
refreshes, admin reconciles and the sweeper. It reads every ID the webhook named, settled or not
(a detail read can be ahead of the order's list), every refund with open money, and every ID an
operator hold names. What the snapshot says about an ID never suppresses its read. When a read of
an ID the webhook named fails, the reconciliation still applies everything it could verify (the
snapshot, the other reads, the lookups) in its write, and then fails the delivery with that read's
error, so the provider's retry reads the ID again. A refund read on its own counts as part of the
read for attribution (P5): a refund `fetchRefund` returns with the command's request key completes
that command in the same write, even while the order snapshot does not list it yet.

The refund allowance (`refundAllowanceUsed`) is used up by any refund that is not `failed`, partial
or full, and by an unresolved refund command. When `capabilities.multipleRefunds` is false
(Moyasar), a second refund is refused with `REFUND_LIMIT_REACHED`.

## 4. Checkout

An order reference has exactly one provider checkout (bnpl parity). `checkoutAttempt` holds
`{ hash, requestKey, tokenNonce, startedAt, result?, hooked?, processingToken?, processingUntil? }`.
`hash` fingerprints the canonical request, owner and redirect destinations. `requestKey` is the
create request's idempotency key. `startedAt` is the first create, and anchors the provider's
create replay window. The return token is derived from `tokenNonce` with the server secret, so only
the nonce and the token's hash are stored, and an identical create can be replayed with the same
return URL. The hosted payment URL is a bearer link and is never stored: a replay reads it fresh
with `fetchOrder`.

| State | Shape | Entered by | Next |
| --- | --- | --- | --- |
| Reserved | no `result`, live claim | `reserveCheckoutOrder` inserts the row (unique insert on `orderReferenceId`) with the amount, currency, owner, reference, URLs, request key and token hash | create |
| Rejected | row deleted | the provider definitively refused the initial create (`discardRejectedCheckout`) | the reference is free |
| Uncertain | no `result`, claim lapsed | the create call's outcome was lost | `recoverCheckout` |
| Created | `result`, not `hooked` | `recordCheckoutResult` records the provider IDs (create-result CAS on the claim and request key) | `deliverCreatedHook` |
| Finished | `result`, `hooked` | the hook ran (or none is configured, or the checkout was declined or dead) | every later request is a replay |

Rules:

- Same reference, same hash: answer about the same checkout. Same reference, other hash, owner,
  provider, amount or currency: `CHECKOUT_CONFLICT`. No request ever creates a second provider
  checkout for a reference; after a decline or expiry the merchant uses a new `orderReferenceId`.
- **The checkout response** is a union on `outcome`, classified from the current row (never from
  the create result): `payable` (with `checkoutUrl`), `paid`, `pending` (the checkout exists but no
  payable page can be handed out), or `closed` (`status` is `declined`, `expired`, `canceled`,
  `voided` or `closed`; the checkout ended unpaid and is never reopened). `status` is a canonical
  status and `expiresAt` a `Date`. A verified capture after a create-time decline answers `paid`.
- **The hosted page.** A fresh create hands out the page from its response. A replay or resume
  reads the provider again and hands out the page from that snapshot. An unverifiable read answers
  `pending`, or 409 once the checkout is past its expiry. The expiry is checked again when the
  answer is built, so a page that expired while `onCheckoutCreated` or callbacks ran is withheld. A page is handed out only while the
  provider reports an open status, before the effective expiry (the provider's, or else the one the
  create recorded), and never when it is the plugin's return route. A create response that is not
  plainly payable (captured or declined at create, or a replay reporting the charge's current
  state) is reconciled before the answer, so a charge captured at creation answers `paid` and its
  money is recorded.
- **Recovering an uncertain create** starts from a provider order a webhook already bound to the
  row. Otherwise it calls `findCheckoutsByReference(reference, ctx, { idempotencyKey })` and accepts
  only the one candidate whose request key is exactly the create's. Two such candidates go to an
  operator (409), and unkeyed candidates never prove anything. When nothing is adopted (no match, no
  search, or a search that failed or was capped) and the provider replays creates
  (`replayableCreateWindowMs`), the identical create is sent again while it can still reach the
  provider inside the window: from `startedAt`, less a 5-minute margin for the dispatch budget,
  checked after the last awaited step, immediately before the send. Otherwise the answer is 409 with
  the reason. A refused replay keeps the checkout's identity, since the original request may have
  created a checkout. A recovered checkout is recorded like a fresh one (`onCheckoutCreated` runs
  with `recovered: true`) and then reconciled, so the answer is `paid`, `payable` with the verified
  hosted URL, `pending` or `closed`.
- **A create-time decline** goes through `reduceFacts` and the outbox, so `onDeclined` fires once
  even when a webhook reports the same decline.
- **The integration hook** (`onCheckoutCreated`) runs under the attempt's claim
  (`processingToken`, 5 minutes), renewed every 100 seconds with its token while the hook runs, so
  a retry of the same checkout answers 409 instead of starting a second invocation.
- **Checkout identity.** A read whose request key is not the checkout's is never applied
  (`assertReconcileTarget`). A provider order the row has not recorded is adopted only when its
  read reports exactly the checkout's request key.

## 5. Money command

`moneyCommands` is a JSON list of `{ key, hash, id, state: "pending" | "completed" | "released",
... }`, keyed by operation and merchant reference (`merchantRefundId` for refunds, at most 50
characters; the provider order for void and cancel). `id` is the reservation's own ID: operators
resolve a command by it, because a released reference can name a new command. `hash` fingerprints
the canonical input, which includes the target provider order. A pending entry persists its
identity in the reserving write, before dispatch: `operation`, `reference`, target
`providerOrderId`, `requestKey`, `amountMinor`, `currency`, `reason`, `reservedAt` (never moves; it
anchors the replay window), and the dispatch lease `token` and `leaseUntil`. A completed entry an
operator confirmed carries `awaiting` (the command's target, plus the native IDs the operator
named: `refundId`, and `refundIds` for a refund the provider split; and `rejectedRefundIds`, the
provisional refunds an operator corrected away from, which never answer it) until a provider read
records the operation. A refund command completed by a match on its merchant reference alone (P5) keeps a
`binding` (target, reference, request key, amount). Every write checks the binding again from the
whole ledger and sets `unproven: true` while the reference no longer singles out the native IDs
the command's result names; an unproven command reserves its amount again (section 2), keeps the
order due, and is listed as `awaiting_reconciliation`. A released entry is keyed `released:<id>`,
so it no longer holds the reference. Every entry carries its `id` from the reserving write; an
entry without one is refused as invalid stored data. The money rules P1–P8 in
`docs/payments-design.md` govern it. Every write that changes the journal also re-derives the order
(section 2). A command completes, or a hold clears, in the write that records an operation that
proves it (P5); an operation another command owns, or one a reference cannot single out, is
recorded without completing anything.

| From | Event | To |
| --- | --- | --- |
| none | `reserve`: same key with another hash, or a pending entry for another provider order | 409 `MONEY_COMMAND_CONFLICT` (P4) |
| none | `reserve`: `check` passes against the latest row (refundable balance, allowance, method rules) | `pending`, holding the dispatch lease |
| `pending` | first dispatch definitively rejected (including throttling, `PROVIDER_RATE_LIMITED`) | entry removed (reference free again); the same write re-derives the order, so a void's held-back rest books, and owed callbacks are delivered |
| `pending` | result verified, and the freshly loaded row lets this command take its operations | `completed` with the saved response, in the same guarded write as the facts |
| `pending` | a reply or a recovered result names an operation another command answers with, holds or is attributed, or one the ledger keeps disputed (P5) | unchanged, with its reservation; the operations' money is recorded without attribution; 409 `MONEY_COMMAND_CONFLICT` (a recovery reports it unresolved) |
| `pending` | a reply arrives after another worker took over the dispatch, or the reservation changed | unchanged by this worker; the reply's facts are recorded (P7) and the request fails |
| `pending` | a verified refund reply or recovery lookup meets stored money that cannot take it (the settlement write throws a discrepancy, e.g. a stale local reservation of a refund that has since failed) | unchanged, with its reservation and nothing recorded from the reply; a block naming the outcome's native IDs and money (`refundEvidence`) is recorded; 409 `PROVIDER_DISCREPANCY` with its `commandId` (a recovery reports it unresolved with that code) |
| `pending` | the refund call answers `failed` for the command's provider order, with the requested amount or 0 (Moyasar, payment voided) | `completed` with `state: "failed"`; no money moves, an open refund record under that ID fails and owes one `refundFailed` (P2b) |
| `pending` | the refund call answers `failed` with any other amount | stays `pending`, lease ended; 409 `REFUND_OUTCOME_UNKNOWN` |
| `pending` | outcome lost (thrown error, timeout, 5xx, `unknown` or inconsistent result) | stays `pending`, lease ended; 409 `REFUND_OUTCOME_UNKNOWN` |
| `pending` | a void's or cancel's outcome lost (thrown error, timeout, 5xx), or a reply that did not settle the command whose read after it fails or does not show it yet, or the void reply's amount cannot be verified, and no discrepancy stands | stays `pending`, lease ended; the read is recorded through reconciliation; 409 `VOID_OUTCOME_UNKNOWN` / `CANCEL_OUTCOME_UNKNOWN` with its `commandId`, logged as a warning |
| `pending` | the read after a void or cancel is a typed money discrepancy, the write that settles it finds the read's money does not add up, or the read fails (a timeout included) or cannot settle it while a block stands (raised by recording that read, or earlier) | stays `pending`; a block is recorded (or already stands); 409 `PROVIDER_DISCREPANCY` with its `commandId` (P8) |
| `pending` | a refund, void or cancel call throws a typed money discrepancy | the block is recorded first; a refusal before dispatch then removes the entry (nothing was sent) and answers 409 `PROVIDER_DISCREPANCY` without `commandId`; otherwise it stays `pending` and answers 409 `PROVIDER_DISCREPANCY` with its `commandId` |
| `pending` | the void reply reports the payment voided and names the reversal, with an amount the payment can hold | `completed` in a write that records that void alone; the follow-up read only adds what else the provider reports, and its failure is logged (saying whether the order is still scheduled for another read), never a 409 (P7) |
| `pending` | the void or cancel reply carries an observation whose write completes the command (live sandbox F12-1: a cancel reply showing the checkout canceled, a void reply whose order shows the reversal) | `completed` with the saved response; 200 with it even when the follow-up read fails (logged as a warning, saying whether the order stays scheduled) or a discrepancy block stands after it (the answer adds `discrepancy`); a retry replays the saved 200 |
| `pending` | a refund or void re-send's dispatch claim finds a standing discrepancy | unchanged, nothing sent; 409 `PROVIDER_DISCREPANCY` with its `commandId` (P8) |
| `pending` | refund recovery finds no identity evidence while a discrepancy stands, including inside the in-flight grace | unchanged, nothing sent; 409 `PROVIDER_DISCREPANCY` with its `commandId` |
| `pending` | refund recovery's lookup (`findRefund`, or the snapshot fallback) meets money that does not add up | a block is recorded before any re-send claim; unchanged, nothing sent; 409 `PROVIDER_DISCREPANCY` with its `commandId`. A transport or shape failure stays an ordinary `inconclusive` |
| `pending` | the ledger proves it (a void, a cancel, a refund carrying the command's identity, P5) | `completed` in the write that records it, with the verified native IDs in its result |
| `pending` | only a merchant reference ties a refund to it, on a provider whose refunds carry the request key (`refundsCarryRequestKey`) | unchanged, with its reservation |
| `pending` | only a unique merchant reference ties a refund to it, on a provider that takes several refunds | `completed` with a `binding` and `unproven: true`: the refund is booked and the command's amount stays reserved until its key, its own reply or an operator's named ID proves it |
| `pending` | only a unique merchant reference ties a refund to it, on a single-refund provider | `completed` with a `binding`; the claim is released |
| `pending` | recovery: `findRefund` says `found` (any time), each operation carrying the command's key, or carrying no request identity on a single-refund provider that does not declare `refundsCarryRequestKey` | `completed` from the provider's record |
| `pending` | recovery: `found` with an operation tied by merchant reference alone | the record is applied; the command completes only if P5 derives it from the whole ledger in that write (with a `binding`), otherwise stays `pending`, unresolved |
| `pending` | recovery while the lease is live or within the in-flight grace, with no discrepancy standing | unchanged; 409 `REFUND_OUTCOME_UNKNOWN` |
| `pending` | recovery: `absent` / `inconclusive`, and `safeResend` allows it (P3) | dispatch claimed (balance re-checked), the window re-checked after the claim, the identical request sent again |
| `pending` | recovery: the balance no longer supports the re-send, or the window closed during the claim | unchanged, read-only; 409 |
| `pending` | re-send definitively refused (including throttling) | fresh lookup: `found` completes it; anything else leaves it `pending` with its reservation (P2); 409 `REFUND_OUTCOME_UNKNOWN` |
| `pending` | recovery: anything else (`absent` with no safe re-send) | unchanged; 409 naming the operator |
| `pending` | void or cancel retried by an admin, within the in-flight grace | unchanged; 409 `VOID_OUTCOME_UNKNOWN` / `CANCEL_OUTCOME_UNKNOWN` with its `commandId` (P1) |
| `pending` | operator `not_applied` (P6), and no live refund the order records carries the command's request key | `released` under its ID; the reference and reservation are free |
| `pending` | operator `not_applied` while a live refund carries the command's key (even one too small to settle it) | unchanged; 409 `MONEY_COMMAND_CONFLICT` naming the refund |
| `pending` | operator `applied` (P6) | `completed` with `resolvedByOperator` and `awaiting`; if the ledger already holds the matching record, `awaiting` clears in that same write |
| `pending` | operator `applied` naming IDs (`refundId`, `refundIds`) the order records live for another request, whose recorded live amounts cannot add up to the held amount, or that another command answers with, attributes or holds, or that the ledger keeps disputed | unchanged; 409 `MONEY_COMMAND_CONFLICT` |
| `pending` | operator `applied` naming every part of a split, failed parts included, whose requested amounts add up to the command's (round 29) | `completed`; the hold binds in the same write once the parts are recorded, and the command settles at the sum of the live parts |
| `pending`, or `completed` + `awaiting` | operator `applied` naming every recorded refund carrying the command's confirmed key, at least one live, where a failed part reported 0 and no read saw its amount (round 32: one such part is enough, beside failed parts seen at their amount), and what the parts asked to move stays below the command's (round 31) | the hold binds at the live parts (`splitRefundResponse`); the result keeps `failedTarget`, since it is below the command's amount. The same set with a carrier of the key left out, or with live parts above the command's, is 409 `MONEY_COMMAND_CONFLICT` |
| `pending` | operator `applied` naming one refund the order records as failed, with a report of 0 or the command's amount that no report proves is this request's (round 30) | unchanged; 409 `MONEY_COMMAND_CONFLICT` naming the exits: `resolve-refund-owner` for the command, `not_applied`, `verify-refunds`, or every part of a split |
| `pending` | the ledger records failures under the command's confirmed key while no live refund carries it, and they prove the request failed | `completed` with `state: "failed"` and `failedTarget` (the refund target: reference, amount, request key), so a later contradiction can reopen it (round 30) |
| `pending` | any read completes the command (by key, by identity, by an ownership decision or by reference) while its dispatch may still be active (the lease, or the in-flight grace after it) | `completed` as for that read, keeping the dispatch's token, lease and `reservedAt` (round 31); every operator decision on it, and on a hold it reopens into, waits out the grace (409 `MONEY_COMMAND_CONFLICT` with its `commandId`). A read after the grace drops them |
| `pending` | operator `applied` naming a refund on which a read also confirmed another request's key (round 29) | `completed` as above, with an ownership decision recorded in the same write (`refundOwnership`, `overruledKeys`) |
| `pending` | operator `not_applied` with `disownRefundIds` naming every live refund that carries the command's key only as observed (up to 1,000) | `released`; the disowned refunds stay booked, the released record keeps them with the request key |
| `pending` | operator `not_applied` with `disownRefundIds` naming a confirmed carrier, or leaving an observed carrier out | unchanged; 409 `MONEY_COMMAND_CONFLICT` |
| `pending` | `resolve-refund-owner` assigns recorded refunds to the command (round 29) | the decision is recorded on each refund entry; the same write re-derives the order, so the command completes when the refunds carry its amount, or (round 30) as failed when a failure under an assigned refund reports 0 or the command's amount and no live refund carries its key, or at its live parts when every refund carrying it was assigned and the parts carry it (what they asked to move adds up, or round 31: every failed part reported 0 unseen, at least one is live and the live parts do not exceed the amount) |
| `pending`, or `completed` carrying the dispatch fields | `resolve-refund-owner` assigns refunds to the command while its dispatch may still be in flight (the lease, or the in-flight grace after it) | unchanged; 409 `MONEY_COMMAND_CONFLICT` with its `commandId` (round 30; round 31: any result a read saved during the dispatch, including one saved as failed and its reopened hold) |
| `completed` with `failedTarget` | `resolve-refund-owner` assigns refunds to the command (round 31) | the decision carries the target's request key, so it counts for the command's claims: a live part assigned to it reopens it, and it settles as the parts carry it |
| `pending` | `resolve-refund-owner` assigns a refund that carries the command's key to no command or to another command | the refund stops counting for the command: `not_applied` succeeds once no other carrier remains |
| `pending` | a read confirms the command's key on a refund disowned for a released command with the same key | unchanged: the disowned refund never settles it automatically; an operator names it or decides it belongs to no command |
| `pending` | settlement or recovery receives a `found` answer or a direct reply on a refund another request's confirmed key claims | unchanged; the refund is recorded with both confirmed keys, and an operator decides |
| any | operator `not_applied` with `refundId` or `refundIds`, or `applied` with any ID the adapter's `refundIdCarriesMoney` refuses (a Moyasar attempt ID) | unchanged; 400 |
| `completed` + `awaiting` | the ledger records the named IDs live for no other request, together carrying the held amount, or the command's operation by identity (P5); a single named ID's failure that one report proves (it carries the command's key, an ownership decision assigned the refund to the command (round 30), or the payment-wide terminal fact holds: nothing refunded or pending, the capture fully voided or the provider reporting it cannot take a refund) while no live refund carries the command's confirmed key (round 30); the void or cancel | `awaiting` cleared in that same write; the result saves the verified native IDs; a hold matched by merchant reference alone (single-refund providers only) keeps a `binding` |
| `completed` + `awaiting` without named IDs, on a provider that takes several refunds | only a merchant reference ties a refund to it (an independent dashboard refund can reuse the reference) | unchanged; the hold and its reservation stay until the operator names the refund or an operation carrying the command's key arrives (round 10, I5) |
| `completed` + `awaiting` | an anonymous failure under a named ID, a record of another request, or a disputed one | unchanged; the hold stays |
| `completed` + `awaiting` with named IDs | a failure the command's key proves, while a named ID is unrecorded or live (round 30) | unchanged: the key never settles the hold as failed past the refunds the operator named |
| `completed` with `failedTarget` (saved as failed, or round 31 a split settled at its live parts below its amount) and no `binding` | a write records a live refund carrying the command's confirmed key that no other command owns and that the result does not name (round 30; round 31: a part the operator missed) | reopened: `awaiting` takes the target with `reopened: true`, the result says `pending` at the command's amount without `resolvedByOperator`, `failedTarget` is dropped, and the amount is reserved again; the same write binds it when the live carriers add up. A retry replays `pending`; the admin order lists it as `awaiting_reconciliation`. Round 32 (engine important 1): when the write is the command's own answer (its reply or a found lookup, reaching it pending or provisional, naming the failed part after the paid part was recorded), that call answers the hold's `pending` too, never the answer's own failure |
| `completed` + `awaiting` | the command's own late reply or lookup answer lands (round 31) | the facts are recorded; the result is never refreshed from the IDs it names (the hold's result is the reducer's); the call answers the saved result |
| `completed` + `awaiting` with `reopened` | the live carriers add up to the amount, or an operator names every part (`applied`) or assigns every part (`resolve-refund-owner`) | `completed` at the live parts (`resolvedByOperator` only when an operator's naming or decision settled it) |
| `completed` + `awaiting` with `reopened` | `resolve-refund-owner` decides the live carriers belong to no command | `completed` with `state: "failed"` again, `failedTarget` kept |
| `completed` + `awaiting` with `reopened` and no named IDs | operator `not_applied` once no live refund carries the command's confirmed key | `released`; while one does, 409 `MONEY_COMMAND_CONFLICT` naming it |
| `completed` + `awaiting` naming refunds the order all records as failed | operator `not_applied` once no live refund carries the command's key (round 30, engine blocker 1: a failure of another amount, or without a key, never clears such a hold) | `released`; while one does, 409 `MONEY_COMMAND_CONFLICT` naming it |
| `completed` + `awaiting` naming refunds each recorded as failed, or unrecorded and shown without money by its own read made for the decision (the adapter's typed "no such refund", refused as another order's refund, or no money reported; at most 50 such reads) | operator `not_applied` once no live refund carries the command's key (round 31, engine important 4: a typo, another charge's refund, Moyasar's `<paymentId>:refund` for a failed request) | `released`, logged; the released record keeps the unrecorded IDs and the actor (`unshownRefundIds`, `actor`, round 32). A read that fails (a bare 404 included) or shows money, also under another refund ID, keeps the hold (409 "already has a verified result"). Admin order reads count such a hold as fixed until the decision's reads show it |
| `completed` with `failedTarget` | operator `applied` naming refunds that include an ID the saved result does not name | becomes a hold on the named refunds (`command: "updated"`), the amount reserved again until a read records them (round 30); the named refunds are checked like any correction (owner, identity, amount) |
| `completed` + `awaiting` | on a provider whose refunds carry the request key, a named refund recorded without the command's key | unchanged; the hold stays until a read shows the key (or the command's key answers it by identity) |
| `completed` + `awaiting` with named IDs | only a merchant reference ties another refund to it | unchanged; the hold stays: a named correction yields only to its verified IDs or to an operation carrying the command's key |
| `completed` | retry with the same reference and input | replay the saved response as the journal holds it (P7); no provider call. A replay never refreshes it: only the command's own late reply or lookup answer does, from the ledger, keeping a split's meaning (`splitRefundResponse`: the live parts' sum, round 31), and never on a hold |
| `completed` + `binding` | a write where the reference still singles out the native IDs the result names | unchanged; once the command's own key reaches those operations, the binding is dropped (the attribution now rests on evidence) |
| `completed` + `binding` | a write records other operations carrying the command's key that answer it (P5) | the result names those operations, `binding` and `unproven` are dropped, and the provisional operations are no longer the command's (superseded) |
| `completed` + `binding` | the command's own direct reply arrives (a late dispatch, a re-send) | the result becomes the reply's response in the write that records it, `binding` and `unproven` are dropped (superseded) |
| `completed` + `binding` | a write where it no longer does (another operation under the reference, another set of candidates) | `unproven: true`: the amount is reserved again and the order is due |
| `completed` + `unproven` | the reference singles out the same IDs again, on a single-refund provider | `unproven` cleared; on a provider that takes several refunds a reference match stays unproven |
| `completed` + `binding` | any operator decision while the dispatch the read completed provisionally may still be in flight (its kept lease, or the in-flight grace after it) | unchanged; 409 `MONEY_COMMAND_CONFLICT` with its `commandId`; the provisional completion keeps the dispatch's token, lease and `reservedAt`, the sending worker keeps renewing the lease, and the command's own reply drops them (round 10, I6) |
| `completed` + `binding` | operator `applied` naming exactly the IDs the result names | becomes an operator hold on those IDs (`awaiting`), `command: "updated"`; the same write clears it with the operator's word as evidence |
| `completed` + `binding` | operator `applied` naming other IDs that nothing contradicts (owner, identity, amount) | becomes a hold on the named IDs with the provisional ones in `rejectedRefundIds`, `command: "updated"`; the amount stays reserved until the ledger records the named refunds for it |
| `completed` + `binding` | operator `not_applied`, and no live recorded refund carries the command's request key | `released` under its ID; its claim and reference are free, the provisional refunds stay booked as provider refunds |
| `completed` + `binding` | operator `not_applied` while a live recorded refund carries the command's key | unchanged; 409 `MONEY_COMMAND_CONFLICT` |
| `completed` + `awaiting` | operator `applied` with new IDs (compared as a set) that nothing contradicts | `awaiting` and the saved result name them; `command: "updated"` |
| `completed` | operator `applied` with no IDs, or IDs the saved result names (and no binding left to confirm) | unchanged; when a read confirmed another request's key on a named refund, the naming records an ownership decision for this command (`command: "updated"`, `overruledKeys`), so the other command can be released (round 29) |
| `completed` without `awaiting` | operator `applied` with an ID the saved result does not name | 409 `MONEY_COMMAND_CONFLICT` |
| `completed` without `binding` (other than the two holds above) | operator `not_applied` | 409 ("already has a verified result") |
| `released` | operator `not_applied` / `applied` | unchanged / 409 |
| any refund command | `resolve-refund-owner` naming an unrecorded refund, a released command, or a refund another command's verified result or hold names | unchanged; 409 (404 for an unknown command) |

**Dispatch lease (P1).** The reserving write takes a 60-second lease (`leaseUntil`) under a fresh
`token`. The sending worker renews it every 20 seconds while the provider call runs, only while
the entry still carries its token, and ends it (`leaseUntil = now`) when the call returns or
throws. Every re-send first claims the dispatch: a guarded write that matches the entry's `token`
and `hash`, finds no live lease and no in-flight grace (60 seconds after the lease ended; an admin
retry of an idempotent void or cancel waits it out too), re-checks the balance, and writes a fresh
token and lease. Of two concurrent retries only
the winner sends. A release or completion matches the token it read, so evidence gathered for an
older dispatch never resolves a newer one.

Admin retries and the sweeper share one recovery (`recoverRefundCommand`), so both re-send only
when a duplicate is impossible and leave everything else for an operator. A void or cancel is
re-sent only by an admin retry (both are idempotent); the sweeper settles them only from a
verified read.

While any command on the order is `pending`, no other command sends a provider request
(`MONEY_COMMAND_CONFLICT`, naming the pending command's `commandId`). An operator hold does not
block new commands; it counts against the refundable balance (`refundableMinor`), the single-refund
allowance and voiding instead. An unproven command does not block them either; its amount counts against the
refundable balance until it is proven again or confirmed. A refund the provider accepted as `pending` completes the command and
reserves the money (section 3), so the journal is not held while the refund settles. When two
workers settle the same command, the first write wins and the other answers with its saved result.

## 6. Webhook inbox event

`gccPaymentWebhookEvent.status`: `received`, `processing`, `processed`, `failed`, `ignored`.
`dedupKey` is `JSON.stringify([provider, deliveryId])` and is unique (unique insert).

| From | Event | To |
| --- | --- | --- |
| none | verified, not a handshake, payload recognised | `received` (sanitized payload only) |
| `received` / `failed` / lapsed `processing` | `claimWebhookEvent` (5-minute lease; the guarded write also requires the stored lease to have lapsed, so a copy read before a renewal cannot take a renewed lease) | `processing` |
| live `processing` | another copy of the delivery | unchanged (503 `WEBHOOK_PROCESSING`) |
| `processing` | every named order reconciled | `processed` |
| `processing` | no named order is known | `ignored` (200 `{ received, ignored }`) |
| `processing` | the provider throttled a re-read | `failed` (503 `PROVIDER_RATE_LIMITED`, logged as a warning; the provider's retry runs it again) |
| `processing` | any other failure | `failed` (500 `WEBHOOK_HANDLER_FAILED`; the provider's retry or an admin replay runs it again) |
| `processing` | this worker's lease was taken over by another worker (a fenced write found another token) | unchanged, owned by the other worker (503 `WEBHOOK_PROCESSING`; this worker writes nothing more and never enters `onPayload`) |
| `processed` / `ignored` | redelivery | unchanged (200 `{ duplicate: true }`) |

Before anything is recorded:

- An unverified delivery gets 401.
- A handshake gets 200 `{ handshake: true }`. Its secret data (`PaymentVerifyWebhookResult.handshake`)
  goes to `handleWebhookHandshake` in the same request and is never stored or logged.
- An unrecognised payload gets 400.

Processing always works from the stored, sanitized payload, so a provider retry or an operator
replay acts on what was verified and recorded, never on a new body. The adapter's projection
(`projectWebhookPayload`, idempotent) is applied to the stored payload on every read (round 17): a
row an older version recorded reaches routing, the canonical mapping and `onPayload` as the one
projected object a fresh delivery stores. It resolves the delivery's
targets first: `resolveWebhookTarget` when the adapter has it (its answer replaces the payload's
pointers; `null` means no checkout, and the resolved provider order and its local reference
replace the payload's on the inbox row, `providerOrderId` and `providerOrderReferenceId`), then the
order by provider order, then adoption of a create response not recorded yet, only when the
provider reports this order's reference and exactly its request key (a read without a request key
is never adopted). For a provider with `resolveWebhookTarget`, the inbox row's target fields stay
empty until the resolver answers, so a failed lookup never files the delivery under the payload's
unverified pointers. A delivery with no known target is acknowledged as ignored before any merchant code runs, so
`onPayload` sees only deliveries about this installation's orders. The lease is renewed every 100
seconds with its token while the engine works on the delivery (target resolution, reconciliation,
callback delivery) and while `onPayload` runs (round 17). Immediately before `onPayload` starts, a
write fenced by the lease token renews it: a worker whose lease lapsed during the earlier work and
was taken over gets 503 `WEBHOOK_PROCESSING` and never enters the hook, so a slow worker and the one
that took over never run it side by side. A provider retry of a delivery in progress answers 503
`WEBHOOK_PROCESSING` too. A renewal that fails while the hook runs is logged and the hook continues;
delivery stays at-least-once, and the delivery ID lets merchant code deduplicate. When
`resolveWebhookTarget` resolved the target, the events `onPayload` receives name it: each event's
`orderId` is the resolved provider order and its `orderReferenceId` the local order's reference,
while `payload` (and each event's `raw`) is the projection. `onPayload` runs once per delivery;
`deliveryState.payload` checkpoints it across retries.

Processing never trusts event fields. Each target is re-read with `fetchOrder`, and each named
refund with `fetchRefund`, through `reconcileOrder`, the path that return redirects, order
refreshes, admin reconciles and the sweeper use.

## 7. Callback outbox

`callbacks` holds `{ owed: OwedCallback[], lease?, failures? }`. `reduceFacts` appends owed callbacks
in the same guarded write as the facts that cause them, and only for configured handlers. Each
callback names the order's provider order. IDs are stable:

- captures and refunds use `<provider>:<kind>:<native ID>[:<event>][:<total>]`, every variable
  segment percent-encoded (`fake:captured:pay_1`, `fake:refunded:re_1:pending|succeeded|failed`).
  The first announcement of a booking has no total; a follow-up carries the cumulative total it
  brings that booking to, which only grows, and its `amountMinor` is only the delta;
- voids are announced for the order, not per operation. A `voided` callback is owed whenever the
  order's booked void total differs from the total the last `voided` callback announced
  (`announcedVoid { total, count }` on the ledger). Its `amountMinor` is the signed change, negative
  when a refund recorded later, or an explicit amount below what a status-only report booked,
  lowers the total. Its `voidId` names the reversal that books most of the total (ties go to the
  lowest ledger key). Its ID is `<provider>:voided:<voidId>`, then `:<n>` from the second one on
  (`fake:voided:v`, `fake:voided:v:2`): a total that can fall cannot key an ID, so the sequence
  number does. A reversal with nothing captured owes one `voided` callback of 0;
- status changes use `${provider}:${orderReferenceId}:v${version}:status` or `:${target}`, whose
  last segment is a word, so no native ID or reference makes two IDs collide.

Every callback, money and status alike, carries `totals { capturedAmountMinor, refundedAmountMinor,
voidedAmountMinor }`: the order's booked balances once the write that owed it committed. Callbacks
run in order, so the last one delivered carries the totals of the latest write that owed one. A
later write can change the order without owing a callback the merchant subscribed to (a released
reservation, a status with no handler), and a callback can still be waiting for delivery, so
`totals` describes its own write, not necessarily the order now. Merchants reconcile against
`totals`; `amountMinor` is informational, since its intermediate values depend on what each write
saw (section 2).

Handlers are registered through `webhooks()`, but delivery is not tied to webhooks: every path that
records a change (webhooks, returns, checkout, admin actions, order refreshes, the sweeper) drains
the outbox. Delivery (`deliverOwedCallbacks`) claims the queue in one guarded write: an empty queue
is cleared (`callbacks` and `callbacksDueAt` set to null), a queue whose `callbacksDueAt` is still
in the future is left alone (`deferred`, so no path bypasses the backoff), and otherwise the queue
takes a 60-second lease. While a handler runs, the lease is renewed every 20 seconds, only if the
token still matches, so a slow but healthy handler is never invoked twice at once. The claim,
every renewal and every per-callback write move `callbacksDueAt` to the lease's end, so a leased
queue leaves the due query until its lease lapses and cannot take a sweep slot from another order. It delivers in
order and removes each callback with its own guarded write. A handler that throws or rejects (with
any value, `undefined` included) keeps it, and every callback after it, owed; the lease is released in the same write that counts
the failure and sets `callbacksDueAt` with backoff (due at once after the first failure, then after 30 s,
90 s, 210 s and so on, capped at an hour). Delivery needs no provider read: webhooks, returns, order
refreshes and the sweeper (`drainDueCallbacks`) all drain it. Delivery is at least once, so
merchants dedupe on `callbackId`.

## 8. Return redirect

`GET /gcc-payments/return/:provider/:token` and `.../:token/cancel`. The token is 128 bits; only
`hashReturnToken(token)` is stored. URLs resolve against `ctx.context.baseURL`, never the request.

| Condition | Destination |
| --- | --- |
| Malformed token, unknown token, or provider mismatch | configured pending page (no reference) |
| `tap_id` names another provider order | configured pending page, without a provider read and without the reference |
| Reconciliation throws `AMOUNT_MISMATCH` (wrong amount, currency, or an overpayment) | failure, `code=AMOUNT_MISMATCH` |
| Reconciliation throws anything else | pending |
| Paid (an authorisation, or money still held after any partial void), holding less than the amount, and `acceptPartialPayment` does not accept it | failure, `code=UNDERPAID` |
| Paid | success |
| `canceled` | cancel |
| `declined`, `expired`, `voided` | failure |
| Still payable, `/cancel` path | cancel |
| Still payable | pending (never failure) |

A settled order skips the provider read, except a checkout that ended unpaid (`declined`,
`expired`, `canceled` with nothing captured): a capture the payer just made supersedes that end, so
it is read, and a failed read sends the payer to pending. Owed callbacks are delivered either way. Stored
destinations are re-checked against the allowed origins (`baseURL`, `trustedRedirectOrigins`,
configured URLs) before redirecting. Any error ends in a redirect to pending, never a 500. The
return path and the webhook share one reconciliation path and one callback outbox, so a race
between them records each fact and callback once. The answer is chosen from the row as it stands
after callback delivery, so a reversal committed while a callback ran decides it (the checkout
answer does the same). An underpaid order keeps the status its money implies (usually
`partially_captured`, but a partial void leaves it `voided` with money still held, which answers
`paid` with `underpaid`); only the payer's destination differs.

## 9. Due work and the sweeper

Two indexed columns make background work queryable without scanning journals (`plugins/schedule.ts`):

- `nextReconcileAt`: the order needs a provider read. That is an open checkout, a refund with open
  money (pending, unknown, or the unsettled rest of a partial success), an unresolved money
  command, an operator hold, a completed command whose attribution is `unproven`, a discrepancy
  block, an incomplete discovery no complete read has confirmed and cleared yet (`incompleteRead`,
  section 2): a refund missing from a failed list is found without another trigger, and repeated
  incomplete reads back off like any read that changes nothing. A block's unexplained hold keeps the
  order due as part of its block (section 2). The column holds the time the work became due; new money work (a command, a hold, an open refund) pulls a later value
  back to now.
- `callbacksDueAt`: merchant callbacks are owed (or, while a delivery holds the lease, when the
  lease ends).

Every guarded write sets a column when its work appears and clears it when the work is gone
(unless the write sets the column itself), so the columns never drift from the journals.

The sweeper is the bound server action `auth.api.gccPaymentsReconcilePending({ body: {} })` (`SERVER_ONLY`,
not reachable over HTTP). A scheduled job should call it, because neither provider guarantees a
webhook for expiry, refund settlement or a lost command. Each run:

1. drains due callbacks (no provider read);
2. reads the orders whose `nextReconcileAt` is at least `staleAfterMinutes` old (default 15),
   oldest first, filtered in the query before `limit` (default 25);
3. for each order runs three independent steps: the provider read (a failure is recorded and the
   row reloaded); recovery from the latest row: each pending refund command by the shared recovery
   (settle on `found`, safe re-send under P3, never a release on `absent` or a refused re-send) and
   each operator-held refund by `findRefund`; and callback delivery;
4. pushes `nextReconcileAt` forward after every order: back to due at once after a change, cleared
   when no work is left, otherwise with backoff (`reconcileAttempts`: 5 minutes doubling, capped
   at 6 hours), so a failing order cannot starve the others. An open checkout first created more
   than `maxAgeDays` ago (default 30) whose read changed nothing is read again a week later: the
   week is the delay between reads, never a reason to skip one. The decision is taken in the
   guarded write against the latest row, so an order that gained an open refund, pending refund
   money, an unresolved command or an operator hold meanwhile keeps the normal schedule.

The result reports `checked`, `changed`, `failed`, `commands { settled, unresolved }` (pending
commands and operator holds the run settled or left; a hold counts as unresolved until a read
records its operation), `unproven` (completed refund commands the run left `unproven`, counted on
every run while they wait for an operator; it does not change the `commands` counts) and
`callbacks { orders, delivered, failed }`.
