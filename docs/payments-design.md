# GCC payments engine: design

Status: working design on the `dev` branch. Nothing here is released.

This document owns the engine's rules. The states and transitions that carry them are in
[`payments-state-machines.md`](payments-state-machines.md). Provider facts are in
[`providers/moyasar.md`](providers/moyasar.md) and [`providers/tap.md`](providers/tap.md). What an
operator does about each block, hold and stuck command is in
[`payments-operations.md`](payments-operations.md).

## Goal

Turn `better-auth-streampay` into `better-auth-gcc-payments`: one package for GCC card gateways.
StreamPay keeps its full feature set. Moyasar and Tap join through a unified payments engine.
The package rename happens at release time; until then `package.json` keeps its current name.

## StreamPay compatibility

Projects depend on the StreamPay plugin today. On `dev`:

1. The root entry (`.`) and `./client` keep exactly the runtime exports and types they have on
   `main`. New code may only add entry points. `tests/compat/root-exports.test.ts` compares the
   runtime export names against the `main` snapshot and fails on any removal.
2. No file under `src/` outside `src/payments/` changes behaviour, and the StreamPay suite stays
   green after every change.
3. The new entry points do not import StreamPay code, and the root entry does not import the new
   code. `@streamsdk/typescript` stays a regular peer dependency: making it optional would change
   install behaviour for existing StreamPay users, whose public types reference it. Revisit at the
   rename.
4. The Better Auth peer range stays `^1.6.0`. The engine needs `adapter.incrementOne` (Better Auth
   1.6.23+), so `gccPayments()` checks for it at init and fails with a clear message.
5. Endpoint keys are prefixed (`gccPayments*`) as well as paths, and the client plugin has its own
   id, so both plugins can be installed together. A coexistence test proves it.

## Package layout

| Entry | Contents |
|---|---|
| `.` | StreamPay plugin, unchanged |
| `./client` | StreamPay client plugin, unchanged |
| `./payments` | Unified engine: `gccPayments()`, `PaymentProviders()`, sub-plugins `checkout`, `orders`, `webhooks`, `admin`, schema, errors, money, status, types, server client |
| `./payments/client` | `gccPaymentsClient()` Better Auth client plugin (with `$ERROR_CODES`), plus the browser-safe constants and DTO types; it imports no Node builtin and nothing from `better-auth/api` |
| `./payments/server-client` | `createPaymentClient()`: direct provider calls for scripts, with no persistence. It also exports the error classes and guards, `PAYMENT_ERROR_CODES`, `formatAmount`/`parseAmount` and `PaymentProviders`, and imports nothing from Better Auth or Zod, at runtime or in its declarations. The built-in `./moyasar` and `./tap` adapters need `zod` at runtime |
| `./moyasar` | `moyasar()` provider, low-level `MoyasarClient`, webhook helpers |
| `./tap` | `tap()` provider, low-level `TapClient`, `hashstring` helpers |

Everything new lives under `src/payments/`:

```
src/payments/
  core/            contract + money, status, errors, url, guards, json, ledger
  providers/http.ts shared provider HTTP helper
  providers/moyasar/
  providers/tap/
  plugins/         checkout, orders, webhooks, admin, return, order store, money commands...
  plugin.ts schema.ts client.ts server-client.ts index.ts
```

The public declarations name no Zod type. Endpoint schemas are typed with a local copy of the
Standard Schema interface (`core/schema.ts`, `PublicSchema<Input, Output>`) with explicit input and
output interfaces, and the exported URL schemas use the one-argument `z.ZodType<AbsoluteUrl>` both
Zod majors declare. Those schemas live in `core/url-schema.ts`, apart from `AbsoluteUrl` and
`isAbsoluteUrl` in `core/url.ts`, so the provider contract and `./payments/server-client` emit
declarations that never import Zod. `pnpm check:packed` compiles a consumer on Zod 3 with
`skipLibCheck: false`, and a server-client consumer with no peer dependency installed.

## Engine

`better-auth-bnpl` solved the hard parts for Tabby and Tamara against real sandbox bugs: checkout
reservations, a money-command journal with input hashes, a webhook inbox with leases, retries and
dedupe, optimistic `version` concurrency on orders, the canonical status machine, and a ledger of
applied operations. The engine is a port of it (`../better-auth-bnpl/src`), adapted to card
gateways.

Renames: `Bnpl*` → `Payment*`, `BNPL_*` → `PAYMENT_*`. Plugin id `gcc-payments`, endpoint prefix
`/gcc-payments/`, client namespace `authClient.gccPayments`. Other names follow bnpl: `onAuthorized`
and the `authorized` event kind, `additionalData`, `getOrderByReferenceId`
(`GET /gcc-payments/orders/reference-id/:referenceId`, and the admin
`GET /gcc-payments/admin/orders/reference-id/:referenceId` for any user's order),
`redeliverWebhookEvent` (`POST /gcc-payments/admin/webhook-events/:id/redeliver`), and the admin
path parameter `:providerOrderId` (an ID shared by two orders is `ORDER_AMBIGUOUS`). The canonical
status keeps bnpl's spelling, `authorised`, because it is stored data.

### Scope

- BNPL-only concepts are gone: pre-check and the `options` endpoint, payment types and instalments,
  the separate authorise step and `autoAuthorise`, shipping-required capture, and the mandatory
  buyer (`mapUserToCustomer` is optional and defaults to the user's name and email).
- Persistence is always on. Card payments reconcile through webhooks and redirects, which need the
  stored order. The schema registers `gccPaymentOrder` and `gccPaymentWebhookEvent`.
- v1 capture is automatic. The contract has `manualCapture`, `capture` and `void`, so manual
  capture can follow without breaking changes.
- One merchant account per provider per installation. Order references are unique per
  installation.
- Refunds go through money commands (Money rules). `refundable` and `partialRefundable` on the
  order state refuse a refund, or a partial one, for methods that cannot take it (SADAD, Tap 504
  methods) with `REFUND_NOT_SUPPORTED_FOR_METHOD`.
- The engine adds no metadata keys of its own: adapters carry `orderReferenceId` and
  `idempotencyKey` in their own reserved fields (Moyasar: invoice metadata `gcc_order_reference` and
  `gcc_request_key`) and search on them.

### Checkout

- **Server-priced, owner-scoped.** `resolveCheckout` is required: the server, not the browser, sets
  the amount. Client-sent amount, description, metadata, expiry and redirect fields are rejected;
  `resolveCheckout` returns them. The browser passes opaque input in `additionalData`. The payer is
  layered field by field: `mapUserToCustomer` (or the user's name and email), then the browser's
  `customer`, then the resolver's, so the browser fills gaps but never overrides the server. Order
  and refund references with surrounding whitespace are refused, not trimmed: a provider that trims
  would map two local references to one. Before dispatch the engine persists the expected amount
  (minor units), currency, owner and reference; before marking an order paid it checks the fetched
  amount and currency against them (`AMOUNT_MISMATCH` otherwise).
- **One provider checkout per order reference.** Every request after the first answers about that
  one checkout from a fresh provider read: `payable` with a fresh hosted page, `paid`, `pending` (no
  page can be handed out now), or `closed` with the status that ended it (`declined`, `expired`,
  `canceled`, `voided`). The same reference with different canonical input is `CHECKOUT_CONFLICT`.
  After a decline or expiry the merchant starts a new purchase with a new `orderReferenceId`. One
  checkout means one payment and one balance per order: a second checkout under one reference would
  make money land late on a replaced checkout and make refunds pick which payment they meant.
  `closed` is a 200 answer, because the Better Auth client merges an error body into its `status`
  field and would hide the order's status. A verified payment always wins: a create-time decline
  that a later capture supersedes answers `paid`.
- **Create idempotency.** The same order reference with a different canonical request is a local
  `CHECKOUT_CONFLICT`, never a second provider checkout. The engine persists the intent, the input
  fingerprint and the provider request key before dispatch. Every read is tied to its request
  through `PaymentOrderState.requestKey`, and adoption is strict: a webhook, return or recovery binds
  a provider order the row has not recorded only when it reports exactly the create's request key.
  A lost create is recovered through `findCheckoutsByReference(reference, ctx, { idempotencyKey,
  firstRequestedAt })` (`firstRequestedAt` lets a date-bounded search such as Tap's charge list
  cover the request's own period); adapters return every exact-key match, more than one goes to an
  operator (409), and a search that cannot cover every candidate throws. When nothing is adopted and the
  provider replays creates (`replayableCreateWindowMs`, Tap: 24 hours from the first create), the
  identical create is sent again only while it can arrive inside the window: like a refund replay
  (P3) it stops 5 minutes early and checks the deadline immediately before the send. A refused
  replay keeps the checkout's key, nonce and order; only a refused initial create discards the
  reservation.
- **The hosted page.** The hosted payment URL is a bearer link and is never stored. A replay calls
  `fetchOrder` and hands out the page from that snapshot, which also proves it is still payable. A
  page is handed out only for an open status, before the provider's `expiresAt` (checked again when
  the answer is built, since a merchant hook may have run past it), and never when it points at the
  plugin's own return route; otherwise the answer is `pending`.
- **Partial payments.** A capture below the server-priced amount is recorded as
  `partially_captured`, but the payer goes to the failure page with `code=UNDERPAID` unless
  `checkout({ acceptPartialPayment })` accepts it. What counts is the money the payment still holds:
  captured less any void. The checkout answer (`paid`, with `underpaid: true` when the policy
  refuses it) and the return decide from that balance; a full reversal fails. Overpayments and other
  currencies are never recorded (`AMOUNT_MISMATCH`).
- **Allowed methods.** If `allowedMethods` is set and the provider cannot enforce it
  (`enforcesAllowedMethods: false`), checkout fails with `ALLOWED_METHODS_NOT_ENFORCEABLE`.
- **Provider discovery.** `GET /gcc-payments/providers` (`listProviders`) lists each provider's
  `display`, `supportedCurrencies`, `supportedMethods`, `minimumAmountMinor` and the capabilities a
  UI needs (`partialRefund`, `multipleRefunds`, `manualCapture`, `void`, `cancelPendingCheckout`,
  `enforcesAllowedMethods`), in configuration order. With `?currency=` (and `&amount=`) each entry
  says whether it can take that amount (`reason`: `currency_not_supported` or
  `amount_below_minimum`). It is public and static: no provider call, no keys or account data.

### Return redirect

Neither provider signs its redirect. The provider is sent to
`GET /gcc-payments/return/:provider/:token` (and `.../:token/cancel` for its back link). The token is
128-bit random, stored hashed, and bound to the order's checkout and provider; a path token also
avoids clashes with Tap's appended `tap_id`. Relative merchant URLs resolve against the configured
`baseURL`, never the request `Host`. The route uses the stored provider order ID (a `tap_id` must
match it), re-fetches with the secret key, applies the verified state through the shared
reconciliation path, and only then redirects to the `successUrl`, `failureUrl`, `cancelUrl` or
`pendingUrl` stored with the order at checkout, checked again against exact allowed origins. A
still-payable payment goes to `pendingUrl`, never to failure. The route is rate-limited, skips the
provider read when the order is settled, and never shows the payer an error page: any failure
redirects to `pendingUrl` while the webhook path retries. Provider query parameters are never
trusted. The decision table is in the state machines doc, section 8.

### Webhooks

- **Triggers, not truth** (StreamPay's rule, `docs/state-machines.md`). A verified delivery only
  names the order to re-read. The engine calls `fetchOrder` (and `fetchRefund` for refunds) with
  the secret key and applies the fetched snapshot. This closes Tap's gap: `hashstring` does not
  sign `charge_id`, `metadata` or `reference.order`, so a replayed refund body could otherwise be
  re-pointed at another charge. When the adapter resolves the target from an authoritative read
  (`resolveWebhookTarget`; Tap reads the refund for its parent charge), the inbox row stores the
  resolved provider order and local reference, and `onPayload` receives events rewritten to name
  them, so merchant code that reads `event.orderId` is safe by default. `payload` keeps the
  provider's original pointers for logging.
- **Account-level noise is acknowledged.** Moyasar webhooks fire for every payment on the account.
  A verified delivery that names no known order is answered 200 and recorded as ignored.
- **Failed processing stays retryable.** A delivery whose processing throws is marked `failed` and
  answered with a non-2xx, so the provider redelivers it: 503 `PROVIDER_RATE_LIMITED` (a warning)
  when the provider throttled the re-read, 500 `WEBHOOK_HANDLER_FAILED` (an error) otherwise.
- **Payload hygiene.** Adapters return a minimal projection: IDs, object, status, amounts,
  currency, the plugin's references, response codes, the metadata keys the plugin reads back and,
  for a refund, its charge. Never payer identity, merchant metadata, provider free text or non-core
  settlement fields. Each value is checked for type and domain before it is copied (IDs, statuses
  and codes as tokens, amounts as numbers, references without control characters, `gcc_locale` as
  `en` or `ar`); a value that fails is dropped. The engine stores that, never the raw body, and
  every retry projects the stored payload again on read (`projectWebhookPayload` is idempotent).
  Targets are resolved before `onPayload` runs, so unrelated events never reach merchant code.
- **Handshakes.** After verification the engine calls `provider.handleWebhookHandshake`. Moyasar
  uses it to post the `webhook_verification` code back, so webhook setup needs no dashboard.
- **Moyasar invoice attempts.** An invoice can have failed attempts before a paid one. A failed
  attempt maps to `updated` (re-fetch), never `declined`; the order is declined only when the
  invoice expires or is cancelled. A paid payment is a `captured` operation with the payment ID.

### Orders, callbacks and the sweeper

- **Identities.** Delivery IDs (`deliveryId`) dedupe the webhook inbox only. Money is recorded
  under native operation IDs (`PaymentMoneyOperation.id`), so a webhook, the return fetch, an admin
  reconcile and polling apply the same operation once, through one version-guarded reconciliation
  path that also records the callbacks owed.
- **The ledger is derived from facts.** The order's `appliedOperations` column holds the latest
  evidence about each provider operation, keyed `<provider>:<kind>:<nativeId>`. Merging a report is
  commutative, associative and idempotent, and balances and status are a pure function of the
  ledger and the money command journal, recomputed in every write and never incremented. The same
  reports in any order, repeated or split across writes, end in the same balances, money status and
  refundable amount (`tests/payments/models/ledger-conservation.test.ts`). The merge rules, formulas and the
  limits of order independence are in the state machines doc, section 2.
- **Stored data.** No raw provider payload is persisted. The order keeps an allowlisted support
  summary (`providerSummary`), and the return token only as a hash plus the nonce it is derived
  from. Endpoints return allowlisted DTOs whose dates are `Date` objects on the server API (ISO
  strings in JSON, revived by the client); journals and hosted URLs are never part of them
  (`tests/payments/stored-data.test.ts`). Only the current journal formats are read: a row a
  pre-release build wrote is refused as invalid stored data, never migrated.
- **Merchant callbacks.** The `on*` handlers are registered through `webhooks()`, but they fire for
  every path that records a change. Each owed callback is written in the same guarded write as the
  change, with a stable `callbackId`, and delivered at least once, in order, under a renewed lease.
  `onPayload` runs under the delivery's processing lease and `onCheckoutCreated` under the
  checkout's claim, each renewed while the hook runs, so a retry never starts a second invocation
  of a slow but healthy hook. Every callback carries `totals`, the order's booked balances after the
  write that owed it, which merchants reconcile against. Details are in sections 6 and 7 of the
  state machines doc.
- **Sweeper.** The bound server action `auth.api.gccPaymentsReconcilePending({ body: {} })` drains
  owed callbacks, then re-reads due orders with per-order backoff. Neither provider guarantees a
  webhook on expiry, so a scheduled job should call it. See the state machines doc, section 9.
- **Rate limits.** No per-IP limit on webhooks (few provider IPs, authenticated); limits on
  checkout, return and order reads. Order reads use stored state unless `refresh` is requested.
  Another user's order returns 404, not 403.

### HTTP answers and errors

- **An unknown money outcome is a 409.** Whatever made it unknown (a thrown error, a timeout, a
  5xx, an `unknown` result, a refused or throttled re-send) and on first dispatch and recovery
  alike, the answer is 409 with the command's `commandId`: `REFUND_OUTCOME_UNKNOWN`,
  `VOID_OUTCOME_UNKNOWN` or `CANCEL_OUTCOME_UNKNOWN`. The request conflicts with an unresolved
  command, and a retry (or the sweeper) resolves it; a 5xx would invite blind retries. For a void
  or cancel this covers a lost reply, a reply that did not settle the command whose verifying read
  fails or lags, a reply whose amount cannot be verified, and a retry while the earlier dispatch may
  be in flight. Where a discrepancy block keeps the command unresolved the answer is
  `PROVIDER_DISCREPANCY` with the `commandId` (P8).
- A void or cancel whose own reply settled the command answers 200 with the saved outcome. A
  failing follow-up read is logged as a warning (saying whether the order stays scheduled), and a
  block standing after it is carried in the answer. Admin void and cancel answer
  `{ providerOrderId, status, voidId?, resolvedByOperator?, discrepancy? }` with a canonical
  `status`.
- Throttling on a first dispatch surfaces as `PROVIDER_RATE_LIMITED`. `MONEY_COMMAND_CONFLICT` is a
  conflict with another command or another input. Unknown outcomes are logged as warnings; only
  real failures are errors.
- Configuration mistakes, such as `admin()` without `isAuthorized`, throw `PaymentPluginError` with
  a code from `PAYMENT_ERROR_CODES`.

### Money rules

Every refund, void and cancel is a money command in the order's journal: reserved in a guarded
write before dispatch, completed in the write that records the money proving it (P5). Money that
does not prove it is still recorded, without completing anything (P7). These rules decide what
happens when an outcome is unknown or the evidence disagrees. The `tests/payments/engine/` and
`operator/` suites pin P1 to P6, and the seeded model tests drive random sequences of reads, decisions and lifts
through the write paths.

#### P1. Elapsed time never settles money

A dispatch runs under a 60-second lease fenced by a token. The sending worker renews it every 20
seconds while the provider call runs and ends it when the call returns or throws. A lease another
worker took over is never extended again. After a dispatch ends, a 60-second in-flight grace keeps
every re-send and every operator decision away, admin retries of idempotent voids and cancels
included: a request still on the wire is never sent twice. Time only gates when evidence may be
acted on. It never releases a reservation or fails a refund.

#### P2. A reservation is released only on proof that nothing landed

Proof is one of:

- (a) the provider definitively refused the command's first dispatch, the one request no earlier
  request could have preceded;
- (b) affirmative provider evidence of a terminal failure: `fetchRefund`, a snapshot or the refund
  call itself reports the refund failed;
- (c) an operator's resolution: `not_applied` for a command (P6), or a final-settlement decision
  together with a recorded success of exactly that amount.

Nothing else releases money. `findRefund` answering `absent` describes only what the provider shows
now. A refused re-send proves nothing about the earlier dispatch: a single-refund provider refuses
the duplicate of a refund that landed, and a refusal specific to the retry (Moyasar reports a
throttled preparatory read as a rejection of the call) says nothing about the original. After a
refused re-send a fresh lookup settles the command on `found`; otherwise it stays pending with its
reservation and the request answers 409 `REFUND_OUTCOME_UNKNOWN`.

A failure counts only when one report on its own is sufficient: it reports 0, the amount the
refund asked for or, after a partial success, exactly the unsettled rest, and it records no request
key or merchant reference other than the refund's own. The amount of one report is never combined
with the identity of another. One validator applies this to snapshot operations, `fetchRefund`,
`findRefund` and direct replies. Any other failure report is kept in the ledger and releases
nothing. A refund call that answers `failed` for the command's provider order with the requested
amount or 0 (Moyasar answers a refund of a voided payment with `failed` and 0) completes the command
with `state: "failed"`, so a retry replays the failure, and an open refund record under that ID
fails and owes one `refundFailed`. The rest of a refund that succeeded for less than it asked stays
reserved until a sufficient failure proves it, because the provider may still report it settled.

#### P3. A refund is sent again only when a duplicate is impossible

Two cases allow it: a same-key replay inside `replayableRefundWindowMs`, whose deadline is fixed at
the first dispatch, or a provider that takes one refund per payment (`multipleRefunds: false`). A
replay stops 5 minutes before the deadline: the margin covers the dispatch budget (an adapter's
preparatory read, the 15-second deadline of each provider call) and clock skew. The deadline is
checked again after the dispatch claim, immediately before the send. A re-send may be the first
effective one, so the claim checks the latest balance and method rules again; when they no longer
fit, recovery stays read-only and the command keeps its reservation. Before any re-send, recovery
also verifies the balance:

- it applies the lookup's own order, then verifies the balance with that order when it is complete,
  or with a fresh full reconciliation otherwise, and considers the re-send only after that write
  committed;
- a failed verification or write, a pass that was not whole, or a fresh read that reports a gap
  sends nothing;
- a re-send and a post-refusal lookup each take their own evidence plan right before their request.

Admin retries and the sweeper share this recovery. Everything else goes to an operator.

Voids and cancels are idempotent and are re-sent only by an admin retry, after the grace. The
guarded claim runs the operation's own checks again on the latest row: a void re-send after a
refund was booked is refused before anything is sent and answers `VOID_OUTCOME_UNKNOWN` with the
command's ID, since the earlier dispatch may have landed. A standing block refuses any re-send
(P8).

#### P4. A command's identity binds its target, body and key

The canonical input includes the provider order, so the provider request key differs per target.
The same reference with another body, or a pending entry recorded for another provider order, is
`MONEY_COMMAND_CONFLICT`.

#### P5. A read completes a command only by identity

Matching runs over the whole ledger, not only the latest read, so a candidate the order already
recorded still counts after a list stops showing it.

- The command's request key wins. When any refund operation carries it, those operations alone
  answer the command; an operation that records another key never does, and a reference-only
  operation is never added to an exact-key match.
- Only when no operation carries the key does the merchant reference decide, and only when exactly
  one operation that records no key carries it. Distinct operation IDs are counted before their
  states: a failed and a successful refund under one reference are ambiguous, so neither answers.
- Live operations must add up to the command's amount, in its currency. An operation is attributed
  to the command only when it carries the command's whole amount or is its failure.
- A failure answers a command only when one report proves it: it carries the command's confirmed
  key, an ownership decision assigned the refund to the command, or the payment-wide terminal fact
  holds (nothing refunded or pending, and a void covering the whole capture or a provider report
  that the payment cannot take a refund).

**Observed and confirmed keys.** An operation says how far its request key is established
(`requestKeyAttribution`; absent means confirmed). An adapter marks a key `"observed"` when a copy
states it but the read did not confirm it (Tap: a plain refresh, other keys on a search,
`fetchRefund`, routing reads). A confirmed report of the same key clears the mark. An observed key
books money and counts against every other request, but never completes a command, proves a
failure or answers a lookup; it still refuses an operator's `not_applied` and binds an
operator-named hold. When a refresh, webhook or admin reconcile leaves a pending command whose key
is only observed, or a failure report whose observed key could prove the request failed, the engine
runs the sweep's lookup for it at once (`confirmObservedCommands`), never re-sending. Every key on
an inconclusive lookup's attached order is treated as observed. An identity whose reports name
different keys keeps each key with its strength (`requestKeys`): exactly one confirmed key is the
owner (`confirmedOwnerKey`), and with none or several confirmed an operator decides.

**Provisional matches.** A reference-only match completes the command with a `binding`, and every
write checks it again from the whole ledger. When the reference stops singling out the same
operations, the command becomes `unproven` and its amount is reserved again beside the money the
operations book, until the reference singles them out again or an operator confirms them.

- On a provider that takes several refunds, an independent refund can reuse the reference while the
  command's request may still land, so a reference-only match is `unproven` from the start.
- On a single-refund provider (Moyasar) a unique reference releases the claim: the payment's one
  refund either is the command's request or that request is refused.
- On a provider that declares `refundsCarryRequestKey` (Tap), a command sent with a key is never
  answered by a merchant reference alone: a dashboard refund can reuse its reference and amount.
- An operation carrying the command's key, or one its own dispatch returned, supersedes a
  reference-only match in the write that records it: the result names the verified IDs, `binding`
  and `unproven` go, and the reservation follows.

**What a lookup proves.** A `findRefund` answer carrying the command's confirmed key proves it. One
carrying no request identity proves it only on a single-refund provider that does not declare
`refundsCarryRequestKey` (Moyasar, whose one refund per payment makes a match by amount economically
the same). Any other answer, including one carrying only the merchant reference, is recorded as
money and decided like reference-only evidence.

**Reads of refunds.** A reconciliation reads with `fetchRefund` every refund a webhook named, every
refund with open money and every ID an operator hold names, whatever the snapshot says, and runs
`findRefund` for each open refund that names its engine request. The two run independently, so a
failing `fetchRefund` never hides what `findRefund` finds. A refund read on its own is part of the
read: one returned with the command's key completes the command even while the snapshot omits it.
Beyond the refunds a read fetches anyway, at most `MAX_HELD_REFUND_READS` (50) hold-named IDs are
read per pass, in a per-process rotation that a fresh process starts at a random ID.

**One owner per native ID.** Ownership is checked against the freshly loaded row on every
settlement path. An operation another command answers with, holds or is attributed is recorded as
money only, and the command keeps its reservation (409 `MONEY_COMMAND_CONFLICT`, or unresolved on
recovery). An operation two commands were reported for is disputed (`request: null`): its money is
booked once and it proves nothing for either command, even when it carries the key. A reply naming
an operation another command owns keeps the identity the provider reported on it. Identity the
engine assumed (its own reference filled into a reply with no operations) is dropped on that path,
and a failure left with no reported identity is not recorded.

**Thrown replies.** A refund reply that throws after its attachment booked the refund runs the
sweep's lookup at once (`settleThrownReply`: `lookupRefundCommand`, then `settleRefund` on
`found`), never re-sending. It reads the saved result of the same reservation after recording the
lookup's evidence. Any other answer books what the lookup read and leaves the command pending. When
an attachment completed a command, the reply, recovery, void and cancel paths answer its saved
result. While a command stays pending against an already booked refund, both count: where a claim
and booked money may overlap, the engine reserves both.

#### P6. An operator resolves a stuck command by its ID

Every reservation has its own `id`. Admin order reads list unresolved commands (`commands`: `id`,
`operation`, `reference`, `state`, `amountMinor`, `currency`, `reservedAt`, `inFlight`), and a 409
caused by an unresolved command carries its `commandId`. `inFlight` is the test the operator routes
apply: the command's dispatch, or that of a refund a read matched while its own request may still
land, is live or inside its grace.

`POST /gcc-payments/admin/orders/:providerOrderId/resolve-command` (`admin.resolveCommand`) takes
`{ commandId, outcome: "applied", refundId?, refundIds? }` or
`{ commandId, outcome: "not_applied", disownRefundIds? }`. The operator first checks the outcome on
the provider dashboard. Each transition is in the money command table of the state machines doc;
the rules are:

- **Nothing moves money directly.** Every resolution, a repeat included, is followed by a provider
  read and, for a refund hold, a `findRefund` lookup. A repeat answers `command: "unchanged"` and
  never acts on a newer command that reuses the reference. Contradicting a recorded resolution is
  `MONEY_COMMAND_CONFLICT`; an unknown ID is `MONEY_COMMAND_NOT_FOUND`.
- **No decision while a dispatch may be in flight.** A pending command, a command a read completed
  while its dispatch was active (it keeps the dispatch's token, lease and `reservedAt`, and the
  sender keeps renewing the lease), and a hold it reopened into all answer 409
  `MONEY_COMMAND_CONFLICT` with the `commandId` until the lease and grace pass. The command's own
  reply drops those fields.
- **`not_applied`** releases the pending command, its reservation and its reference, and keeps a
  released record under its ID. It is refused (409 naming the refund) while any live refund the
  order records carries the command's request key, even one too small to settle it; a failure
  carrying the key is consistent with the denial. A key carried only as observed can be disowned:
  `disownRefundIds` must name every observed-only carrier and never a confirmed one. Those refunds
  stay booked, the released record keeps them with the request key (`disownedRefundIds`,
  `requestKey`), and a later command with the same key never takes them automatically.
- **`applied`** completes the command with a result marked `resolvedByOperator` and puts an
  operator hold on it: the amount stays reserved (a voided payment has nothing left to refund) and
  the order stays due until a write records the provider operations, found by the named IDs or by
  the command's identity. That write saves the verified IDs in the result, so a retry replays the
  real IDs even when the operator mistyped one. If the ledger already holds matching live records,
  the resolution's own write clears the hold.
- **Named IDs.** `refundIds` names every native operation of a refund the provider split. `refundId`
  and `refundIds` merge into one set of at most `MAX_NAMED_REFUNDS` (1,000), and so does
  `disownRefundIds`. A refund ID with `not_applied`, or one the adapter's `refundIdCarriesMoney`
  refuses (a Moyasar attempt ID), is 400. A named ID another command answers with, attributes or
  holds, that the ledger keeps disputed, or that contradicts verified state (a live record for
  another request, or live amounts that cannot add up to the held amount) is
  `MONEY_COMMAND_CONFLICT`.
- **Clearing a hold.** Named IDs clear it with records that name no other request and whose live
  amounts add up to the held amount. A failure clears it only for a single named ID, only when one
  report proves it (P5), and never while a live refund carries the command's confirmed key. A single
  named ID already recorded as a failure that nothing proves is refused; the 409 points to an
  ownership decision, a release, `verify-refunds` or the full split. While a hold names IDs, a
  failure the key proves never settles it past a named ID that is unrecorded or live, and a merchant
  reference alone never answers it.
- **Splits.** Several named IDs may include failed parts. What the parts asked to move (a failure's
  reported amount) must add up to the held amount, the live parts alone may not exceed it, and the
  command settles at the sum of the live parts (`succeeded` once every live part settled, `failed`
  when every part failed). A failed part that reported 0 before any read saw its amount can never
  add up, so a set with such a part carries the hold when it holds every recorded refund carrying
  the confirmed key and at least one live part, the live parts do not exceed the amount, and what
  the parts asked to move stays below it. Parts that all failed settle nothing beside a live refund
  carrying the confirmed key.
- **Holds without named IDs.** On a provider that takes several refunds a unique merchant reference
  never answers one: the operator confirmed that the request landed, not which refund it is. On a
  single-refund provider a unique reference answers it, with a `binding`. On a keyed provider a
  named refund recorded without the command's key does not clear the hold.
- **Corrections.** While a hold is outstanding, `applied` with different IDs (compared as a set)
  corrects it (`command: "updated"`); once its refund is recorded, an ID its result does not name is
  a conflict. A command with a `binding` can be confirmed by naming exactly its IDs (the operator's
  word becomes the evidence and the extra reservation is released) or corrected by naming other IDs,
  which makes it a hold on them; the provisional IDs are kept as `rejectedRefundIds` and never
  answer it.
- **Releasing a verified result.** A result that rests on evidence (the command's key, its own
  reply, an operator's word) cannot be released or renamed, with two exceptions, both under the
  live-carrier check: a hold the engine reopened over a saved failure that no operator named
  refunds for, and a hold whose every named refund moved no money. A named refund moved no money
  when the order records it as failed, or when the order never recorded it and the `not_applied`
  call's own read of it answers that it does not exist (the adapter's typed `notFound`, found by
  `isRefundNotFound`, never an HTTP status), refuses it as another order's refund, or reports no
  money under its own ID. At most `MAX_HELD_REFUND_READS` such reads run; a read that fails or shows
  money keeps the hold. The released record keeps the unread IDs and the actor
  (`unshownRefundIds`, `actor`), and a log line names them. A refund that lands later is booked once
  with no command.
- **A failure contradicted by a paid part.** A command saved as failed, or settled at live parts
  below its amount, keeps its target (`failedTarget`: reference, amount, request key). When a later
  write records a live refund carrying that confirmed key, which no other command owns and the
  result does not name, the command reopens as a hold on the target: its result says `pending` at
  the command's amount and the amount is reserved again. It binds automatically when the live
  carriers add up, or an operator names or assigns the parts, decides the live part belongs to no
  command (it settles failed again), or releases it once no live carrier remains. A late reply or
  lookup never refreshes a hold's result.
- A refund the provider created with no request identity (a dashboard refund) that stays `pending`
  or `unknown` with nothing settled has no operator exit: only provider evidence settles it, and the
  operator escalates to the provider.

#### Refund ownership

A native refund has at most one owner. The engine assigns one only on the provider's confirmed
word: the one confirmed key among the refund's reports, a `found` lookup or a direct reply. Every
other assignment is an operator's:

- Naming (`applied`) assigns refunds whose records state no other request. Naming a refund on which
  a read confirmed another request's key records an ownership decision in the same write, and the
  response lists `overruledKeys`.
- `POST /gcc-payments/admin/orders/:providerOrderId/resolve-refund-owner` with
  `{ refundIds, commandId | null, reason }` (`admin.resolveRefundOwner`) decides competing confirmed
  owners, or a confirmed key the operator verified is wrong: the refunds belong to that command, or
  to none. The decision (`RefundEntry.owner`) outranks every report and attribution on every claim.
  Only the owner takes the refunds: a pending owner completes in the same write when they carry its
  amount, as failed when a failure under them proves it, or at its live parts by the split rule.
  Every other claim stops counting them, so a losing command can be released. A decision for a
  command saved as failed takes its target's request key. It is refused with 409 for an unrecorded
  refund, a released command, a refund another command's verified result or hold names, or while
  the command's dispatch may be in flight, and 404 for an unknown command. It is audited in
  `Ledger.refundOwnership` (actor, time, refunds, command, overruled keys, reason) and logged.
- Settlement and hold recovery check the combined confirmed keys of the stored receipt, the answer
  and its attached order. A receipt another request's confirmed key also claims completes nothing.
  When the answer is this request's own, its key is recorded as confirmed beside the other, so the
  receipt stays a confirmed carrier of both until an operator decides. A direct reply naming a
  receipt another command already owns records its key the same way.

#### Final-settlement decisions

`POST /gcc-payments/admin/orders/:providerOrderId/resolve-refund` with
`{ refundId, settledAmount, generation? }` (`admin.resolveRefund`; `disputeGeneration` is accepted
as an alias of `generation`) records an operator's verified settlement for one refund, whether or
not a command made it. Admin order reads list the candidates in `openRefunds`, with every standing
dispute or omission, including one that reserves nothing. The decision is not provider evidence: it
lives on the refund's money state, is audited in `Ledger.refundDecisions` (shown as
`order.refundDecisions`), and the response carries the `basis` it took:

- `partial`: a refund that succeeded for part of what it asked, which the provider treats as final.
  The rest of the claim the decision covered is released only while a recorded success reports
  exactly the decided amount, in whichever write first holds both facts. Time never releases it, a
  report of more money still books it, and a later, larger request keeps its uncovered part
  reserved. An exact retry without a generation answers `unchanged`. Extending the decision to a
  larger claim names the current token (the refund's money generation, the block's for a decision
  held on the block, or `<generation>@<claimMinor>` when only the block's evidence raises the
  claim); a grown claim answers 409 `DECISION_STALE` with the new token.
- `dispute`: a disputed refund (below). Any amount from the floor (409 below it) to the claim (400
  above it): the floor becomes that amount, the rest of the claim is released, and the terminal
  callback is owed.
- `omitted`: a reservation a pass complete as a whole no longer listed. The operator states it
  settled the floor (0 for an open refund with nothing settled). It is accepted only while the
  omission still matches the refund's claim and generation, and releases only the claim that read
  confirmed missing.

Input is checked before state: a negative amount, 0 outside `dispute` and `omitted`, or an amount
not below the request is 400 `INVALID_AMOUNT`; a wrong currency is
`CURRENCY_NOT_SUPPORTED_BY_PROVIDER`; a refund neither the ledger nor a standing block knows is
`REFUND_NOT_FOUND`. Then state: a stale or missing generation on a dispute or omission is 409
`DECISION_STALE` with the current scope (`refundId`, `basis`, `generation`, `settledBeforeMinor`,
`claimedMinor`, `decidable`); a refund that reserves nothing and holds no dispute or omission is 409
`NOTHING_TO_RESOLVE`; an amount below what the provider already reported settled is
`MONEY_COMMAND_CONFLICT`. A repeat answers `refund: "unchanged"`, unless the recorded success already
passed it (a conflict: the decision can never release anything). Another amount is a conflict,
except when the recorded success no longer matches the recorded decision: the operator may then
record a correction (`refund: "corrected"`, `previousSettledAmountMinor`), no smaller than a success
that grew past the decision, or exactly the success when the decision was entered too high.
Earlier amounts stay in `decision.superseded` for audit.

The response reports `releasedAmountMinor`, what the committed order released for the refund when
the call answers, and `pendingReleaseAmountMinor`, what the decision can still release once a read
reports exactly the stated amount (never more than the refund still reserves, 0 once it can no
longer fire). A refund only a discrepancy block knows is decided against the refund the block's
evidence describes; the decision is held on the block and carried onto the ledger entry by the write
that clears it. A refund both record is judged against the two joined (the larger request and the
larger success).

#### Disputed refunds

Contradictory provider data is rare and always modelled, so no automatic path settles it: the first
contradiction freezes the refund for an operator. One transition function changes a refund's money
state (`transitionRefund`; `decideRefund` applies operator decisions through it), and every reader
goes through `refundView`.

- **What contradicts**, judged only on what changed in the write: opposite final states on any path
  (copies in one write, one read, or one write after another); a failure that does not account for
  the claim (consistent only at 0, at the whole claim with nothing settled, or at exactly the
  positive unsettled rest); a success above a decided floor, or a claim above the claim a decision
  covered. An adapter that sees opposite final states among copies of one refund reports it
  `pending` at the largest credible success with `PaymentMoneyOperation.disputed` and marks the
  snapshot a gap; after a decision this disputes again only above the covered claim.
- **A frozen refund** keeps its floor (money settled before the dispute, or what a decision set; it
  never decreases) and reserves the rest of the largest claim. A success first reported during the
  dispute is reserved, not settled. No terminal callback is owed, and the block refuses new refunds
  and voids. A read may only raise the claim, under a new generation; it never releases money,
  raises the floor or ends the dispute, however complete. Terminal reports stay recorded as
  evidence, and a failure seen during the dispute never releases the floor or a resolved claim
  later.
- **Only the operator ends it**, with `resolve-refund` on the current generation. A discrepancy lift
  never does. The callbacks the resolution owes are owed once.
- **Generations.** A raise, a growing claim, a floor change or a contradiction gives the refund's
  money state a new generation. Every resolution names the generation it planned against.
- **Plan identity.** A clearing write, an unshown-refund raise or clear, and an operator lift each
  carry the plan they came from (per refund: booked state, settled amount, generation, acknowledged
  amount when the read started), and apply only while the row still matches it for that refund or
  the read positively covers the newer value. A read that started before a dispute was raised, or
  before a refund was booked, cannot clear it or the hold it raised. An order attached to a refund's
  own read (`verify-refunds`, a lookup) never carries a clearing plan.
- **Omissions.** A pass complete as a whole (complete, and every refund read it planned answered; a
  provider's "no such refund" counts as an answer) that started with a pending or unknown refund
  known, and no longer lists it, stamps the money state `omitted { observedAt, claimMinor,
  generation }` (shown as `openRefunds[].omittedAt`). Any later report of the refund removes it. It
  releases nothing on its own.

#### Disputed captures

When copies of one payment disagree on its gross capture (`PaymentProviderError.captures`, such as
Moyasar's payment detail versus its invoice), the order books the proven amount (the smaller one
every copy supports, or a larger booking made before the dispute) and the block holds the range as
`Discrepancy.captures[id] { provenMinor, claimedMinor, generation, observedMinor }`, out of
refundable capacity and capture callbacks. One transition (`transitionCapture`; events `report`,
`conflict`, `confirm`, `lower`, `reopen`, `decide`) changes a capture's entry (`CaptureEntry`:
booking, `revision`, `decision`, `confirmation`, callback counters) and its range.

- **While disputed** no captured fact books more than max(proven, booked). The dispute keeps every
  distinct value it has seen (`observedMinor`), and its generation changes when that set or the
  booking changes, so a token prepared on earlier evidence answers `DECISION_STALE`. An explicit 0 is
  a value; a capture a read omits supplies none.
- **Revisions.** Every change to a capture's dispute moves its `revision`. At commit, captured facts
  and typed conflicts read under an older revision are dropped and logged. When dropped evidence
  differs from the booking, the same write raises the discovery marker, so a read stays due. A slow
  read never undoes a decision or a confirmation.
- **Confirmation.** A capture clears on its own only in a pass complete as a whole (no bound, no
  gap, every planned refund read answered, no rejected attachment or unusable observation) whose
  snapshot lists it corroborated at exactly the proven amount (`corroboratedCaptures`; the engine
  passes the disputed IDs in `ProviderContext.disputedCaptures`), whose write books exactly that, and
  in which every accepted observation of it agrees. The confirmation is persisted with its revision.
  A larger credible report widens the claim and keeps the booking; a complete pass whose primary read
  and every other copy agree on less lowers the proven amount. Both take a new generation. A bounded
  pass or a lift never clears or decides a capture.
- **Decision.** `POST /gcc-payments/admin/orders/:providerOrderId/resolve-capture` with
  `{ captureId, capturedAmount, generation, reason? }` (`admin.resolveCapture`) books exactly the
  stated gross capture, removes the capture from the block and appends `Ledger.captureDecisions`
  (shown as `order.captureDecisions`). Below the previous booking it is a correction: the decision
  and the owed capture callback carry `correction: true`. 0 is valid. The decidable range runs from
  the larger of the proven amount and the refund floor to the smaller of the claim and the ceiling
  (`captureCeiling`: the order's amount less what its other captures book; money a reversal releases
  never lowers it). A stale generation is 409 `DECISION_STALE` with the scope (`provenMinor`,
  `claimedMinor`, `bookedMinor`, `observedMinor`), a capture nothing disputes 409
  `NOTHING_TO_RESOLVE`, an unknown one 404 `CAPTURE_NOT_FOUND`.
- **Refund floor.** `refundReservedMinor` counts booked refunds (succeeded and open), the refund
  money commands reserve, and unexplained refunded money a block holds; refund evidence a block
  keeps for review does not count. Its fixed part (`captureFixedFloor`) is what no operator can
  release: settled refunds, refunds the provider still shows open that no decision can release, a
  hold on a command marked applied whose receipt is outstanding, and a command claim a confirmed
  carrier pins. The rest is `releasableMinor`. When the floor is above the claim the range is `null`,
  and a decision answers 409 `CAPTURE_BELOW_REFUNDS` with `shortfallMinor`, `releasableMinor` and
  `awaitingProviderMinor`, in a message built from the same numbers.
- **Rejection.** When the fixed floor alone exceeds every claim, or even the proven amount exceeds
  the ceiling, the evidence cannot be booked: `decidable` is `null` and `rejectable` is the single
  amount `{ fromMinor: refundFloorMinor, toMinor: refundFloorMinor }`. Any other amount is 400
  `INVALID_AMOUNT`, pointing to `amend-capture`. The rejection is audited with `rejectedEvidence`,
  `refundFloorMinor`, `ceilingMinor` and the rejected values (`rejectedMinor`: the observed set, plus
  the earlier set when the standing decision is itself a rejection). It covers exactly those values
  and the current booking: a repeat of them stays final, and any other value is booked or disputes
  the capture again. A floor above the ceiling has no rejection: it is a shortfall.
- **Reopening.** A decision on evidence covers the range it reviewed: a later report inside it stays
  final, a typed conflict outside it reopens the capture, and a single report reopens it only above
  the range. A typed conflict is bound to its read's revision.
- **Amendment.** `POST /gcc-payments/admin/orders/:providerOrderId/amend-capture` with
  `{ captureId, decisionId, capturedAmount, reason }` (`admin.amendCapture`) corrects an operator's
  own decision. It names the latest decision and an amount within the refund floor and the ceiling.
  The booking moves; the decision keeps the range it reviewed. A superseding audit entry (`amends`,
  `reason`) is appended, and the signed difference is owed once. A stale `decisionId` is 409
  `DECISION_STALE`; a retry of the amendment, or of the original `resolve-capture`, answers
  `unchanged`. A positive capture from a verified statement is booked this way after a rejection, so
  the audit separates "the copies are impossible" from "this is the amount".
- **Joint capacity.** Typed conflicts' proofs are judged one at a time (`provenCaptureFacts`),
  counting what each would actually add (a capture a standing decision covers adds nothing). A proof
  the order cannot hold beside its other captures books nothing and stays disputed; feasible proofs
  that compete for the same capacity book none. A typed conflict whose error carries no order books
  its proven amount in the write that records the block.
- **Callback IDs.** After a correction, every later capture movement carries its number from the
  capture's sequence (`…:moved:<n>`, corrections `…:corrected:<n>`), so a capture that returns to an
  earlier total gets a new ID. A write fails rather than give one ID to two events.
- Operator decisions (`resolve-command`, `resolve-refund`, `resolve-capture`) that would break a
  balance invariant answer 409 `BALANCE_INVARIANT` and change nothing.

#### P7. Every verified fact is recorded, whoever can use it

A provider's reply to a command is recorded even when the command can no longer take it: another
worker took over the dispatch, the command was completed or released meanwhile, or the operation
belongs to another command (P5). The money lands in the ledger; only the attribution waits.

- A command another worker completed first replays a result refreshed from the ledger (success over
  failure, the larger amount; a split keeps its live parts' sum). A hold's result is never
  refreshed. A retry of a completed command replays the saved result as it is.
- A first dispatch the provider refused re-derives the order in the write that frees the reference,
  so a void's held-back rest books at once, and owed callbacks are delivered.
- A verified direct reply is a fact on its own. A void reply that reports the payment voided and
  names the reversal (with an amount the payment can hold), or a void or cancel reply whose observed
  order completes the command, completes it in a write that needs no further read. The follow-up
  read only adds what else the provider reports, so a timeout on it loses nothing. A refund reply is
  recorded from the reply itself the same way. v1 sends no capture command.
- An admin void or cancel that finds the provider in an unexpected state records the read it made
  before answering 409. A webhook whose named refund read failed applies everything else it verified
  before it fails the delivery for a retry.

#### P8. Money that does not add up blocks new money movement

**Entry.** A provider read reporting more money than the payment can hold (refunds beyond the
capture, a capture above the amount, totals that contradict the operations, money without operation
IDs) is not recorded, and neither is an adapter read that throws a typed discrepancy
(`PaymentProviderError` with `discrepancy: true`; an ordinary transport or parsing error stays a
retryable failure). A verified refund outcome the stored money cannot take (a reply or lookup whose
settlement write is rejected, for example against a stale reservation of a refund that has since
failed) also raises a block: the command stays pending and the request answers 409
`PROVIDER_DISCREPANCY` with its `commandId`, never 500. The block (`discrepancy`, with a reason) is
written in the same write as the command's outcome when the observation came with one, and an
incomplete rejected observation also records the discovery marker.

Every raise mints a new `generation` and adds what the rejected observation needs explained:

- `refundIds`: every refund that reported live money in it (snapshot, a refund's own read, a reply,
  a lookup), every refund whose own read threw a discrepancy in the same pass, and every ID a typed
  error names (`PaymentProviderError.refundIds`). `voidIds` likewise.
- `refundEvidence`: per refund and per source (`detail` for its own record, `fetchRefund` or a
  reply; `list` for a list entry or lookup), the largest success and the largest open request, kept
  independently so a partial success never erases a larger request. `voidEvidence`: the largest
  amount per void. A typed error's own money (`PaymentProviderError.evidence`, siblings of the
  trigger included) joins by the same rule.
- Failures are left out: forgetting one keeps money reserved, never releases it.

A raise on a standing block takes the union of the IDs and the stronger evidence per source; a pass
that met several typed errors records all of them, whichever write throws first. `observedAt` is
for display. `PaymentProviderError.scope` says what a typed discrepancy is about: `"refund"` (the
refund read raising it; its ID becomes a required read) or `"order"` (no refund read is required).
Unset, a discrepancy that names no refund, or names the refund read, is about that refund. A
discrepancy raised from an order attached to a refund's own read keeps order-wide scope, so a
mistyped ID never becomes a required read that makes the lift unreachable.

**Persistence is best effort.** The block is its own version-guarded write beside the rejected one,
retried on conflict. If it still fails, only the error log is guaranteed: the rejected write
committed nothing, balances stay as last accepted, and the next read that sees the inconsistency
raises the block again. Until then a lagging read can be accepted without a block.

**What it blocks.** Every refund or void dispatch that may be effective: a new refund or void (its
reserving check), and the dispatch claim of every re-send, which reads the block in the same write
before the in-flight grace. A command a block keeps unresolved answers 409 `PROVIDER_DISCREPANCY`
with its `commandId`, ahead of any unknown-outcome code. A refused first dispatch released its
command, so its 409 has no `commandId`. Cancels, reads, recovery of commands from evidence,
operator resolutions and callback delivery continue, and the order stays due. A block never changes
a balance.

**What clears it.** No clock. A reconciliation plans its reads from the row it loaded and reads on
its own every refund that row's block requires. Its write clears the block only when the plan's row
already carried the block's generation and the guarded write still finds it; the pass covered every
required ID, every trigger-named refund read succeeded and no read threw a discrepancy; every read
of the pass is complete (its snapshot and the orders its refund reads and lookups returned, a
lookup's routine `"scope"` aside) and the snapshot is the pass's own. Coverage is judged in that
write against the row it commits. A clean pass that meets a generation it did not plan for leaves
the block and plans once more from the stored row. A caller-supplied snapshot
(`ReconcileOptions.remote`), command replies and re-derivations never clear it, and a required
refund whose read keeps failing, or that the provider no longer acknowledges, keeps it. Unexplained
and unshown holds have their own exits (below); a pass that covers everything else clears the rest
of the block and leaves it holding only them.

**Covering a required ID.** A void is covered by a complete snapshot listing it with at least the
amount kept for it. A refund is covered only by the provider's own record in this pass: its
`fetchRefund` (on a provider without it, its entry in a complete snapshot). A lookup never covers,
since it may answer from the same lagging list, and neither does a receipt a webhook's routing read
returned. The read must account for the money kept:

- a kept success needs a success of at least its amount, capped at the refund's capacity in the
  pass; kept open money needs live money of at least its amount, a smaller success, or a failure;
- `unknown` or `pending` with no money covers nothing, and a refund required without money (its
  read threw, or a typed error named it) is covered by any read with money evidence;
- a definitive failure from the refund's own record covers a success kept from a `list` source only,
  and only when it reports 0 or the whole request; a success the refund's own record reported is not
  covered by a later failure, and the block stays for support.

The clearing write records the largest kept request beside the covering read, so the ledger decides
what the read releases as if the rejected observations had been accepted (P2, P6). A refund's
capacity is the capture the clearing write books less the settled success other refunds have
established, as the write's own reducer books them (a sibling the write freezes counts as its
floor). Pending requests and reversals do not lower it. The cap lets a block clear after a rejected
read reported a success no consistent read can repeat (a list entry above the capture); it is sound
because it applies only to a complete pass whose write the reducer accepts with a current capture.
A read below the capacity keeps the block.

**The operator exit.** `POST /gcc-payments/admin/orders/:providerOrderId/resolve-discrepancy` with
`{ generation, reason }` (`admin.resolveDiscrepancy`) waives one condition, the money coverage, and
lifts the block's unexplained and unshown holds. It runs a fresh reconciliation, and inside the
guarded write the pass is judged (`passVerdict`). The block is lifted only if the pass was planned
against the named generation, that generation still stands, the pass read every required refund and
void, threw no discrepancy, and every read in it is complete or bounded only by `"limit"`s (audited
as `partialRead`). The write books what the read shows plus the kept open requests and held
decisions, so it releases no reservation, command or refund. A held `resolve-refund` decision applies
in the lifting write even when a rejected read claimed a larger success; its veto reads only booked
money. A lift never decides a disputed refund or capture.

The lift appends `discrepancyResolutions`: an `id`, the generation, the block's reason, the
operator's reason, the admin as `actor`, the time, `covered` when the pass covered everything, each
refund or void read below its kept money, the refunds met only through the capacity cap (`capped`),
each unexplained hold's required and counted money, and `partialRead`. A block that held unexplained
money is never audited `covered`. Answers:

- 200 with `outcome: "lifted"` (it waived something) or `"covered"` (an ordinary clear), for the
  caller whose write landed;
- 409 `DISCREPANCY_CHANGED` for a generation that is not the standing one (without planning again),
  or another caller's resolution of the same generation (the log names the stored actor and reason);
- 404 `DISCREPANCY_NOT_FOUND` when no block stands, including when an ordinary reconciliation
  cleared it meanwhile and on a retry after a lost response (the audit shows whether the lift
  landed);
- 409 `DISCREPANCY_UNRESOLVED` for a pass with a gap or another non-limit shortfall, a missing
  required ID, or a discrepancy (which raises a new block);
- 502 `RECONCILE_FAILED` for a provider read failure.

It is not a force-clear: a required refund that answers 404 for good, or whose read keeps failing,
still cannot be lifted. The operator vouches only for the amount: if the kept money was right, the
order counts less refunded than the provider did until a read reports it, and the audit names each
shortfall.

#### Incomplete snapshots

An adapter that knows a snapshot may be missing operations sets `PaymentOrderState.incomplete` to a
reason, with a kind (`incompleteKind`):

- `"gap"`: money may be missing for an unknown reason (a page or read failed, the list changed while
  it was read, a withheld entry, a summary above what the read identifies).
- `"limit"`: the read stopped at a documented bound (Tap: 20 list pages or 1,000 refunds, and 25
  reads per pass of known refunds the indexes omit, rotated so every known ID is read again within
  ceil(n / 25) passes). A summary above what a read cut at the bound identifies is a `"limit"` only
  when a second read of the first page returns the same rows, order, length and pagination;
  otherwise it is a gap. A known refund whose own read failed is a gap.
- `"scope"`: the read covers less than the order by design (a refund search for one request, a
  create response, a Moyasar recovery that refreshed one payment).

No kind counts as a gap. A snapshot with several kinds lists them in `incompleteKinds`;
`incompleteKind` is the strongest, for display. An incomplete snapshot's operations are recorded as
usual, its totals may exceed what it lists (never the reverse), and it never clears a block, covers
a required ID or shows that a refund is absent. Admin reads return the reason on
`remote.incomplete`; buyer reads omit it.

A pass, and a refund recovery, judges every read it made together: its snapshot, its lookups, the
orders its refund reads returned and, after a replan, the first plan's reads.

| Every read of the pass | Ordinary proof (clears a block, ends discovery) | Operator lift | Unattended refund re-send |
|---|---|---|---|
| complete | yes | yes | yes |
| `"scope"` on the order's own read | no | no | no |
| `"limit"` (any read) | no | yes, audited as `partialRead` | no |
| `"gap"` or no kind (any read) | no | no | no |

A lookup's or refund read's routine `"scope"` stops none of the three once a complete order read
backs it. A `"scope"` on the order's own read refuses the lift even beside a `"limit"`; an order read
bounded only by a `"limit"` beside a lookup's `"scope"` may be lifted, with both in `partialRead`.

#### Eventual discovery

An incomplete read leaves a marker on the ledger (`incompleteRead`) that keeps the order due, even
when the order is otherwise terminal, so a dashboard refund missing from a failed list is found
without another trigger. One complete read does not drop it, since a recovering list can still lag.
The first complete pass planned against the marker's generation confirms it. A complete pass planned
against the same generation, with that confirmation on its plan, that started its provider read at
least `DISCOVERY_CONFIRM_MS` (5 minutes) after the confirmation clears it. The start time is taken
before `fetchOrder`, so a stale pass that commits late cannot clear it. An incomplete read after a
confirmation withdraws it under a new generation; repeated incomplete reads of an unconfirmed marker
write nothing, so the sweeper backs off as for any read that changed nothing. The verifying read of
a void or cancel, a lookup without a usable order, and dropped capture evidence that differs from
the booking leave the marker too.

- A typed failure is never a complete read, so an order whose marker stands stays scheduled while
  the provider keeps answering with a typed conflict, bounded by the sweeper's backoff.
- A refund the plugin already booked that a list read to its end omits is read on its own
  (`ProviderContext.knownRefunds`).
- Reading again from the head cannot reach an older refund past a read bound, so such an order
  stays due (backing off to every 6 hours) and the operator books the tail with `verify-refunds`. A
  lift on a bounded pass clears the block, not the marker.
- A provider with no list freshness guarantee can still omit a refund past the window. A webhook
  naming the refund, a manual refresh or `verify-refunds` brings it in.

#### Unexplained money

Provider totals never fall: refunded and voided money stays spent. A read can report money without
an operation it can name: an incomplete snapshot whose totals exceed what it lists, or a typed error
that carries it (`PaymentProviderError.unexplained`: a Moyasar settled payment with a malformed ID,
Tap refunds whose IDs cannot be read). The block holds it per part
(`Discrepancy.unexplained.{refunds,voids}`): `requiredMinor`, the money booked once the read's listed
operations apply plus the unexplained amount; `unexplainedMinor`; and `raisedAt`.

- A hold only rises, under a new generation. A requirement above what the payment can hold is kept
  and flagged `exceedsCeiling`; a sum beyond safe integer precision is stored as
  `Number.MAX_SAFE_INTEGER` with the flag, so the block always persists. The requirement is
  measured against booked money at the time of the read, so it can count a refund twice; that keeps
  refunds paused longer, never shorter.
- No read clears a hold: no provider evidence tells which settled amount was missing. Only the
  operator lift does, auditing each hold's required money against what the fresh read counted
  (`countedMoney`: succeeded refunds and explicit reversals, each ID once at its largest amount).
- While it stands, refunds and voids answer 409 `PROVIDER_DISCREPANCY`, `refundableMinor` subtracts
  `unexplainedMinor` (a fixed, conservative figure that can double count a refund booked later), and
  a single-refund provider's allowance counts as used.
- A reversal reported only through the `voided` status books the rest of the payment, but that
  share is left out of the money the requirement starts from (`bookedForRequirement`), so the hold
  asks for listed voids; a complete snapshot that does not list them is rejected anyway.
- Every path that reads provider totals raises holds: reconciliation, webhooks and checkout reads,
  the verifying read of a void or cancel, lookups that return their order, observed orders, and a
  read rejected as a discrepancy, whose valid totals raise the hold in the block's write.

#### Unshown refunds

The engine never retracts a booked refund: a read that omits it may lag, and an overstated refund
only understates what may still be refunded. A reconciliation's own complete read reports which of
the order's refunds it showed, and the reducer compares that with the settled refunds booked before
the read started (the adapter's `knownRefunds`). A refund the read omits or shows with less settled
money (a smaller success, a failure; a success shown pending at the same amount is a lagging read),
and the shortfall of the read's settled total, raise the hold `discrepancy.unshown { refundIds,
shortfallMinor, amountsMinor, raisedAt }` under a new generation. The reason names up to three IDs
("settled refunds booked but not shown by the provider"). A repeat of the same finding writes
nothing.

- The IDs are not required reads: a phantom can never be read.
- An ordinary clearing pass leaves the hold. A later complete read that shows every expected refund
  again drops it, and the block when nothing else stands on it.
- The operator lift acknowledges each named refund at most at the amount the hold reviewed
  (`money.acknowledged`, audited as `resolution.unshown`). Complete reads stop expecting it at that
  amount, and the `knownRefunds` hint leaves it out. Money booked above the acknowledged amount
  is expected again; when present at the lift, it lands on a fresh hold under a new generation in
  the same write.
- Incomplete reads, other paths' snapshots and caller-supplied snapshots raise nothing. A pass whose
  own write raised the hold does not re-read for it.

#### Verifying named refunds

`POST /gcc-payments/admin/orders/:providerOrderId/verify-refunds` with `{ refundIds, reason? }`
(`admin.verifyRefunds`; at most 50 items as submitted; the adapter's `fetchRefund` required) books
refunds the order read cannot reach: the tail past a bounded history, or a refund the list does not
show yet. Each ID is read on its own and checked like a reconciliation's refund read (that refund
ID, this provider order, the order's currency). The orders the reads returned or attached are
checked like any observation and booked first, so a sibling refund is booked and a named refund is
judged against a capture first seen there. One guarded write books every verified refund
idempotently, owes its callbacks, and appends `refundVerifications` (an `id`, `actor`, time, reason,
and per ID an outcome with the state and amount of a booked or inconclusive one). The public answer
names each refund `refundId`.

- Outcomes: `booked`; `inconclusive` for a zero-money observation that is not a failure (Moyasar's
  unknown refund of an unsettled payment); `foreign` for the engine's checks or an adapter's identity
  refusal (`PaymentProviderError.foreign`: another charge's, invoice's or sub-merchant's refund);
  `unreadable` for a transport failure or an unreadable body.
- A discrepancy a read raises, or an attached order shows, raises the block in the same write as the
  batch's facts. It requires the named ID only when it is attributable to it. A batch the reducer
  refuses (more refunded than captured) books nothing, writes no audit, records its block in a write
  of its own (best effort), and answers 409 `PROVIDER_DISCREPANCY` from a reloaded row, saying
  whether that write succeeded.
- It never dispatches money, clears a block or ends discovery. A bounded pass still never re-sends,
  whatever an operator booked.

#### Observed orders

A refund, void, capture or cancel result, a refund lookup and a `PaymentProviderError` can carry
`order` (`PaymentObservedOrder`): what the adapter read while doing the work (Moyasar's preflight
invoice, Tap's recovery search after a lost reply). A checkout create or replay returns the charge
it showed (`PaymentCheckoutResult.order`); Moyasar's refund, void and cancel recoveries return the
invoice their recovery read showed; a webhook's routing read returns the refund it validated
(`PaymentWebhookTarget.refund`), applied only after it matched the order and currency.

One path (`plugins/observation.ts`) checks the order like a snapshot and books its facts, its
unexplained money and, when it is incomplete, the discovery marker, in the same guarded write that
records the outcome and releases or keeps the reservation. An observation the engine rejects raises
its block in that write, so no reader sees the reservation released without the block. This holds
on every path: success, refusal before or after dispatch, unknown outcomes, every lookup answer, the
grace and replay early exits, a standing block, and checkout recovery once the order is bound. A
lookup without a usable order keeps discovery due; an operation result without one means the adapter
read nothing beyond its reply. Observed orders carry no payer identity in `raw`. A checkout lookup
whose order belongs to another checkout's key is never `found` or `absent`.

#### One guarded commit

Every write that consumes provider evidence goes through `plugins/commit.ts`:

- `commitEvidence` is the entry for every write of provider-derived money: reconciliation, attached
  orders, a failed read's attachment, named verification, command replies, recovery and lookups, and
  the block that write's own evidence raises.
- `openEvidence` opens the writer before the provider I/O, from the row or from a plan already taken,
  and captures the plan (`EvidencePlan`, made only by `evidencePlan(row)` and `ledgerPlan(ledger)`).
  Every evidence write goes through the writer, and `reload` reopens it from the current row. The
  writer travels with its observation through binding, recovery, verification and every fallback. A
  webhook routing read made before the order was known is not handed on, so the pass reads again.
- The writer's `block` writes a block raised beside a failed read or a refused write: with the facts
  the block proves; failing that, with its proof alone; failing that, the block alone, with the cause
  and the operator's exit (`resolve-capture` or a lift) in its reason. It logs "blocked" only when a
  block was raised.

On every attempt of the guarded write the commit:

1. drops captured facts and typed capture conflicts read under an older capture revision;
2. lets the write confirm or lower a capture only when every read of the call was whole and the
   capture is still at its planned revision; a rejected attachment, a scheduled read unread or
   failed, an unusable observation (a rejected refund routing read included) or a raised discovery
   marker disqualifies the call, across replans;
3. books a typed block's in-currency proven captures in the same write;
4. reduces through `reduceFacts`, so refunds move only through `transitionRefund` and captures only
   through `transitionCapture`.

Refund facts are never dropped: they only join, and a contradiction freezes the refund. Operator
decisions consume no evidence: they re-derive the order (`rederivePatch`). Read-only projections use
`projectFacts` and persist nothing. Every 409 `PROVIDER_DISCREPANCY` is built by
`providerDiscrepancy` from the freshest row after recording the block, so it names every disputed
refund with its generation (`disputedRefunds`), also when the order's `discrepancy` is null.
Nothing outside `plugins/commit.ts` calls `blockPatch` or `reduceFacts` (except `projectFacts`), and
nothing else builds that 409. No test enforces this, so review does.

### Contract

`src/payments/core/types.ts` and `src/payments/core/provider.ts` are the contract. Adapters
implement `PaymentProvider`; the engine depends only on it. The money rules rest on these promises
(keyed refunds and typed discrepancies are optional):

- **One native ID, one operation.** `PaymentMoneyOperation.id` and `PaymentRefundResult.refundId`
  name one operation for its whole life. Its state and amount may be reported more completely later;
  it is never reused for another operation. The ledger merges every report under an ID, so two
  refunds under one ID would count as one. A provider without native refund IDs derives IDs that
  keep the rule (Moyasar: `<paymentId>:refund` for the success, and
  `<paymentId>:refund-attempt:<requestKey>` for a failed or unknown request).
- **Failure is affirmative.** `failed` is reported only on provider evidence that the refund did not
  happen and never will, with 0 or the full requested amount. While a request might still land, the
  answer is `unknown`.
- **Identity is reported when kept.** An operation reports the request key (`requestKey`) and
  merchant reference (`reference`) the provider recorded; the engine trusts them over amounts. An
  operation that carries only the merchant reference proves only what the reference proves (P5).
- **Keyed refunds are declared.** `capabilities.refundsCarryRequestKey` promises that every refund
  the adapter dispatches carries the request's `idempotencyKey` at the provider and that whole-refund
  reads report it as `requestKey`, so a refund recorded without it is not an engine command's. Tap
  declares it.
- **Complete means no money is omitted.** A snapshot without `incomplete` lists every money
  operation the provider recorded up to the read, with totals that match them. States may lag toward
  pending, never the reverse: a snapshot never shows a settled refund as pending, a success as
  failed, or omits a refund recorded before one it lists. A later copy that only moved a state
  forward at the same amount is a fresher observation, not a contradiction. A source that cannot
  vouch for that (pages that changed while read, a read that failed) marks the snapshot incomplete
  with its kind. The adapter is the only layer that knows how its provider's lists are built, so it,
  not the engine, judges freshness.
- **An incomplete snapshot's totals are listed plus unexplained money.** `refundedAmountMinor` and
  `voidedAmountMinor` of an incomplete snapshot cover the operations it lists plus money it saw
  without an operation it can name, and nothing else. An adapter that throws a typed discrepancy for
  such money carries it as `PaymentProviderError.unexplained` (`{ refundMinor?, voidMinor? }`), never
  also as `evidence` or a named ID, so nothing is counted twice.
- **Operations report their creation time when the provider records it.**
  `PaymentMoneyOperation.createdAt` (ISO 8601): Tap's `created` (epoch milliseconds, read only when
  sane, absent when copies disagree), Moyasar's `refunded_at` and `voided_at`. It is information for
  the operator; the engine never uses it to decide what money a read explains. Leave it absent when
  unsure.
- **A refund lookup returns the order it read.** `findRefund` returns `order` in every variant made
  from a read of the order, with its own `incomplete` marking. The engine checks it like a snapshot
  and books it in the lookup's write; without it, or when it is incomplete, the order stays due for
  discovery.
- **Inconsistent money is typed.** An adapter that rejects provider money that cannot add up throws
  `PaymentProviderError` with `discrepancy: true`, so the engine records a block (P8) instead of
  retrying. The error should name the native operations in that money (`refundIds`, `voidIds`): the
  block requires each to read back before it clears. It should also carry the money its rejected
  observation established (`evidence`, with each operation's source), so the block requires a read
  that accounts for that money, not only one that answers for the ID. The admin reconcile answers
  such a rejection 409 `RECONCILE_FAILED`; 502 stays for provider failures a retry may fix, and a
  plain exception from the adapter's read (a `TypeError` from `fetch`) is a transport failure, never
  a 500.
- **Reads answer separately.** `fetchOrder`, `fetchRefund` and `findRefund` each answer from the
  provider, and the engine validates each answer the same way. No answer stops another read from
  running. Their evidence is not independent: every answer merges into the one ledger (P5), and one
  snapshot whose money does not add up blocks refunds and voids (P8).

## Providers

Provider facts, sandbox-verified quirks and merchant checklists are in
[`providers/moyasar.md`](providers/moyasar.md) and [`providers/tap.md`](providers/tap.md). How each
adapter meets the contract:

- **Moyasar.** Checkout is an invoice; `providerOrderId` is the invoice ID and money moves on its
  paid payment (`providerPaymentId`). No `callback_url`, since Moyasar's invoice callback is
  unauthenticated: account webhooks plus the return redirect cover it, and `ensureMoyasarWebhook()`
  registers the URL. `supportedCurrencies` defaults to `["SAR"]`. One refund per payment
  (`multipleRefunds: false`) and no refund ID, so the adapter derives IDs (Contract). It reports
  `failed` only for a voided payment (or a SADAD bill) with nothing refunded; every other uncertain
  outcome is `unknown`. Refunds carry no request identity, so lookups match by amount.
- **Tap.** Checkout is a charge with `source.id: "src_all"` or exactly one method-specific source, so
  a multi-method restriction is not enforceable; `providerOrderId` is the charge ID. Several partial
  refunds are allowed, and every refund carries the request key (`refundsCarryRequestKey`). Its
  `findRefund` never answers `absent`, because its lists lag. A create replays with the same key for
  24 hours. Webhooks are per request and verified with `hashstring`, and the dedupe key is built
  from signed fields only. Error codes 1202 and 1225 never prove a refund was refused.

## Testing

- Engine: the bnpl suites ported to `tests/payments/` with an in-memory fake provider, plus the
  real Moyasar and Tap adapters against stateful APIs built from the recorded fixtures, and the races
  on real SQL adapters (`engine/sql-races.test.ts`: node:sqlite always, Postgres when
  `STREAMPAY_TEST_DATABASE_URL` is set).
- Adapters: unit tests with fixtures recorded from the real sandboxes (customer data redacted), plus
  a shared provider conformance suite both adapters must pass.
- Live: `tests/live/moyasar.live.test.ts` and `tests/live/tap.live.test.ts`, gated by
  `GCC_PAYMENTS_LIVE=1`.
- End to end: `examples/gcc-payments-e2e` runs checkout, 3DS (both sandboxes have an "ACS Emulator
  for 3DS V2" page that `agent-browser` can drive), the verified return redirect, webhooks through a
  tunnel, and refunds.
- StreamPay: the existing suite plus the root export snapshot.

Every change must pass `pnpm lint && pnpm typecheck && pnpm test && pnpm build`. The tsconfig is
stricter than bnpl's (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`).
