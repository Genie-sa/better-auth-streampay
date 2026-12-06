# GCC payments operations

This guide is for the people who run the payments engine. For each thing an admin order read can
show, it says what it means, how to check it, and which admin action resolves it. It assumes the
`admin({ isAuthorized })` sub-plugin and a scheduled sweeper (`auth.api.gccPaymentsReconcilePending`).

The rules behind these actions (reservations, attribution, when money is released) are in the
[design doc](payments-design.md#money-rules), and the states they move through are in
[the state machines](payments-state-machines.md). This guide does not repeat them.

All endpoints are under `/api/auth/gcc-payments/admin` and take the order's `providerOrderId` (a
Moyasar invoice ID or a Tap charge ID). Every decision is checked again against the order's latest
record in the same write, and every decision is audited on the order.

## Routine checks

- **Sweeper results.** Each run reports `checked`, `changed`, `failed`,
  `commands { settled, unresolved }`, `unproven` and `callbacks { orders, delivered, failed }`. A
  command counted `unresolved` run after run needs you ([Stuck commands](#stuck-commands)).
  `unproven` counts completed refunds whose `merchantRefundId` match became ambiguous, or rests on
  the reference alone on a provider that takes several refunds per payment. Each keeps its amount
  reserved until its request key, its own reply or you prove it.
- **Failed webhook deliveries.** List them with `admin.listWebhookEvents({ status: "failed" })`,
  fix the cause (usually an order read that keeps failing), then replay one with
  `admin.redeliverWebhookEvent(id)`. A replay acts on the stored delivery, never on a new body.
- **Callbacks.** Callbacks are delivered at least once with backoff. A handler that keeps throwing
  shows in `callbacks.failed`; fix the handler and the next run delivers again.
- **Rows from pre-release builds.** The engine refuses an order whose stored journals use a
  pre-release format, with an error that says so, and moves no money. Recreate any test or sandbox
  database a pre-release build wrote.

## Reading an order

`admin.getOrder(providerOrderId, { refresh: true })` re-reads the provider and returns the order with
what needs you:

- **`commands`**: refunds, voids and cancels whose outcome is unknown, or that wait for a read to
  confirm an operator's word (`awaiting_reconciliation`). `inFlight: true` means the request may
  still be landing: wait a minute or two before you resolve it.
- **`openRefunds`**: refunds still holding money, disputes, omissions, and partial decisions a
  larger claim outgrew. `settledMinor` is the refund's floor (booked), `requestedMinor` its claim
  (the most any credible copy asked to move), `reservedMinor` the money the order holds for it, and
  `generation` the token a decision names. Use `reservedMinor`, not `requestedMinor`, for the money
  the order holds.
- **`discrepancy`**: the block that stops new refunds and voids (`409 PROVIDER_DISCREPANCY`), with
  `reason`, `generation`, `refundIds`, `voidIds`, the money kept per refund and void
  (`refundEvidence`, `voidEvidence`), and the holds `unexplained`, `unshown` and `captures`.
- **`remote.incomplete`** and **`remote.incompleteKind`**: the last provider read was partial.
  `"gap"` means money may be missing, `"limit"` that the read stopped at the adapter's documented
  bound, `"scope"` a narrower read by design. The order stays due for another read.
- **Audit trails**: `refundDecisions`, `captureDecisions`, `refundOwnership`,
  `discrepancyResolutions` and `refundVerifications`, each with `id`, `actor`, a time and your
  `reason`.

| The order shows | Do this |
|---|---|
| An entry in `commands` | Wait for the sweeper. If it stays, see [Stuck commands](#stuck-commands) |
| `openRefunds[]` settled for less than it asked | If the provider treats the partial settlement as final, see [A refund settled for less](#a-refund-settled-for-less) |
| `openRefunds[].disputed` | See [Disputed refunds](#disputed-refunds) |
| `openRefunds[].omittedAt` | See [Pending refunds the provider no longer lists](#pending-refunds-the-provider-no-longer-lists) |
| `openRefunds[].uncoveredMinor` | An earlier decision covered `coveredMinor`; the refund now claims more. Wait for the provider, or decide the new claim when it is disputed |
| `discrepancy` | Run `admin.reconcile`. If it stays, see [Discrepancy blocks](#discrepancy-blocks) |
| `discrepancy.unexplained` | See [Unexplained money](#unexplained-money) |
| `discrepancy.unshown` | See [Settled refunds the provider no longer shows](#settled-refunds-the-provider-no-longer-shows) |
| `discrepancy.captures` | See [Disputed captures](#disputed-captures) |
| `remote.incompleteKind: "gap"` | Let the sweeper read again, or run `admin.reconcile`. Tap reads at most 25 refunds on their own per pass, so a long list of new refunds takes a few passes |
| `remote.incompleteKind: "limit"`, or a refund on the dashboard the order lacks | Book the refund IDs with `admin.verifyRefunds` ([Booking refunds by ID](#booking-refunds-by-id)) |

## Stuck commands

A refund, void or cancel whose provider answer was lost stays in `commands`, keeps its amount
reserved, and blocks other money commands on the order (`409 MONEY_COMMAND_CONFLICT` with its
`commandId`). The sweeper settles it once the provider's records prove what happened. Act when the
sweeper reports it `unresolved` run after run.

Check the payment on the provider dashboard, then record what you found:

```ts
import { authClient } from "./auth-client";

type Verified =
  | { outcome: "applied"; refundId?: string; refundIds?: string[] }
  | { outcome: "not_applied"; disownRefundIds?: string[] };

export async function resolveStuckRefund(providerOrderId: string, merchantRefundId: string, verified: Verified) {
  const { data: order } = await authClient.gccPayments.admin.getOrder(providerOrderId);
  const stuck = order?.commands.find(
    (command) => command.operation === "refund" && command.reference === merchantRefundId,
  );
  if (!stuck || stuck.inFlight) return null; // nothing to resolve, or wait and retry
  return authClient.gccPayments.admin.resolveCommand(providerOrderId, { commandId: stuck.id, ...verified });
}
```

`POST /orders/:providerOrderId/resolve-command`. Your word moves no money: the endpoint then
re-reads the provider, which records what really happened.

- **`not_applied` needs affirmative evidence**: the provider shows the request failed, or its
  support confirms the request never arrived. A refund missing from the dashboard is not evidence:
  the request may still be in transit, or lists may lag. When all you see is absence, leave the
  command unresolved and ask the provider. `not_applied` releases the reservation and frees the
  reference.
- **`applied`** completes the command, or shows it as `awaiting_reconciliation` until a provider
  read records the refund. Its amount stays reserved meanwhile.
- **Name the refund** with `refundId` whenever it does not carry the request's key, on a provider
  that takes several refunds per payment (Tap, or a custom adapter). For a refund the provider split
  into several operations, pass every part's ID in `refundIds`, failed parts included (`refundId`
  and `refundIds` merge into one set of at most 1,000).
- **On Tap, a named refund must carry the request's key.** A refund made by hand on Tap's dashboard
  never does, so naming it never clears a Tap command. If the engine's request never reached Tap and
  you refunded by hand, confirm that with Tap and resolve the command as `not_applied`; only
  `admin.resolveRefundOwner` can make a keyless refund a command's outcome.
- **On Moyasar, name `<paymentId>:refund`.** An attempt ID (`<paymentId>:refund-attempt:<requestKey>`)
  answers `400`: it never carries money.
- **When the hold clears.** The engine reads the named IDs on every reconciliation, at most 50 per
  pass, and clears the hold once the records under them add up to the command's amount.
- **A refund already recorded as failed** cannot be named alone unless one of its reports proves it
  was this request's failure. The `409 MONEY_COMMAND_CONFLICT` lists the exits:
  `resolveRefundOwner`, `not_applied` if the request moved no money, `verifyRefunds` if the
  dashboard shows it succeeded, or naming every part of a split.
- **When every refund you named moved no money,** your `applied` was wrong. Resolve the command as
  `not_applied` once the provider confirms the request never applied. The release is refused while
  the order records a live refund carrying the command's request key.

Repeating a resolution answers `command: "unchanged"`. While the command is still
`awaiting_reconciliation`, `applied` with different refund IDs corrects them and answers
`command: "updated"`. Voids and cancels resolve the same way.

### A completed command shown again as awaiting

On a provider that does not record request keys, a command whose result rests only on its
`merchantRefundId` is shown as `awaiting_reconciliation` again, with its amount reserved, when a
second refund under the same `merchantRefundId` appears. Check which refund was this request's:

- **The one the match named:** `applied` with the IDs its result names. The extra reservation is
  released in the same write.
- **Another refund:** `applied` with that refund's ID. The amount stays reserved until a read
  records that refund for the command.
- **Neither:** `not_applied` once the provider confirms the request never applied.

### Disowning an observed-only refund

A provider copy can label a refund with the command's request key without confirming it (a list row
that tags a dashboard refund with the key). Such a refund never completes the command, and it
refuses a plain `not_applied`, because it may be the command's own. When you verified that the
command's request never landed and that this refund is a different one, release and disown in one
call:

```ts
await authClient.gccPayments.admin.resolveCommand(providerOrderId, {
  commandId,
  outcome: "not_applied",
  disownRefundIds: [refundId],
});
```

The `409` that refused the plain `not_applied` names the exact `disownRefundIds` to send. The set
must name every observed-only refund (up to 1,000). A refund whose key any read confirmed is never
disowned: record an ownership decision first. Disowned refunds stay booked under their own IDs.
`disownRefundIds` goes only with `not_applied`, and refund IDs only with `applied` (`400`
otherwise).

### A failed command reopened by a paid part

A refund command saved as failed is reopened when a later read records a live refund carrying the
same confirmed key (a split whose failed part arrived first). Its amount is reserved again and a
retry replays `state: "pending"`. It settles on its own once the live refunds carrying its key add
up to its amount, or when you name every part with `applied` or assign them with
`resolveRefundOwner`. The engine never sends the refund again.

## Refund ownership

Each native refund belongs to at most one command. The engine assigns one only on the provider's
confirmed word. When reads confirmed two requests' keys on one refund, or confirmed a command's key
on a refund you verified is not its, decide the owner:

```ts
const { data } = await authClient.gccPayments.admin.resolveRefundOwner(providerOrderId, {
  refundIds,
  commandId, // or null: the refunds belong to no command
  reason: "Checked on the Tap dashboard, ticket 1234",
});
// data.ownership: "updated" | "unchanged"; data.overruledKeys: the other requests' keys overruled.
```

`POST /orders/:providerOrderId/resolve-refund-owner`.

- The decision outranks every key report and automatic match. A pending command whose amount the
  assigned refunds carry completes in the same write. Assigning a single failed refund to a command
  settles it as failed; assigning every part of a split settles it at its succeeded parts.
- `refundId` and `refundIds` combine, up to 1,000 IDs; `reason` is required.
- It answers `409` when the order records no such refund, when the command was released, when
  another command's result or hold names the refund, or while the command's request may still be in
  flight (`inFlight`, up to about 2 minutes). An unknown `commandId` is `404`.
- Decisions are audited in `refundOwnership`. A refund decided for no command stays booked.

## A refund settled for less

A refund that succeeded for part of what it asked keeps the rest reserved, because the provider may
still report it settled. When the provider treats the partial settlement as final, record it:

```ts
await authClient.gccPayments.admin.resolveRefund(providerOrderId, {
  refundId,
  settledAmount: { amount: "10.00", currency: "SAR" }, // what the dashboard shows as settled
});
```

`POST /orders/:providerOrderId/resolve-refund`. The rest is released in the write that first has
both your decision and a provider success of exactly that amount: your call's own write when the
success is already recorded, otherwise a later read. The response says which:

- `releasedAmountMinor`: what the order released when the call answered (0 until a success of
  exactly that amount is recorded).
- `pendingReleaseAmountMinor`: what your decision can still release. Don't count it as available.

A refund only a standing block knows (`discrepancy.refundEvidence`) can be decided too; the decision
waits on the block and applies in the write that clears it. Repeating the call answers
`refund: "unchanged"`. If the provider later reports more settled, or you entered too much, a new
amount answers `refund: "corrected"` with `previousSettledAmountMinor`.

A decision covers the claim you reviewed. When the refund later claims more,
`openRefunds[].generation` appears; send the same amount with that `generation` to extend the
decision. The token is opaque: send it back verbatim. A claim that grew since answers
`409 DECISION_STALE` with a scope that carries the new token.

Errors: `400 INVALID_AMOUNT` (negative, 0, or not less than the refund asked),
`400 CURRENCY_NOT_SUPPORTED_BY_PROVIDER`, `404 REFUND_NOT_FOUND`, `409 NOTHING_TO_RESOLVE` (the
refund reserves nothing and holds no dispute or omission), `409 MONEY_COMMAND_CONFLICT` (an amount
below what the provider already reports settled, or a repeat the provider has since overtaken),
`409 DECISION_STALE`.

## Disputed refunds

When the provider's evidence for one refund contradicts itself (copies with opposite final states,
a failure that does not account for the claim, or a success above an earlier decision), the refund
is frozen. `openRefunds[].disputed` shows `claimedMinor`, `settledBeforeMinor` (the floor, which
stays settled), `generation` and `decidable`. New refunds and voids answer
`409 PROVIDER_DISCREPANCY` naming the refund in `disputedRefunds`, even while `discrepancy` is null.
No provider read resolves a dispute, and lifting a block never decides one.

Check the refund on the provider dashboard and record what it settled:

```ts
const decision = await authClient.gccPayments.admin.resolveRefund(providerOrderId, {
  refundId,
  settledAmount: { amount: "1.00", currency: "SAR" },
  generation: open.disputed.generation,
});
if (decision.error?.code === "DECISION_STALE") {
  // The dispute was raised again or grew: read the order and decide again.
}
```

Any amount in `decidable` is accepted (from `settledBeforeMinor` to `claimedMinor`; `0` only when
`settledBeforeMinor` is `0`). The refund settles at once, on your word, the rest of the claim is
released in the same write, and the refund's terminal callback is owed (`basis: "dispute"`).

Errors: `409 DECISION_STALE` with the current `scope` (no generation, or one that no longer stands),
`409 MONEY_COMMAND_CONFLICT` (below `settledBeforeMinor`, or another amount for a generation already
decided), `400 INVALID_AMOUNT` (above `claimedMinor`). A later, larger claim disputes the refund
again under a new generation; your decision stays, and only the part above it is reserved.
`disputeGeneration` is accepted as another name for `generation`.

## Pending refunds the provider no longer lists

A pending or unknown refund that a complete provider pass no longer shows gets
`openRefunds[].omittedAt` and `omittedClaimMinor`. It keeps its money: a list can lag. If the
provider confirms it never settled, record its `settledMinor` (`0` when nothing settled) with
`admin.resolveRefund`, naming `openRefunds[].generation`. Only `omittedClaimMinor` is released
(`basis: "omitted"`). A read that shows the refund again, or a larger claim, clears `omittedAt`, and
the decision is then refused (`409 DECISION_STALE`).

## Discrepancy blocks

A `discrepancy` that a fresh `admin.reconcile` keeps showing means the provider still reports money
the engine cannot account for. A block that names refunds or voids clears with the first consistent
read that accounts for the money it kept. These parts do not clear with an ordinary read:

- **Unexplained money** (`discrepancy.unexplained`): always yours to lift.
- **Settled refunds the provider no longer shows** (`discrepancy.unshown`): clears only when a later
  complete read shows every one of them again.
- **A disputed capture** (`discrepancy.captures`): decided with `admin.resolveCapture`, never by a
  lift.
- **A one-off corrupt read**: the block kept an impossible amount (a refund above the capture) that
  no later read repeats. `admin.reconcile` answers `409 RECONCILE_FAILED` while the read itself meets
  such money; a `502 RECONCILE_FAILED` is a provider or network failure that a retry may fix.

Work through it in this order:

1. **A refund settled for less and final.** If `openRefunds` or `discrepancy.refundEvidence` shows a
   refund whose request is above its settled amount, resolve it with `admin.resolveRefund`
   ([above](#a-refund-settled-for-less)). The next consistent read then clears the block. Compare the
   dashboard with both places before you call.
2. **A read that keeps failing.** Restore the provider access (credentials, IP allow-list) and run
   `admin.reconcile`. `discrepancy.generation` changes on every new rejection, so compare it between
   reads to tell a standing block from a new one.
3. **A refund or void the provider no longer acknowledges**, or reads back with less money than the
   block kept. Take it up with provider support and send `providerOrderId`, `discrepancy.reason`,
   `refundIds`, `voidIds`, `refundEvidence`, `voidEvidence`, and `remote.incomplete` if set.
4. **Unexplained money.** See [below](#unexplained-money).
5. **Lift it once the provider confirms the amounts**, with `admin.resolveDiscrepancy`.

```ts
const { data: order } = await authClient.gccPayments.admin.getOrder(providerOrderId, { refresh: true });
const block = order?.discrepancy;
if (block) {
  const lifted = await authClient.gccPayments.admin.resolveDiscrepancy(providerOrderId, {
    generation: block.generation,
    reason: `Provider support confirmed the amounts (${ticket})`,
  });
  // lifted.data.outcome: "lifted" (you waived what the read could not show) or "covered" (the read
  // accounted for everything). lifted.data.resolution lists what was waived.
}
```

`POST /orders/:providerOrderId/resolve-discrepancy`. It is not a force-clear: the call reads the
provider again and lifts the block only when every read of the pass is complete or bounded by the
adapter's documented limit (no `"gap"`, no `"scope"` in the order read), every refund and void the
block names was read, and the only thing missing is the money the block kept or held as
unexplained. It moves no money: every reservation stays. A lift on a bounded read is recorded as
`partialRead`, and the order stays due for discovery. The audit entry (`resolution`, and
`discrepancyResolutions` on the order) keeps your reason, the `actor`, and what each refund, void
and hold read back.

Errors:

- `404 DISCREPANCY_NOT_FOUND`: no block stands. A reconcile may have cleared it, or a retry after a
  lost response landed; check `discrepancyResolutions` for your lift.
- `409 DISCREPANCY_CHANGED`: `generation` is not the current block. Read the order again.
- `409 DISCREPANCY_UNRESOLVED`: the reads cannot lift it (a gap, an incomplete order read, a
  required refund read that failed, or money that still does not add up).
- `502 RECONCILE_FAILED`: the provider read failed.

Lift only on the provider's written confirmation, and keep the ticket in `reason`: if a refund
really moved the larger amount, the order now counts less refunded than the provider did. If the
provider cannot confirm the amounts, don't lift; handle further refunds for that order in the
provider dashboard. Other orders are not affected.

### Unexplained money

`discrepancy.unexplained` holds refunded or voided money a read reported without an operation it
could name (a page it could not read, a refund whose ID cannot be read). The money counts as spent
and no read clears it. It shows `requiredMinor`, `unexplainedMinor`, `raisedAt` and, when the
requirement exceeds what the payment can hold, `exceedsCeiling`. Ask provider support which
operations make up that money. On Tap, check the refund ID on the dashboard and book it with
`admin.verifyRefunds` once its own read answers. When the provider confirms it and a fresh read lists
those operations, lift the block. The audit entry records `requiredMinor` against `countedMinor` for
each hold.

### Settled refunds the provider no longer shows

A complete read that omits a settled refund the order books, or shows it with less settled money,
raises `discrepancy.unshown` (`refundIds`, `shortfallMinor`). The reason starts
`gcc-payments: settled refunds booked but not shown by the provider`. The order keeps the refunds
booked. A reconcile that raises only this hold still answers `200`.

Check each ID with `admin.verifyRefunds` (a refund the provider does not have comes back
`unreadable`; Tap answers "Refund id not found") and on the dashboard, then lift with
`admin.resolveDiscrepancy`, which acknowledges them (`resolution.unshown`). If the provider shows the
refund with less money, contact the provider before you lift. If the list only lagged, the next
complete read drops the hold.

## Booking refunds by ID

Some refunds never show in the order read: the tail past an adapter's bound (Tap reads the newest
1,000 refunds of a charge), or a refund the provider's list does not show yet. Book them by ID:

```ts
const verified = await authClient.gccPayments.admin.verifyRefunds(providerOrderId, {
  refundIds,
  reason: "Refunds past the list bound, IDs from the Tap dashboard",
});
```

`POST /orders/:providerOrderId/verify-refunds`. `refundIds` takes at most 50 IDs. It needs the
adapter's `fetchRefund` (both bundled adapters have it), otherwise `400 OPERATION_NOT_SUPPORTED`.
Each ID is read on its own and checked against this order, provider and currency. Each answer is:

- `booked`: verified and recorded.
- `inconclusive`: verified, but no money and no failure, so nothing was recorded.
- `unreadable`: the read failed.
- `foreign`: another refund, order, currency or merchant account.

It moves no money and lifts nothing. If the verified refunds do not add up with the order, it
answers `409 PROVIDER_DISCREPANCY`, books nothing, and records the block. A successful call appends
an audit entry to `refundVerifications`. Mostly for Tap: Moyasar refund IDs are synthetic
(`<paymentId>:refund`) and its order read covers the whole invoice.

## Disputed captures

When the provider's sources disagree on a payment's gross capture (Moyasar's payment record beside
its invoice), `discrepancy.captures[captureId]` shows `provenMinor` (the smaller amount both
support, which the order books), `claimedMinor`, `observedMinor`, `bookedMinor`, `generation`,
`decidable`, `refundFloorMinor` (what the order's refunds still need from this payment) and
`ceilingMinor` (the most the order can capture for it). It clears on its own only when a complete
pass reads both sources agreeing on exactly `provenMinor` and the order books exactly that.
Otherwise ask the provider which amount was captured:

```ts
const decision = await authClient.gccPayments.admin.resolveCapture(providerOrderId, {
  captureId,
  capturedAmount: { amount: "10.00", currency: "SAR" },
  generation: disputed.generation, // the capture's own generation, not discrepancy.generation
  reason: "Checked the provider dashboard",
});
```

`POST /orders/:providerOrderId/resolve-capture`.

| The capture shows | Send | Notes |
|---|---|---|
| `decidable` | Any amount in it (from the larger of `provenMinor` and `refundFloorMinor` to the smaller of `claimedMinor` and `ceilingMinor`) | An amount below `bookedMinor` is a correction: `onCaptured` fires with `correction: true` |
| `decidable: null` with `rejectable` | Exactly `refundFloorMinor`, with a `reason` | Rejects the evidence (audited with `rejectedEvidence: true`). Book a verified gross capture afterwards with `admin.amendCapture` |
| `decidable: null` with `shortfallMinor` | Nothing yet (`409 CAPTURE_BELOW_REFUNDS`) | First release at least `shortfallMinor` of the releasable refund reservations (`releasableMinor`) with `admin.resolveCommand`, `admin.resolveRefund` or `admin.resolveDiscrepancy`, then read the order again. `awaitingProviderMinor` is what only the provider can clear |

Decisions are audited in `captureDecisions`. A decided capture is disputed again only by evidence
outside the range you reviewed. Errors: `409 DECISION_STALE` with `scope`,
`409 CAPTURE_BELOW_REFUNDS` with `scope`, `409 NOTHING_TO_RESOLVE`, `409 MONEY_COMMAND_CONFLICT`
(another amount for a decided generation; the same amount answers `capture: "unchanged"`),
`400 INVALID_AMOUNT`, `404 CAPTURE_NOT_FOUND`.

### Amending a capture decision

If you entered the wrong amount, no provider read changes the booking. Amend your decision, naming
the latest decision for the capture:

```ts
await authClient.gccPayments.admin.amendCapture(providerOrderId, {
  captureId,
  decisionId: latest.id, // the latest captureDecisions[].id for this capture
  capturedAmount: { amount: "5.00", currency: "SAR" },
  reason: "Entered 3.00 by mistake; the settlement report shows 5.00",
});
```

`POST /orders/:providerOrderId/amend-capture`. The amount must lie between `refundFloorMinor` and
`ceilingMinor`. The order books exactly that amount and owes the signed difference once through the
capture callbacks. It answers `capture: "updated"` with the new `decisionId`, or
`capture: "unchanged"` for a retry. Errors: `409 DECISION_STALE` (not the latest decision, or the
capture is disputed again), `409 NOTHING_TO_RESOLVE`, `404 CAPTURE_NOT_FOUND`, `400 INVALID_AMOUNT`,
`409 BALANCE_INVARIANT`.

## Generation tokens

Each endpoint checks only its own token. Send each one back verbatim.

| Token | Where | Endpoint | When it no longer stands |
|---|---|---|---|
| The block's | `discrepancy.generation` | `admin.resolveDiscrepancy` | `409 DISCREPANCY_CHANGED` |
| A refund's | `openRefunds[].generation` | `admin.resolveRefund` | `409 DECISION_STALE` with a `RefundDecisionScope` |
| A capture's | `discrepancy.captures[id].generation` | `admin.resolveCapture` | `409 DECISION_STALE` with a `CaptureDecisionScope` |
| A capture decision's | `captureDecisions[].id` (the latest) | `admin.amendCapture` | `409 DECISION_STALE` |

A partial refund decision for a refund only the block knows is extended with
`discrepancy.generation`. On the client, `error.scope` is typed
`RefundDecisionScope | CaptureDecisionScope`; `"refundId" in scope` tells them apart.

## Error codes

| Code | Status | Meaning |
|---|---|---|
| `MONEY_COMMAND_CONFLICT` | 409 | Another command is unresolved, the reference is reused with other input, or a decision contradicts the order's verified records |
| `MONEY_COMMAND_NOT_FOUND` | 404 | No command with that `commandId` |
| `REFUND_OUTCOME_UNKNOWN`, `VOID_OUTCOME_UNKNOWN`, `CANCEL_OUTCOME_UNKNOWN` | 409 | The provider's answer was lost; the command is reserved and named in `commandId` |
| `PROVIDER_DISCREPANCY` | 409 | A block or a disputed refund stops new refunds and voids |
| `DECISION_STALE` | 409 | The `generation` or `decisionId` you named no longer stands |
| `NOTHING_TO_RESOLVE` | 409 | The refund or capture holds nothing to decide |
| `CAPTURE_NOT_FOUND` | 404 | The order knows no such capture |
| `CAPTURE_BELOW_REFUNDS` | 409 | Releasable refund reservations need more of a disputed capture than any copy claims |
| `BALANCE_INVARIANT` | 409 | The decision would leave refunds above the captured money; nothing changed |
| `DISCREPANCY_NOT_FOUND` | 404 | No block stands |
| `DISCREPANCY_CHANGED` | 409 | The block's generation changed |
| `DISCREPANCY_UNRESOLVED` | 409 | The provider reads cannot support a lift |
| `RECONCILE_FAILED` | 409 or 502 | 409: the read meets money that does not add up; 502: a provider or network failure |
| `REFUND_NOT_FOUND` | 404 | Neither the order nor a standing block knows the refund |

## What no action resolves

A refund the provider recorded without any request identity (one made on the dashboard, say) that
stays `unknown` or `pending` with nothing settled keeps its amount reserved until the provider
reports its outcome. Nothing ties your word to that refund's failure, so there is no operator
release. Ask the provider to settle it, then run the sweeper or `admin.reconcile`.
