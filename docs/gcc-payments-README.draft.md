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
| `better-auth-gcc-payments/payments` | Server plugin (`gccPayments`), sub-plugins (`checkout`, `orders`, `webhooks`, `admin`), money & error helpers |
| `better-auth-gcc-payments/payments/client` | Browser-safe Better Auth client plugin (`gccPaymentsClient`), `PAYMENT_ERROR_CODES`, constants, and types |
| `better-auth-gcc-payments/payments/server-client` | Direct provider client (`createPaymentClient`) for scripts and diagnostics, plus the error classes and guards, `PAYMENT_ERROR_CODES`, `formatAmount`/`parseAmount`, `PaymentProviders` and the operation contract types (`PaymentProvider`, `ProviderCapabilities`, `PaymentOrderState`, `PaymentRefundResult` and the rest). Needs neither Better Auth nor Zod, at runtime or in its type declarations |
| `better-auth-gcc-payments/moyasar` | Moyasar provider adapter (`moyasar`), `ensureMoyasarWebhook`, and low-level `MoyasarClient`. Needs `zod` at runtime (it validates provider responses), not Better Auth |
| `better-auth-gcc-payments/tap` | Tap provider adapter (`tap`), `verifyTapWebhook`, and low-level `TapClient` with its precision helpers (`tapChargeRequestDecimals`, `tapRefundRequestDecimals`). Needs `zod` at runtime, not Better Auth |
| `better-auth-gcc-payments` & `better-auth-gcc-payments/client` | Existing StreamPay plugin (unchanged; coexists with `gccPayments` in one Better Auth instance) |

> **Pre-rename note:** While published under `better-auth-streampay`, import the same subpaths from `better-auth-streampay/payments`, `better-auth-streampay/payments/client`, `better-auth-streampay/payments/server-client`, `better-auth-streampay/moyasar`, and `better-auth-streampay/tap`.

## Install

```bash
npm install better-auth-gcc-payments better-auth zod
```

Requirements:

- **Node.js** `>=20.19.0`
- **Better Auth** `^1.6.23` for the payments engine (guarded `incrementOne` updates; the StreamPay plugin remains compatible with `^1.6.0`)
- **Zod** `^3.24.0` or `^4.0.0`, for the payments engine and for the `./moyasar` and `./tap` adapters. A script that uses only `./payments/server-client` with your own provider needs neither Zod nor Better Auth
- **Database** with enforced unique constraints and atomic guarded updates (PostgreSQL, MySQL, SQLite). Better Auth's in-memory adapter is unsuitable for concurrent persisted payments.
- `@streamsdk/typescript` is only required if you import the StreamPay entry points (`.` or `./client`).

## Server setup

Add `gccPayments` to your Better Auth configuration alongside your database adapter and authentication settings.

This example assumes two application helpers that you implement:

- `getCustomerProfile(userId)` returns `{ firstName, lastName?, email?, phone? }`.
- `getProductForUser(userId, productId)` checks access and returns `{ sku, name, priceMinor }` (integer halalas for SAR).

Load all secrets from server environment variables. Both Moyasar and Tap infer test vs. live mode from the `sk_test_` / `sk_live_` prefix on `secretKey`.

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
            // callbacks"). `correction: true` lowers an earlier capture after an operator's decision
            // or downward amendment (`event.amountMinor` is negative): update your books, but don't
            // fulfill again.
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

Remove a provider from `PaymentProviders` if you only use one. Built-in keys must match each provider's `id` (`moyasar`, `tap`).

### Server-side pricing and customer precedence

- `resolveCheckout` is **required**. The checkout endpoint rejects client-supplied price, description, item, metadata, expiry, and redirect fields with `CHECKOUT_CLIENT_FIELDS_FORBIDDEN`.
- Throw `APIError` from `resolveCheckout` for expected validation or access errors (4xx). Any non-`APIError` thrown by `resolveCheckout` is logged and returned as HTTP 500 `RESOLVE_CHECKOUT_INCOMPLETE`.
- Customer details merge field-by-field in this order: `mapUserToCustomer` (or the user's Better Auth `name` + `email` by default) -> browser `input.customer` -> `resolveCheckout`'s `customer`. Return `customer` from `resolveCheckout` if payer identity must not be overridden by the browser.
- Tap requires `customer.firstName` plus either `email` or `phone` (`CUSTOMER_CONTACT_REQUIRED`).

### Database schema

Generate and apply your Better Auth schema before serving requests:

```bash
npx @better-auth/cli generate
```

The plugin adds two tables: `gccPaymentOrder` and `gccPaymentWebhookEvent`.

Rows written by pre-release builds of this plugin are not supported: the engine refuses an order
whose stored journals use an older format (it answers with an error that says so, and moves no
money) instead of migrating it. That includes an order blocked by a provider discrepancy under a
build before the block carried a `generation`. Recreate a test or sandbox database that a
pre-release build wrote.

Early consumers of the pre-release admin API should note what `openRefunds[].requestedMinor`
means: the refund's effective claim, not its reservation. A claim a partial decision covers can
read 400 with 25 settled and nothing reserved. Use `openRefunds[].reservedMinor` for the money the
order actually holds for the refund.

The order's money ledger (`appliedOperations`) is internal and may change between releases. Use the
order's columns and the admin order read for money. If a tool reads the stored ledger anyway, each
stored refund entry's `succeeded` is the amount the order books settled for that refund, and it is
omitted when the order books 0 settled (a dispute whose floor is 0, say). When the provider reported
a different success, for example while the refund is frozen as a dispute, the provider's report is
stored beside it under `reported`. No migration is needed: rows written before this rule keep the
provider's report in `succeeded` until their next write, and the engine reads both shapes the same
way.

## Client setup

Pass `typeof paymentProviders` (or `ProviderIds<typeof paymentProviders>`, imported from `better-auth-gcc-payments/payments`) as a type parameter to `gccPaymentsClient` to narrow provider IDs and shortcuts (`authClient.gccPayments.moyasar`, `authClient.gccPayments.tap`):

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

`better-auth-gcc-payments/payments/client` has zero server or Node imports and exports browser-safe constants (`PAYMENT_ERROR_CODES`, `PAYMENT_CURRENCIES`, `PAYMENT_METHODS`, `CANONICAL_STATUSES`) and types so frontend code never imports the server entry.

### Listing providers for a checkout picker

`GET /api/auth/gcc-payments/providers` lists the configured providers in configuration order, with
their `display` (name, logo, tagline), `supportedCurrencies`, `supportedMethods`,
`minimumAmountMinor` and the capabilities a UI needs (`partialRefund`, `multipleRefunds`,
`manualCapture`, `void`, `cancelPendingCheckout`, `enforcesAllowedMethods`). Pass `currency` (and
`amount`) to learn which providers can take a cart: each entry then has `available` and, when it
cannot, a `reason` (`currency_not_supported` or `amount_below_minimum`). The endpoint is public and
makes no provider call. Provider IDs are typed from your provider map:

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
| `paid` | The checkout already took the payment (`status` says how). `underpaid: true` means it holds less than the total (a partial capture, or a partial void) and `acceptPartialPayment` does not accept that | Show the receipt, or handle the shortfall when `underpaid` is set |
| `pending` | The checkout exists, but no page can be handed out right now (the payment is in progress, the page expired, or the provider could not be read) | Poll the order by `orderReferenceId` |
| `closed` | The checkout ended unpaid: `status` is `declined`, `expired`, `canceled`, `voided` or `closed` | Start a new purchase with a **new** `orderReferenceId` |

A declined or expired checkout is never reopened. After a decline, create a new `orderReferenceId`
for the payer's next try. Sending the same reference with a different amount, currency, provider,
owner or input is `CHECKOUT_CONFLICT`.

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

In a browser, `startCheckout` redirects automatically when `outcome === "payable"` unless you pass `{ redirect: false }`.

Provider shortcuts are also available for configured built-in providers (or any provider via `.provider(id)`):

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

An order's `status` follows its money, by precedence: `voided` once any reversal is recorded (the
refunded and voided amounts both stay on the order), else `closed` once the provider closed the
payment (it holds whatever is reported later), else `partially_refunded` or `fully_refunded`, else
`partially_captured` or `fully_captured`, else the provider's latest status (`new`, `authorised`,
`declined`, `expired`, `canceled` and so on). The same facts give the same status whatever order
they arrived in. To know whether an order is paid, use its amounts (`capturedAmountMinor` less
`voidedAmountMinor`), not its `status`.

An order's `failureReason` (and each attempt's) is the provider's own message for a declined or
failed payment, as its order read reported it: free text that can carry a payer's name. Show it to
the buyer it belongs to, but treat it as personal data elsewhere. Only the canonical webhook events
are code-only (see [Webhooks and callbacks](#webhooks-and-callbacks)).

## Return redirects

Neither Moyasar nor Tap signs redirect query parameters. The plugin routes payers through its own return endpoint (`/api/auth/gcc-payments/return/:provider/:token`), re-fetches the order server-side with your secret key, updates the database, delivers owed callbacks, and only then redirects the browser to your configured page:

| Destination | Default path | Query parameters appended |
|---|---|---|
| `successUrl` | `/payment/success` | `orderReferenceId` |
| `failureUrl` | `/payment/failure` | `orderReferenceId`, plus `code=UNDERPAID` or `code=AMOUNT_MISMATCH` when applicable |
| `cancelUrl` | `/payment/cancel` | `orderReferenceId` |
| `pendingUrl` | `/payment/pending` | `orderReferenceId` (omitted when the return token is unknown or invalid) |

Relative paths resolve against Better Auth's `baseURL`. If `resolveCheckout` returns URLs on another origin, allow-list that origin via `trustedRedirectOrigins` on `checkout()`.

When a payment captures less than the server-priced total, it is recorded as `partially_captured` and redirected to `failureUrl` with `code=UNDERPAID`. Set `acceptPartialPayment: true` (or a predicate) on `checkout()` to route it to `successUrl` instead. The same applies to the money a payment still holds after a partial void (the predicate's `capturedAmountMinor` is that amount); a fully voided payment always goes to `failureUrl`.

A payer who returns after the checkout was declined (or expired) is checked against the provider again, because a payment they just completed supersedes the earlier decline.

## Webhooks and callbacks

| Provider | Default webhook URL | Registration & verification |
|---|---|---|
| Moyasar | `/api/auth/gcc-payments/webhooks/moyasar` | Account-level webhook verified by `webhookSecret`; auto-responds to `webhook_verification` handshakes (`autoVerifyWebhooks: true`) |
| Tap | `/api/auth/gcc-payments/webhooks/tap` | Sent per charge and per refund (`post.url`); verified by HMAC-SHA256 `hashstring` using `secretKey` |

Tap cannot deliver webhooks to `localhost`: in development, expose your server through a public tunnel and set `baseURL` to it. A proxy, CDN or tunnel in front of the webhook route must pass Tap's `hashstring` header through unchanged, or every delivery fails verification.

For Moyasar, deploy your webhook route first, then register it idempotently during deployment or setup:

```ts
import { paymentProviders } from "./auth";

export async function registerMoyasarWebhook() {
  return paymentProviders.moyasar.ensureWebhook({
    url: "https://shop.example.com/api/auth/gcc-payments/webhooks/moyasar",
  });
}
```

The plugin records each verified delivery in its webhook inbox before acting on it, and retries and
operator redeliveries act on that record, never on a new body. For Tap and Moyasar the record is a
minimal projection, not the body the provider sent:

- **Tap.** A charge: `id`, `object`, `live_mode`, `status`, `amount`, `currency`, the plugin's
  references (`reference.order`, `reference.idempotent`), `transaction.created`,
  `transaction.expiry.period` and `transaction.expiry.type` (nothing else from `expiry`),
  `response.code` (present only when Tap sent a code), the source's `id` (a card token's redacted;
  an authorization `auth_…`, which Tap names as the source of a capture of authorized funds, is kept
  when it has Tap's own ID form), `object`, `type`, `payment_type` and `payment_method`, the one
  metadata key the plugin reads back (`metadata.gcc_expiry_minutes`), each embedded refund's `id`,
  `object`, `live_mode`, `charge_id`, `amount`, `currency`, `status` and `created`, the refund
  summary's `refund_amount`, `charge_amount`, `refunded_count` and remaining amount, and
  `merchant.id` (the charge's and each embedded refund's). A refund: those refund fields,
  `reference.idempotent`, `reference.merchant`, `merchant.id` and `response.code`.
  With `tap({ secretKey, merchantId })`, ownership is applied when the payload is stored: an
  embedded refund that reports another merchant is left out, and a charge or refund that reports
  another merchant keeps only its `id`, `object`, a refund's `charge_id`, and
  `merchant: { id: "[another merchant]" }` (no status, mode, amounts or embedded refunds); that marker
  survives every later projection, so the stored delivery maps to nothing. A `merchant.id` that is
  not a plain account ID is stored as `"[invalid id]"`, which never matches a configured merchant.
  `reference.merchant` is your refund reference, never the merchant account. The standalone
  `verifyTapWebhook(req, secretKey, merchantId?)` and `toTapCanonicalEvents(delivery, merchantId?)`
  apply the same rules when you pass the `merchantId` you configured; leave it out and nothing is
  checked against a merchant. The projection itself is not exported on its own: call
  `provider.projectWebhookPayload(payload)` on the `tap({ ... })` instance, which applies its
  configured `merchantId`.
- **Moyasar.** The event's `id`, `type`, `created_at` and `live`. A payment event: the payment's
  `id`, `status`, `amount`, `currency`, `captured`, `refunded`, `invoice_id`, timestamps, the plugin's
  own metadata keys (`gcc_order_reference`, `gcc_request_key`, and `gcc_locale` as `en` or `ar`;
  a payment or invoice with no metadata keeps Moyasar's `metadata: null` as it came),
  and its source's `type`, `company` and `response_code`. An invoice event: the invoice's `id`,
  `status`, `amount`, `currency`, timestamps and the plugin's metadata keys, and each of its payments
  as above.

Each kept value is checked for its type and domain before it is copied: object IDs have the
provider's own shape (Tap: a charge, authorization or refund ID is `chg_`, `auth_` or `re_` with a
body of letters, digits, `_` and `-`; a source is `src_` with lower-case letters and digits in
segments joined by `.` or `_` (`src_all`, `src_sa.mada`), a redacted card token `tok_[redacted]`, or
an `auth_` ID; another object's ID is a lower-case prefix of 2 to 10 letters, `_`, and up to 124
letters, digits, `_` and `-`; Moyasar: a UUID), statuses,
types and codes are short tokens, amounts are numbers (or Tap's decimal strings), timestamps are
epoch milliseconds (Tap) or ISO 8601 strings (Moyasar), Tap's expiry unit is `MINUTE` or `HOUR` (any
case), references are strings without control characters, and `gcc_locale` is `en` or `ar`. A value
that fails its check (a nested object, an array, free text where a code belongs) is dropped, never
copied as it came, with two exceptions that keep a fixed marker instead, so the mapping still sees
the field and refuses it: an ID of the wrong shape is stored as `"[invalid id]"` (a Tap ID keeps the
`chg_`, `auth_` or `re_` prefix it started with, as in `"re_[invalid id]"`, so the delivery is still
recognized as that object), and an expiry unit other than minutes or hours as `"unrecognized"` (no
deadline is derived from it). An object with nothing left is left out; an entry of a list the
mapping counts (a charge's embedded refunds, an invoice's payments) with nothing left is stored as
`{ "id": "[invalid id]" }`, never as an empty object, so the mapping still counts an entry it cannot
read.

The references (`reference.order`, `reference.idempotent`, `reference.merchant`, and Moyasar's
`gcc_order_reference` and `gcc_request_key`) are kept verbatim, because the plugin routes and matches
on them: they hold what was sent when the checkout or refund was created, which is the order
reference and request key the plugin derives, or the merchant refund ID you passed. Keep payer
details out of your order references and merchant refund IDs; the plugin cannot tell them apart from
a routing value.

Everything else is left out: payer identity (names, emails, phone numbers, card holder and billing
details), your own custom `metadata`, provider free-text messages (Tap's `response.message`,
Moyasar's `source.message`: a processor message can carry a name), descriptions, and settlement
fields outside the plugin's needs (Tap's `reference.gateway`, `reference.payment`, `acquirer`,
`receipt` and `card`; Moyasar's `fee`, `source.gateway_id` and `source.reference_number`). A declined
event's `reason` is therefore the provider's response code alone. That code-only guarantee covers the
canonical webhook events and the stored inbox payload, not the order: the order's own read keeps the
provider's message as `failureReason`, which is persisted on the order and appears in the public
order view, the admin order view and every callback's `order`. A processor message can carry a
payer's name, so treat `failureReason` as personal data when you export or log orders. For a
verified method, brand and last four digits, read the order (`order.paymentMethod` in callbacks). Each canonical event's `raw` is the same projection, and
rows an earlier version stored are projected again when they are read, so a redelivery passes the
same object to `onPayload` and to the event mapping. A custom adapter decides what is stored through
the `payload` its `verifyWebhook` returns, and can project older rows with `projectWebhookPayload`.

`onPayload` receives that stored projection (`payload`) and the canonical events (`events`). It runs
after every order the delivery names has been reconciled and its money written, so a failing hook
never holds back money. A throw fails the delivery, which stays retryable: the provider's
redelivery reconciles again without booking anything twice, and calls `onPayload` again until it
succeeds once. Money comes first: a delivery whose order read keeps failing (or keeps raising a
discrepancy) reaches `onPayload` only once a read succeeds. Fix the cause, then replay the delivery
(`admin.redeliverWebhookEvent`) or let the provider redeliver it. Before the hook starts, the plugin
renews its claim on the delivery with a write that only succeeds while the claim is still its own:
a worker whose claim lapsed during a slow reconciliation, and was taken over, stops there and never
enters the hook.

### Durable outbox callbacks

Register lifecycle callbacks on `webhooks()`. Although registered on `webhooks()`, they are **not webhook-only**: every path that records a verified fact (webhooks, return redirects, order refreshes, admin commands, and the sweeper) enqueues them in a durable outbox on the order row and delivers them at-least-once with backoff on failure. Always deduplicate external side effects with `callbackId`.

Every callback carries `totals`: the order's booked `capturedAmountMinor`, `refundedAmountMinor` and `voidedAmountMinor` after the write that owed it. Reconcile against `totals`, not against a running sum of `event.amountMinor`: callbacks run in order, so the last one you processed carries the totals of the latest write that owed you a callback. That is not always the order's current state: a later change may owe no callback you subscribed to (a released reservation, a status you have no handler for), and a callback may still be waiting for delivery. Read the order when you need its state now. `event.amountMinor` is the change. For a capture or refund it is the money newly booked for that operation: usually one callback each, and a later one for the same operation reports only what was added. `onVoided` reports a change in the order's booked void total. A void that arrives while a refund is still pending (or an operator's confirmed refund has not been read yet) books only what the payment still holds; once that refund fails or the reservation is released it books the rest, and `onVoided` fires again. A refund recorded after a void lowers what the void books, and then `event.amountMinor` is negative. An `onCaptured` with `correction: true` follows an operator's decision on a disputed capture below what the order had booked ([A disputed capture](#a-disputed-capture)), or a decision amended downward ([Amending a capture decision](#amending-a-capture-decision)): `event.amountMinor` is negative (the change), `totals` carry the corrected capture, and nothing was refunded or voided. An amendment upward is an ordinary movement: a positive `event.amountMinor`, without `correction`. `event.voidId` names the reversal that books most of the total. Each delivery has its own `callbackId`, and one `callbackId` always names one event: a capture's first announcement and each increase carry their own ID, a correction carries its number (`<provider>:captured:<captureId>:corrected:<n>`), and after a correction every later movement carries its number from the capture's sequence (`…:moved:<n>`), so a capture that returns to a total it had before is never mistaken for the earlier callback. The engine fails the write rather than reuse an ID for a different event. A refund that succeeds for less than it asked keeps the rest reserved until the provider reports the rest failed, or until an operator confirms the partial settlement as final and a read reports exactly that amount settled (see [A refund the provider settled for less](#a-refund-the-provider-settled-for-less)); that release fires `onRefundFailed` for the rest.

While a slow handler runs, the engine keeps renewing its claim on the work, so a retry does not start a second invocation as long as the renewals succeed. The same holds for `onPayload` and `checkout({ onCheckoutCreated })`. This narrows overlap; it does not rule it out. When a renewal fails (the database is briefly unreachable, the process stalls), the engine logs a warning and lets your handler finish, and once its claim lapses another worker may start the same work. A webhook worker checks its claim with a fenced write before `onPayload` starts: one that finds the delivery taken over answers `503` and never enters the hook. A crash after your handler's own effect redelivers it too. Every hook is at-least-once: deduplicate external side effects on `callbackId`, or on `deliveryId` for `onPayload`.

Record each `callbackId` and apply its `totals` in one database transaction:

- Store `callbackId` in a table with a unique constraint. If the insert finds it already there, the callback was applied before: do nothing.
- Write `totals` in the same transaction as that insert.
- Do external side effects (emails, shipping) after the commit, keyed on `callbackId`.

This also protects you from a stalled worker. A later callback runs only after the earlier one was delivered, so by then the earlier `callbackId` is recorded. A worker that stalled on the earlier callback and wakes up late fails its insert, and its older `totals` never overwrite newer ones.

In the sample, `db` stands for your own database client (a node-postgres-style `query` and a `transaction` helper):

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

export const paymentWebhooks = webhooks({
  onAuthorized: async ({ callbackId, orderReferenceId }) => {
    void callbackId;
    void orderReferenceId;
  },
  onCaptured: async ({ callbackId, orderReferenceId, event, totals, correction }) => {
    // event.amountMinor is the change; totals.capturedAmountMinor is the order's total. With
    // correction: true an operator lowered an earlier capture (a decision or a downward amendment)
    // and event.amountMinor is negative: apply the totals, but don't fulfill or send a receipt for it.
    const applied = await applyCallback({ callbackId, orderReferenceId, totals }, async (tx) => {
      if (correction) return;
      await tx.query("UPDATE shop_order SET fulfilled = true WHERE reference = $1", [orderReferenceId]);
    });
    if (applied && !correction) void event.captureId; // send the receipt here, after the commit
  },
  onRefunded: async ({ callbackId, orderReferenceId, event, totals }) => {
    // totals.refundedAmountMinor is the order's refunded total after this refund.
    await applyCallback({ callbackId, orderReferenceId, totals });
    void event.refundId;
    void event.state;
  },
  onRefundPending: async ({ event }) => {
    void event.refundId;
  },
  onRefundFailed: async ({ event }) => {
    void event.refundId;
  },
  onVoided: async ({ callbackId, event, totals }) => {
    // The booked void total changed by event.amountMinor, which can be negative.
    // totals.voidedAmountMinor is the order's booked void total now: reconcile against it.
    void callbackId;
    void event.voidId;
    void event.amountMinor;
    void totals.voidedAmountMinor;
  },
  onCanceled: async ({ orderReferenceId }) => {
    void orderReferenceId;
  },
  onExpired: async ({ orderReferenceId }) => {
    void orderReferenceId;
  },
  onDeclined: async ({ event }) => {
    void event.reason;
  },
  onStatusChange: async ({ from, to, orderReferenceId }) => {
    void from;
    void to;
    void orderReferenceId;
  },
  onPayload: async ({ provider, deliveryId, events }) => {
    // Runs for each verified delivery naming a known order, at least once, after its money is
    // written. `payload` is the stored projection, never payer identity. Use it for logging.
    void provider;
    void deliveryId;
    void events;
  },
});
```

## Scheduled reconciliation

Neither provider guarantees a webhook when a checkout expires, a pending refund settles, a refund's response is lost, or a failed callback needs retry. Call the sweeper from a cron job or worker on your server (for example, every 5–15 minutes). It is a `SERVER_ONLY` action: it is not reachable over HTTP, so call it through `auth.api`:

```ts
import { auth } from "./auth";

export async function runPaymentSweeper() {
  // Defaults: { limit: 25, staleAfterMinutes: 15, maxAgeDays: 30 }
  return auth.api.gccPaymentsReconcilePending({ body: {} });
}

export async function runLargerSweep() {
  return auth.api.gccPaymentsReconcilePending({
    body: { limit: 50, staleAfterMinutes: 10 },
  });
}
```

Each run delivers owed callbacks, re-reads due orders (including any whose refunds or voids are
blocked by a provider discrepancy, until a consistent read clears it), and settles refund commands
whose outcome was unknown when the provider's records prove it. The result reports `checked`, `changed`,
`failed`, `commands { settled, unresolved }`, `unproven` and `callbacks { orders, delivered, failed }`.
A command that stays `unresolved` run after run needs an operator (see
[Resolving a stuck command](#resolving-a-stuck-command)). `unproven` counts completed refunds
whose `merchantRefundId` match became ambiguous, or, on a provider that takes several refunds per
payment, rests on the `merchantRefundId` alone; each one keeps its amount reserved until its key,
its own reply or an operator proves it, and is counted on every run until then.

## Moyasar vs Tap

| | Moyasar | Tap |
|---|---|---|
| Checkout (`providerOrderId`) | Hosted invoice; the paid payment is `providerPaymentId` | Hosted charge; once money moves on it, the charge is also `providerPaymentId` |
| Currencies | `SAR` by default; `AED`, `BHD`, `KWD`, `QAR`, `USD` when enabled on the account (`currencies`). No `OMR` | `SAR`, `AED`, `KWD`, `BHD`, `OMR`, `QAR`, `USD`, `EGP`, `JOD`, `EUR`, `GBP`; restrict to what the account enables with `currencies` |
| Methods | `card`, `mada`, `applepay`, `stcpay`, `samsungpay`, `sadad` (what the account enables) | `card`, `mada`, `applepay`, `googlepay`, `samsungpay`, `knet`, `benefit`, `qpay`, `omannet`; restrict with `methods`. A local method needs its home currency (`mada` SAR, `knet` KWD, `benefit` BHD, `qpay` QAR, `omannet` OMR), and any other currency is refused before dispatch |
| Minimum amount | 100 minor units in every currency (1.00 SAR, 0.100 KWD) | 10 minor units (2-decimal currencies), 100 (KWD, BHD, OMR, JOD) |
| Partial refund | Yes (not SADAD) | Yes, unless the payment method refuses it |
| Refund amount precision | The currency's minor unit | Three decimals only for `BHD`, `KWD` and `OMR`, two for every other currency, `JOD` included (Tap's Create a Refund reference). A JOD refund with a third decimal (`1.001`) is refused locally with `INVALID_AMOUNT`, never rounded. Checkout amounts keep the currency's ISO decimals, three for JOD |
| Refunds per payment | **One**, partial or full; a second is `REFUND_LIMIT_REACHED` | Several |
| Void a paid payment | Yes, within ~2 hours before settlement; not SADAD | No (`OPERATION_NOT_SUPPORTED`) |
| Cancel an unpaid checkout | Yes | No (`OPERATION_NOT_SUPPORTED`) |
| `allowedMethods` | Not enforceable: `ALLOWED_METHODS_NOT_ENFORCEABLE` | Exactly one method per checkout (not `stcpay`); more is `ALLOWED_METHODS_NOT_ENFORCEABLE` |
| Lost create or refund response | No idempotency: a lost create is found again by its reference and request key; a lost refund is settled from the payment's single refund | Same-key replay inside Tap's 24-hour `reference.idempotent` window, stopping 5 minutes early |
| Refund IDs | `<paymentId>:refund` for the payment's one refund; a failed or unknown request is `<paymentId>:refund-attempt:<requestKey>`, which never carries money | Tap's `re_…` IDs |
| Which refund answers a refund command | The payment's one refund of that amount | Only a refund carrying the request's key (`refundsCarryRequestKey`), the command's own reply, or an operator; a dashboard refund reusing the `merchantRefundId` never does |
| Merchant metadata | Up to 27 keys; keys starting with `gcc_` are refused (the plugin's own) | Keys starting with `gcc_` are refused: the plugin records `gcc_expiry_minutes` there |
| Customer | Optional | `firstName` plus `email` or `phone` (`CUSTOMER_CONTACT_REQUIRED`) |
| Webhooks | Account-level, verified with `webhookSecret`; `ensureWebhook()` registers it | Sent per charge and refund, verified with the `hashstring` HMAC |
| Live keys | Only from allow-listed IPs | Standard HTTPS egress |

The `listProviders` endpoint reports the currencies, methods, minimums and capabilities your
configured instances actually have.

### Moyasar checklist

- **Allow-list your server's IP.** Live secret keys only work from IP addresses listed in the
  Moyasar dashboard; serverless hosts need a static egress IP.
- **Opt in only to the currencies Moyasar enabled** (`currencies`). The test entity accepts any
  currency, so the sandbox cannot tell you.
- **Register the webhook after deploying its route** (`ensureWebhook()`): Moyasar sends its one
  verification event at once and never retries it. Calling it on every boot is safe: it never
  deletes a webhook, and lists extra ones in `retained`.
- **Rotate the webhook secret with `ensureWebhook({ url, recreate: true })`,** after the new secret
  is deployed on every instance. It deletes the old webhooks only once the new one is verified.
  The same call cleans up duplicates. Follow the steps in
  [`docs/providers/moyasar.md`](docs/providers/moyasar.md#merchant-checklist).
- **Check the one-refund limit on your live account.** Moyasar refunds have no idempotency key.
  The engine re-sends an uncertain Moyasar refund automatically because a payment takes exactly one
  refund: a duplicate is refused with "already refunded" instead of refunding twice. That limit is
  verified in the sandbox, not documented by Moyasar. Before relying on unattended retries of
  partial refunds, confirm on a live account that a second refund of a partially refunded payment
  is refused. See [`docs/providers/moyasar.md`](docs/providers/moyasar.md#merchant-checklist).

### Tap checklist

- **Set `merchantId` on a key shared by several sub-merchants.** With `tap({ secretKey, merchantId })`
  the adapter checks merchant ownership everywhere: a charge or refund whose reported `merchant.id`
  is another merchant's is never this order's. The refund reader (`fetchRefund`) refuses it, so
  `admin.verifyRefunds` reports it `foreign` and books nothing. Order reads, refund searches,
  checkout recovery and webhook routing ignore it, and an order read reports a gap where such a row
  of the order's charge may stand for missing money. A refund that states no merchant is proven
  through its parent charge, which the adapter reads and checks; when that read fails, the refund is
  unreadable. Without `merchantId`, nothing is checked against a merchant, as before. See
  [`docs/providers/tap.md`](docs/providers/tap.md#merchant-ownership).

## Admin operations and retries

Add `admin({ isAuthorized })` to `use` to enable operator endpoints. Every order-scoped admin method takes the order's `providerOrderId` (a Moyasar invoice ID or Tap charge ID); an order reference has exactly one. `admin.getOrderByReferenceId` finds any user's order by its reference.

```ts
import { authClient } from "./auth-client";

export async function adminOperations(providerOrderId: string) {
  const orders = await authClient.gccPayments.admin.listOrders({
    status: "fully_captured",
    limit: 20,
  });

  const order = await authClient.gccPayments.admin.getOrder(providerOrderId, {
    refresh: true,
  });
  // What needs an operator: stuck commands, refunds still holding money, and a discrepancy block.
  const stuckCommands = order.data?.commands ?? [];
  const openRefunds = order.data?.openRefunds ?? [];
  const blocked = order.data?.discrepancy?.reason;
  // `remote.incomplete` is set when the provider read was partial (say, Tap's refund list failed):
  // what it lists is recorded, but it is not the provider's whole record. The order stays due for
  // another read. `remote.incompleteKind` says why: "gap" (money may be missing), "limit" (more
  // history than one read covers) or "scope" (a narrower read by design). Refunded or voided money
  // a read reported without an operation it could name is held on the discrepancy block
  // (`discrepancy.unexplained`) until an operator confirms it with the provider and lifts it with
  // `admin.resolveDiscrepancy`.
  void order.data?.remote?.incomplete;
  void order.data?.remote?.incompleteKind;
  const unexplained = order.data?.discrepancy?.unexplained?.refunds?.unexplainedMinor ?? 0;
  const sameOrder = await authClient.gccPayments.admin.getOrderByReferenceId("order_123");

  // Use a stable merchantRefundId (<= 50 chars, no leading/trailing whitespace).
  const refund = await authClient.gccPayments.admin.refund(providerOrderId, {
    totalAmount: { amount: "25.00", currency: "SAR" },
    merchantRefundId: "ref_order_123_1",
    reason: "Customer requested partial refund",
  });

  // Moyasar only. A void answers { providerOrderId, status, voidId }: `voidId` names the
  // reversal when the provider reports one. A cancel answers { providerOrderId, status }. When the
  // provider's reply settled the command, the answer is 200 with that outcome even if the read after
  // it failed, and it adds `discrepancy` when a block stands on the order after it.
  const voided = await authClient.gccPayments.admin.void(providerOrderId, {
    reason: "Duplicate capture",
  });
  const voidId = voided.data?.voidId;
  const canceled = await authClient.gccPayments.admin.cancel(providerOrderId);

  const synced = await authClient.gccPayments.admin.reconcile(providerOrderId);
  const webhookEvents = await authClient.gccPayments.admin.listWebhookEvents({
    status: "failed",
  });
  const redelivered = webhookEvents.data?.events[0]
    ? await authClient.gccPayments.admin.redeliverWebhookEvent(webhookEvents.data.events[0].id)
    : null;

  return {
    orders,
    order,
    stuckCommands,
    openRefunds,
    blocked,
    unexplained,
    sameOrder,
    refund,
    voided,
    voidId,
    canceled,
    synced,
    webhookEvents,
    redelivered,
  };
}
```

What an admin order read can ask of an operator:

| The order shows | What it means | What to do |
|---|---|---|
| An entry in `commands` | A refund, void or cancel whose outcome is unknown, or a match waiting for confirmation (`awaiting_reconciliation`) | Wait for the sweeper. If the sweeper keeps reporting it (`unresolved` or `unproven`), check the provider and use `admin.resolveCommand`, or `admin.resolveRefundOwner` when reads confirmed two requests' keys on one refund ([Resolving a stuck command](#resolving-a-stuck-command)) |
| An entry in `openRefunds` | A refund still holding money (open, or settled for less than it asked), a standing dispute or omission, or a partial decision a larger claim outgrew (with the `generation` that extends it), listed also when it reserves nothing (`reservedMinor: 0`) | Wait for the provider. If it settled for less and the provider treats that as final, use `admin.resolveRefund` ([A refund the provider settled for less](#a-refund-the-provider-settled-for-less)) |
| `openRefunds[].disputed` | The provider's evidence for the refund contradicts itself: copies with opposite final states (one says refunded, another failed), a failure that does not account for the claim, or a success above what was decided. The refund is frozen: the settled floor stays settled (`settledBeforeMinor`), the rest of the largest claim (`claimedMinor`) stays reserved, no terminal refund callback is sent, and new refunds and voids answer `409 PROVIDER_DISCREPANCY`, which names each disputed refund and its `generation` in `disputedRefunds` (also while `discrepancy` is null) | No read resolves it: provider reads may only raise the claim (under a new `generation`). Check the refund on the provider dashboard and record what it settled with `admin.resolveRefund`, naming `generation: disputed.generation`: any amount in `disputed.decidable` (from `settledBeforeMinor` to `claimedMinor`; `0` only when `settledBeforeMinor` is `0`). A generation that no longer stands answers `409 DECISION_STALE` with the current scope: read the order again. The decision is booked at once, on your word, and audited in `order.refundDecisions` ([A disputed refund](#a-disputed-refund)) |
| `openRefunds[].omittedAt` | A provider pass complete as a whole (every read answered, none bounded or with a gap), planned with this pending refund known at its current claim (`omittedClaimMinor`), no longer shows it. It still holds its money | Wait for the provider. If the provider confirms the refund never settled, record what it settled (its `settledMinor`, `0` when nothing settled) with `admin.resolveRefund`, naming `openRefunds[].generation`; only `omittedClaimMinor` is released, and the decision is audited in `order.refundDecisions` ([A pending refund the provider no longer lists](#a-pending-refund-the-provider-no-longer-lists)) |
| `openRefunds[].uncoveredMinor` | An earlier resolution or decision covered `coveredMinor` of the refund's claim, and the refund now claims more. The order reserves only the uncovered part; when the larger claim came after a decision, the refund is disputed again under a new `generation` | Wait for the provider's evidence on the larger claim (a refund that is not disputed moves on its own), or, when it is disputed, record what the refund settled with `admin.resolveRefund` and the new `generation`: an amount from `settledMinor` to `requestedMinor` decides the whole claim, audited |
| `discrepancy` | The provider reported money that does not add up; new refunds and voids answer `409 PROVIDER_DISCREPANCY` | Run `admin.reconcile`. If it stays, see [A block that persists](#a-block-that-persists): `admin.resolveRefund` for a partial refund (in `openRefunds`, in `discrepancy.refundEvidence`, or both) changes the balance it is checked against, and once the provider confirms the amounts, `admin.resolveDiscrepancy` lifts a block its reads can no longer clear. Commands the block holds are resolved separately and do not clear it |
| `discrepancy.unexplained` | A provider read reported refunded or voided money it could not tie to an operation it listed (a partial read, a refund whose ID cannot be read, or a new refund ID that only contradictory list rows show, one settled and one failed, with nothing to identify it: Tap; or a refund only an earlier read of the charge showed succeeded, while the charge read last and the list omit it and its own read does not book it: Tap). The money counts as spent, and new refunds and voids answer `409 PROVIDER_DISCREPANCY` | No read clears it, though the pass's `"gap"` clears on the next consistent read: confirm the money with the provider (on Tap, check the refund ID on the dashboard, or book it with `admin.verifyRefunds` once its own read answers), then lift it with `admin.resolveDiscrepancy` (see [A block that persists](#a-block-that-persists)) |
| `discrepancy.captures` | The provider's sources disagree on one payment's gross capture (Moyasar's payment record beside its invoice, say a manual capture of 500 beside a paid purchase of 1,000). The order books `provenMinor`, the smaller amount both support (or `bookedMinor`, when it booked more before the dispute); the rest (`claimedMinor`) is held out of refundable money and callbacks, and new refunds and voids answer `409 PROVIDER_DISCREPANCY` | Run `admin.reconcile`: it clears on its own only when the payment's record and the invoice both show exactly `provenMinor` and the order books exactly that. Otherwise ask the provider which amount was captured and record it with `admin.resolveCapture`, naming the capture's own `discrepancy.captures[id].generation` (not `discrepancy.generation`): any amount in `decidable` (bounded by `ceilingMinor`, the most the order can capture for it), audited in `order.captureDecisions`. When `decidable` is `null` with `rejectable`, no copy's capture can be booked (every copy claims more than the order can capture, or refunds no operator can release, settled or still pending at the provider, alone need more than any copy claims): deciding exactly `refundFloorMinor` rejects that evidence (audited with `rejectedEvidence: true`; give a `reason`), and a gross capture you verified is booked afterwards with `admin.amendCapture`. When it is `null` with `shortfallMinor`, refund reservations an operator can release (`releasableMinor`) need more than any copy claims: release at least `shortfallMinor` of them first: disputed or omitted refunds (`admin.resolveRefund`), unresolved refund commands and holds (`admin.resolveCommand`), or unexplained-refund holds (`admin.resolveDiscrepancy`). `admin.resolveDiscrepancy` never decides a capture ([A disputed capture](#a-disputed-capture)). A decision you got wrong is corrected with `admin.amendCapture` ([Amending a capture decision](#amending-a-capture-decision)) |
| `discrepancy.unshown` | A complete order read no longer shows settled refunds the order books ("booked but not shown by the provider"): it omits them, or shows them with less settled money. The order keeps them booked (an overstated refund only understates what you may still refund), and new refunds and voids answer `409 PROVIDER_DISCREPANCY` | Check each ID in `unshown.refundIds` with `admin.verifyRefunds` (a refund the provider does not know comes back `unreadable`) and on the provider dashboard, then lift the block with `admin.resolveDiscrepancy`, which acknowledges them. If the refunds show again (the provider's list lagged), the next complete read drops the hold on its own. See [Refunds the provider no longer shows](#refunds-the-provider-no-longer-shows) |
| `remote.incompleteKind: "gap"` | The last read may have missed money: a page or a refund's own read failed, copies of a refund disagree, or a new refund only the list shows could not be read on its own yet (Tap books such a refund only from its own read). What the read showed is booked; nothing in it proves the balance, so no refund is re-sent unattended and `admin.resolveDiscrepancy` refuses to lift a block on it. The order stays due for another read | Let the sweeper read again, or run `admin.reconcile`: Tap reads up to 25 refunds on their own per pass, so a long list of new refunds takes a few passes. For a refund the dashboard shows that keeps failing its read, check `remote.incomplete`, and book it with `admin.verifyRefunds` once its own read answers |
| `remote.incompleteKind: "limit"`, or a refund on the provider dashboard that the order lacks | The order read stopped at the adapter's documented bound (Tap: the newest 1,000 refunds of a charge, or a pass's budget of 25 refund reads), or the provider's list does not show the refund yet | Book the refund IDs with `admin.verifyRefunds` ([Booking refunds the list cannot reach](#booking-refunds-the-list-cannot-reach)). Mostly for Tap: Moyasar refund IDs are synthetic (`<paymentId>:refund`) and its order read always covers the invoice |

### How refunds, voids and cancels stay safe

Each refund, void or cancel is a command recorded on the order before the provider is called. The
engine follows a few rules so that money is never refunded twice and never released on a guess:

- **One reference, one command.** A refund is identified by its `merchantRefundId` (up to 50
  characters, no surrounding whitespace). Retrying the same call returns the first result without
  a second provider call. The same reference with a different amount or reason is
  `MONEY_COMMAND_CONFLICT`.
- **One uncertain command at a time.** While a command's outcome is unknown, other refunds, voids
  and cancels on that order answer `MONEY_COMMAND_CONFLICT`, with the stuck command's `commandId`.
- **Unknown means 409.** When the provider's answer is lost (a timeout, a network error, a 5xx),
  the refund answers HTTP `409` with `REFUND_OUTCOME_UNKNOWN` and the command's `commandId`, and
  its amount stays reserved, so it cannot be refunded again. Retry the same call, or let the
  sweeper run: either settles it once the provider's records show what happened. Two cases answer
  sooner. When the provider's error already carries a read that booked the refund (a Moyasar capture
  conflict after a lost refund reply, say), the call looks the request up at once, as the sweeper
  would, without sending it again: `200` with the saved result when the lookup proves the refund
  (any capture conflict stays on `order.discrepancy`, since `AdminRefundResponse` has no
  `discrepancy` field), `409 PROVIDER_DISCREPANCY` with the `commandId` otherwise. If the sweeper
  settles the same command while that lookup runs, the call answers `200` with the saved result
  instead, and any block the lookup recorded stays on the order. And when a refresh, a webhook or
  `admin.reconcile` shows a refund carrying the command's request key without confirming it (a Tap
  list row the adapter did not positively identify, a refund read on its own), or a failed refund
  whose observed key and amount could prove the request failed, it books what the read shows and
  runs that same lookup for the command; the command completes only when the lookup, a confirmed
  read, its own reply or an operator proves it. A lookup that answers inconclusive never completes
  it, whatever keys the order it carries states. A void or cancel
  whose own provider reply settled it answers `200` with that outcome (a void's `voidId`, a cancel's
  `status: "canceled"`), and a retry replays that answer. A read after it that fails is logged as a
  warning that says whether the order stays scheduled: it does while other money work is open (a
  pending refund or command, say); otherwise no further read is scheduled, since the void or cancel is
  already settled, so run `admin.reconcile` when you need the order read again. A void reply that
  newly proves a capture (Moyasar's reply to a void after an unread capture, say) books that capture
  with the reversal; when the reply and the read before it state two different positive captures, the
  smaller one is booked as proven and the capture is disputed (`discrepancy.captures`) for you to
  decide. A discrepancy block that stands after
  it is added to the answer as `discrepancy` (new refunds and voids still answer
  `409 PROVIDER_DISCREPANCY` until it clears). Only a void or cancel that is still pending answers
  `409` with `VOID_OUTCOME_UNKNOWN` or `CANCEL_OUTCOME_UNKNOWN` and its `commandId`: its answer was
  lost or did not settle it, and the read after it failed or does not show it yet, or a retry came
  while it may still be in flight. Retry the same call after a minute to verify it, or resolve
  it. A retry re-sends the void or cancel only if the order still allows it: a void retried after a
  refund was recorded (or while a discrepancy block stands) is not sent and answers the
  same `409` with the reason, and the command waits for a read or your resolution. The engine logs
  these as warnings that the outcome is unknown; only a real failure is logged as an error.
- **Waiting never releases money.** A reservation is released only on proof that nothing was
  refunded: the provider refused the first request, reports the refund failed, or an operator says
  so. A refused or throttled retry proves nothing about the first request, which may still land,
  so it keeps the amount reserved and answers `409`. A refund the provider reports as failed
  answers `200` with `state: "failed"`. On a provider that splits one refund request into several
  operations (neither Moyasar nor Tap does), a failed part can arrive before a paid part. A later
  paid part under the same confirmed key then reopens the failed command: retries of the same
  `merchantRefundId` replay `state: "pending"` (nothing is sent again) until the split settles, and
  `onRefunded` fires with the updated `totals`. Don't issue the refund again under a new
  `merchantRefundId` while a split command can still reopen (see "A failed refund reopened by a paid
  part" below).
- **A failure counts only at 0, the full amount, or the rest of a partial refund.** A provider
  answer that a refund failed releases its reservation only when that one answer reports 0, the
  amount the refund asked for, or (after the refund succeeded for less) exactly the rest, and
  records no other request's key or `merchantRefundId`. A failure of any other amount, or one
  naming another request, is not about this refund: the amount stays reserved. A refund that
  succeeds for less than it asked keeps the rest reserved until such a failure arrives, or until an
  operator confirms the partial settlement as final and a read shows exactly that amount settled.
  Moyasar reports `failed` only for a
  payment that was voided with nothing refunded; any other uncertain outcome is `unknown`, under
  the request's own ID (`<paymentId>:refund-attempt:<requestKey>`). Such an attempt ID never
  carries money: a refund that lands is always `<paymentId>:refund`.
- **A refund is sent again only when a duplicate is impossible:** inside Tap's 24-hour replay
  window, stopping 5 minutes before it closes so the retry cannot arrive late, or on Moyasar, which
  takes one refund per payment. Everything else goes to an operator. It is also sent again only
  after a complete read verified the balance: when any read of the recovery is cut at a provider's
  page limit (`"limit"`) or reports a gap, the command keeps its reservation and waits.
- **A request still on the wire is never sent twice.** For 60 seconds after an uncertain call
  ends, a retry answers `409` with the operation's unknown-outcome code and sends nothing.
- **A definitive refusal of the first request frees the reference.** Fix the input and retry with
  the same `merchantRefundId`.
- **A `merchantRefundId` match alone is provisional, and never enough on Tap.** Tap records the
  request's key on every refund the engine sends, and a refund made on Tap's dashboard can reuse
  your `merchantRefundId` and amount. So on Tap a refund command is answered only by a refund
  carrying its key, its own reply, or you; until then its amount stays reserved. On a provider
  that does not record the key, when the provider's record carries only your `merchantRefundId`,
  the engine completes the command from it but keeps checking: if a second refund under the same
  `merchantRefundId` shows up, the amount is reserved again and the command is listed as
  `awaiting_reconciliation` until you confirm, correct or deny the match (see below). On a custom
  provider that takes several refunds per payment, the same reference can carry a dashboard refund
  while your request is still on its way, so such a match keeps the command's amount reserved from
  the start, beside the matched refund, and lists it as `awaiting_reconciliation`. Only on a
  single-refund provider (Moyasar) does a unique match release it, since the payment cannot take
  both refunds. A refund carrying the command's key, or the command's own reply, replaces such a
  match on its own: the command's result names the right refund and the amount follows.
- **A provider refund belongs to one command.** A refund the provider recorded for another command is never taken
  as this one's result, on any path: the money is recorded, the command keeps its reservation and
  answers `409 MONEY_COMMAND_CONFLICT` for an operator.
- **A verified void is kept even if the next read fails.** When the provider's void reply reports
  the payment voided and names the reversal, the void is recorded and the command completes
  without waiting for another read, so a timeout on the follow-up read loses nothing.
- **Money that does not add up blocks refunds and voids.** If a provider read reports more money
  than the payment can hold (refunds beyond the capture, totals that contradict the operations),
  or an adapter rejects such a record (on a read, a refund lookup, a refund's preflight check or a
  reply), the engine records nothing from it, refuses new refunds, retried refunds and voids with
  `409 PROVIDER_DISCREPANCY` (the reason is in the message), logs a warning, and keeps re-reading
  the order. A retried refund or void is not sent while the block stands, whatever the provider's
  replay window, and a retry of a command the block holds answers `PROVIDER_DISCREPANCY` with that
  command's `commandId`, even within the 60 seconds after its last call. The block remembers the
  refunds and voids the rejected read showed with their IDs, the IDs a typed adapter error names,
  and the money each showed: for each refund, the largest settled amount and the largest requested
  amount, separately for the provider's own record of the refund and for list entries; for each
  void, its amount. A typed adapter error adds the money its own rejected read saw
  (`PaymentProviderError.evidence`). A rejection that names no ID and carries no money adds none. It clears on its own, but only with a read that was planned against that
  same block and reads each of those refunds again from the provider's own record of it (a lagging
  refund list cannot hide one), with nothing incomplete or contradictory in it; a read that started
  from an older copy of the order, or met a newer block, leaves it in place. The read must also
  account for the money: a refund the block saw succeed must read back succeeded for at least that
  amount, a void must be listed for at least its amount, and an answer with no money in it
  (`unknown` with nothing settled, which an older copy of a Moyasar invoice gives) explains nothing.
  What a refund must read back is capped at what the payment can still hold beside the money other
  refunds have settled: the capture, less each other refund's settled success (the larger of what
  the order records and what the same read shows succeeded). Pending requests, and voids (a void
  never reverses refunded money), do not lower it. A
  rejected read can report a refund no consistent read can repeat (a list entry above the capture);
  a read that shows the refund succeeded for that whole remaining capacity clears the block, and a
  smaller one does not. One exception: a success seen only in a list entry is answered by the refund's own record
  reporting it `failed`, for 0 or for the whole requested amount (a list can show a stale entry; a
  success the refund's own record reported is never answered by a later failure). When the block
  clears, what it kept is booked as if the rejected read had been accepted: a refund that settled
  for less than it asked keeps the rest reserved, and a failure for some other amount releases
  nothing. No server clock is involved. When a pass already knows the block, it rides in the same
  guarded write as the facts that pass writes (a reconciliation, a command's or a binding's write),
  so no release commits without it. A rejected observation that writes nothing else records the
  block in a write of its own: if that fails after retries, only the error log is left, and the
  next read that sees the bad money records it again. Admin order reads
  show it as `discrepancy` (`reason`, `generation`, `refundIds`, `voidIds`, and for support the money
  kept per refund in `refundEvidence` and per void in `voidEvidence`). A
  `409 PROVIDER_DISCREPANCY` that refused a new refund or void carries no `commandId`: no command
  was created, or the request was refused before it was sent and its command was released. Any
  `409 PROVIDER_DISCREPANCY` also names every refund frozen as a dispute on the order, with the
  generation `admin.resolveRefund` needs (`disputedRefunds: [{ refundId, generation }]`, on the client
  `error.disputedRefunds`). A dispute blocks on its own, so the order's `discrepancy` can be null
  while the 409 names one ([A disputed refund](#a-disputed-refund)). Wait for
  the sweeper or an admin `reconcile` to clear the block; if it persists, see
  [A block that persists](#a-block-that-persists) (the provider-confirmed exit,
  `admin.resolveDiscrepancy`, is there). When a block keeps an existing command
  unresolved, the `409` carries that command's `commandId`.
- **A partial provider read keeps the order due.** When a read is incomplete
  (`remote.incomplete` on admin reads; say, Tap's refund list failed), the engine records what it
  lists and keeps the order due for another read, even when nothing else is open: a refund missing
  from the failed list is found without a webhook or a call of yours. Reads that keep failing back
  off (5 minutes, doubling to 6 hours). One complete read afterwards is not the end of it: a list
  that just recovered can still lag, so the engine reads once more, at least 5 minutes later,
  before it stops. A provider that promises nothing about how fresh its lists are can still miss a
  refund past that; a webhook naming the refund, or a manual refresh, brings it in. A refund
  lookup that returns the order it read is recorded the same way, in the same write as the
  lookup's answer; one that returns no order keeps the order due too. So is the order an adapter
  read while performing a refund, void, capture or cancel, whatever the outcome: a success, a
  refusal (Moyasar's "already refunded" carries the invoice it read), or an unknown outcome (Tap's
  recovery search after a lost reply carries the charge and its refunds). Money it shows beside the
  operation, such as a dashboard refund, is booked in the same write as the outcome. When a refund
  reply fails with a provider discrepancy after its attached order booked the refund, and nothing in
  that order names your request (Moyasar refunds carry no request key), the refund call looks the
  request up at once, as the background recovery would, and answers the saved result when the
  provider's records prove it. It never sends the refund again; when the lookup proves nothing, the
  call answers as before (`409` with the `commandId`) and the background recovery settles it.
- **Money a read cannot explain blocks refunds and voids until you lift it.** A partial read
  reports totals that cover the operations it lists plus any money it saw without an operation it
  can name (a page it could not read, a refund whose ID cannot be read). That extra money, and money
  an adapter's typed error reports the same way (`PaymentProviderError.unexplained`), raises a hold
  on the discrepancy block: refunds and voids answer `409 PROVIDER_DISCREPANCY`, and the money
  counts as already spent. The hold requires a total: the money already booked when the read came
  in, plus the money it could not explain. Provider totals never go down, so the requirement only
  rises; a requirement above what the payment can hold is kept and flagged `exceedsCeiling` (one
  beyond safe integer precision is stored as the largest safe integer, flagged the same way), so
  the block always persists and stays yours to lift. No read clears such a hold on its own, however complete:
  a read can list a refund made after the hold beside an older one it still cannot see, and neither
  creation times nor totals can tell which money the hold stood for. Only an operator lifts it, with
  `admin.resolveDiscrepancy` after checking the provider (see
  [A block that persists](#a-block-that-persists)); the audit entry lists each hold with what the
  operator's fresh read counted. A block that also names refunds or voids still clears those parts
  on its own (below); only the unexplained part waits for you. Admin order reads show it as
  `discrepancy.unexplained` (`requiredMinor`, `unexplainedMinor`, `raisedAt`, informational, and
  `exceedsCeiling` when clamped, for refunds and voids). The cost: while the hold stands, a refund a
  later read books can be counted twice (once unexplained, once booked), and refunds and voids stay
  paused until you lift it. A refund lookup only reads: before a refund is sent again, the order's
  balance is verified with the lookup's own read when that read is complete, or a fresh full read of
  the order otherwise (a Tap search's read is always marked incomplete, so a Tap re-send always
  reads the order first), and if that read or its write fails, or any read the recovery made is not
  complete (the strongest kind across them decides), nothing is re-sent and the command waits for
  the next attempt. `admin.getOrder(id, { refresh: true })` also returns
  `remote.incomplete` when the provider's current read is partial.

### Refunds the provider no longer shows

The engine never retracts a refund it booked: a later read that omits it may only lag, and an
overstated refund can only make the order refuse a refund it could have sent, never send one twice.
But a complete read that omits a settled refund the order books, or shows it with less settled money
(a smaller success, a failure), is a contradiction an operator must see. Such a read raises the
block's **unshown-refund hold** (`discrepancy.unshown`): `refundIds` names each refund, and
`shortfallMinor` is how much settled refund money the order books beyond what the read accounted for.
The block's reason starts `gcc-payments: settled refunds booked but not shown by the provider` and
names up to three IDs (every block reason the engine writes itself starts with `gcc-payments: `; one
raised from an adapter's typed discrepancy keeps the adapter's message, such as `tap: …`). A refund the read still shows pending at the booked amount is a lagging read, not a shortfall.

- Only a reconciliation's own complete read raises it (`admin.reconcile`, the sweeper, a webhook's
  reconciliation), and only for refunds the order booked before that read started. An incomplete read
  raises nothing: it never shows that a refund is absent. A reconcile whose read raises only this
  hold still answers `200` with the order: the read itself succeeded, and the hold is on the order's
  `discrepancy` (new refunds and voids answer `409 PROVIDER_DISCREPANCY`).
- A later complete read that shows every one of them again drops the hold, and the block with it when
  nothing else stands on it. An ordinary clearing read leaves it standing otherwise.
- To clear it yourself, check each ID with `admin.verifyRefunds` (Tap answers "Refund id not found"
  for a refund it does not have, reported `unreadable`) and on the provider dashboard, then lift the
  block with `admin.resolveDiscrepancy`. The lift acknowledges the refunds the hold named: they stay
  booked, a later read that omits them raises nothing, and the audit entry lists them
  (`resolution.unshown`). If the provider shows the refund but with less money, contact the provider
  before you lift: the order keeps the larger amount booked.

The live sandbox round that found this (a rewritten Tap refund list) is in
[the Tap guide](docs/providers/tap.md#live-sandbox-round-11-f11-1).

### A block that persists

A `discrepancy` that a fresh `admin.reconcile` keeps showing means the provider still reports money
the engine cannot account for.

**Which blocks clear on their own.** A block that names refunds or voids (`refundIds`, `voidIds`)
clears with the first consistent read that accounts for the money it kept for them (the rules
above). Four kinds do not clear with an ordinary consistent read; each needs you to lift it with
`admin.resolveDiscrepancy` once the provider confirmed the amounts, unless noted:

- **Unexplained money** (`discrepancy.unexplained`), whatever later reads show. On a block that
  also names refunds or voids, those parts still clear on their own and the block then holds only
  the unexplained part until you lift it.
- **Settled refunds the provider no longer shows** (`discrepancy.unshown`). The one exception: a
  later complete read, planned after the order booked them, that shows every one of them again
  drops the hold on its own ([above](#refunds-the-provider-no-longer-shows)).
- **A disputed capture** (`discrepancy.captures`). A lift never decides it: the block stays on the
  capture, and `admin.resolveCapture` records the gross capture you confirmed
  ([A disputed capture](#a-disputed-capture)). The one exception: a later complete read in which the
  payment's own record and the invoice both show exactly `provenMinor`, while the order books exactly
  that, clears it on its own.
- **A one-off corrupt provider read**: an adapter's typed error that kept an impossible amount as
  evidence (a refund above the capture, a malformed record). No later read repeats that amount, so
  the block keeps waiting for money that never moved. While the read itself meets such money, `admin.reconcile` answers
`409 RECONCILE_FAILED` (whether the engine or the adapter rejected it): retrying it as-is does not
help. A `502 RECONCILE_FAILED` is a provider or network failure that a retry may fix: a typed
provider error, or a plain network exception from the adapter's read (a `fetch` failure). Check, in
this order:

1. **A refund the provider settled for less and treats as final.** If `openRefunds` lists it, or
   `discrepancy.refundEvidence` shows it with a `requestedMinor` above its settled `amountMinor`,
   resolve it with `admin.resolveRefund` (see
   [A refund the provider settled for less](#a-refund-the-provider-settled-for-less)). It changes
   the balance the provider's read is checked against; the next consistent read clears the block.
   The same refund can appear in both places: the order's record in `openRefunds`, and a larger
   request or settlement the block kept in `discrepancy.refundEvidence`. The call judges your amount
   against the larger request across both and against the settlement the order has booked; a
   disputed settlement kept only on the block does not stop a lower decision. Compare the dashboard
   amount with both before you call. A refund the order records keeps your decision on its own
   record; a refund only the block knows is accepted too, and your decision is held on the block
   (`refundEvidence[id].finalSettledMinor`) and applies when the block clears, only if the provider
   then reports exactly that amount settled. A decision held on the block stays there until the
   block clears, also once the order books the refund; `openRefunds` then lists the refund with the
   `generation` that extends the decision. Commands in `commands` that the block holds are
   resolved separately, once you have verified them, and resolving them does not clear it.
2. **A read that keeps failing.** If the provider's API is refusing the engine (credentials,
   access), restore access and run `admin.reconcile` again. `discrepancy.generation` changes on
   every new rejection and every rise of an unexplained hold, so compare it between reads to tell a
   standing block from a new one.
3. **A refund or void the provider no longer acknowledges, or reads back with less money.** If a
   refund named in `discrepancy.refundIds` now answers that it does not exist, or its own read keeps failing, the
   block stays. It also stays when the refund's own read answers 200 with less than the block kept
   (after the capacity cap above): `unknown` or nothing settled, a smaller settled amount than
   `discrepancy.refundEvidence` shows, or `failed` after its own record reported it succeeded. A
   void named in `discrepancy.voidIds` that the read does not list, or lists below its amount in
   `discrepancy.voidEvidence`, keeps the block too. Take it up with provider support and send
   `providerOrderId`, `discrepancy.reason`, `discrepancy.refundIds`, `discrepancy.voidIds`,
   `discrepancy.refundEvidence`, `discrepancy.voidEvidence`, and `remote.incomplete` if an admin
   read shows it.
4. **Money no read lists.** If `discrepancy.unexplained` stands, the provider reported refunded or
   voided money without an operation the order can name. It waits for you whatever later reads
   show. Ask provider support which operations make up that money, and send `providerOrderId`,
   `discrepancy.reason`, `discrepancy.unexplained` (`requiredMinor`, `unexplainedMinor`, and
   `exceedsCeiling` if set) and `remote.incomplete` from `admin.getOrder(id, { refresh: true })`.
   When they confirm it, check that a fresh admin read lists those operations, then lift it (step 5).
   The audit entry records, for each hold, `requiredMinor` against `countedMinor` (what your read
   listed of that kind of money), so a lift on money the read did not show is visible later.
5. **Lift it once the provider confirms the amounts.** Some blocks cannot clear on their own:
   unexplained money always needs you, and so does a rejected read that reported money no later
   read will repeat: a list entry for more than the refund really moved, say, a Moyasar invoice
   read showing refunded money that a later read now answers as `unknown` with 0, or a requirement
   no read can reach. When provider support has
   confirmed what each refund and void in the block really is, and a fresh admin read shows exactly
   that, lift the block with `admin.resolveDiscrepancy`, passing the block's `generation` and your
   reason (below). The same call acknowledges an unshown-refund hold (`discrepancy.unshown`) once
   you checked its refunds.

```ts
import { authClient } from "./auth-client";

/** Run only after provider support confirmed the real amounts of every refund and void the block names. */
export async function liftConfirmedBlock(providerOrderId: string, ticket: string) {
  const { data: order } = await authClient.gccPayments.admin.getOrder(providerOrderId, {
    refresh: true,
  });
  const block = order?.discrepancy;
  if (!block) return null; // nothing to lift
  const lifted = await authClient.gccPayments.admin.resolveDiscrepancy(providerOrderId, {
    generation: block.generation,
    reason: `Provider support confirmed the amounts (${ticket})`,
  });
  // On success: `lifted.data.outcome` is "lifted" (your call waived what the read could not show, and
  // always when the block held unexplained money or an unshown-refund hold) or "covered" (the read
  // accounted for everything, an ordinary clear). `lifted.data.resolution` lists each refund and void
  // that read back below what the block kept, every unexplained hold with what the read counted, and
  // the unshown refunds it acknowledged (`unshown`); `lifted.data.order.discrepancyResolutions` keeps
  // every lift for audit.
  return lifted;
}
```

This calls `POST /api/auth/gcc-payments/admin/orders/:providerOrderId/resolve-discrepancy`. It is
not a force-clear: the call reads the provider again and lifts the block only if its order read is
complete (`remote.incomplete` unset) or bounded by the adapter's documented limit
(`remote.incompleteKind: "limit"`), no read of the pass reports a gap (the order read, and every
order a refund's own read or a refund lookup returned), every required refund's own read answered,
the reads are consistent (the engine accepts their money), they read every refund and void the block
names, and the only thing missing is the money the block kept for them or held as unexplained. All
reads of the pass count together: a refund read whose order stopped at a bound makes the pass
bounded too. The write books what the read shows,
as any read would, and applies the refund decisions you recorded with `admin.resolveRefund`, even
for a refund the rejected read claimed more for. It moves no money: every refund request the block
kept open stays reserved, and command reservations stay. It records an audit entry (`resolution`,
and the order's `discrepancyResolutions`): an `id`, the block's generation and reason, yours, the
admin who made the call (`actor`), the time, `covered` when the read accounted for everything, and
for each refund or void that read back below what the block kept, both amounts (`refunds`,
`voids`; a refund met only through the capacity cap is listed in `capped`), for every
unexplained hold you lifted, the required money and what your read counted (`unexplained`), whether
or not the read reached it, the unshown-refund hold you acknowledged (`unshown`: its `refundIds`
and `shortfallMinor`), and the disputed captures the block still holds after the lift (`captures`:
`provenMinor` and `claimedMinor` per capture ID; decide each with `admin.resolveCapture`). An
acknowledged refund stays booked; the acknowledgement covers at most the
settled amount the hold reviewed for that ID, so a later read that omits it raises nothing, but if
the order books more settled money for the same refund ID (before or after you lifted), a complete
read that omits it raises a new hold. A read the provider adapter bounded (`remote.incompleteKind: "limit"`: a
Tap charge with more than 1,000 refunds, say) can still be lifted, and the entry records every bound
the pass's reads stopped at as `partialRead`, so the audit shows the lift rested on a partial read. A
bounded read is the one thing the lift accepts that ordinary reconciliation does not: it never
clears a block by itself, never ends discovery and never lets a refund be re-sent unattended, so the
order stays due for discovery, backing off to one read every 6 hours. Lifting clears the block, not
discovery. Tap reads the newest 1,000 refunds of a charge, and reading again from the newest cannot
promise to find an older refund only its list shows: refunds past the bound are never booked from
the list. Book them by ID with `admin.verifyRefunds` ([Booking refunds the list cannot
reach](#booking-refunds-the-list-cannot-reach)). Errors:

- `404 DISCREPANCY_NOT_FOUND`: no block stands. An ordinary reconciliation may have cleared it
  while your call was reading. A retry after a lost response answers this too, not success: check
  `order.discrepancyResolutions` for your lift (your `reason`, your `actor`) to confirm it landed.
- `409 DISCREPANCY_CHANGED`: `generation` is not the order's current block (read the order again: a
  new rejection or a rise of its unexplained hold replaced it), or another admin's call resolved
  this generation first. The call does not retry against a newer block.
- `409 DISCREPANCY_UNRESOLVED`: the reads cannot lift it (a read in the pass may be missing money, a
  `"gap"` or an incomplete read with no kind; the order read is incomplete for another reason than
  the documented bound, such as a `"scope"`; a required refund's read failed or it does not list a
  required void; or its money still does not add up, which raises a new block).
- `502 RECONCILE_FAILED`: the provider read itself failed.

Only the call whose write landed answers `200`. The risk you accept is the provider's word: if a
refund really moved the larger amount the block kept, or the unexplained money was real, the order
now counts less refunded than the provider did, until a read reports it. So lift only on the
provider's written confirmation, and keep the ticket in `reason`.

If the provider cannot confirm the amounts (a refund ID that will never read back, say), don't lift
the block: lifting on a guess could allow a second refund of money that may already be gone.
Handle further refunds for that one order in the provider dashboard. Other orders are not
affected.

### Booking refunds the list cannot reach

Some refunds never show up in the order read: the tail past an adapter's documented bound (Tap reads
the newest 1,000 refunds of a charge), or a refund the provider's list does not show yet. The
plugin cannot discover a refund it has never seen until another read, a webhook delivery naming it,
or you show it the ID. When the provider's dashboard or support gives you the refund IDs, book them:

```ts
import { authClient } from "./auth-client";

export async function bookRefundsByID(providerOrderId: string, refundIds: string[]) {
  const verified = await authClient.gccPayments.admin.verifyRefunds(providerOrderId, {
    refundIds,
    reason: "Refunds past the 1,000-refund list bound, IDs from the Tap dashboard",
  });
  // Each `refundId`: "booked" (read on its own, checked against this order and booked),
  // "inconclusive" (read and checked, but no money and no failure: nothing to book), "unreadable"
  // (the read failed) or "foreign" (another refund, order, currency or merchant), with a `reason`
  // for all but "booked".
  return verified.data?.refunds;
}
```

This calls `POST /api/auth/gcc-payments/admin/orders/:providerOrderId/verify-refunds` with the same
admin authorization as `resolveDiscrepancy`. `refundIds` takes at most 50 items as submitted, before
duplicates are removed. It needs the adapter's `fetchRefund` (both bundled adapters have it);
otherwise it answers `400 OPERATION_NOT_SUPPORTED`. The plugin reads each ID with the provider's own
refund endpoint, checks the answer is that refund, of this provider order, in the order's currency,
and books every verified refund in one guarded write, as a reconciliation would book the same read:
a refund already booked in that state books nothing again, and the callbacks a newly booked refund
owes are delivered. Mostly for Tap: Moyasar's refund IDs are synthetic (`<paymentId>:refund`) and
its order read covers the whole invoice.

Each answer in `refunds` names its `refundId` and an outcome:

- `booked`: the read passed every check and the write recorded it, with the state and amount shown.
- `inconclusive`: the read passed every check but showed no money and no failure (Moyasar answers an
  unknown refund of 0 for a payment that has not settled), so nothing was recorded. `state` and
  `amountMinor` say what the provider reported.
- `unreadable`: the read failed: a transport failure, an unreadable body, a typed discrepancy, or an
  adapter refusal that is not about identity.
- `foreign`: the read answered for another refund, another order, another currency or another
  merchant account. This covers the plugin's own checks and an adapter's identity refusal
  (`isIdentityRefusal`): both bundled adapters refuse a refund of another charge or invoice inside
  `fetchRefund`, and Tap with `merchantId` refuses another merchant's refund.

The order an adapter read to answer (Moyasar reads the invoice, on success and on refusal) is checked
like any observation (checkout identity, amount, currency) and booked in the same write, so a sibling
refund or a capture it shows is not lost, and a named refund is judged against a capture first seen
there. An incomplete or unusable one records the discovery marker in that write. One whose money does
not add up, or a typed discrepancy a named read raised, raises the order's block in that same write;
the block requires the named ID when the discrepancy is about that refund. The same successful write
appends an audit entry to `order.refundVerifications` (an `id`, the admin as `actor`, the time, your
`reason`, each refund's outcome with the state and amount of a booked or inconclusive one). Only
`booked` refunds change the balance.

It moves no money and lifts nothing: it never sends a refund, never clears a discrepancy block and
never ends discovery. What it books is provider evidence, which the next reconciliation (or your
`resolveDiscrepancy`) weighs like any read. A bounded order still never re-sends a refund
unattended. If the verified refunds do not add up with the order (more refunded than captured), the
call answers `409 PROVIDER_DISCREPANCY` and books nothing; no audit entry is written, because only a
successful batch write appends one. The order's block records the reads in a write of its own, and
the 409 message says whether that write succeeded ("a discrepancy block now records the reads") or
failed (the next read that sees the discrepancy records it again).

### Resolving a stuck command

- **When to act.** The sweeper reports the command as `unresolved` run after run, and retries keep
  answering `409`.
- **Find it.** Admin order reads list unresolved commands in `commands`. The `409` names the
  command in `error.commandId`.
- **Resolve it.** Check the payment on the provider dashboard, then record what you found with
  `admin.resolveCommand`.

```ts
import { PAYMENT_ERROR_CODES } from "better-auth-gcc-payments/payments/client";
import { authClient } from "./auth-client";

/** Refunds, and keeps the stuck command's ID when the outcome is unknown. */
export async function refundOrHold(providerOrderId: string, merchantRefundId: string) {
  const { data, error } = await authClient.gccPayments.admin.refund(providerOrderId, {
    totalAmount: { amount: "10.00", currency: "SAR" },
    merchantRefundId,
  });
  if (error?.status === 409 && error.commandId) {
    // REFUND_OUTCOME_UNKNOWN, MONEY_COMMAND_CONFLICT behind another stuck command, or
    // PROVIDER_DISCREPANCY holding this command: retry later, or verify it on the provider
    // dashboard and resolve this command.
    return { stuckCommandId: error.commandId };
  }
  if (error?.code === PAYMENT_ERROR_CODES.PROVIDER_DISCREPANCY.code) {
    // No command was created: the order is blocked until a consistent provider read.
    return { blocked: error.message };
  }
  return { data, error };
}

/** What the operator confirmed with the provider, never inferred from what they could not find. */
type Verified =
  | { outcome: "applied"; refundId?: string; refundIds?: string[] }
  // `disownRefundIds`: refunds that carry the command's key only as observed and that you verified
  // are not this command's (see "Disowning an observed-only refund" below).
  | { outcome: "not_applied"; disownRefundIds?: string[] };

export async function resolveStuckRefund(
  providerOrderId: string,
  merchantRefundId: string,
  verified: Verified,
) {
  const { data: order } = await authClient.gccPayments.admin.getOrder(providerOrderId);
  const stuck = order?.commands.find(
    (command) => command.operation === "refund" && command.reference === merchantRefundId,
  );
  // `inFlight`: its request may still be landing (also when a read completed the command during its
  // dispatch: a provisional reference match, a reopened hold). Disable resolution while it is true.
  if (!stuck || stuck.inFlight) return null; // nothing to resolve, or wait a minute or two and retry

  // "applied": the refund exists; the command completes. "not_applied": the provider confirmed
  // the request never applied (it failed, or never reached them). It releases the reservation and
  // frees the reference.
  return authClient.gccPayments.admin.resolveCommand(providerOrderId, {
    commandId: stuck.id,
    ...verified,
  });
}
```

Use `not_applied` only on affirmative evidence that the refund never happened: the provider shows
the request failed, or its support confirms the request never arrived. A refund that is missing
from the dashboard is not that evidence. The request may still be in transit, or the dashboard and
list endpoints may lag, and releasing the reservation then lets the amount be refunded again while
the original lands. When all you can see is absence, leave the command unresolved: its amount stays
reserved, the sweeper keeps re-reading the provider and settles the command once the refund shows
up, and if it never does, ask the provider to confirm the request's status before you release it.

This calls `POST /api/auth/gcc-payments/admin/orders/:providerOrderId/resolve-command`. Your word
moves no money: the endpoint then re-reads the provider, which records what really happened.

While a refund command stays pending, every sweep and refresh of its order looks the request up.
On Tap, the lookup reads the refund that states the command's key on its own (one refund GET) to
confirm it; when that refund can never confirm the key (its record states another key or amount),
each lookup costs that one GET until the command settles or you resolve it.

- **After `applied`,** the command shows as `awaiting_reconciliation` until a provider read records
  the refund. Its amount stays reserved and the order keeps being re-read, so a provider outage
  loses nothing.
- **Naming the refund.** On a provider that takes several refunds per payment (Tap, or a custom
  adapter), pass the refund's ID as `refundId` whenever it does not carry the request's key: an
  `applied` hold without named IDs is not cleared by a `merchantRefundId` match alone, since another
  refund can carry the same reference. On a single-refund provider such as Moyasar the
  `merchantRefundId` still matches. If the refund carries neither the key nor the
  `merchantRefundId`, pass its ID on any provider. If the provider split
  the refund into several operations, pass all of their IDs as `refundIds` (`refundId` and
  `refundIds` are merged into one set of at most 1,000), parts that failed included: the amounts
  every part asked for must add up to the command's, and the command settles at the sum of the
  parts that succeeded. A failed part that reported 0 before any read saw its amount can never add
  up. When any failed part you name is such a part (others may have been seen at their amount), the
  set is accepted if it includes every recorded refund carrying the command's confirmed key and at
  least one live part, and what the parts asked to move (the live parts, plus each failed part a
  read saw at its amount) stays below the command's amount. The command then settles at its live
  parts. If a live
  refund under its confirmed key shows up later that the result does not name, the command reopens
  (see "A failed refund reopened by a paid part" below). Refund IDs go only with `applied`:
  `not_applied` with any answers `400`.
- **On Tap, a named refund must carry the request's key.** Every refund the engine sends to Tap
  records it, and a refund made by hand on Tap's dashboard never does, so naming a hand-made
  refund never clears a Tap command. If the engine's request never reached Tap and you refunded by
  hand instead, confirm with Tap that the request never applied and resolve the command as
  `not_applied`. The hand-made refund is still recorded as money on the order. Only an explicit
  ownership decision (`admin.resolveRefundOwner`, see "Who owns a refund" below) can make a refund
  without the key a command's outcome.
- **Name the refund itself, never a request's attempt.** On Moyasar that is `<paymentId>:refund`.
  An attempt ID (`<paymentId>:refund-attempt:<requestKey>`) answers `400` because it can never
  carry money.
- **When the hold clears.** The engine reads the named IDs on its own on every reconciliation, at
  most 50 per pass beyond the refunds it reads anyway; a hold naming more is read in rotation, so
  every named ID is read within a few passes (the rotation is kept per process; a fresh process,
  such as a restart or a serverless invocation, starts it at a random ID, so no ID is skipped for good). The hold clears in the write that records the refunds under those IDs with no other request's
  identity and live amounts that add up to the held amount, or that finds the command's own refund
  by its identity. If the order already shows those records, it clears in your resolution's own
  write. The command's result then names the verified refund IDs, even if you mistyped one.
- **A failure clears the hold** only for a single named ID, and only when that one report carries
  this request's key, when you recorded the refund as this command's with `resolveRefundOwner` (see
  "Who owns a refund" below), or when the whole payment can no longer be refunded and nothing was
  refunded (it was fully voided, say). An anonymous zero failure under the named ID is not enough: it
  could belong to another request. A live refund carrying the command's confirmed key means part of
  the request moved money, so a single failure never clears the hold while one exists.
- **A refund the order already records as failed** cannot be named alone unless one of its reports
  proves it was this request's failure. Naming it answers `409 MONEY_COMMAND_CONFLICT` with the
  exits: record it as the command's with `resolveRefundOwner` (the command then settles as failed;
  a command already waiting on other refunds you named settles once you name this refund alone
  again), release a pending command with `not_applied` if its request moved no money, read the refund with
  `verify-refunds` if the dashboard shows it succeeded, or name every part if the provider split the
  request. A failure that reports another amount can still be named: the refund may have succeeded
  since, and its success clears the hold.
- **When every refund you named moved no money,** your `applied` was wrong. If no failure clears the
  hold (it reports another amount, say, or carries no key), resolve the command as `not_applied` once
  the provider confirms the request never applied: it is released with its reservation and
  reference. Each named refund must be recorded as failed, or be one the order never recorded whose
  own provider read, made by this call, shows no money: the adapter answers that it does not exist
  (a typo; Tap answers an unknown ID with HTTP 400 and code 9997 or 1160, and the adapter reports it
  as "no such refund", see `refundNotFound` under *Custom provider adapters*), refuses it as another
  payment's refund, or reports nothing under it (on Moyasar, `<paymentId>:refund` for a request that
  failed under its attempt ID). An answer under another refund ID that shows money is not proof, nor
  is a read that fails: a Moyasar invoice that answers 404 (keys of another account, say) says
  nothing about the refund. The release is logged, and the released command record keeps those
  refund IDs and the admin user who released it (`unshownRefundIds`, `actor`). It is refused
  (`409 MONEY_COMMAND_CONFLICT`, naming the refund) while the order records a live refund carrying
  the command's request key. It is refused with "already has a verified result" while a named refund
  is recorded live, or is unrecorded and its read shows money, fails, or would take more than 50
  reads. A read that shows 0 is not proof that a request which may still be landing never lands (on
  Moyasar, `<paymentId>:refund` shows 0 both for a request that failed and for a payment nothing was
  refunded from yet, a timed-out request included): release only once the provider confirms the
  request never applied. A refund that lands after the release is booked once, with no command
  behind it.

A resolution acts on that `commandId` only. Repeating it answers `command: "unchanged"`, even after
the reference was reused by a newer command, which it never touches. While the command still shows
as `awaiting_reconciliation`, resolving it as `applied` again with different refund IDs corrects
the IDs it waits for and answers `command: "updated"`; nothing is released until a read records the
corrected IDs. Each refund ID belongs to one command. Refund IDs that contradict what the order has
verified are `MONEY_COMMAND_CONFLICT`: the order records one of those refunds for another request,
their amounts cannot add up to the command's, another command already answers with one or holds
it, an operator decided it belongs to no command, two commands were reported for it, or the
command's refund is already recorded under another ID. Naming a refund on which a read also
confirmed another request's key is allowed: it records an ownership decision, and the response
lists the overruled keys in `overruledKeys`.

A command can also show as `awaiting_reconciliation` after it completed: the provider's record
carried only its `merchantRefundId`, and a second refund under the same `merchantRefundId` showed up
later (see "A `merchantRefundId` match alone is provisional" above). Its amount is reserved again.
Check on the dashboard which refund was this request's, then record it:

- **It was the refund the match named.** Resolve it as `applied` with the refund IDs its result
  names (`refundId` or `refundIds`): it answers `command: "updated"` and releases the extra
  reservation in the same write.
- **It was another refund.** Resolve it as `applied` with that refund's ID. The engine checks it
  the same way as any named refund (no other command owns it, it records no other request, its
  amount fits) and answers `command: "updated"`; the command's amount stays reserved until a read
  records that refund for it, and the refund the match had named is never taken as its answer
  again. While your correction names a refund, another refund under the same `merchantRefundId`
  never replaces it; only the named refund, or one carrying the command's key, answers it. On Tap,
  the named refund must carry the request's key.
- **The request never applied.** Resolve it as `not_applied` once the provider confirms it: the
  command is released, with its reservation and reference. This is refused (`409
  MONEY_COMMAND_CONFLICT`, naming the refund) while the order records a live refund carrying the
  command's request key, for a pending command as well as a matched one, even when that refund is
  smaller than the command.

**Disowning an observed-only refund.** A provider copy can label a refund with the command's
request key without confirming it (`requestKeyAttribution: "observed"`, see "Request key
attribution" under custom adapters): for example a list row that tags a dashboard refund with the
key. Such a refund never completes the command, and it still refuses a plain `not_applied`, because
it may be the command's own refund. When the provider's lookup stays inconclusive and you have
verified on the dashboard that the command's request never landed and that this refund is a
different one, release the command and disown that refund in the same call:

```ts
import { authClient } from "./auth-client";

export async function releaseAndDisown(providerOrderId: string, commandId: string, refundId: string) {
  return authClient.gccPayments.admin.resolveCommand(providerOrderId, {
    commandId,
    outcome: "not_applied",
    disownRefundIds: [refundId],
  });
}
```

- The `409` that refuses a plain `not_applied` names each observed-only refund and the exact
  `disownRefundIds` to send.
- The release re-checks the order's latest records in the same write. Every disowned ID must be a
  live refund that carries the command's key only as observed, and the set must name all of them
  (up to 1,000 IDs). A refund whose key any read confirmed is never disowned (`409`, even when
  other copies named another key), and neither is an ID that carries no such association. To
  overrule a confirmed key, record an ownership decision first (below).
- The disowned refunds stay booked under their native IDs, with their callbacks. The response and
  the released journal record keep the IDs (`disownedRefundIds`), and the release is logged.
- Until you release it, the command keeps its automatic reservation, and the next refund command
  waits behind it.
- `disownRefundIds` goes only with `not_applied`: `applied` with it answers `400`.

**Who owns a refund.** Each native refund belongs to at most one command. The engine assigns it
only on the provider's confirmed word; everything else is your decision, made with one of these
calls:

| Situation | What the engine does on its own | What you send | Result |
| --- | --- | --- | --- |
| The refund carries the command's key, confirmed, and no other confirmed key | Settles the command | Nothing | `completed` |
| You found the command's refund on the dashboard, and its records state no other request | Waits | `resolveCommand` `applied` with `refundId` (or all IDs of a split in `refundIds`) | `completed`, or `awaiting_reconciliation` until a read records the IDs |
| The provider split the request, and some parts failed | Books the parts that succeeded and waits. If a failed part under the command's confirmed key is read before any paid part, the command can settle as failed; a later paid part with the same confirmed key reopens it (see "A failed refund reopened by a paid part" below) | `applied` with every part's ID, failed parts included (up to 1,000), or `resolveRefundOwner` assigning every part to the command | `completed` at the sum of the succeeded parts; refused (`409`) unless the parts add up to the command, or a failed part reported 0 before any read saw its amount, the set holds every refund carrying the command's confirmed key, and it has at least one live part with what the parts asked to move staying below the command |
| A refund carries the key only as observed (a list row, an attachment), and you verified it is not the command's | Books it and waits | `not_applied` with every such refund in `disownRefundIds` (up to 1,000) | `released`; the refunds stay booked |
| Reads confirmed two requests' keys on one refund, or confirmed the command's key on a refund you verified is not its | Books it and waits; never picks an owner | `resolveRefundOwner` with the refund IDs and the owning `commandId`, or `null` for no command (when two requests' keys were confirmed, naming it with `applied` does the same for either command) | The owner takes the refunds; every other command stops counting them, so `not_applied` can release it |
| A same-key reissue after you disowned a refund, and a read now confirms the key on that old refund | Never assigns the old refund to the reissue | `applied` naming the old refund if the provider deduplicated onto it; otherwise `resolveRefundOwner` with `null`, then `not_applied` | As above |

```ts
import { authClient } from "./auth-client";

/** Records who owns refunds you checked on the provider dashboard: one command, or none. */
export async function decideRefundOwner(
  providerOrderId: string,
  refundIds: string[],
  commandId: string | null,
  reason: string,
) {
  const { data, error } = await authClient.gccPayments.admin.resolveRefundOwner(providerOrderId, {
    refundIds,
    commandId,
    reason,
  });
  if (error) return { error };
  // `ownership: "unchanged"` when the order already recorded this decision. `overruledKeys`: the
  // other requests' keys a provider read had confirmed on these refunds (empty on "unchanged").
  return { ownership: data.ownership, overruledKeys: data.overruledKeys };
}
```

This calls `POST /api/auth/gcc-payments/admin/orders/:providerOrderId/resolve-refund-owner`.

- The decision outranks every key report and automatic match, for every command. A pending command
  whose amount the assigned refunds carry completes in the same write.
- It is refused (`409`) when the order records no such refund, when the command was released, or
  when another command's result or hold names the refund. The refusal names the decisions left:
  record the refund for that command (this endpoint with its `commandId`, or `applied` naming the
  refund for it), which overrules every other request's key so another command can be released; or,
  for a hold, correct it with `applied` naming its right refunds. A verified result is never renamed
  or released. An unknown `commandId` is `404`.
- It is refused (`409`, with the `commandId`) while that command's own request may still be in
  flight: its dispatch is running or ended less than a minute ago. That covers a pending command and
  one a read completed while the dispatch was running: a provisional `merchantRefundId` match, a
  result saved as failed, or its reopened hold. For a command a read completed, the wait runs from
  the dispatch's last lease renewal, so it can last up to about 2 minutes. The admin order shows
  `inFlight: true` for every such command it lists in `order.commands`, so an operator UI can disable
  its resolution buttons while it is true. A result a read completed that is not listed (a unique
  provisional match on a single-refund provider, or a result saved as failed) still waits as long.
  Retry after a minute or two, as with `resolveCommand`.
- A decision for a command also proves that a failure recorded under the refund is that command's:
  a hold on a single refund that failed without the request's key settles as failed once you assign
  the refund to the command. Assigning every part of a split, failed parts included, settles the
  command at its succeeded parts once the parts carry the command (what they asked to move adds up
  to it, or, as for naming, a failed part reported 0 before any read saw its amount), however
  many calls the assignment takes. A decision for a command saved as failed takes its request key:
  assigning its paid part reopens it, and it settles once the parts carry it.
- `refundId` and `refundIds` combine, up to 1,000 IDs; `reason` is required.
- Every decision is audited in the admin order's `refundOwnership` (`id`, `actor`, `decidedAt`,
  `refundIds`, `commandId`, `overruledKeys`, `reason`) and logged. A refund decided for no command
  stays booked under its native ID.
- A refund an operator disowned for a released command stays out of automatic matching for any
  later command with the same request key, even when a read later confirms the key on it: it was
  known before the new request as another refund, so only you assign it.
- Admin order reads keep counting a refund with the command's confirmed key as a reservation no
  operator can release (`refundFloorMinor`), because only an ownership decision overrules it.

**A failed refund reopened by a paid part.** A command can also show as `awaiting_reconciliation`
after it was saved as failed: a failure under its confirmed key was read while no part of the
request had moved money, and a later read recorded a live refund carrying the same confirmed key (a
split whose failed part arrived first). The live refund contradicts the saved failure, so the
command is reopened. Its amount is reserved again, a retry of the refund replays `state: "pending"`
instead of the failure, and the money the read found stays booked once. The command settles:

- on its own, once the live refunds carrying its key add up to its amount;
- when you name every part with `applied`, or assign every part to it with `resolveRefundOwner`: it
  completes at the sum of the succeeded parts;
- as failed again, when you decide with `resolveRefundOwner` that the live refund belongs to no
  command (the failure under its key then proves the request failed again);
- as `released`, with `not_applied`, once no live refund carries its confirmed key and no failed
  refund still proves the failure: for example, after you decide in one `resolveRefundOwner` call that
  both the live refund and the earlier failed refund belong to no command. A reopened command names
  no refund, so it can then be released like a pending one.

Only a completed refund command with its request key and amount can be reopened: one saved as
failed, or a split settled at its live parts for less than its amount, which reopens only on a live
refund its result does not name (a part you missed). The engine never sends the refund again. A
late reply or lookup answer for the command never rewrites a reopened command's result, including
one whose own write reopens it (the paid part was recorded before the reply naming the failed part
arrived): the call that receives it answers `pending`, like every retry. A command
still saved as failed can also be corrected directly: `applied` naming the parts of the split (any
refund ID its saved result does not name) turns it into a hold on them and answers
`command: "updated"`. While the command's own request may still be in flight, every decision on it
answers `409` (see `inFlight` above).

The same applies before the second refund appears: a `merchantRefundId` match can always be
confirmed, corrected or denied. A result that rests on the command's key, its own reply or an
earlier resolution cannot be renamed or released. Contradicting an earlier resolution, or
resolving while a request may still be in flight (`inFlight: true`), is `MONEY_COMMAND_CONFLICT`
too. An unknown `commandId` is `MONEY_COMMAND_NOT_FOUND`. Voids and cancels are resolved the same
way.

### A refund the provider settled for less

**How a refund's money works.** Each refund has two numbers. The *floor* is what it settled: booked,
counted in `refundedAmountMinor`, and never lowered by the engine. The *claim* is the most any
credible copy of it asked to move. The difference is reserved (`pendingRefundAmountMinor`) until the
provider settles it or proves it failed. While the provider's evidence is consistent, the floor and
the claim move forward on their own. When it contradicts itself, the refund is frozen as a dispute
and only you decide it ([A disputed refund](#a-disputed-refund)). A refund that a complete pass no
longer shows waits for you too ([A pending refund the provider no longer lists](#a-pending-refund-the-provider-no-longer-lists)).
Each decision covers the claim it was made for: a later, larger claim reserves only the uncovered
part (`openRefunds[].uncoveredMinor`) and is disputed again for you to decide. In `openRefunds`,
`settledMinor` is the floor, `requestedMinor` the claim, `reservedMinor` the part the order reserves,
and `generation` the value a decision must name. Outside a dispute, `requestedMinor` is the claim a
partial decision covers: the order's record joined with the larger request or settlement a standing
block kept for the refund (`discrepancy.refundEvidence`). The block's evidence is not booked, so
`reservedMinor` counts only the order's record.

A refund can succeed for part of what it asked: the rest stays reserved, because the provider may
still report it settled. If the provider treats the partial settlement as final and will never
report the rest as failed, that reservation (and sometimes a `PROVIDER_DISCREPANCY` block, when the
provider's later refunds count the released money) would stay forever. Admin order reads list such
refunds in `openRefunds` (`refundId`, `state`, `requestedMinor`, `settledMinor`, `reservedMinor`),
whether or not a command made them. While a discrepancy block stands, a refund can also be held
only by the block (`discrepancy.refundEvidence[refundId]`), or appear in both with different money.
Check the settled amount on the provider dashboard, then:

```ts
import { authClient } from "./auth-client";

/** `settled` is the amount the provider dashboard shows as finally settled, e.g. "10.00". */
export async function settleRefundAsFinal(providerOrderId: string, refundId: string, settled: string) {
  const { data: order } = await authClient.gccPayments.admin.getOrder(providerOrderId);
  // The order's own record of the refund, and what a standing block kept for it: either is enough.
  const open = order?.openRefunds.find((refund) => refund.refundId === refundId);
  const heldByBlock = order?.discrepancy?.refundEvidence?.[refundId];
  if (!heldByBlock && (!open || open.reservedMinor === 0)) return null; // nothing reserved for it
  return authClient.gccPayments.admin.resolveRefund(providerOrderId, {
    refundId,
    settledAmount: { amount: settled, currency: "SAR" },
  });
}
```

This calls `POST /api/auth/gcc-payments/admin/orders/:providerOrderId/resolve-refund`. Input
errors answer `400`: a negative amount, an amount of 0 (allowed only for
[a disputed refund](#a-disputed-refund) and
[a pending refund the provider no longer lists](#a-pending-refund-the-provider-no-longer-lists)),
or an amount not less than what the refund asked for, is `INVALID_AMOUNT`, and another currency is
`CURRENCY_NOT_SUPPORTED_BY_PROVIDER`. A generation on a refund that is neither disputed nor omitted is
`409 DECISION_STALE`, except to extend a partial decision to a larger claim (below). A refund neither the order nor a standing block knows is
`404 REFUND_NOT_FOUND`. The refund is judged against the larger request across the order and the
block, and against the settlement the order has booked (a disputed settlement kept only on the block
does not stop a lower decision). A refund only a block knows
(`discrepancy.refundEvidence`) is decided by the same rules; the decision waits on the block and
applies in the write that clears it. A refund that
reserves nothing and holds no dispute or omission (a closed one, a decided one included) is
`409 NOTHING_TO_RESOLVE`; an amount below what the provider already reports settled is
`409 MONEY_COMMAND_CONFLICT`. Your word releases nothing by itself: the rest is released in the
write that first has both your decision and a provider success of exactly that amount. When the
success is already recorded, that is your call's own write; otherwise the endpoint re-reads the
provider, and a later read may be the one. The response says which: `releasedAmountMinor` is what
the order released for the refund when the call answered (0 until a success of exactly that amount
is recorded), and `pendingReleaseAmountMinor` is what your decision can still release, from the
refund as the endpoint's read left it: at most what the refund still reserves, and 0 once the
decision can no longer fire (the provider has since reported more settled than your amount).
Don't count `pendingReleaseAmountMinor` as available. If the provider reports a different
settlement the rest stays reserved; if it later reports more money, the money is booked.

Repeating the call answers `refund: "unchanged"`, or `409 MONEY_COMMAND_CONFLICT` once the provider
has reported more settled than the repeated amount, since that decision can never release anything.
Another amount for the same refund is a conflict, unless the recorded success no longer matches
your earlier amount. If the provider has since reported more settled, record the corrected amount
(no less than the new success). If you entered an amount higher than the provider ever settled, you
can correct it down to exactly the recorded success. Either correction answers
`refund: "corrected"` with `previousSettledAmountMinor`, the order keeps both decisions for audit,
and the rest stays reserved until a success of exactly the corrected amount is recorded.

Every decision the call records is audited in `order.refundDecisions` (`id`, `actor`, `decidedAt`,
`refundId`, `settledMinor`, the claim it covered as `requestedMinor`, its `basis`,
`disputeGeneration` for a disputed refund, `omissionGeneration` for an omitted one, and
`previousSettledMinor` for a correction), and the
response's `basis` says which kind it was:
`partial` here, `dispute` or `omitted` below. A decision covers the request it was made for: if the
same refund later asks for more, the part above the request you decided on stays reserved
(`openRefunds[].uncoveredMinor`). Repeating the same amount without a `generation` is a retry of your
first call: it answers `refund: "unchanged"` and still covers only the claim you reviewed, however far
the claim grew since. To extend the decision to the larger claim after checking it, send the same
amount with `openRefunds[].generation`, present once the claim outgrew your decision. The token is
opaque: send it back verbatim, never build or parse it. It names the claim you reviewed and comes
from whichever record holds your decision. For a decision the order records, it is the refund's
generation, with the claim appended when only the block's evidence shows the larger claim. For a
decision held on the block, it is the block's generation, with the claim appended once the order
also records the refund (that refund is listed in `openRefunds` even when it reserves nothing). For
a refund only the block knows, it is `discrepancy.generation`. It changes whenever the claim grows.
An exact retry, the same amount with the token it named, answers `refund: "unchanged"`, also after
the block that held the decision cleared. A claim that grew since answers `409 DECISION_STALE` with
a `partial` scope carrying the new token: check the new claim and send that token.

#### A disputed refund

**Freeze, then decide.** When the provider's evidence for one refund contradicts itself, the engine
stops guessing. Contradictions are:

- opposite final states, on any path: one copy says the refund settled and another that it failed,
  whether the two arrive in one read, in one write, or one after the other;
- a failure that does not account for the claim: neither the whole claim, nor the unsettled rest
  after a partial success, nor Tap's and Moyasar's whole-failure amount of 0;
- evidence beyond an earlier decision: a success above the floor you decided, or a claim above the
  claim you decided.

The refund is then frozen as a dispute, and `openRefunds[].disputed` describes it: `claimedMinor`
(the largest credible claim), `settledBeforeMinor` (the floor: what the order booked settled before
the dispute, or decided earlier; it stays settled), `generation`, and `decidable` (the amounts a
decision accepts). The rest of the claim stays reserved, no terminal refund callback is sent, and new
refunds and voids on the order answer `409 PROVIDER_DISCREPANCY` until it is decided. The order's
`discrepancy` can be null meanwhile: the 409 names each disputed refund and its `generation` in
`disputedRefunds` (`error.disputedRefunds` on the client), the same value as
`openRefunds[].disputed.generation`. No provider
read resolves it, however complete: a read may only raise the claim (a larger copy, under a new
`generation`), never release money, raise the floor or end the dispute. Lifting a discrepancy block
never decides it either. Check the refund on the provider dashboard and record what it settled:

```ts
import { authClient } from "./auth-client";

/** `settled` is what the provider dashboard shows the disputed refund settled, e.g. "1.00" or "0.00". */
export async function settleDisputedRefund(providerOrderId: string, refundId: string, settled: string) {
  const { data: order } = await authClient.gccPayments.admin.getOrder(providerOrderId);
  const open = order?.openRefunds.find((refund) => refund.refundId === refundId);
  if (!open?.disputed) return null; // not disputed (any more)
  const decision = await authClient.gccPayments.admin.resolveRefund(providerOrderId, {
    refundId,
    settledAmount: { amount: settled, currency: "SAR" },
    // The generation you reviewed: a dispute raised again or grown since answers DECISION_STALE.
    generation: open.disputed.generation,
  });
  if (decision.error?.code === "DECISION_STALE") return null; // read the order again and decide again
  return decision;
}
```

Any amount in `decidable` is accepted: from `settledBeforeMinor` to `claimedMinor`, so `0` only when
`settledBeforeMinor` is `0`. Unlike a `partial` decision, it does not wait for a matching provider
success: the refund settles exactly that amount at once, on your word, the rest of the claim is
released in the same write, and the refund's terminal callback is owed. The decision answers
`basis: "dispute"`. Repeating the same amount for the same generation answers `refund: "unchanged"`;
a different amount for a generation already decided is `409 MONEY_COMMAND_CONFLICT`. Without a
generation, or with one that no longer stands (the dispute was raised again or its claim grew since
you read it), the call answers `409 DECISION_STALE` with the current `scope` (`refundId`, `basis`,
`generation`, `settledBeforeMinor`, `claimedMinor`, `decidable`): read the order again, check the new
claim, and decide again. An amount below `settledBeforeMinor` is `409 MONEY_COMMAND_CONFLICT` (booked
money is never retracted), and one above `claimedMinor` is `400 INVALID_AMOUNT`. Once decided, the
refund is closed. Another amount for the generation you decided is `409 MONEY_COMMAND_CONFLICT`, as
above. A call without a generation answers `409 NOTHING_TO_RESOLVE`, and one naming another
generation answers `409 DECISION_STALE`. If the provider later reports a
larger claim, that growth disputes the refund again under a new generation; your earlier decision
stays decided, only the part above it is reserved (`openRefunds[].coveredMinor` and
`uncoveredMinor`), and you decide the whole claim again. `disputeGeneration` is the earlier name of
`generation` and is still accepted.

#### A pending refund the provider no longer lists

A pending or unknown refund that a provider pass complete as a whole no longer shows
(`openRefunds[].omittedAt`: every read of the pass answered, none was bounded or had a gap, and it was
planned with the refund known at its current claim, `omittedClaimMinor`) still holds its money: a list
can lag, and nothing proves the refund failed. A pass in which any read failed, the refund's own read
included (other than the provider answering that the refund does not exist), marks nothing. If the
provider confirms it never settled, record what it settled with `admin.resolveRefund`, naming the
omission's `openRefunds[].generation`: exactly its `settledMinor`, which is `0`
(`settledAmount: { amount: "0.00", currency }`) when nothing settled. The claim that pass confirmed
missing (`omittedClaimMinor`) is released, and the decision answers `basis: "omitted"`; repeating it
with the same generation answers `refund: "unchanged"`. A later read that reports the refund again, or
a claim that grew since, clears `omittedAt`, and the decision is then refused (`409 DECISION_STALE`
with a generation, `400 INVALID_AMOUNT` for 0 without one) until a complete pass omits it again.

#### A disputed capture

When the provider's sources disagree on a payment's gross capture (Moyasar's payment record beside
its invoice), the block names the payment in `discrepancy.captures`: `provenMinor` (the smaller
amount both sources support), `claimedMinor` (the larger), `observedMinor` (every distinct amount
the dispute has seen), `bookedMinor` (what the order books: the proven amount, or more when it
booked a larger capture before the dispute), `generation`, `decidable`, `refundFloorMinor`: the
gross capture the order's booked and reserved refunds still need from this payment, beyond what its
other captures book, `ceilingMinor`: the most the order can capture for this payment beside its
other captures, and, when no amount fits, `rejectable` or `shortfallMinor` with `releasableMinor`
(and `awaitingProviderMinor` when only the provider can clear part of it). The floor counts exactly: refunds the order
books (succeeded, and pending ones while they are open), the refund money a command still reserves
(a refund sent but not yet confirmed, an unresolved refund command, an operator's refund hold, a
completed command whose attribution is no longer unique), and the unexplained refunded money a
block holds (`discrepancy.unexplained.refunds.unexplainedMinor`). Refund evidence a block keeps
only for review (`discrepancy.refundEvidence`, or a read's larger claim on a disputed refund) is
not money the order books, and does not raise the floor. Where a command's reservation and a booked
refund may be the same money, both count until a read or an operator ties them together. When `decidable` is `null`, the capture carries either
`rejectable` or `shortfallMinor` with `releasableMinor` (the table below says which). Refundable money and capture callbacks use the proven amount, and no provider
read raises the booking while the dispute stands. On the next reconcile Moyasar reads the payment's own
record beside the invoice; the dispute clears on its own only when a complete pass reads both agreeing
on exactly the proven amount, every other copy of the pass agrees, and the order books exactly that.
A bounded pass, a pass with a gap or a lift never clears it, and neither does a call in which any
read was not whole: an order a refund read attached that failed its checks, a planned refund read
that failed, or an unusable observation, also in an earlier pass of the same call. Both sources agreeing on the larger
amount still needs you, and so does a capture the order booked higher before the dispute. A larger
credible report widens the claim under a new `generation` (your earlier review no longer covers it);
both sources of a complete pass agreeing on less than the proven amount move the proven amount down,
also under a new `generation`; an explicit 0 counts, on a disputed capture and on a decided one
alike (a 0 the decision did not cover reopens it; a capture a read omits supplies no amount). Every write that uses provider evidence drops
capture evidence collected before the capture's dispute changed, so a slow read never undoes a
decision or a confirmation. That covers a reconcile, a webhook, a refund, void or cancel reply and
its verification, a refund recovery, a named refund verification, a checkout's creation and
lost-reply recovery, and a typed provider error. Each read is judged against the order as it stood
before that read went to the provider. A typed provider error that reports a capture conflict books its proven
amount in the same write as the block. Check the payment on the provider
dashboard and state its gross capture:

```ts
import { authClient } from "./auth-client";

/** `captured` is the gross capture the provider dashboard shows for the payment, e.g. "10.00". */
export async function settleDisputedCapture(providerOrderId: string, captured: string) {
  const { data: order } = await authClient.gccPayments.admin.getOrder(providerOrderId);
  const [captureId, disputed] = Object.entries(order?.discrepancy?.captures ?? {})[0] ?? [];
  if (!captureId || !disputed) return null; // no capture dispute stands
  // Refund reservations an operator can release need more than any copy claims: release them first
  // (unresolved refund commands: admin.resolveCommand; disputed or omitted refunds: admin.resolveRefund;
  // unexplained-refund holds: admin.resolveDiscrepancy). With `rejectable` instead, no copy's capture
  // can be booked, because refunds no operator can release (settled, or still open at the provider,
  // or verified as applied and awaiting the provider's receipt) need more: deciding exactly
  // `rejectable.fromMinor` (the refund floor) rejects that evidence, and a verified gross capture is
  // booked afterwards with admin.amendCapture.
  if (disputed.decidable === null && disputed.rejectable === undefined) return null;
  const decision = await authClient.gccPayments.admin.resolveCapture(providerOrderId, {
    captureId,
    capturedAmount: { amount: captured, currency: "SAR" },
    // The capture's own generation, not discrepancy.generation.
    generation: disputed.generation,
    // Optional, recorded in order.captureDecisions.
    reason: "Checked the provider dashboard",
  });
  // The dispute changed since you read it (`error.scope` holds the new state): read and decide again.
  if (decision.error?.code === "DECISION_STALE") return null;
  return decision;
}
```

This calls `POST /api/auth/gcc-payments/admin/orders/:providerOrderId/resolve-capture`. Any amount in
`decidable` is accepted: from the larger of `provenMinor` and `refundFloorMinor` up to the smaller of
`claimedMinor` and `ceilingMinor` (`0` too, when the range holds it). `ceilingMinor` is the most the
order can capture for this payment: its amount less what its other captures book (a void's derived
release never lowers it). `observedMinor` lists every distinct amount the dispute has seen (each copy
of each conflicting read, and each report read while it stands); a new amount there changes the
dispute's `generation`, so a decision you prepared before it answers `409 DECISION_STALE`. The
generation changes exactly when `observedMinor`, `provenMinor`, `claimedMinor` or `bookedMinor`
changes, and the stale answer's `scope` carries all four, so it always shows what moved.

The floor has two parts. Refunds no operator can release are fixed: settled refunds, refunds the
provider still shows pending (only the provider settles or fails them; resolving such a refund at
zero leaves its reservation in place), a refund command you marked `applied` that waits for the
provider's receipt (`not_applied` is refused for a verified result; a hold that names no refund, or
whose every named refund is recorded failed, with no live refund carrying its confirmed key, is
releasable instead), and a command whose request key
a refund the order books carries confirmed. Everything else in the floor is releasable
(`releasableMinor`): unresolved refund commands no confirmed record ties to them
(`admin.resolveCommand` with `not_applied`, plus `disownRefundIds` for a refund that carries the key
only as observed), disputed or omitted refunds and the unsettled rest of a partial success
(`admin.resolveRefund`), and unexplained-refund holds (`admin.resolveDiscrepancy`). When releasable reservations are what keeps the floor above every
claim, `decidable` is `null`, `shortfallMinor` says by how much (never more than `releasableMinor`),
and a decision answers `409 CAPTURE_BELOW_REFUNDS`, whose message states the same numbers as its
`scope` and asks you to release at least `shortfallMinor`. If refunds no operator can release would
still need more than the order can capture after every release, `awaitingProviderMinor` says how much
only the provider can clear. When no copy's capture can be booked, `decidable` is `null` and
`rejectable` holds the way out: every copy claims more than `ceilingMinor` (two inconsistent provider
answers both above the order's amount, say), or the fixed part of the floor alone needs more than any
copy claims (a settled refund, one the provider keeps showing pending, or a command you verified as
applied whose receipt the provider has not returned yet; the order stays scheduled to recover that
receipt). `rejectable` is exactly
`refundFloorMinor` (`fromMinor` equals `toMinor`): deciding that amount rejects the provider's
evidence and books only what the order's refunds need, every reservation included. It is audited with
`rejectedEvidence: true` and `rejectedMinor` (every amount you rejected), and the decision's
`provenMinor` and `claimedMinor` keep the range you rejected. Any other amount answers
`400 INVALID_AMOUNT`, and a later `admin.amendCapture` stays at or above the floor. When a verified
statement shows a gross capture above the floor, record the rejection first, then book that amount
with `admin.amendCapture` and its `reason` ([Amending a capture decision](#amending-a-capture-decision)),
so the audit separates the impossible evidence from the amount you chose. A rejection covers exactly
the amounts it rejected and the current booking, and so does every amendment of it: a later report of
the booking, or of any of the rejected amounts, stays final; any other amount (a feasible capture the
provider reports later, say, or an explicit 0) is booked or disputes the capture again. While you
keep rejecting the same capture, each rejection carries the earlier rejected amounts forward, so
replaying an earlier impossible pair never blocks the order again; a decision that accepts evidence
ends that lineage. Give a `reason` with a
rejection; any decision accepts one, and it is recorded beside the decision. Every disputed capture
has `decidable`, `rejectable`, or a `shortfallMinor` naming the refund money to release first, so a
block always leaves the operator a valid next step.

| The disputed capture shows | Do this | Amount to send | Audited in `order.captureDecisions` |
|---|---|---|---|
| `decidable` | `admin.resolveCapture` with `discrepancy.captures[id].generation` | Any amount in `decidable` (from the larger of `provenMinor` and `refundFloorMinor` to the smaller of `claimedMinor` and `ceilingMinor`) | `capturedMinor`, `provenMinor`, `claimedMinor`, `previousBookedMinor`, optional `correction` and `reason` |
| `decidable: null` with `rejectable` | `admin.resolveCapture` with the capture's `generation` and a `reason`: the rejection books only the floor | Exactly `refundFloorMinor` | The same, plus `rejectedEvidence: true`, `rejectedMinor` (every amount rejected, earlier rejections of the same capture included), `refundFloorMinor`, `ceilingMinor` |
| `decidable: null` with `rejectable`, and you verified a gross capture above the floor | First the rejection above, then `admin.amendCapture` naming the rejection's `captureDecisions[].id` and a `reason` | The verified amount, from `refundFloorMinor` to `ceilingMinor` | A superseding entry with `amends`, `reason`, optional `correction`; it keeps the rejection's `rejectedMinor`, so the rejected amounts and the new booking stay covered, and nothing else |
| `decidable: null` with `shortfallMinor` and `releasableMinor` | Release at least `shortfallMinor` of the releasable reservations (`admin.resolveCommand`, `admin.resolveRefund`, `admin.resolveDiscrepancy`; `admin.verifyRefunds` for a refund the order read cannot reach), then read the order again | None until they fit (`409 CAPTURE_BELOW_REFUNDS`) | Nothing |

A refund no operator can release (settled, still pending at the provider, or verified as applied and
awaiting the provider's receipt) above every claim never leaves `shortfallMinor`: it shows
`rejectable` at the floor, the floor-preserving rejection.

Once a `resolveCapture` decision is accepted, the order books exactly that amount, the capture leaves
the block, and the block goes once nothing else holds it. An amount below what the
order booked is a correction: `capturedAmountMinor` goes down, the response says `correction: true`,
and the capture callback the order owes carries the signed change (negative) and
`correction: true` (see [Durable outbox callbacks](#durable-outbox-callbacks)). Every decision is
audited in `order.captureDecisions` (`id`, `captureId`, `capturedMinor`, `provenMinor`,
`claimedMinor`, `generation`, `previousBookedMinor`, `correction`, and when they apply
`rejectedEvidence`, `rejectedMinor`, `reason`, `amends`, `refundFloorMinor` and `ceilingMinor`).
Errors: `409 DECISION_STALE` (with `scope`: `captureId`, `generation`, `provenMinor`, `claimedMinor`,
`observedMinor`, `bookedMinor`, `refundFloorMinor`, `ceilingMinor`, `decidable` and, when it is `null`,
`shortfallMinor` with `releasableMinor` (and `awaitingProviderMinor` when only the provider can clear
part of it), or `rejectable`) for a generation that no longer stands,
`409 CAPTURE_BELOW_REFUNDS` (with the same `scope`) when releasable refund reservations leave no
amount that fits, `409 NOTHING_TO_RESOLVE`
when nothing disputes the capture, `409 MONEY_COMMAND_CONFLICT` for another amount on a generation
already decided (the same amount answers `capture: "unchanged"`), `400 INVALID_AMOUNT` outside the
range (for a rejection, any amount but `refundFloorMinor`), `404 CAPTURE_NOT_FOUND`. A decided capture is disputed again only by new evidence outside the
range you reviewed (`captureDecisions[].provenMinor` to `claimedMinor`). A read that reports more
than the claim you reviewed disputes it again, from your amount up to the new claim, under a new
`generation`. A typed conflict whose proven amount is below the one you reviewed does too. A read
that shows the claim you reviewed again, from any source, never reopens it: a decision below the
provider's later reads of that same claim is final, because you reviewed that claim. Only an
out-of-range report or a typed conflict reopens a capture on its own. Refunds share that finality
for evidence already reviewed, but more evidence can dispute a decided refund again: a newly
increased success above the decided floor (even one below the old claim), a new inconsistent
failure, or growth above the decided claim. A partial refund decision accepts limited corrections
from evidence (see [A refund the provider settled for less](#a-refund-the-provider-settled-for-less)).

#### Amending a capture decision

If you entered the wrong amount, and the provider's final statement shows a different gross
capture inside the range you reviewed, no provider read changes the booking: that range stays
final. Amend your own decision instead:

```ts
import { authClient } from "./auth-client";

/** `captured` is the gross capture the provider's final statement shows, e.g. "5.00". */
export async function amendCaptureDecision(providerOrderId: string, captureId: string, captured: string) {
  const { data: order } = await authClient.gccPayments.admin.getOrder(providerOrderId);
  // The latest decision for the capture: an amendment names it.
  const latest = order?.captureDecisions?.filter((decision) => decision.captureId === captureId).at(-1);
  if (!latest) return null; // nothing was decided; a disputed capture is decided with resolveCapture
  const amended = await authClient.gccPayments.admin.amendCapture(providerOrderId, {
    captureId,
    decisionId: latest.id,
    capturedAmount: { amount: captured, currency: "SAR" },
    reason: "Entered 3.00 by mistake; the settlement report shows 5.00",
  });
  // Another decision or amendment came first, or the capture is disputed again: read and decide again.
  if (amended.error?.code === "DECISION_STALE") return null;
  return amended;
}
```

This calls `POST /api/auth/gcc-payments/admin/orders/:providerOrderId/amend-capture` with
`captureId`, `decisionId` (the latest `order.captureDecisions[].id` for the capture), the gross
`capturedAmount` and a `reason` (required). The amount must lie between what the order's refunds
need from the capture and the most the order can capture for it (`400 INVALID_AMOUNT` otherwise).
The order books exactly that amount, and the decision keeps the range you reviewed, so later reports
inside it stay final. A superseding entry (`amends` naming the decision it replaced, `reason`) is
appended to `order.captureDecisions`, and the signed difference is owed once by the capture
callbacks: a decrease is a `correction` with its own number, an increase a later movement. The
response answers `capture: "updated"` with the new entry's `decisionId`, or `capture: "unchanged"`
for a retry of the same amendment, for an amount equal to the booking, and for the original
`resolveCapture` call repeated with its old `generation` (which never reverts the amendment).
Errors: `409 DECISION_STALE` when `decisionId` is not the latest decision or the capture is
disputed again (decide it with `resolveCapture`), `409 NOTHING_TO_RESOLVE` when the capture has no
decision to amend, `404 CAPTURE_NOT_FOUND`, and `409 BALANCE_INVARIANT` like the other decisions.

#### Which generation a decision names

An admin order can carry three kinds of `generation`, and an amendment names a fourth token, the
latest capture decision's `id`. Each changes whenever what it describes changes, and each endpoint
checks only its own:

| Token | Where | Endpoint | When it no longer stands |
|---|---|---|---|
| The block's | `discrepancy.generation` | `admin.resolveDiscrepancy` | `409 DISCREPANCY_CHANGED` (no scope): read the order again |
| A refund's | `openRefunds[].generation` (the same value as `disputed.generation` for a dispute): a dispute, an omission (`omittedAt`), or a partial decision a larger claim outgrew | `admin.resolveRefund` | `409 DECISION_STALE` with a `RefundDecisionScope`: `refundId`, `basis` (`dispute`, `omitted` or `partial`), `generation`, `settledBeforeMinor`, `claimedMinor`, `decidable` |
| A capture's | `discrepancy.captures[id].generation` | `admin.resolveCapture` | `409 DECISION_STALE` with a `CaptureDecisionScope`: `captureId`, `generation`, `provenMinor`, `claimedMinor`, `observedMinor`, `bookedMinor`, `refundFloorMinor`, `ceilingMinor`, `decidable`, `shortfallMinor`, `releasableMinor`, `awaitingProviderMinor`, `rejectable`; it also changes when a report adds an amount to `observedMinor` or changes what the order books |
| A capture decision's | `captureDecisions[].id` (the latest for the capture) | `admin.amendCapture` | `409 DECISION_STALE` (no scope): read the order again |

A first partial decision, or an exact retry of one, omits `generation`: only extending a partial
decision to a claim that outgrew it names the refund's `generation` (the claim-bound token above,
opaque: send it back verbatim). A partial decision held on the block is extended with
`openRefunds[].generation` when the order also records the refund, or with the block's
`discrepancy.generation` for a refund only `discrepancy.refundEvidence` knows. On the client, `error.scope` is typed
`RefundDecisionScope | CaptureDecisionScope` (both exported from `./payments` and
`./payments/client`); `"refundId" in scope` tells them apart. `admin.resolveCommand`,
`admin.resolveRefund`, `admin.resolveCapture` and `admin.amendCapture` answer
`409 BALANCE_INVARIANT` instead of applying
a decision that would leave the order's refunds above its captured money; nothing is changed.

Apart from that, only commands can be resolved. A refund the provider recorded without any request
identity (one made on the dashboard, say) whose state stays `unknown` or `pending` with nothing
settled, and that every read still shows, keeps its amount reserved until the provider reports its
outcome; there is no operator release for it, because nothing ties your word to that refund's
failure. Ask the provider to settle it, then run the sweeper or an admin reconcile.

## Direct server client (scripts & diagnostics)

For one-off scripts, migrations, or support tools that talk directly to Moyasar or Tap without Better Auth persistence, journals, or callbacks, use `better-auth-gcc-payments/payments/server-client`. It needs neither Better Auth nor Zod (its type declarations included), though the built-in `./moyasar` and `./tap` adapters used below need `zod` installed at runtime. It also exports `PaymentProviders`, the error classes and guards (`PaymentPluginError`, `PaymentProviderError`, `ProviderValidationError`, `isPaymentPluginError`, `isPaymentProviderError`, `isProviderValidationError`), `PAYMENT_ERROR_CODES`, `formatAmount`/`parseAmount`, the custom adapter helpers (`withObservedOrder`, `observedOrderOf`, `moneyParseMessage`, `identityRefusal`, `isIdentityRefusal`, `refundNotFound`, `isRefundNotFound`; see *Custom provider adapters*), and the operation contract types (`PaymentCheckoutInput`, `PaymentOrderState`, `PaymentRefundResult`, `PaymentVoidResult`, `ProviderCapabilities` and the rest):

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
    // A request or response that failed its schema: sanitized issues (code and path, values and
    // private keys redacted), never the raw validation error.
    if (isPaymentProviderError(error) && isProviderValidationError(error.cause))
      console.warn(error.cause.issues, error.cause.omitted);
    throw error;
  }
}

export async function voidOnMoyasar(invoiceId: string) {
  // Moyasar declares voidPayment, so no `?.` is needed, and the result is never `void`.
  const result = await client.moyasar.voidPayment(invoiceId, { idempotencyKey: "script_void_1" });
  return result.voidId;
}
```

An optional operation is typed as present when the provider's type declares it (Moyasar: `voidPayment`, `cancelCheckout`, `fetchRefund`, `findRefund`, `findCheckoutsByReference`; Tap: the refund and checkout lookups), with the provider's own result type, and as optional otherwise. Moyasar's `voidPayment` and `cancelCheckout` resolve to a result; an optional one (`client.tap.voidPayment?.(…)`) may resolve to `void`. Direct calls get the same local checks as the plugin: a checkout below the provider's minimum is refused with `AMOUNT_BELOW_MINIMUM` before anything is sent. Map keys must match each provider's `id`; `createPaymentClient` throws otherwise. The generic form (`client.voidPayment("tap", …)`) rejects with `OPERATION_NOT_SUPPORTED` when the provider lacks the operation. Payments your application needs to track should go through the Better Auth plugin endpoints rather than `createPaymentClient`.

## Custom provider adapters

The plugin talks to a provider only through `PaymentProvider` (`better-auth-gcc-payments/payments`
and `./payments/server-client` export it with the contract types). The bundled Moyasar and Tap
adapters follow the same rules. A custom adapter keeps these promises, because the money rules rest
on them:

- **Say how complete a read is.** `fetchOrder` returns every money operation the provider recorded
  up to the read. States may lag toward pending (a refund listed as pending that has since
  settled), never the reverse. When the read may be missing money, set `incomplete` to a reason and
  `incompleteKind` (`PaymentIncompleteKind`) to its kind:
  - `"gap"` when money may be missing for an unknown reason (a page failed, the list changed while
    you read it, two copies of a refund disagree on its final state).
  - `"limit"` when you stopped at a documented bound and what you read is consistent.
  - `"scope"` when the read is narrower than the order by design (a search for one refund). The
    plugin confirms it with its own read.

  An incomplete read without a kind counts as a gap. What each allows, judged over every read of a
  pass (the order read, and every order a refund read or a refund lookup returned):

  | The read | Clears a block, ends discovery | Operator lift (`admin.resolveDiscrepancy`) | Unattended refund re-send |
  |---|---|---|---|
  | complete | yes | yes | yes |
  | `"scope"` (the order's own read) | no | no | no |
  | `"limit"` (any read) | no | yes, audited as `partialRead` | no |
  | `"gap"` or no kind (any read) | no | no | no |

  Kinds count as they contribute, not by the strongest label: when your reasons are of more than one
  kind, list them all in `incompleteKinds` (`incompleteKind` stays the strongest). A `"scope"` in the
  order's own read stops the lift even beside a `"limit"`. A refund lookup's or refund read's routine
  `"scope"` stops none of the three (ordinary proof, the lift, or an unattended re-send) once a
  complete `fetchOrder` confirms the balance; and an order read bounded only by a `"limit"`, beside a lookup's routine `"scope"`,
  can still be lifted, with both reasons in `partialRead`. All reads of a pass or a recovery count
  together, so one gap anywhere in it stops the lift and the re-send, and one bound anywhere stops
  ordinary proof. A refund the order already knows (`knownRefunds`) that your list omits must be
  read on its own: report a `"gap"` when that read fails, and a `"limit"` when only your documented
  read budget left it unread (the operator can book it with `verifyRefunds`), never a complete read.
  When the provider answers that the refund does not exist, your read is complete without it: the
  plugin then blocks the order on a settled refund it books but the provider no longer shows
  (`discrepancy.unshown`), and the operator checks it. A complete read must list every settled
  refund the provider has; one that omits a refund the order books raises that block.
- **Prove a list row's identity before booking it.** A list row is one copy. When your provider's
  lists can disagree with its records (Tap's can), book a new list-only row (settled, pending or
  failed) without its own read only when the same read names it with matching identity (the order
  embeds that ID), or when the order already books that refund in exactly that state and amount
  (`knownRefunds`). Otherwise read it on its own; a read that fails leaves it out as a `"gap"`, and a
  list-only failure is never applied as a command's terminal failure. An aggregate (a refund total
  or count on the order) only detects missing money; it never stands in for a row's identity.
- **Mark a disputed refund.** When copies of one refund show opposite final states (one says it
  succeeded, another that it failed), report it `pending` at the largest success any credible copy
  claims, with `disputed: true`, and mark the read a `"gap"`. The plugin then freezes the refund:
  it keeps the success it booked before the dispute settled, reserves the rest of the claim and holds
  terminal callbacks. No provider read resolves the dispute, however complete or consistent: a read
  may only raise the claim, under a new generation. Only an operator decides it, with
  `admin.resolveRefund` naming the refund's current `generation`; a lift never resolves it. A later
  claim above a decided one disputes the refund again under a new generation. Mark a refund disputed only when its identity is
  established (the order embeds the ID, the order already books it, or its own read answered): two
  contradictory list rows of a new ID are no identity, so count their claimed success in
  `refundedAmountMinor` with no operation behind it (unexplained money, which the plugin holds) and
  mark the read a `"gap"` instead.
- **Hand over what you read.** A refund, void, cancel or capture result, a refund lookup, a refund
  read (`fetchRefund` returns a `PaymentRefundDetail`) and a checkout result can carry `order`: the
  order you read while doing the work. The plugin books it in the same pass. If a call you make
  already returned an `order`, pass it on unchanged rather than replacing it with an older read.
- **Attach the read to a failure.** When the call fails, throw `withObservedOrder(id, error, order)`,
  so a refund made on the dashboard meanwhile is booked. It never replaces an order the error
  already carries. A `PaymentProviderError` keeps its message, classification and `cause`. A
  `PaymentPluginError` keeps its `code`, message and `rejected`, and the order goes on its `cause`, a
  `PaymentProviderError` (`observedOrderOf` walks the `cause` chain). That is also the convention for
  your own refusals: a `PaymentPluginError` whose `cause` is the `PaymentProviderError` carrying the
  order, as in the sample below. Any other thrown value becomes an unknown outcome whose message
  names only its class (`TypeError`, `AbortError`, `TimeoutError` and a few others; anything else
  reads `Error`), so nothing it carried (request headers, URLs, a caller's value) reaches logs.
- **Mark refusals `rejected: true`.** Set it, on a `PaymentProviderError` or a `PaymentPluginError`,
  only when no request was sent or the provider answered that it did not apply the operation. The
  plugin then releases the command's reservation. Leave it unset whenever the outcome is unknown: a
  wrong `rejected` releases money a refund may have taken, and a second refund can follow. A
  missing one only leaves the command for recovery (`409 REFUND_OUTCOME_UNKNOWN`).
- **Type a discrepancy.** When the provider's own money does not add up (refunds above the capture,
  a refund listed twice), throw `new PaymentProviderError(id, message, { discrepancy: true, ... })`
  with `refundIds` and `voidIds` (the native IDs in that money, which the block will require a read
  of), `evidence` (each live refund or void you read, as `{ operation, source: "detail" | "list" }`),
  and `unexplained` (`{ refundMinor?, voidMinor? }`: money behind a record whose ID you cannot read).
  Money in `unexplained` must not also appear in `evidence`, or the block counts it twice. Attach the
  order you read with the same error (`order`, or `withObservedOrder`). When `fetchRefund` throws
  one, say what it is about with `scope`: `"refund"` when the refund's own record does not add up
  (the plugin then requires that refund's read to clear the block), `"order"` when the order's money
  does not (an invoice read inside the refund read, say: the block then requires no read of that
  refund). Without `scope`, a discrepancy that names no refund, or names the refund read, is taken as
  about that refund.
- **Report a disputed capture with `captures`.** When the provider's sources disagree on one
  payment's gross capture (its own record says 500 captured, the order or invoice embedding it says
  1,000), throw the discrepancy with `captures`: one `CaptureConflict` per payment, `{ id, currency,
  observations }`, where `id` is the ID your `captured` operation uses and each `ObservedCapture` is
  `{ source: "detail" | "list", status, capturedMinor }` (both types are exported). For example
  `captures: [{ id: "pay_1", currency: "SAR", observations: [{ source: "detail", status: "captured",
  capturedMinor: 50000 }, { source: "list", status: "paid", capturedMinor: 100000 }] }]`. The smallest
  observation is the proven amount and the largest the claim; observations in two currencies form no
  dispute at all. Attach the order you read; the plugin books it with the capture at the proven
  amount. While the dispute stands, `fetchOrder` receives `ctx.disputedCaptures` with the disputed
  IDs: read each payment's own record beside the order read, and when both agree on its identity,
  currency, gross amount and every other money figure (refunded, voided), list its ID in the
  snapshot's `corroboratedCaptures`. If the gross captures still disagree, throw the discrepancy
  again. If they agree but the refunded or voided money differs (a refund one copy already shows),
  keep what each copy established, report the order from that, and mark the snapshot
  `incompleteKind: "gap"` without corroborating the payment; never drop a refund either copy shows.
  If the payment's own read fails, mark the snapshot `incompleteKind: "gap"`. The plugin clears the dispute on its own only when a complete pass reports
  it corroborated at exactly the proven amount and the order books exactly that; anything else waits
  for `admin.resolveCapture`. An adapter that ignores the hint never clears a capture dispute on its
  own.
- **Declare capabilities you can prove.** These flags let the plugin re-send or attribute money
  without a person:
  - `multipleRefunds: false` makes a second refund of the order refused locally, and lets a lost
    refund be re-sent once the window below has passed, trusting the provider to refuse a duplicate.
    Declare it only if the provider refuses a second refund on the payment; otherwise a re-send can
    refund twice.
  - `replayableRefundWindowMs` and `replayableCreateWindowMs` let a lost refund or checkout be sent
    again with the same `idempotencyKey` inside the window. Declare only what the provider
    guarantees, measured from the first request; a longer window can create a second refund or
    checkout.
  - `refundsCarryRequestKey: true` promises every refund you send carries the key and every read
    reports it as `requestKey`. A keyless refund then never settles a command. Declaring it wrongly
    leaves commands unresolved; omitting it on a provider with `multipleRefunds: false` lets an
    anonymous refund settle the only command.
  - `operationReferences` says native operations carry the merchant reference. The plugin does not
    act on it today; leave it `false` unless every operation does.
- **Request key attribution.** When your refunds carry the request's `idempotencyKey`, report it as
  `requestKey` together with `requestKeyAttribution`, which says how sure you are that the refund is
  that request's:
  - `"confirmed"` only where you positively identified the refund: your refund call's own direct
    reply, or a `findRefund` search that singled out the one refund carrying the key (no candidate
    left unread, no copy contradicting it, a final state no copy disputes). Omitting the field means
    `"confirmed"`, so existing adapters keep working.
  - `"observed"` for every other read that states a key: a list row or order summary you did not
    verify, a refund read on its own (`fetchRefund`), a webhook routing read, the siblings in a
    lookup's `order` unless your search read and verified each one's own record, and any refund whose
    copies disagree (`disputed: true`).
  - What the plugin does with each: an observed key books the refund's money under its native ID and
    counts against every other request, but never completes a pending command, proves a failure or
    answers a lookup. When a refresh, a webhook or `admin.reconcile` shows a pending command's key
    only as observed (on a live refund, or on a failure that could prove the request failed), the
    plugin runs your `findRefund` for that command at once; the command completes only from a `found`
    answer, a confirmed read, its own reply or an operator. An `inconclusive` lookup never completes
    it, whatever keys its `order` states.
  - When reads name different keys for one refund, the plugin keeps every key with its strength. A
    single confirmed key owns the refund; with none or several, an operator decides, by naming the
    refund for one command (`applied`), by releasing a command that only an observed key tied to it
    (`not_applied` with `disownRefundIds`), or with an ownership decision (`resolveRefundOwner`). A
    `found` answer or a direct reply that names a refund another confirmed key already claims, or
    a direct reply naming a refund another command's result or hold already owns, completes nothing
    either: its key is recorded as confirmed beside the other one, and the operator decides. A confirmed key always refuses `not_applied` for its command until an
    ownership decision overrules it (see "Who owns a refund").
  - The exported Tap mappers (`fromTapRefund`, `fromTapCharge`) mark every key they read
    `"observed"`; promote one to `"confirmed"` yourself only at a boundary that verified it.
- **Check IDs before any request.** Every call that puts a provider ID in a URL path refuses a
  malformed one locally (the bundled adapters do, `fetchRefund` included), so it never reaches a
  URL.
- **Prove a refund's owner in `fetchRefund`.** `fetchRefund(providerOrderId, refundId)` must verify
  with the provider that the refund belongs to `providerOrderId`, and to this merchant account and
  mode, before it returns it. When it does not, throw `identityRefusal(providerId, message)` (your
  adapter's `id`; exported with `isIdentityRefusal`): `admin.verifyRefunds` passes operator-supplied IDs, and reports an identity
  refusal as `foreign`. Without an attached `order` the plugin cannot check the refund's parent
  itself; it checks only the operation's type, ID and currency. Any other failure (a transport
  error, an unreadable body) is reported `unreadable`.
- **Say "no such refund" with `refundNotFound`.** When the provider answers that the refund
  `fetchRefund` named does not exist, throw `refundNotFound(providerId, message, { cause })`
  (exported with `isRefundNotFound`; the plugin also finds it on another error's `cause`, so the
  bundled Tap adapter keeps `ORDER_NOT_FOUND` as its code and carries it as the cause). The plugin
  reads no HTTP status for this, so a bare 404 is not enough: it may be about the order or invoice
  you read to answer, which says nothing about the refund, and such a failure must pass through
  unmarked. The signal makes the refund's read complete in a reconciliation, and lets an operator
  release a hold that names the ID (`not_applied`). `verifyRefunds` still reports it `unreadable`
  (or `foreign`, when you also refused its identity).
- **Keep payer identity out of `raw` and stored webhooks.** `raw`, error bodies and the webhook
  `payload` reach logs, hooks and the inbox: keep them to the IDs, statuses, amounts and references
  you need, and never quote a caller's value (an order reference, a refund ID) in an error message.
  Leave out provider free text (a processor message can carry a name) and your merchant's own
  metadata. If you narrow the payload in a later version, implement `projectWebhookPayload`: the
  plugin applies it to every stored payload it reads back, so it must return its own output
  unchanged.
- **`knownRefunds` is a hint.** `ctx.knownRefunds` tells you each refund the order already knows,
  in its state and amount. You may read the ones it does not know first, or skip a confirming read
  of one it already knows in that state. It never replaces a read the snapshot needs.
- **Webhook routing.** `resolveWebhookTarget` returns `{ providerOrderId, refund? }`
  (`PaymentWebhookTarget`). Return `refund` only when you read and validated it; the plugin applies
  it after it checks the order and the currency, even when its own read of the order then fails.

```ts
import {
  PaymentPluginError,
  PaymentProviderError,
  observedOrderOf,
  withObservedOrder,
  type PaymentObservedOrder,
  type PaymentOrderState,
  type PaymentRefundArgs,
  type PaymentRefundResult,
  type ProviderContext,
} from "better-auth-gcc-payments/payments/server-client";

// Your provider's own client calls.
declare function readOrder(id: string): Promise<{ state: PaymentOrderState; pagesLeft: boolean }>;
declare function sendRefund(id: string, args: PaymentRefundArgs): Promise<PaymentRefundResult>;
declare function toMinor(amount: PaymentRefundArgs["totalAmount"]): number;

const ORDER_ID = /^ord_[A-Za-z0-9]{1,64}$/;

export async function fetchOrder(
  providerOrderId: string,
  ctx: ProviderContext,
): Promise<PaymentOrderState> {
  // Refused before any request: the ID never reaches a URL.
  if (!ORDER_ID.test(providerOrderId))
    throw new PaymentPluginError("INVALID_RESOURCE_ID", undefined, undefined, { rejected: true });
  const read = await readOrder(providerOrderId);
  // A key a list row states is only observed: the row alone cannot rule out another refund claiming
  // the same request.
  const listed = read.state.operations;
  const state: PaymentOrderState = {
    ...read.state,
    ...(listed && {
      operations: listed.map((operation) =>
        operation.kind === "refunded" && operation.requestKey !== undefined
          ? { ...operation, requestKeyAttribution: "observed" as const }
          : operation,
      ),
    }),
  };
  if (!read.pagesLeft) return state;
  // No caller value in the message: it reaches logs.
  ctx.logger.warn("custom: an order has more refunds than one read covers");
  return {
    ...state,
    incomplete: "the order has more refunds than one read covers",
    incompleteKind: "limit",
  };
}

export async function refund(
  providerOrderId: string,
  args: PaymentRefundArgs,
  ctx: ProviderContext,
): Promise<PaymentRefundResult> {
  // The read before the request travels with every answer.
  const before: PaymentObservedOrder = await fetchOrder(providerOrderId, ctx);
  if (toMinor(args.totalAmount) > before.capturedAmountMinor - before.refundedAmountMinor)
    // Your own refusal: nothing was sent (`rejected`), and the read rides on the cause.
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
    // A newer order the reply already carries is kept.
    return result.order ? result : { ...result, order: before };
  } catch (error) {
    throw withObservedOrder("custom", error, before);
  }
}

// In a script: what the adapter read before it gave up.
export function describeFailure(error: unknown) {
  const order = observedOrderOf(error);
  return order ? { refundedMinor: order.refundedAmountMinor, incomplete: order.incomplete } : null;
}
```

## Error handling

Every endpoint error carries a machine-readable `code` from `PAYMENT_ERROR_CODES` (also exposed on `authClient.$ERROR_CODES`). On the server, inspect thrown errors with `isPaymentPluginError` and `isPaymentProviderError`. When a provider request or response failed its schema, the error's `cause` is a `ProviderValidationError` (`isProviderValidationError`) with sanitized `issues` (`code` and `path` only) and the count of `omitted` ones. The guards recognize errors from every entry point of the package.

The operator decisions add five codes: `DECISION_STALE` (409: the `generation` or `decisionId` you
named no longer stands, or an amended capture is disputed again; `admin.resolveRefund` and
`admin.resolveCapture` carry the current `scope` to decide again, `admin.amendCapture` carries no
`scope`: read the order again, see
[Which generation a decision names](#which-generation-a-decision-names)), `NOTHING_TO_RESOLVE` (409:
the refund or capture holds nothing to decide, a closed or decided refund included, or the capture
has no decision to amend), `CAPTURE_NOT_FOUND` (404: the order knows no such capture),
`CAPTURE_BELOW_REFUNDS` (409: refund reservations an operator can release need more of a disputed
capture than any copy claims; the error carries the capture's `scope` with `decidable: null`,
`shortfallMinor`, `releasableMinor` and, when only the provider can clear part of it,
`awaitingProviderMinor`; its message states the same numbers), and `BALANCE_INVARIANT` (409: the
decision would leave refunds above the captured money; nothing was changed). A retry of an
`admin.resolveCapture` or `admin.amendCapture` that already applied answers `200` with
`capture: "unchanged"`, never an error.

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
      // With `discrepancy`: the native refund and void IDs in that money, which the block requires
      // to be read again before it clears. Empty when the adapter cannot name them.
      refundIds: error.refundIds,
      voidIds: error.voidIds,
      // With `discrepancy`: the money the rejected read saw (each operation with its source,
      // "detail" or "list"); the block requires a later read at least that strong.
      evidence: error.evidence,
      // Money the read reported without an operation it could name ({ refundMinor?, voidMinor? }).
      // The block holds it until an operator checks the provider and lifts it.
      unexplained: error.unexplained,
      // With `discrepancy`: copies of one payment that disagree on its gross capture
      // (CaptureConflict: { id, currency, observations: ObservedCapture[] }). The order books the
      // smallest observation; an operator decides the rest with `admin.resolveCapture`.
      captures: error.captures,
      // From `fetchRefund`: "refund" when the refund's own record does not add up, "order" when the
      // order's money does not. Undefined when the adapter did not say.
      scope: error.scope,
      // The order the adapter read before it gave up (its preflight read, or a recovery search after
      // a lost reply), with `incomplete` and `incompleteKind`. The plugin books it; a script can show it.
      order: observedOrderOf(error),
      // A schema failure: sanitized issues, never the raw validation error.
      validation: isProviderValidationError(error.cause) ? error.cause.issues : undefined,
    };
  }
  return { kind: "unknown" as const, fallbackCode: PAYMENT_ERROR_CODES.CHECKOUT_CREATION_FAILED.code };
}
```

## Coexisting with StreamPay

The StreamPay plugin remains untouched on `.` and `./client` and can run alongside `gccPayments` in the same Better Auth instance and client:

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
