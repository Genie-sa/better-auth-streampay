# GCC payments engine: design

Status: working design on the `dev` branch. Nothing here is released.

## Goal

Turn `better-auth-streampay` into `better-auth-gcc-payments`: one package for GCC card gateways.
StreamPay keeps its full feature set. Moyasar and Tap join through a unified payments engine.
The package rename happens at release time; until then `package.json` keeps its current name.

## Non-negotiable: StreamPay compatibility

Projects depend on the StreamPay plugin today. On `dev`:

1. The root entry (`.`) and `./client` keep exactly the runtime exports and types they have on
   `main`. New code may only add new entry points. A snapshot test
   (`tests/compat/root-exports.test.ts`) compares the runtime export names against the `main`
   snapshot and fails on any removal.
2. No file under `src/` outside `src/payments/` changes behaviour. The existing suite (791 tests)
   must stay green after every change.
3. The new entry points must not import StreamPay code, and the root entry must not import the
   new code. `@streamsdk/typescript` stays a regular peer dependency for now: making it optional
   would change install behaviour for existing StreamPay users, whose public types reference it.
   Revisit at the rename.
4. The Better Auth peer range stays `^1.6.0`. The engine needs `adapter.incrementOne`
   (Better Auth 1.6.23+), so `gccPayments()` checks for it at init and fails with a clear message.
5. Endpoint keys are prefixed (`gccPayments*`) as well as paths, and the client plugin has its own
   id, so both plugins can be installed together. A coexistence test proves it.

## Package layout

| Entry | Contents |
|---|---|
| `.` | StreamPay plugin, unchanged |
| `./client` | StreamPay client plugin, unchanged |
| `./payments` | Unified engine: `gccPayments()`, `PaymentProviders()`, sub-plugins `checkout`, `orders`, `webhooks`, `admin`, schema, errors, money, status, types, server client |
| `./payments/client` | `gccPaymentsClient()` Better Auth client plugin (with `$ERROR_CODES`), plus the browser-safe constants and DTO types; it imports no Node builtin and nothing from `better-auth/api` |
| `./payments/server-client` | `createPaymentClient()`: direct provider calls for scripts, with no persistence. It also exports the error classes and guards, `PAYMENT_ERROR_CODES`, `formatAmount`/`parseAmount` and `PaymentProviders`, and imports nothing from Better Auth or Zod, at runtime or in its declarations, so a script can use it without them (`pnpm check:packed` loads it, and type-checks a strict consumer with `skipLibCheck: false`, with no peer dependency installed). The built-in `./moyasar` and `./tap` adapters need `zod` at runtime |
| `./moyasar` | `moyasar()` provider, low-level `MoyasarClient`, webhook helpers |
| `./tap` | `tap()` provider, low-level `TapClient`, `hashstring` helpers |

Source layout: everything new lives under `src/payments/`.

The public declarations name no Zod type. Endpoint schemas are typed with a local copy of the
Standard Schema interface (`core/schema.ts`, `PublicSchema<Input, Output>`) with explicit input and
output interfaces, and the exported URL schemas use the one-argument `z.ZodType<AbsoluteUrl>` both
Zod majors declare. Those schemas live in `core/url-schema.ts`, apart from the `AbsoluteUrl` type
and `isAbsoluteUrl` in `core/url.ts`, so the provider contract and `./payments/server-client`,
which name `AbsoluteUrl`, emit declarations that never import Zod. `pnpm check:packed` compiles a
consumer on Zod 3 with `skipLibCheck: false`, and a server-client consumer with no peer at all.

```
src/payments/
  core/            contract + money, status, errors, url, guards, json, ledger (ported from bnpl)
  providers/http.ts shared provider HTTP helper (ported from bnpl)
  providers/moyasar/
  providers/tap/
  plugins/         checkout, orders, webhooks, admin, return, order store, money commands...
  plugin.ts schema.ts client.ts server-client.ts index.ts
```

## Engine: a port of the better-auth-bnpl engine

`better-auth-bnpl` already solved the hard parts for Tabby and Tamara, and was hardened against
real sandbox bugs: checkout reservations, a money-command journal with input hashes for
idempotent capture, refund and cancel, a webhook inbox with leases, retries and dedupe, optimistic
`version` concurrency on orders, the canonical status machine, and a ledger of applied operations.
We port it (`../better-auth-bnpl/src`) instead of rewriting it, and adapt it to card gateways.

Renames: `Bnpl*` → `Payment*`, `BNPL_*` → `PAYMENT_*`. Plugin id `gcc-payments`, endpoint prefix
`/gcc-payments/`, client namespace `authClient.gccPayments`.

### What changes from bnpl

- **Removed BNPL-only concepts:** pre-check and the `options` endpoint, payment types and
  instalments, the separate authorise step and `autoAuthorise`, shipping-required capture, the
  mandatory BNPL buyer (`mapUserToBuyer` becomes an optional `mapUserToCustomer`, defaulting to the
  Better Auth user's name and email).
- **Persistence is always on.** Card payments reconcile through webhooks and redirects, both of
  which need the stored order. The schema is always registered: `gccPaymentOrder` and
  `gccPaymentWebhookEvent`.
- **Verified return redirect.** Neither provider signs its redirect. The provider is sent to
  `GET /gcc-payments/return/:provider/:token` (and `.../:token/cancel` for the provider's back
  link), where the token is 128-bit random, stored hashed, and bound to the order's checkout and
  provider. Path-based tokens also avoid query-string clashes with Tap's appended `tap_id`.
  Relative merchant URLs resolve against the configured `baseURL`, never the request `Host`. The
  route is rate-limited, skips the provider read when the order is already settled, and never
  shows the payer an error page: callback or fetch failures still redirect (to `pendingUrl`) while
  the webhook path retries. The endpoint uses the stored provider order ID (if Tap sends `tap_id`, it
  must match), re-fetches with the secret key, applies the verified state through the shared
  reconciliation path, and only then redirects to the merchant's `successUrl`, `failureUrl`,
  `cancelUrl`, or `pendingUrl`. The destinations are validated and stored with the order at
  checkout time and checked against exact allowed origins again before emitting `Location`. A
  still-payable or in-progress payment goes to `pendingUrl`, never to failure. Provider query
  parameters are never trusted.
- **Refund lifecycle.** Each native refund has a state: `pending | succeeded | failed | unknown`.
  Pending and unknown amounts are reserved atomically against the refundable balance, settled
  exactly once, released only when the provider reports the refund failed (a snapshot or
  `fetchRefund`), and reconciled through `fetchRefund` or `fetchOrder`. A refund that succeeds for
  less than it asked keeps the rest reserved until a failure report proves the rest did not happen. A record keeps the identity
  of the engine request behind it (request key and merchant reference), so a refund the provider
  keeps reporting `unknown` can still settle by identity: `findRefund` answering `found` applies the
  provider's record. `absent` never fails it, however long ago it was sent (rule P2 below); records
  without an identity stay `unknown` and are logged for an operator. `multipleRefunds: false`
  (Moyasar) consumes the one allowance even for a partial refund and refuses a second locally with
  `REFUND_LIMIT_REACHED`. A native ID names one operation forever (see Contract below), so a
  refund after a failed one always has an ID of its own: Moyasar keeps `<paymentId>:refund` for
  the payment's one successful refund and names a failed or unknown request
  `<paymentId>:refund-attempt:<requestKey>`. `refundable` / `partialRefundable` on the order state
  block methods that cannot be refunded (SADAD, Tap 504 methods).
- **Refund commands are attributed by identity, never by amount.** Each command persists its target,
  amount and request key before dispatch. A lost outcome is recovered with `provider.findRefund`
  (`found` / `absent` / `inconclusive`) or a provider-recorded request key or merchant reference.
  (Moyasar is the one exception: its refunds carry no request identity, and it keeps one refund per
  payment, so its `findRefund` answers `found` for the payment's single refund when amount and
  currency match. Any refund request for that payment and amount has the same economic outcome.)
  A match on the merchant reference alone is provisional: it is checked again on every write, and
  the money is reserved again when the reference stops singling the refund out (P5). Re-sends,
  releases and operator resolution follow the money rules below. Throttling surfaces as
  `PROVIDER_RATE_LIMITED` on a first dispatch. An unknown outcome answers 409
  `REFUND_OUTCOME_UNKNOWN` (with the command's `commandId`) on every path, whatever made it unknown
  (a thrown error, a timeout, a 5xx, an `unknown` result, a refused or throttled re-send) and
  whether it is the first dispatch or a recovery: the request conflicts with an unresolved command, and
  retrying the same request (or the sweeper) is how it resolves. A 5xx would tell clients the
  engine failed, and some clients retry those blindly. A void or cancel whose outcome is unknown
  answers the same way: 409 `VOID_OUTCOME_UNKNOWN` or `CANCEL_OUTCOME_UNKNOWN` with its
  `commandId`, since its command stays pending and blocks other money commands until a retry or an
  operator resolves it. That covers a lost reply, a reply that did not settle the command whose
  verifying read then fails or does not show the result yet, a reply whose amount cannot be verified,
  and a retry while the earlier dispatch may still be in flight. Where a discrepancy block keeps the
  command unresolved (P8) the answer is `PROVIDER_DISCREPANCY` with the `commandId` instead. A void
  or cancel whose own provider reply settled the command (live sandbox F12-1: the observation the
  reply carried completed it in its write) answers 200 with that saved outcome: the follow-up read
  only adds what else the provider reports, and its failure is logged as a warning (with whether the
  order stays scheduled) instead of turning a settled outcome into an unknown one. When a discrepancy
  block stands after a settled void or cancel, the answer carries it as `discrepancy`. `MONEY_COMMAND_CONFLICT` is kept for a
  conflict with another command or another input. Unknown outcomes are logged as warnings; only
  real failures are errors.
- **The money ledger is derived from facts.** The order's `appliedOperations` column is its ledger:
  the latest evidence about each provider operation, keyed `<provider>:<kind>:<nativeId>`. A capture
  keeps its largest reported amount. A refund keeps its evidence per state (open, succeeded, and
  every failure report whole, its amount with the identity that came with it), the identity the
  provider recorded (request key and merchant reference), and the engine request it is attributed
  to. A void keeps its explicit amount, or none for a status-only report. Merging a report is
  commutative, associative and idempotent: the largest amount wins, a success outranks a failure,
  an explicit void amount outranks a sparse report, two different values of an identity field are
  kept as a conflict, and two commands reported for one refund are kept as a dispute. An
  attribution that rests on a merchant reference alone is not merged evidence: every write derives
  it again. Balances and status are a pure function of the ledger and the money command journal,
  recomputed in every write and never incremented (the balance formula and the status precedence
  are in `docs/payments-state-machines.md`). Each write that records an operation also settles the
  commands and holds it proves (P5) and owes the callbacks for what changed, each carrying the
  order's booked totals. The same reports in any order, repeated or split across writes, end in the
  same balances, money status and refundable amount; the limits (non-money provider statuses, the
  journal's shape, the sequence of callbacks, discrepancy blocks) are listed under "Order
  independence, and its limits" in `docs/payments-state-machines.md`.
  `tests/payments/ledger-properties.test.ts` checks every permutation and every write split of
  several fact sets, with duplicates.
- **Idempotency.** The engine keeps bnpl's rule: the same order reference with a different
  canonical request is a local `CHECKOUT_CONFLICT`, never a second provider checkout. It persists
  the logical intent, the canonical input fingerprint and the provider request key before
  dispatch. Tap's `reference.idempotent` ignores the body and lasts 24 hours
  (`replayableCreateWindowMs`, measured from the first create; a replay never extends it), so an
  uncertain Tap create can be replayed with the same key and return URL, but only while the replay
  can still arrive inside the window: like a refund replay (P3), it stops 5 minutes early, and the
  deadline is checked after the last awaited step, immediately before the send. Moyasar invoices
  have none, so the engine recovers through
  `findCheckoutsByReference(reference, ctx, { idempotencyKey, firstRequestedAt })`. The Moyasar
  adapter writes the order reference to invoice metadata under `gcc_order_reference` and the
  request key under `gcc_request_key` (plus `gcc_locale` when the checkout set a language), and
  filters on those keys. `firstRequestedAt` lets a date-bounded search such as Tap's charge list
  cover the request's own period instead of a rolling one. More than one candidate
  carrying the exact request key goes to an operator (409), so adapters return every exact-key
  match, and a search that cannot cover every candidate throws instead of returning a partial list.
  Every read is tied to its request through `PaymentOrderState.requestKey`, so a checkout made for
  another request is never adopted or applied. Adoption is strict: a webhook, return or recovery
  binds a provider order the order has not recorded only when that order reports exactly the
  create's request key; a match on reference, amount or currency alone is never enough. A search
  that fails or is capped falls through to the same-key replay while the window (less its margin)
  is open, and is reported as unresolved otherwise. A refused replay keeps the checkout's key, nonce and order,
  because the refusal says nothing about the original request; only a refused initial create
  discards the reservation.
- **Server-priced, owner-scoped checkout.** `resolveCheckout` is required: the server, not the
  browser, sets the amount. Like StreamPay's `rejectUntrustedClientFields`, client-sent amount,
  description, metadata, expiry and redirect fields are rejected; `resolveCheckout` returns them.
  The browser passes opaque input for the resolver in `additionalData` (bnpl's name). The payer is
  layered field by field: `mapUserToCustomer` (or the user's name and email), then the browser's
  `customer`, then the resolver's `customer`, so the browser fills gaps but never overrides what the
  server set. Order and refund references with surrounding whitespace are refused, not trimmed: a
  provider that trims would map two local references to one.
  The engine adds no metadata keys of its own: adapters carry the order reference and request key
  from `orderReferenceId` and `idempotencyKey` in their own reserved fields. Before dispatch the engine persists the expected amount (minor units),
  currency, owner, and order reference. Before marking an order paid it checks the fetched amount
  and currency against them (`AMOUNT_MISMATCH` otherwise). One merchant account per provider per
  installation; order references are unique per installation.
- **Identities.** Delivery IDs (`deliveryId`) dedupe the webhook inbox only. Money is recorded under
  native operation IDs (`PaymentMoneyOperation.id`), so a webhook, the return fetch, an admin
  reconcile and polling all apply the same operation once, through one version-guarded
  reconciliation path that also records the merchant callback owed, with a stable callback ID.
- **Webhooks are triggers, not truth** (StreamPay's rule, `docs/state-machines.md`). A verified
  delivery only names the order to re-read. The engine calls `provider.fetchOrder` (and
  `fetchRefund` for refunds) with the secret key and applies the fetched snapshot. This closes
  Tap's gap: `hashstring` does not sign `charge_id`, `metadata` or `reference.order`, so a replayed
  refund body could otherwise be re-pointed at another charge. Event fields are hints for routing
  and logging only. When the adapter resolves the target from an authoritative read
  (`resolveWebhookTarget`, Tap reads the refund for its parent charge), the inbox row stores the
  resolved provider order and local reference, and `onPayload` receives events rewritten to name
  them (`orderId`, `orderReferenceId`); `payload` keeps the provider's original pointers for
  logging. We rewrite the events rather than add a separate `targets` field so merchant code that
  reads `event.orderId` is safe by default.
- **Account-level noise is acknowledged, not retried.** Moyasar webhooks fire for every payment on
  the account. A verified delivery that names no known order (no `invoice_id`, or an unknown one)
  is acknowledged with 200 and recorded as ignored, never a 500 that triggers retries.
- **Failed processing stays retryable.** A delivery whose processing throws is marked `failed` and
  answered with a non-2xx, so the provider redelivers it. A provider throttling the engine's re-read
  is expected under load: it answers 503 `PROVIDER_RATE_LIMITED` with a warning log. Any other
  failure answers 500 `WEBHOOK_HANDLER_FAILED` with an error log.
- **Webhook payload hygiene.** Adapters return a sanitized `payload` (no Moyasar `secret_token`,
  handshake codes, or hosted-page tokens). For Tap and Moyasar it is a minimal projection: IDs,
  object, status, amounts, currency, the plugin's references, response codes, the metadata keys the
  plugin reads back (Tap: `gcc_expiry_minutes`; Moyasar: the plugin's three `gcc_*` keys, the order
  reference, the request key and `gcc_locale`) and, for a refund, its charge; never payer identity,
  merchant metadata, provider free-text messages (a processor message can carry a name) or non-core
  settlement fields (round 17). *Round 18:* each projected value is built from the fields the plugin
  consumes (Tap's `transaction.expiry` keeps only `period` and `type`), and each scalar is checked
  for its type and domain before it is copied (IDs, statuses and codes as tokens, amounts as numbers,
  references without control characters, `gcc_locale` as `en` or `ar`); a value that fails is
  dropped. The engine stores that, never the raw body, and every retry or replay processes the stored
  payload, projected again on read by the adapter's idempotent `projectWebhookPayload` (round 17), so
  an older row reaches routing, the mapping and `onPayload` as the same object. Stored bytes are
  never rewritten: projection happens on read. No released version stored unprojected payloads
  (gcc-payments has not shipped), so there is no migration; a pre-release development database that
  holds older rows should be reset. Targets are
  resolved (`resolveWebhookTarget` first, when the adapter has it) before `onPayload` runs, so
  unrelated events are acknowledged without reaching merchant code.
- **Stored data.** No raw provider payload is persisted. The order keeps an allowlisted support
  summary (`providerSummary`) and the return token only as a hash plus the nonce it is derived from.
  The hosted payment URL is a bearer link and is never stored: the checkout response hands it to
  the payer, and a replay of the same checkout calls `fetchOrder` and hands out `checkoutUrl` from
  that fresh snapshot, which also proves the page is still payable. A page is handed out only for an
  open status, before the provider's `expiresAt` (checked again when the answer is built, since a
  merchant hook may have run past it), and never when it points at the plugin's own return route;
  otherwise the answer is `pending`. Endpoints return allowlisted DTOs whose dates are
  `Date` objects on the server API (JSON carries them as ISO strings, which the Better Auth client
  revives); journals and hosted URLs are never part of them.
  `tests/payments/stored-data.test.ts` serializes every row from both providers' fixtures to keep
  it that way. Only the current journal formats are read. Nothing has been released, so rows a
  pre-release build wrote (an older failed-refund shape in the ledger, a pending callback without
  `totals`, an older command shape) are refused as invalid stored data, with an error that says so,
  and never migrated: a migration could not restore the pairing of each failure report's amount
  with its identity that the old shape lost. A test or sandbox database from such a build is
  recreated, not upgraded.
- **Cancel vs void.** `cancelCheckout` makes an unpaid checkout unpayable (`canceled`).
  `voidPayment` reverses an authorized or captured payment (`voided`, a terminal state).
- **One provider checkout per order reference** (bnpl parity). Every checkout request after the
  first answers about that one checkout from a fresh provider read: `payable` with a fresh hosted
  page, `paid`, `pending` (no page can be handed out now: it was recovered without one, the read
  failed, or the payment is in progress), or `closed` with the status that ended it (`declined`,
  `expired`, `canceled`, `voided`). The same reference with different canonical input is
  `CHECKOUT_CONFLICT`. After a decline or expiry the merchant starts a new purchase with a new
  `orderReferenceId`. Reusing the reference for a second provider checkout was removed because it
  made one order follow several payments: money landing late on a replaced checkout, refunds and
  voids that had to pick which payment they meant, and per-checkout balances that every money rule
  had to respect. Each of those was a source of money bugs. With one checkout, one order has one
  payment and one balance, which is what the merchant's reference means. `closed` is a 200 answer
  rather than an error, because the Better Auth client merges an error body into its `status`
  field and would hide the order's status. A verified payment always wins: a create-time decline
  that a later capture supersedes answers `paid`, and the payer's return re-reads a checkout that
  ended unpaid for the same reason (a failed read sends the payer to `pendingUrl`).
- **Partial payments.** A capture below the server-priced amount is recorded as
  `partially_captured`, but the payer goes to the failure page with `code=UNDERPAID` unless
  `checkout({ acceptPartialPayment })` accepts it. What counts is the money the payment still holds:
  captured, less any amount a void reversed. A partial void leaves a paid order holding the rest, so
  the checkout answer (`paid`, with `underpaid: true` when the policy refuses it) and the return
  decide from that balance and the same policy; a full reversal fails. Overpayments and other
  currencies are never recorded (`code=AMOUNT_MISMATCH`).
- **Rate limits.** No per-IP limit on webhooks (they come from a few provider IPs and are
  authenticated); limits on checkout, return, and order reads. Order reads use stored state unless
  `refresh` is requested. Another user's order returns 404, not 403.
- **Provider discovery.** `GET /gcc-payments/providers` (`authClient.gccPayments.listProviders`)
  lists each configured provider's `display`, `supportedCurrencies`, `supportedMethods`,
  `minimumAmountMinor` and the capabilities a UI needs (`partialRefund`, `multipleRefunds`,
  `manualCapture`, `void`, `cancelPendingCheckout`, `enforcesAllowedMethods`), in configuration
  order. With `?currency=` (and `&amount=`) each entry says whether it can take that amount
  (`reason`: `currency_not_supported` or `amount_below_minimum`). It is public and static: no
  provider call, no keys or account data. The gcc replacement for bnpl's `options()`, without the
  pre-check.
- **Sweeper.** The bound server action `auth.api.gccPaymentsReconcilePending({ body: {} })` drains owed callbacks
  without provider reads, then re-reads orders whose `nextReconcileAt` is due (open checkouts,
  refunds with open money, unresolved commands, operator holds, unproven commands, discrepancy
  blocks), with per-order backoff so no order starves
  another. For each order it runs three independent steps: the provider read, recovery from the
  latest row (refund commands, including the safe re-sends of rule P3, and identity lookups for
  operator-confirmed refunds), and callback delivery. A failed read does not skip the others. An
  open checkout older than `maxAgeDays` that the read leaves unchanged is read again a week later:
  the week is the delay between reads, never a reason to skip one. The parking decision is taken
  in the guarded write, against the latest row, and an order with an open refund, pending refund
  money, an unresolved command or an operator hold keeps the normal schedule. New money work (a
  command, a hold, an open refund) pulls a later due time back to now, so it never inherits a
  parked week or another work item's backoff. Neither provider guarantees a webhook on expiry.
  The result counts `commands { settled, unresolved }` (pending commands and operator holds) and,
  separately, `unproven`: completed refund commands the run left unproven, whose reference-only
  match is ambiguous and which need an operator. `unproven` does not change the `commands` counts;
  each run counts every such command on the orders it read, so it stays visible while it waits.
- **Merchant callbacks.** The `on*` handlers are registered through `webhooks()`, but they fire for
  every path that records a change: webhooks, the return redirect, checkout recovery, admin
  actions, order refreshes and the sweeper. Each owed callback is written in the same guarded write
  as the change, with a stable `callbackId`, and delivered at least once, in order, under a
  60-second lease that a running handler renews every 20 seconds (fenced by its token, so a slow
  handler is never run twice concurrently). The two integration hooks follow the same rule:
  `onPayload` runs under the webhook delivery's processing lease and `onCheckoutCreated` under the
  checkout's hook claim, each renewed with its token while the hook runs, so a retry never starts a
  second invocation of a slow but healthy hook. The webhook lease is also renewed while the engine
  reconciles and delivers callbacks before the hook, and a write fenced by its token renews it
  immediately before `onPayload` starts: a worker that lost the lease meanwhile never enters the hook
  (round 17). A handler that throws or rejects, with any value
  including `undefined`, keeps its callback owed and backs the queue off through `callbacksDueAt`;
  every path honours that backoff. Merchants deduplicate by `callbackId`, since a crash after the
  handler's own effect redelivers it. Every callback carries `totals`, the order's booked captured,
  refunded and voided amounts after the write that owed it, which is what merchants reconcile
  against.
- **Allowed methods.** If `allowedMethods` is set and the provider cannot enforce it
  (`enforcesAllowedMethods: false`), checkout fails with `ALLOWED_METHODS_NOT_ENFORCEABLE`.
- **Webhook handshakes.** After verification the engine calls `provider.handleWebhookHandshake`.
  Moyasar uses it to post the `webhook_verification` code back, so webhook setup needs no dashboard.
- **Moyasar invoice attempts.** An invoice can have failed attempts before a paid one. A failed
  attempt maps to `updated` (re-fetch), never `declined`; the order is declined only when the
  invoice expires or is cancelled. A paid payment is a `captured` operation with the payment ID.
- **Names follow bnpl.** `onAuthorized` and the `authorized` event kind, `additionalData`,
  `getOrderByReferenceId` (`GET /gcc-payments/orders/reference-id/:referenceId`, and the admin
  `GET /gcc-payments/admin/orders/reference-id/:referenceId` for any user's order),
  `redeliverWebhookEvent` (`POST /gcc-payments/admin/webhook-events/:id/redeliver`), and the admin
  path parameter `:providerOrderId`, the order's provider order ID (an ID shared by two orders is
  `ORDER_AMBIGUOUS`). The canonical status keeps bnpl's spelling,
  `authorised`, because it is stored data and part of bnpl's status table.
- **Errors.** Codes nothing raises were removed (among them `CAPTURE_FAILED`, `ORDER_NOT_OWNED`,
  `REFUND_DUPLICATE_AMOUNT`, `WEBHOOK_REDELIVERY_FAILED`, `UNKNOWN_CURRENCY`); `ORDER_AMBIGUOUS`,
  `MONEY_COMMAND_NOT_FOUND`, `REFUND_NOT_FOUND` (P6) and `PROVIDER_DISCREPANCY` (P8) were added, and
  round 21 added `DECISION_STALE`, `NOTHING_TO_RESOLVE` (409) and `CAPTURE_NOT_FOUND` (404) for the
  operator decisions.
  `WEBHOOK_EVENT_NOT_REPLAYABLE` became
  `WEBHOOK_EVENT_NOT_REDELIVERABLE`, matching `redeliverWebhookEvent`. Admin void and cancel answer
  `{ providerOrderId, status, voidId?, resolvedByOperator?, discrepancy? }` with a canonical
  `status` (`discrepancy` since live sandbox F12-1: the block standing after a settled command).
  Configuration mistakes, such as `admin()` without `isAuthorized`, throw `PaymentPluginError` with
  a code from `PAYMENT_ERROR_CODES`.
- **v1 capture mode is automatic.** The contract has `manualCapture`, `capture` and `void` so manual
  capture can follow without breaking changes.

### Money rules

Every refund, void and cancel is a money command in the order's journal: reserved in a guarded
write before dispatch, completed in the write that records the money proving it (P5); money that
does not prove it is still recorded, without completing anything (P7). These rules decide what
happens when a command's outcome is unknown. `tests/payments/money-rules.test.ts` pins P1–P6;
`tests/payments/round7.test.ts` pins P7, P8 and the evidence rules added to P2, P5 and P6;
`tests/payments/round8-engine.test.ts` pins keyed refunds, provisional-match supersession and
correction (P5, P6), the final-settlement resolution (P6) and direct-reply facts (P7);
`tests/payments/round9-engine.test.ts` pins the discrepancy block's generation and evidence rules
(P8, with a generator over block raises, stale rows and lagging lists), reservation of a
provisional match on providers that take several refunds (P5), the final-settlement response and
correction (P6), and error precedence under a block.

- **P1. Elapsed time never settles money.** A dispatch runs under a 60-second lease fenced by a
  token. The worker that sends renews the lease every 20 seconds while the provider call runs,
  and ends it when the call returns or throws. A lease another worker took over (after this one
  stalled past it) is never extended again. After a dispatch ends, a 60-second in-flight grace
  keeps every re-send away, refund replays and admin retries of voids and cancels alike (although
  those two are idempotent, a request still on the wire is never sent twice), and keeps operator
  resolutions away. Time only gates when evidence may be acted on. It never releases a reservation
  or fails a refund.
- **P2. A reservation is released only on proof that nothing landed:**
  (a) the provider definitively refused the command's first dispatch, the one request no earlier
  request could have preceded; (b) affirmative provider evidence of a terminal state: `fetchRefund`,
  a snapshot or the refund call itself reports the refund failed; (c) an operator's resolution (P6):
  `not_applied` for a command, or, for the unsettled rest of a partial success, an operator's
  verified final amount (`resolve-refund`) together with a recorded success of exactly that amount.
  Nothing else releases money. `findRefund` answering `absent` describes only what the provider
  shows now. A refused re-send proves nothing about the earlier dispatch, which may still land: a
  single-refund provider refuses the duplicate of a refund that landed, and a refusal specific to
  the retry (Moyasar reports a throttled preparatory read as a rejection of the call) says nothing
  about the original request. A refused re-send is followed by a fresh lookup that settles the
  command on `found`; otherwise the command stays pending, with its reservation, for the next safe
  re-send, a read, or an operator, and the request answers 409 `REFUND_OUTCOME_UNKNOWN`.
  A refund call that itself answers `failed` for the command's provider order counts as (b): its
  amount, and the total of its operations, must be the requested one or 0 (Moyasar answers a
  refund of a payment that turned out to be voided with `failed` and amount 0). The command
  completes with `state: "failed"`, so a retry of the same reference replays the failure, and an
  open refund record under that ID fails and owes one `refundFailed`. A failure reporting any
  other amount is not evidence about this request: the command stays pending with its
  reservation. The same rule holds for every read (one validator checks snapshot operations,
  `fetchRefund`, `findRefund` and direct replies alike): a failure counts only when one report on
  its own is sufficient. It reports 0, the amount the refund asked for or, after a partial
  success, exactly the unsettled rest, and it records no other request key or merchant reference
  than the refund's own. The amount of one report is never combined with the identity of another.
  Any other failure report is kept in the ledger but releases nothing. Part of a refund that
  succeeded for less than it asked stays reserved until such a failure proves the rest, because
  the provider may still report it settled.
- **P3. A refund is sent again only when a duplicate is impossible:** a same-key replay inside
  `replayableRefundWindowMs`, whose deadline is fixed at the first dispatch (a replay never extends
  it), or a provider that takes one refund per payment (`multipleRefunds: false`). A replay stops 5
  minutes before the deadline: the margin covers the whole dispatch budget (an adapter's
  preparatory read, the 15-second deadline of each provider call) and clock skew. The deadline is
  checked again after the dispatch claim, the last awaited step, immediately before the send.
  Checkout recovery applies the same margin and re-check to its create replay. Before a re-send,
  which may be the first effective one, the latest balance and method rules are checked again;
  when they no longer fit, recovery stays read-only and the command keeps its reservation.
  Admin retries and the sweeper perform safe re-sends alike. Everything else goes to an operator.
  Voids and cancels are idempotent and are re-sent only when an admin retries them, after the
  in-flight grace (P1). Their re-send may be the first effective one too, so the guarded claim runs
  the operation's own checks again on the latest row, the discrepancy block included (P8): a void
  re-send after a refund was booked, or while a block holds refunded money a read could not
  explain, is refused before anything is sent (round 11, B1). A refused re-send answers the operation's
  unknown-outcome code (`VOID_OUTCOME_UNKNOWN`, `CANCEL_OUTCOME_UNKNOWN`) with the command's ID: the
  earlier dispatch may still have landed, so the command stays pending for a read or an operator.
- **P4. A command's identity binds its target, body and key.** The canonical input includes the
  provider order, so the provider request key differs per target. The same reference with another
  body, or a pending entry recorded for another provider order, is `MONEY_COMMAND_CONFLICT`.
- **P5. A read completes a command only by identity.** Matching runs over the whole ledger, not
  only the latest read, so a candidate the order already recorded still counts after a list stops
  showing it. The command's request key wins: when any refund operation carries it, those
  operations alone answer the command, an operation that records another key never does, and a
  reference-only operation is never added to an exact-key match. Only when no operation carries
  the key does the merchant reference decide, and only when exactly one operation that records no
  key carries the reference. Distinct operation IDs are counted before their states: a failed and a
  successful refund under one reference are ambiguous, so neither answers the command, though both
  are recorded as provider operations. Live operations must add up to the command's amount, and
  currency must match. A reference-only match is provisional. The command completes with a
  `binding`; every write checks it again from the whole ledger; when the reference no longer
  singles out the same operations (a second operation under it appears), the command becomes
  `unproven` and its amount is reserved again beside the money the operations book. That lasts
  until the reference singles them out again or an operator confirms them (P6). A `findRefund`
  answer whose operation carries only the merchant reference counts the same way. One carrying the
  command's key is evidence, and so is one from a provider that keeps no request identity (Moyasar,
  whose one refund per payment makes a match by amount economically the same). A failure answers a
  command only when one report proves it: it carries the command's key (or the refund's evidence
  attribution is the command's), or the payment-wide terminal fact holds (nothing refunded or
  pending, and a void covering the whole capture or a provider report that the payment cannot take
  a refund). A refund read on its own is part of the read: `fetchRefund` for every refund a webhook
  named, every refund with open money, and every ID an operator hold names (what the order snapshot
  says about an ID never suppresses its read), and `findRefund` for each of those open refunds that
  names its engine request. The two run independently, so a failing `fetchRefund` never hides what
  `findRefund` finds. The money in a read is always recorded (P7). A refund operation is attributed
  to the command (its request recorded on the ledger entry) only when it carries the command's
  whole amount or is its failure, and only one command owns a native ID. Ownership is checked
  against the freshly loaded row on every settlement path: a direct reply, a recovery lookup, an
  operator hold's lookup, a resolution. An operation another command answers with, holds or is
  attributed is recorded as money only, and the command keeps its reservation (409
  `MONEY_COMMAND_CONFLICT`, or unresolved on recovery). When two commands are reported for one
  operation, the ledger keeps it disputed (`request: null`): its money is booked once, it proves
  nothing for either command, never answers a live claim even when it carries the command's key,
  and no rule picks a winner. A reply that names an operation another command owns keeps the
  identity the provider reported on it, so a failure the provider reported for one request never
  satisfies another's open refund. Identity the engine assumed (the command's merchant reference
  filled into a reply that carried no operations) is dropped on that path, and a failure left with
  no reported identity is not recorded: it would release the owner's money on an answer to a
  different request.

  **Keyed refunds (`refundsCarryRequestKey`).** A dashboard refund can reuse a command's merchant
  reference and amount while the command's own request can still land (Tap, whose lists lag). On a
  provider that declares every refund it dispatches carries the request key (Tap), a command sent
  with a key is never answered by a merchant reference alone: its reservation stays until an
  operation carrying its key, its own direct reply, or an operator settles it, and an operator hold
  on named IDs clears only when a read shows them carrying the command's key. Moyasar takes one
  refund per payment and matches by amount, so the capability does not apply to it.

  **What supersedes a provisional match (every provider).** A different operation that carries the
  command's exact key, or that the command's own dispatch returned directly, supersedes a
  reference-only match in the write that records it: the command's result names the verified IDs,
  its `binding` and `unproven` go, the provisional operations stop being the command's, and the
  reservation follows. Re-proving the old inference still needs the same IDs. So the same reports,
  in any order and split across any writes, leave the same availability
  (`tests/payments/ledger-properties.test.ts`).

  **A provisional match on a provider that takes several refunds (`multipleRefunds: true`).** A
  merchant reference can be reused by an independent refund while the command's own request is
  still in flight or may still land after a lost response. On such a provider a pending command
  that a reference-only match completes keeps its `binding` `unproven` from the start: the
  candidate's money is booked and the command's amount stays reserved beside it, so availability
  never counts the in-flight request as answered. The reservation goes when the command's key, its
  own reply or an operator's named ID proves the match (all supersede it as above). On a
  single-refund provider (Moyasar) a unique reference releases the claim as before: the payment's
  one refund either is the command's request or that request is refused, so the money cannot land
  twice. An operator hold without named IDs is answered by a unique reference only on such a
  single-refund provider (the binding is still re-checked on every write). On a provider that takes
  several refunds it is not: the operator verified that the command's request landed, not that the
  refund visible under its reference is that request, and a dashboard refund can reuse the
  reference. Such a hold keeps the command's amount reserved until the operator names the refund or
  an operation carrying the command's key arrives (round 10, I5). While an operator hold names IDs
  (a correction), only those IDs once verified, or an operation carrying the command's key (its own
  reply records the key), answer it: a merchant reference alone never replaces an operator's named
  correction.

  **What a lookup proves.** A `findRefund` answer that carries the command's key proves it. One that
  carries no request identity at all proves it only on a single-refund provider that does not
  promise keyed refunds (Moyasar, whose one refund per payment makes a match by amount
  economically the same). On a provider that declares `refundsCarryRequestKey`, a keyless answer
  contradicts the contract and proves nothing, and on a provider that takes several refunds an
  anonymous refund can be anyone's; both are recorded as money and decided by the reducer like any
  reference-only evidence, so the command stays reserved.
- **P6. An operator resolves a stuck command by its ID.** Every reservation has its own `id`.
  Admin order reads list the unresolved commands (`commands`: `id`, `operation`, `reference`,
  `state`, `amountMinor`, `currency`, `reservedAt`, `inFlight`), and a 409 caused by an unresolved
  command carries its `commandId`. `inFlight` is the same test the operator routes apply: a pending
  command's dispatch, or the dispatch of a refund a read matched by its reference alone while its own
  request may still be landing, is live or inside its grace (round 11, N1).
  `POST /gcc-payments/admin/orders/:providerOrderId/resolve-command` with
  `{ commandId, outcome: "applied", refundId?, refundIds? }` or
  `{ commandId, outcome: "not_applied" }` (`authClient.gccPayments.admin.resolveCommand`).
  `refundIds` names every native operation of a refund the provider split; `refundId` and
  `refundIds` are merged into one set of at most `MAX_NAMED_REFUNDS` (1,000) IDs, and so is
  `disownRefundIds` (round 29: at least what a bundled adapter books on one order in one read, so
  every set the engine can book can be named in one call). Any refund ID with `not_applied` is a 400, and so is any one
  the adapter's `refundIdCarriesMoney` says can never carry money, such as a Moyasar attempt ID,
  because a hold on it would wait for 0 forever. The operator
  first verifies the outcome on the provider dashboard. `not_applied` releases the pending command,
  its reservation and its reference, and keeps a released record under its ID. `applied` completes
  it with a result marked `resolvedByOperator`, so a retry replays that result, and puts an
  operator hold on it: the refund's amount stays reserved (a voided payment has nothing left to
  refund) and the order stays scheduled until the write that records the provider operations,
  found by the native IDs the operator named or by the command's identity (P5), clears the hold.
  That same write saves the verified native IDs in the command's result, so a retry replays the
  real IDs even when the operator mistyped one. If the ledger already holds matching live records,
  the resolution's own write clears the hold. Named IDs clear the hold with records that name no
  other request and whose live amounts add up to the held amount. A failure clears it only for a
  single named ID and only when one report proves it: identity evidence (the command's request key),
  an operator's ownership decision assigning the refund to the command (round 30, engine blocker 1),
  or the payment-wide terminal fact of P5, and never while a live refund carries the command's
  confirmed key (round 30, engine important 2: part of the request moved money). An anonymous
  failure under the named ID proves nothing about this request. A single named ID the order already
  records as a failure of 0 or the held amount that nothing proves is refused (round 30,
  `SINGLE_FAILURE_NAMED`): the hold could never clear, so the 409 points to the decision, a release,
  a refund read or the full split instead. While a hold names IDs, a failure the command's key proves
  never settles it past a named ID that is unrecorded or live. Several named IDs may include failed parts (round 29, engine blocker 1): what
  every part asked to move (a failure's reported amount) must add up to the held amount, the live
  parts alone may not exceed it, and the command settles at the sum of the live parts
  (`splitRefundResponse`: `succeeded` once every live part settled, `failed` when every part failed).
  Round 31 (engine important 3): a failed part that reported 0 before any read saw its amount can
  never add up, so when every failed part named is such a part, the set carries the hold if it holds
  every recorded refund carrying the command's confirmed key and at least one live part, and the live
  parts do not exceed the amount (`splitCarries`; naming, assigning and binding use the same rule).
  Round 32 (engine important 2): one such part is enough, beside failed parts a read saw at their
  amount (a three-part split with one of each had no truthful exit); what the parts asked to move must
  then stay below the amount.
  The command settles at its live parts and keeps its target (see "A failure contradicted by a paid
  part" below), so a live part under the key that the operator missed reopens it. Parts that all
  failed settle nothing beside a live refund carrying the confirmed key (round 31, engine nit 3), as
  for a single failure.
  A hold matched by
  merchant reference alone (possible only on a single-refund provider) keeps a `binding`, like any
  reference-only match; a hold that names IDs is never answered by a reference alone (P5). The named IDs reach
  `fetchRefund` on every read, so a refund only the individual read shows still clears the hold; beyond
  the refunds a read fetches anyway, at most `MAX_HELD_REFUND_READS` (50) named IDs are fetched per
  pass, in a per-process rotation over the sorted IDs that a fresh process starts at a random ID
  (round 30, engine nit 4; a fixed start would never reach past the first window on serverless).
  One command owns a native ID: a named ID that another command answers with, attributes or holds,
  that the ledger keeps disputed, or that contradicts verified state (a live record under it for
  another request, or live amounts that cannot add up to the held amount), is
  `MONEY_COMMAND_CONFLICT`. While the hold is outstanding, an `applied` resolution with different
  IDs (compared as a set) corrects it and answers `command: "updated"`; once the command's refund is
  recorded, an ID its result does not name is a conflict. A command that a reference-only match
  completed and that became `unproven` is listed as `awaiting_reconciliation`: `applied` naming
  exactly the IDs its result records turns it into a hold on them (`command: "updated"`), and the
  operator's word then attributes them, so the reservation is released in that write.
  **Correcting a provisional result.** A command completed by a reference-only match (with a
  `binding`, unproven or not) can also be corrected: `applied` naming other IDs is checked like any
  named ID (no other owner, no other request's identity, live amounts that can add up to the
  command's) and turns the command into a hold on the verified IDs (`command: "updated"`). The hold
  reserves the command's amount until the ledger records those refunds for it; the IDs the
  provisional match named are kept as `rejectedRefundIds` and never answer the hold, not even by
  identity. **Denying a command.** `not_applied` releases a pending command, or a provisional result,
  with its claim and its reference only when it is consistent with the evidence: no live refund
  (settled or still reserved) the order records carries the command's request key. The check runs
  in the guarded write, for pending and provisional commands alike, so a partial or split refund
  under the key that cannot settle the whole command still refuses the denial with 409
  `MONEY_COMMAND_CONFLICT` naming the refund. A failure carrying the key is consistent with the
  denial. A result that rests on evidence (the command's key, its own reply, an
  operator's earlier word) is not provisional and still cannot be released or renamed, with two
  exceptions (round 30): a hold the engine reopened over a saved failure that no operator named
  refunds for, and a hold whose every named refund moved no money (the operator's word named refunds
  that moved no money, and a failure of another amount would otherwise keep it reserved for good).
  Both are released under the same live-carrier check (`releasableHold`). A named refund moved no
  money when the order records it as failed or, round 31 (engine important 4), when the order never
  recorded it and its own provider read, made by the `not_applied` call itself, answers that it does
  not exist, refuses it as another order's refund, or reports no money (a typo, another charge's
  refund, Moyasar's `<paymentId>:refund` named for a request that failed under its attempt ID). Round
  32 (adapter important 1): "does not exist" is the adapter's typed signal
  (`PaymentProviderError.notFound`, `refundNotFound`, found on the `cause` chain by
  `isRefundNotFound`), never an HTTP status: Tap answers an unknown refund ID with 400 and 9997 or
  1160, and a 404 from Moyasar's `fetchRefund` is about the invoice (adapter nit 1). Reconciliation
  reads the same signal for a complete read of a refund. Round 32 (engine nit 2): an answer under
  another operation or refund ID that shows live money is no proof (`refundReadShowsNoMoney`). This
  exit was chosen over letting the key fallback settle such a hold as failed on its own: it stays an
  operator's explicit, audited decision (the released record keeps the unread IDs and the actor,
  `unshownRefundIds` and `actor`, round 32 engine nit 1, and a log line names them), it rests on a
  read made for the decision rather than on stored read history, and it covers adapters that never
  answer "not found" (Moyasar answers an unrefunded `<paymentId>:refund` with no money). A read of 0
  is no evidence of absence for a request that may still be landing (residual n3): the release stays
  the operator's word, and a refund that lands later is booked once with no command. The automatic path
  still never overrides an ID the operator named. At most `MAX_HELD_REFUND_READS` such reads; a read
  that fails or shows money keeps the hold. The capture floor counts these holds as releasable only
  while every named refund is recorded failed (round 31, engine nit 1).
  **Refund ownership (round 29, engine blockers 3 to 5).** A native refund has at most one owner,
  and the engine assigns one only on the provider's confirmed word: the one confirmed key among
  the refund's reports (`confirmedOwnerKey`), a `found` lookup or a direct reply. Every other
  assignment is an operator's, made in one model:
  - Naming (`applied` with `refundId`/`refundIds`) assigns refunds whose records state no other
    request. A named refund on which a read confirmed another request's key is an ownership decision
    too: it is recorded in the same write and the response lists `overruledKeys`.
  - Disowning (`not_applied` with `disownRefundIds`) releases a command tied only by observed keys;
    it must name every observed-only carrier and never touches a confirmed one.
  - `POST /gcc-payments/admin/orders/:providerOrderId/resolve-refund-owner` with
    `{ refundIds, commandId | null, reason }` (`authClient.gccPayments.admin.resolveRefundOwner`)
    records an explicit decision for competing confirmed owners, or for a confirmed key the operator
    verified is wrong: the refunds belong to that command, or to none. Each recorded refund entry
    keeps the decision (`RefundEntry.owner`), which outranks every report and attribution on every
    claim (`ownersOf`, `foreign`, `carriesKey`, `observesKey`, `keyTie`, `failureProves`): only the
    owner takes the refunds (a pending owner whose amount they carry completes in the same write),
    and every other claim stops counting them as carriers, so a losing command can be released once
    its other carriers are checked. Refused with 409 for an unrecorded refund, a released command, or a
    refund another command's verified result or hold names (that command is changed first); 404 for
    an unknown command. Audited in `Ledger.refundOwnership` (the admin order's `refundOwnership`:
    actor, time, refunds, command, overruled confirmed keys, reason) and logged.
  - Settlement checks the combined confirmed keys (`competingConfirmedKey`) of the stored receipt,
    the incoming answer and the order it attached, on a pending command's settlement and on an
    operator hold's recovery alike. A receipt that another request's confirmed key also claims is
    recorded under its native ID and completes nothing; when the answer is this request's own (its
    reply, or a lookup that proves it), the request's key is recorded as confirmed beside the other
    key (`contestedFacts`), so the receipt stays a confirmed carrier of both until an operator
    decides. A direct reply naming a receipt that another command's result or hold already owns
    records its key the same way (round 30, engine nit 2), so `not_applied` cannot deny it unnoticed.
  - A released record keeps the refunds its operator disowned with the command's request key
    (`ReleasedCommand.disownedRefundIds`, `requestKey`). A later command with the same deterministic
    key never takes them automatically (`disownedFor`), even when a read later confirms the key on
    one: they were known before its dispatch as other refunds. The operator names one (the provider
    deduplicated the reissue onto it) or decides it belongs to no command; new native IDs stay
    eligible.
  - A decision for a command proves a failure recorded under the refund is the command's
    (`failureProves`, round 30), and every refund carrying a claim's key that was assigned to its
    command, failed parts included, settles it like a named split once the parts carry it
    (`matchClaim`, `splitCarries`; round 30, engine nit 1), however many calls the assignment took.
    A decision for a command saved as failed takes the request key of its target (round 31, engine
    important 2), so it counts for that command's claims. A decision is refused (409, with the
    `commandId`) while the command's own dispatch may be in flight, for a pending winner, a provisional
    one, and a result a read saved during the dispatch alike (round 30, engine important 3; round 31,
    engine important 1).
  - **A failure contradicted by a paid part (round 30, engine important 2).** A refund command saved
    as failed keeps its target (`CompletedCommand.failedTarget`: reference, amount, request key), and
    so does one saved at its live parts below its amount (round 31). When a later write records a live
    refund carrying that confirmed key, which no other command owns and the result does not name, the
    command is reopened as a hold on the target (`OperatorHold.reopened`), its result says `pending`
    at the command's amount and its amount is reserved again, so the result follows the books whatever
    order the receipts arrived in. A result a merchant reference alone bound (P-B) is checked by the
    binding first (round 31, engine nit 4), so the command's own key can still supersede it. A late
    reply or lookup answer never refreshes a hold's result (round 31, engine important 1). It binds automatically when the live carriers add up, or an operator names
    or assigns the parts, decides the live part belongs to no command (it settles failed again), or
    releases it with `not_applied` once no live carrier remains. Freezing for an operator was
    preferred to settling the reopened command at its live parts automatically: the live parts alone
    do not say what the failed part asked to move, and an ordinary single failure with no live
    carrier still settles on its own.
  The capture floor keeps counting a claim pinned by a confirmed carrier as fixed
  (`fixedClaimedRefundMinor`), and a claim with more observed carriers than one call can disown, so
  the capture scope never advertises a release the endpoints cannot express.
  **A partial settlement the provider treats as final.** A refund that succeeded for part of what it
  asked keeps the rest reserved (P2). When the provider considers the partial settlement final and
  will never report the rest as failed, an operator who verified the settled amount on the
  dashboard calls `POST /gcc-payments/admin/orders/:providerOrderId/resolve-refund` with
  `{ refundId, settledAmount }` (`authClient.gccPayments.admin.resolveRefund`). Admin order reads
  list the candidates in `openRefunds` (`refundId`, `state`, `requestedMinor`, `settledMinor`,
  `reservedMinor`), whether or not a command made the refund. The decision is recorded on the
  refund's ledger entry (`finalSettled`), and the rest is released only while a recorded success
  reports exactly that amount: time never releases it (P1), a provider report of more money still
  books it, and a different settlement keeps the rest reserved. The release happens in whichever
  write first holds both facts: the decision's own write, which re-derives the order, when the
  success is already recorded, otherwise the follow-up read or a later one. Input is checked before
  state: a negative amount, 0 outside the two round-19 exits below, or an amount not less than what
  the refund asked for, is `INVALID_AMOUNT` (400), a wrong currency is
  `CURRENCY_NOT_SUPPORTED_BY_PROVIDER`, and a refund neither the ledger nor a standing block knows is
  `REFUND_NOT_FOUND`. Round 19 (engine blocker 3) scopes every decision to the request it covered
  (since round 20 the refund's money state holds it: `RefundMoney.decision { settledMinor,
  coveredMinor, basis, generation }`): the release is at most the covered claim minus the decided
  amount, so a later, larger request keeps its uncovered part reserved. Every decision is audited in `Ledger.refundDecisions` (`id`, `actor`, `decidedAt`,
  `refundId`, `settledMinor`, `requestedMinor`, `basis`, `dispute`, `previousSettledMinor`), shown as
  `order.refundDecisions`, and the response carries its `basis` (`partial`, `dispute`, `omitted`).
  Two more decisions exist (round 19, engine important 2 and residual r5):
  *a disputed refund* (`basis: "dispute"`): with the dispute's `generation` (`disputeGeneration` is
  the earlier name, still accepted; since round 21 `409 DECISION_STALE` with the current `scope`
  without it or for a generation that no longer stands), any amount from the floor (the success settled before the
  dispute; 409 below it: booked money is never retracted) to the claim (400 above it), so 0 only when
  nothing was settled before; the decided amount becomes the floor at once, on the operator's word
  (residual s1), the rest of the claim is released, its contested failures are ignored, and a success
  above the claim is new evidence, booked; and *a pending reservation a complete read no longer
  shows* (`basis: "omitted"`): the operator states that it settled the floor (0 for an open refund
  with nothing settled), accepted only while the omission the read recorded still matches the
  refund's claim and generation (400 otherwise), which releases only the claim that read confirmed
  missing (`omittedClaimMinor`). A refund only a
  block knows is decided against the refund the block's evidence describes; the decision is held on
  the block and carried onto the ledger entry by the write that clears it (P8, round 11 I5). Then
  the state: a refund that reserves nothing and holds no dispute or omission (since round 21: a closed
  refund, a decided one included) is `NOTHING_TO_RESOLVE` (409), and an
  amount below what the provider already reported settled is `MONEY_COMMAND_CONFLICT`; repeating
  the decision answers `refund: "unchanged"`, unless the recorded success already passed it, which
  is `MONEY_COMMAND_CONFLICT` too (a success only grows, so the decision can never release anything
  again). A different amount is a conflict, except when the recorded success no longer matches the
  recorded decision, which then releases nothing: the operator may record a corrected amount
  (`refund: "corrected"`, `previousSettledAmountMinor`). After newer provider money (the success
  grew past the decision) the correction must be no smaller than that success. After a decision
  entered too high (the provider settled less and treats it as final; round 10, I7) the correction
  must be exactly the recorded success, the only amount evidence backs; this also repairs a
  decision that never released anything. The ledger keeps the earlier amounts in
  `supersededFinalSettled` for audit, and the rest stays reserved until a success reports exactly
  the corrected amount. The response reports `releasedAmountMinor`, what the committed order
  released for the refund when the call answers (0 until a recorded success matches), and
  `pendingReleaseAmountMinor`, what the decision can still release once a read reports exactly the
  stated amount: derived from the refund as the follow-up read left it, never more than the refund
  still reserves, and 0 once the decision can no longer fire (a newer decision replaced it, or the
  recorded success, including one the follow-up read just recorded, passed it; round 10, I8). When
  the remainder was what kept a discrepancy standing, the next read that verifies the block's
  evidence clears it (P8).
  Neither outcome moves money: every resolution, a repeated one included, is followed by a provider
  read and, for a refund hold, a `findRefund` lookup; a failed or lagging read leaves the hold and
  the schedule in place. Repeating a resolution answers `command: "unchanged"` from the recorded
  one, and never acts on a newer command that reuses the reference. Contradicting a resolution, or
  resolving while a dispatch may still be in flight, is `MONEY_COMMAND_CONFLICT`. That includes a
  command a reference-only match completed while its own request was still being sent: the
  provisional completion keeps the dispatch's token, lease and reservation time, the sending worker
  keeps renewing the lease, and no decision on it (a denial, a confirmation or a correction, any of
  which would withdraw its reservation) is taken until the lease and the in-flight grace have
  passed (round 10, I6). The command's own reply, or other evidence, drops them. Round 31 (engine
  important 1): any read that completes a refund command while its dispatch may be active keeps the
  same fields (a result saved as failed, and the hold it may reopen into), so `resolve-command` and
  `resolve-refund-owner` wait the same way. An unknown ID is
  `MONEY_COMMAND_NOT_FOUND`. Every journal entry carries its `id` from the moment it is reserved; a
  journal entry without one is refused as invalid stored data. Resolution exists for commands
  only, apart from the final-settlement resolution above. A refund record the provider created
  without any request identity (a dashboard refund) that stays `pending` or `unknown` with nothing
  settled has no operator exit: nothing ties an operator's word to that native operation's failure,
  so only provider evidence settles it, and the operator escalates to the provider.
- **P7. Every verified fact is recorded, whoever can use it.** A provider's reply to a command is
  recorded even when the command can no longer take it: another worker took over the dispatch, the
  command was completed or released meanwhile, or the operation belongs to another command (P5).
  The money lands in the ledger; only the attribution waits. A command another worker completed
  first replays a result refreshed from the ledger (success over failure, the larger amount; round
  31: a result naming failed parts keeps the split's meaning, the live parts' sum, and a hold's result
  is never refreshed). A retry of a completed command replays the saved result as it is. A
  first dispatch the provider refused re-derives the order in the write that frees the reference,
  so a void's held-back rest books at once, and owed callbacks are delivered. A verified direct
  reply is a fact on its own, recorded whatever happens to the read after it: a void reply that
  reports the payment voided and names the reversal (with any amount one the payment can hold)
  completes the command in a write that needs no further read, and the follow-up read only adds
  what else the provider reports, so a timeout on it (Moyasar's invoice read) loses nothing. A
  refund reply is recorded from the reply itself in the same way; v1 sends no capture command. An
  admin void or cancel that finds the provider in an unexpected state records the provider read it
  made before answering 409. A webhook whose named refund read failed applies everything else it verified
  before it fails the delivery for a retry.
- **P8. Money that does not add up blocks new money movement.**
  *Entry.* A provider read reporting more money than the payment can hold (refunds beyond the
  capture, a capture above the amount, totals that contradict the operations, money without
  operation IDs) is not recorded, and neither is an adapter read that throws a typed discrepancy
  (`PaymentProviderError` with `discrepancy: true`, for a normalizer that rejects such money before
  the engine sees it; an ordinary transport or parsing error stays a retryable failure). Either
  leaves a block on the order (`PROVIDER_DISCREPANCY`, with the reason). A typed discrepancy can
  name the native operations that make up its money (`PaymentProviderError.refundIds` and
  `voidIds`), and carry the money its rejected observation established
  (`PaymentProviderError.evidence`: every owned refund or void with live money, siblings of the
  trigger included, each with its source, `detail` for the refund's own record and `list` for a
  list row or embedded entry). Both travel through `rejectedBeforeDispatch`. A reconciliation whose
  `fetchOrder` throws one adds those IDs to the block, so a later pass must verify each one before
  the block can clear, and joins that money into `refundEvidence` exactly as it joins the operations
  of a snapshot it rejected itself (`typedEvidence` runs the same `observationEvidence` rule): the
  later read must account for it (round 11 adapter review, blockers 1 and 2). A complete snapshot
  that later omits such a refund does not clear it, and a later read reporting less money than the
  error's `detail` evidence for the same success does not cover it. Every block the engine records
  adds the IDs and money of the typed error behind it, so the same holds wherever typed money evidence
  appears: a refund's own read, a refund identity lookup during command recovery (the block is
  persisted before any re-send claim), a refund preflight the adapter wraps as rejected before
  dispatch (`rejectedBeforeDispatch` keeps the flag and the IDs; the command is still released as a
  refused first dispatch, since nothing was sent), a refund or void reply, and the read that
  verifies a void or cancel. A verified refund outcome the stored money cannot take (a reply or an
  identity lookup whose settlement write the engine rejects, for example against a stale local
  reservation of a refund that has since failed) also raises a block, with that outcome's native
  IDs and money as evidence: the command stays pending with its reservation, and the request answers
  409 `PROVIDER_DISCREPANCY` with its `commandId`, never 500 (round 10, I1). Every raise mints a
  new `generation` and adds the native IDs the rejected observation needs explained: `refundIds`,
  every refund that reported live money in it, from the snapshot, a refund's own read, a command's
  reply or a lookup, plus every refund whose own read threw the discrepancy in the same pass (even
  when the aggregate write threw first); and `voidIds`, every void it reported. For each refund that
  showed live money it also keeps that money (`refundEvidence`: state and amount, separately for the
  refund's own record, `fetchRefund` or a reply, and for a list entry or identity lookup), the
  strongest report of each source. A raise on top of a standing block takes the union of the IDs
  and the stronger evidence per source. Failures are left out: forgetting one keeps money reserved,
  never releases it, and operations the ledger already recorded stay there whatever a later read
  omits. `observedAt` is the time of the latest raise, for display only.
  *Persistence is best effort.* The block is its own version-guarded write beside the rejected one,
  retried on conflict. If it still fails (three exhausted version conflicts, a database error), only
  the error log is guaranteed: the rejected money write committed nothing, so balances stay as last
  accepted, and the next read that sees the inconsistency raises the block again. Until then a read
  whose list lags can be accepted without a block.
  *What it blocks.* Every refund or void dispatch that may be effective: a new refund or void (its
  reserving check), and the guarded dispatch claim of every refund or void re-send, which reads the
  block in the same write before the in-flight grace. A command a block keeps unresolved answers
  409 `PROVIDER_DISCREPANCY` with its `commandId`, whatever else also keeps it open (a refund retry
  inside the grace, a void or cancel whose verifying read lags, a re-send claim). A refused first
  dispatch released its command, so its 409 carries no `commandId`. Cancels (an unpaid checkout
  moves no captured money), reads, recoveries of commands already sent from evidence, operator
  resolutions and callback delivery continue, and the order stays due.
  *What clears it.* No clock decides. A reconciliation plans its reads from the row it loaded: every
  refund the block on that row requires is read on its own. Its write clears the block only when
  (a) the plan was built from a row that already carried the block's generation, (b) the pass
  covered every required ID, no refund a trigger named failed, no read threw a discrepancy, the
  adapter did not mark the snapshot incomplete, and the snapshot is the pass's own read, and (c)
  the guarded write still finds the generation the read planned against. Coverage is judged in
  that write, against the row it commits: its capture (for the cap below), its kept requests, and
  the operator decisions the block holds, so a decision corrected after the pass planned is the one
  the clearing write carries (round 12, B7). A void is covered by a
  complete snapshot that lists it with at least the amount the block kept for it (round 11, I6). A
  refund is covered by the provider's own record of it in this pass: its `fetchRefund` (on a provider that cannot read refunds individually, its entry in a
  complete snapshot). An identity lookup (`findRefund`) never covers a required refund: it may answer
  from the same lagging collection, so a lookup that finds the ID beside a `fetchRefund` that
  returned 404 leaves the block (round 10, N2). The covering read must also account for the money
  the block kept for that refund, because the same ID answering is not an outcome (an older version
  of the record can answer `unknown` with nothing in it, round 10, B1). A read of `unknown` or
  `pending` with no money covers nothing. What the block keeps is joined per refund and per source
  (its own record, or a list entry or lookup) exactly as the ledger joins reports: the largest
  success and the largest open request are kept independently, so a partial success seen by a
  later rejected read never erases the larger request an earlier one saw (round 11, B3). A
  refund's money never regresses: a kept success is covered only by a success of at least its
  amount; kept open money by live money of at least its amount, by a smaller success, or by a
  failure. The success it must reach is capped at the refund's capacity in that pass (round 12,
  live findings F9-1 and F72P): the capture the clearing write books, less only the spending other
  refunds have established (round 13, B5): each other refund's settled success, the largest of what
  the ledger books, its own read in this pass and the pass's complete snapshot show. *Round 17:*
  the capture and that spending are computed from the money this very write commits, against the
  row in the guarded update: the row's ledger with every capture and refund fact of the write,
  whichever read of the pass reported it (the order read, an order a refund read or a lookup
  returned). A capture only a refund read's order shows therefore raises the requirement it caps,
  and only a refund's own read still covers its ID. A pending or
  unknown request is not established spending and does not lower it, and neither does a reversal:
  the reducer clamps a void to the money refunds left, so a void never takes capacity from a refund.
  A rejected read can report a success no consistent read can
  repeat (a list entry above the capture); without the cap that block could never clear. The cap is
  sound only because it applies to a pass that is complete, whose write the reducer accepts (so its
  refunds fit beside the capture), and whose capture is current: then the refund's real amount is
  at most its capacity, and a read of at least that cannot under-book it. Other refunds the pass
  did not read count as nothing, which only raises the capacity. It does not turn a weaker read into
  coverage: a read below the capacity (a Moyasar refund whose own record answers `unknown` with 0
  after a list showed money, or a success smaller than what the capture leaves) keeps the block,
  for the operator exit below. The clearing write records the largest kept request beside the covering read, so the
  ledger's own rules decide what the read releases, exactly as if the rejected observations had been
  accepted (P2, P6): a smaller success leaves the rest reserved, and a failure releases the request
  only when one report suffices, that is 0, the whole request, or the rest after a success (round
  11, I3). The list-only exception: a definitive failure from the refund's own record covers a
  success kept from a list entry or lookup only, since the refund's own record outranks a list
  and a list can show a stale or wrong entry, and only when that failure reports 0 or the whole
  request, the amount check the ledger applies to any failure. On a provider without individual
  refund reads the substitute is the refund's entry in another complete snapshot, so how much the
  exception proves depends on that provider's contract. A success the refund's own record reported
  is not covered by a later failure: the provider contradicts its own record, and the block stays
  for support. A refund the block requires without money (its read threw, or a typed error named
  it) is covered by any read that carries money evidence: a failure, or live money. A typed adapter
  error (`PaymentProviderError.discrepancy`) also carries the money its rejected observation read
  (`evidence`, each operation with its source), which joins the block like a rejected snapshot's
  operations. When one pass meets several typed errors (refund detail reads, an identity lookup) and
  its aggregate write is rejected too, the block takes the union of every error's IDs and money,
  whichever write throws first (round 11, I2). A clean pass
  that meets a generation it did not plan for (a row loaded before the block, or a newer raise in
  between) leaves the block and plans once more from the stored row. A snapshot a caller fetched
  (`ReconcileOptions.remote`) is applied but never clears a block, and command replies and
  re-derivations never do. A required refund whose read keeps failing keeps the block, and so does
  a refund the provider no longer acknowledges: a lagging read cannot be told from a corrected one,
  so only an individual read that answers clears it, and the order stays due. *The operator exit
  (round 12).* `POST /gcc-payments/admin/orders/:providerOrderId/resolve-discrepancy` with
  `{ generation, reason }` (`admin.resolveDiscrepancy`) waives one condition and no other: the
  money coverage. It runs a fresh reconciliation carrying `ReconcileOptions.resolveDiscrepancy`;
  inside the guarded write, against the row it commits, the pass is judged (`passVerdict`: IDs it
  could not read, refunds and voids read below the kept money) and the block is lifted only if the
  pass is complete or bounded (below), planned against the generation the operator named, still
  standing in that write, and read every required refund and void. *Rounds 15 and 17:* no read in
  the pass may report a gap: the primary read, the orders the refund reads returned, and the orders
  the pass's own lookups observed all count (a lookup's or refund read's routine `"scope"` does not,
  once the primary read is complete). A pass whose every shortfall is a `"limit"` (more history than
  one read covers, such as a Tap charge with more than 1,000 refunds, in the primary read or in an
  order a refund read returned) is bounded: the operator may lift on it, and the audit records every
  bound as `partialRead`, so the lift shows it was made on partial reads. An ordinary clearing pass
  still needs every read complete. One set of observations decides proof, the lift, the audit and
  the re-send, and a pass that plans again from the stored row carries its first plan's reads into
  that judgement (round 17). The write books what the read shows, plus the
  block's kept open requests and held decisions (as a covering clear would), so it releases no
  reservation, command or refund. It waives the block's unexplained holds too (*Unexplained money*
  below), auditing each. Operator decisions take precedence over disputed evidence (round 13, B6):
  a `resolve-refund` decision the block holds applies in the lifting write even when a rejected
  read claimed a larger success for that refund, so the decision's exact-match rule decides what the
  rest releases; the decision's veto ("the provider already reported more") reads only the money
  the ledger booked, never the block's disputed evidence. It appends an audit entry to the ledger
  (`discrepancyResolutions`: an `id`, the generation, the block's reason, the operator's, the
  admin's user ID as `actor`, the time, `covered` when the pass covered everything, every refund or
  void that read below its kept money, kept against read, the refunds met only through the capacity
  cap with that capacity (`capped`), and per unexplained hold the required and counted money).
  Outcomes, one code each (round 13, I5, I6): the caller whose write landed answers 200 with
  `outcome: "lifted"` (it waived something) or `"covered"` (the pass covered everything: an
  ordinary clear, labelled as one); a caller that finds another caller's resolution of the same
  generation answers 409 `DISCREPANCY_CHANGED`, and the log names the stored actor and reason; a
  generation that is not the standing one, before or after the read, is 409
  `DISCREPANCY_CHANGED`, and the pass does not plan again against the newer block; no block is 404
  `DISCREPANCY_NOT_FOUND`, which is also the answer when an ordinary reconciliation cleared the block
  while the call read, and on a retry after a lost response (the audit shows whether the lift
  landed); a pass that reports a gap or whose order read is incomplete for any reason but a limit,
  misses a required ID, or throws a discrepancy (which raises a new block) is 409
  `DISCREPANCY_UNRESOLVED`; a provider read failure is 502 `RECONCILE_FAILED`. It is not a force-clear: a required refund that answers 404 for good, or
  whose read keeps failing, still cannot be lifted, because then nothing shows what the provider
  holds. What the operator vouches for is only the amount: the provider's support confirmed that
  the kept money was wrong. If it was right, the order counts less refunded than the provider did
  until a read reports it, and the order's refundable balance is that much too high meanwhile; the
  audit names each shortfall. The merchant support steps are in the README (*A block that
  persists*). Command recovery applies the same snapshot checks before it
  treats a snapshot as evidence. A partial success the
  provider considers final can keep the money above the capture (its rest stays reserved beside a
  later success): the operator resolves it with `resolve-refund` (P6). That includes a refund only
  the block knows, whose clearing write keeps failing because its kept request cannot fit beside the
  provider's later money (round 11, I5): the decision is checked against the refund the block's
  evidence describes (the same rules as for a recorded refund), held on the block and audited, and
  the write that clears the block carries it onto the refund's ledger entry. There the exact-match
  rule applies: the rest is released only if that write records a success of exactly the decided
  amount, so a wrong decision releases nothing and can be corrected like a recorded one. A refund
  the ledger records while the block also keeps money for it is judged against the two joined, as
  a clearing write would book them: the larger request and the larger success (round 12, I1). The
  decision then stays on the ledger entry, where the exact-match rule reads it.
  *Incomplete snapshots.* An adapter that knows a snapshot may be missing operations (a refund list
  that failed or stopped at a cap, an entry it withheld) sets `PaymentOrderState.incomplete` to a
  reason. Its operations are recorded as usual, its totals may exceed what it lists (never the
  reverse), and it never clears a block, never covers a required ID and never shows that a refund
  is absent. Admin reads return the reason on `remote.incomplete`; buyer reads omit it. *Round 15:*
  the adapter also says what kind of incompleteness it is (`PaymentOrderState.incompleteKind`,
  `PaymentIncompleteKind`), and the strongest of several reasons wins:
  - `"gap"`: money may be missing for an unknown reason (a page or read failed, the list changed
    while it was read, a withheld entry, a summary above what the read identifies). It blocks a
    refund re-send and an operator lift.
  - `"limit"`: the read stopped at a documented bound (Tap reads at most 20 list pages, 1,000
    refunds). The operator may lift on it, audited as `partialRead`; nothing else treats it as
    complete. *Round 16:* it never clears a block by proof, never ends discovery, and defers an
    unattended refund re-send like a gap. A summary above what a read cut at the bound identifies
    is a `"limit"`, kept only when a second read of the first page confirms the head; a moved head
    or a failed second read is a gap, and so is a second read with other rows, another length or
    other pagination than the first (round 17). There is no resume cursor: reading again from the
    head cannot promise to discover an older refund that only the list shows once it is past the
    bound, so such an order stays due for discovery (backing off to every 6 hours); lifting a block
    on it clears only the block, not discovery. The refunds past the bound are booked by ID with
    `admin.verifyRefunds` (round 17). *Round 18:* a refund the engine already knows that the
    indexes omit and that the adapter's per-pass read budget (Tap: 25 refund reads) leaves unread
    is a `"limit"` too, a documented work bound: the lift may take it and `verifyRefunds` books it.
    One whose own read failed stays a `"gap"`. Tap rotates those reads across passes, so with
    unchanged indexes every known ID is read again within ceil(n / 25) passes.
  - `"scope"`: the read covers less than the order by design (a refund search for one request, a
    checkout's create response, a Moyasar recovery that refreshed one payment). The engine confirms
    it with its own read; a lookup's scope does not stop an operator lift or a re-send once a complete
    order read verifies the balance.

  An incomplete snapshot with no `incompleteKind` counts as a gap: an adapter that names no kind
  cannot vouch that no money is missing. *Round 18:* the kinds are judged as they contribute, not
  by the strongest label. A snapshot whose reasons are of several kinds lists them all in
  `incompleteKinds` (`incompleteKind` stays the strongest, for display). A `"scope"` in the order's
  own read refuses the operator lift even beside a `"limit"`. The one exception: an order read
  bounded only by a `"limit"`, beside a refund lookup's routine `"scope"`, may be lifted, and the
  lift's `partialRead` records both. A complete order read beside a lookup's scope is unchanged.

  | Every read of the pass | Ordinary proof (clears a block, ends discovery) | Operator lift | Unattended refund re-send |
  |---|---|---|---|
  | complete | yes | yes | yes |
  | `"scope"` (the order's own read) | no | no | no |
  | `"limit"` (any read) | no | yes, audited as `partialRead` | no |
  | `"gap"` or no kind (any read) | no | no | no |

  A lookup's or refund read's routine `"scope"` stands in the way of none of the three once a fresh
  complete order read backs it (verifies the balance, for a re-send). *Rounds 16 and 17:* a pass, and
  a refund recovery, judges every read it made together (its snapshot, its lookups, the orders its
  refund reads returned, and a re-planned pass's first reads), so a gap from a recovery lookup stops
  the re-send and a bounded refund read stops ordinary proof.
  *Verifying named refunds (round 17).* `POST /gcc-payments/admin/orders/:providerOrderId/verify-refunds`
  with `{ refundIds, reason? }` (`admin.verifyRefunds`, the same admin authorization, at most 50
  items as submitted, before duplicates are removed, the adapter's `fetchRefund` required) books
  refunds the order read cannot reach: the tail past a bounded history, or a refund the list does
  not show yet. Each ID is read on its own and checked like a reconciliation's refund read (that
  refund ID, this provider order, the order's currency); one guarded fact write books every verified
  refund idempotently and appends an audit entry (`refundVerifications`: an `id`, the admin as
  `actor`, the time, the reason, and per ID `booked`, `inconclusive`, `unreadable` or `foreign`, with
  the state and amount of a booked or inconclusive one). The public answer names each refund
  `refundId`. Only booked refunds change the ledger. It never dispatches money and never clears a
  block or discovery: what it books is provider evidence for the next pass. The unattended re-send
  guard stays: a bounded pass never re-sends, whatever an operator booked. *Round 18:* the order an
  adapter returned with an answer, or attached to its refusal (Moyasar reads the invoice on both
  paths), is checked like reconciliation checks it (`checkObservation`: checkout identity, amount,
  currency) and its facts join the same guarded write, ahead of the named refunds, so a sibling
  refund is booked and a named refund is judged against a capture first seen there; an incomplete or
  unusable one records the discovery marker in that write. One whose money does not add up, and a
  typed discrepancy a named read raised, raise the block in the same write as the batch's facts, so
  no worker can clear a partial set of the evidence in between; the block requires the named ID when
  the discrepancy is attributable to it (it names that refund, or names none), never for an
  order-wide error that names other refunds (raised before the adapter could associate the caller's
  ID). A zero-money observation that is not a failure (Moyasar's unknown refund of an unsettled
  payment) is `inconclusive`, never `booked`. An adapter's identity refusal
  (`PaymentProviderError.foreign`, `identityRefusal`: a refund of another charge or invoice, or of
  another sub-merchant) is `foreign`; a transport failure or an unreadable body is `unreadable`. The
  audit is written only by a successful batch write: a batch the reducer refuses (more refunded than
  captured) answers 409, books nothing, and records its block in a write of its own, best effort; the
  409 says whether that write succeeded.
  *Disputed refunds (round 18).* An adapter that sees opposite final states among copies of one
  refund reports it `pending` at the largest credible success claimed, with
  `PaymentMoneyOperation.disputed`, and marks the snapshot a gap. The write records a dispute marker
  on the refund's ledger entry (`RefundEntry.disputed`, its claimed amount). While it stands the
  refund reads as pending at least that amount: the money stays reserved and no terminal callback is
  owed, whatever terminal reports the entry holds or receives (a refund's own read in the same pass,
  a webhook's routing read, `verify-refunds`, a report recorded before the dispute); those stay
  recorded as evidence. Since round 21 (*Freeze and decide*, below) only an operator's decision
  resolves it (`resolve-refund` naming the current generation); no read does, however complete (round
  20 also let a complete pass planned against the generation resolve it). A lift of a discrepancy
  block never resolves a dispute. When it resolves, the callbacks it owes are owed once.
  Round 19 (engine blockers 1, 2 and 6, important 1 and 4) adds three rules. *Settled money never
  goes down:* the success booked before the dispute stays settled (the floor, `RefundMoney.floorMinor`
  since round 20) and only the rest of the claim is reserved; a success first reported during the
  dispute is withheld as reserved money. *Generations:* a raise, or a claim that grows, gives the
  refund's money state a new generation (`RefundMoney.generation`), and every resolution names the
  generation it planned against. *Plan
  identity:* a clearing directive, an unshown clear, an unshown raise and an operator lift each carry
  the plan they were derived from (`refundPlan`: per refund ID, the booked state, settled amount,
  dispute generation and acknowledged amount when the pass's read started). The guarded write
  applies them only while the row still matches that plan for the refund concerned, or when the read
  positively covers the newer value: a read that started before a dispute was raised, or before a
  refund was first booked, cannot clear it or the hold it raised. A clear also needs every copy of
  the pass to agree on one terminal state; a failure seen during the dispute never releases the floor
  or a resolved claim later (the money state's views ignore it). An order attached to a refund's
  own read (`verify-refunds`, a lookup) never carries a clearing plan, so it cannot clear a dispute.
  The operator's audited exit is `resolve-refund` with the dispute's generation (above).
  *Booked but not shown (live sandbox round 11, F11-1).* The engine never retracts a booked refund:
  a read that omits it may lag, and an overstated refund only understates what may still be
  refunded. But a reconciliation's own complete read (`snapshotFacts` with the planned ledger as
  `expected`, so only refunds booked before the read started count, the ones the adapter had as its
  `knownRefunds` hint) reports what it showed of the order's refunds (a `shown` fact), and the reducer
  compares it with the settled refunds the ledger booked (`unshownRefunds`): a refund the read omits,
  or shows with less settled money (a smaller success, a failure; a booked success shown pending at
  the same amount is a lagging read), and the shortfall of the read's settled total, raise the block's
  unshown-refund hold `discrepancy.unshown { refundIds, shortfallMinor, raisedAt }` under a new
  generation, with a reason naming up to three IDs ("settled refunds booked but not shown by the
  provider"). A repeat of the same finding writes nothing. The IDs are not required reads (a phantom
  can never be read, and a required read that keeps failing would make the block unliftable). Like
  unexplained money, an ordinary clearing pass leaves the hold standing; a later complete read that
  shows every expected refund again drops it (and the block, when nothing else stands on it); the
  operator lift acknowledges the refunds it names (`RefundMoney.acknowledged` since round 20: the lift's ID
  and the settled amount it acknowledged; `resolution.unshown`), after which they are expected of no
  read at that amount and left out of the `knownRefunds` hint. Round 19 (engine important 3): a refund
  that later books more settled money than was acknowledged is expected again (and hinted again), so
  a complete read that omits it raises a new hold. The raise and the clear are judged against the
  pass's plan (above): a read planned before a refund was booked, or before it grew, neither raises
  nor clears on its account. A pass whose own write raised the hold does not plan again for it
  (Neon N2): only a hold raised by another write meanwhile makes the pass re-read. Incomplete reads,
  other paths' snapshots and a caller-supplied snapshot raise nothing. A new raise on top keeps the
  hold (`raiseDiscrepancy`). Tap's adapter side of the finding (a new list-only row, settled, pending
  or failed, is booked without its own read only when the charge embeds that ID or the engine books
  it in exactly that state and amount; the charge's refund summary only detects missing money, round
  19; a known refund Tap answers "not found" for is omitted, not a gap) is in
  `docs/providers/tap.md`.
  *Omitted pending reservations (round 19, engine important 2).* A complete read planned with a
  pending or unknown refund known that no longer lists it stamps the entry `omittedAt` (shown as
  `openRefunds[].omittedAt`); any later report of the refund removes it. It releases nothing on its
  own; it is what lets an operator record 0 settled for the reservation (`resolve-refund`, basis
  `omitted`).
  *One money state per refund (round 20, engine review).* The separate dispute, decision,
  contested-failure, omission and acknowledgement fields each path patched in part are replaced by
  one per-refund state, `RefundEntry.money` (`RefundMoney`), changed by one reducer
  (`advanceRefundMoney`, in `reduceFacts`) that every path uses: reconciliation, attached orders,
  webhooks, `verify-refunds`, `resolve-refund` and the acknowledgement of a lift. `floorMinor` is the
  money durably settled (it never decreases); `claimMinor` is the largest credible claim (at least
  the floor); `generation` changes whenever the claim grows, the floor changes or a contradiction
  appears. Every reader goes through `refundView`, which applies the state to the evidence: a
  disputed claim keeps the floor settled and reserves the rest; a resolved claim (`resolvedMinor`)
  settles the floor and releases the rest of it, while money claimed above it later stays reserved
  until its own evidence or decision. Rules:
  - *Resolution needs a complete pass* (superseded in round 21: no read resolves a dispute; only the
    operator's decision on the current generation does). Round 20 let a pass whose every read was
    complete, planned against the refund's current generation, in which every copy agreed on one
    terminal state, resolve it.
  - *Operator decisions stay in [floor, claim].* `resolve-refund` names the generation; the same
    decision for the same scope answers `unchanged` (an idempotent repeat, an `omitted` 0 included); a
    decision covering a larger claim than an earlier one extends it, audited (round 22: a `partial`
    decision is extended only by naming the larger claim's generation; repeated without one it is a
    retry and answers `unchanged`). Evidence that
    contradicts a decided floor (every copy of a complete pass saying failed) is recorded
    (`contradiction`) and raises the unshown-refund hold; the floor stays. (Round 21: a larger claim
    after a decision disputes the refund again under a new generation, and the operator decides the
    whole claim.)
  - *Omissions are bound to what the read saw.* A complete read planned with an open refund known
    that no longer shows it records `omitted { claimMinor, generation }`; `basis: "omitted"` is
    accepted only while both still match, so a claim that grew afterwards needs a fresh read. (Round
    21: only a pass complete as a whole marks it, and the decision names the omission's generation.)
  - *Acknowledgements are capped.* The unshown-refund hold stores the amount it reviewed per ID
    (`Discrepancy.unshown.amountsMinor`); the lift acknowledges at most that amount
    (`RefundMoney.acknowledged`), so money booked above it is expected of complete reads again.
  - *A lift touches only the block it names.* It acknowledges the named unshown refunds and lifts
    unexplained holds; the lift itself never resolves a dispute or an omission (the fresh read the
    lift makes is a pass like any other; since round 21 no read resolves a refund dispute).
  - *Captures have a floor and a claim too.* When copies of one payment disagree on its gross capture
    (`PaymentProviderError.captures`, Moyasar's detail versus invoice), the attached order books the
    proven amount (the smaller one every copy supports; `provenOrder`) and the block keeps the
    difference as a disputed capture (`Discrepancy.captures`: `provenMinor`, `claimedMinor`), held out
    of refundable capacity and callbacks. (Superseded in round 21: a lift never decides a capture, and
    a read clears it only when both sources agree on exactly the proven amount with no booking change;
    see *Freeze and decide*.)
  - *A foreign checkout lookup is inconclusive (blocker 9).* A request-identity lookup whose order
    the engine flags as foreign (another checkout's key) is never `found` or `absent`: no command
    settles on it.
  - *An attached order's discrepancy keeps its scope (important 2).* A discrepancy raised from an
    order attached to a refund's own read keeps order-wide scope (`orderWide`), so a mistyped refund ID
    the check happened to read never becomes a required read that keeps the operator's lift
    unreachable.
  *Freeze and decide (round 21, engine review).* Contradictory provider data is rare and always
  modeled, so no automatic path settles it: automatic paths handle only consistent evidence, and the
  first contradiction freezes the money for an operator. One transition function changes a refund's
  money state (`transitionRefund` in `money-state.ts`: every write applies it to every refund entry
  once its reports are recorded, and `decideRefund` applies the operator's decision through it); a
  capture's goes through `bookCapture` (every captured fact) and `decideCaptureState`
  (`resolve-capture`).
  - *What contradicts.* `contradictsEvidence` judges only what changed in the write: opposite final
    states on any path (copies inside one write, one read, or one write after another); a failure
    that does not account for the claim (consistent only at 0, at the whole claim with nothing
    settled, or at exactly the positive unsettled rest after a partial success); a success above an
    operator's decided floor, or a claim above the claim a decision covered. An adapter's `disputed`
    mark disputes too, and after a decision only when its claim is above the covered claim
    (`markedAgain`).
  - *A frozen refund.* The floor stays (what it booked before the dispute, or what a decision set),
    the rest of the largest claim stays reserved (claim − max(floor, resolved)), no terminal callback
    is owed, and the block refuses new refunds and voids. A read may only raise the claim, under a
    new generation; it never releases money, raises the floor or ends the dispute.
  - *Only the operator decides.* `resolve-refund` with the current `generation`, any amount from the
    floor to the claim: the floor becomes that amount, the rest of the covered claim is released, the
    terminal callback is owed. A stale or missing generation is `409 DECISION_STALE` with the current
    scope (`refundId`, `basis`, `generation`, `settledBeforeMinor`, `claimedMinor`, `decidable`); a
    retry of the same amount on the same generation is `unchanged`, another amount
    `MONEY_COMMAND_CONFLICT`; a closed refund (decided, or settled with nothing reserved) is
    `NOTHING_TO_RESOLVE`; the basis answered is the branch taken (`dispute`, `omitted`, `partial`).
  - *Omissions only from whole passes.* `omittedAt` is marked only by a pass complete as a whole:
    complete, and every refund read it planned answered (a provider's "no such refund" counts as an
    answer). Its decision names the omission's generation.
  - *Captures: book the proven amount, block the rest.* A capture conflict books the proven amount
    (or keeps a larger booking made before the dispute) and the block holds `Discrepancy.captures {
    provenMinor, claimedMinor, generation }`; refundable capacity and capture callbacks use the
    booking. While the block disputes a capture, `bookCapture` caps every captured fact at
    max(proven, booked), whatever plan the read carried. The engine passes the disputed IDs to
    `fetchOrder` (`ProviderContext.disputedCaptures`); a pass verdict covers a capture only when a
    complete pass reports it in `corroboratedCaptures` at exactly the proven amount and the order
    books exactly that. Anything else is the operator's: `resolve-capture` (`decideCapture`) with the
    generation and a gross capture in [proven, claimed] books exactly that amount, appends to
    `Ledger.captureDecisions` (shown as `order.captureDecisions`), and, below the previous booking,
    marks the decision and the owed capture callback `correction: true` (a negative change). A report
    above a decided capture's covered claim disputes it again. A lift never decides a capture.
  - *Lifts keep what they did not review (blocker 11).* An unshown-refund lift acknowledges at most
    what the hold reviewed; money booked above it lands on a fresh hold under a new block generation
    in the same write.
  The seeded model test (`tests/payments/round20-fixer.test.ts`, round 21) drives 4,000 random
  sequences of 14 steps (reads with and without gaps, opposite and inconsistent finals, operator
  decisions with current and stale generations, lifts, omissions, acknowledgements, capture disputes,
  agreeing reads, capture decisions and corrections) through the engine's write paths and checks
  after every step: each refund's floor and settled money never decrease and are equal; while
  disputed, reserved money is exactly claim − floor, the floor never moves and the claim only grows;
  a dispute ends only by the operator's decision on its current generation; an omission is marked
  only by a pass complete as a whole; a disputed capture is never booked higher and clears only on
  agreement at the proven amount with no booking change, or by a decision; the order's refunded total
  and the latest callback totals equal the sum of the floors; refundable capacity never exceeds the
  booked capture less floors and reservations. `tests/payments/round21-model.test.ts` replays the
  reviewer's four families (stale refund plan, contested failure after a decision, verification with
  an opposite attachment, stale capture plan) over 96 seeds each.
  *Round 22 (engine review: captures get the refund's money-state shape).* Each capture ID now moves
  through one transition, `transitionCapture` in `money-state.ts`, over the entry (`CaptureEntry`:
  booked amount, `revision`, `decision`, `confirmation`, callback counters) and the block's range
  (`Discrepancy.captures[id]`: proven, claim, generation). Its events are `report` (a captured fact),
  `conflict` (a typed capture conflict, `raiseDiscrepancy`), `confirm`, `lower`, `reopen` and
  `decide`; `bookCapture` and `decideCaptureState` call it.
  - *Plan revisions (blocker 2).* A capture's `revision` moves on every change to its dispute state.
    Every read records the revisions it planned against (`FactsPlan.capturePlan`, `capturePlanOf`);
    at commit, captured facts and typed conflicts collected under an older revision than the row's are
    dropped (`withoutStaleCaptures`, `raiseDiscrepancy`) and logged, so the next read replans. A slow
    read can never undo a decision or a confirmation.
  - *Confirmation (blockers 8 and 9).* A capture clears on its own only in a pass complete as a whole
    (no bound, no gap, every planned refund read answered), whose snapshot lists it corroborated at
    exactly the proven amount, whose write books exactly that, and in which every accepted
    observation of the capture (the snapshot, every order a refund read or lookup returned:
    `PassCoverage.observedCaptures`) reports exactly that. The confirmation is persisted on the entry
    with its revision (`CaptureEntry.confirmation`). A bounded pass or a lift never clears a capture.
  - *Widen and lower (blocker 7).* A larger credible report widens the claim under a new generation
    and keeps the booking (max(proven, booked)); both sources of a complete pass, and every
    observation of it, agreeing on less than the proven amount move the proven amount down
    (`ReduceOptions.loweredCaptures`), also under a new generation.
  - *Decisions (blocker 6, important 2, Neon important 1).* `0` is a valid decision. The decidable
    range starts at the larger of the proven amount and the refund floor (`captureRefundFloor`: the
    order's booked refunds plus refund reservations, less every other capture's booking); when it is
    above the claim the range is `null` with `shortfallMinor`, and a decision answers
    `409 CAPTURE_BELOW_REFUNDS` with the scope. A typed conflict is bound to its read's revision, and
    reopens a decided capture only when it is material: outside [reviewed, covered] (the copies the
    operator reviewed never reopen it). The operator decisions (`resolve-command`, `resolve-refund`,
    `resolve-capture`) map a balance-invariant failure (`isBalanceFailure`) to
    `409 BALANCE_INVARIANT`, changing nothing.
  - *Unattached conflicts (important 6).* A typed conflict whose error carries no order books the
    proven amount atomically with the block (since round 23 on every path, `commitTypedBlock`), and the admin view shows the real
    booking (`bookedMinor` is the entry's booking, or 0).
  - *Callback IDs (blocker 3).* After a correction, every later capture movement carries its number
    from the capture's sequence (`…:moved:<n>`; corrections `…:corrected:<n>`), so a capture that
    returns to an earlier total is a new ID. `appendCallbacks` fails the write when an ID would name a
    second, different event, instead of dropping it.
  Refunds: an exact retry of a partial decision (no generation) answers `unchanged` and never extends;
  extending to a larger claim names the refund's current money generation, or the block's for a
  decision held on the block (blocker 1). The capacity cap counts only what the write's own reducer
  books (`committedMoney` runs `reduceFacts`; `refundCapacity` reads only `PassCoverage.booked`), so a
  sibling the write freezes counts as its floor, never as a read's raw success (blocker 4).
  Unusable observations count against whole-pass completeness (blocker 5); a decision consumes the
  evidence it reviewed (important 1); `openRefunds` lists every standing dispute or omission, also one
  that reserves nothing (important 7); money commands return the post-transition state (important 8)
  and, after applying an attachment, reload the command and return its saved result when it completed
  (important 4 and 5). `tests/payments/round22-model.test.ts` adds seeded families for capture plans
  racing stale reads, claim widening, zero decisions, callback-ID histories (after every step the
  deduplicated capture callback deltas sum to the booked capture), partial-decision retries after
  growth, refunds Moyasar learns during capture-dispute payment reads, and void replies carrying
  captures.
  *Round 23 (engine review: one guarded commit).* Every write that consumes provider evidence goes
  through one function, `commitEvidence` (`plugins/commit.ts`): a reconciliation's write
  (`applyOrderFacts`), an attached order (`applyObservedOrder`, `observedPatch`, `factsPatch`), a
  failed read's attachment, a named refund verification, a money command's reply, recovery and
  lookup, and the block a typed provider error raises (`commitTypedBlock`, on the read, command,
  verification and checkout paths). Its inputs are the plan captured from the row before the provider
  I/O (`EvidencePlan`: each capture's revision), the facts with the block they raise, and whether
  every read was whole. On every attempt of the guarded write it:
  1. drops captured facts and typed capture conflicts read under an older capture revision, counting
     a capture's own revision even when the block's generation did not change (blockers 3 to 5);
  2. lets a write confirm (`coveredCaptures`) or lower (`loweredCaptures`) a capture only when the
     evidence was whole across every pass of the call, and only for captures still at their planned
     revision. A rejected attachment, a scheduled read unread or failed, an unusable observation or a
     raised discovery marker disqualifies the call, and the reason carries across replans
     (`PassReads.disqualified`; blockers 6 and 8);
  3. books a typed block's in-currency proven captures in the same write (important 10);
  4. reduces through `reduceFacts`, so refunds move only through `transitionRefund` and captures only
     through `transitionCapture`.
  A refund command whose reply throws after its attachment completed the command answers the saved
  result (important 11). The plan never drops refund facts: they only join, and a contradiction
  freezes the refund. Also in round 23:
  - The capture refund floor counts every refund reservation (`refundReservedMinor`: refunded,
    pending, claimed, and held unexplained refunds; blocker 1).
  - A partial decision's extension token is bound to the effective claim (`partialExtensionToken`):
    the refund's money generation, or `<generation>@<claimMinor>` when only the block's evidence
    raises the claim. The decision stores the token it reviewed (`RefundOperatorDecision.scope`). A
    replay with that token answers `unchanged`; a grown claim answers 409 with the new scope
    (blocker 2).
  - An explicit zero capture observation is a real observation and lowers the range (blocker 7).
  - Verification errors carry the plan (important 9).
  `tests/payments/round23-model.test.ts` keeps the reviewer's HTTP model and adds a family per write
  path (attachment writer, verification, command reply, failed-read attachment, typed block), each
  racing a decision and a confirmation.
  *Round 24 (engine review: the plan is a required input).* Round 23's guarantee had exceptions: some
  block writers wrote the ledger directly, and some evidence writes passed no plan or a plan taken
  after the read. Every write that consumes provider evidence now goes through `plugins/commit.ts`,
  and the plan is a required argument there:
  1. `EvidencePlan` is a branded type that only `evidencePlan(row)` and `ledgerPlan(ledger)` make. Each
     read takes it from the row before its provider I/O and carries it, with its observation, through
     binding, recovery, verification and every fallback: checkout creation and recovery (the row
     before the create call or the lost-reply search), void and cancel verification (the row before
     the follow-up GET), refund replies, recovery lookups and re-sends, named verification,
     reconciliation, attached orders and webhooks. A webhook's routing GET made before the order was
     known is not handed on, so the pass reads again (blockers 1 and 2).
  2. `commitEvidence` is the common entry for every write of provider-derived money, including a
     block that the write's own evidence raises. `commitBlock` is the standalone rejection writer: it
     writes a block raised beside a failed read or a refused write, with the facts that block proves
     (the in-currency proven captures of a typed conflict, and a rejected verification batch's
     independent facts). When those cannot fit beside the order's money, it writes the block alone,
     without booking proof, and the block's reason names the cause and the operator's exit
     (`resolve-capture` or a lift; blocker 4). Round 25 inserts a step between the two (see below),
     and round 26 judges each proof on its own first (see below). It logs "blocked" only when a block
     was raised: an all-stale typed conflict changes nothing (w3). `recordDiscrepancy` and
     `commitTypedBlock` are gone, and `MoneyCommandSpec.block` is required.
  3. Operator decisions consume no provider evidence: they re-derive the order through
     `rederivePatch`. Read-only projections use `projectFacts` and persist nothing.
  `tests/payments/round24-followups.test.ts` scans the source: `reduceFacts` is called only by the
  commit, and `raiseDiscrepancy` and `blockPatch` only by the commit and `discrepancy.ts`. A new
  direct writer fails the test. Also in round 24:
  - A rejected refund routing read marks the call not whole (`RefundReads.unusable`, important 6),
    and a capture's lower bound moves only when the primary read itself reports the capture at the
    amount every other copy shows (important 7).
  - Refund recovery re-sends nothing after a pass that was not whole (`PassReads.disqualified`,
    important 5). Refund recovery, void and cancel reload the command after an attachment and answer
    its saved result when the attachment completed it (important 8).
  - A partial decision's extension token follows the decision's owner (`partialExtensionToken`,
    blocker 3): the refund's money generation when the ledger records the decision; the block's
    generation for a decision the block holds, as `<block generation>@<claimMinor>` once the ledger
    also records the refund. An extension of a block-held decision stays on the block
    (`finalSettledScope` keeps its token), and the write that clears the block lands it with that
    token, so an exact retry still answers `unchanged`. `openRefunds` lists the effective claim (the
    block's retained evidence included), what the order actually reserves, and that token, also for a
    refund that reserves nothing (w5).
  - A stored refund entry's `succeeded` is the figure the order books settled (`refundView`). When
    the provider's own success report differs, for example a frozen dispute whose floor is below a
    reported success, the report is stored under `reported` and `readLedger` restores it as the
    entry's evidence (live run N13-4). Rules see the same evidence as before; only the stored JSON
    changed. Rows written earlier read the same and take the new shape on their next write.
  - A 409 `PROVIDER_DISCREPANCY` names every disputed refund with its generation
    (`disputedRefunds`), also when the order's `discrepancy` is null (live run N13-3).
  `tests/payments/round24-model.test.ts` adds 40 schedules: replans that race a decision, named
  verification and refund replies that lose their database update, and a verified void that retries
  after the capture settled.
- **Round 25 (engine review).** The wording of round 24 was stronger than the code, so this round
  states it precisely. The guarded commit (`commitEvidence`) is the common entry for every write of
  provider-derived money, a block that write's own evidence raises included. `commitBlock` is the
  standalone rejection writer, for a block raised beside a failed read or a refused write.
  1. *Fresh plans (blocker 1, residual x3).* A refund re-send takes its plan from the row right before
     the request, and a post-refusal lookup takes its own plan too. Each observation stays paired with
     the plan taken before its own I/O. A confirmation made while the first lookup was out no longer
     drops the re-send reply's larger capture.
  2. *Dropped evidence keeps a read due (blocker 1).* When the commit drops a captured fact or a typed
     capture conflict as stale and it differs from what the row books, the same write raises the
     incomplete-discovery marker (`Ledger.incompleteRead`). A read stays due (`nextReconcileAt`) until
     complete reads confirm and clear it, so a later write cannot drop the work.
  3. *Proof without the attachment (blocker 2).* When `commitBlock`'s write with the block, its proof
     and the facts that came with it is refused, it retries with the block and its proof alone, under
     the same plan, before it falls back to the block without proof. A rejected named verification
     whose attached order repeats the refused refund now books the typed conflict's proven capture and
     its callback on the first 409. The refused refund stays on the block as evidence.
  4. *Every block has a valid decision (blocker 3).* A disputed capture's view and its decision both
     use `captureCeiling`: the order's amount less canceled money and what the order's other captures
     book. `decidable` runs from the larger of the proven amount and the refund floor to the smaller of
     the claim and the ceiling. When even the proven amount exceeds the ceiling, `decidable` is `null`
     and `rejectable` (from the refund floor to the ceiling; round 26 narrows it to the floor alone)
     gives the range of a decision that rejects the evidence. That decision is audited with `rejectedEvidence`, `refundFloorMinor`, `ceilingMinor`
     and the rejected range, and later reads of the same evidence stay inside the range it reviewed.
  5. *Routing receipts are not block coverage (blocker 4).* A refund a webhook's routing read returned
     is booked as before, but under a separate source (`routing`). Only the pass's own successful
     `fetchRefund` covers a refund the block requires, so a receipt read before a block was raised can
     no longer clear it.
  6. *Attachments answer the saved result (important 5).* When the verification read before a re-send
     throws after its attachment completed the command, or a typed lookup's attachment completes it,
     recovery answers the command's saved result instead of 409.
  7. *Capture amendments (important 6, residual x1).* `admin.amendCapture` (`amend-capture`) corrects
     an operator's own capture decision: it names the latest decision (`captureDecisions[].id`), an
     amount within the refund floor and the ceiling, and a reason. The booking moves; the decision
     keeps the range it reviewed, so provider reports inside it stay final. A superseding audit entry
     (`amends`, `reason`) is appended, and the signed difference is owed once (a correction with its
     own number, or a movement). A stale `decisionId` answers 409 `DECISION_STALE`. A retry of the
     amendment, or of the original `resolve-capture`, answers `unchanged`. Refunds keep their rules.
  8. *One 409 builder (important 7, Neon review I1).* Every 409 `PROVIDER_DISCREPANCY` is built by
     `providerDiscrepancy` from the freshest row the caller holds after recording the block, so it
     always carries `disputedRefunds`. Refund recovery judges a standing block on the row as stored
     after its lookup was applied. `tests/payments/round25-fixer.test.ts` fails if the code is
     constructed anywhere else, and it checks imported symbols, so an aliased or namespace import of
     the reducer or the block patch fails too.
  Plans for the refund, void, cancel and checkout-create replies are now taken in a statement before
  the provider call. `tests/payments/round25-model.test.ts` adds 24 schedules.
- **Round 26 (engine review).** A rejection books only what the order owes its refunds; everything
  else is a reasoned amendment. `tests/payments/round26-engine.test.ts` and
  `tests/payments/round26-model.test.ts` hold the review's reproductions.
  1. *A rejection books the refund floor (design direction for y3, important 5).* When `decidable` is
     `null` and the evidence cannot be booked, `rejectable` is the single amount
     `{ fromMinor: refundFloorMinor, toMinor: refundFloorMinor }`. A rejection at any other amount
     answers 400 `INVALID_AMOUNT`, and the message points to `amend-capture`. A positive gross capture
     taken from a verified statement is booked by `amend-capture` with a reason, once the rejection
     stands, so the audit separates "the provider's copies are impossible" from "this is the amount".
     A floor above the ceiling has no rejection: it is a shortfall.
  2. *Rejection coverage is by value (blocker 1).* A rejection records the rejected observations
     (`CaptureDecisionState.rejectedMinor`: the proven and claimed amounts it rejected, sorted and
     unique). The rejection covers those exact values and its own amount, never the range between
     them (`decisionCoversReport`, `decisionCoversConflict` in `ledger.ts`): a later report at or
     below the booking, or a conflict whose copies all show rejected values, stays final; any other
     amount is fresh evidence. A rejection at 0 no longer hides a later feasible capture: fresh money
     that fits the order is booked or reopens review. A decision on evidence still covers the range
     it reviewed.
  3. *The ceiling survives a void (blocker 2).* `captureCeiling` is the order's amount less what the
     order's other captures book. The money a reversal releases is derived from the gross capture
     itself (`deriveMoney`: the amount less what is captured), so subtracting today's derived release
     made today's booking tomorrow's ceiling, and a decision lowered after a void could not be
     restored. `establishedCancellationMinor` subtracts canceled money only when it is not that
     derivation (`reversed` false); the ledger records no other cancellation.
  4. *Settled refunds above every claim (blocker 3).* `captureSettledFloor` (round 27:
     `captureFixedFloor`, see below) is the part of the floor that succeeded refunds need (final money). When it alone exceeds every claim, no release can
     help, so the view offers the floor-preserving rejection (`rejectable` at the floor). When the
     excess is held by releasable reservations (refunds dispatched but not settled, unresolved
     commands, operator holds), the view keeps `shortfallMinor` and adds `releasableMinor`, and 409
     `CAPTURE_BELOW_REFUNDS` names that releasable amount. The round 25 "every block keeps a valid
     action" test covers both (`round25-fixer.test.ts`).
  5. *Proof isolation (blocker 4).* `provenCaptureFacts` judges each typed conflict's proof on its
     own: a proof larger than the order can capture beside its other captures is isolated (its
     dispute stands on the block, nothing is booked for it), and never takes another capture's proof
     down with it. Feasible proofs book together when they fit together; when they compete for the
     same capacity, none is booked and every dispute stays on the block. An impossible proof no longer
     produces the standalone "could not be booked" block: the block is the capture conflict itself.
  6. *Fresh 409 rows (nit).* `verify-refunds` reloads the row after delivering callbacks and builds
     its 409 `PROVIDER_DISCREPANCY` from that reload.
  7. *A thrown reply settles from the sweep's lookup (live run N14-1).* A refund reply that throws a
     typed discrepancy after its attachment booked the refund left the command pending when nothing
     in the attachment named the request (Moyasar refunds carry no request key): the call answered
     409, and until the sweep the booked refund and the command's reservation counted the same money
     twice. The reply path (`admin` refund and recovery's re-send) now runs the sweep's own lookup at
     once (`settleThrownReply`: `lookupRefundCommand`, then `settleRefund` on `found`), never
     re-sending. Any other answer books what the lookup read and leaves the command pending for the
     sweep. The double count while a command stays pending against an already-booked refund is the
     documented conservative rule (`refundReservedMinor`: where a claim and booked money may overlap,
     both count). `tests/payments/live-r14.test.ts` reproduces the live case with the Moyasar adapter.
  8. *What the capture floor counts (live run N14-2).* `refundReservedMinor`: booked refunds
     (succeeded and open), the refund money commands reserve, and the unexplained refunded money a
     block holds (`discrepancy.unexplained`). Refund evidence a block keeps for review
     (`refundEvidence`) is not money the order books and does not raise the floor; the README now says
     so.
  9. *Repeated reviewed evidence (residual y4, documented).* An order whose incomplete-discovery
     marker stands stays scheduled while the provider keeps answering with a typed conflict, even when
     that conflict repeats evidence an operator already reviewed. A typed failure is never a complete
     read: it says nothing about refunds or other captures, so it cannot confirm or clear the marker
     without risking a missed refund. The cost is bounded by the sweeper's backoff
     (`reconcileBackoffMs`: 5 minutes, doubling to a 6-hour cap), and the first complete read starts
     the marker's normal confirmation.
- **Round 27 (engine and adapter reviews, Neon R26).**
  1. *Observed versus confirmed attribution (adapter blockers 1 and 2, engine blocker 1).* A refund
     operation says how far its request key is established (`PaymentMoneyOperation.requestKeyAttribution`;
     absent means confirmed). An adapter marks a key `"observed"` when a copy states it but the read
     did not confirm it (Tap: a plain refresh, other keys on a search, `fetchRefund`, routing reads).
     The ledger keeps the strength (`Identity.keyObserved`, `FailureReport.keyObserved`; a confirmed
     report of the same key clears it). `carriesKey` and `failureProves` accept only confirmed keys, and
     a lookup answer with an observed key is no proof (`lookupProves`), so an observed key books money
     and counts against every other request but never completes a command, proves a failure or
     answers a lookup. `observesKey` (any strength) still refuses an operator's `not_applied` and binds
     an operator-named hold. When a refresh, a webhook or an admin reconcile leaves a pending command
     whose key is only observed (`confirmObservedCommands` in `refund-command.ts`), the engine runs the
     sweep's lookup for it inline through `settleThrownReply`, never re-sending.
  2. *A thrown reply racing the sweep (engine important).* `settleThrownReply` reads the saved result
     of the same reservation (command key and input hash) after recording every piece of the lookup's
     evidence and before mapping any unresolved outcome, including when the command was already
     completed on entry. A block the lookup justifies stays.
  3. *Set-based capture coverage (engine blockers 2 to 4).* A dispute stores every distinct value it
     has seen (`DisputedCapture.observedMinor`: every copy of every typed conflict and every report read
     while it is held). Its generation changes when that set changes or a report changes what the order
     books, so a token prepared on earlier evidence answers `DECISION_STALE`. A rejection records the
     whole set (`CaptureDecision.rejectedMinor`, `CaptureDecisionState.rejectedMinor`), and a rejection
     and its amendments cover exactly that set plus the current booking, never a historical high or
     two endpoints (`decisionCoversReport`, `decisionCoversConflict`). Decisions on evidence keep
     reviewed-range semantics. Rows written before round 27 (a rejection without `rejectedMinor`) are
     identified through the audited decision ancestry (`rejectionLineage`); when the copies cannot be
     reconstructed, the old endpoints stand in, so new feasible money reopens review.
  4. *Joint capacity uses the effective addition (engine blocker 5).* `provenCaptureFacts` counts what
     each candidate would actually add (`effectiveAddition`): a capture a standing decision covers adds
     nothing, a held range adds at most its proven amount beyond the booking. Decided 5,000 amended to
     1,000, then a second capture proving 6,000, books 7,000 once.
  5. *Floors an operator can release (engine blocker 6, Neon I1).* `captureFixedFloor` is what no
     operator can release: settled refunds and refunds the provider still shows open that no decision
     can release (`providerHeldRefundMinor`). `releasableMinor` is the rest (unresolved commands and
     holds, disputed or omitted refunds and the unsettled rest of a partial success, unexplained-refund
     holds). When the fixed part alone exceeds every claim, the view offers the floor-preserving
     rejection, and later amendments stay at or above the floor. Otherwise a 409
     `CAPTURE_BELOW_REFUNDS` carries `shortfallMinor` with `releasableMinor` (never above it), and
     `awaitingProviderMinor` for the part only the provider can clear. Its message is built from the
     same scope (`captureBelowRefundsMessage`), so every number it states is a field of the body.
- **Round 28 (engine and adapter reviews, Neon R27, live run N15-1).**
  1. *Disagreeing keys keep their strengths (engine blocker 1).* An identity whose reports name
     different keys used to collapse to `requestKey: null`, which erased a key a read had confirmed:
     after a foreign observed copy, the command's own confirmed receipt no longer refused the
     operator's `not_applied`. The merge is now a union over key reports (`Identity.requestKeys`, each
     key with `observed` when no report confirmed it; `requestKey` stays `null` beside it). Exactly one
     confirmed key is the owner the provider contract names (`confirmedOwnerKey`), so `carriesKey`
     honours it and `foreign` treats the observed claimants as other requests; with none or several
     confirmed, an operator adjudicates by naming the refund for one claimant (`foreign` lets any
     reported claimant be named). `keyCarriers` reports every live refund that carries a claim's key
     with its strength, a key confirmed beside disagreeing reports included. A row written before
     round 28 with `requestKey: null` and no key set stays a disagreement that names no key.
  2. *Disowning an observed-only association (engine blocker 2).* `resolve-command` `not_applied`
     takes `disownRefundIds`: live refunds that carry the command's key only as observed and that
     the operator verified are not its own. `assertNoKeyCarrier` re-checks the committing row in the
     same write: a confirmed carrier is never disowned, every named ID must be an observed-only
     carrier, and any other observed carrier still refuses. The refunds stay booked under their
     native IDs; the released record keeps `disownedRefundIds` and the request key, the response
     repeats them, and the release is logged. A plain `not_applied` still answers 409 for an observed
     carrier, and its message names the exact `disownRefundIds` to send.
  3. *Only what an operator can release is releasable (engine blocker 3).* `captureFixedFloor` adds
     `fixedClaimedRefundMinor`: an operator hold on a command marked applied (its receipt is
     outstanding, and `not_applied` refuses a verified result) and a pending command or provisional
     result that a confirmed carrier pins. So a verified 400 hold whose receipt the provider has not
     returned, beside capture copies of 100 and 300, offers the floor-preserving rejection at 400; the
     hold keeps the order scheduled for receipt recovery.
  4. *An explicit zero is a value (engine blocker 4).* The reducer passes a captured fact of 0
     through `transitionCapture`. On a capture nothing holds or decided it books nothing; on a held
     capture it joins `observedMinor` and changes the generation; on a decided one it reopens what the
     decision did not cover (a rejection lineage covers only its values and the booking). A capture a
     read omits still supplies no value.
  5. *Rejection lineages carry forward (engine important 5).* A rejection of a capture whose
     standing decision is itself a rejection lineage records the union of both sets
     (`CaptureDecisionState.rejectedMinor`, and the audit's `rejectedMinor`), so alternating two
     impossible pairs no longer reblocks the order. A decision on evidence has no lineage and is the
     boundary after which a rejection starts afresh.
  6. *Observed failures get the inline lookup (engine important 6).* `observedOnly` also selects a
     command when a failure report states its key only as observed and that one report could prove
     the failure (0 or the command's amount, no other reference). The proof itself still comes only
     from a confirmed answer through `failureProves`.
  7. *An inconclusive lookup completes nothing (adapter blocker 1, engine guard).*
     `lookupRefundCommand` and `findRefundByIdentity` mark every key on an inconclusive answer's
     attached order observed (`inconclusiveAttachment`), whatever the adapter said, so the attachment
     books money and never completes a command. Tap also stops granting a confirmed key to a refund it
     books `disputed`.
  8. *The decision scope shows every generation input (Neon R27 I2).* `CaptureDecisionScope` carries
     `observedMinor` beside `provenMinor`, `claimedMinor` and `bookedMinor`; the generation changes
     exactly when one of them changes, which a property over random capture events checks.
  9. *Diagnostics (N15-1).* The evidence commit's stale-capture drop and the reconciliation pass's
     drop (`withoutStaleCaptures`) log different text, each naming the dropped report, and the
     "keeps a provider read due" line is logged whenever dropped evidence differs from the booking,
     noting when the write already marks the read incomplete.
  *Typed discrepancy scope (round 19, engine blocker 4).* `PaymentProviderError.scope` says what a
  typed discrepancy is about: `"refund"` (the refund read raising it; its ID becomes a required read)
  or `"order"` (the order's money; no refund read is required for it). Unset, a discrepancy that
  names no refund or names the refund read is about that refund (`discrepancyAbout`). Moyasar's
  `fetchRefund` scopes an invoice read's discrepancy to the order (`orderWideDiscrepancy`).
  *Eventual discovery.* An incomplete read leaves a marker on the ledger (`incompleteRead`) that
  keeps the order scheduled, even when it changed no money and the order is otherwise terminal: a
  refund made on the dashboard and missing from the failed list is found without another trigger
  (round 10, I2). One complete read does not drop the marker, since a list that recovers from an
  outage can still lag and answer an empty final page before a new refund appears (round 11, I1).
  The first complete pass planned against the marker's generation confirms it; a complete pass
  planned against the same generation at least `DISCOVERY_CONFIRM_MS` (5 minutes, the sweeper's
  first backoff step) later clears it. The 5 minutes are measured from the confirmation to the time
  the clearing pass started its provider read (captured before `fetchOrder`), never to the time its
  write commits, and the pass must have started with that very confirmation on the row it planned
  from (round 12, B2): two stale passes that overlap, one confirming and the other committing
  later, cannot clear the marker between them. An incomplete read after a confirmation withdraws it
  under a new generation, so a complete read planned before cannot confirm or clear it. The verifying
  read of a void or cancel leaves the same marker when its snapshot is incomplete (round 12, I2),
  so a refund missing from that read is still discovered. Repeated incomplete
  reads of an unconfirmed marker write nothing, so the sweeper backs off as for any read that
  changed nothing (`reconcileBackoffMs`: 5 minutes, doubling to a 6-hour cap, on top of
  `staleAfterMinutes`). The window narrows the gap without closing it: a provider that gives no
  freshness guarantee for its lists can still omit a refund past it. A webhook that names the
  refund, or a manual refresh, then brings it in.
  *Unexplained money (round 13, finding C).* Provider totals never fall: refunded and voided money
  stays spent. A read can report money it saw without an operation it can name: an incomplete
  snapshot whose totals exceed what it lists (the contract below says the excess is exactly that
  money), or a typed adapter error that carries it (`PaymentProviderError.unexplained`: a Moyasar
  settled payment whose ID is malformed, Tap refunds whose IDs cannot be read). That money is held
  by the discrepancy block, not by a separate limit: refunds and voids answer 409
  `PROVIDER_DISCREPANCY` while it stands, and the money counts against the refundable balance
  meanwhile. The block keeps, per part (refunds, voids), a hold (`Discrepancy.unexplained`):
  `requiredMinor`, the money already booked once the read's listed operations are applied plus the
  unexplained amount; `unexplainedMinor`, the unexplained amount itself; and `raisedAt`
  (informational). A hold only rises: a read that requires more raises it under a new generation,
  so an operator call against the old generation answers `DISCREPANCY_CHANGED`. A requirement above
  what the payment can hold is kept, not clamped to the capture: it was reported, and only the
  operator can waive it; it is flagged `exceedsCeiling`, and a sum beyond safe integer precision is
  stored as `Number.MAX_SAFE_INTEGER` with the same flag, so the block always persists with a
  generation the operator can target (round 14, decision 4). The requirement is measured against
  booked money at the time of the read, so it can count money twice (an incomplete read whose total
  includes a refund the ledger already booked but that it did not list); that keeps refunds paused
  longer, never shorter. *Round 14 (decision 2): no read clears a hold.* Rounds 12 and 13 let a
  complete clearing pass clear it once the listed refunds (or voids) reached the requirement,
  counting only money the provider dated before the hold. That still accepted unrelated money: a
  read can list a refund made after an older one it cannot see, a creation time says when a
  candidate existed but not which settled amount was missing, operations can carry no date, and an
  older refund can settle later. No provider evidence tells those histories apart, so a hold stays
  until the operator lifts it with `resolveDiscrepancy`, after checking the provider. A clearing
  pass that covers everything else clears the rest of a mixed block (its named refunds and voids)
  and keeps the block holding only the unexplained part (`verdictCovers` ignores holds;
  `verdictHoldsUnexplained` keeps them). `createdAt` stays on operations as information for the
  operator. While the hold stands, `refundableMinor` subtracts the unexplained
  amount (a fixed, conservative figure, which can double count a refund booked later), a payment
  with an unexplained refund cannot be voided, and on a single-refund provider an unexplained
  refund uses the allowance. A reversal reported only through the `voided` status books the rest of
  the payment (I4); its voided total beyond the voids listed still raises a void hold, but the
  status-only share is left out of the booked money the requirement starts from
  (`bookedForRequirement`), so the hold asks for listed voids that explain the total, and a
  complete snapshot that does not list them is rejected anyway (`assertSnapshotTotals`). The
  operator exit lifts the holds with the block, auditing every hold it lifted, reached or not:
  the required money against what the operator's fresh read counted of that kind (succeeded
  refunds, explicit reversals, each ID once at its largest amount; `countedMoney`). A block that
  held unexplained money is never audited as `covered`. Every path that reads provider totals raises holds: reconciliation, webhooks and checkout
  reads (through `snapshotFacts`), the verifying read of a void or cancel, refund lookups that
  return the order they read, the order an adapter read while performing an operation (below), and
  a read the engine rejects as a discrepancy, whose valid totals raise the hold in the write that
  records the block (round 12, B5). Before any refund re-send, recovery applies the lookup's own
  order, then verifies the balance with that order when it is complete, or a fresh full
  reconciliation otherwise, and considers the re-send only after that write committed; if the
  verification or its write fails, nothing is re-sent (round 12, B1, B3; round 14). A fresh read
  that reports a gap stops the re-send too (round 15): the request stays reserved until a read
  accounts for the money it reports. *Pre-release
  policy.* An earlier pre-release build kept a separate spending bound beside the block; it never
  shipped, and nothing reads or clears it. A stored ledger that still carries that field
  (`spendingBound`), or an audit entry without `id` and `actor`, is refused as an invalid money
  ledger (`readLedger`), never migrated.

- **Observed orders travel with every provider answer (round 14, decision 1).** A refund, void,
  capture or cancel result, a refund lookup and a `PaymentProviderError` can carry `order`
  (`PaymentObservedOrder`): what the adapter read while doing the work (Moyasar's preflight invoice,
  Tap's recovery search after a lost reply). One engine path (`plugins/observation.ts`) checks it
  like a reconciliation snapshot and books its facts, its unexplained money and, when it is
  incomplete, the discovery marker, in the same guarded write that records the outcome and
  releases or keeps the command's reservation. An observation the engine rejects raises its block
  in that same write (round 15, finding 9), so no reader sees the reservation released without the
  block. *Round 15* extends the rule to every read an adapter makes: a checkout create or same-key
  replay returns the charge it showed (`PaymentCheckoutResult.order`, booked in the binding write);
  Moyasar's refund, void and cancel recoveries return the invoice their recovery read showed, read
  again when the payment changed (the patched pre-request invoice, a `"scope"`, when that read
  fails); a webhook's routing read returns the refund it validated
  (`PaymentWebhookTarget.refund`), which the pass applies only after it matched the order and its
  currency; and a lookup or reconciliation that throws with an order attached books that order. It applies on every path: success, refusal
  before or after dispatch, an unknown outcome, lookups found, absent or inconclusive, the grace and
  replay early exits, the standing-block branch, the lookup after a refusal, lookup-validation
  downgrades, and checkout recovery's typed error once the order is bound. An observation whose
  money does not add up becomes block evidence with the marker, and the outcome is still recorded.
  A lookup always searches the order, so one without an order (or with an unusable one) keeps
  discovery due; an operation result without one tells the engine the adapter read nothing beyond
  its own reply. Observed orders carry no payer identity in `raw`.

### Contract

`src/payments/core/types.ts` and `src/payments/core/provider.ts` are the contract. Adapters
implement `PaymentProvider`; the engine depends only on it. The money rules above rest on these
promises an adapter makes (keyed refunds and typed discrepancies are optional):

- **One native ID, one operation.** `PaymentMoneyOperation.id` and `PaymentRefundResult.refundId`
  name one operation for its whole life. Its state and amount may be reported more completely
  later; it is never reused for another operation. The ledger merges every report under an ID, so
  two refunds under one ID would be counted as one. A provider without native refund IDs derives
  IDs that keep the rule (Moyasar: `<paymentId>:refund` for the success, and
  `<paymentId>:refund-attempt:<requestKey>` for a failed or unknown request).
- **Failure is affirmative.** `failed` is reported only on provider evidence that the refund did not
  happen and never will, with 0 or the full requested amount. While a request might still land,
  the answer is `unknown`.
- **Identity is reported when kept.** An operation reports the request key (`requestKey`) and
  merchant reference (`reference`) the provider recorded; the engine trusts them over amounts. An
  operation that carries only the merchant reference proves only what the reference proves, from
  whichever read it came (P5).
- **Keyed refunds are declared.** `capabilities.refundsCarryRequestKey` (optional) promises that
  every refund the adapter dispatches carries the request's `idempotencyKey` at the provider and
  that whole-refund reads report it as `requestKey`, so a refund recorded without it is not an
  engine command's (P5). Tap declares it; Moyasar does not need it.
- **Complete means no money is omitted (round 15).** A snapshot without `incomplete` lists every
  money operation the provider recorded up to the read, with totals that match them. States may lag
  toward pending (a refund listed as pending that has since settled), never the reverse: a
  snapshot never shows a settled refund as pending, nor a success as failed, nor omits a refund
  recorded before one it lists. A later copy that only moved a state forward (pending to succeeded
  or failed, at the same amount) is a fresher observation of the same operation, not a
  contradiction. A source that cannot vouch for that (pages that changed while they were read, a
  read that failed) marks the snapshot incomplete with its kind (`incompleteKind`, above). Tap's
  adapter reads its list's first page again after a multi-page read and compares the whole page:
  rows that appeared above the earlier head are kept (they are money) and make the snapshot a
  gap; rows that only moved forward are taken as fresher. The engine relies on completeness for
  two things: only a complete pass clears a discrepancy block by ordinary proof, and only a
  complete or bounded pass lets an operator lift one. No read clears an unexplained hold on its
  own (round 14, decision 2). We tightened the contract rather than track per-operation freshness
  in the engine: the adapter is the only layer that knows how its provider's lists are built.
- **An incomplete snapshot's totals are listed plus unexplained money.** `refundedAmountMinor`
  and `voidedAmountMinor` of an incomplete snapshot cover the operations it lists plus money it saw
  without an operation it can name, and nothing else (round 13, finding C). The engine holds the
  excess on the discrepancy block until an operator checks the provider and lifts it
  (`resolveDiscrepancy`). An adapter that throws a typed
  discrepancy for such money carries it as `PaymentProviderError.unexplained`
  (`{ refundMinor?, voidMinor? }`), never also as `evidence` or a named ID, so nothing is counted
  twice.
- **Operations report their creation time when the provider records it.**
  `PaymentMoneyOperation.createdAt` (ISO 8601) is when the provider created the operation: Tap's
  `created` (epoch milliseconds, read only when sane, absent when copies disagree), Moyasar's
  `refunded_at` and `voided_at` (both operations are synchronous, so their completion is their
  creation). It is information for the operator: the engine never uses it to decide what money a
  read explains. Leave it absent when unsure.
- **A refund lookup returns the order it read.** `findRefund` returns `order` in every variant
  made from a read of the order, with its own `incomplete` marking (round 13, finding A). The engine
  checks it like a snapshot and books it in the same write as the lookup's answer; without it, or
  when it is incomplete, the order stays due for discovery.
- **Inconsistent money is typed.** An adapter that rejects provider money that cannot add up
  (more refunded than captured, say) throws `PaymentProviderError` with `discrepancy: true`, so
  the engine records a block (P8) instead of retrying an ordinary error. The flag is optional. The
  error should name the native operations in that money (`refundIds`, `voidIds`): the block
  requires each to read back before it clears, and an error that names none adds none. It should
  also carry the money its rejected observation established (`evidence`, with each operation's
  source), siblings of the trigger included: the block then requires a read that accounts for that
  money, not just one that answers for the ID. An error that carries none required identity
  alone. The admin
  reconcile answers such a rejection 409 `RECONCILE_FAILED`, as it does the engine's own; 502 stays
  for provider failures a retry may fix, typed or not: a plain exception from the adapter's read (a
  `TypeError` from `fetch`) is a transport failure, never a 500 (round 11, N2).
- **Reads answer separately.** `fetchOrder`, `fetchRefund` and `findRefund` each answer from the
  provider, and the engine validates each answer the same way. No answer stops another read from
  running: every ID a webhook names, every refund with open money and every ID an operator hold
  names is read with `fetchRefund` whatever the snapshot says, and `findRefund` runs even when a
  `fetchRefund` failed. Their evidence is not independent: every answer merges into the one ledger
  (P5), and one snapshot whose money does not add up blocks refunds and voids until a consistent
  read (P8).

Merchant callbacks carry the change and the totals. Every callback carries `totals`
(`PaymentOrderTotals`: captured, refunded and voided, the order's booked balances after the write
that owed it); merchants reconcile against those. A capture or refund callback reports the money
newly booked for that operation: the first one what was booked then, a later one only the delta,
under `<provider>:<kind>:<nativeId>[:<event>][:<total>]`. Voids are announced for the order as a
whole: a `voided` callback is owed whenever the booked void total changes, its `amountMinor` is the
signed change (negative when a refund recorded later lowers it), `voidId` names the reversal that
books most of the total, and its ID is `<provider>:voided:<voidId>[:<n>]`, with a sequence number
from the second one on. Each component is URI-encoded, so no native ID can reproduce another
operation's ID.

## Providers

The full provider research, including sandbox-verified quirks, is in `docs/providers/moyasar.md`
and `docs/providers/tap.md`. Decisions:

### Moyasar

- Checkout = **invoice** (`POST /v1/invoices`), `providerOrderId` = invoice ID. No `callback_url`:
  Moyasar's invoice callback is unauthenticated; account webhooks plus the return redirect cover it.
- `supportedCurrencies` defaults to `["SAR"]`; other currencies are opt-in per account
  (Moyasar enables AED, BHD, KWD, QAR and USD on request; not OMR). Money moves on the
  invoice's paid payment, reported as `providerPaymentId`.
- Amounts in minor units. Minimum 100 for invoices.
- Refund: `POST /v1/payments/:paymentId/refund`. **One refund per payment** (sandbox-verified).
  There is no refund ID. The adapter names the payment's successful refund `<paymentId>:refund` and
  any failed or unknown request `<paymentId>:refund-attempt:<requestKey>`, carrying the request
  key, so no ID ever names two operations. `failed` is reported only for a voided payment (or a
  SADAD bill) with nothing refunded; every other uncertain outcome is `unknown`.
- Void: `POST /v1/payments/:id/void` within the provider's window.
- Webhooks: account-level, managed through the API. Verify `X-Event-Secret` and `secret_token`
  with constant-time comparisons (length checked first); when both are present both must match.
  `live` may be absent on `webhook_verification`. Dedupe on the event `id`. Handshake: auto-verify the
  `webhook_verification` code. Expose `ensureMoyasarWebhook()` to register the URL idempotently.
- Live keys only work from allow-listed IPs; document it.

### Tap

- Checkout = **charge** with `source.id: "src_all"` or exactly one method-specific source (Tap
  accepts one `source.id`, so a multi-method restriction is not enforceable), `redirect.url`,
  and `post.url`; `providerOrderId` = charge ID; return URL gets `tap_id`.
- Amounts are decimal major units, 3 decimals for KWD, BHD and OMR.
- Customer needs a first name and an email or phone.
- Refund: `POST /v2/refunds` with `post.url`. Several partial refunds are allowed, including the
  same amount twice (sandbox-verified). 1202 is a transient duplicate, and 1225 is a rate limit
  sent as HTTP 400; neither proves a refund was refused.
- Webhooks: per request only. Verify the `hashstring` header: HMAC-SHA256 with the secret key over
  `x_id…x_amount…x_currency…x_gateway_reference…x_payment_reference…x_status…x_created…`, where
  charges sign `transaction.created` and refunds sign the top-level `created` (sandbox-verified).
  Dedupe on `tap:{object}:{id}:{status}:{created}`, built from signed fields only. `x-event-id` is
  missing on refunds and differs between Tap's two notifiers.
- `/v2/charges/list` can lag behind `GET /v2/charges/:id`; always use the single-object read.

## Testing

- Engine: port the bnpl suites to `tests/payments/` with an in-memory fake provider, plus the real
  Moyasar and Tap adapters against stateful APIs built from the recorded fixtures
  (`moyasar-engine.test.ts`, `tap-engine.test.ts`), and the races on real SQL adapters
  (`database.sqlite.test.ts`: node:sqlite always, Postgres when `STREAMPAY_TEST_DATABASE_URL` is
  set).
- Adapters: unit tests with fixtures recorded from the real sandboxes (customer data redacted),
  plus a shared provider conformance suite both adapters must pass.
- Live: `tests/live/moyasar.live.test.ts` and `tests/live/tap.live.test.ts`, gated by
  `GCC_PAYMENTS_LIVE=1`, using keys from `.env.local`.
- End to end: a script that runs checkout, 3DS (both sandboxes have an "ACS Emulator for 3DS V2"
  page that `agent-browser` can drive), the verified return redirect, a webhook through a
  `cloudflared` tunnel, and a refund.
- StreamPay: the existing suite plus the root export snapshot.

Every change must pass `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.
The tsconfig is stricter than bnpl's (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`).
