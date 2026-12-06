# Tap Payments provider notes

Provider facts for the Tap adapter (`better-auth-gcc-payments/tap`), what the adapter does with
them, and the merchant checklist. Engine rules (reservations, blocks, operator actions) live in
[`../payments-design.md`](../payments-design.md).

- **Sources:** Tap's official docs (`https://developers.tap.company/llms.txt` and the reference pages
  served as `.md`, which embed an OpenAPI fragment per endpoint), plus sandbox runs on the shared
  public test merchant `599424` and the live end-to-end harness in `examples/gcc-payments-e2e`.
- **Conventions:** "**(observed)**" means seen in the sandbox. "**(inferred)**" marks a conclusion
  drawn rather than read. "**Not documented**" means Tap's docs say nothing. Everything else comes
  from the docs.

---

## 1. Basics

### Base URL and transport

- One base URL for test and live: `https://api.tap.company/v2`. The secret key decides the mode, and
  every object carries `live_mode: true|false`. `live_mode` is `false` on every test-key response:
  charges, refunds and list envelopes **(observed)**.
- JSON in and out. The optional header `lang_code: en|ar` sets the language of hosted pages.
- Hosted pages and 3DS run on other hosts: `checkout.tap.company` for the page and
  `acceptance.sandbox.tap.company` for sandbox 3DS **(observed)**. Treat `transaction.url` as opaque.
- A few non-core endpoints are on `/v3` (lead, connect) and `/v4` (destination). The adapter uses
  none of them.

### Authentication

- `Authorization: Bearer sk_test_...` or `Bearer sk_live_...` on every server call.
- Publishable keys (`pk_test_` / `pk_live_`) are for the client SDKs only. A server endpoint answers
  a publishable key with `2106` ("Please use the secret key").
- Invalid key: HTTP 401, `{"errors":[{"code":"2104","description":"Invalid API Key"}]}` **(observed)**.
- Keys are in the dashboard (`os.tap.company` → Accounts → Operators → MERCHANT).

### Test vs live

- Shared test credentials (secret key, publishable key, merchant `599424`) are published on
  `/docs/testing-keys`. Tap recommends each merchant use its own test keys.
- The shared merchant is busy (about 10,000 charges in 30 days) **(observed)**. Lists contain other
  integrators' data, so tests filter by their own IDs.
- In test mode no card is charged; every other operation behaves as in live mode.

### Merchant, destinations and platform

- **Merchant ID** (`merchant.id`): the account funds settle to. It is optional in requests; without
  it the key's default merchant is used. Businesses with entities in several countries pass the
  entity's ID. Responses report `merchant: {country, currency, id}`; `id` can be a string or a number.
- **Destinations** (`destinations.destination[]`) split a charge between sub-merchants. **Lead,
  connect and platform** fields cover platform onboarding. The adapter uses none of them.

### Rate limits

- Not documented. Tap's HTTP table lists 429 with "exponential backoff" advice.
- In practice Tap answers rate limiting with **HTTP 400 and code `1225`**, after about 15 refund
  calls on one charge within a few minutes **(observed)**. Responses carry no rate-limit headers
  **(observed)**.

### Idempotency

- `reference.idempotent` (a string) on Create Charge, Create Authorize and Create Refund. A repeat
  within **24 hours** creates nothing new.
- A charge replay returns the charge's **current** state, not the original response: same ID,
  `method: GET`, the original amount, and no `transaction.url` once it has moved on (captured,
  declined, refunded) **(observed)**. A refund replay returns the original refund **(observed)**.
- Tap does not compare bodies. A replay with another amount returned the original charge with no
  error **(observed)**. The key alone must identify one checkout or refund.
- A charge declined at creation still echoes `reference.idempotent` **(observed)**.

### Pagination and listing

- Lists are `POST .../list` with a JSON body: `/v2/charges/list`, `/v2/authorize/list`,
  `/v2/refunds/list`, `/v2/invoices/list`, `/v2/customers/list/`.
- Cursor pagination: `limit` (default 25, max 50; more gives `1162`) and `starting_after` (the last
  row's ID, exclusive). The response is `{object: "list", live_mode, count, total_count, has_more,
  charges|authorizes|refunds: [...]}` **(observed)**.
- `period.date.{from,to}` is in **milliseconds** for every list. The refunds docs say seconds, but
  seconds return `1251` **(observed)**. A range over 31 days fails with `1174` **(observed)**. A `to`
  in the future is accepted **(observed)**.
- **An empty list is an error.** No rows answers HTTP 400 with `1251` "Refunds not found", `1249`
  "Charges not found" or `1250` "Authorizes not found" (body `http_code: "404"`) **(observed)**. A
  cursor past the last row also gets the empty-list code.
- `POST /v2/refunds/list` with `{charges: [id], limit}` needs no `period` and returns that charge's
  refunds as full objects (`charge_id`, `reference.idempotent`, `reference.merchant`, `live_mode`)
  **(observed)**. The docs say refunds come back newest first and the body has no order field.
- `POST /v2/charges/list` rows carry `reference.order` and `reference.idempotent`, but there is no
  server-side reference filter: `reference: {order}` is refused with `3000` "Invalid JSON format" and
  `references` is ignored **(observed)**. Filtering by `charges: [id]` works.
- **Lists lag.** `/v2/charges/list` still reported `INITIATED` minutes after `GET` reported
  `CAPTURED`, and a new charge was missing from the list, even filtered by its own ID, for more than
  10 seconds **(observed)**. A refund Tap had created was missing from both the refund list and the
  charge's embedded refunds **(observed)**. Use `GET` for state and lists only to discover IDs.

### Error format

- Errors come as an array, with `code` as a string:

  ```json
  {"errors":[{"code":"1139","description":"Customer phone number or email address is required"}],"reference_id":"TS06A3720261847Ja2c0212847"}
  ```

  `reference_id` and `http_code` (a string) sometimes appear beside `errors` **(observed)**.
- A declined payment is not an HTTP error: it is an HTTP 200 charge with `status: DECLINED` and a
  `response.code` (§4).
- An unknown ID answers **HTTP 400 `9997`** "Provided id is invalid", not 404, for charges and
  refunds **(observed)**. A well-formed refund ID Tap never issued answers 400 `1160` "Refund id not
  found" **(observed)**.

Codes the adapter cares about (the full table has about 100):

| Code | Meaning |
|---|---|
| 1104–1107 | customer ID missing / invalid / not found / mismatched |
| 1110 / 1111 | redirect URL missing (observed) / invalid |
| 1117 / 1118 / 1119 | amount invalid / currency invalid / currency not enabled on the merchant |
| 1120 / 1121 | statement descriptor ≥ 60 chars / description ≥ 1000 chars |
| 1122 / 1123 | `reference.order` / `reference.transaction` ≥ 100 chars |
| 1124–1126 | source ID missing / invalid / already used. `src_stcpay` and `src_om.omannet` get 1125 (observed) |
| 1127 / 1128 | metadata key ≥ 250 chars / value ≥ 1000 chars |
| 1129–1139 | customer field validation (1130 first name, 1139 phone or email required) |
| 1142–1144 | charge ID missing / invalid / not found |
| 1143 | refund of an unpaid charge (observed) |
| 1149 / 1150 | capture currency mismatch / capture above the authorized amount |
| 1156 / 1157 | refund reason missing / ≥ 250 chars |
| 1158–1161 | refund ID missing / invalid / not found / amount exceeds the charge |
| 1162 | list `limit` > 50 |
| 1174 | list date range > 31 days (observed, not in the table) |
| 1249 / 1250 / 1251 | empty charge / authorize / refund list, HTTP 400 (observed, not in the table) |
| 1263 | `src_sa.stcpay` needs a source phone (observed) |
| 2100–2108 | malformed JSON, server unavailable, bad or missing key, publishable key used (2106) |
| 3000 | invalid JSON format (observed for an unsupported list filter) |
| 9997 | provided ID is invalid (observed, not in the table) |
| 9998 / 9999 | invalid currency or amount / internal error |

Some codes say nothing about whether the request applied. The adapter treats them as uncertain
(`TAP_UNCERTAIN_ERROR_CODES`):

| Code | Meaning | Basis |
|---|---|---|
| 1225 | API request limit exceeded | observed; not in Tap's published list |
| 1202 | "Duplicate Request. Please try again later." | observed once on a same-amount refund; later same-amount refunds succeeded sequentially and concurrently, so it is a transient conflict, not a rule |
| 9999 | internal server error | documented; the HTTP 400 pairing is observed |
| 1151 | gateway timed out | documented; the HTTP 400 pairing is inferred |
| 2101 | server unavailable (overloaded or down) | documented; the HTTP 400 pairing is inferred |

A `reference.merchant` longer than 50 characters fails with an opaque 400 `9999` (51 fails, 49
works) **(observed)**.

---

## 2. Amounts and currencies

- Amounts are **decimal major units** (JSON numbers): `"amount": 10.5` means 10.50. Responses echo
  `1`, `1.0` or `1.000`, so never parse the formatting.
- Decimal places. The charge, refund and webhook docs disagree for JOD:

  | Currency | Charge `amount` (ISO 4217) | Refund `amount` | Webhook `hashstring` |
  |---|---|---|---|
  | SAR, AED, QAR, USD, EUR, GBP, EGP | 2 | 2 | 2 |
  | KWD, BHD, OMR | 3 | 3 | 3 |
  | JOD | 3 | **2** | 3 |

  Create a Charge takes "ISO standard decimal places". Create a Refund allows 3 decimals for BHD,
  KWD and OMR and 2 for others, so a JOD refund takes two. The webhook example formats JOD with three
  ("JOD - 3.000"). The JOD refund rule is not verified live (no JOD merchant was available).
- **Extra decimals are silently rounded**: KWD `0.1234` was stored as `0.123` **(observed)**. The
  adapter and the exported `TapClient` (`createCharge`, `createAuthorize`, `captureAuthorize`,
  `createRefund`) refuse an amount finer than the table allows before any request, and never round.
  `tapChargeRequestDecimals(currency)` and `tapRefundRequestDecimals(currency)` are exported for
  direct callers.
- Minimums: the docs say "the minimum amount is $0.100 for any charge currency". The adapter uses
  0.100 in the charge currency (`TAP_MINIMUM_AMOUNT_MINOR`). The sandbox accepted 0.01
  **(observed)**; whether an acquirer settles that is unknown.
- Currency is ISO 4217 uppercase, subject to the merchant's setup (`1119`). All 11 core currencies
  are accepted at create on the shared merchant **(observed)**, which reports country `SA` and
  currency `KWD`.
- Apple Pay takes AED, SAR, KWD, QAR, BHD, OMR and USD (Tap's Apple Pay Web page, which was offline
  when last checked; recheck it when Tap republishes it).

---

## 3. Hosted checkout

| Option | What it is | Used |
|---|---|---|
| Charges API with `source.id: "src_all"` (or one method's source) | The server creates a charge and gets `transaction.url`, a Tap-hosted page. The payer returns to `redirect.url?tap_id=chg_...` | Yes: every checkout |
| Authorize API | Same page, but funds are only held (credit cards only); capture or void later | No |
| Invoices API (`mode: "PAY"`) | Payment link with due date, expiry, items and SMS/email dispatch (on by default) | No |
| Checkout / Card SDK | Client-side UI that returns a token | No |

There is no separate checkout-session or payment-link API.

### Create a charge

`POST /v2/charges`. Fields (* = required):

| Field | Notes |
|---|---|
| `amount`*, `currency`* | decimal major units, ISO code |
| `customer`* | `{id: "cus_..."}` or `{first_name*, last_name?, email?, phone?: {country_code, number}}`. Email or phone is required (`1139`); email alone works **(observed)**. Name fields < 150 chars |
| `source`* | `{id: "src_all"}` or a source below |
| `redirect`* | `{url}`. Missing gives `1110` **(observed)** |
| `post` | `{url}`, the webhook target for this charge (§6) |
| `reference` | `{transaction, order, idempotent}`. Merchant strings < 100 chars |
| `metadata` | flat key/value object; key < 250 chars, value < 1000 chars |
| `description` / `statement_descriptor` | < 1000 / < 60 chars |
| `threeDSecure`, `customer_initiated` | default true |
| `save_card` | default false; needs the feature enabled |
| `transaction.expiry` | `{period, type: "MINUTE"}`. Default 30, allowed 5–60 |
| `merchant` | `{id}`, optional |

`source.id` values:

| Source | Shows |
|---|---|
| `src_all` | every method enabled on the merchant (sandbox: card, Google Pay, Apple Pay, Tabby, Tamara **(observed)**) |
| `src_card` | Visa, Mastercard and Amex only; a co-branded mada card goes through as Visa **(observed)** |
| `src_sa.mada` | mada (SAR) |
| `src_kw.knet` | KNET (KWD). Declined at create on the shared SA merchant, response code 515 **(observed)** |
| `src_bh.benefit` | BENEFIT debit-card redirect (BHD) |
| `src_benefitpay` | BenefitPay wallet and QR app (BHD only); Tap always returns a `transaction.url` |
| `src_qa.qpay` | NAPS/QPay (QAR) |
| `src_omannet` | OmanNet (OMR). `src_om.omannet`, spelled so on Tap's Redirect page, gets 1125 **(observed)** |
| `src_eg.fawry` | Fawry, cash at a store (EGP); the charge goes `IN_PROGRESS` |
| `src_sa.stcpay` | STC Pay; needs a phone on the source (`1263`) **(observed)** |
| `src_apple_pay`, `src_google_pay`, `src_samsung_pay` | wallets |
| `tok_...` / `auth_...` | an SDK or saved-card token / capture of an authorization |

### Return redirect

After 3DS the browser passes through Tap's response page and lands on
`redirect.url?tap_id=chg_...`, sometimes with an undocumented opaque `data` hex blob **(observed)**.

- `tap_id` is not signed. Re-fetch the charge with the secret key and check it belongs to the
  checkout. Tap's best-practices page says the same.
- Tap appends `&tap_id=` correctly to a `redirect.url` that already has a query string **(observed)**.

---

## 4. The charge object

| Field | Meaning |
|---|---|
| `id` | `chg_...`. Authorizations are `auth_...`, refunds `re_...`, customers `cus_...`, tokens `tok_...` |
| `status` | see below |
| `amount`, `currency` | the requested amount; refunds do not change it |
| `response.code` / `.message` | Tap's result code (table below) |
| `reference.transaction`, `.order`, `.idempotent` | merchant references, echoed back |
| `reference.payment`, `reference.gateway` | Tap's payment and gateway references, **used in the webhook hash**; `gateway` can be missing |
| `transaction.url` | the hosted or 3DS page |
| `transaction.created` | **string** of epoch milliseconds, **used in the webhook hash** |
| `transaction.expiry` | the page lifetime |
| `customer` | echoed; `customer.id` appears once the charge succeeds **(observed)** |
| `card`, `source` | card details and the token used, after payment |
| `redirect.status`, `post.status`, `post.attempt` | delivery state of the redirect and the webhook |
| `authentication` | 3DS result (`status: "AUTHENTICATED"`, ECI, version `3DS2`) |
| `refunds.refund[]` | the charge's refunds: `id`, `amount`, `status`, `created`, often `charge_id`; **no references** **(observed)** |
| `refunds.summary` | `refund_amount`, `charge_amount`, `refunded_count`, remaining amount |
| `merchant` | `{country, currency, id}` |

Captured charge **(observed, trimmed)**:

```json
{
  "id": "chg_TS06A1420261847Hc450212429",
  "status": "CAPTURED",
  "amount": 1,
  "currency": "SAR",
  "transaction": { "authorization_id": "225794", "created": "1796237234430" },
  "reference": {
    "payment": "14022618471245292510", "gateway": "123456789",
    "transaction": "txn_research_1", "order": "ord_research_1", "idempotent": "research-idem-20261202-1"
  },
  "response": { "code": "000", "message": "Captured" },
  "source": { "object": "token", "type": "CARD_NOT_PRESENT", "payment_method": "MASTERCARD", "id": "tok_..." },
  "merchant": { "country": "SA", "currency": "KWD", "id": "599424" }
}
```

`transaction.created` was `...429` in the create response and `...430` on every later read
**(observed)**: hash the delivered body's own values, never values stored at create time.

After refunds the charge stays `CAPTURED` and lists them under `refunds.refund[]` **(observed)**.

### Statuses

| Status | Meaning | Adapter reads it as |
|---|---|---|
| `INITIATED` | created; the payer must open `transaction.url` | `new` |
| `PENDING` | initial status of a 3DS card charge, per Tap's card-payments guide (not recorded) | `new` |
| `IN_PROGRESS` | asynchronous methods (Fawry waiting for cash) | `new` |
| `AUTHORIZED` | authorization: funds held | `authorised` |
| `CAPTURED` | paid | `fully_captured` |
| `ABANDONED` | never finished, or the page expired (301). The most common non-success in the sandbox **(observed)** | `expired` |
| `CANCELLED` | the payer cancelled (302) | `canceled` |
| `FAILED` / `DECLINED` / `RESTRICTED` | Tap failure (401–408) / issuer, 3DS or Tap decline (501–516) / limits or risk (701–704) | `declined` |
| `VOID` | on an authorization: the hold was released (601). On a charge: listed among failed payments, with no charge response code and no documented void endpoint | authorization: `voided`. Charge: `declined`, with no void operation |
| `TIMEDOUT`, `UNKNOWN`, `DEFERRED` | gateway timeout (801), unknown outcome (901), undocumented | `new`, with Tap's text as `failureReason` (inferred: may still settle) |

Charge codes 801 and 901, and refund codes 701 and 801, describe an object's status, not a failed
request.

### Response codes

| Code | Message |
|---|---|
| 000 / 001 / 100 | Captured / Authorized / Initiated |
| 301 / 302 / 303 / 304 | Abandoned / Canceled / Deferred / Expired |
| 401–408 | Failed (invalid parameter, duplicate, locked, invalid card number or expiry, expired card, unspecified) |
| 501–516 | Declined (CVV, 3DS, not enrolled, insufficient funds, issuer, risk, Tap, authentication failed) |
| 601 | Void (authorize only) |
| 701–704 | Restricted |
| 801 / 901 | Timed out / Unknown |

---

## 5. Operations

| Operation | Endpoint | Notes |
|---|---|---|
| Create / retrieve charge | `POST /v2/charges`, `GET /v2/charges/{id}` | `GET` is the authoritative state; it needs no body **(observed)** |
| Update charge | `PUT /v2/charges/{id}` | `description` and `metadata` only, so a merchant can edit metadata |
| List charges | `POST /v2/charges/list` | state can be stale |
| Authorize, void | `POST /v2/authorize`, `POST /v2/authorize/{id}/void` | credit cards only; `auto` action 1–168 hours |
| Capture | `POST /v2/charges` with `source.id = "auth_..."` | creates a **new** `chg_` charge |
| Create / retrieve refund | `POST /v2/refunds`, `GET /v2/refunds/{id}` | |
| List refunds | `POST /v2/refunds/list` | filter by `charges: [chg_...]` or `refunds: [re_...]` |

There is **no endpoint to cancel an `INITIATED` charge**: it only expires after
`transaction.expiry`. Void exists only for authorizations.

### Refunds

Request (`POST /v2/refunds`): `charge_id`*, `amount`* (the schema says integer; it is a decimal),
`currency`* (must match the charge), `reason`* (< 250 chars), `reference.merchant`,
`reference.idempotent`, `post.url`, `metadata`.

- **Multiple partial refunds** are allowed up to the charge total (`1161` beyond it), including
  repeats of the same amount **(observed)**.
- `POST /v2/refunds` answered `REFUNDED` at once in the sandbox **(observed)**. In live mode a refund
  stays `PENDING` while the merchant's Tap balance cannot cover it; Tap retries and it becomes
  `REFUNDED`.
- Statuses: `PENDING`, `IN_PROGRESS` (200), `REFUNDED`, `DECLINED`, `FAILED`, `RESTRICTED`,
  `CANCELLED` (301), `TIMED_OUT` (with an underscore, unlike the charge's `TIMEDOUT`), `UNKNOWN`.
  "Refund Logic V2", switched on per merchant by Tap, uses `ACCEPTED` (101) → `REFUNDED` or
  `REJECTED`.
- Response codes: 000 Refunded, 100 Pending, 200 In Progress, 301 Canceled, 401–403 Failed, 501
  Declined, 502 Insufficient Balance, 503 Refund not Supported, 504 Partial Refund not Supported,
  601–602 Restricted, 701 Timed Out, 801 Unknown.
- The refund object: `{id, object: "refund", amount, currency, charge_id, created, status, reason,
  reference: {merchant, idempotent, ...}, response, merchant, metadata, ...}`. Top-level `created`
  is a string of epoch milliseconds, the same in the create reply, the `GET`, the replay, the
  webhook and the charge's embedded copy **(observed)**. Recorded refunds of one charge increase in
  creation order, and the charge embeds them oldest first **(observed)**.
- Full refund objects (create reply, `GET`, replay, list rows) echo `reference.idempotent`
  **(observed)**. Tap's docs do not promise that every read of any age keeps echoing it.

---

## 6. Webhooks

### Registration

- **Per request only**: `post.url` on each charge, authorize or refund. Tap posts the full object as
  raw JSON there. The only account-level webhook in the docs is for payouts.
- Tap cannot post to localhost; use a public tunnel in development.

### Payload and headers

- The body is the same JSON as `GET` for that object, with `Content-Type: application/json`. There is
  no event envelope: branch on `object` and `status`.
- Headers include `hashstring`, and sometimes `idempotency-key`, `x-event-id`, `x-event-version`,
  `x-schema-version`, `x-trace-id` and `x-processor-name` **(observed)**.
- `x-event-id` equals the object ID and is not always sent. Refund deliveries carry neither it nor
  `idempotency-key`. One `ABANDONED` event arrived twice from two notifiers with different bodies
  and headers but the same `hashstring` **(observed)**. Neither header is a usable delivery ID.
- A delivery arrived for an `ABANDONED` charge **(observed)**, but the docs do not promise one for
  every expired page. Deliveries can arrive before or after the browser return.

### `hashstring` verification

Verified on real charge and refund deliveries through a tunnel **(observed)**.

1. Read the raw body and parse it.
2. Build the string with literal prefixes and no separators:

   `x_id{id}x_amount{amount}x_currency{currency}x_gateway_reference{reference.gateway}x_payment_reference{reference.payment}x_status{status}x_created{created}`

   - `amount` is formatted to the currency's webhook decimals (§2): SAR `1` hashes as `1.00`, KWD
     `1` as `1.000`.
   - `reference.gateway` is `""` when missing.
   - `created` is `transaction.created` for a charge or authorization, and the refund's top-level
     `created` for a refund.
   - Invoices use `x_id…x_amount…x_currency…x_updated…x_status…x_created…` instead.
3. HMAC-SHA256 with the secret API key, lowercase hex.
4. Compare with the `hashstring` header in constant time.

Worked example (the captured charge above):

```
x_idchg_TS06A1420261847Hc450212429x_amount1.00x_currencySARx_gateway_reference123456789x_payment_reference14022618471245292510x_statusCAPTUREDx_created1796237234430
```

The `hashstring` values in Tap's docs examples do not reproduce with the public test key; do not use
them as test vectors.

### Retries

The retry policy (attempts, backoff, success codes) is not documented. `post.attempt` suggests
retries. Answer quickly with a 2xx.

---

## 7. Saved cards and recurring billing (not used)

- The Subscriptions API is deprecated for new integrations.
- Tap's recurring path: a first customer-initiated 3DS charge with `save_card: true` returns
  `card.id`, `customer.id` and `payment_agreement.id`. Each renewal creates a single-use token
  (`POST /v2/tokens` with `saved_card`, valid 5 minutes) and charges it with
  `customer_initiated: false`, `threeDSecure: false` and the agreement ID (`1216` without it).
- Card endpoints: `GET /v2/card/{customer_id}`, `GET` / `DELETE /v2/card/{customer_id}/{card_id}`.

---

## 8. Sandbox testing

### Cards (`/reference/testing-cards`)

| Brand | Number | 3DS enrolled |
|---|---|---|
| Mastercard | 5123450000000008 | Yes (used throughout **(observed)**) |
| Mastercard | 5111111111111118 | No |
| Visa | 4508750015741019 | Yes |
| Visa | 4012000033330026 | No |
| Amex | 345678901234564 / 371449635398431 | Yes / No |
| mada | 4464040000000007 / 5588480000000003 | Yes / No |
| OmanNet | 4837915060379278 | Yes |

**The expiry date picks the outcome** (Visa, Mastercard, Amex):

| Expiry | Result |
|---|---|
| 01/39 | approved |
| 05/22 | declined |
| 04/27 | expired card |
| 08/28 | timed out |
| 01/37 | acquirer system error |
| 02/37 | unspecified failure (`FAILED`/408 **(observed)**) |
| 05/37 | unknown |

CVV `100` matches (Amex `1000`). OmanNet: expiry 07/30, CVV `844`, OTP `9999`. Local methods (KNET
`8888880000000001` 09/30 PIN 1234, Benefit `4600410123456789` 12/27 PIN 1234, QPay
`4215375500883243` 12/26 CVV 944 OTP 1234) have expiries close to the present; recheck the page
before relying on them.

### Hosted 3DS flow (headless)

The flow runs headlessly with `agent-browser` **(observed)**:

1. Open the `src_all` page from `transaction.url`.
2. Enter card `5123450000000008`, expiry `01/39`, CVV `100` and a holder name of at least 3
   characters, then press Pay.
3. The "ACS Emulator for 3DS V2" opens in a nested iframe. Keep the default "(Y) Authentication
   successful" and press Submit. Other values simulate failed authentication (inferred).
4. Tap redirects to `redirect.url?tap_id=chg_…`.

The whole flow takes about 3 minutes with automation.

### Simulating outcomes

- Declined, expired, timed out, unknown: use the expiry table.
- Abandoned: create a charge and never open the page; `transaction.expiry.period: 5` shortens the
  wait (inferred).
- Apple Pay appears on the hosted page when Tap enables it. It does not work inside iframes or
  popups, and the domain must be registered with Tap.

---

## 9. Open questions

1. The webhook retry policy, and whether every expired page gets a delivery.
2. Which methods refuse partial refunds (refund code 504).
3. Exact per-currency minimums.
4. What the `data` parameter on the return URL contains.
5. Whether a JOD refund really refuses three decimals (docs only; no JOD merchant was available).
6. Whether a hosted charge ever answers `PENDING` with a 3DS page (the card guide says so; no
   recording shows it).
7. Whether every full refund read keeps echoing `reference.idempotent` (observed, not promised).

---

## 10. Adapter behaviour

### Capabilities and calls

`TAP_CAPABILITIES`: partial and multiple refunds; no manual capture, partial capture or void (the
provider creates charges, not authorizations); no way to cancel a pending checkout; one enforced
method per checkout; a notification URL on refunds; `refundsCarryRequestKey: true`;
`operationReferences: false` (embedded refunds carry no merchant reference); 24-hour replay windows
for creates and refunds.

| Method | Tap calls |
|---|---|
| `createCheckout` | `POST /v2/charges` |
| `fetchOrder` | `GET /v2/charges/{id}`, `POST /v2/refunds/list`, and `GET /v2/refunds/{id}` only where needed |
| `refund` | `POST /v2/refunds`, then a refund search when the outcome is uncertain |
| `fetchRefund` | `GET /v2/refunds/{id}` (and the charge, to prove a refund that states no merchant) |
| `findRefund` | the charge, its refund list and the reads it needs |
| `findCheckoutsByReference` | `POST /v2/charges/list`, then `GET` for each match |
| `verifyWebhook`, `projectWebhookPayload`, `toCanonicalEvents` | none |
| `resolveWebhookTarget` | `GET /v2/refunds/{id}` for a refund delivery |

### Requests and responses

- The secret key must match `sk_(test|live)_…`; a publishable key is refused at startup. A response,
  list row or delivery whose `live_mode` contradicts the key is refused.
- Every entry of `errors` is classified. An uncertain code anywhere makes the error not rejected and
  becomes `providerCode`; `1225` anywhere sets `rateLimited`. Otherwise the first code is reported.
  `providerCode` holds the code only when it is short and plain, and `[redacted]` otherwise.
- An empty-list code reads as an empty, complete list only when every entry carries it. A mixed
  envelope is an ordinary refusal.
- Reads retry a rate limit twice within one `timeoutMs` deadline. A 429 on a `GET` is retried by the
  shared HTTP helper only. Mutations never retry.
- A list page that says more follow but has no rows, repeats a cursor already used, or ends on a
  malformed ID cannot be continued, and the read is incomplete. A 200 list without its row array
  fails its schema.
- An object counts only when its ID prefix and `object` agree and the ID is well formed: `chg_`,
  `auth_` or `re_` followed by letters, digits, `_` or `-`. A malformed ID from a caller is refused
  with `INVALID_RESOURCE_ID` before any request and is never quoted.
- A captured or held charge reports its own ID as `providerPaymentId`. A declined charge, a
  charge-level `VOID` included, reports none.
- Money that does not add up is a typed discrepancy: `fromTapCharge` throws `PaymentProviderError`
  with `discrepancy: true` for refunds on a charge that captured nothing, succeeded refunds beyond
  the capture, and one refund listed twice by the charge. The error carries `refundIds` (every
  refund of this charge involved, withheld ones included), `evidence` (the money each one showed,
  from its own read or a list copy) and `unexplained.refundMinor` (money claimed under unreadable
  IDs).
- A refund `GET` that answers `9997`, `1159`, `1160` or a bare 404 throws `ORDER_NOT_FOUND` with the
  contract's `refundNotFound` signal as its cause.

### Checkout

- The charge uses `src_all`, the one source of the selected method (`TAP_METHOD_SOURCES`), or the
  merchant's `defaultSourceId`. Two or more `allowedMethods` are refused with
  `ALLOWED_METHODS_NOT_ENFORCEABLE`.
- Refused before any request: an amount below the minimum (`AMOUNT_BELOW_MINIMUM`) or finer than
  the currency allows (`INVALID_AMOUNT`); a currency the source does not take
  (`CURRENCY_NOT_SUPPORTED_BY_PROVIDER`); a return or notification URL that is not absolute http(s)
  (`INVALID_URL`); a metadata key with the reserved `gcc_` prefix; a customer without a first name
  and a usable email or phone (`CUSTOMER_CONTACT_REQUIRED`); an idempotency key with surrounding
  spaces (Tap trims references).
- Refused at construction: a `defaultSourceId` that takes none of the configured `currencies`, STC
  Pay sources, and token or authorization sources.
- **Lifetime.** `expiresInMinutes` is clamped to 5–60, sent as `transaction.expiry` and recorded as
  `metadata.gcc_expiry_minutes`. `expiresAt` is `transaction.created` plus the shortest lifetime
  known (the one just sent, the recorded one, the response's `transaction.expiry`); Tap's 30-minute
  default applies only when none is known. An unreadable record or creation time gives no
  `expiresAt` and no page. The plugin keeps the earliest deadline any read reported, so editing
  the metadata never extends a link.
- **Payer page.** `checkoutUrl` is handed out only inside the lifetime, and only for `INITIATED`,
  for `IN_PROGRESS` on Fawry (`src_eg.fawry` or `payment_method: FAWRY`), and for `PENDING` on
  `src_card` or a card token (`tok_` with a card scheme or `MADA`). Other statuses get no page:
  their URL shows a result page at best.
- **Response checks.** The response must carry the request's `reference.idempotent`, amount and
  currency. A processing charge with no page is returned without `checkoutUrl`. A payable page whose
  `source.id` names another `src_` source than a narrower request asked for (a replay of an
  `src_all` charge for a mada-only request) is an identity error, not a rejection. A mada token
  answers an unrestricted or mada-only request; a card-scheme token answers an unrestricted or
  card-only one.
- The create response returns the charge as `order`, marked incomplete (`"scope"`) once it carries
  money, so the engine books a replayed charge's refunds in the write that binds the checkout.

### Checkout recovery

- `findCheckoutsByReference` reads `POST /v2/charges/list` and matches `reference.order` and, with a
  key, `reference.idempotent`. It returns every distinct match, each confirmed with `GET`: Tap
  deduplicates a key for 24 hours only, so a later replay can create a second charge.
- The period runs from an hour before `firstRequestedAt` to the earlier of an hour after Tap's
  24-hour replay window and an hour past now, and is at least two hours wide. Without a readable
  `firstRequestedAt` it is the 30 days ending an hour past now. A first request more than an hour
  ahead of this server makes the search incomplete before listing. If Tap refuses a future `to`, the
  search retries the first page with `to` clamped to now and reports the interval it could not search.
- The search reads every page of the period, up to 10 pages of 50; beyond that it throws an
  incomplete-search error, which the engine treats as unresolved, never as absent. Only charges
  match; a matching authorization or a row whose prefix and object disagree makes it incomplete. A
  charge of another merchant is skipped.
- The search does not check `source.id`. The engine derives the checkout key from the whole checkout
  input, so it cannot reach a narrower request on an older key; a direct server-client caller that
  reuses a key must check `source.id` itself.

### Refund requests

- `refund` sends `charge_id`, `amount`, `currency`, `reason` (249 characters at most),
  `reference.merchant` (50 at most), `reference.idempotent` (required: the command's key) and
  `post.url` when the engine passes `notificationUrl`. Without one it logs a warning: Tap never
  notifies that refund.
- The reply must have a well-formed `re_` ID and the right object, parent, amount, currency and key.
  A reply that fails is an identity error that is not a rejection, so the money stays reserved.
- An uncertain error runs the refund search below. Its answer, found or not, carries the order the
  search read, so the engine books siblings in the same write.

### Refund lookup

`findRefund` (and the recovery after an uncertain create) identifies a refund only by the request
key:

- It answers `found` only when one refund ID claims the key, the search could see every refund it
  needed (no scan gap), the request, the charge and the refund are in one currency, no copy of the
  refund contradicts it, the refund's own read in this pass states the key and agrees on ID, charge,
  currency and amount, and the order the search read books it at that amount, not disputed, under
  that key alone.
- It never answers `absent`: both indexes lag, so a miss proves nothing. Every other case is
  `inconclusive`, and the engine replays the same key inside Tap's 24-hour window, which returns the
  original refund or creates it once.
- The merchant reference never identifies a refund. A dashboard refund can reuse it.
- Two refund IDs whose credible copies state the key, or a copy of the charge that states the key
  but fails the credibility check and has not been read, leave the key without an owner. Discovery
  then withholds the key from every claimant and reports a gap, so no command completes from it.
- Every answer carries the order the search read, built by the same discovery as `fetchOrder` and
  marked `"scope"`. A lookup whose charge read is not captured while the list shows refunds rereads
  the charge once.
- A key that can never be confirmed costs one refund `GET` per lookup until the command settles or
  an operator resolves it.

### Refund discovery

`fetchOrder` reads the charge and `POST /v2/refunds/list` for it, up to 20 pages of 50, relying on
Tap's documented newest-first order.

- **Ordinary reads make no refund read.** A refund the charge embeds is booked as listed. Two partial
  refunds with distinct keys cost one charge `GET`, one list `POST` and no refund `GET`.
- **Several pages.** After a list of more than one page the first page is read again. It must match
  exactly: the same rows in the same order, the same count and the same raw `has_more`. New rows join
  the result and any change makes the read a gap.
- **States move forward.** A later copy that only moved forward (pending to `REFUNDED` or `FAILED`,
  same amount) stands. Any other change contests the refund: its own read settles it, and the read is
  a gap ("changed between reads").
- **Read budget.** At most 25 refund `GET`s per pass (`MAX_REFUND_READS`), and each refund is read at
  most once per pass. The reads rotate per charge on one warm provider instance (an in-memory cursor,
  1,000 charges remembered). No proof rests on the rotation: an unread row is a gap, or a `"limit"`
  for a known refund.
- **Known refunds the lists omit.** A refund the engine books (`ProviderContext.knownRefunds`) that
  neither the charge nor the list shows is read on its own. "Not found" means it does not exist and
  the read stays complete without it; any other failure is a gap; a budget that leaves it unread is a
  `"limit"`.
- **The summary is never money.** A refund summary above what the read identifies makes the read a
  gap (a `"limit"` for a read cut at the bound). A summary above the charge's own amount is ignored
  as corrupt.
- **Unreadable IDs.** A row or entry whose ID is not a well-formed refund ID is never booked, named or
  read. The largest credible success any copy of it claims counts once as unexplained money, and the
  read is a gap. A row of another merchant claims nothing.
- **The 1,000-refund bound.** A list cut at 20 pages is a `"limit"` once the first page reads back
  the same. When the settled refunds already reach the capture, the read is complete. Refunds older
  than the newest 1,000 are never booked from the list; `admin.verifyRefunds` books them by ID.
- **Incomplete kinds.** `"gap"`: money may be missing. `"scope"`: a lookup's order or a create
  response. `"limit"`: a documented work bound, which only an operator's audited lift accepts.
- **Request key attribution.** Each refund operation says how far its key is established
  (`requestKeyAttribution`). A key is `"confirmed"` only when the pass identifies the refund as the
  key's one owner, its own read in the pass states the key, and its booking is not disputed. Every
  other key is `"observed"`: a plain refresh, `fetchRefund`, a webhook's routing read, and the public
  mappers `fromTapRefund` and `fromTapCharge`. A key that any copy contradicts is withheld; the money
  stays booked once under the refund's own ID.
- `createdAt` is set from the refund's `created` only when every copy agrees, and it is
  informational.

### Listed refunds the charge does not embed

A listed row of this charge that the charge's entries do not carry, settled, pending or failed, is
booked without its own read only when the engine already books that ID in exactly the listed state
and amount. Otherwise only the refund's own read is booked. A read that fails, answers "not found"
(`1160`, `9997`) or answers for another refund, charge or merchant leaves the row out, and the read
is a gap naming it. A row the budget leaves unread is left out the same way.

A rewritten list can show a well-formed refund ID Tap does not have, and Tap's own `GET` of it
answers `1160` **(observed in the live harness)**. The rule above keeps such a row from being
booked. The engine side, a refund booked earlier that a later complete read does not show, is the
unshown-refund hold in [`../payments-design.md`](../payments-design.md).

### Copies that disagree on the final state

Tap's reads share no snapshot: the charge, each list page and each refund `GET` are separate moments.
When credible copies of one refund (an entry of any charge read in the pass, a list row or the first
page's second read, the refund's own read) show opposite final states, `REFUNDED` in one and `FAILED`
in another, no copy outranks another.

- When something identifies the refund (a credible charge entry, an earlier booking or its own read),
  it is booked once as `pending` with `disputed: true` at the largest success any copy shows. The
  money stays reserved, the key stays only where every copy that states one agrees, and the read is a
  gap. No read settles it, however complete: an operator decides it with `admin.resolveRefund`,
  naming the dispute's current `generation` (`openRefunds[].disputed.generation`).
- When nothing identifies it, nothing is booked under the ID. The largest success is held as
  unexplained money (`discrepancy.unexplained`) until an operator lifts it with
  `admin.resolveDiscrepancy`.
- A success that only an earlier charge read in the pass showed is held as unexplained money too. A
  larger success that only an earlier charge read showed makes the read a gap; the booking stays at
  what the latest copies show.

### Merchant ownership

With `TapOptions.merchantId` set, the adapter checks `merchant.id` (a string or a number; never
`reference.merchant`) everywhere a Tap object reports its account. Without it nothing is checked.

- **Refund reads.** `fetchRefund` refuses a refund of another merchant as an identity refusal
  (`PaymentProviderError.foreign`), so `admin.verifyRefunds` reports it `foreign`. A refund that
  states no merchant is proven through its parent charge; when that read fails, the refund is
  `unreadable`.
- **Order reads.** A charge of another merchant is an identity refusal. A charge that states no
  merchant is the order's own by its ID. A row or entry of the order's charge that reports another
  merchant is never booked on its own word: its own read refuses it, so it is left out and the read
  is a gap.
- **Recovery.** A refund search treats a keyed row or a read of another merchant as a gap. A checkout
  search skips another merchant's charge. A replayed create checks the charge and each embedded
  refund the same way.
- **Webhooks.** A delivery of another merchant keeps only its `id`, `object`, a refund's `charge_id`
  and `merchant: {id: "[another merchant]"}`, and maps to `updated` alone. Embedded refunds of
  another merchant are dropped.

### Webhook handling

- `verifyWebhook` checks the `hashstring` HMAC over the delivered body's own fields and the
  `live_mode`. The delivery ID is `tap:{object}:{id}:{status}:{created}`, built from signed fields.
- The inbox stores `provider.projectWebhookPayload(payload)`, which is also each event's `raw`: IDs,
  object, status, amounts, currency, references, the response code (never the message), the source
  ID (`src_…`, `auth_…` or `tok_[redacted]`), `transaction.expiry`, `metadata.gcc_expiry_minutes`,
  the refund summary's amounts, `merchant.id` and each embedded refund's own fields. It never keeps
  the customer, the card holder or free text. A value of the wrong shape is stored as
  `"[invalid id]"` behind its prefix, so the delivery is still recognised and refused. The plugin
  projects stored rows again on read. The exported `verifyTapWebhook(req, secretKey, merchantId)` and
  `toTapCanonicalEvents(delivery, merchantId)` apply the same projection.
- A refund delivery routes to the charge it names through `GET /v2/refunds/{id}`.
  `resolveWebhookTarget` returns that refund, and the engine books it even when its own charge read
  then fails; the delivery stays retryable.

### Scrubbing and diagnostics

- `sanitizeTapPayload` drops secrets, tokens, credential and card fields in any spelling, the 3DS
  cryptogram (`authentication_value`, `authentication_token`, `cavv`, `xid`, `cryptogram`) and every
  `url` or `*_url` field, and replaces URLs in other strings with `[redacted-url]`. It keeps IDs,
  `reference` identifiers and `gcc_*` metadata verbatim, because routing reads them.
- 3DS result fields (ECI, protocol version, transaction status, directory-server and ACS transaction
  IDs) are kept on purpose. They cannot authenticate another payment and they let support match a
  disputed charge with Tap and the issuer.
- An exception's body goes through `errors.diagnostic` (the `sanitizeTapPayload` rules, then
  `scrubDiagnosticDeep`), which also redacts URLs and credentials in references and metadata.
  `PaymentOrderState.raw` is a minimal copy: the charge's IDs, object, status, amount, currency and
  mode, and each embedded refund's ID, status, amount and currency.
- Every outward diagnostic (log lines, error messages, transport messages) redacts URLs,
  credentials, emails, GCC mobile numbers and IP addresses. A network failure gets a fixed message,
  and its `cause` keeps only the error name, a system code and a `timedOut` flag. A schema failure
  carries a `ProviderValidationError` with sanitized paths, never a `ZodError`. Messages never quote
  a caller's amount, metadata key or malformed ID.

---

## Merchant checklist

Things that trip up a Tap integration, with what the adapter does about each.

- **Keys.** Use the secret key (`sk_test_…` / `sk_live_…`). A publishable `pk_…` key is refused at
  startup, and Tap refuses it too (2106). The secret key also verifies webhooks. A delivery or API
  response whose `live_mode` contradicts the key's prefix is refused.
- **No dashboard webhook to set up.** Tap posts to the `post.url` sent with each charge and each
  refund. The adapter sets it from the engine's notification URL on every charge, and on refunds
  when the engine passes `notificationUrl`. A refund without one is never notified, and the
  adapter logs a warning. The plugin's endpoint is `<baseURL>/gcc-payments/webhooks/tap` (for
  example `https://shop.example/api/auth/gcc-payments/webhooks/tap`).
- **Keep the `hashstring` header.** Deliveries are verified by the HMAC in Tap's `hashstring`
  header. A proxy, CDN or WAF in front of the endpoint that strips or renames unknown headers makes
  every delivery fail verification, so allow it through unchanged. The body must also reach the
  plugin byte for byte.
- **No localhost webhooks.** Tap cannot post to `localhost`, `127.0.0.1` or `::1`; the adapter logs
  a warning. Use a public tunnel in development.
- **`tap_id` on the return URL is unsigned.** The plugin re-fetches the charge with the secret key
  and never trusts query parameters.
- **One `source.id` per charge.** A checkout can be limited to exactly one method; two or more
  `allowedMethods` are refused with `ALLOWED_METHODS_NOT_ENFORCEABLE`.
- **STC Pay needs a source phone** (1263) and has no hosted source, so it cannot be the only
  allowed method, and `defaultSourceId: "src_sa.stcpay"` (or `src_stcpay`) is refused when the
  provider is created.
- **`src_card` takes a co-branded mada card as Visa.** Use `src_sa.mada` (or `src_all`) when mada
  routing matters.
- **Local rails take one currency:** mada SAR, KNET KWD, Benefit BHD, QPay QAR, OmanNet OMR,
  Fawry (`src_eg.fawry`, only as `defaultSourceId`) EGP, and BenefitPay (`src_benefitpay`, only as
  `defaultSourceId`) BHD. Apple Pay takes AED, SAR, KWD, QAR, BHD, OMR and USD. Other pairs are
  refused before any request with `CURRENCY_NOT_SUPPORTED_BY_PROVIDER`. A `defaultSourceId` that
  takes none of the configured `currencies` (for example `src_kw.knet` with only SAR) is refused
  when the provider is created.
- **Scope `currencies` and `methods` to the live account.** By default the provider offers every
  currency and method Tap supports, but a live merchant has only what Tap activated. Set
  `currencies` and `methods` to that list, so a checkout Tap would refuse (1119) or show an empty
  page for is refused locally instead.
- **`src_bh.benefit` is BENEFIT, not BenefitPay.** The adapter's `benefit` method uses the BENEFIT
  debit-card redirect (BHD only). BenefitPay, the wallet and QR app, has its own source,
  `src_benefitpay`, and accepts BHD only. No `allowedMethods` value selects it, but you can set
  `defaultSourceId: "src_benefitpay"` on a provider whose `currencies` include BHD. It also appears
  on a `src_all` page when Tap enables it. Its payments read as `benefit`. Ask Tap to enable
  BenefitPay on the account first.
- **Apple Pay does not work inside iframes or popups**, and the domain must be registered with Tap.
- **Customer:** a first name plus an email or an E.164 phone (1130 / 1139). Invalid contacts are
  dropped with a warning when the other one is usable.
- **Customers without a name or contact.** Tap refuses a charge without them, with
  `CUSTOMER_CONTACT_REQUIRED` before any request. If your users can sign up without a name or
  email, set the plugin's `mapUserToCustomer` to supply them, for example from your own profile
  table.
- **Limits:** order reference 99 characters, merchant refund reference 50 (51 fails with an opaque
  9999), statement descriptor 59, refund reason 249. Metadata keys must be under 250 characters and
  values under 1,000 (1127 / 1128). Metadata keys starting with `gcc_` are reserved for the plugin
  and refused before dispatch. The hosted page lifetime is clamped to 5–60 minutes. Names and
  descriptions are truncated to Tap's limits.
- **Minimum amounts.** The adapter uses Tap's documented minimum of 0.100 in the charge currency
  (10 minor units for 2-decimal currencies, 100 for KWD, BHD, OMR and JOD). The sandbox accepted
  0.01, but whether an acquirer settles that is not known.
- **Amounts are never rounded.** An amount finer than Tap's precision for the request is refused
  locally (§2). A JOD refund takes two decimals.
- **`urls.cancel` is unused.** Tap sends a payer who closes the page to `redirect.url` as well; the
  engine's return route tells the outcomes apart by re-reading the charge.
- **Unpaid charges cannot be cancelled.** An `INITIATED` charge only expires.
- **Captured charges cannot be voided.** Void exists only for authorizations, which the provider
  does not create. Refund a captured charge instead. A charge that reads `VOID` is a failed charge
  (Tap lists it among failed payments) and is reported as declined.
- **Some methods refuse refunds.** Refund response 503 means the method cannot be refunded and 504
  that it cannot be refunded partially. Both map to `REFUND_NOT_SUPPORTED_FOR_METHOD`.
- **Refund response 502 means insufficient balance.** Tap pays refunds from your Tap balance, so a
  live refund fails with 502 when the balance cannot cover it. The refund reads `failed` and the
  engine releases the reserved amount. Top up or wait for settlement, then refund again.
- **Several entities on one key.** Pass `merchantId` so charges land on the right entity. With it,
  the adapter also checks ownership: another merchant's charge or refund is never booked, refund
  reads refuse it (`verifyRefunds` reports it `foreign`), and a row of your charge that reports
  another merchant makes the read a gap. A key shared by several sub-merchants should always set it.
  See [Merchant ownership](#merchant-ownership).
- **Activation.** 1119 "currency not supported" means the currency is not enabled on the merchant.
  A charge `DECLINED` at create with response code 515 usually means the method is not enabled
  for it, as KNET is on the shared sandbox merchant. Ask Tap to activate both before launch.
- **Refunds may stay `PENDING` or `ACCEPTED`** in live mode (wallet balance, Refund Logic V2).
  Refund Logic V2 (`ACCEPTED` → `REFUNDED` or `REJECTED`) is switched on per merchant by Tap, not
  by you. The adapter reads both status sets, so ask Tap whether it is on only to know what the
  dashboard will show.
- **Run the sweeper on a schedule.** Call `await auth.api.gccPaymentsReconcilePending({ body: {} })`
  from a server-side cron job every few minutes. It is a server-only action, not an HTTP route.
  Tap does not guarantee an expiry webhook for an abandoned page, and pending refunds settle later.
  A refund whose outcome is uncertain is re-sent by the sweeper with the same
  `reference.idempotent` inside Tap's 24-hour replay window, which returns the original refund if
  there is one and creates it exactly once otherwise. After the window an admin action settles the
  stuck refund command, so check for those in your admin tooling. The re-send runs only after a
  complete read verified the balance: a read cut at the 1,000-refund bound, or one with a gap, leaves
  the command for an operator.
- **More than 1,000 refunds on one charge.** The adapter reads the newest 1,000. Such an order stays
  due for discovery (backing off to every 6 hours), a block on it can be lifted only by an operator
  (`admin.resolveDiscrepancy`, audited as `partialRead`), and older refunds than the newest 1,000 are
  never booked from the list: book them by ID with `admin.verifyRefunds`. See
  [Refund discovery](#refund-discovery).
- **Rows the charge does not embed.** A listed refund the charge does not embed, settled, pending or
  failed, is booked without its own read only when the engine already books that ID in exactly the
  listed state and amount; otherwise only its own read is booked, and until that read answers the row
  is left out and the read is a gap. The charge's refund summary never identifies a refund: it only
  detects missing money. Tap's charges embed their refunds, so ordinary reads make no refund read. An
  `incomplete` reason naming an ID "left out" means the refund is not identified yet (nothing is
  booked under it); a refund booked `disputed: true` is identified, and only its amount is in
  question. See [Listed refunds the charge does not embed](#listed-refunds-the-charge-does-not-embed)
  and [Copies that disagree on the final state](#copies-that-disagree-on-the-final-state).
- **More than 25 known refunds the lists omit.** Each order read reads at most 25 of them on their
  own and reports the rest as a `"limit"`; on one warm provider instance with budget to spare the
  reads rotate, so every one is read again within a few passes (a restart, another instance or a
  budget spent elsewhere delays that). `admin.verifyRefunds` books any of them at once.
- **1202, 1151, 2101, 9999 and 1225.** 1202 "Duplicate Request", 1151 "Gateway timed out", 2101
  "server unavailable" and 9999 "Internal server error" arrive as HTTP 400 but prove nothing: the
  adapter looks for the refund and otherwise keeps the money reserved; retry the same command
  later. 1225 is a rate limit sent as HTTP 400 after about 15 refund calls; it is reported as
  rate-limited, never as a refusal. Each code counts wherever it sits in the `errors` array.
- **Payer links live 30 minutes by default.** The plugin hands out Tap's page only while the charge
  is `INITIATED` (or `IN_PROGRESS` for a Fawry charge, or `PENDING` for a card charge) and inside its
  lifetime: the shortest of
  `expiresInMinutes` (clamped to 5-60 and recorded on the charge as `metadata.gcc_expiry_minutes`),
  the recorded value and Tap's `transaction.expiry`, or Tap's 30-minute default when none of them
  is known. The order keeps the earliest deadline any read reported, so editing a charge's metadata
  in Tap's dashboard never extends a link. A charge that is `TIMEDOUT` or `UNKNOWN` is reported as
  pending until Tap settles it.
- **Empty lists are errors.** Tap answers an empty refund, charge or authorize list with HTTP 400
  and code 1251, 1249 or 1250. The adapter reads them as empty lists only when the envelope carries
  nothing else; your own scripts against the API should do the same.
- **Test cards pick the outcome by expiry date.** Mastercard `5123450000000008` with `01/39`
  approves and with `02/37` fails (`FAILED`/408).
- **Shared sandbox.** Merchant 599424 is used by every developer: lists are full of other people's
  charges, and its country (SA) makes KNET decline at creation. Ask Tap for your own sandbox
  account before building anything that lists charges or refunds.
