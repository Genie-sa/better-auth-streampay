# Moyasar provider research

Research notes for building a Moyasar adapter in `better-auth-gcc-payments`. The adapter will follow the provider shape in `better-auth-bnpl/src/core/provider.ts`.

- **Researched:** 2026-12-02
- **Sources:** official Moyasar docs only:
  - `https://docs.moyasar.com/llms.txt` and `https://docs.moyasar.com/llms-full.txt` (guides and some API pages)
  - the rendered API reference pages under `https://docs.moyasar.com/api/...` (payments, invoices, payment intents, webhooks, tokens, errors, idempotency, pagination, metadata). These pages are **not** in `llms-full.txt`. Their URLs are listed in `sitemap.xml`.
  - the Postman collection at `https://docs.moyasar.com/assets/postman/moyasar_api_collection.postman_collection.json`
- **Conventions:** "**(inferred)**" marks a conclusion I drew rather than read. "**Not documented**" means I looked and found nothing. Everything else comes from the docs.

---

## 1. Basics

### Base URL and transport

- One base URL for test and live: `https://api.moyasar.com/v1`. The API key decides the mode. There is no separate sandbox host.
- HTTPS only. HTTP calls are rejected.
- Responses are JSON. Request bodies can be JSON (`Content-Type: application/json`) or form-encoded (`-d source[type]=...`). The docs show both.
- Hosted invoice pages are served from `https://checkout.moyasar.com/invoices/{id}?lang=en`, taken from the `url` field in the invoice example.

### Authentication

- HTTP Basic auth. The username is the API key and the **password is empty**: `Authorization: Basic base64("sk_test_xxx:")`.
- **Secret key** (`sk_test_…` / `sk_live_…`): allows every operation and is for server use only.
- **Publishable key** (`pk_test_…` / `pk_live_…`): officially "restricted to a single operation: Create Payment". In practice the docs also use it for `POST /v1/tokens` and `POST /v1/payment_intents/{id}/fulfill`, and the Custom UI guide even uses it from a backend to create `token` payments. It is safe to put in browser or mobile code.
- Card data must never reach the merchant's server (PCI). The docs say that posting cardholder data to your backend can get the merchant terminated. Collect cards only through moyasar.js, the mobile SDKs, or a direct browser→Moyasar `POST /v1/tokens`.
- **Allowed IPs (important):** the **live secret key only works from allow-listed IPs**. Live accounts must list at least one address. A request from any other IP gets `401 {"type":"authentication_error","message":"This IP Address is not whitelisted to do this operation"}`. The test environment accepts any IP until you restrict it. Limits: up to 100 entries, IPv4 blocks no wider than /16, IPv6 no wider than /32, and no private addresses. Publishable-key calls are not IP-restricted. See Gotchas: serverless hosts need a static egress IP.
- **Key rotation:** regenerating a secret key can keep the old key working for 1 hour, 24 hours, or 7 days. A secret key is shown only once at creation.

### Test vs live

| | Test | Live |
|---|---|---|
| Keys | `pk_test_` / `sk_test_` | `pk_live_` / `sk_live_` (appear after account activation) |
| Bank networks | none (sandbox) | real |
| Cards | only the documented test cards work. Any other card fails | real |
| IP allowlist | optional | required for the secret key |
| Webhook payload | `live: false` | `live: true` |

Calling live before the entity is activated returns `405 Method Not Allowed` or `account_inactive_error`.

### Rate limits

- `429 Too Many Requests` with `type: "rate_limit_error"`.
- **The actual limits are not documented.** There are no `Retry-After` or rate-limit headers in the docs either.

### Idempotency

- **There is no idempotency header.** Idempotency uses the `given_id` body field, a client-generated UUID (v4 recommended). `given_id` becomes the payment's `id`.
- Supported on `POST /v1/payments`, `POST /v1/payouts` and `POST /v1/payouts/bulk`. It is also accepted by `POST /v1/payment_intents/{id}/fulfill`.
- Retrying with the same `given_id` returns the original result. Reusing a `given_id` for a *different* payment returns `400` with `type: "used_given_id"`.
- Retry on a 5xx, a network error, or a timeout.
- **Invoices, refunds, captures and voids have no documented idempotency mechanism.** Invoice creation has no `given_id`, so a retried create can produce a duplicate invoice. Guard refunds yourself: re-fetch the payment and compare `refunded` before retrying (the docs' failure-handling guidance does exactly this).

### Pagination

- Page-number based. Pass `?page=N` (default 1). Pages hold 40 items and are ordered newest first.
- Response: `{ "<resource plural>": [...], "meta": { "current_page", "next_page", "prev_page", "total_pages", "total_count" } }`. `next_page` is `null` on the last page.
- A page-size parameter is not documented.
- The adapter's reference search follows `next_page` until it is `null`. A `next_page` that does not move forward (the page just read, or an earlier one) advertises invoices the search cannot reach, so the search throws as incomplete instead of ending there (review round 6). An empty page with a later `next_page` still moves forward and is read past. Each page must also answer with the `current_page` it was asked for: a terminal page 3 returned for a request of page 2 leaves page 2 unread, so the search throws as incomplete (review round 7). Pages must also be consecutive: a `next_page` that jumps ahead (page 3 named after page 1), or a terminal page whose own `total_pages` reports more pages, leaves pages unread and throws as incomplete (review round 8). Webhook setup applies these rules to `GET /v1/webhooks` and throws before creating anything.

### Error format

```json
{ "type": "validation_error", "message": "Data validation failed", "errors": { "amount": ["The value must be an integer."] } }
```

| HTTP | Meaning |
|---|---|
| 200 / 201 | OK / created. **A declined payment is also `201`**, with `status: "failed"` |
| 400 | Bad request or validation error |
| 401 | Bad API key, or IP not allow-listed |
| 403 | Key lacks permission. For example, a publishable key on a secret-only endpoint, which returns `api_error` "User not authorized" |
| 404 | Not found (`record_not_found`) |
| 405 | Entity not activated for live |
| 429 | Rate limited |
| 500 / 503 | Server error / maintenance |

Error `type` values: `validation_error`, `invalid_request_error`, `invalid_request`, `authentication_error`, `record_not_found`, `rate_limit_error`, `account_inactive_error`, `api_error`, `used_given_id`. Payment intents add `invalid_client_secret`, `intent_not_fulfillable` and `intent_not_cancelable`. Webhook verification adds `webhook_verification_invalid`, `_expired`, `_locked`, `_throttled` and `webhook_already_verified`. The docs say to handle unknown types by HTTP status.

Payment declines are reported in `source.message` (free text from the bank) and `source.response_code` (a two-character ISO 8583 code; `00` means approved). `response_code` is `null` when the payment failed before reaching the acquirer: 3DS failures, blocks, wallet-token errors, and timeouts. The docs say to map declines on `response_code` and to use `message` only for display.

---

## 2. Amounts and currencies

- **Minor units, as integers.** 1.00 SAR = `100`, 1.000 KWD = `1000`, 1 JPY = `1`. `amount_format`, `fee_format` and similar fields hold display strings such as `"600 SAR"`.
- **Minimums:**
  - Invoices: `amount >= 100` (from the schema).
  - Payment form: "minimum value is 100".
  - Create Payment API: only "a positive integer". **(Inferred:** treat 100 minor units as the floor everywhere.)
  - Refunds: `amount >= 100`. **Sandbox-verified:** a refund of 99 on a paid payment returns `400 validation_error` with `errors.amount: ["The value must be greater than or equal to 100."]`, and 100 succeeds (fixture `api/refund-below-minimum-error.json`). The adapter checks this before any request.
  - **Maximums are not documented.** Per-card limits produce declines instead.
- **Currencies:**
  - **SAR by default.** Invoice `currency` defaults to SAR. On payments, `currency` is required in the schema, though the docs' examples sometimes leave it out.
  - Multi-currency is **aggregation merchants only, on request**: AED, BHD, KWD, QAR and USD, for **Visa and Mastercard only**.
  - Settlement is always in SAR at a fixed Moyasar rate with an FX margin.
  - Refunds are issued in the original currency.
  - SADAD bills are SAR only.
  - mada is SAR only. **(Inferred:** mada is a domestic scheme and the multi-currency page names only Visa and Mastercard.)

---

## 3. Hosted checkout options

Moyasar has three customer-facing ways to collect payment. **There is no separate "Payment Links" product.** The dashboard's "send invoice by SMS" feature is just an invoice link.

| Option | Who renders the page | Server creates it? | Redirect back | Fits our "server-created hosted checkout"? |
|---|---|---|---|---|
| **Invoice** (`POST /v1/invoices`) | Moyasar-hosted page at `invoice.url` | Yes, with the secret key | `success_url` after payment, `back_url` on back button | **Yes. Best fit for v1.** |
| **Payment Form** (moyasar.js) | Our page embeds Moyasar's JS form | No. The browser creates the payment with the publishable key | `callback_url?id=…&status=…&message=…` | Embedded, not hosted. Needs a page in the app |
| **Payment Intent + Payment Form** | Our page embeds moyasar.js | Server locks amount, currency, description and callback_url with the secret key. Browser fulfills | `callback_url` (locked on the intent) | Embedded, with server-controlled amount. A good v2 "embedded" mode |

### 3.1 Invoices (recommended for v1)

Flow:

1. Server: `POST /v1/invoices` with the secret key.
2. Redirect the customer to `response.url`.
3. The customer pays on Moyasar's page. Every payment method enabled on the account appears there: cards, Apple Pay, STC Pay, SADAD if enabled, and so on.
4. Moyasar redirects to `success_url` when the invoice is paid.
5. Moyasar POSTs the invoice object to the invoice's `callback_url`, a server-to-server notification and not a redirect. `payment_*` webhooks also fire for the underlying payment. **(Inferred:** the docs say every payment fires webhooks, and invoice payments are ordinary payments with `invoice_id` set.)

**Create invoice:** `POST /v1/invoices` (secret key)

| Field | Req | Notes |
|---|---|---|
| `amount` | ✓ | integer, ≥ 100 |
| `currency` | ✓ in the schema | defaults to SAR in the guide |
| `description` | ✓ | shown to the payer on the invoice |
| `callback_url` | | **Server notification URL.** Receives a `POST` with the invoice object when paid. Unlike payments, it does not redirect the user |
| `success_url` | | where the payer lands after the invoice is `paid` |
| `back_url` | | where the payer goes on "back" |
| `expired_at` | | ISO date or datetime. A date-only value expires at 00:00 that day. Default `null`, meaning no expiry |
| `metadata` | | Listed in the guide and in the Postman body, but missing from the API reference request schema. **Sandbox-verified:** it works on create and comes back on the invoice, but it is **not** copied onto the invoice's payments |
| `phone` | | Saudi mobile number. Moyasar sends the link by SMS through the merchant's own Msegat account, so Moyasar must configure it first. If the SMS fails, the invoice is **not** created. If delivery is unconfirmed, the invoice exists and its id is in the error message |

**Response (invoice object):** `id`, `status`, `amount`, `currency`, `description`, `logo_url`, `amount_format`, **`url`** (the hosted page), `callback_url`, `success_url`, `back_url`, `expired_at`, `created_at`, `updated_at`, **`payments[]`** (full payment objects for every attempt against this invoice), `metadata`.

**Invoice statuses:** `initiated`, `paid`, `failed`, `refunded`, `canceled`, `on_hold`, `expired`, `voided`.
- `on_hold`: shown while a SADAD bill created from the invoice waits for payment. That is the only documented use.
- **There is no invoice status reference page and no transition diagram.** The docs hierarchy lists `invoice_status_reference` and `invoice_notifications`, but both pages 404. **(Inferred** from the status names and the payment statuses: `initiated → paid | expired | canceled`, then `paid → refunded | voided` following the underlying payment, and `initiated → on_hold → paid | expired` for SADAD.) Whether a partial refund moves the invoice to `refunded` is not documented.

**Other invoice endpoints:**

| Op | Endpoint | Notes |
|---|---|---|
| Fetch | `GET /v1/invoices/:id` | returns the invoice with `payments[]` |
| List | `GET /v1/invoices` | filters: `page`, `id`, `status`, `created[gt]`, `created[lt]`, `metadata[key]=value` |
| Update | `PUT /v1/invoices/:id` | the reference documents **only `metadata`**. The page summary mentions amount, description and expiry, but no fields are documented |
| Cancel | `PUT /v1/invoices/:id/cancel` | no body. Status becomes `canceled`. Note the method is **PUT**, not POST |
| Bulk create | `POST /v1/invoices/bulk` | `{ "invoices": [...] }`, up to 50. `phone` is not supported |

**Invoice ↔ payment link:**
- Each payment has `invoice_id`.
- Each invoice has `payments[]`.
- A payment can be created against an existing invoice: pass `invoice_id` in `POST /v1/payments`, or set `invoice_id` in moyasar.js (the amount must match).

**Redirect to `success_url`:** **the query parameters appended to `success_url` are not documented.** **(Inferred:** don't rely on them.) Put our own reference in the URL, e.g. `success_url=https://app/x/return?ref=<orderRef>`, then fetch the invoice server-side and check `status === "paid"`, `amount` and `currency`. Also find the payment in `payments[]` with `status` in `paid`/`captured`. This needs live verification in the sandbox.

**Invoice `callback_url` authenticity:** **no signature or secret is documented** for this POST. Treat the body as a hint only and re-fetch the invoice with the secret key. Prefer the account webhooks (§6), which carry `secret_token`.

**Invoices and manual capture:** the invoice API has no `manual` or authorize-only flag. **(Inferred:** hosted invoices always capture immediately, so authorize-then-capture is not available through hosted checkout.)

### 3.2 Payment form (moyasar.js)

- Include the form assets, add a container element, and call `Moyasar.init({...})`.
- Key options:
  - `element`, `amount`, `currency`, `description`, `publishable_api_key`, `callback_url` (all required)
  - `methods` (`creditcard`, `applepay`, `samsungpay`, `stcpay`)
  - `supported_networks` (`mada`, `visa`, `mastercard`, `amex`, `unionpay`; default is all except amex)
  - `metadata`, `language` (`en`/`ar`), `invoice_id`, `apply_coupon`, `statement_descriptor`
  - `credit_card: { save_card, manual }`, `apple_pay: {...}`, `samsung_pay: {...}`
  - hooks: `on_initiating` (can cancel or override amount, description, callback_url, metadata), `on_completed(payment)` (fires **after the payment is created but before the 3DS redirect**, so persist the payment id here), `on_failure`, `on_redirect`
  - `use_payment_intent` + `payment_intent: {id, client_secret}` (needs moyasar.js ≥ 2.3.0)
- Card flow:
  1. The form `POST /v1/payments` with the publishable key and gets `initiated` plus `source.transaction_url`.
  2. The browser goes through 3DS.
  3. Moyasar redirects to `callback_url?id=<paymentId>&status=<paid|failed|…>&message=<text>`. Example: `https://www.my-store.com/payments_redirect?id=79cced57-…&status=paid&message=Succeeded`.
- **The redirect parameters are unsigned.** The docs say to always `GET /v1/payments/:id` with the secret key and check `status`, `amount` and `currency` before fulfilling.
- Apple Pay also needs domain verification or registration in the dashboard (or an Apple developer certificate). Samsung Pay needs a Samsung service ID and certificate. Google Pay Web is documented too.

### 3.3 Payment intents

Use payment intents when the browser collects payment details but the server must fix the amount. This closes the publishable-key hole where a tampered client could create a payment for any amount.

| Op | Endpoint | Key |
|---|---|---|
| Create | `POST /v1/payment_intents` `{amount, currency?, description?, callback_url?}` | secret |
| Fulfill | `POST /v1/payment_intents/:id/fulfill` `{client_secret, source, metadata?, given_id?, invoice_id?, splits?, apply_coupon?}` | publishable |
| Fetch | `GET /v1/payment_intents/:id` | secret |
| Cancel | `POST /v1/payment_intents/:id/cancel` | secret |

- `amount`, `currency`, `description` and `callback_url` are **locked** at creation.
- `callback_url` **must** be set on the intent if card or token payments will be used. Otherwise fulfillment fails.
- Intent statuses: `created`, `fulfilled`, `canceled`.
- Intents expire **1 hour** after creation. That window is fixed. **Expiry is not a status**: an expired intent stays `created`, so check `expires_at`.
- **`fulfilled` does not mean paid.** Each intent creates exactly one payment, and a declined payment still consumes the intent. Validation and `client_secret` errors do not consume it.

---

## 4. The payment object

```jsonc
{
  "id": "uuid",                 // = given_id when provided
  "status": "initiated",        // see below
  "amount": 10000,              // minor units
  "fee": 0,                     // ESTIMATED fee incl. VAT, minor units
  "currency": "SAR",
  "refunded": 0,                // cumulative refunded amount (<= amount)
  "refunded_at": null,
  "captured": 0,                // captured amount (<= amount), for manual payments
  "captured_at": null,
  "voided_at": null,
  "description": "…",           // merchant-only, never shown to payer
  "amount_format": "100.00 SAR", "fee_format": "…", "refunded_format": "…", "captured_format": "…",
  "invoice_id": "uuid|null",
  "ip": "…",                    // payer IP (schema mistakenly types it as uuid)
  "callback_url": "…",
  "created_at": "…", "updated_at": "…",
  "metadata": { "order_id": "…" },
  "source": { … },              // per type, below
  "splits": [ … ]               // only for entities created after 2025-10, on request
}
```

### Statuses

| Status | Meaning |
|---|---|
| `initiated` | Created. The payer must still act (3DS, STC Pay OTP, SADAD bill pending) |
| `paid` | Charged (purchase flow) |
| `failed` | Declined or errored. See `source.message` and `source.response_code` |
| `authorized` | Held but not captured (`manual: true`) |
| `captured` | An authorized payment that was captured |
| `refunded` | Refunded. **This includes partial refunds.** Compare `refunded` with `amount`/`captured` |
| `voided` | Cancelled before settlement: from `authorized`, or from `paid`/`captured` within about 2 hours |
| `verified` | The card was verified during tokenization |
| `expired` | A SADAD bill that was not paid by `expired_at` |

Transitions (from the docs' flow diagrams):

```
purchase:       initiated ─► paid ─► refunded
                     │          └──► voided   (≈2h window)
                     └─► failed
authorization:  initiated ─► authorized ─► captured ─► refunded
                                  │            └─────► voided (≈2h)
                                  └─► voided
SADAD:          initiated ─► paid | expired   (or failed at issue time)
```

Caveats:
- **An `authorized` payment that the issuer auto-voids stays `authorized`.** Moyasar does not update the status, so the merchant has to track capture windows.
- A payment that failed with `TIMED_OUT` may later turn out to have gone through. Moyasar then reverses it, and its status becomes `voided` or `refunded`.

### Source types

**Request (`source.type`):**
- `creditcard`: `name` (at least 2 words, English letters), `number` (16–19 digits), `month`, `year`, `cvc`, optional `statement_descriptor`, `3ds` (default true), `manual`, `save_card`, `card_auth_id`, `card_auth_data`.
- `token`: `token` (`token_…`), optional `cvc`, `statement_descriptor`, `3ds`, `manual`.
- `applepay`: either the encrypted `token`, or decrypted fields (`number` DPAN, `month`, `year`, `cryptogram`, `device_id`, `eci`, `last_four`). Also `manual` and `save_card`.
- `samsungpay`: the encrypted `token` or decrypted fields. Also `manual` and `save_card`.
- `stcpay`: `mobile` (a Saudi 05x number), optional `cashier`, `branch`.
- `sadadbill`: optional `expired_at` (no more than 29 days out).

**Response `source`:**
- **card / Apple Pay / Samsung Pay:**
  - `company` (mada, visa, master, amex, unionpay), `name`, `number` (masked; for wallets, the last four plus a masked `dpan`)
  - `gateway_id`, `token` (when saved), `message`, `transaction_url` (3DS URL, only while `initiated`)
  - `reference_number` (RRN, 12 digits; not unique across schemes), `refund_reference`, `void_reference`, `capture_reference` (RRNs, `null` until the operation happens)
  - `authorization_code`, `response_code`
  - `issuer_name`, `issuer_country`, `issuer_card_type` (debit, credit, charge_card, unspecified), `issuer_card_category`
- **stcpay:** `mobile`, `reference_number`, `cashier`, `branch`, `transaction_url`, `message`. The `transaction_url` is the OTP endpoint: POST `otp_value` to it.
- **sadadbill:** `sadad_number`, `provider_name`, `biller_code`, `gateway_id` (`moyasar_sb_…`), `expired_at`, `message`.

**Not available:**
- **A `samsungpay`/`applepay` "type" for Google Pay is not documented.** **(Inferred:** Google Pay comes back as a card-like source.)
- **There is no `mada` source type.** mada is a `creditcard` with `company: "mada"`.

### Metadata

- Applies to payments, invoices, payouts and tokens.
- At most **30 keys**, key names up to **40 characters**, values up to **500 characters**. String values only. The adapter reserves three keys of its own (`gcc_order_reference` and `gcc_request_key` on every invoice, `gcc_locale` when the checkout sets a language), so merchants get **27**.
- Unset a key by sending an empty value. Clear everything by sending empty `metadata`.
- Searchable with `GET /v1/payments?metadata[key]=value` (and the same on invoices). **Sandbox-verified:** several `metadata[...]` filters in one query combine with AND.
- No sensitive data.

### Fees

- `fee` / `fee_format` hold an **estimated** fee including VAT.
- **Not documented:** when the estimate becomes final, and whether refunds return fees. The guide says to prefer a void over a refund because "voids … avoid processing fees". Authoritative fees are in the settlement files and lines (`/v1/settlements`, `/v1/transfers`).

---

## 5. Payment operations

| Op | Endpoint | Key | Body | Allowed from |
|---|---|---|---|---|
| Create | `POST /v1/payments` | publishable (secret also works) | see §4. Plus `given_id`, `amount`, `currency`, `description`, `callback_url` (**required** for `creditcard`/`token`), `metadata`, `apply_coupon`, `invoice_id`, `splits` | – |
| Fetch | `GET /v1/payments/:id` | secret | – | any |
| List | `GET /v1/payments` | secret | query: `page`, `id`, `status`, `created[gt]`, `created[lt]`, `updated[gt]`, `updated[lt]`, `metadata[key]`, `card_last_digits`, `receipt_no` (RRN) | – |
| Update | `PUT /v1/payments/:id` | secret | `description`, `metadata` only | any |
| Refund | `POST /v1/payments/:id/refund` | secret | optional `amount` (defaults to the full amount) | `paid`, `captured` |
| Capture | `POST /v1/payments/:id/capture` | secret | optional `amount` (defaults to the full amount; no more than the authorized amount) | `authorized` |
| Void | `POST /v1/payments/:id/void` | secret | none | `authorized`, `paid`, `captured` |

Refund, capture, void and update all return the **updated payment object** (200).

Create results:
- `initiated` with `source.transaction_url`: redirect there (3DS, or the STC Pay OTP).
- `paid` / `authorized`: done.
- `failed`: still HTTP **201**.

Rules and limits:
- **Refunds:**
  - Partial refunds are supported. The maximum is `amount` for `paid` and `captured` for `captured`.
  - After any refund, status becomes `refunded`.
  - **Several partial refunds are not documented.** `refunded` is described as a cumulative amount ("less than or equal to the payment amount"), which suggests several partial refunds are allowed up to the total. **(Inferred; must verify in the sandbox.)**
  - **There is no refund object or refund ID.** The only artefacts are the cumulative `refunded`, `refunded_at` (latest), and a single `source.refund_reference` RRN.
  - On live aggregation accounts, the Moyasar balance must cover the refund.
  - SADAD bills cannot be refunded, captured or voided.
- **Capture:**
  - Partial capture is supported.
  - **Multiple captures are not documented. (Inferred:** a single capture per payment, given the one `captured`/`captured_at` pair and a status that flips to `captured`.)
  - Capture window: **14 days on mada**. Other schemes "may allow longer". If you neither capture nor void, the hold expires on its own.
- **Void:**
  - From `authorized`: within the capture window (14 days on mada).
  - From `paid`/`captured`: only within **about 2 hours** of the transaction ("only if the amount is not settled yet"). After that, refund instead.
  - Voids are preferred: they are instant and avoid fees.
- **Failure handling** (docs' recommendation):
  - On a capture, void or refund error: `GET` the payment. If the operation already happened, you're done. Otherwise retry **once**.
  - If a capture fails again, ask for another card.
  - If a void fails again on an authorized payment, do nothing (the hold expires). On a paid payment, refund instead.
  - If a refund fails again, contact support.
- **Manual (authorize-only):** set `source.manual: true`. Supported for creditcard, token, applepay and samsungpay. The result is `authorized`.
- **3DS:**
  - On by default for cards.
  - `3ds: false` (MOTO) only works if the account is enabled for MOTO, and liability then stays with the merchant.
  - Token payments skip 3DS by default, except save-only tokens, which always run 3DS.
  - Standalone 3DS (`/v1/card_auths`, `card_auth_id`, `card_auth_data`) is only for selected merchants.
- **Coupons:** dashboard coupons can apply automatically by BIN, which changes the charged amount. Send `apply_coupon: false` when the amount must be exact. **(Inferred:** always send it from a server-priced checkout so the paid amount matches our order total. Confirm how a coupon shows up in `amount`.)

---

## 6. Webhooks

### Management API (secret key)

| Op | Endpoint | Notes |
|---|---|---|
| Create | `POST /v1/webhooks` `{ "http_method": "post", "url": "https://…", "shared_secret": "…", "events": [...] }` | Leave out `events` for a **global** webhook that receives all current and future events. The response includes `verified` |
| List | `GET /v1/webhooks` | `{ "webhooks": [...] }` |
| Fetch | `GET /v1/webhooks/:id` | |
| Delete | `DELETE /v1/webhooks/:id` | returns `{ "message": "Webhook was deleted successfully" }` |
| Available events | `GET /v1/webhooks/available_events` | `{ "events": [...] }` |
| Verify | `POST /v1/webhooks/:id/verify` `{ "code": "482913" }` | see below |
| Resend code | `POST /v1/webhooks/:id/resend_verification` | at most once a minute |
| Attempts | `GET /v1/webhooks/attempts`, `GET /v1/webhooks/attempts/:id` | delivery log: `webhook_id`, `event_id`, `event_type`, `retry_number`, `result`, `message`, `response_code`, `response_headers`, `response_body` |

Webhooks can also be configured in the dashboard (Settings → Webhooks). The dashboard requires an HTTPS endpoint, a secret token, the HTTP method, and the events.

**Ownership verification:**
- A new webhook may come back with `verified: false`. Moyasar then sends one `webhook_verification` event to the URL with `data.verification_code` (6 digits). That event is **sent once and never retried**.
- Until you POST the code back, **the webhook receives nothing, and those events are never delivered later.**
- The code is valid for 30 minutes and locks after 5 wrong attempts.
- **(Inferred** design idea: our webhook handler can recognise `type === "webhook_verification"`, check `secret_token`, and call `/verify` itself with the secret key. That makes setup automatic.)

### Event types

- From `available_events` and the reference: `payment_paid`, `payment_failed`, `payment_voided`, `payment_authorized`, `payment_captured`, `payment_refunded`, `payment_abandoned`, `payment_verified`, `card_auth_authenticated`, `card_auth_failed`.
- The SADAD guide also uses **`payment_expired`**.
- The Postman "Create Webhook" body also lists `payment_canceled`, `payment_expired`, `balance_transferred` (settlements), and `payout_initiated`, `payout_paid`, `payout_failed`, `payout_canceled`, `payout_returned`.
- **`payment_abandoned` and `payment_canceled` are not described anywhere. (Inferred:** `abandoned` is probably an `initiated` payment that the payer never completed.)
- **Invoice-level events exist:** `invoice_canceled` and `invoice_expired` appear in `available_events` and were delivered in the sandbox with the full invoice object as `data` (fixtures `webhooks/invoice-canceled.json`, `webhooks/invoice-expired.json`). The research pass missed them because the docs never mention them. Invoices also notify through their own unauthenticated `callback_url`, which the adapter does not use.

### Payload

```json
{
  "id": "event uuid",
  "type": "payment_paid",
  "created_at": "2024-01-15T10:05:12Z",
  "secret_token": "<the shared_secret you configured>",
  "account_name": "My Store",
  "live": true,
  "data": { /* full payment object for payment_* events */ }
}
```

### Authenticity

- **There is no signature header and no HMAC.** The only mechanism is `secret_token` in the JSON body, which echoes the webhook's `shared_secret`.
- Verify it with a constant-time comparison against the configured secret.
- **(Inferred** hardening: the token is a static bearer secret with no timestamp, so anyone who sees one payload can replay or forge events. Treat a verified webhook as a trigger, re-fetch `GET /v1/payments/:id` with the secret key, and act on the fetched state. Also check that `live` matches the key mode.)
- An IP allowlist of Moyasar's outbound webhook IPs is **not documented**.

### Delivery

- Return 2xx quickly and do the work afterwards.
- Retries: on a non-2xx response, Moyasar retries **5 more times** (6 attempts in total), then drops the message.

  | Attempt | Wait after a failure |
  |---|---|
  | 1 (immediate) | 1 minute |
  | 2 | 10 minutes |
  | 3 | 30 minutes |
  | 4 | 1 hour |
  | 5 | 2 hours |
  | 6 | dropped |

- Delivery timeout: **not documented**.
- **Ordering is not documented. (Inferred:** retries make out-of-order delivery possible, for example `payment_refunded` arriving before a retried `payment_paid`. Derive state from a fresh fetch, not from the event order.)
- **Dedupe key:** event `id`. The attempts API exposes it as `event_id`, and retries share the same event id. The SADAD guide warns that "webhooks can repeat", so make handlers idempotent.

---

## 7. Tokens, saved cards and recurring billing (for later)

**Ways to get a token** (`token_…`):
1. **Save during a payment:** `source.save_card: true` on creditcard, applepay or samsungpay.
   - `source.token` comes back immediately, even while the payment is `initiated`. Persist it in `on_completed` or from the create response.
   - The token becomes `active` after 3DS.
   - The merchant must have the Tokenization feature enabled.
2. **`POST /v1/tokens`, default flow** (publishable key, creditcard only):
   - Body: `name`, `number`, `month`, `year` (**2-digit** in the docs), `cvc`, `callback_url` (required), `metadata`.
   - Moyasar runs a 1 SAR authorization that is voided automatically. The response is `initiated` with a `verification_url`. Redirect there for 3DS. The customer returns to `callback_url` and the token becomes `active`.
   - Fetch the token to confirm before use.
3. **`POST /v1/tokens` with `save_only: true`:**
   - A short-lived, single-use token with no charge and no 3DS at creation.
   - The backend then creates a `token` payment, and 3DS runs for the real amount.
   - **This does not produce a reusable token.**

Other token facts:
- Token object fields: `id`, `status`, `brand`, `funding`, `country`, `month`, `year`, `name`, `last_four`, `verification_url`, `message`, `metadata`, `created_at`, `updated_at`.
- Statuses: `initiated`, `active`, `inactive` (verification failed or card expired), `expired`.
- `GET /v1/tokens/:id` (secret) fetches a token. `DELETE /v1/tokens/:id` (secret) deletes it and returns 204.
- Tokens are invalidated automatically when the card expires.
- No "list tokens by customer" endpoint is documented, and there is **no customer object**. Store token ↔ user mappings ourselves.

**Charging a saved card (merchant-initiated):**
- `POST /v1/payments` with `source: { type: "token", token, cvc?, 3ds?, manual? }` and `callback_url`. `callback_url` is required even when no redirect happens.
- Only `active` tokens work. By default no 3DS runs, so the payment returns `paid` or `failed` synchronously. **(Inferred** from "3DS not triggered by default".)
- Some issuers require `cvc` for recurring charges.
- **Not documented:** CIT/MIT or stored-credential flags, network transaction IDs, mandate data, and whether a soft decline can force a 3DS step-up. Use `3ds: true` to step up manually; the payment then returns `initiated` with a `transaction_url` that needs the customer.

**Subscriptions:** Moyasar has **no subscription, plan or schedule API**. The only "subscriptions" in the docs belong to the WooCommerce plugin, which drives recurring charges from saved tokens. We would own scheduling, retries and dunning on top of token charges.

---

## 8. Sandbox testing

**Cards:**
- Use test keys. **Any card not listed fails.**
- Name: at least 2 words. Expiry: any future date. CVC: any 3 digits (4 for Amex).
- 3DS runs on test cards with a simulated challenge page. **(Inferred:** the challenge UI details are not documented.)

| Network | Paid (00) | Unspecified failure (99) | Insufficient funds (51) | Lost card (41) | Declined (05) | Expired (54) | Exceeds withdrawal limit (61) | Stolen (43) |
|---|---|---|---|---|---|---|---|---|
| mada | `4201320111111010` | `4201320000013020` | `4201320000311101` | `4201320131000508` | `4201321234411220` | `4201322267774310` | `4201326324640570` | `4201321144311528` |
| Visa | `4111111111111111` | `4123120000000000` | `4123120001090000` | `4123450131000508` | `4123120001090109` | `4123128518640738` | `4123123033308648` | `4123125276780003` |
| Mastercard | `5421080101000000` | `5105105105105100` | `5457210001000092` | `5204010101000000` | `5204730000002514` | `5105107550274126` | `5105106475101067` | `5105107304607225` |
| Amex | `340000000900000` | `371111111111114` | `340033000000000` | `340012340501000` | `340033000000133` | `340000018441278` | `340000753060788` | `340000418501838` |
| UnionPay | `6200000000000005` | `6200000000000013` | `6200000000000021` | `6200000000000039` | `6200000000000047` | `6200000000000054` | `6200000000000062` | `6200000000000070` |

Visa 3DS scenarios (all have `response_code` null):

| Card | Result |
|---|---|
| `4111114005765430` | paid, frictionless authentication |
| `4111118250252531` | failed: "3DS: attempted but not available…" (ECI 06) |
| `4111113343111067` | failed: 3DS service error during enrollment check |
| `4111116611600661` | failed: card not enrolled in 3DS |
| `4111112205628150` | failed: 3DS service error during the authentication attempt |
| `4111115784228433` | failed: authentication rejected by the issuer |
| `4111115620358287` | failed: authentication unavailable |

**Apple Pay / Samsung Pay:**
- There are no test cards. A **real card in the wallet** with test keys is required.
- The outcome depends on the **amount**, and any other amount fails:

  | Amount (minor) | Result |
  |---|---|
  | 20000–30000 | paid |
  | 100000–110000 | 99 |
  | 110100–120000 | 51 |
  | 120100–130000 | 41 |
  | 130100–140000 | 05 |
  | 140100–150000 | 54 |
  | 150100–160000 | 61 |
  | 160100–170000 | 43 |

**STC Pay:**
- At initiation, these mobile numbers fail:

  | Mobile | Failure |
  |---|---|
  | `0515555555` | not registered |
  | `0515555556` | update info |
  | `0515555557` | invalid account |
  | `0515555558` | OTP attempts exhausted |
  | `0515555559` | wait 60s |

  Any other number returns `initiated`.
- The OTP then decides the outcome:

  | OTP | Result |
  |---|---|
  | `123456` or `000000` | paid |
  | `111111` | insufficient balance |
  | `222222` | daily limit |
  | `333333` | max amount |
  | `444444` | timeout |
  | any other | "Invalid OTP" |

**SADAD (test):**
- On by default in test. In live, ask support to enable it.
- Every bill becomes `paid` about 5 minutes later through a webhook, except amount `50000`, which becomes `expired` (`payment_expired`).

**Not documented:** an amount-based failure simulation for cards (cards use the card table), invoice-specific test behaviour, sandbox rate limits, and test-mode webhook quirks.

---

## 9. Gotchas

1. **Live secret key IP allowlist.** Every server call (fetch, refund, capture, invoice create) must come from an allow-listed static IP. Vercel, Netlify and Cloudflare Workers with rotating egress will get `401` in live unless they route through a static egress or proxy. The test environment won't catch this unless you restrict test IPs too. Put this in the package README.
2. **Declines are `201`.** Never treat a 2xx as success. Check `status`.
3. **Every redirect is unsigned.** Payment `callback_url?id&status&message` and invoice `success_url` can both be forged. Always re-fetch with the secret key and compare `amount`, `currency` and our reference.
4. **The webhook "signature" is a plaintext shared secret in the body** (`secret_token`). There is no HMAC, timestamp or replay protection. Use a constant-time compare, then re-fetch.
5. **Unverified webhooks silently drop events** forever. The verification event is sent once, with no retry. Created webhooks must be verified within 30 minutes.
6. **A partial refund still sets status to `refunded`.** Derive full vs partial from `refunded` vs `amount`/`captured`.
7. **There are no refund or capture IDs.** One `refund_reference` RRN plus cumulative amounts. Refund idempotency has to be built ourselves (fetch, compare `refunded`, then call). In practice the one-refund-per-payment rule is the backstop: a duplicate dispatch is refused with "already refunded".
8. **`authorized` never moves to voided when the issuer expires the hold.** Track the capture window (14 days on mada) ourselves.
9. **The paid-payment void window is about 2 hours.** After that, `cancel` has to become a refund.
10. **`TIMED_OUT` failures can be reversed later** (`voided`/`refunded`) if the charge actually went through. Don't fulfil on `failed` and don't double-charge on retry. Use `given_id`.
11. **Invoice creation is not idempotent**, and no `given_id` is documented. Persist our checkout row first, and on a retry list invoices by `metadata[order_ref]` before creating a new one. **(Inferred** mitigation; it depends on metadata working on create.)
12. **The invoice `callback_url` is a server notification, not a redirect.** The payment `callback_url` is a browser redirect. Same name, different semantics.
13. **Invoice `metadata` on create** is in the guide and in Postman but not in the API schema. **Sandbox-verified:** it works, but it is **not** copied onto the invoice's payments, so `payment_*` webhooks carry no order reference. Route them by `invoice_id`.
14. **Coupons can change the charged amount** unless `apply_coupon: false` is sent. The invoice API doesn't document `apply_coupon`.
15. **`callback_url` is required for `creditcard`/`token` payments**, even server-side merchant-initiated token charges.
16. **The publishable key can create `token` payments** (shown in the docs). **(Inferred** risk: anyone holding a `token_…` id and the publishable key could charge it. Treat token ids as secrets and prefer secret-key calls server-side.) Payment intents close this for browser flows.
17. **Error `type` strings vary**, e.g. `invalid_request` vs `invalid_request_error`. Branch on HTTP status first.
18. **Schema bug:** `ip` is typed as `uuid`. Treat it as a string.
19. **`expired_at` given as a date only** expires at 00:00 that day, effectively the *previous* evening locally.
20. **Multi-currency must be enabled per account**, covers Visa and Mastercard only, and is aggregation-only. `supportedCurrencies` should come from config, not be hard-coded beyond SAR.
21. **Event names differ between `available_events` and Postman** (`payment_canceled`, `payment_expired`, payouts and others). Ignore unknown types gracefully.
22. **Settlement is twice weekly for aggregation merchants**, and fee and chargeback lines appear only in settlement files. There is no dispute API.

---

## 10. Open questions (to settle in the sandbox or with Moyasar support)

1. What query parameters, if any, are appended to an invoice's `success_url`? Is a redirect also sent on failure, or only `back_url`?
2. ~~Does `POST /v1/invoices` accept `metadata`, and is it copied to the payments created on the invoice page?~~ Yes, and no (sandbox-verified).
3. ~~Are several partial refunds on one payment allowed?~~ No: one refund per payment (sandbox-verified).
4. Which invoice status transitions follow a payment refund or void, in full and in part?
5. What exactly triggers `payment_abandoned` and `payment_canceled`? Do `payment_*` webhooks fire for invoice-page payments? (Expected yes.)
6. What are the rate limits, and is there a `Retry-After` header?
7. Does Moyasar publish webhook source IPs, and what is the delivery timeout?
8. Can a hosted invoice be restricted to certain methods (e.g. cards only), or have its language forced (`?lang=ar` on `url`)?
9. Can an invoice be authorize-only (manual capture)? I assume not.
10. Are there CIT/MIT indicators for token charges, and what happens on a soft decline requiring SCA?

---

## 11. Adapter mapping

> This is the pre-build plan from the research pass. The shipped adapter differs (synthetic refund IDs, void mapping, capability names); see **Adapter decisions** at the end of this document for what it actually does.

Recommended v1 model: **one checkout = one Moyasar invoice.**
- `providerCheckoutId` = invoice id.
- `providerOrderId` = invoice id until a payment exists, then the paid payment id. Alternatively keep the invoice id and resolve the payment from `invoice.payments[]` when needed.
- **(Inferred** design. The key point is that refund, capture and void act on the **payment** id, while hosted checkout produces an **invoice** id. Store both.)

| Provider method | Moyasar call(s) | Notes |
|---|---|---|
| `createCheckout(input)` | `POST /v1/invoices` `{ amount: totalAmount.minor, currency, description, success_url: merchantUrl.success (+ our ref), back_url: merchantUrl.cancel, callback_url: <our invoice-notify endpoint>, expired_at: now + expiresInMinutes, metadata: { order_ref, ...input.metadata } }` | Return `redirectUrl = invoice.url` and `checkoutId = invoice.id`. Items, buyer and address are not supported; put them in the description or metadata within the limits (30 keys, 40-char names, 500-char values). Validate amount ≥ 100. No idempotency, so persist first and dedupe by metadata. |
| `fetchOrder(id)` | `GET /v1/invoices/:id`. Pick the payment in `payments[]` with status `paid`/`captured`/`refunded`/`voided`, else the latest. Or `GET /v1/payments/:id` if we hold a payment id | Map: `capturedAmountMinor` = `amount` when `paid` (or `captured` for manual payments); `refundedAmountMinor` = `refunded`; `voided` means canceled. `closed` = status in `refunded` (full), `voided`, `failed`, `expired`, `canceled`. |
| `capture(id, args)` | `POST /v1/payments/:paymentId/capture` `{ amount? }` | Only for payments created with `manual: true`, which hosted invoices can't create. For v1 hosted checkout, capture is a no-op or unsupported. A single capture. |
| `refund(id, args)` | `POST /v1/payments/:paymentId/refund` `{ amount }` | Allowed from `paid`/`captured`. There is no refund id: synthesize `refundId` from `${paymentId}:${refundedAfter}` or use `source.refund_reference`. Before retrying, re-fetch and compare `refunded`. `amountMinor` = new `refunded` minus previous `refunded`. |
| `cancel(id, args)` | No payment yet: `PUT /v1/invoices/:id/cancel`. Payment `authorized`: `POST /v1/payments/:id/void`. Payment `paid` within about 2 hours: `POST /v1/payments/:id/void`, otherwise refund the full amount (or report that cancel isn't possible) | Partial cancel is not supported. |
| `voidCheckout(checkoutId)` | `PUT /v1/invoices/:id/cancel` | Fails if the invoice is already paid. Then fetch and report what was captured. |
| `verifyWebhook(req)` | Parse the JSON. Compare `body.secret_token` with the configured secret in constant time. Check `body.live` against the key mode | `dedupKey = body.id`. If `type === "webhook_verification"`, optionally auto-call `POST /v1/webhooks/:data.webhook_id/verify`. Invoice `callback_url` POSTs have no secret: verify them by re-fetching the invoice. |
| `webhookDedupKey(event)` | event `id` | Retries reuse it. |
| `toCanonicalEvent(payload)` | `payment_paid` → approved; `payment_authorized` → authorized; `payment_captured` → captured; `payment_failed` / `payment_abandoned` → declined; `payment_refunded` → refunded (full or partial from `data.refunded` vs `data.amount`); `payment_voided` / `payment_canceled` → canceled; `payment_expired` → expired; others → `null` | `orderId` = `data.id` (payment). Map back to our checkout via `data.invoice_id` or `data.metadata`. Re-fetch before applying state. |
| `preCheck` | none | Moyasar has no eligibility or pre-qualification API. Return eligible. |
| `authorize` | none | No separate authorise call. Authorization happens at payment creation with `manual: true`. |
| `closePayment` | none | Not a concept in Moyasar. |

### Capability flags

```ts
capabilities: {
  preCheck: false,
  separateAuthorise: false,   // hosted invoices capture immediately; manual auth needs direct/embedded payments (v2)
  voidCheckout: true,         // PUT /invoices/:id/cancel
  closePayment: false,
  partialCapture: true,       // only relevant once manual (authorize-only) payments are supported
  partialRefund: true,
  multipleCaptures: false,    // (inferred) single capture per payment
  disputes: false,            // no dispute API; chargebacks only in settlement files
  captureRequiresShipping: false,
  partialCancel: false,
  cancelClosesPayment: true,  // void moves the payment to `voided` (terminal)
  operationReferences: false, // refunds/captures carry no merchant reference or id
}
supportedCountries: ["SA"]
supportedCurrencies: ["SAR"] // plus AED, BHD, KWD, QAR, USD only if enabled on the account (aggregation, Visa/MC)
```

Moyasar-specific adapter config (inferred):
- `secretKey`
- `publishableKey` (only for a future embedded mode)
- `webhookSecret` (the `shared_secret`)
- `mode` (derived from the key prefix)
- optional `invoiceNotifyUrl`
- `applyCoupon: false` by default
- a note about static egress IPs for live

## Sandbox-verified findings (2026-12-02)

Checked against the test entity with real API calls:

- **One refund per payment.** A partial refund of 300 on a 1000 payment moved it to `refunded` (`refunded: 300`). A second refund, of any amount, returned `invalid_request: "Payment is already refunded."` Model Moyasar as `partialRefund: true`, `multipleRefunds: false`.
- **Invoice metadata works on create** and comes back on the invoice (`metadata.order_id`). It is **not** copied onto the invoice's payment: a payment created on the invoice reports `metadata: null`.
- **Card payments created with the publishable key** return `status: initiated` with a `source.transaction_url`. In test mode that URL leads to an "ACS Emulator for 3DS V2" page with a result dropdown (Y, N, cancelled, U, R, E) and a Submit button, so 3DS outcomes can be scripted headlessly.
- **Callback redirect after 3DS:** `callback_url?id=<payment id>&status=paid&message=APPROVED`. It is unsigned, so always re-fetch the payment with the secret key.
- **Hosted invoice page** (`checkout.moyasar.com/invoices/<id>`) shows Apple Pay, Sadad Bill and a card form. Its card form would not submit under headless automation (the CVC field clears on submit), so the invoice `success_url` redirect params are still unconfirmed. Test that flow in a real browser.
- `GET /v1/webhooks` works with the secret key (empty list), so webhooks can be managed through the API.
- **Webhook setup is fully automatable through the API.** `POST /v1/webhooks` (`url`, `http_method`, `shared_secret`, `events: []` = all) returned `verified: false`. Moyasar then immediately POSTed a `webhook_verification` event to the URL with `data.verification_code`, and `POST /v1/webhooks/:id/verify {"code"}` returned `verified: true`. No email or dashboard needed.
- **Real deliveries:** `payment_paid` and `payment_refunded` arrived within seconds. Headers: `X-Event-Id`, `X-Event-Type`, `X-Event-Attempt-Number`, `X-Event-Secret`. **`X-Event-Secret` equals the shared secret** (as does `secret_token` in the body). Compare it with a constant-time check; there is still no HMAC over the body.
- Body shape: `{ id, type, created_at, secret_token, account_name, live, data: <payment> }`.
- **Refund minimum is 100 minor units.** A 99 refund returned `400 validation_error` ("The value must be greater than or equal to 100."); 100 succeeded.
- **Metadata filters combine with AND.** `GET /v1/invoices?metadata[gcc_order_reference]=R&metadata[gcc_request_key]=K` returned only the invoice carrying both values; a mismatching pair returned none.
- **A voided authorization looks like a voided purchase.** Both report `status: "voided"`, `captured: 0` and the full `amount` (fixtures `api/payment-voided.json`, `api/payment-voided-authorized.json`). The invoice tells them apart (round 13): the voided purchase's invoice is `voided` (`api/invoice-voided.json`), while a manual authorization's invoice stays `initiated` through authorization and capture (`api/invoice-authorized.json`, `api/invoice-captured.json`).
- **`resend_verification` is throttled from creation.** Calling it right after `POST /v1/webhooks` returned `400 webhook_verification_throttled` ("Please wait a minute before requesting a new code").
- **Several webhooks may share one URL.** A second `POST /v1/webhooks` with the same URL succeeded and both were listed (fixture `api/webhook-created-duplicate-url.json`).
- **Webhook URLs must use a "valid public domain".** `example.com` and `httpbin.org` were refused with `validation_error`; other public hosts were accepted.

## Adapter decisions

What `src/payments/providers/moyasar/` does, and why.

- **Checkout = invoice.** `providerOrderId` is the invoice ID; money moves on the invoice's one settled payment, reported as `providerPaymentId`. No `callback_url` is sent: it is unauthenticated.
- **Attempt identity.** Every invoice carries `gcc_order_reference` and `gcc_request_key` (the engine's per-attempt `idempotencyKey`, required). `fetchOrder` reports them as `orderReferenceId` and `requestKey`, plus `checkoutUrl` while the invoice is still payable (`initiated` or `on_hold`, no settled payment, not past `expired_at`) and `expiresAt` from `expired_at`, normalized to UTC ISO 8601. `createCheckout` returns the earlier of the `expired_at` it sent and the one Moyasar answered with, so a create answered with `expired_at: null` keeps the requested deadline (review round 7). `createCheckout` applies the same check, so an invoice created with an `expired_at` already past (clock skew, a very short expiry) comes back `new` with no `checkoutUrl`.
- **Payer language.** A checkout with a `locale` stores it as `gcc_locale`, and every `checkoutUrl` (create, `fetchOrder`, `findCheckoutsByReference`) carries `?lang=<locale>`. Moyasar's own invoice `url` always says `lang=en`, so without the stored value a replayed page would switch an Arabic payer to English. Values other than `en` and `ar` are ignored. The engine reads `checkoutUrl` fresh on a checkout replay and never stores it. `findCheckoutsByReference(ref, ctx, { idempotencyKey })` filters on both keys server-side and re-checks both exactly, so recovery of an uncertain create can never adopt an earlier, dead attempt of the same order. An empty reference returns `[]` without a request.
- **Metadata budget.** Moyasar allows 30 keys. The adapter reserves three (`gcc_locale` counts even when unset, so the budget does not depend on the locale), which leaves merchants 27. More is rejected before dispatch.
- **Voids.** (**Superseded in round 13:** a proven capture is listed too; see "Review round 13".) A `voided` payment yields only the void operation `<paymentId>:void` and `voidedAmountMinor`, for `captured` when a manual capture filled it and for `amount` otherwise. It never yields a capture: a voided authorization (or Moyasar's reversal of a `TIMED_OUT` payment) is indistinguishable from a voided purchase, so a synthetic capture would fire `onCaptured` for money the merchant never had. If the engine already recorded the real capture from `payment_paid`, the void reverses it; the engine clamps a void to captured − refunded.
- **Refunds.** One per payment. A refund that succeeded is named `<paymentId>:refund` everywhere (results, `fetchOrder` operations, webhook events). A request that failed or whose outcome is unknown is not that refund and is named `<paymentId>:refund-attempt:<requestKey>`, carrying its request key, so a native ID never names two operations (the engine's contract) and `fetchRefund` reads both shapes; an attempt never carries money. The amount (positive, at least 100, an enabled currency) is checked before the invoice is read, so a bad amount costs no request, and the client's refund schema enforces the same 100 floor. After an uncertain dispatch the payment is read once. That read, and every mutation response, must be the same payment (ID, invoice, amount, currency, and source type when the read reports one) before its state counts. A recovery read that names another source than the payment the refund went to, SADAD included, answers `unknown`, never `failed` (review round 6, Astra #1): the refund was sent to a payment known not to be a SADAD bill, and a payment's source never changes, so a read naming SADAD is another version of the record and proves nothing about the request. The SADAD refusal before dispatch is unchanged. The read answers `succeeded` when the payment is refunded with the requested amount, and `failed` (amount 0) when it is now `voided` with nothing refunded, since a voided payment can never take the lost refund. Anything else stays `unknown`, including a snapshot that goes back to an earlier state: the read can return an older version of the payment, such as `authorized` with nothing captured for a payment already seen captured, and the refund can still land on the real one (review round 5). If the read fails too, `raw` carries only the original error's name and scrubbed message.
- **Error classification.** A 4xx answer to a mutation is a definitive refusal, except that an explicit `type` of `api_connection_error` or `rate_limit_error` overrides the status (review round 6): Moyasar says it did not get to decide, so the error is non-rejected and the engine keeps the reservation and recovers. `rate_limit_error` also sets `rateLimited`, so a 400 carrying it reads like a 429. The docs establish the types' meanings, not that they arrive with a 4xx other than 429; the ordinary pairings (`invalid_request_error` 400, `authentication_error` 401, `account_inactive_error` 405, `rate_limit_error` 429, `api_connection_error` 503, `api_error` 404 or 500, `3ds_auth_error` 400) classify as before. The rule lives in the shared HTTP helper, so any provider that sends these Stripe-style types gets it.
- **Rate limits.** A 429 on the invoice read before a refund or void means nothing was sent: the error is rejected and keeps `status: 429` and `rateLimited`, so the engine answers `PROVIDER_RATE_LIMITED`. A refund, void or cancel answered with HTTP 429 is rethrown as a rate-limited, non-rejected error before any recovery read. The read would be throttled too, and the engine answers 429 `PROVIDER_RATE_LIMITED` with the money still reserved, instead of a 200 with an `unknown` refund.
- **`findRefund` matches on amount alone, on purpose.** Moyasar refunds carry no reference, so the adapter cannot tell this request's refund from a same-amount refund someone made in the dashboard. It does not need to. A payment takes exactly one refund, so a refund of the requested amount and currency on it is economically this request's outcome whoever sent it, and both land on the stable ledger key `<paymentId>:refund`, so nothing is counted twice. The full rule, from a fresh invoice read:
  - refunded with the requested amount and currency: `found`.
  - paid or captured, refundable, and `refunded === 0`: `absent`, since the one allowance is unused.
  - anything else is `inconclusive` and the money stays reserved for an operator. That covers a refund of another amount, a voided payment, an invoice without a paid payment, a payment read back in an earlier state (such as `authorized`), and a failed or inconsistent read.
- **`fetchRefund`.** It runs the same invoice validation as `fetchOrder`, then finds the payment the ID names among all the invoice's attempts, not only the settled one, and checks that it belongs to this invoice and its currency. An ID that names no attempt is an identity error. A refunded payment gives `succeeded`. A paid payment with nothing refunded gives `unknown`, never `failed`, because a refund that timed out can still land, and `failed` first would fire `onRefundFailed` and then `onRefunded` for one refund. A payment the invoice shows only as an unsettled attempt (`initiated`, `failed`, `verified`, `expired`, `abandoned`, `canceled`) gives `unknown` with 0 (and its request key, for an attempt ID): a read can lag the payment's own history, and before review round 6 (Astra #11) this threw an identity error instead, which dropped the engine's ordinary unknown path.
- **Evidence for `failed`.** The engine releases a refund's reserved money on `failed`, so both `refund` recovery and `fetchRefund` answer it only on affirmative evidence that the refund did not happen and never will, with nothing refunded:
  - the payment is `voided`: a void is terminal, and Moyasar refuses to void a refunded payment, so the lost request cannot have landed before the void or land after it;
  - the payment is a SADAD bill (`fetchRefund` of `<paymentId>:refund` only; `refund` refuses SADAD before any request): Moyasar never refunds one, and a payment's source does not change between versions.

  A request's attempt ID (`<paymentId>:refund-attempt:<key>`) exists only because the adapter dispatched that refund after its SADAD precheck, so the payment was not a SADAD bill when the request went out. A later read naming a SADAD source contradicts the request instead of proving it failed, so `fetchRefund` keeps such an attempt `unknown`, as the immediate recovery does (review round 8). Only a verified terminal void with nothing refunded, of a payment that is not a SADAD bill, fails an attempt.

  Moyasar has no refund object, so there is never an explicit failed refund to read. Every other snapshot that cannot take a refund answers `unknown`. Before review round 5 an `authorized` payment counted as evidence too, but a read can lag the payment's own history: an `authorized` snapshot with zero captured and refunded, for a payment already seen captured, is an older version, not a reversal.
- **Statuses.** Payments may be `abandoned` or `canceled`, the attempts behind the `payment_abandoned` and `payment_canceled` events. They move no money and leave the invoice payable, so an invoice whose earlier attempt was abandoned still maps when a later attempt pays. Any status the adapter does not know still throws, because it could hide money.
- **Scrubbing.** One scrubber covers every `raw`, every sanitized webhook payload, every error body the client builds (including request bodies refused before dispatch and responses of an unexpected shape) and the payload a mapping error from `moyasarToCanonicalEvents` carries. It drops `shared_secret`, `secret_token`, `verification_code` and `token` wherever they appear, whatever their case, and the 3DS authentication data Moyasar's standalone card-auth events carry (`data.result.authentication_value`) under any of its names (`authentication_value`, `authentication_token`, `cavv`, `xid`, `cryptogram`), at any depth. It also drops every field whose key is `url` or ends in `_url` (`/(^|_)url$/i`), whatever it holds: a string, `null`, an object or an array (before review round 5 any array survived, so a list of signed URLs in metadata did too). The one exception is Moyasar's field-error map, `errors` as an object at the top level of an error body (`{ "type": "invalid_request_error", "message": "…", "errors": { "callback_url": ["is invalid"] } }`): its keys name request fields, so `errors.callback_url` stays, but a message that is a URL is dropped and a URL inside a message is replaced with `[redacted-url]`. An `errors` object anywhere else is ordinary data and gets the ordinary rules. That covers the hosted invoice `url`, `source.transaction_url` (a live 3DS or OTP session), `success_url`, `back_url` and `callback_url` (whose path carries the engine's return token), `logo_url`, and any `*_url` field Moyasar adds later. The same rules apply inside merchant `metadata`, at any depth, so a merchant's `metadata.receipt_url` or `metadata.token` is dropped too. Every other string has its URLs replaced with `[redacted-url]` by value, whatever its key (review round 6): a merchant's `metadata.receipt` holding a link, whose opaque path can be the credential, is redacted although its key does not end in `_url`, and so is a URL quoted in a `description`. This reverses the earlier choice to keep non-URL-named keys as they were. Only what routing reads is kept verbatim: the plugin's own metadata keys (`gcc_order_reference`, `gcc_request_key`, `gcc_locale`), because webhook routing reads the order reference from a stored delivery, and object IDs (`id`, `invoice_id`, any `*_id`). Checkout recovery and request-key checks never read a scrubbed copy: they read `metadata` from a fresh API response. Invoice events are parsed from that sanitized shape, so a stored delivery still replays without its `url`. Error bodies of `POST /v1/webhooks/:id/verify` also drop `code`, the verification code sent in the request.
- **Error messages.** Error messages are read from the scrubbed body. A network failure keeps only the thrown error's name and a scrubbed, bounded message, so an injected `fetch` whose errors carry the request config (headers included) cannot leak the secret key. Free text can quote a URL or a credential whatever field it sits in (Moyasar's `message`, a field error, an HTML error page), so the shared HTTP helper scrubs every string of an error body after the scrubber runs, and before the message is extracted: every URL becomes `[redacted-url]`, and the credential patterns used for transport errors (`Bearer …`, `Basic …`, `sk_live_…`, `password=…`, `token: …`) become `[redacted]` (review round 6; before, only URLs were). The status text, a request body refused before dispatch, and a 2xx response that fails its schema get the same treatment. The bounded transport message and a failed payment's `source.message` (persisted as `failureReason`) are redacted too. Detection that reads the message, such as "already refunded", still works.
- **Verification codes.** The same rule inbound and outbound: a non-empty string of at most 64 characters. Moyasar owns the format and checks it; a stricter local pattern could only drop a genuine code, and the verification event is never retried.
- **`ensureWebhook`.** Two modes (review round 8). A **routine setup** (`ensureWebhook({ url })`, safe on every boot) never deletes a webhook. It lists same-URL webhooks newest first and reuses the newest verified one with every needed event. Otherwise it reuses the newest suitable unverified one and asks for a new code, unless it is younger than a minute; a `webhook_verification_throttled` refusal means two instances booted together and is not an error, and a `webhook_already_verified` answer means another instance's handshake won the race, so the webhook counts as verified. Otherwise it creates one; when that supersedes same-URL webhooks (they miss an event or the method) it waits up to `verificationTimeoutMs` to report the new one verified (`recreated`). Every other same-URL webhook is kept, listed in `retained`, and logged through the optional `logger`: a duplicate from two instances that booted together, a superseded one, or a rotation's replacement still waiting for its handshake. A setup cannot tell those apart. A **rotation** (`recreate: true`) is the only deletion: it creates a webhook with the current secret, waits up to `verificationTimeoutMs` (10 s, also accepted by `MoyasarProvider.ensureWebhook`) for Moyasar to report it verified, and only then deletes the same-URL webhooks it listed before its create. A replacement Moyasar already reports as verified skips the wait. If the wait runs out, or the new webhook can no longer be read (a 4xx such as 404), nothing is deleted and the old ones are in `retained`. In every path, the created webhook and the copy the verification poll reads must be the one requested: a new ID, the requested URL, `post` and every requested event; otherwise the call throws and nothing is deleted (review round 7). An incomplete webhook listing throws before anything is created.
- **No `resolveWebhookTarget`.** The shared secret authenticates the whole body, including `invoice_id`, and the engine re-fetches the invoice anyway.
- **Keys.** `sk_(test|live)_` / `pk_(test|live)_` followed by letters, digits, `_` or `-`. The prefix decides the mode.
- **Configuration errors.** `moyasar()` throws `PaymentPluginError` with code `PROVIDER_NOT_CONFIGURED` for bad options, the same error `tap()` throws.
- **Public types.** The exported request and response types are plain interfaces in `types.ts`, not inferred from zod, so the published declarations compile with zod 3.24 as well as zod 4. The schemas stay internal.

## Review round 7 (2026-12-03)

- **Create keeps the deadline it sent.** `createCheckout` writes an absolute `expired_at` into the request when the checkout sets `expiresInMinutes`, and now returns the earlier of that and the response's `expired_at` as `expiresAt`. Moyasar documents `null` as its default for an invoice without an expiry, so a create answered with `null` (or a later deadline) no longer drops or extends the one the request carried; the payability check runs against that deadline too. Later reads still report the invoice's own `expired_at`, and the plugin keeps the earliest deadline any read reported. The `null` answer to a request with an expiry is modeled.
- **Listings must answer the page asked for.** The invoice reference search checks `meta.current_page` against the page it requested, and throws as incomplete on a mismatch, before reading the page's matches. Webhook setup (`listAllWebhooks`, used by `ensureWebhook`) now treats a stuck or backward `next_page`, or a page that answers as another page, as an incomplete listing and throws before creating anything: a matching webhook could sit on the page that was never read, so creating another would duplicate it. A webhook list without `meta` is still one page. Both failures are modeled.
- **A replacement must be the webhook requested before old ones are deleted.** `ensureWebhook` checks the webhook the create answered with, and the copy the verification poll reads back, before deleting any same-URL webhook: an ID of its own (not one of the webhooks it replaces), the requested URL, `post`, and every requested event. Anything else throws and every old webhook stays, in the `recreate` path as well. Before, a verified webhook at another URL in the create response was enough to delete the old one. The check runs on every create, including the first one for a URL.
- **Gateway free text and built messages are scrubbed of credentials.** A failed payment's `source.message` reaches the persisted `failureReason`, the attempt and `raw`; it now goes through the credential patterns (`Bearer …`, `sk_live_…`, `password=…`, `token=…`) as well as URL redaction. `scrubMoyasarRaw` and the stored webhook payload apply them to every string that is not an ID or the plugin's own metadata. Error messages the adapter builds (an unknown status quoted in a mapping error, identity errors, the handshake failure, `findRefund`'s read-failure reason) are scrubbed the same way. The shared HTTP helper scrubs the message after joining a field-error map's field names into it, and scrubs those keys in the carried body. Matching on codes, types and "already …" messages is unchanged.

## Review round 8 (2026-12-03)

- **A routine setup never deletes; only a rotation does, after its replacement verifies.** A rotation listed verified webhook A and created unverified B. While its create response was in flight, an ordinary boot saw both, reused A and deleted B as a duplicate; the rotation then deleted A. Both calls returned successfully and the URL had no webhook left. Now `ensureWebhook` without `recreate` keeps every other same-URL webhook (`retained`, logged), and a rotation deletes the webhooks it listed before its create only once Moyasar reports its new webhook verified and that webhook is the one requested. It never deletes a webhook created after its own listing. A rotation whose new webhook cannot be read any more (a 4xx such as 404) stops waiting and deletes nothing. The overlapping boot, two overlapping rotations, and a rotation that times out are modeled. See the merchant checklist for the rotation steps.
- **Merchant references stay out of logs and errors.** A valid order reference can be a merchant URL carrying an opaque order token. The successful-checkout log line names the invoice ID only (`moyasar: created invoice <id>`), and the reference search's incomplete-listing and too-many-pages errors name pages, not the reference. The search itself still filters on the original reference.
- **A named refund attempt does not fail on a source contradiction.** A card refund that timed out, read back with a SADAD source, was already `unknown`; a later `fetchRefund` of the same attempt answered `failed` from the same contradictory record. It now stays `unknown` (see Evidence for `failed`). A verified terminal void still fails it.
- **Numbered pages must be consecutive.** The invoice reference search and the webhook listing (`moyasarNextPage`) require each page to answer as the page asked for and to name exactly the next page, or none. A `next_page` that jumps ahead, or a terminal page (`next_page: null`) whose own `total_pages` reports more pages, leaves pages unread, so the listing is incomplete and throws. Before, both cases returned what the first page showed, and webhook setup could create a duplicate of a webhook on the unread page.

## Review round 9 (2026-12-03)

- **Money that does not add up is a typed discrepancy.** The normalizer throws `PaymentProviderError` with `discrepancy: true` when a payment's amounts exceed the payment (`captured` or `refunded` above `amount`), when its status contradicts its amounts (`captured` with nothing captured, `refunded` with nothing refunded, a refund on any other status, a refund above the capture), and when an invoice's money contradicts its payments (two settled payments, or a `paid`, `refunded` or `voided` invoice with none). The engine records a block and refuses refunds and voids until a consistent read. Unknown statuses, unsupported currencies, a payment of another invoice or in another currency, a hosted page that is not a URL and malformed webhook payloads stay ordinary errors. Refund and void replies that do not match the request also stay ordinary errors: they leave the command's outcome unknown, not the payment's money inconsistent.
- **The direct client keeps Moyasar's results.** `createPaymentClient` types `client.moyasar.voidPayment(…)` as `Promise<PaymentVoidResult>` and `cancelCheckout(…)` as `Promise<PaymentCancelCheckoutResult>`, as `MoyasarProvider` declares them, instead of widening both to `| void`.
- **A refund needs a request key.** `refund` refuses an empty or whitespace-only `idempotencyKey` (`REFUND_FAILED`, rejected) before reading or sending anything. The key names a failed or unknown request's outcome (`<paymentId>:refund-attempt:<key>`); without one, a lost response left an ID ending in `:refund-attempt:` that `fetchRefund` could not read back. The engine always sends a key; this guards direct server-client callers.
- **A status that precludes capture cannot report one.** A payment that is `authorized`, `initiated`, `failed`, `verified`, `expired`, `abandoned` or `canceled` with a positive `captured` now throws a discrepancy. Before, it read as zero capture, which hid the contradiction and could let that read clear a block. A `paid` purchase with `captured: 0` stays the ordinary case.
- **A full invoice read proves its payments before its money.** `fromMoyasarInvoice` maps a detail read (`GET /v1/invoices/:id`), and now requires its `payments` collection: a detail response without it is a shape error (unmarked, so the read is retried), not an empty collection and not a discrepancy. List summaries still omit the field; the reference search re-reads every candidate by ID, so summaries are never mapped. Every payment's `invoice_id` is checked before any money is assessed, so a payment of another invoice is an identity error (unmarked) and can no longer count as a second settled payment that blocks this order. Two settled payments of this invoice are still a discrepancy.
- **Moyasar snapshots are never partial.** The detail read carries every payment, and one that cannot be read whole throws, so `fetchOrder` never sets `PaymentOrderState.incomplete` (Tap's discovery can; see the Tap guide).
- **Exception bodies carry the diagnostic copy.** A merchant can use a URL as its order reference, and `scrubMoyasarRaw` keeps `gcc_order_reference` verbatim because webhook routing reads it from a stored delivery. The copy an exception carries (identity errors and mapping errors) now goes through `scrubMoyasarDiagnostic`, which redacts URLs and credentials in that field too. Routing and recovery still read the original response or a fresh read.
- **The refund preflight keeps its discrepancy.** `refund` reads the invoice before dispatch; when that read proves the money inconsistent, the error it throws is rejected (nothing was sent) and its `cause` is the discrepancy-marked mapping error. Nothing in the provider strips the mark; carrying it to the top level of the rejected error is the engine's wrapper (`rejectedBeforeDispatch`).
- **A webhook a concurrent rotation already deleted is gone.** Two rotations that listed the same old webhook both delete it, and the second gets Moyasar's not-found. A delete answered with a 404 (`record_not_found`) now counts in `deleted`, not `retained`, so the result no longer advises another rotation. Any other delete failure is still `retained`. A delete answered with an empty body also counts as deleted.
- **The refund lookup passes a discrepancy up.** `findRefund` used to turn every failed invoice read into `inconclusive`. A read whose money does not add up now throws its typed discrepancy instead, so the engine records the block before it considers a re-send. Transport and shape failures are still `inconclusive`.

## Review round 10 (2026-12-03)

- **A money discrepancy names its operations.** The typed discrepancy (`PaymentProviderError`
  with `discrepancy: true`) now carries `refundIds` and `voidIds`: `<paymentId>:refund` for a
  payment that reports a refunded amount or the `refunded` status, and `<paymentId>:void` for a
  `voided` payment, for each payment whose money is rejected. When an invoice has two settled
  payments, both are named. Attempt IDs (`<paymentId>:refund-attempt:<key>`) never carry money and
  are never named, and the capture is the payment itself. The engine adds the IDs to the block, so
  a later pass must read each one with `fetchRefund` before the block can clear. A `paid`,
  `refunded` or `voided` invoice with no settled payment has no operation to name.
- **The rotation timeout is elapsed time.** `verificationTimeoutMs` used to count only the pauses
  between verification polls, so a slow API stretched it: with a 3-second budget, a rotation could
  start a second poll at 3.7 s and delete the old webhook at 5.4 s. The wait now runs to a deadline
  on the clock (`now`), set when the create answers. Pauses and reads both count, no poll starts
  after the deadline, and a verified read that returns after it does not count. The deadline is
  checked once more before anything is deleted. The pauses still count on their own, which never
  lengthens the wait.
- **`raw` is the diagnostic copy.** `PaymentOrderState.raw` now goes through
  `scrubMoyasarDiagnostic`, so `gcc_order_reference` (which can be a private URL) no longer appears
  verbatim there. `orderReferenceId` and `requestKey` are still read from the invoice, and
  webhook payloads used for routing are unchanged.
- **Private values stay out of logs and causes.** Log lines that quote values Moyasar sent (a
  payment's source type or status, webhook IDs) are scrubbed. A request or response that fails its
  schema carries a sanitized `ProviderValidationError` cause instead of the raw `ZodError` (see the
  Tap guide).

## Review round 11 (2026-12-03)

- **A money discrepancy carries the money it saw (blockers 1 and 2).** Every typed discrepancy now
  carries `PaymentProviderError.evidence` besides `refundIds` and `voidIds`. It holds the refund
  (`<paymentId>:refund`, for a positive `refunded`, as `succeeded`) and the void
  (`<paymentId>:void`, for a `voided` payment, with the money it released) of each payment whose
  money it rejects. Each is `list` evidence: a payment is read as an entry of its invoice, never as
  the refund's own record. Attempt IDs never appear. The engine joins this money into the block
  the way it joins a snapshot it rejected itself, so a later read must account for that money, not
  only the ID. This covers all six payment amount and status checks, several settled payments, and
  a settled invoice status without a settled payment.
- **A contradiction in one payment no longer hides its siblings.** `fromMoyasarInvoice` used to
  throw for the first payment whose money did not add up, naming only that payment's operations.
  An earlier failed attempt that reported a positive capture beside a valid refunded or voided
  payment therefore threw with both ID arrays empty, and the settled refund or void could be
  forgotten. Any discrepancy the invoice raises now names the refund and void of every payment on
  the invoice, and carries their money. Ownership is checked first (`assertInvoicePayments`).
- **The rotation's verification read is bounded too (important 2).** Each verification `GET` now
  gets the time left until the deadline as its request timeout, so the HTTP request is aborted at
  the deadline (`MoyasarClient.getWebhook(id, { timeoutMs })`). The wait also stops waiting for a
  read still pending at the deadline, even from a client that ignores the abort. Before, a
  six-second read started one second into a two-second budget kept the rotation waiting past its
  deadline, although it then deleted nothing. The elapsed-clock check and the cap on total pause
  time stay. `verificationTimeoutMs` bounds the wait for verification only: the listing and create
  before it, and the deletions after a verification in time, each have the client's own request
  timeout.
- **Metadata stays out of diagnostics (important 3).** The reserved-prefix refusal now says "a
  metadata key uses the reserved "gcc_" prefix" without quoting the key. Validation causes redact
  credential-shaped path segments (see the Tap guide).
- **The created invoice ID is checked (nit 1).** The create response's `id` must be a UUID, as
  every Moyasar invoice ID is, before the adapter writes it to its checkout log. A malformed one
  fails the response schema: the create's outcome is uncertain and recovered by reference, and
  nothing it held reaches the log.
- **`moyasarMoneyIds` stays internal.** It and the new `moyasarMoneyEvidence` are helpers of the
  adapter module, not of the `./moyasar` entry point. A merchant names operations with the public
  `moyasarRefundId` and `moyasarVoidId`, and reads a discrepancy's IDs and money from the error
  itself.

## Review round 12 (2026-12-03)

- **A short verification budget still checks the new webhook (important 2).** The rotation's wait
  now reads the new webhook first and sleeps afterwards: one `GET`, then a pause of the one-second
  poll interval cut to the time left, then the next `GET`. Before, it slept first, so any positive
  `verificationTimeoutMs` up to one second slept through its whole deadline and made no read, and
  the rotation kept the old webhook even when the new one had already verified. A budget of 0 still
  makes no read. Each read keeps the time left as its request timeout and the independent timer
  that stops waiting at the deadline.
- **Rejected amounts are not quoted (important 1).** A checkout amount, an item price or a refund
  amount the money parser refuses is no longer copied into the error message or its cause. The
  message says what is wrong in fixed words, and the cause is a `PaymentMoneyParseError` with the
  parse code and no `input`. An unknown checkout currency is quoted only when it looks like a
  currency code.
- **Credential fields in any spelling are dropped (important 4).** The scrubber behind `raw`, error
  bodies and request-validation bodies now drops ordinary credential and card fields whatever their
  case or separators (`password`, `passwd`, `secret`, `token`, `api_key` / `apiKey`,
  `authorization`, `card_number`, `cvc`, `cvv`, `pin` and similar), on top of Moyasar's own list.
  An invoice rejected before dispatch with `metadata.password` set no longer carries that value.
  Merchants should still keep secrets out of metadata, as Moyasar advises.
- **Only UUID payment IDs become operation IDs or evidence (nit 3).** A discrepancy never names or
  carries money for a payment whose ID is not a UUID; the discrepancy itself is still raised. A
  settled payment with such an ID is a discrepancy that names nothing, so the order is blocked
  rather than its money dropped. A payment webhook whose payment ID is not a UUID is a malformed
  payload.
- **Provider codes are exposed only when safe (nit 2).** `providerCode` holds the code Moyasar sent
  when it is short and plain, which every documented error type is (`record_not_found`,
  `invalid_request_error`); anything else becomes `[redacted]`. Classification still reads the raw
  body.

## Review round 13 (2026-12-03)

- **A voided purchase keeps its capture in the history (important 1).** The contract counts a
  capture that a void later reversed in `capturedAmountMinor`. A paid purchase voided before
  settlement used to map to a complete snapshot with nothing captured and a SAR 15 void, which left
  out the capture an earlier read had shown. The adapter now lists the capture beside the void when
  it is proven, and the void still reverses it (net zero):
  - the payment reports a positive `captured` (a manual capture that was voided): the capture and
    the void are both that amount;
  - otherwise, the invoice's own status records the purchase: `paid`, `refunded` or `voided`.
    Moyasar moves an invoice to `paid` when a purchase pays it and on to `voided` with the payment
    (recorded in `api/invoice-voided.json`); a manual authorization leaves its invoice `initiated`
    even once authorized or captured (recorded in `api/invoice-authorized.json` and
    `api/invoice-captured.json`). The capture and the void are both `amount`.

  A voided payment on an invoice that never recorded a purchase (`initiated`, `on_hold`, `failed`,
  `expired`, `canceled`) still yields the void alone, as does a payment read on its own, such as a
  webhook's `payment_voided` data. That covers a voided authorization and Moyasar's reversal of a
  `TIMED_OUT` attempt. Inventing a capture there would fire `onCaptured` for money the merchant
  never had, while leaving a capture out cannot release money: a void is terminal, nothing can be
  refunded after it, and the engine clamps a void to what was captured. These snapshots stay
  complete; marking every voided payment incomplete would schedule the order for ever. The
  invoice-status rule rests on the recorded flows above. An invoice still reading `initiated` after
  its payment was paid and voided would need the invoice to lag two transitions behind its own
  payment in one response; no such read has been observed. An order the engine already saw paid
  keeps its capture either way.
- **Free text redacts the same credential labels as structured fields (important 3).** The shared
  scrubber for messages and failure reasons now takes its labels from the same list that drops
  credential fields from bodies, so `passphrase=…`, `PIN: …` and `"cvv2": "…"` in a payment's
  `source.message` lose their values. Longer names also match at the end of a label
  (`client_secret`); the short ones (`pin`, `pan`, `cvv`) match only as the whole label.
- **JWT-shaped values are scrubbed from every text and code (nit 3).** The shared scrubber now
  redacts a compact JWT (`eyJ….….…`) in any message, and `providerCode` becomes `[redacted]` for a
  JWT-shaped code. Documented codes such as `record_not_found` are unchanged.

## Round 13 engine design (2026-12-03)

- **A refund lookup returns the invoice it read (finding A).** `findRefund` returns `order` (the
  invoice's state from the same read) with every `found`, `absent` and `inconclusive` answer made
  from a read. Moyasar snapshots are complete, so the engine books it in the lookup's write and
  needs no further discovery read. A read that fails returns no order; one whose money does not add
  up still throws its typed discrepancy.
- **Refunds and voids report when they were made (finding C).** `createdAt` is the payment's
  `refunded_at` for its refund and `voided_at` for its void, as ISO 8601. Both operations are
  synchronous (the API answers with the refunded or voided payment) and a payment takes one refund,
  so the moment the payment records is when the operation was created. An unreadable timestamp
  leaves it absent. A clock difference between Moyasar and the server can only make the engine
  wait longer: a refund dated after a hold rose does not count toward it. (**Superseded in round
  14:** no read clears an unexplained hold, so `createdAt` is informational; see "Review round 14".)
- **A settled payment with a malformed ID carries its money (finding C).** The discrepancy for a
  settled payment whose ID is not a Moyasar ID used to name nothing and carry no money, so a
  coherent earlier read of the paid invoice could clear the block while the refund stood. It now
  carries what the payment refunded, or released when voided, as `PaymentProviderError.unexplained`,
  and so does every discrepancy widened to the invoice's payments (joined by the larger amount, so a
  payment is never counted twice). The engine holds that money until an operator lifts the block
  (round 14: no read clears it on its own).
- **The plugin cannot create Moyasar authorizations.** The plugin's checkout is a hosted invoice,
  which always captures (`manualCapture: false`; authorize-only needs direct payments, not in v1).
  A voided authorization on a plugin invoice is reachable only through a payment created outside
  the plugin (the recorded `invoice-authorized` flow), so what the invoice's status reads after a
  voided authorization stays unrecorded and is not on the plugin's own path.

## Review round 14 (2026-12-04)

- **Refusals and results carry the invoice the preflight read (engine decision 1).** `refund` and
  `voidPayment` read the invoice before sending anything. Every answer now carries that read as
  `order`: a success, an unknown or failed outcome, and every refusal (`REFUND_LIMIT_REACHED` after a
  dashboard refund, `VOID_FAILED`, …), where the order rides on the refusal's cause
  (`PaymentProviderError` with `rejected` and `order`). The engine books what it shows, such as the
  dashboard refund that made the request impossible, in the same write that releases the unused
  reservation.
- **Effective times, not request times.** `createdAt` is `refunded_at` / `voided_at`: Moyasar's API
  describes them as when the payment was refunded or voided. Refunds and voids are synchronous and
  a payment takes one refund, so the time is when that successful reversal was recorded. It is not
  when the request began and carries no ordering guarantee against the merchant's clock; it is
  informational (`PaymentMoneyOperation.createdAt`). The individual `fetchRefund` now reports it too,
  like the invoice mapping and the lookup (nit).
- **Strict timestamps (nit).** Only an ISO 8601 date and time with an offset (`Z` or `±hh:mm`, the
  shape Moyasar sends) is read; anything else (a bare day number, a date without a time, a local time)
  leaves `createdAt` and `expiresAt` absent instead of depending on the host's timezone.
  **Amended in round 15:** an expiry may also be a date alone (`2027-01-12`), read as the start of
  that UTC day.
- **Unnamed money in the invoice's currency, once per claim (important 5).** A payment whose ID is
  not a Moyasar ID carries its money only in the invoice's currency, and copies of one malformed
  payment (the same unreadable ID) count once, at the largest amount any copy claims. The invoice's
  report replaces the payment-level one when a discrepancy is widened to the invoice.
- **No payer identity in `raw` (important 2).** An order snapshot's `raw` is a minimal copy: the
  invoice's ID, status, amount and currency, and each payment's ID, status, amounts, currency,
  source type and timestamps. No cardholder name, card details or merchant metadata.
- **A lookup never quotes an invalid order ID (nit).** `findRefund` answers `inconclusive` without a
  read for an ID that is not a Moyasar ID.

## Review round 15 (2026-12-04)

- **Recovery reads travel with the answer (engine 1 and 6, adapter B1 and I1).** When a refund or
  void reply is lost, the adapter reads the payment again. If the payment changed (voided, refunded
  by someone else, paid meanwhile), the invoice is read again and that order travels with every
  answer, on the result or on the thrown error. When that invoice read fails, the order is the
  invoice read before the request with the payment replaced by the fresh copy, marked
  `incompleteKind: "scope"`; when even that cannot be mapped, the pre-request order, marked a
  `"gap"`. A refund of another amount found by the recovery is booked while this request's outcome
  stays unknown. A cancel's response or its recovery read returns the invoice it read too.
- **One expiry parser (adapter I2, Neon N2).** The invoice's `expiresAt`, the payable-URL check and
  the deadline use the same parser, which accepts a date alone and fails closed: an expiry it
  cannot read never yields a payer URL.
- **Evidence in the invoice's currency (adapter I4).** A typed discrepancy's evidence keeps only
  operations in the invoice's currency.
- **Minimal `raw` (adapter I3).** Mutation results and observed orders carry the payment's IDs,
  status, amounts, currency, source type and timestamps, never the cardholder's name; error bodies
  lose names, emails, phones and IPs.
- **IDs are checked before any request (nit).** `fetchOrder` refuses an ID that is not a Moyasar ID
  locally.

## Review round 16 (2026-12-04)

- **A stale invoice does not overrule the payment's own read (adapter B1).** When the recovery's
  second invoice read shows the payment behind the payment's own read (paid where the payment read
  says refunded or voided), the payment's read is kept, and the order is marked
  `incompleteKind: "gap"`. Both the refund and the void recovery do this. An invoice read that
  fails, or that no longer lists the payment, still falls back to the pre-request invoice with the
  payment replaced, as a `"scope"`. One that raises a typed discrepancy throws it with that order.
- **A refund read carries its order (adapter I3).** `fetchRefund` returns a `PaymentRefundDetail`:
  the refund plus `order`, the invoice it read to find it. The engine applies that order in the same
  pass. Its refusals carry the order too, and quote no caller value (not the refund ID).
- **Typed discrepancies survive void and cancel recovery (adapter I7).** A recovery read whose money
  does not add up throws its typed discrepancy (IDs, evidence and the order it read) instead of an
  ordinary failure.
- **Identity first (adapter I9).** A reply or recovery read for another invoice or payment is
  refused before it is mapped, and the refusal carries the pre-request invoice.
- **IDs are checked on every call.** `fetchOrder`, `refund`, `voidPayment`, `cancelCheckout` and
  `fetchRefund` refuse an invoice ID that is not a Moyasar ID before any request.
- **Expiry fails closed on more inputs (nit).** An empty `expired_at` and an impossible date (31
  February, hour 25) yield no payer URL. A date without a time is read as midnight UTC, the
  assumption the deadline uses too.
- **Minimal webhook projection (adapter I1).** The webhook inbox stores
  `moyasarWebhookProjection(body)`, and each event's `raw` is the same projection: the envelope's ID,
  type, time and mode, and the payment's or invoice's IDs, status, amounts, currency, source type and
  the plugin's `gcc_*` metadata, never the cardholder's name or a description.

## Review round 17 (2026-12-04)

- **A second settled payment in a recovery (adapter B1).** After an uncertain void or refund, the
  payment's own GET and the refreshed invoice are both evidence of this invoice. When the invoice no
  longer lists the payment, the payment is joined to it: a refund the invoice shows on another
  payment raises the ordinary multi-payment discrepancy naming both refunds, carrying the
  observation. A transport failure on the invoice read still falls back to the pre-request invoice
  with the payment in place, a `"scope"`.
- **Every money figure decides "further along" (adapter B2, residual 5).** The invoice's copy of the
  payment stands only when it has the same amount and currency and at least as much captured and
  refunded in canonical money (a void may release the capture), and is at a later stage or, at the
  same status, shows more refunded on the same capture (a further partial refund). Otherwise the two
  copies are joined (the later stage's status, the larger capture, the larger refund) and the
  observation is a `"gap"`: a move from a confirmed 800 capture to an invoice showing 500 captured
  and 300 refunded keeps the 800 capture and the 300 refund, flagged.
- **A mutation response that contradicts the request (adapter I1).** A refund POST whose
  identity-checked response shows another refunded amount, or a void response that shows a refund
  instead, stays uncertain, but the error now carries the response's observation, mapped like a
  recovery's read (the refreshed invoice, joined as above).
- **No free text in the projection (adapter I4).** The webhook projection keeps a payment source's
  type, card company and response code; the gateway's `message` (which can carry a payer's name)
  is dropped. The plugin projects stored rows again on read.

## Review round 18 (2026-12-04)

- **Every figure compared on every recovery path (adapter B1).** The shortcut that keeps a
  recovered payment as the invoice shows it now applies only when the payment's own read matches the
  invoice's copy on status, amount, currency and canonical captured, refunded and voided money; any
  difference goes through the join. The join keeps compatible positive evidence from both copies (a
  void beside a paid copy keeps the paid copy's capture, so the canonical capture never drops). Two
  copies that cannot describe one payment raise a typed discrepancy (`PaymentProviderError.discrepancy`)
  carrying both observations and the refreshed invoice with the payment's own read in place
  (`"gap"`): a different amount or currency, a copy that cannot be mapped, a void beside a refund,
  two voids that release different captures, a void whose explicit capture differs from the other
  copy's, or a void that drops an explicit capture the other copy states.
- **Projection values (adapter I2).** The webhook projection copies only the fields the plugin
  consumes, each checked for its type and domain: IDs and statuses as tokens, amounts as integers,
  timestamps as ISO 8601, the three `gcc_*` metadata keys only (`gcc_order_reference` and
  `gcc_request_key` without control characters, `gcc_locale` only as `en` or `ar`). An object with
  nothing left is left out.
- **IP addresses in diagnostics (adapter I3).** IPv4 and IPv6 addresses are redacted in every
  outward free-text diagnostic, transport exception messages included. Moyasar's `401` allow-list
  refusal does not name the calling address, so nothing is lost there; to see your egress address,
  check it on the host, not in the plugin's errors.
- **Identity refusals are `foreign`.** A refund or payment read that answers for another payment or
  invoice is an identity refusal (`PaymentProviderError.foreign`): `admin.verifyRefunds` reports it
  `foreign`, not `unreadable`. Moyasar refund IDs are synthetic (`<paymentId>:refund`), and the
  invoice read already lists the one refund each payment can take, so `verifyRefunds` is mostly for
  Tap.

## Review round 19 (2026-12-04)

- **A purchase survives a void (adapter blocker 3).** After an uncertain void, the payment's own
  read can show a paid purchase (raw `captured` 0, so its capture is the whole amount) while the
  refreshed invoice, still `initiated`, lists the payment `voided` with raw `captured` 0. The
  invoice's copy is now mapped with its invoice's status before it is compared, so a void that drops
  the purchase the other read established is not progress: the reads are joined, and the void
  carries the purchase's gross capture (capture and void of the whole amount, the same result as an
  invoice marked `voided`). An authorized payment establishes no capture, so its void carries none.
- **A purchase beside a smaller manual capture (adapter blocker 4).** A paid purchase in one read
  and a manual capture of another amount in the other (`captured` 500 of 1,000) describe two
  incompatible ways of charging the payment. Recovery raises a typed discrepancy carrying both
  reads, and the order it travels with keeps the larger gross capture (`"gap"`), never the smaller.
  *Superseded:* since round 20 the attached order books the smaller, proven capture, and since round
  21 the difference waits for an operator ([Review round 21](#review-round-21-2026-12-04)).
  Copies of one stage with the same canonical capture (paid, and captured for the whole amount) stay
  compatible, as before.
- **Discrepancy scope on `fetchRefund` (engine blocker 4).** A typed discrepancy raised by the
  invoice read inside `fetchRefund` is about the invoice, not the refund asked for: it carries
  `scope: "order"`, so the block it raises does not require that refund's read. A discrepancy about
  the refund record itself keeps `scope` unset (or `"refund"`).
- **Projection IDs (adapter important 6).** Every object ID the projection keeps (the event's,
  the invoice's, each payment's, `invoice_id`, `webhook_id`) must be a UUID; another value is stored
  as `"[invalid id]"`. The event mapping refuses a payment or invoice event whose routing ID is not a
  UUID, the marker included, as a malformed payload. A payment entry of an invoice event with nothing
  left is stored as `{ "id": "[invalid id]" }`, never `{}`, so the mapping still counts it. The
  plugin's `gcc_order_reference` and `gcc_request_key` stay verbatim: they are routing values the
  plugin wrote.

## Review round 20 (2026-12-04)

- **A purchase proved before the void (adapter blocker 4).** The void's preflight can read a paid
  purchase of 1,000; after the void times out, both recovery reads show the payment `voided` with raw
  `captured` 0 and the refreshed invoice says `initiated`. Recovery now carries the preflight's
  canonical gross capture through the void (capture and void of the whole amount), and an invoice
  whose status went backwards from the preflight's (paid to initiated) marks the observation
  incomplete (`"gap"`), so the engine reads it again. An authorized-only preflight establishes no
  capture, so its void still carries none.
- **Both capture observations are kept (adapter important 5, residual s4).** When the payment's own
  read and its invoice disagree on its gross capture (a manual capture of 500 beside a paid purchase
  of 1,000), the typed discrepancy carries a sanitized record of both
  (`PaymentProviderError.captures`: the payment ID, currency, and each observation's source,
  status and gross capture in minor units). The order attached to it books only the proven capture,
  the smaller amount every copy supports (500); the engine's block keeps the rest as a disputed
  capture (`discrepancy.captures[paymentId]`: `provenMinor` 500, `claimedMinor` 1,000), held out of
  refundable capacity and callbacks, so the order cannot refund more than the proven capture while
  it stands.
- **Clearing a capture-only block.** *Superseded in round 21, below: an invoice alone never clears
  it, and a lift never decides it.* Round 20 cleared the block once a complete pass listed the
  payment's capture from the invoice alone, booking what the invoice showed; the round-21 review
  showed that an ordinary reconcile could then raise a disputed 500 to 1,000 while the payment's own
  record still said 500.
- **When the disagreement persists.** *Superseded in round 21, below: the operator records the gross
  capture with `admin.resolveCapture`.* Round 20 had the operator lift the block with
  `admin.resolveDiscrepancy`, and the next read that listed the capture booked what it showed.
- **Diagnostics (adapter importants 6 and 7).** Shared with Tap: `server=192.0.2.17` is redacted
  (only a whole `version` or `ver` field name keeps a four-part version), and an IPv6 address behind
  an all-hex label is redacted with its label.

## Review round 21 (2026-12-04)

- **A disputed capture needs both sources (adapter blocker 1, Neon important 1).** While a block
  disputes a payment's capture, the engine passes the payment ID to the order read
  (`ProviderContext.disputedCaptures`). `fetchOrder` then reads the invoice and, for each disputed
  payment the invoice lists, the payment's own record (`GET /v1/payments/:id`), checks that both
  describe the same payment (ID, invoice, amount, currency, source), and compares their canonical
  gross capture. Agreement reports the payment in `corroboratedCaptures`; disagreement throws the
  capture conflict again with both copies, the attached order carrying the smaller one; a payment
  read that fails marks the snapshot `"gap"`. The engine clears the dispute on its own only when a
  complete pass reports the payment corroborated at exactly the proven amount and the order books
  exactly that. Both sources agreeing on the larger amount (the invoice and the payment both say
  1,000 against a proven 500) still waits for the operator, who records the gross capture with
  `admin.resolveCapture` (any amount from the proven to the claimed, naming the dispute's
  `generation`; audited in `order.captureDecisions`, and a decision below what the order booked is a
  correction whose capture callback carries `correction: true`). Without a dispute the order read is
  one invoice GET, as before: no payment is read on its own.
- **An explicit smaller void is evidence (adapter blocker 2).** A voided payment whose raw `captured`
  is 0 is ambiguous (Moyasar records voids that way) and takes the capture the read before the
  request proved, as in round 20. A positive raw capture that disagrees with a positive preflight
  capture (a void reporting 500 after a paid purchase of 1,000) no longer gets overwritten: the
  adapter throws a capture conflict with both observations, and the order that travels with it is
  the preflight invoice with the smaller copy, marked `"gap"`.
- **One observation for the void and its reversal (adapter important 1).** The void command's amount
  now comes from the reversal the attached order carries for that void, or, without one, from the
  same void observation the order was built from. A recovered void after a partial capture of 500 on
  an authorization of 1,000 answers 500, matching the reversal, never the raw detail's 1,000. The
  direct void reply goes through the same observation.
- **Capture observations are grouped by currency (adapter important 2).** A capture conflict is
  keyed by payment ID and currency. A payment whose copies report two currencies (a SAR detail
  beside a KWD invoice copy) forms no capture range at all: foreign minor units never enter a SAR
  range, and the currency change is refused by the identity checks.
- **An invoice that went backwards is a gap on every complete answer (adapter important 3).** A
  recovery whose fresh invoice shows an earlier status than the preflight (paid, then initiated)
  marks the answer `"gap"` even when the payment's copies already agree with the capture the
  preflight proved, so such a snapshot is never used as completeness evidence.
- **Projections keep `metadata: null`.** A payment or invoice with no metadata keeps Moyasar's
  `metadata: null` in the stored webhook projection, as it came; a metadata object keeps only the
  plugin's own `gcc_*` keys.
- **Diagnostics (adapter important 5).** Shared with Tap: an IPv6 address followed by ordinary
  punctuation (`peer <address>: connection closed`) is redacted; the scan also tries an end before a
  trailing colon, within the same work bound as before.

## Review round 22 (2026-12-04)

- **A refund learned during a capture-dispute read is kept (adapter blocker 1).** The disputed
  payment's own record and its invoice copy are compared on every figure, not just the gross
  capture: each copy's money is read in its own context (the record alone, the copy beside the
  invoice status). Two different supported captures still throw the capture conflict, with the
  smaller copy attached. When the captures agree but the refunded or voided money differs (the record
  says `refunded` 300, the invoice copy still `captured`), the adapter joins the two copies
  (`joinedPayment`: the later stage, the larger refund and capture), books the order from the joined
  copy, and marks the snapshot `"gap"` with both figures in `incomplete`. The payment is then not
  corroborated. Only both copies agreeing on every figure, with both captures supported, report it
  in `corroboratedCaptures`. A detail read that fails is a gap as before.
- **The direct void reply carries the capture it proves (adapter blocker 2).** The void reply is read
  as one observation and the order that travels with it is built from it (`replyOrder`): the
  preflight invoice with the reply in place, marked `"scope"`. A void after an authorization the
  preflight read as uncaptured, whose reply reports a positive raw capture, books that capture with
  the reversal (an order of 1,000 that the reply shows captured and voided books 1,000 captured and
  1,000 voided). When the reply and the preflight state the same capture, the preflight's order
  stands. Two different positive captures throw a capture conflict whose attached order books the
  smaller one, marked `"gap"`, for the operator to decide. The refund reply uses the same rule.
- **A zero-raw void is not independent evidence (adapter important 1).** A voided payment whose raw
  `captured` is 0 states no capture of its own (`ownCapture` is undefined for it). In a capture
  dispute it can neither corroborate nor contradict the other copy, so a disputed payment whose own
  record is such a void is never corroborated by it. The void still takes the capture the read before
  the request proved, as in round 20.
- **The smaller explicit reversal is attached (adapter important 2).** When copies of a voided payment
  disagree on its capture, the attached copy is the smallest supported capture
  (`provenCopy`), and a void is capped at it, so the reversal never books more than the proven
  capture. This covers a recovery whose refreshed invoice alone reports a smaller explicit void.

## Review round 23 (2026-12-04)

- **A lost refund reply gets the direct reply's answer (adapter blocker 1).** The direct reply and
  the recovery read after a lost reply go through one comparison (`preflightComparison`). When the
  preflight proved a capture of 500 and the payment record shows 800 captured with 100 refunded, the
  recovery throws the same capture conflict the reply with that body throws, instead of joining the
  copies at the larger capture. The recovery then compares every identified copy's positive capture
  (the payment record, the refreshed invoice's copy, and the preflight's copy when it adds another
  amount) before it joins copies or lets a further-along copy stand. Two that differ are a conflict.
  Both captures stay in `PaymentProviderError.captures`. The attached order books the smaller
  capture, and the refund (or void) the copies show is kept under its stable ID (`<paymentId>:refund`,
  `<paymentId>:void`), on that capture (`provenCopy`). A void is capped at it. A refund is never
  shrunk to fit: when it exceeds the smaller capture, round 24 leaves it out of the attached order
  (adapter blocker 2 below). The direct reply's attached order now carries that refund too.
- **A capture only the payment record shows is kept (adapter blocker 2).** In a capture-dispute read,
  an invoice that is not marked paid can list a voided payment with raw `captured` 0 while the
  payment's own record reports the same void with an explicit capture of 1,000. Before comparing the
  reversal amounts, the adapter checks whether only one source supports a capture. When only the
  record does, and the invoice's mapping lacks that capture, the record stands in the invoice: 1,000
  captured and 1,000 voided under their native IDs. The snapshot is a `"gap"` and nothing is
  corroborated. Round 24 runs this check before the reversals are compared in every case: when the
  reversal amounts also differ, the read is a typed conflict that keeps the supported capture
  (adapter blocker 3 below). When only the invoice's copy supports the capture, the order already carries it, and
  the record's zero-raw void neither corroborates it nor marks a gap (round 22).

## Review round 24 (2026-12-04)

- **A refund larger than the smaller capture is left out, never shrunk (adapter blocker 2).** When
  copies disagree on a capture and the largest refund any copy shows exceeds the smallest supported
  capture, the conflict's attached order carries that capture with no refund under
  `<paymentId>:refund`. Before, it booked a 600 refund as a settled 500. The exact refund stays in
  the conflict's evidence (`PaymentProviderError.evidence`) until an operator resolves the conflict.
  A refund within the smaller capture is still attached at its own amount.
- **The only explicit capture survives differing reversals (adapter blocker 3, review w6).** The
  single-source check runs before the reversals are compared. When only the payment's own record
  supports a capture (an explicit partial capture of 500) and the invoice's zero-raw void reports
  another reversal amount, the read is a typed discrepancy (no capture range, since only one source
  supports a capture). Its attached order books the 500 capture, marked `"gap"`, with nothing
  corroborated, and both reversal observations stay in its evidence. Before, the reversal
  disagreement dropped the capture and left a 1,000 reversal on no capture. Round 25 settles which
  reversal the attached order carries: a 500 void only when the payment's record itself reports it
  (voided at a 500 capture); a record that shows the 500 capture with no void attaches no void, and
  the invoice's release of the whole 1,000 authorization stays in the evidence only (round 25,
  adapter blocker 2 below).
- **The recovery warning tells joined reads from a conflict (live run N13-5).** When a recovery's
  second read disagrees with the first, the warning ends "the two reads are joined" only when they
  are joined. When a typed conflict follows, it says "the reads cannot be one payment, so a typed
  conflict carries both".

## Review round 25 (2026-12-04)

- **An attached operation comes from one copy (adapter blocker 2).** When copies of a payment
  disagree and a conflict's order is attached (`provenCopy`), each attached operation takes its status
  and its amount from one source copy, never from two. The order carries the smallest capture any copy
  supports on its own. A void is attached only from a copy that itself supports that capture and
  shows it voided. Case: an invoice not marked paid lists a zero-raw void (a release of the whole
  1,000 authorization), and the payment's own record shows 500 captured and no void. The attached
  order carries the record's unchanged 500 capture with no void, and the 1,000 release stays in the
  typed evidence (`PaymentProviderError.evidence`). Before, the invoice's void status was copied onto
  the 500 capture, so the order booked a 500 void that no source reported. When the record itself shows
  500 captured and voided, both 500 operations are attached, as before. The same rule covers a void
  reply whose capture differs from the preflight's: a void reported at 800 is not moved onto the 500
  capture another copy supports; it stays in the evidence at 800. A refund keeps the round-23 rule: the
  largest refund any copy shows stays under `<paymentId>:refund` at its own amount (its status and
  amount come from that one copy), and it is left out when it exceeds the attached capture (round 24).

## Review round 26 (2026-12-04)

- **Copies are immutable (adapter blocker 4).** A capture comparison now works on frozen copies
  (`providers/moyasar/copies.ts`, internal). `captureCopy` makes a deep-frozen clone of one source's
  payment, labelled with the read it came from (`detail` for `GET /v1/payments/:id`, `invoice` for an
  invoice read now, `preflight-invoice` for the invoice read before a mutation) and the capture that
  source supports on its own (`ownCapture`). No copy is ever rewritten with another copy's data, and
  `provenCopy` always returns a new object. *Corrected in round 27:* a caller could still hand a copy
  a capture computed elsewhere (the preflight invoice's status applied to the payment's own record);
  copies now always compute their capture themselves. The public `ObservedCapture.source` is unchanged:
  `detail` for the payment's own record, `list` for an invoice's copy.
- **Recovery passes the raw copies (adapter blocker 4).** A void that times out, followed by a
  payment GET showing a zero-raw void and a fresh invoice showing 800 captured, used to write the
  preflight's 500 into the payment detail, label it a list observation, and let it suppress the
  original 500 preflight copy. The conflict builder (`conflictingCopies`) now receives the unmodified
  payment detail, the fresh invoice copy and the preflight invoice copy. The attached order carries the
  independently supported 500 capture with no void (a void is attached only from a copy that itself
  supports that capture), and the detail's reversal stays in the typed evidence for the operator.
- **A lost refund reply whose recovery read disagrees on the capture (live run N14-1).** The recovery
  read of the payment shows it refunded at exactly the requested amount, but at another gross capture
  than the preflight proved, so the adapter throws the capture conflict with the refund in its
  attached order. That order cannot name the request (Moyasar refunds carry no key), so the engine now
  looks the request up at once (`findRefund`, one invoice GET), as the sweep would, and the refund
  call answers the saved result instead of 409. The capture conflict stays on the block for the
  operator. Nothing is sent again (`tests/payments/live-r14.test.ts`).
- Tests: `tests/payments/adapters-r26.test.ts` reproduces the recovery through the public endpoint,
  checks that the copies are unchanged before and after the comparison, and runs a 500-round
  property test over random copies: frozen inputs never change, the attached capture is the smallest
  any copy supports, and every attached operation comes from one copy.

## Review round 27 (2026-12-04)

- **A copy computes its own capture (adapter blocker 4).** `captureCopy` no longer accepts a capture
  from its caller. The capture is `ownCapture` of the frozen clone under the status of the invoice
  that showed it, and a `detail` copy (the payment's own record) is read without any invoice status,
  whatever the caller passes (`supportedBy` states the rule). The recovery cases that borrowed the
  preflight invoice's status for the payment GET are gone: a paid preflight invoice with an explicit
  500 capture on a 1,000 payment, a void that times out, and a payment GET showing a zero-raw void no
  longer produce a 1,000 "detail" capture. The zero-raw void supports no capture; the recovery goes
  on to the fresh invoice, the conflict (500 against 800 in the fixture) comes from the two invoice
  copies, and the reversal stays in the typed evidence as its own fact.
- **What the guide claims.** Each capture an operator sees in a Moyasar conflict is supported by the
  source it is labelled with, alone: `detail` by the payment GET, `list` by one invoice copy under that
  invoice's own status. Compatible reads still join (a full purchase and its zero-raw void), but a join
  never lends one copy's status to another's capture.
- Tests: `tests/payments/adapters-r27.test.ts` ports the review's case. The 500-round copy property
  in `tests/payments/adapters-r26.test.ts` now passes invoice statuses for detail copies too and checks
  each copy's capture against an oracle computed from the caller's input before freezing. A new
  200-round property drives the public `voidPayment` recovery and checks that every conflict
  observation's capture is what its own source supports.

## Review round 28 (2026-12-04)

- **Recovery maps a replacement payment on its own support (adapter blocker 2).** When a void's
  recovery falls back to the fresh invoice, that invoice may hold a payment the preflight never
  contained. Before, the mapper lent the preflight invoice's status to every payment, so a voided
  replacement payment came back with an invented SAR 11.00 capture. Now `placedOptions` marks any
  payment that is not identical to a copy in the preflight invoice as standalone
  (`FromMoyasarInvoiceOptions.standalonePayments`, replaced in round 29 by `source`). A standalone payment is mapped from its own record
  without the invoice status. The preflight status still applies to copies the preflight contained,
  so the join of a full purchase and its zero-raw void stands when the preflight copy proves the
  capture. The rule covers the recovery fallback, the reply order and the conflict observations
  (`throwCaptureConflict` takes the source invoice).
- **Property tests (review request).** `tests/payments/adapters-r26.test.ts` now checks every capture
  against an independent money table (`supportOracle`) instead of the adapter's own helpers. It
  snapshots each copy before the call, so the oracle never sees what the call changed. The recovery
  property runs 300 rounds: 30% time out on a reread, and 25% release the authorization, which is the
  reviewer's case. It asserts that the `capturedAmountMinor` of both the returned order and the order
  attached to the conflict is a value one of the reads supports. Counters make sure the run returns,
  falls back and releases often enough to mean something.
- Tests: `tests/payments/adapters-r28.test.ts` ports the review's reproduction (the SAR 11.00 case).
  Restoring the old fallback (mutation M8) fails both that file and the recovery property.

## Review round 29 (2026-12-04)

- **Every join reads each source in its own context (adapter blocker 2, residual q6).** Round 28 fixed
  only the preflight fallback. A paid invoice could still lend its status to a payment copy it never
  contained: a SAR 11.00 authorization with nothing captured, voided after a timeout, read back as
  voided with zero captured, joined to a fresh invoice that said `paid` while its copy still said
  `authorized`. The join reported 1,100 captured and 1,100 voided, on the void's recovery and on a
  disputed-capture refresh alike. Now one helper, `moyasarInvoiceStatusFor(invoice, payment)`,
  decides whether an invoice's status applies to a copy: only when that invoice read contained this
  exact copy, field for field. Every place that combined an invoice status with a payment copy asks
  it:
  - the invoice mapping itself (`fromMoyasarInvoice`, through its new `source` option);
  - the capture each conflict copy supports (`captureCopy` now takes the invoice the copy came from,
    never a bare status);
  - the capture the preflight proved, and the progress check between two reads;
  - the capture a join carries: each copy's capture under its own source's context, carried as the
    joined record's explicit `captured`;
  - the disputed-capture refresh's own money comparison;
  - every mapping of an invoice with a copy put in place or joined (`fromPlaced`): the recovery's
    normal join, the missing-copy join, the conflict and discrepancy attachments, the preflight
    fallback, the reply order and the disputed-capture refresh.

  A voided copy the invoice did contain keeps the purchase its status records, so a voided purchase
  still books its capture and reversal.
- **`FromMoyasarInvoiceOptions.source` replaces `standalonePayments`.** Pass the invoice read the
  payments came from when some were put in place from elsewhere. It defaults to the invoice itself,
  so a plain `fromMoyasarInvoice(invoice)` maps as before.
- **Property tests (review request).** The void-recovery property now draws its expectations only from
  the responses the call actually received (a scripted transport records every delivered body), not
  from a body a timed-out read might have returned. Each conflict observation must match one delivered
  copy by source, status and the capture that copy supports on its own. The generator also serves
  stale authorized copies, paid invoices that still show an authorization, rereads that no longer list
  the payment, direct replies, and timeouts at every step. A new 400-round property does the same for
  the disputed-capture refresh. Re-planting the defect in all joins, in the normal join alone, in the
  disputed refresh alone or in the preflight fallback fails these properties.
- Tests: `tests/payments/adapters-r29.test.ts` ports the review's reproductions (both public paths).

## Review round 30 (2026-12-04)

- **Adapter: no change.** The review found no remaining path that applies an invoice's status to a
  payment copy the invoice didn't contain.
- **`FromMoyasarInvoiceOptions` accepts `undefined` (docs review N5).** `now` and `source` now take
  `| undefined`, so `{ source: maybeSource }` compiles under `exactOptionalPropertyTypes`. Leaving
  either out, or passing `undefined`, behaves the same.
- **The property tests no longer accept a zero capture for free (review nit 2).** Both Moyasar
  properties used to accept 0 for any order. Now an order may book a zero capture only when a delivered
  copy books none: an uncaptured authorization, or a zero-capture void outside a purchase (a released
  authorization). Otherwise it must book a positive capture that one delivered copy supports on its own
  context. Turning a purchase's void into a zero capture now fails the disputed-capture refresh
  property; the old check let it pass.

## Review round 32 (2026-12-05)

- **A typed "no such refund" (adapter review important 1 and nit 1).** The `fetchRefund`
  contract now has one signal for a refund the provider does not have, `refundNotFound`
  (`PaymentProviderError.notFound`), and the engine no longer reads an HTTP 404 as one. Moyasar has no
  refund resource: `fetchRefund` reads the invoice. An ID that names no payment of that invoice (a
  typo, or a payment of another invoice) is still refused as foreign, with the invoice attached, and
  is now marked not found too. `verify-refunds` still reports it `foreign`, `not_applied` still
  releases a hold naming it, and an engine reconciliation now counts its read as complete instead of
  failed. An invoice read that answers 404 (`record_not_found`, for example with another account's
  keys or live keys reading a test invoice) passes through unmarked: it says nothing about a refund,
  so `not_applied` on a hold naming `<paymentId>:refund` keeps the hold (409) instead of releasing it.
- **A 0 read is not proof (residual n3).** `<paymentId>:refund` reads 0 and `unknown` both for a
  request that failed under its attempt ID and for a paid payment nothing was refunded from yet,
  including a timed-out request that may still land. `not_applied` releases a hold on that read, so
  release only once Moyasar confirms the request never applied. A refund that lands later is booked
  once under `<paymentId>:refund`, with no command, and uses up the payment's one refund.

## Merchant checklist

What to set up before going live with Moyasar, and what the adapter does about each item.

- **Allow-list your server's IP before you go live.** A live secret key only works from IP addresses listed in the dashboard. Any other address gets `401 authentication_error` "This IP Address is not whitelisted". Serverless hosts with rotating egress (Vercel, Netlify, Cloudflare Workers) need a static egress IP or a proxy, or every live call fails. Test keys work from anywhere unless you restrict them, so the sandbox will not warn you.
- **Keys.** Use the secret key (`sk_test_…` / `sk_live_…`) on the server. The adapter refuses a malformed key at startup and reads test or live mode from its prefix. Live keys appear only after Moyasar activates the account. Calls before that get `405` or `account_inactive_error`.
- **Use a separate webhook secret.** Generate a long random `webhookSecret`. It is not the API key, and the adapter refuses one equal to it. Moyasar sends it back in plain text on every delivery, so treat it as a bearer token.
- **Deploy first, then run `ensureWebhook`.** Moyasar sends one verification event the moment a webhook is created and never retries it. Until the code is posted back, the webhook receives nothing, and the events from that gap are lost. So the endpoint must be live, public and running with `autoVerifyWebhooks` on before `ensureWebhook` runs. Moyasar refuses hosts it does not consider a public domain (`example.com` and `httpbin.org` were refused), so a tunnel on a real domain is needed in development.
- **Webhook endpoint.** The plugin serves Moyasar deliveries at `<baseURL>/gcc-payments/webhooks/moyasar` (for example `https://shop.example/api/auth/gcc-payments/webhooks/moyasar`). Pass that URL to `ensureWebhook`.
- **Rotate the secret with a rotation run (`recreate: true`), in this order.** Moyasar never returns a webhook's secret, so a reused webhook cannot be checked against a new one. Before the first rotation, drain every build from before review round 8 completely, including setup calls still in flight. Those builds deleted same-URL "duplicates" during a routine boot: a boot that listed the old webhook and the rotation's unverified replacement, and whose DELETE of the replacement lands after the rotation verified it, would leave the URL with no webhook once the rotation deletes the old one. No released version contains that cleanup (gcc-payments is unreleased, and no published StreamPay version ships Moyasar), so this applies only to pre-release builds you deployed yourself.
  1. Deploy the new `webhookSecret` to every instance first, so the endpoint checks deliveries (and the new webhook's one verification event) against it. Run the steps the other way round and that event reaches an endpoint that still checks the old secret, is refused, and is never sent again. Deliveries to the old webhook fail verification from here on; Moyasar retries them for a while, and the sweeper reconciles what they would have reported.
  2. Run `ensureWebhook({ url, recreate: true })` once, from one place (a deploy step or an admin script), not from every boot. It creates a webhook with the new secret, waits up to `verificationTimeoutMs` for the engine's handshake to verify it, and only then deletes the webhooks it listed before its create. Raise `verificationTimeoutMs` (for example to 30 000) if the handshake round trip through your deployment is slow.
  3. Check the result. `deleted` names the old webhooks, including one a concurrent rotation had already removed (Moyasar answered 404). A non-empty `retained` lists the webhooks that are still active: either the new webhook was not verified in time (then nothing was deleted), or a delete failed (the other old webhooks in `deleted` are gone). Fix the cause (endpoint reachable, `autoVerifyWebhooks` on, the new secret deployed everywhere) and run the rotation again: it creates a fresh webhook and, once that one verifies, removes every older one, the previous attempt's included.

  Boots may keep running `ensureWebhook({ url })` at any time, the rotation's window included. A routine run never deletes, so it cannot remove the rotation's unverified replacement; it may log the replacement or the old webhook as kept. Two overlapping rotations are safe but wasteful: each deletes only what it listed before its own create, after its own replacement verified, so the newest verified webhook survives. The same run with an unchanged secret removes duplicates and superseded webhooks a routine setup kept.
- **Recovering from a failed verification.** The verification code is valid for 30 minutes and locks after 5 wrong attempts (`webhook_verification_expired`, `webhook_verification_locked`), and Moyasar sends a new code at most once a minute (`webhook_verification_throttled`). The webhook receives nothing until it is verified. To recover, fix the cause (endpoint down, wrong `webhookSecret`, `autoVerifyWebhooks` off), then run `ensureWebhook({ url })` again. It reuses the unverified webhook and asks Moyasar for a new code, unless the webhook is less than a minute old. Wait a minute and run it again in that case. If the resend is refused, run `ensureWebhook({ url, recreate: true })` for a fresh webhook. Check the result with `GET /v1/webhooks` (`verified: true`).
- **Activate payment methods before launch.** The hosted page shows only what Moyasar enabled on the account. Apple Pay needs your domain verified in the dashboard (Moyasar hosts the page, but check with Moyasar whether your own domain must be registered too). Samsung Pay needs Moyasar to enable it, with a Samsung service ID. SADAD is on by default in test mode, but in live mode you must ask Moyasar support to enable it. Remember that SADAD bills cannot be refunded or voided.
- **Hosted invoices show every method enabled on the account.** They cannot be limited, so a checkout that asks for `allowedMethods` narrower than the account's methods is refused with `ALLOWED_METHODS_NOT_ENFORCEABLE`. Set `methods` to what your account really enables.
- **Dashboard BIN coupons change the charged amount.** A payment for less than the invoice reads as `partially_captured`, and the engine reports `UNDERPAID` instead of completing the order. Do not run coupons on invoices you sell through the plugin.
- **The invoice `callback_url` is never sent.** Moyasar's invoice callback carries no secret, so the adapter relies on account webhooks and the engine's verified return redirect.
- **Currencies.** SAR works by default. AED, BHD, KWD, QAR and USD need Moyasar to enable them, for aggregation merchants and Visa and Mastercard only, so list only what Moyasar confirmed in `currencies`. The test entity accepts any currency, so the sandbox cannot tell you. OMR is not supported.
- **Minimum 100 minor units** for invoices and refunds, in every currency. Smaller amounts are refused before any request.
- **One refund per payment, partial or full.** A second refund is refused locally with `REFUND_LIMIT_REACHED`, and Moyasar refuses it too ("Payment is already refunded").
- **Check the one-refund limit on a live account before relying on automatic re-sends.** Moyasar refunds have no idempotency key (`given_id` exists only on payments, payouts and payment-intent fulfilment). The engine still re-sends an uncertain refund automatically, from admin retries and the sweeper, because `multipleRefunds: false` makes a duplicate impossible: a payment takes one refund, so a second request is refused with "already refunded" instead of refunding twice, and the adapter re-reads the invoice right before each send. That limit is **sandbox-verified, not documented** by Moyasar, whose docs describe `refunded` as a cumulative amount. If a live account ever accepted a second partial refund, a re-send after a refund that landed late could refund twice. Before relying on unattended re-sends of partial refunds, refund part of a live payment and confirm that a second refund of it is refused.
- **Refund IDs.** The payment's one refund is `<paymentId>:refund`. A failed or unknown request is `<paymentId>:refund-attempt:<requestKey>`, which never carries money. When you resolve a stuck refund as `applied` with a `refundId`, name `<paymentId>:refund`; an attempt ID is refused with `400 INVALID_RESOURCE_ID` (the adapter's `refundIdCarriesMoney` answers false for it).
- **Keep a balance for live refunds.** On live aggregation accounts, Moyasar takes a refund from your Moyasar balance, so a refund fails when the balance cannot cover it. Keep enough unsettled balance, or a top-up, for the refunds you expect. The sandbox does not check this.
- **Voids.** A paid payment can be voided for about 2 hours. After that, refund it instead. SADAD bills can be neither refunded nor voided.
- **Metadata.** Moyasar allows 30 keys per invoice and the adapter reserves three (`gcc_order_reference`, `gcc_request_key`, `gcc_locale`), which leaves 27 keys of up to 40 characters with values up to 500. Keys starting with `gcc_` are reserved. More is refused before dispatch.
- **Run the sweeper on a schedule.** Moyasar does not promise a webhook for every expiry or late refund, and a refund that timed out stays reserved until a re-read settles it. Call `await auth.api.gccPaymentsReconcilePending({ body: {} })` from a server-side cron job every few minutes. It is a server-only action, not an HTTP route, so the browser cannot reach it.
- **Sandbox caveats.** Only the documented test cards work, and amounts pick the outcome for some methods. The test entity accepts currencies a live account may not. The hosted invoice card form would not submit under headless automation, so test the full return flow in a real browser.
