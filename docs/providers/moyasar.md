# Moyasar provider

Provider facts behind the Moyasar adapter (`src/payments/providers/moyasar/`), and the merchant checklist. Engine rules (reservations, money commands, blocks, operator actions) live in [`../payments-design.md`](../payments-design.md).

- **Sources:** the official Moyasar docs (`https://docs.moyasar.com/llms-full.txt`, the API reference pages under `https://docs.moyasar.com/api/...`, and the Postman collection), plus real API calls against the test entity.
- **Conventions:** "**Sandbox-verified**" marks a fact checked with real calls. "**(Inferred)**" marks a conclusion drawn rather than read. "**Not documented**" means the docs say nothing. Everything else comes from the docs.

---

## 1. Basics

### Base URL and transport

- One base URL for test and live: `https://api.moyasar.com/v1`. The API key decides the mode. There is no separate sandbox host.
- HTTPS only. Responses are JSON. Request bodies can be JSON or form-encoded.
- Hosted invoice pages are served from `https://checkout.moyasar.com/invoices/{id}?lang=en` (the invoice's `url` field).

### Authentication

- HTTP Basic auth. The username is the API key and the password is empty: `Authorization: Basic base64("sk_test_xxx:")`.
- **Secret key** (`sk_test_…` / `sk_live_…`): allows every operation, server use only. The adapter uses only this key.
- **Publishable key** (`pk_test_…` / `pk_live_…`): for browser and mobile code (moyasar.js creates payments with it). The hosted invoice flow does not need it.
- Card data must never reach the merchant's server (PCI). Collect cards only through Moyasar's hosted page, moyasar.js, the mobile SDKs, or a direct browser to Moyasar `POST /v1/tokens`.
- **Allowed IPs:** the live secret key only works from allow-listed IPs, and live accounts must list at least one. Any other IP gets `401 {"type":"authentication_error","message":"This IP Address is not whitelisted to do this operation"}`. The refusal does not name the calling address. Test accepts any IP until you restrict it. Limits: up to 100 entries, IPv4 blocks no wider than /16, IPv6 no wider than /32, no private addresses.
- **Key rotation:** a regenerated secret key can keep the old one working for 1 hour, 24 hours or 7 days. A secret key is shown only once.

### Test vs live

| | Test | Live |
|---|---|---|
| Keys | `pk_test_` / `sk_test_` | `pk_live_` / `sk_live_` (appear after account activation) |
| Cards | only the documented test cards; any other card fails | real |
| IP allowlist | optional | required for the secret key |
| Currencies | the test entity accepts any currency | only what Moyasar enabled |
| Webhook payload | `live: false` | `live: true` |

Calling live before the entity is activated returns `405 Method Not Allowed` or `account_inactive_error`.

### Rate limits

- Moyasar rate-limits the whole account: `429 Too Many Requests` with `type: "rate_limit_error"` ("Too many requests hit the API too quickly").
- The limits are not documented, and no `Retry-After` or rate-limit headers are documented.

### Idempotency

- There is no idempotency header. `POST /v1/payments` (and payouts, and payment-intent fulfilment) take a client-generated `given_id` UUID that becomes the payment's `id`. A retry with the same `given_id` returns the original result; reusing it for a different payment returns `400 used_given_id`.
- **Invoices, refunds, captures and voids have no idempotency mechanism.** A retried invoice create can produce a duplicate invoice. A retried refund is guarded only by the one-refund-per-payment rule (§5).

### Pagination

- Page-number based: `?page=N` (default 1), 40 items per page, newest first. No page-size parameter is documented.
- Response: `{ "<resource plural>": [...], "meta": { "current_page", "next_page", "prev_page", "total_pages", "total_count" } }`. `next_page` is `null` on the last page.

### Error format

```json
{ "type": "validation_error", "message": "Data validation failed", "errors": { "amount": ["The value must be an integer."] } }
```

| HTTP | Meaning |
|---|---|
| 200 / 201 | OK / created. **A declined payment is also `201`**, with `status: "failed"` |
| 400 | Bad request or validation error |
| 401 | Bad API key, or IP not allow-listed |
| 403 | Key lacks permission (`api_error` "User not authorized") |
| 404 | Not found (`record_not_found`) |
| 405 | Entity not activated for live |
| 429 | Rate limited |
| 500 / 503 | Server error / maintenance |

Error `type` values: `validation_error`, `invalid_request_error`, `invalid_request`, `authentication_error`, `record_not_found`, `rate_limit_error`, `account_inactive_error`, `api_error`, `api_connection_error`, `used_given_id`, `3ds_auth_error`. Webhook verification adds `webhook_verification_invalid`, `_expired`, `_locked`, `_throttled` and `webhook_already_verified`. The spelling varies (`invalid_request` and `invalid_request_error`), so branch on HTTP status first.

Declines are reported in `source.message` (free text from the bank) and `source.response_code` (a two-character ISO 8583 code; `00` means approved). `response_code` is `null` when the payment failed before reaching the acquirer: 3DS failures, blocks, wallet-token errors and timeouts.

---

## 2. Amounts and currencies

- **Minor units, as integers.** 1.00 SAR = `100`, 1.000 KWD = `1000`. `amount_format` and similar fields hold display strings such as `"600 SAR"`.
- **Minimum 100 minor units** for invoices and refunds. **Sandbox-verified:** a refund of 99 returns `400 validation_error` with `errors.amount: ["The value must be greater than or equal to 100."]`, and 100 succeeds. Maximums are not documented.
- **Currencies:** SAR by default. AED, BHD, KWD, QAR and USD are for aggregation merchants only, on request, and for Visa and Mastercard only. Settlement is always in SAR at a Moyasar rate with an FX margin. Refunds are in the original currency. SADAD and mada are SAR only. OMR is not supported.

---

## 3. Hosted checkout options

Moyasar has three customer-facing ways to collect payment. There is no separate "Payment Links" product.

| Option | Who renders the page | Server creates it? | Redirect back |
|---|---|---|---|
| **Invoice** (`POST /v1/invoices`), used by the adapter | Moyasar, at `invoice.url` | Yes, with the secret key | `success_url` after payment, `back_url` on the back button |
| **Payment form** (moyasar.js) | Our page embeds Moyasar's JS form | No: the browser creates the payment with the publishable key | `callback_url?id=…&status=…&message=…` |
| **Payment intent** + payment form | Our page embeds moyasar.js | The server locks amount, currency, description and `callback_url`; the browser fulfils | `callback_url` (locked on the intent) |

### 3.1 Invoices

Flow: the server creates the invoice, the customer pays on `invoice.url` with any method enabled on the account, Moyasar redirects to `success_url`, and `payment_*` webhooks fire for the underlying payment (it carries `invoice_id`).

**Create invoice:** `POST /v1/invoices` (secret key)

| Field | Req | Notes |
|---|---|---|
| `amount` | ✓ | integer, at least 100 |
| `currency` | ✓ | defaults to SAR in the guide |
| `description` | ✓ | shown to the payer |
| `callback_url` | | a server notification: a `POST` of the invoice object when paid, with no signature or secret. Not a redirect |
| `success_url` | | where the payer lands after the invoice is `paid` |
| `back_url` | | where the payer goes on "back" |
| `expired_at` | | ISO date or datetime. A date alone expires at 00:00 that day. Default `null`: no expiry |
| `metadata` | | **Sandbox-verified:** works on create and comes back on the invoice, but is **not** copied onto the invoice's payments (they report `metadata: null`) |

The response is the invoice object: `id`, `status`, `amount`, `currency`, `description`, `amount_format`, `url`, `callback_url`, `success_url`, `back_url`, `expired_at`, `created_at`, `updated_at`, `payments[]` (full payment objects for every attempt) and `metadata`.

**Invoice statuses:** `initiated`, `paid`, `failed`, `refunded`, `canceled`, `on_hold`, `expired`, `voided`. `on_hold` is shown while a SADAD bill created from the invoice waits for payment. There is no status reference page. **Sandbox-verified:** a purchase moves its invoice to `paid`, and a void of that purchase moves it on to `voided`. A manual authorization leaves its invoice `initiated` through authorization and capture.

**Other invoice endpoints:**

| Op | Endpoint | Notes |
|---|---|---|
| Fetch | `GET /v1/invoices/:id` | returns the invoice with `payments[]` |
| List | `GET /v1/invoices` | filters: `page`, `id`, `status`, `created[gt]`, `created[lt]`, `metadata[key]=value`. List summaries omit `payments` |
| Update | `PUT /v1/invoices/:id` | only `metadata` is documented |
| Cancel | `PUT /v1/invoices/:id/cancel` | no body; status becomes `canceled`. The method is **PUT** |

**Redirects are unsigned.** The query parameters appended to `success_url` are not documented. Re-fetch the invoice with the secret key before acting.

**No manual capture:** the invoice API has no authorize-only flag, so hosted invoices always capture.

### 3.2 Payment form and payment intents

Not used by the adapter. **Sandbox-verified:** a card payment created with the publishable key returns `initiated` with a `source.transaction_url`; after 3DS the browser returns to `callback_url?id=<payment id>&status=paid&message=APPROVED`, unsigned. A payment intent locks amount, currency, description and `callback_url`, expires after 1 hour (expiry is not a status: check `expires_at`), and creates exactly one payment, so `fulfilled` does not mean paid.

---

## 4. The payment object

```jsonc
{
  "id": "uuid",                 // = given_id when provided
  "status": "initiated",
  "amount": 10000,              // minor units
  "fee": 0,                     // estimated fee incl. VAT
  "currency": "SAR",
  "refunded": 0,                // refunded amount (<= amount)
  "refunded_at": null,
  "captured": 0,                // captured amount, for manual payments
  "captured_at": null,
  "voided_at": null,
  "description": "…",
  "invoice_id": "uuid|null",
  "ip": "…",                    // payer IP (the schema wrongly types it as uuid)
  "callback_url": "…",
  "created_at": "…", "updated_at": "…",
  "metadata": { "order_id": "…" },
  "source": { … }
}
```

### Statuses

| Status | Meaning |
|---|---|
| `initiated` | Created. The payer must still act (3DS, STC Pay OTP, SADAD bill pending) |
| `paid` | Charged (purchase flow). `captured` stays 0 |
| `failed` | Declined or errored. See `source.message` and `source.response_code` |
| `authorized` | Held but not captured (`manual: true`) |
| `captured` | An authorized payment that was captured |
| `refunded` | Refunded, **including a partial refund**. Compare `refunded` with `amount` or `captured` |
| `voided` | Cancelled before settlement: from `authorized`, or from `paid`/`captured` within about 2 hours |
| `verified` | The card was verified during tokenization |
| `expired` | A SADAD bill not paid by `expired_at` |
| `abandoned`, `canceled` | Attempts behind the `payment_abandoned` and `payment_canceled` events. Not described in the docs. They move no money |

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

- **An `authorized` payment the issuer auto-voids stays `authorized`.** Track capture windows yourself.
- **A `TIMED_OUT` failure can later turn out to have gone through.** Moyasar then reverses it, and the status becomes `voided` or `refunded`.
- **Sandbox-verified:** a voided authorization looks like a voided purchase. Both report `status: "voided"`, `captured: 0` and the full `amount`. Only the invoice tells them apart (§3.1). A void of a manual capture keeps a positive `captured`.

### Source

- Request `source.type`: `creditcard`, `token`, `applepay`, `samsungpay`, `stcpay`, `sadadbill`. There is no `mada` type: mada is a card with `company: "mada"`.
- Response `source` for cards and wallets: `company`, `name`, masked `number`, `gateway_id`, `token` (when saved), `message`, `transaction_url` (only while `initiated`), `reference_number` (RRN), `refund_reference`, `void_reference`, `capture_reference`, `authorization_code`, `response_code`, issuer fields.
- STC Pay's `transaction_url` is the OTP endpoint. SADAD carries `sadad_number`, `biller_code` and `expired_at`.

### Metadata

- Applies to payments, invoices, payouts and tokens. At most **30 keys**, names up to **40 characters**, values up to **500 characters**, strings only.
- An empty value unsets a key. No sensitive data.
- Searchable with `metadata[key]=value` on payments and invoices. **Sandbox-verified:** several `metadata[...]` filters in one query combine with AND.

### Fees

`fee` is an estimate including VAT. Authoritative fees and chargebacks appear only in settlement files (`/v1/settlements`, `/v1/transfers`). There is no dispute API. The docs prefer a void over a refund because voids avoid processing fees.

---

## 5. Payment operations

| Op | Endpoint | Body | Allowed from |
|---|---|---|---|
| Create | `POST /v1/payments` | source, `given_id`, `amount`, `currency`, `description`, `callback_url` (required for `creditcard`/`token`), `metadata`, `apply_coupon`, `invoice_id` | – |
| Fetch | `GET /v1/payments/:id` | – | any |
| List | `GET /v1/payments` | query: `page`, `id`, `status`, `created[...]`, `updated[...]`, `metadata[key]`, `card_last_digits`, `receipt_no` | – |
| Refund | `POST /v1/payments/:id/refund` | optional `amount` (defaults to the full amount) | `paid`, `captured` |
| Capture | `POST /v1/payments/:id/capture` | optional `amount` (at most the authorized amount) | `authorized` |
| Void | `POST /v1/payments/:id/void` | none | `authorized`, `paid`, `captured` |

Refund, capture and void return the updated payment object (200). All need the secret key.

- **One refund per payment, partial or full.** **Sandbox-verified:** a partial refund of 300 on a 1000 payment moved it to `refunded` (`refunded: 300`). A second refund of any amount returned `400 invalid_request` "Payment is already refunded." The docs describe `refunded` as cumulative and never state this limit.
- **There is no refund object, refund ID or refund reference field.** The only artefacts are `refunded`, `refunded_at` and the `source.refund_reference` RRN. A refund carries no request identity.
- On live aggregation accounts, the Moyasar balance must cover the refund.
- SADAD bills cannot be refunded, captured or voided.
- **Capture:** partial capture is supported; one capture per payment **(inferred)**. The capture window is 14 days on mada. An uncaptured hold expires on its own.
- **Void:** from `authorized` within the capture window; from `paid`/`captured` only within about 2 hours, before settlement. After that, refund instead.
- **Failure handling (docs):** on a capture, void or refund error, `GET` the payment. If the operation happened, stop. Otherwise retry once.
- **Coupons:** dashboard coupons can apply automatically by BIN and change the charged amount. The invoice API does not document `apply_coupon`.

---

## 6. Webhooks

### Management API (secret key)

| Op | Endpoint | Notes |
|---|---|---|
| Create | `POST /v1/webhooks` `{ "http_method": "post", "url", "shared_secret", "events": [...] }` | Empty or missing `events` subscribes to all current and future events. The response includes `verified` |
| List | `GET /v1/webhooks` | `{ "webhooks": [...] }`, paginated |
| Fetch | `GET /v1/webhooks/:id` | |
| Delete | `DELETE /v1/webhooks/:id` | `{ "message": "Webhook was deleted successfully" }` |
| Available events | `GET /v1/webhooks/available_events` | |
| Verify | `POST /v1/webhooks/:id/verify` `{ "code": "482913" }` | |
| Resend code | `POST /v1/webhooks/:id/resend_verification` | at most once a minute |
| Attempts | `GET /v1/webhooks/attempts` | delivery log with `event_id`, `retry_number`, `response_code` |

**Sandbox-verified:**

- Setup is fully automatable through the API. A create returns `verified: false`, Moyasar immediately POSTs a `webhook_verification` event to the URL with `data.verification_code`, and `POST /v1/webhooks/:id/verify {"code"}` returns `verified: true`.
- `resend_verification` is throttled from creation: a call right after the create returns `400 webhook_verification_throttled` ("Please wait a minute before requesting a new code").
- Several webhooks may share one URL.
- The URL must be on a "valid public domain". `example.com` and `httpbin.org` are refused with `validation_error`.

**Verification rules (docs):** the verification event is sent once and never retried. Until the code is posted back, the webhook receives nothing, and events from that gap are never delivered. The code is valid for 30 minutes and locks after 5 wrong attempts.

### Event types

- `payment_paid`, `payment_failed`, `payment_voided`, `payment_authorized`, `payment_captured`, `payment_refunded`, `payment_abandoned`, `payment_verified`, `payment_canceled`, `payment_expired`, `card_auth_authenticated`, `card_auth_failed`, plus payout and settlement events.
- **Sandbox-verified:** `invoice_canceled` and `invoice_expired` appear in `available_events` and are delivered with the full invoice object as `data`. The docs never mention them.

### Payload and headers

```json
{
  "id": "event uuid",
  "type": "payment_paid",
  "created_at": "2024-01-15T10:05:12Z",
  "secret_token": "<the shared_secret>",
  "account_name": "My Store",
  "live": true,
  "data": { /* full payment object for payment_* events */ }
}
```

**Sandbox-verified:** `payment_paid` and `payment_refunded` arrive within seconds, with headers `X-Event-Id`, `X-Event-Type`, `X-Event-Attempt-Number` and `X-Event-Secret`. `X-Event-Secret` and `secret_token` both equal the shared secret. Invoice payments carry no metadata, so route `payment_*` events by `data.invoice_id`.

### Authenticity

- There is no signature header and no HMAC. The only check is `secret_token`, a static bearer secret with no timestamp. Compare it in constant time, then re-fetch the object with the secret key and act on the fetched state.
- An allowlist of Moyasar's outbound webhook IPs is not documented.

### Delivery

- On a non-2xx response Moyasar retries 5 more times (6 attempts): after 1 minute, 10 minutes, 30 minutes, 1 hour and 2 hours, then drops the event.
- Retries share the event `id`. Ordering is not documented, so derive state from a fresh fetch. The delivery timeout is not documented.

---

## 7. Tokens and recurring billing

Not used by the adapter. Moyasar issues card tokens (`token_…`) through `source.save_card: true` or `POST /v1/tokens`, and charges them with `source: { type: "token" }`, which skips 3DS by default and still requires `callback_url`. There is no customer object, no subscription or plan API, and no CIT/MIT flag.

---

## 8. Sandbox testing

**Cards:** use test keys; any card not listed fails. Name: at least 2 words. Expiry: any future date. CVC: any 3 digits (4 for Amex).

| Network | Paid (00) | Unspecified failure (99) | Insufficient funds (51) | Lost card (41) | Declined (05) | Expired (54) | Exceeds withdrawal limit (61) | Stolen (43) |
|---|---|---|---|---|---|---|---|---|
| mada | `4201320111111010` | `4201320000013020` | `4201320000311101` | `4201320131000508` | `4201321234411220` | `4201322267774310` | `4201326324640570` | `4201321144311528` |
| Visa | `4111111111111111` | `4123120000000000` | `4123120001090000` | `4123450131000508` | `4123120001090109` | `4123128518640738` | `4123123033308648` | `4123125276780003` |
| Mastercard | `5421080101000000` | `5105105105105100` | `5457210001000092` | `5204010101000000` | `5204730000002514` | `5105107550274126` | `5105106475101067` | `5105107304607225` |
| Amex | `340000000900000` | `371111111111114` | `340033000000000` | `340012340501000` | `340033000000133` | `340000018441278` | `340000753060788` | `340000418501838` |
| UnionPay | `6200000000000005` | `6200000000000013` | `6200000000000021` | `6200000000000039` | `6200000000000047` | `6200000000000054` | `6200000000000062` | `6200000000000070` |

Visa 3DS scenarios (all with `response_code` null):

| Card | Result |
|---|---|
| `4111114005765430` | paid, frictionless authentication |
| `4111118250252531` | failed: "3DS: attempted but not available…" (ECI 06) |
| `4111113343111067` | failed: 3DS service error during enrollment check |
| `4111116611600661` | failed: card not enrolled in 3DS |
| `4111112205628150` | failed: 3DS service error during authentication |
| `4111115784228433` | failed: authentication rejected by the issuer |
| `4111115620358287` | failed: authentication unavailable |

**3DS emulator (sandbox-verified):** in test mode `source.transaction_url` leads to an "ACS Emulator for 3DS V2" page with a result dropdown (Y, N, cancelled, U, R, E) and a Submit button, so 3DS outcomes can be scripted headlessly.

**Hosted invoice page (sandbox-verified):** it shows Apple Pay, Sadad Bill and a card form. The card form does not submit under headless automation (the CVC field clears on submit), so test the full return flow in a real browser.

**Apple Pay / Samsung Pay:** no test cards; a real card in the wallet with test keys. The amount picks the outcome: 20000–30000 paid, 100000–110000 `99`, 110100–120000 `51`, 120100–130000 `41`, 130100–140000 `05`, 140100–150000 `54`, 150100–160000 `61`, 160100–170000 `43`. Any other amount fails.

**STC Pay:** mobiles `0515555555` to `0515555559` fail at initiation (not registered, update info, invalid account, OTP attempts exhausted, wait 60s). Any other number returns `initiated`. OTP `123456` or `000000` pays; `111111` insufficient balance; `222222` daily limit; `333333` max amount; `444444` timeout; anything else "Invalid OTP".

**SADAD:** on by default in test (ask support for live). Every bill becomes `paid` about 5 minutes later through a webhook, except amount `50000`, which becomes `expired` (`payment_expired`).

---

## 9. Gotchas

1. **Live secret key IP allowlist.** Serverless hosts with rotating egress get `401` in live unless they route through a static egress or proxy. The sandbox does not catch this.
2. **Declines are `201`.** Check `status`, never the HTTP code alone.
3. **Every redirect is unsigned**, and so is the invoice `callback_url` POST. Always re-fetch with the secret key.
4. **The webhook secret is plaintext in the body**, with no HMAC, timestamp or replay protection.
5. **Unverified webhooks drop events forever.** The verification event is sent once.
6. **A partial refund still sets status `refunded`.** Derive full or partial from the amounts.
7. **No refund or capture IDs, and one refund per payment.** A duplicate refund is refused with "already refunded".
8. **`authorized` never moves to `voided` when the issuer expires the hold.**
9. **The paid-payment void window is about 2 hours.**
10. **`TIMED_OUT` failures can be reversed later** (`voided` or `refunded`).
11. **Invoice creation is not idempotent.** Recover an uncertain create by searching invoices by metadata.
12. **`callback_url` means two things:** a server notification on invoices, a browser redirect on payments.
13. **Coupons can change the charged amount.**
14. **`expired_at` given as a date alone** expires at 00:00 that day.
15. **Event names differ between `available_events` and the Postman collection.** Ignore unknown types.
16. **Settlement is twice weekly for aggregation merchants.** Fee and chargeback lines appear only in settlement files.

---

## 10. Open questions

1. What query parameters, if any, does Moyasar append to an invoice's `success_url`? Is a redirect sent on failure, or only `back_url`?
2. Which invoice status follows a partial refund of its payment?
3. What exactly triggers `payment_abandoned` and `payment_canceled`?
4. What are the rate limits, and is there a `Retry-After` header?
5. Does Moyasar publish webhook source IPs, and what is the delivery timeout?
6. Does a live account also refuse a second partial refund? Only the sandbox has been checked (see the merchant checklist).

---

## 11. Adapter behaviour

### Capabilities

```ts
capabilities: {
  partialRefund: true,
  multipleRefunds: false,      // one refund per payment (sandbox-verified)
  manualCapture: false,        // hosted invoices always capture
  partialCapture: false,
  void: true,
  cancelPendingCheckout: true, // PUT /v1/invoices/:id/cancel
  enforcesAllowedMethods: false, // the invoice page shows every enabled method
  refundNotificationUrl: false,
  operationReferences: false,  // refunds carry no reference or ID
}
```

Options: `secretKey`, `webhookSecret` (must differ from the secret key), `currencies` (default `["SAR"]`), `methods` (default all of `MOYASAR_METHODS`), `autoVerifyWebhooks` (default true), `baseUrl`, `fetch`, `timeoutMs`, `display`. A key is `sk_(test|live)_` followed by letters, digits, `_` or `-`; the prefix decides the mode. Bad options throw `PaymentPluginError` with code `PROVIDER_NOT_CONFIGURED`, as `tap()` does.

### Checkout and order reads

- **Checkout = invoice.** `providerOrderId` is the invoice ID. Money moves on the invoice's one settled payment, reported as `providerPaymentId`. The adapter never sends the invoice `callback_url`.
- **Attempt identity.** Every invoice carries `gcc_order_reference` and `gcc_request_key` (the engine's per-attempt key). `fetchOrder` reports them as `orderReferenceId` and `requestKey`, plus `checkoutUrl` while the invoice is payable (`initiated` or `on_hold`, no settled payment, not past `expired_at`) and `expiresAt` in UTC ISO 8601.
- **Expiry.** `createCheckout` returns the earlier of the `expired_at` it sent and the one Moyasar answered, because Moyasar can answer `null`. Expiry accepts an ISO 8601 date-time with an offset, or a date alone (the start of that UTC day). An expiry it cannot read fails closed: no payer URL.
- **Payer language.** A checkout `locale` is stored as `gcc_locale` and every `checkoutUrl` carries `?lang=<locale>`, because Moyasar's own `url` always says `lang=en`. Only `en` and `ar` are used.
- **Metadata budget.** The adapter reserves three keys (`gcc_order_reference`, `gcc_request_key`, `gcc_locale`), which leaves merchants 27. The `gcc_` prefix is reserved. Excess is refused before dispatch.
- **Checkout recovery.** `findCheckoutsByReference(ref, ctx, { idempotencyKey })` filters on both keys server-side and re-checks both exactly, so recovery never adopts an earlier attempt of the same order. It reads at most 5 pages. A listing is incomplete, and the search throws, when a page answers with another `current_page` than asked, when `next_page` is not exactly the next page or `null`, or when a terminal page's `total_pages` reports more pages. Webhook listings follow the same rules.
- **IDs.** `fetchOrder`, `refund`, `voidPayment`, `cancelCheckout` and `fetchRefund` refuse an invoice ID that is not a Moyasar UUID before any request; `findRefund` answers `inconclusive` without a read. A created invoice's `id` must be a UUID.
- **One read, complete.** An order read is one invoice GET, and the detail read must carry `payments`. A missing collection is a shape error, retried. Every payment's `invoice_id` is checked before any money is assessed.
- **Statuses.** `abandoned` and `canceled` attempts move no money and leave the invoice payable. An unknown status throws.
- **Voids.** A `voided` payment yields `<paymentId>:void`. The capture is listed beside the void (net zero) only when it is proven: the payment reports a positive `captured`, or the invoice status (`paid`, `refunded`, `voided`) records the purchase and that invoice read contained this exact copy of the payment. Otherwise the void stands alone, because a voided authorization or a reversed `TIMED_OUT` payment never put money with the merchant.
- **Times.** `createdAt` is `refunded_at` for the refund and `voided_at` for the void. It is informational. Unreadable timestamps leave it absent.
- **Typed discrepancy.** The mapper throws `PaymentProviderError` with `discrepancy: true` when money does not add up: `captured` or `refunded` above `amount`, a status that contradicts its amounts (including a positive `captured` on a status that precludes capture), a refund above the capture, two settled payments, or a `paid`, `refunded` or `voided` invoice with no settled payment. It names `refundIds` and `voidIds` and carries `evidence` for every payment on the invoice, in the invoice's currency. A payment whose ID is not a UUID is named nowhere, and its money is carried as `unexplained`, counted once at the largest amount any copy claims. A discrepancy raised inside `fetchRefund` has `scope: "order"`.
- **Disputed captures.** When the engine passes `ctx.disputedCaptures`, `fetchOrder` also reads each disputed payment's own record (`GET /v1/payments/:id`) and compares it with the invoice's copy on every figure. Full agreement reports the payment in `corroboratedCaptures`. Two different captures throw a capture conflict (`PaymentProviderError.captures` lists both observations) whose attached order books the smaller one. Agreeing captures with different refund or void money join into one copy, marked `incompleteKind: "gap"`. A failed record read is a `"gap"`. A voided payment with raw `captured` 0 states no capture of its own, so it neither corroborates nor contradicts.

### Refunds

- **IDs.** The payment's one successful refund is `<paymentId>:refund` everywhere. A request that failed or whose outcome is unknown is `<paymentId>:refund-attempt:<requestKey>`, which never carries money, so a native ID never names two operations. `refundIdCarriesMoney` answers false for an attempt ID.
- **Before dispatch.** The amount (positive, at least 100, an enabled currency) and a non-empty request key are checked first. Then the invoice is read. A SADAD payment, or a payment already refunded, is refused there. Every answer, refusals included, carries that read as `order` (on the result, or on the refusal's cause).
- **After an uncertain dispatch.** The payment is read once and must be the same payment (ID, invoice, amount, currency, source type). The answer is `succeeded` when it is refunded with the requested amount, and `failed` (amount 0) only when it is `voided` with nothing refunded. Anything else is `unknown`, including an older snapshot and a read naming another source type. When the payment changed, the invoice is read again and travels with the answer. If that read fails, the pre-request invoice with the payment in place travels instead, marked `"scope"`. An invoice that lags the payment's own read, or went back from the preflight's status, marks the answer `"gap"`.
- **Copies that disagree.** The direct reply, the payment record, the fresh invoice copy and the preflight copy are compared on their positive captures before any join. Two different captures throw a capture conflict. Its attached order books the smallest capture any copy supports on its own, each attached operation comes from one copy, and a refund larger than that capture is left out of the order (it stays in `evidence`). A copy's capture is always computed from its own source: a payment record without any invoice status, an invoice copy under its own invoice's status.
- **Rate limits.** A 429 on the preflight read means nothing was sent: the error is rejected, and the engine answers `PROVIDER_RATE_LIMITED`. A refund, void or cancel answered with 429 is rethrown as rate-limited and not rejected, with no recovery read.
- **Error classification.** A 4xx to a mutation is a definitive refusal, except that `type: "api_connection_error"` or `"rate_limit_error"` means Moyasar did not decide, so the error is not rejected. `rate_limit_error` also sets `rateLimited`. The rule lives in the shared HTTP helper.
- **`findRefund` matches on amount alone, on purpose.** Moyasar refunds carry no reference, and a payment takes one refund, so a refund of the requested amount is economically this request's outcome whoever sent it. From a fresh invoice read: refunded with the requested amount and currency is `found`; paid or captured, refundable and `refunded === 0` is `absent`; anything else, and a failed read, is `inconclusive`. A read whose money does not add up throws its typed discrepancy. Every answer from a read returns `order`.
- **`fetchRefund`.** It reads the invoice and finds the payment the ID names among all attempts. A refunded payment is `succeeded`. A paid payment with nothing refunded, or an unsettled attempt, is `unknown`, because a timed-out refund can still land. It answers `failed` only on proof the refund can never happen: the payment is `voided` with nothing refunded, or `<paymentId>:refund` names a SADAD bill. An attempt ID read back with a SADAD source stays `unknown`. An ID naming no payment of the invoice is refused as foreign and not found (`PaymentProviderError.notFound`), with the invoice attached. An invoice read that answers 404 passes through unmarked. It returns a `PaymentRefundDetail` with the invoice as `order`.
- **A 0 read is not proof.** `<paymentId>:refund` reads 0 and `unknown` both for a failed request and for a paid payment not yet refunded, including a timed-out request that may still land.

### Voids and cancels

- `voidPayment` follows the refund's preflight, recovery and conflict rules. Its amount comes from the reversal the attached order carries. A void whose raw `captured` is 0 takes the capture the preflight proved. A positive raw capture that differs from the preflight's throws a capture conflict.
- `cancelCheckout` calls `PUT /v1/invoices/:id/cancel` and returns the invoice it read.

### Webhooks

- **Authentication.** The adapter compares `secret_token` with `webhookSecret` in constant time. It has no `resolveWebhookTarget`: the secret authenticates the whole body, and the engine re-fetches the invoice anyway.
- **Verification.** With `autoVerifyWebhooks` on, the handler posts the `webhook_verification` code back. A code is any non-empty string of at most 64 characters.
- **Stored projection.** The inbox stores `moyasarWebhookProjection(body)`, which is also each event's `raw`: the envelope's ID, type, time and mode, and the object's IDs, status, amounts, currency, source type, card company, response code and the three `gcc_*` metadata keys. Every kept object ID must be a UUID, or it is stored as `"[invalid id]"`, and an event whose routing ID is not a UUID is a malformed payload. `metadata: null` is kept as sent.
- **`ensureWebhook({ url })`** is safe on every boot and never deletes. It reuses the newest verified same-URL webhook with every needed event, or else the newest suitable unverified one (asking for a new code unless it is younger than a minute), or else creates one. `webhook_verification_throttled` and `webhook_already_verified` mean another instance got there first and are not errors. Every other same-URL webhook is kept, listed in `retained` and logged.
- **`ensureWebhook({ url, recreate: true })`** is the only deletion. It creates a webhook with the current secret, polls it (a read first, then a pause of 1 second cut to the time left) until Moyasar reports it verified or `verificationTimeoutMs` (default 10 s) of clock time passes, and only then deletes the same-URL webhooks it listed before its create. The created webhook and every polled copy must be the one requested (new ID, URL, `post`, every event), or the call throws and deletes nothing. On timeout, or a 4xx on the poll, nothing is deleted. A delete answered with 404 or an empty body counts in `deleted`.

### Diagnostics

- One scrubber covers `raw`, stored payloads and every error body. It drops `shared_secret`, `secret_token`, `verification_code`, `token`, the verify call's `code`, 3DS authentication data (`authentication_value`, `cavv`, `xid`, `cryptogram` and similar), common credential and card fields in any spelling (`password`, `secret`, `api_key`, `authorization`, `card_number`, `cvc`, `cvv`, `pin`), and every `url` or `*_url` field, at any depth, merchant metadata included. The top-level `errors` field map of an error body keeps its keys.
- Every other string has URLs, credential patterns (`Bearer …`, `Basic …`, `sk_live_…`, `password=…`), compact JWTs and IP addresses redacted. Object IDs and the plugin's `gcc_*` keys stay verbatim because routing reads them. Exceptions and `PaymentOrderState.raw` carry the diagnostic copy, which also redacts `gcc_order_reference`. `raw` keeps only IDs, statuses, amounts, currency, source type and timestamps.
- A network failure keeps only the error's name and a scrubbed, bounded message. Schema failures carry a sanitized `ProviderValidationError`. Rejected amounts and metadata keys are never quoted. `providerCode` holds Moyasar's code only when it is short and plain. Matching on messages such as "already refunded" still works.

### Public surface

The exported request and response types are plain interfaces, so the declarations compile with zod 3.24 and zod 4. Name operations with `moyasarRefundId` and `moyasarVoidId`. `fromMoyasarInvoice(invoice, { source })` takes the invoice read the payments came from when some were put in place from elsewhere; it defaults to the invoice itself.

---

## Merchant checklist

What to set up before going live with Moyasar, and what the adapter does about each item.

- **Allow-list your server's IP before you go live.** A live secret key only works from IP addresses listed in the dashboard. Any other address gets `401 authentication_error` "This IP Address is not whitelisted". Serverless hosts with rotating egress (Vercel, Netlify, Cloudflare Workers) need a static egress IP or a proxy, or every live call fails. Test keys work from anywhere unless you restrict them, so the sandbox will not warn you.
- **Keys.** Use the secret key (`sk_test_…` / `sk_live_…`) on the server. The adapter refuses a malformed key at startup and reads test or live mode from its prefix. Live keys appear only after Moyasar activates the account. Calls before that get `405` or `account_inactive_error`.
- **Use a separate webhook secret.** Generate a long random `webhookSecret`. It is not the API key, and the adapter refuses one equal to it. Moyasar sends it back in plain text on every delivery, so treat it as a bearer token.
- **Deploy first, then run `ensureWebhook`.** Moyasar sends one verification event the moment a webhook is created and never retries it. Until the code is posted back, the webhook receives nothing, and the events from that gap are lost. So the endpoint must be live, public and running with `autoVerifyWebhooks` on before `ensureWebhook` runs. Moyasar refuses hosts it does not consider a public domain (`example.com` and `httpbin.org` were refused), so a tunnel on a real domain is needed in development.
- **Webhook endpoint.** The plugin serves Moyasar deliveries at `<baseURL>/gcc-payments/webhooks/moyasar` (for example `https://shop.example/api/auth/gcc-payments/webhooks/moyasar`). Pass that URL to `ensureWebhook`.
- **Rotate the secret with a rotation run (`recreate: true`), in this order.** Moyasar never returns a webhook's secret, so a reused webhook cannot be checked against a new one.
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
- **Release a hold only on Moyasar's word.** `<paymentId>:refund` reads 0 and `unknown` both for a failed request and for a refund that may still land. Release a hold with `not_applied` only once Moyasar confirms the request never applied. A refund that lands later is booked once under `<paymentId>:refund` and uses up the payment's one refund.
- **Keep a balance for live refunds.** On live aggregation accounts, Moyasar takes a refund from your Moyasar balance, so a refund fails when the balance cannot cover it. Keep enough unsettled balance, or a top-up, for the refunds you expect. The sandbox does not check this.
- **Voids.** A paid payment can be voided for about 2 hours. After that, refund it instead. SADAD bills can be neither refunded nor voided.
- **Metadata.** Moyasar allows 30 keys per invoice and the adapter reserves three (`gcc_order_reference`, `gcc_request_key`, `gcc_locale`), which leaves 27 keys of up to 40 characters with values up to 500. Keys starting with `gcc_` are reserved. More is refused before dispatch.
- **Run the sweeper on a schedule.** Moyasar does not promise a webhook for every expiry or late refund, and a refund that timed out stays reserved until a re-read settles it. Call `await auth.api.gccPaymentsReconcilePending({ body: {} })` from a server-side cron job every few minutes. It is a server-only action, not an HTTP route, so the browser cannot reach it.
- **Sandbox caveats.** Only the documented test cards work, and amounts pick the outcome for some methods. The test entity accepts currencies a live account may not. The hosted invoice card form does not submit under headless automation, so test the full return flow in a real browser.
