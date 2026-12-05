# better-auth-gcc-payments

[![npm version](https://img.shields.io/npm/v/better-auth-gcc-payments.svg)](https://www.npmjs.com/package/better-auth-gcc-payments)
[![MIT license](https://img.shields.io/npm/l/better-auth-gcc-payments.svg)](./LICENSE)

Moyasar and Tap hosted payments for [Better Auth](https://better-auth.com) (plus the legacy StreamPay plugin on `.` and `./client`). Create server-priced hosted checkouts, verify return redirects and webhooks, persist orders with idempotent retries, and run refunds, voids, cancellations, and reconciliation through one typed API.

Use Moyasar, Tap, or both.

> This is a draft for the future `better-auth-gcc-payments` package. It is not published with the
> current package.

## Entry points

| Subpath | Purpose |
|---|---|
| `better-auth-gcc-payments/payments` | Server plugin (`gccPayments`), sub-plugins (`checkout`, `orders`, `webhooks`, `admin`), money and error helpers |
| `better-auth-gcc-payments/payments/client` | Browser-safe Better Auth client plugin (`gccPaymentsClient`), `PAYMENT_ERROR_CODES`, constants, and types |
| `better-auth-gcc-payments/payments/server-client` | Direct provider client (`createPaymentClient`) for scripts, plus the error classes and guards, `PAYMENT_ERROR_CODES`, `formatAmount`/`parseAmount`, `PaymentProviders` and the provider contract types. Needs neither Better Auth nor Zod, at runtime or in its type declarations |
| `better-auth-gcc-payments/moyasar` | Moyasar adapter (`moyasar`), `ensureMoyasarWebhook`, and the low-level `MoyasarClient`. Needs `zod` at runtime, not Better Auth |
| `better-auth-gcc-payments/tap` | Tap adapter (`tap`), `verifyTapWebhook`, and the low-level `TapClient` with its precision helpers (`tapChargeRequestDecimals`, `tapRefundRequestDecimals`). Needs `zod` at runtime, not Better Auth |
| `better-auth-gcc-payments` and `better-auth-gcc-payments/client` | The StreamPay plugin, unchanged. It can run beside `gccPayments` in one Better Auth instance |

> **Before the rename:** while the package is published as `better-auth-streampay`, import the same
> subpaths from `better-auth-streampay/payments`, `better-auth-streampay/payments/client`,
> `better-auth-streampay/payments/server-client`, `better-auth-streampay/moyasar`, and
> `better-auth-streampay/tap`.

## Install

```bash
npm install better-auth-gcc-payments better-auth zod
```

Requirements:

- **Node.js** `>=20.19.0`
- **Better Auth** `^1.6.23` for the payments engine (it needs `adapter.incrementOne`). The StreamPay plugin works with `^1.6.0`.
- **Zod** `^3.24.0` or `^4.0.0`, for the payments engine and the `./moyasar` and `./tap` adapters. A script that uses only `./payments/server-client` with your own provider needs neither Zod nor Better Auth.
- **A database** with enforced unique constraints and atomic guarded updates (PostgreSQL, MySQL, SQLite). Better Auth's in-memory adapter is not safe for concurrent payments.
- `@streamsdk/typescript` only if you import the StreamPay entry points (`.` or `./client`).

## Server setup

Add `gccPayments` to your Better Auth configuration beside your database adapter.

The example assumes two helpers you write:

- `getCustomerProfile(userId)` returns `{ firstName, lastName?, email?, phone? }`.
- `getProductForUser(userId, productId)` checks access and returns `{ sku, name, priceMinor }` (integer halalas for SAR).

Load all secrets from server environment variables. Moyasar and Tap both take test or live mode
from the `sk_test_` or `sk_live_` prefix of `secretKey`.

```ts
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { z } from "zod";
import {
  PaymentProviders,
  admin,
  checkout,
  formatAmount,
  gccPayments,
  orders,
  webhooks,
} from "better-auth-gcc-payments/payments";
import { moyasar } from "better-auth-gcc-payments/moyasar";
import { tap } from "better-auth-gcc-payments/tap";
import { database } from "./database";
import { getCustomerProfile, getProductForUser } from "./checkout-data";

export const paymentProviders = PaymentProviders({
  moyasar: moyasar({
    secretKey: process.env.MOYASAR_SECRET_KEY!,
    webhookSecret: process.env.MOYASAR_WEBHOOK_SECRET!,
    currencies: ["SAR"],
  }),
  tap: tap({
    secretKey: process.env.TAP_SECRET_KEY!,
  }),
});

const checkoutInputSchema = z.object({
  productId: z.string().min(1),
});

export const auth = betterAuth({
  database,
  plugins: [
    gccPayments({
      providers: paymentProviders,
      mapUserToCustomer: ({ user }) => getCustomerProfile(user.id),
      use: [
        checkout({
          successUrl: "/checkout/success",
          failureUrl: "/checkout/failure",
          cancelUrl: "/checkout/cancel",
          pendingUrl: "/checkout/pending",
          resolveCheckout: async ({ user, input }) => {
            const parsed = checkoutInputSchema.safeParse(input.additionalData);
            if (!parsed.success) {
              throw new APIError("BAD_REQUEST", {
                message: "A valid productId is required",
                code: "INVALID_PRODUCT",
              });
            }

            const product = await getProductForUser(user.id, parsed.data.productId);
            if (!product) {
              throw new APIError("NOT_FOUND", {
                message: "Product not found",
                code: "PRODUCT_NOT_FOUND",
              });
            }

            const totalAmount = formatAmount(product.priceMinor, "SAR");
            return {
              totalAmount,
              description: product.name,
              items: [
                {
                  sku: product.sku,
                  name: product.name,
                  quantity: 1,
                  unitPrice: totalAmount,
                },
              ],
              metadata: { productId: parsed.data.productId, sku: product.sku },
              // Return `customer` here whenever payer identity must be server-enforced.
              customer: { email: user.email },
            };
          },
        }),
        orders(),
        webhooks({
          onCaptured: async ({ callbackId, orderReferenceId, event, totals, correction }) => {
            // Record `callbackId` and apply `totals` in one transaction (see "Durable outbox
            // callbacks"). `correction: true` lowers an earlier capture after an operator's
            // decision: update your books, but don't fulfill again.
            void callbackId;
            void orderReferenceId;
            void event.amountMinor;
            void totals.capturedAmountMinor;
            if (correction) return;
            // Fulfill the order here.
          },
        }),
        admin({
          isAuthorized: ({ session }) => session.user.email.endsWith("@example.com"),
        }),
      ],
    }),
  ],
});
```

Remove a provider from `PaymentProviders` if you use only one. Built-in keys must match each
provider's `id` (`moyasar`, `tap`).

### Server-side pricing and customer details

- `resolveCheckout` is **required**. The checkout endpoint rejects client-supplied price, description, item, metadata, expiry, and redirect fields with `CHECKOUT_CLIENT_FIELDS_FORBIDDEN`.
- Throw `APIError` from `resolveCheckout` for expected validation or access errors (4xx). Any other error it throws is logged and returned as HTTP 500 `RESOLVE_CHECKOUT_INCOMPLETE`.
- Customer details merge field by field in this order: `mapUserToCustomer` (by default the Better Auth user's `name` and `email`), then the browser's `input.customer`, then `resolveCheckout`'s `customer`. Return `customer` from `resolveCheckout` when the browser must not override payer identity.
- Tap requires `customer.firstName` plus `email` or `phone` (`CUSTOMER_CONTACT_REQUIRED`).

### Database schema

Generate and apply your Better Auth schema before serving requests:

```bash
npx @better-auth/cli generate
```

The plugin adds two tables: `gccPaymentOrder` and `gccPaymentWebhookEvent`. The order's money
ledger (`appliedOperations`) is internal and may change between releases. Read money from the
order's columns and the admin order view.

## Client setup

Pass `typeof paymentProviders` (or `ProviderIds<typeof paymentProviders>` from
`better-auth-gcc-payments/payments`) to `gccPaymentsClient` to narrow provider IDs and get the
shortcuts `authClient.gccPayments.moyasar` and `authClient.gccPayments.tap`:

```ts
import { createAuthClient } from "better-auth/react";
import {
  CANONICAL_STATUSES,
  PAYMENT_ERROR_CODES,
  gccPaymentsClient,
} from "better-auth-gcc-payments/payments/client";
import type { paymentProviders } from "./auth";

export const authClient = createAuthClient({
  plugins: [gccPaymentsClient<typeof paymentProviders>()],
});

void CANONICAL_STATUSES;
void PAYMENT_ERROR_CODES;
```

`better-auth-gcc-payments/payments/client` imports nothing from the server or Node. It exports
browser-safe constants (`PAYMENT_ERROR_CODES`, `PAYMENT_CURRENCIES`, `PAYMENT_METHODS`,
`CANONICAL_STATUSES`) and types, so frontend code never imports the server entry.

### Listing providers for a checkout picker

`GET /api/auth/gcc-payments/providers` lists the configured providers in configuration order, with
their `display` (name, logo, tagline), `supportedCurrencies`, `supportedMethods`,
`minimumAmountMinor` and the capabilities a UI needs (`partialRefund`, `multipleRefunds`,
`manualCapture`, `void`, `cancelPendingCheckout`, `enforcesAllowedMethods`). Pass `currency` (and
`amount`) to learn which providers can take a cart: each entry then has `available` and, when it
cannot, a `reason` (`currency_not_supported` or `amount_below_minimum`). The endpoint is public and
makes no provider call.

```ts
import { authClient } from "./auth-client";

export async function providersForCart(amount: string) {
  const { data, error } = await authClient.gccPayments.listProviders({ currency: "SAR", amount });
  if (error) return [];
  return data.providers
    .filter((provider) => provider.available)
    .map((provider) => ({
      id: provider.id, // "moyasar" | "tap"
      label: provider.display.displayName,
      logoUrl: provider.display.logoUrl,
      methods: provider.supportedMethods,
      canRestrictMethods: provider.capabilities.enforcesAllowedMethods,
    }));
}
```

### Starting checkout

An `orderReferenceId` is one purchase, and it gets exactly one provider checkout. Create it once
and reuse it on retries: every later request with the same reference answers about that same
checkout (from a fresh provider read), so a retry never creates a second charge.

The answer is a union on `outcome`:

| `outcome` | Meaning | What to do |
|---|---|---|
| `payable` | The checkout can be paid; `checkoutUrl` is a fresh hosted page | Send the payer to `checkoutUrl` |
| `paid` | The checkout already took the payment (`status` says how). `underpaid: true` means it holds less than the total and `acceptPartialPayment` does not accept that | Show the receipt, or handle the shortfall when `underpaid` is set |
| `pending` | The checkout exists, but no page can be handed out now (the payment is in progress, the page expired, or the provider could not be read) | Poll the order by `orderReferenceId` |
| `closed` | The checkout ended unpaid: `status` is `declined`, `expired`, `canceled`, `voided` or `closed` | Start a new purchase with a **new** `orderReferenceId` |

A declined or expired checkout is never reopened. Sending the same reference with a different
amount, currency, provider, owner or input is `CHECKOUT_CONFLICT`.

```ts
import { PAYMENT_ERROR_CODES } from "better-auth-gcc-payments/payments/client";
import { authClient } from "./auth-client";

export async function startPurchase(reference: string, productId: string) {
  const { data, error } = await authClient.gccPayments.startCheckout(
    {
      provider: "moyasar",
      orderReferenceId: reference,
      locale: "en",
      additionalData: { productId },
    },
    { redirect: false },
  );

  if (error) {
    if (error.code === PAYMENT_ERROR_CODES.CHECKOUT_CONFLICT.code) {
      return { action: "retry_with_new_reference" as const, message: error.message };
    }
    return { action: "error" as const, code: error.code, message: error.message };
  }

  switch (data.outcome) {
    case "payable":
      return { action: "redirect" as const, url: data.checkoutUrl };
    case "paid":
      return { action: "already_paid" as const, orderReferenceId: data.orderReferenceId };
    case "pending":
      return { action: "poll_order" as const, orderReferenceId: data.orderReferenceId };
    case "closed":
      // `data.status` is "declined", "expired", "canceled", "voided" or "closed".
      return { action: "start_new_purchase" as const, reason: data.status };
  }
}
```

In a browser, `startCheckout` redirects on its own when `outcome === "payable"` unless you pass
`{ redirect: false }`. Configured built-in providers also have shortcuts (any provider through
`.provider(id)`):

```ts
import { authClient } from "./auth-client";

export async function startTapMadaCheckout(reference: string, productId: string) {
  return authClient.gccPayments.tap.startCheckout(
    {
      orderReferenceId: reference,
      allowedMethods: ["mada"],
      additionalData: { productId },
    },
    { redirect: false },
  );
}
```

### Reading orders

Signed-in users can read their own orders (dates are revived as `Date` objects):

```ts
import { authClient } from "./auth-client";

export async function loadCustomerOrder(orderReferenceId: string) {
  // Pass `{ refresh: true }` to re-read the provider before answering.
  const byRef = await authClient.gccPayments.getOrderByReferenceId(orderReferenceId, {
    refresh: true,
  });
  const recent = await authClient.gccPayments.listOrders({ limit: 10 });
  return { byRef, recent };
}
```

An order's `status` follows its money, by precedence: `voided` once any reversal is recorded, else
`closed` once the provider closed the payment, else `partially_refunded` or `fully_refunded`, else
`partially_captured` or `fully_captured`, else the provider's latest status (`new`, `authorised`,
`declined`, `expired`, `canceled` and so on). The same facts give the same status in any arrival
order. To know whether an order is paid, use its amounts (`capturedAmountMinor` less
`voidedAmountMinor`), not its `status`.

An order's `failureReason` is the provider's own message for a declined or failed payment. It is
free text that can carry a payer's name: show it to the buyer it belongs to, and treat it as
personal data elsewhere.

## Return redirects

Neither Moyasar nor Tap signs redirect query parameters. The plugin sends payers through its own
return endpoint (`/api/auth/gcc-payments/return/:provider/:token`), re-reads the order with your
secret key, updates the database, delivers owed callbacks, and only then redirects the browser to
your page:

| Destination | Default path | Query parameters appended |
|---|---|---|
| `successUrl` | `/payment/success` | `orderReferenceId` |
| `failureUrl` | `/payment/failure` | `orderReferenceId`, plus `code=UNDERPAID` or `code=AMOUNT_MISMATCH` when it applies |
| `cancelUrl` | `/payment/cancel` | `orderReferenceId` |
| `pendingUrl` | `/payment/pending` | `orderReferenceId` (left out when the return token is unknown or invalid) |

Relative paths resolve against Better Auth's `baseURL`. If `resolveCheckout` returns URLs on
another origin, allow that origin with `trustedRedirectOrigins` on `checkout()`.

A payment that captures less than the server-priced total is recorded as `partially_captured` and
redirected to `failureUrl` with `code=UNDERPAID`. Set `acceptPartialPayment: true` (or a predicate)
on `checkout()` to send it to `successUrl` instead. The same applies to the money a payment still
holds after a partial void; a fully voided payment always goes to `failureUrl`.

A payer who returns after a decline or expiry is checked against the provider again, because a
payment they just completed replaces the earlier decline.

## Webhooks and callbacks

| Provider | Default webhook URL | Registration and verification |
|---|---|---|
| Moyasar | `/api/auth/gcc-payments/webhooks/moyasar` | One account-level webhook verified by `webhookSecret`; answers `webhook_verification` handshakes (`autoVerifyWebhooks: true`) |
| Tap | `/api/auth/gcc-payments/webhooks/tap` | Sent per charge and per refund (`post.url`); verified by the HMAC-SHA256 `hashstring` header, keyed with `secretKey` |

Tap cannot deliver webhooks to `localhost`: in development, expose your server through a public
tunnel and set `baseURL` to it. A proxy, CDN or tunnel in front of the webhook route must pass
Tap's `hashstring` header through unchanged, or every delivery fails verification.

For Moyasar, deploy the webhook route first, then register it during deployment or setup. The call
is idempotent:

```ts
import { paymentProviders } from "./auth";

export async function registerMoyasarWebhook() {
  return paymentProviders.moyasar.ensureWebhook({
    url: "https://shop.example.com/api/auth/gcc-payments/webhooks/moyasar",
  });
}
```

The plugin records each verified delivery in its webhook inbox before acting on it. Retries and
operator redeliveries act on that record, never on a new body. For Moyasar and Tap the record is a
minimal projection of the body:

- **Kept:** object IDs, statuses, amounts, currencies, timestamps, response codes, payment method
  and source type, the plugin's own references and metadata keys, embedded refunds and payments,
  and (Tap) `merchant.id`. Each value is checked for its type and shape before it is copied. An ID
  of the wrong shape is stored as `"[invalid id]"` (a Tap ID keeps its `chg_`, `auth_` or `re_`
  prefix); any other value that fails its check is dropped.
- **Left out:** payer identity (names, emails, phone numbers, card holder and billing details),
  your custom `metadata`, provider free text (a processor message can carry a name), descriptions,
  and settlement fields the plugin does not need. A declined event's `reason` is therefore the
  provider's response code alone.
- **References are kept verbatim** (`reference.order`, `reference.idempotent`,
  `reference.merchant`, Moyasar's `gcc_order_reference` and `gcc_request_key`), because the plugin
  routes on them. Keep payer details out of your order references and merchant refund IDs.
- **Tap with `merchantId`:** an embedded refund that reports another merchant is dropped, and a
  charge or refund that reports another merchant keeps only its IDs and the marker
  `merchant: { id: "[another merchant]" }`, so the stored delivery maps to nothing.
  `verifyTapWebhook(req, secretKey, merchantId?)` and `toTapCanonicalEvents(delivery, merchantId?)`
  apply the same rule when you pass `merchantId`.

Each canonical event's `raw` is the same projection. A custom adapter decides what is stored
through the `payload` its `verifyWebhook` returns.

`onPayload` receives the stored projection (`payload`) and the canonical events (`events`). It runs
after every order the delivery names has been reconciled and its money written, so a failing hook
never holds back money. A throw fails the delivery, which stays retryable: the redelivery
reconciles again without booking anything twice, and calls `onPayload` again until it succeeds
once. A delivery whose order read keeps failing reaches `onPayload` only once a read succeeds. Fix
the cause, then replay the delivery (`admin.redeliverWebhookEvent`) or let the provider redeliver.

### Durable outbox callbacks

Register lifecycle callbacks on `webhooks()`. They are **not webhook-only**: every path that records
a verified fact (webhooks, return redirects, order refreshes, admin actions, and the sweeper)
queues them in a durable outbox on the order row and delivers them at least once, with backoff.

- **`totals`** on every callback holds the order's booked `capturedAmountMinor`,
  `refundedAmountMinor` and `voidedAmountMinor` after the write that owed it. Reconcile against
  `totals`, not a running sum of `event.amountMinor`. Callbacks run in order, but the last one is
  not always the order's current state (a later change may owe no callback you subscribed to), so
  read the order when you need it now.
- **`event.amountMinor`** is the change. For a capture or refund it is the money newly booked for
  that operation; a later callback for the same operation reports only what was added. `onVoided`
  reports a change in the booked void total, which a refund recorded after a void can make
  negative.
- **`correction: true`** on `onCaptured` follows an operator's decision that lowers a disputed
  capture, or a downward amendment. `event.amountMinor` is negative, `totals` carry the corrected
  capture, and nothing was refunded or voided. Don't fulfill again.
- **A refund that succeeds for less than it asked** keeps the rest reserved until the provider
  reports the rest failed or an operator settles it; that release fires `onRefundFailed` for the
  rest.
- **`callbackId`** names one event forever. A capture's first announcement and each increase carry
  their own ID, and a correction carries its number (`<provider>:captured:<captureId>:corrected:<n>`).
  Deduplicate every external side effect on `callbackId` (on `deliveryId` for `onPayload`).

While a slow handler runs, the engine keeps renewing its claim on the work, so a retry does not
start a second run while renewals succeed. If a renewal fails, the engine logs a warning and lets
your handler finish, and once the claim lapses another worker may start the same work. Every hook is
at least once.

Record each `callbackId` and apply its `totals` in one database transaction:

- Store `callbackId` in a table with a unique constraint. If the insert finds it already there, do
  nothing.
- Write `totals` in the same transaction as that insert.
- Run external side effects (emails, shipping) after the commit, keyed on `callbackId`.

A worker that stalled on an earlier callback and wakes up late then fails its insert, so its older
`totals` never overwrite newer ones. In the sample, `db` is your own database client:

```ts
import { type PaymentCallbackOrder, webhooks } from "better-auth-gcc-payments/payments";
import { db, type Queryable } from "./db";

/** Records the callback and applies its totals once; `effect` runs in the same transaction. */
async function applyCallback(
  { callbackId, orderReferenceId, totals }: Pick<PaymentCallbackOrder, "callbackId" | "orderReferenceId" | "totals">,
  effect?: (tx: Queryable) => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const recorded = await tx.query(
      "INSERT INTO payment_callback (callback_id) VALUES ($1) ON CONFLICT (callback_id) DO NOTHING",
      [callbackId],
    );
    if (!recorded.rowCount) return false; // applied before
    await tx.query(
      "UPDATE shop_order SET captured_minor = $2, refunded_minor = $3, voided_minor = $4 WHERE reference = $1",
      [orderReferenceId, totals.capturedAmountMinor, totals.refundedAmountMinor, totals.voidedAmountMinor],
    );
    await effect?.(tx);
    return true;
  });
}

// Other hooks: onAuthorized, onRefundPending, onCanceled, onExpired, onStatusChange.
export const paymentWebhooks = webhooks({
  onCaptured: async ({ callbackId, orderReferenceId, event, totals, correction }) => {
    // With correction: true an operator lowered an earlier capture: apply the totals, but don't
    // fulfill or send a receipt for it.
    const applied = await applyCallback({ callbackId, orderReferenceId, totals }, async (tx) => {
      if (correction) return;
      await tx.query("UPDATE shop_order SET fulfilled = true WHERE reference = $1", [orderReferenceId]);
    });
    if (applied && !correction) void event.captureId; // send the receipt here, after the commit
  },
  onRefunded: async ({ callbackId, orderReferenceId, event, totals }) => {
    await applyCallback({ callbackId, orderReferenceId, totals });
    void event.refundId;
    void event.state;
  },
  onRefundFailed: async ({ event }) => {
    void event.refundId;
  },
  onVoided: async ({ callbackId, event, totals }) => {
    // event.amountMinor can be negative; reconcile against totals.voidedAmountMinor.
    void callbackId;
    void event.voidId;
    void totals.voidedAmountMinor;
  },
  onDeclined: async ({ event }) => {
    void event.reason;
  },
  onPayload: async ({ provider, deliveryId, events }) => {
    // Runs for each verified delivery naming a known order, at least once, after its money is
    // written. `payload` is the stored projection, never payer identity.
    void provider;
    void deliveryId;
    void events;
  },
});
```

## Refunds, voids and cancels

Refunds, voids and cancels are admin actions (add `admin({ isAuthorized })` to `use`). Each one is
recorded on the order as a command before the provider is called, so money is never refunded twice
and never released on a guess. The rules behind this are in the
[design doc](docs/payments-design.md#money-rules).

```ts
import { PAYMENT_ERROR_CODES } from "better-auth-gcc-payments/payments/client";
import { authClient } from "./auth-client";

export async function refundOrHold(providerOrderId: string, merchantRefundId: string) {
  const { data, error } = await authClient.gccPayments.admin.refund(providerOrderId, {
    totalAmount: { amount: "10.00", currency: "SAR" },
    merchantRefundId, // stable, at most 50 characters, no surrounding whitespace
    reason: "Customer requested partial refund",
  });
  if (error?.status === 409 && error.commandId) {
    // REFUND_OUTCOME_UNKNOWN, MONEY_COMMAND_CONFLICT behind another stuck command, or
    // PROVIDER_DISCREPANCY holding this command: retry later, or have an operator resolve it.
    return { stuckCommandId: error.commandId };
  }
  if (error?.code === PAYMENT_ERROR_CODES.PROVIDER_DISCREPANCY.code) {
    // No command was created: the order is blocked until a consistent provider read.
    return { blocked: error.message };
  }
  return { data, error };
}
```

- **One reference, one command.** Retrying with the same `merchantRefundId` returns the first
  result without a second provider call. The same reference with a different amount or reason is
  `MONEY_COMMAND_CONFLICT`. A definitive refusal frees the reference: fix the input and retry with
  the same one.
- **One uncertain command per order.** While a command's outcome is unknown, other refunds, voids
  and cancels on that order answer `409 MONEY_COMMAND_CONFLICT` with the stuck command's
  `commandId`.
- **Unknown means 409.** When the provider's answer is lost (a timeout, a network error, a 5xx),
  the refund answers `409 REFUND_OUTCOME_UNKNOWN` with its `commandId`, and its amount stays
  reserved. Retry the same call, or let the sweeper settle it once the provider's records show what
  happened. For 60 seconds after an uncertain call, a retry sends nothing and answers the same code.
- **A refund the provider reports failed answers `200`** with `state: "failed"`.
- **Voids and cancels** (Moyasar only) answer `200` when the provider's reply settled them: a void
  with `{ providerOrderId, status, voidId }`, a cancel with `{ providerOrderId, status }`. The answer
  adds `discrepancy` when a block stands on the order after it. A void or cancel that is still
  pending answers `409 VOID_OUTCOME_UNKNOWN` or `409 CANCEL_OUTCOME_UNKNOWN` with its `commandId`:
  retry the same call after a minute.
- **`409 PROVIDER_DISCREPANCY`** means the provider reported money that does not add up. New
  refunds and voids are refused until a consistent read clears the block or an operator lifts it.
  It carries a `commandId` only when it holds an existing command, and names every refund frozen as
  a dispute in `disputedRefunds`.

Captures come from the payment itself: neither bundled provider supports manual capture, and there
is no capture endpoint. When the provider's sources disagree on a capture, the order books the
smaller amount and an operator decides the rest.

A command that stays unresolved, a refund the provider settled for less, and a discrepancy block
that persists all need an operator: see [Operations](docs/payments-operations.md).

## Scheduled reconciliation

Neither provider guarantees a webhook when a checkout expires, a pending refund settles, a refund's
response is lost, or a callback needs a retry. Call the sweeper from a cron job or worker (every 5
to 15 minutes, say). It is a `SERVER_ONLY` action, not reachable over HTTP, so call it through
`auth.api`:

```ts
import { auth } from "./auth";

export async function runPaymentSweeper() {
  // Defaults: { limit: 25, staleAfterMinutes: 15, maxAgeDays: 30 }
  return auth.api.gccPaymentsReconcilePending({ body: {} });
}
```

Each run delivers owed callbacks, re-reads due orders (blocked ones included, until a consistent
read clears them), and settles refund commands whose outcome was unknown once the provider's
records prove it. The result reports `checked`, `changed`, `failed`,
`commands { settled, unresolved }`, `unproven` and `callbacks { orders, delivered, failed }`. A
command that stays `unresolved`, or a refund counted as `unproven`, run after run needs an operator
([Operations](docs/payments-operations.md#stuck-commands)).

## Moyasar and Tap

| | Moyasar | Tap |
|---|---|---|
| Checkout (`providerOrderId`) | Hosted invoice; the paid payment is `providerPaymentId` | Hosted charge; once money moves on it, the charge is also `providerPaymentId` |
| Currencies | `SAR` by default; `AED`, `BHD`, `KWD`, `QAR`, `USD` when enabled on the account (`currencies`). No `OMR` | `SAR`, `AED`, `KWD`, `BHD`, `OMR`, `QAR`, `USD`, `EGP`, `JOD`, `EUR`, `GBP`; restrict to what the account enables with `currencies` |
| Methods | `card`, `mada`, `applepay`, `stcpay`, `samsungpay`, `sadad` (what the account enables) | `card`, `mada`, `applepay`, `googlepay`, `samsungpay`, `knet`, `benefit`, `qpay`, `omannet`; restrict with `methods`. A local method needs its home currency (`mada` SAR, `knet` KWD, `benefit` BHD, `qpay` QAR, `omannet` OMR) |
| Minimum amount | 100 minor units in every currency (1.00 SAR, 0.100 KWD) | 10 minor units (2-decimal currencies), 100 (KWD, BHD, OMR, JOD) |
| Partial refund | Yes (not SADAD) | Yes, unless the payment method refuses it |
| Refund amount precision | The currency's minor unit | Three decimals only for `BHD`, `KWD` and `OMR`, two for every other currency, `JOD` included. A JOD refund with a third decimal is refused locally with `INVALID_AMOUNT`, never rounded |
| Refunds per payment | **One**, partial or full; a second is `REFUND_LIMIT_REACHED` | Several |
| Void a paid payment | Yes, within about 2 hours, before settlement; not SADAD | No (`OPERATION_NOT_SUPPORTED`) |
| Cancel an unpaid checkout | Yes | No (`OPERATION_NOT_SUPPORTED`) |
| `allowedMethods` | Not enforceable: `ALLOWED_METHODS_NOT_ENFORCEABLE` | Exactly one method per checkout (not `stcpay`); more is `ALLOWED_METHODS_NOT_ENFORCEABLE` |
| Lost create or refund response | No idempotency: a lost create is found again by its reference and request key; a lost refund is settled from the payment's single refund | Same-key replay inside Tap's 24-hour `reference.idempotent` window, stopping 5 minutes early |
| Refund IDs | `<paymentId>:refund` for the payment's one refund; a failed or unknown request is `<paymentId>:refund-attempt:<requestKey>`, which never carries money | Tap's `re_…` IDs |
| Merchant metadata | Up to 27 keys; keys starting with `gcc_` are refused | Keys starting with `gcc_` are refused |
| Customer | Optional | `firstName` plus `email` or `phone` (`CUSTOMER_CONTACT_REQUIRED`) |
| Webhooks | Account-level, verified with `webhookSecret`; `ensureWebhook()` registers it | Sent per charge and refund, verified with the `hashstring` HMAC |
| Live keys | Only from allow-listed IPs | Standard HTTPS egress |

The `listProviders` endpoint reports the currencies, methods, minimums and capabilities your
configured instances have.

### Moyasar checklist

- **Allow-list your server's IP.** Live secret keys work only from IP addresses listed in the
  Moyasar dashboard; serverless hosts need a static egress IP.
- **Opt in only to the currencies Moyasar enabled** (`currencies`). The test entity accepts any
  currency, so the sandbox cannot tell you.
- **Register the webhook after deploying its route** (`ensureWebhook()`): Moyasar sends its one
  verification event at once and never retries it. Calling it on every boot is safe: it never
  deletes a webhook, and lists extra ones in `retained`.
- **Rotate the webhook secret with `ensureWebhook({ url, recreate: true })`** after the new secret
  is deployed on every instance. It deletes the old webhooks only once the new one is verified.
- **Confirm the one-refund limit on your live account.** Moyasar refunds have no idempotency key,
  so the engine re-sends an uncertain Moyasar refund, relying on Moyasar refusing a second refund
  of the same payment. The sandbox enforces this, but Moyasar does not document it.

Details: [`docs/providers/moyasar.md`](docs/providers/moyasar.md#merchant-checklist).

### Tap checklist

- **Set `merchantId` on a key shared by several sub-merchants.** With
  `tap({ secretKey, merchantId })` the adapter treats a charge or refund that reports another
  merchant's `merchant.id` as never this order's: `admin.verifyRefunds` reports it `foreign`, and
  order reads, refund searches, checkout recovery and webhook routing ignore it. Without
  `merchantId`, nothing is checked against a merchant. See
  [`docs/providers/tap.md`](docs/providers/tap.md#merchant-ownership).

Details: [`docs/providers/tap.md`](docs/providers/tap.md#merchant-checklist).

## Admin actions

Add `admin({ isAuthorized })` to `use` to enable operator endpoints. Every order-scoped action takes
the order's `providerOrderId` (a Moyasar invoice ID or a Tap charge ID). All paths are under
`/api/auth/gcc-payments/admin`.

| Client method | Endpoint | What it does |
|---|---|---|
| `admin.listOrders(query)` | `GET /orders` | Lists orders; filter by `provider`, `status`, `userId`, `orderReferenceId`, `providerPaymentId` |
| `admin.getOrder(id, { refresh })` | `GET /orders/:providerOrderId` | Reads any user's order, with `commands`, `openRefunds`, `discrepancy` and `remote` |
| `admin.getOrderByReferenceId(ref)` | `GET /orders/reference-id/:referenceId` | Finds any user's order by its reference |
| `admin.refund(id, body)` | `POST /orders/:providerOrderId/refund` | Refunds `totalAmount` under a `merchantRefundId` |
| `admin.void(id, body?)` | `POST /orders/:providerOrderId/void` | Voids a paid payment (Moyasar) |
| `admin.cancel(id, body?)` | `POST /orders/:providerOrderId/cancel` | Cancels an unpaid checkout (Moyasar) |
| `admin.reconcile(id)` | `POST /orders/:providerOrderId/reconcile` | Re-reads the provider and books what it shows |
| `admin.listWebhookEvents(query)` | `GET /webhook-events` | Lists inbox deliveries; filter by `status`, `provider`, `providerOrderId` |
| `admin.redeliverWebhookEvent(id)` | `POST /webhook-events/:id/redeliver` | Replays a stored delivery |
| `admin.resolveCommand(id, body)` | `POST /orders/:providerOrderId/resolve-command` | Records an operator's verdict on a stuck command |
| `admin.resolveRefundOwner(id, body)` | `POST /orders/:providerOrderId/resolve-refund-owner` | Assigns refunds to one command, or to none |
| `admin.resolveRefund(id, body)` | `POST /orders/:providerOrderId/resolve-refund` | Records what a refund really settled |
| `admin.resolveCapture(id, body)` | `POST /orders/:providerOrderId/resolve-capture` | Decides a disputed capture |
| `admin.amendCapture(id, body)` | `POST /orders/:providerOrderId/amend-capture` | Corrects an earlier capture decision |
| `admin.resolveDiscrepancy(id, body)` | `POST /orders/:providerOrderId/resolve-discrepancy` | Lifts a discrepancy block the provider confirmed |
| `admin.verifyRefunds(id, body)` | `POST /orders/:providerOrderId/verify-refunds` | Reads refunds by ID and books the verified ones |

When to use the resolution actions, and what each one answers, is in
[Operations](docs/payments-operations.md).

## Direct server client

For scripts, migrations, or support tools that talk to Moyasar or Tap without persistence, journals,
or callbacks, use `better-auth-gcc-payments/payments/server-client`. It needs neither Better Auth
nor Zod, though the bundled `./moyasar` and `./tap` adapters need `zod` at runtime. It also exports
`PaymentProviders`, the error classes and guards, `PAYMENT_ERROR_CODES`,
`formatAmount`/`parseAmount`, the custom adapter helpers (`withObservedOrder`, `observedOrderOf`,
`moneyParseMessage`, `identityRefusal`, `isIdentityRefusal`, `refundNotFound`,
`isRefundNotFound`), and the provider contract types.

```ts
import {
  PaymentProviders,
  createPaymentClient,
  formatAmount,
  isPaymentProviderError,
  isProviderValidationError,
} from "better-auth-gcc-payments/payments/server-client";
import { moyasar } from "better-auth-gcc-payments/moyasar";
import { tap } from "better-auth-gcc-payments/tap";

const client = createPaymentClient({
  providers: PaymentProviders({
    moyasar: moyasar({
      secretKey: process.env.MOYASAR_SECRET_KEY!,
      webhookSecret: process.env.MOYASAR_WEBHOOK_SECRET!,
    }),
    tap: tap({
      secretKey: process.env.TAP_SECRET_KEY!,
    }),
  }),
});

export async function inspectUpstreamOrder(invoiceId: string) {
  const order = await client.moyasar.fetchOrder(invoiceId);
  const byRef = await client.findCheckoutsByReference("moyasar", "order_123");
  const captured = formatAmount(order.capturedAmountMinor, order.totalAmount.currency);
  return { order, byRef, captured };
}

export async function refundOnTap(chargeId: string) {
  try {
    return await client.tap.refund(chargeId, {
      totalAmount: { amount: "5.00", currency: "SAR" },
      merchantRefundId: "script_refund_1",
      idempotencyKey: "script_refund_1",
    });
  } catch (error) {
    if (isPaymentProviderError(error) && error.rejected) return null;
    // A request or response that failed its schema: sanitized issues, never the raw error.
    if (isPaymentProviderError(error) && isProviderValidationError(error.cause))
      console.warn(error.cause.issues, error.cause.omitted);
    throw error;
  }
}
```

An optional operation is typed as present when the provider's type declares it (Moyasar:
`voidPayment`, `cancelCheckout`, `fetchRefund`, `findRefund`, `findCheckoutsByReference`; Tap: the
refund and checkout lookups), and as optional otherwise. Direct calls get the same local checks as
the plugin: a checkout below the provider's minimum is refused with `AMOUNT_BELOW_MINIMUM` before
anything is sent. Map keys must match each provider's `id`. The generic form
(`client.voidPayment("tap", …)`) rejects with `OPERATION_NOT_SUPPORTED` when the provider lacks the
operation. Payments your application tracks should go through the plugin endpoints instead.

## Custom provider adapters

The plugin talks to a provider only through `PaymentProvider` (exported with the contract types from
`./payments` and `./payments/server-client`). The money rules rest on these promises, which the
bundled adapters keep too:

- **Say how complete a read is.** `fetchOrder` returns every money operation the provider recorded
  up to the read. States may lag toward pending, never the reverse. When the read may be missing
  money, set `incomplete` to a reason and `incompleteKind`: `"gap"` (money may be missing for an
  unknown reason), `"limit"` (you stopped at a documented bound) or `"scope"` (narrower than the
  order by design). With reasons of more than one kind, list them all in `incompleteKinds`. A read
  without a kind counts as a gap. Only a complete read clears a block, ends discovery or allows an
  unattended refund re-send; a `"limit"` read can still be lifted by an operator.
- **Read a known refund your list omits.** A refund in `ctx.knownRefunds` that your list leaves out
  must be read on its own: report a `"gap"` when that read fails, a `"limit"` when only your read
  budget left it unread. When the provider answers that it does not exist, throw
  `refundNotFound(providerId, message, { cause })`: the read is then complete without it.
- **Prove a list row's identity before booking it.** When your lists can disagree with your records,
  book a list-only row without its own read only when the same read embeds that ID, or the order
  already books it in that state and amount. An aggregate total never stands in for a row.
- **Mark a disputed refund.** When copies of one refund show opposite final states, report it
  `pending` at the largest claimed success with `disputed: true`, and mark the read a `"gap"`.
- **Hand over what you read.** Results, lookups and refund reads can carry `order`: the order you
  read while doing the work. When a call fails, throw `withObservedOrder(id, error, order)`.
- **Mark refusals `rejected: true`** only when no request was sent or the provider answered that it
  did not apply the operation. A wrong `rejected` releases money a refund may have taken.
- **Type a discrepancy.** When the provider's own money does not add up, throw
  `new PaymentProviderError(id, message, { discrepancy: true, ... })` with `refundIds`, `voidIds`,
  `evidence`, `unexplained` and, for a disputed gross capture, `captures`. From `fetchRefund`, set
  `scope` to `"refund"` or `"order"`.
- **Declare capabilities you can prove.** `multipleRefunds: false`, `replayableRefundWindowMs`,
  `replayableCreateWindowMs` and `refundsCarryRequestKey: true` let the plugin re-send or attribute
  money without a person. A wrong flag can refund twice.
- **Say how sure a request key is.** Report a refund's `requestKey` with `requestKeyAttribution`:
  `"confirmed"` only for your refund call's own reply or a `findRefund` search that singled the
  refund out (omitting the field means `"confirmed"`), `"observed"` for every other read. An
  observed key never completes a command.
- **Check IDs before any request,** so a malformed ID never reaches a URL.
- **Prove a refund's owner in `fetchRefund`.** Verify that the refund belongs to the order, the
  merchant account and the mode. Otherwise throw `identityRefusal(providerId, message)`.
- **Keep payer identity out of `raw`, error messages and stored webhooks.** If you narrow the stored
  payload later, implement `projectWebhookPayload`; it must return its own output unchanged.
- **Webhook routing.** `resolveWebhookTarget` returns `{ providerOrderId, refund? }`. Return
  `refund` only when you read and validated it.

The [design doc](docs/payments-design.md#contract) holds the full contract.

```ts
import {
  PaymentPluginError,
  PaymentProviderError,
  withObservedOrder,
  type PaymentObservedOrder,
  type PaymentOrderState,
  type PaymentRefundArgs,
  type PaymentRefundResult,
  type ProviderContext,
} from "better-auth-gcc-payments/payments/server-client";

// Your provider's own client calls.
declare function fetchOrder(id: string, ctx: ProviderContext): Promise<PaymentOrderState>;
declare function sendRefund(id: string, args: PaymentRefundArgs): Promise<PaymentRefundResult>;
declare function toMinor(amount: PaymentRefundArgs["totalAmount"]): number;

export async function refund(
  providerOrderId: string,
  args: PaymentRefundArgs,
  ctx: ProviderContext,
): Promise<PaymentRefundResult> {
  const before: PaymentObservedOrder = await fetchOrder(providerOrderId, ctx);
  if (toMinor(args.totalAmount) > before.capturedAmountMinor - before.refundedAmountMinor)
    // Your own refusal: nothing was sent, and the read rides on the cause.
    throw new PaymentPluginError(
      "REFUND_EXCEEDS_CAPTURED",
      undefined,
      new PaymentProviderError("custom", "custom: the refund exceeds the refundable balance", {
        rejected: true,
        order: before,
      }),
      { rejected: true },
    );
  try {
    const sent = await sendRefund(providerOrderId, args);
    // The provider's direct reply to this request: its own key is confirmed.
    const replied = sent.operations;
    const result: PaymentRefundResult = {
      ...sent,
      ...(replied && {
        operations: replied.map((operation) =>
          operation.requestKey === args.idempotencyKey
            ? { ...operation, requestKeyAttribution: "confirmed" as const }
            : operation,
        ),
      }),
    };
    return result.order ? result : { ...result, order: before };
  } catch (error) {
    throw withObservedOrder("custom", error, before);
  }
}
```

## Error handling

Every endpoint error carries a machine-readable `code` from `PAYMENT_ERROR_CODES` (also on
`authClient.$ERROR_CODES`). On the server, inspect thrown errors with `isPaymentPluginError` and
`isPaymentProviderError`; the guards recognize errors from every entry point. When a provider
request or response failed its schema, the error's `cause` is a `ProviderValidationError`
(`isProviderValidationError`) with sanitized `issues` (`code` and `path` only) and the count of
`omitted` ones.

The operator decisions add `DECISION_STALE`, `NOTHING_TO_RESOLVE`, `CAPTURE_NOT_FOUND`,
`CAPTURE_BELOW_REFUNDS` and `BALANCE_INVARIANT`, explained in
[Operations](docs/payments-operations.md#error-codes).

```ts
import {
  PAYMENT_ERROR_CODES,
  isPaymentPluginError,
  isPaymentProviderError,
  isProviderValidationError,
  observedOrderOf,
} from "better-auth-gcc-payments/payments";

export function classifyPaymentError(error: unknown) {
  if (isPaymentPluginError(error)) {
    return {
      kind: "plugin" as const,
      code: error.code,
      rejected: error.rejected,
      // An adapter's refusal carries the order its preflight read on its `cause`.
      order: observedOrderOf(error),
    };
  }
  if (isPaymentProviderError(error)) {
    return {
      kind: "provider" as const,
      provider: error.provider,
      status: error.status,
      providerCode: error.providerCode,
      rateLimited: error.rateLimited,
      rejected: error.rejected,
      // The provider's money did not add up; the order is blocked (PROVIDER_DISCREPANCY).
      discrepancy: error.discrepancy,
      refundIds: error.refundIds,
      voidIds: error.voidIds,
      evidence: error.evidence,
      unexplained: error.unexplained,
      captures: error.captures,
      scope: error.scope,
      // The order the adapter read before it gave up. The plugin books it; a script can show it.
      order: observedOrderOf(error),
      // A schema failure: sanitized issues, never the raw validation error.
      validation: isProviderValidationError(error.cause) ? error.cause.issues : undefined,
    };
  }
  return { kind: "unknown" as const, fallbackCode: PAYMENT_ERROR_CODES.CHECKOUT_CREATION_FAILED.code };
}
```

## Coexisting with StreamPay

The StreamPay plugin stays unchanged on `.` and `./client` and can run beside `gccPayments` in the
same Better Auth instance and client:

```ts
import StreamSDK from "@streamsdk/typescript";
import { betterAuth } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { streampay, checkout as streampayCheckout } from "better-auth-gcc-payments";
import { streampayClient } from "better-auth-gcc-payments/client";
import { checkout, gccPayments, orders, webhooks } from "better-auth-gcc-payments/payments";
import { gccPaymentsClient } from "better-auth-gcc-payments/payments/client";
import { database } from "./database";
import { paymentProviders } from "./auth";

const streamClient = StreamSDK.init(process.env.STREAMPAY_API_KEY!);

export const combinedAuth = betterAuth({
  database,
  plugins: [
    streampay({
      client: streamClient,
      use: [
        streampayCheckout({
          products: [{ slug: "starter", productId: "your-payment-product-id" }],
          authenticatedUsersOnly: true,
        }),
      ],
    }),
    gccPayments({
      providers: paymentProviders,
      use: [
        checkout({
          resolveCheckout: () => ({
            totalAmount: { amount: "100.00", currency: "SAR" },
            description: "Order",
          }),
        }),
        orders(),
        webhooks(),
      ],
    }),
  ],
});

export const combinedClient = createAuthClient({
  plugins: [streampayClient(), gccPaymentsClient<typeof paymentProviders>()],
});
```

## License

[MIT](./LICENSE)
