# Tap Payments provider research

Research notes for building a Tap Payments adapter in `better-auth-gcc-payments`. The adapter will follow the provider shape in `better-auth-bnpl/src/core/provider.ts`.

- **Researched:** 2026-12-02
- **Sources:** official Tap docs only:
  - `https://developers.tap.company/llms.txt` (full index) and `https://developers.tap.company/reference/llms.txt` (API reference part). There is no `llms-full.txt` and no public `openapi.json`, but every reference page served as `.md` embeds an OpenAPI 3.1 fragment for its endpoint. I parsed those for field names, types and required flags.
  - Some pages are linked from other pages but missing from `llms.txt`: Retrieve a Charge (`/reference/retrieve-a-charges`), Redirect (`/docs/redirect`), Test Keys (`/docs/testing-keys`), Errors (`/docs/errors`), Payment Agreement (`/reference/payment-agreement`), Merchant Initiated Transaction (`/docs/merchant-initiated-transaction`), Saved Cards (`/docs/saved-cards`). Several of them come back only as HTML.
- **Sandbox checks** (shared public test merchant `599424`, run on 2026-12-02): one 1 SAR `src_all` charge paid end to end through the hosted page with a 3DS test card, one charge left `INITIATED`, a few validation-error calls, and read-only list calls. Refund calls were **not** run: the local tool policy blocked them, so the refund shapes below come from the docs plus read-only listings of existing refunds. I could not capture a real webhook delivery either. Other merchants' data seen in listings was reduced to field names, types and status counts.
- **Conventions:** "**(observed)**" means I saw it in the sandbox. "**(inferred)**" marks a conclusion I drew rather than read. "**Not documented**" means I looked and found nothing. Everything else comes from the docs.

---

## 1. Basics

### Base URL and transport

- One base URL for test and live: `https://api.tap.company/v2`. The secret key decides the mode, and every object carries `live_mode: true|false`. There is no separate sandbox host for the API.
- JSON in and out. The docs never show form-encoded bodies.
- Optional request header `lang_code: en|ar` sets the language of the hosted and redirect pages.
- Hosted pages and 3DS run on other hosts: `https://checkout.tap.company/?mode=page&...&token=<jwt>` (observed). The docs examples show an older host, `checkout.payments.tap.company`. Sandbox 3DS goes through `acceptance.sandbox.tap.company` (observed). Treat `transaction.url` as opaque.
- A few non-core endpoints are on `/v3` (lead, connect) and `/v4` (destination), all on the same host. None of them are needed for v1.

### Authentication

- `Authorization: Bearer sk_test_...` or `Bearer sk_live_...`, sent on every server call.
- Publishable keys (`pk_test_` / `pk_live_`) are only for the client SDKs (Card SDK, Apple Pay SDK). Sending a publishable key to a server endpoint returns error `2106` ("Please use the secret key, the public key given").
- Invalid key: HTTP 401, `{"errors":[{"code":"2104","description":"Invalid API Key"}]}` **(observed)**.
- Keys are in the dashboard (`os.tap.company` → Accounts → Operators → MERCHANT). Mobile SDK test keys are issued per bundle ID / package name by Tap support. That doesn't matter for a server-only adapter.
- An RSA "encryption key" exists only for the PCI flow, where the merchant encrypts raw card data. It isn't needed for hosted checkout.

### Test vs live

- Shared public test credentials (a secret key, a publishable key and merchant ID `599424`) are published on `/docs/testing-keys`. Tap recommends each merchant use their own test keys.
- The shared sandbox merchant is very busy: about 10,000 charges in 30 days **(observed)**. List results will contain other integrators' data, so tests must filter by their own IDs.
- In test mode no card is charged, but "all other operations will be treated as if in live mode".

### Merchant, lead, destination, platform

- **Merchant ID** (`merchant.id` in requests): the account the funds settle to. It's optional in requests; the docs examples send `""`, and the key's default merchant is used. The Authorize guide says "pass the correct Merchant ID related to each country" for businesses with entities in several countries. In responses, `merchant` is `{country, currency, id}`.
- **Lead / Business / Merchant / Connect APIs**: platform onboarding. A platform creates a "lead" for a new seller and converts it into an account via a connect URL. Not needed for v1.
- **Destinations**: marketplace split payments. Pass `destinations.destination: [{id, amount, currency}]` on a charge. The listed amounts go to sub-merchants and the remainder stays with the main account. Refunds accept the same object. Not needed for v1.
- **Platform**: `platform.id` (and `payment_provider.technology.id`) tag a charge with the platform the merchant operates under. These look like partner-program fields **(inferred)**.

### Rate limits

- **Not documented.** The HTTP code table lists `429 Too Many Requests: Too many requests hit the API quickly. We recommend an exponential backoff of your requests.`
- No rate-limit headers in responses **(observed)**: the response headers were only standard Express and security headers.
- The docs site (not the API) returned 429 when I fetched about 12 pages in parallel.

### Idempotency

- Send `reference.idempotent` (a string) on **Create Charge, Create Authorize and Create Refund**. If the same string arrives again within **24 hours**, Tap returns the original response and creates nothing new. While the original `transaction.url` is still valid, replays send the customer back to the same 3DS or hosted page.
- **(observed)** A replay with the same `idempotent` but a *different amount* (2 instead of 1 SAR) returned the original 1 SAR charge, same ID, with no error. Tap doesn't compare request bodies, so the adapter must make sure the key really identifies one checkout (e.g. `checkoutId`).
- Use one value per order or checkout attempt. Tap's own example uses the order number.

### Pagination and listing

- Lists are `POST .../list` with a JSON body, not `GET` with query params: `/v2/charges/list`, `/v2/authorize/list`, `/v2/refunds/list`, `/v2/invoices/list`, `/v2/customers/list/`.
- Cursor pagination: `limit` (default 25, max 50; more than 50 gives error `1162`) and `starting_after: <last object id>`. The response is `{object:"list", live_mode, count, total_count, has_more, charges|authorizes|refunds:[...]}`. `total_count` is **(observed)**; the docs show only `count` and `has_more`. Paging with `starting_after` gave 200 unique items over 4 pages **(observed)**.
- `period.date.{from,to}` is a Unix timestamp in **milliseconds** for charges and authorizes. The refunds docs say **seconds**, but sending seconds returned `1251 "Refunds not found"`, and milliseconds worked **(observed)**. **Use milliseconds everywhere.**
- **An empty list is an error, not `[]`** **(observed 2026-12-03)**. `POST /v2/refunds/list` for a charge with no refunds, and `POST /v2/charges/list` with no match, answer **HTTP 400** with `{"errors":[{"code":"1251","description":"Refunds not found"}],"http_code":"404"}` (charges: `1249 "Charges not found"`; authorizes: `1250 "Authorizes not found"`). A `starting_after` cursor past the last refund gets 1251 too. The client returns an empty, complete list for these codes.
- The date range must be ≤ 31 days. Longer ranges fail with `400 {"errors":[{"code":"1174","description":"Date range should be less than or equal to 31 days"}],"http_code":"400"}` **(observed)**.
- A `to` in the future is accepted: `POST /v2/charges/list` with a 30-day period ending one hour and one day ahead answered an ordinary list **(observed 2026-12-03, shared sandbox key)**. The adapter's search periods rely on it for their clock-skew allowance (see review round 6).
- A list answer must carry its row array. Tap reports "no rows" as an error (1249–1251), so a 200 without `charges`, `refunds` or `authorizes` is malformed and fails its schema; it is never read as an empty page.
- Charge list filters: `status`, `charges: [ids]`, `customers`, `sources`, `payment_methods`, `reference.order: [..]`, `reference.transaction: [..]`, `currency`, `email`, `mobile`, `metadata`, `order: chronological|reverse_chronological`, `period.type: CHARGE|POST|SETTLED|PAID_OUT`, and `payouts`.
- **Do not trust list status.** See Gotchas: `/charges/list` still reported `INITIATED` for a charge that `GET` reported as `CAPTURED` **(observed)**.

### Error format

- Errors always come as an array:

  ```json
  {"errors":[{"code":"1139","description":"Customer phone number or email address is required"}],"reference_id":"TS06A3720261847Ja2c0212847"}
  ```

  `reference_id` and `http_code` (a string) sometimes appear next to `errors` **(observed)**. `code` is a **string**. The adapter classifies every entry, not only the first: one uncertain code anywhere (1151, 2101, 9999, 1202, 1225) makes the whole error uncertain and becomes `providerCode` (review round 6).
- The docs say every success is HTTP 200, and the documented HTTP codes are 400, 401, 402, 403, 404, 409, 429 and 5xx.
- A declined *payment* is not an HTTP error. It's an HTTP 200 charge with `status: DECLINED` and a `response.code` (see §4).
- **(observed)** `GET /v2/charges/chg_doesnotexist` returns **HTTP 400** `{"code":"9997","description":"Provided id is invalid"}`, not 404 / `1144` as the table suggests. Handle 400 + `9997` as not found.
- Validation errors seen: missing redirect → 400 `1110` "Redirect url is missing". Missing email and phone → 400 `1139` **(observed)**.

Error codes most relevant to the adapter (the full table has about 100 codes):

| Code | Meaning |
|---|---|
| 1104–1107 | customer id missing / invalid / not found / mismatched |
| 1108 | save card feature not enabled |
| 1109 | non-3DS transactions not allowed |
| 1110 / 1111 | redirect URL missing / invalid |
| 1112–1115 | authorize id missing / invalid / wrong status / not found |
| 1117 / 1118 / 1119 | amount invalid / currency invalid / currency not supported |
| 1120 | statement descriptor invalid or ≥ 60 chars |
| 1121 | description ≥ 1000 chars |
| 1122 / 1123 | `reference.order` / `reference.transaction` ≥ 100 chars |
| 1124–1126 | source id missing / invalid / already used |
| 1127 / 1128 | metadata key ≥ 250 chars / value ≥ 1000 chars |
| 1129–1139 | customer field validation (1139 = phone or email required) |
| 1142–1144 | charge id missing / invalid / not found |
| 1149 | currency doesn't match the existing (authorized) currency |
| 1150 | capture amount exceeds the outstanding authorized amount |
| 1151 | gateway timed out. Uncertain: the request may have applied (see review round 5) |
| 1156 / 1157 | refund reason missing / ≥ 250 chars |
| 1158–1161 | refund id missing / invalid / not found / amount exceeds |
| 1162 | list `limit` > 50 |
| 1174 | list date range > 31 days **(observed, not in the table)** |
| 1216 | agreement id missing (merchant-initiated charge) |
| 1249 | charges not found: an empty charge list, HTTP 400 **(observed, not in the table)** |
| 1250 | authorizes not found: an empty authorize list, HTTP 400 **(observed 2026-12-03, not in the table)** |
| 1251 | refunds not found: an empty refund list, HTTP 400 **(observed, not in the table)** |
| 2100–2108 | malformed JSON, server unavailable (2101, uncertain: see review round 5), bad or missing API key, publishable key used |
| 9997 | provided id is invalid **(observed, not in the table)** |
| 9998 / 9999 | invalid currency or amount / internal error |

---

## 2. Amounts and currencies

- Amounts are **decimal major units** (JSON numbers), not minor units: `"amount": 10.5` means 10.50. The response echoes a number (`1`, `1.0`, `1.000` all appear), so don't parse its formatting.
- Decimal places. The charge, refund and webhook docs disagree for JOD, so the table keeps them apart
  (round 28, adapter important 4):

  | Currency | Charge `amount` (ISO 4217) | Refund `amount` | Webhook `hashstring` |
  |---|---|---|---|
  | SAR, AED, QAR, USD, EUR, GBP, EGP | 2 | 2 | 2 |
  | KWD, BHD, OMR | 3 | 3 | 3 |
  | JOD | 3 | **2** | 3 |

  - Create a Charge (https://developers.tap.company/reference/create-a-charge) takes the amount "in
    ISO standard decimal places", so a JOD charge keeps its three decimals.
  - Create a Refund (https://developers.tap.company/reference/create-a-refund) says: "For currencies
    BHD, KWD, and OMR, amount should be specified with up to 3 decimal places. For others, amount
    should be specified with up to 2 decimal places." JOD is not in that list, so a JOD refund takes
    two decimals. The adapter refuses a JOD refund finer than that (for example 1.001) locally with
    `INVALID_AMOUNT` before any request (`TAP_REFUND_DECIMALS`, `assertTapRequestPrecision`); it
    never rounds the amount. Not verified live: no JOD merchant was available.
  - The webhook signing example (https://developers.tap.company/docs/webhook) formats JOD with three
    decimals ("JOD - 3.000"), which is what `hashstring` uses.

- **(observed)** Sending more decimals than the currency allows doesn't fail. KWD `0.1234` was stored as `0.123` without an error. Refuse excess decimals locally before sending (never round): the plugin's entry points and the exported `TapClient`'s charge, authorize, capture and refund request validators all reject an amount finer than the precision above with no request sent (round 29), so the amount Tap stores is always the one we booked. A direct `TapClient` caller can check an amount first with `tapChargeRequestDecimals(currency)` and `tapRefundRequestDecimals(currency)`, both exported from `better-auth-gcc-payments/tap` (round 30).
- Minimums: the Create Charge schema says "The minimum amount is $0.100 for any charge currency", which is ambiguous. The Authorize guide suggests 1 SAR, 0.100 KWD and 0.100 BHD as small verification amounts. A 1 SAR charge worked **(observed)**. A firm per-currency minimum table is **not documented**.
- Currency is ISO-4217 uppercase. Whether a currency is accepted depends on the merchant's setup (`1119` currency not supported). The shared sandbox merchant reports `merchant.country: "SA"`, `merchant.currency: "KWD"` **(observed)**. The hosted page can show "available in another currency" (multi-currency display) **(observed)**.
- Apple Pay is limited to AED, SAR, KWD, QAR, BHD, OMR and USD, per the Apple Pay Web docs (developers.tap.company/docs/apple-pay-web). That page returned 404 on 2026-12-03, so recheck the list when Tap republishes it.
- The adapter can map from minor units with `amount / 10^decimals`, then format with exactly `decimals` places. Use the same formatting for the webhook hash.

---

## 3. Hosted checkout options

| Option | What it is | Fit for v1 |
|---|---|---|
| **Charges API with `source.id: "src_all"`** (or `src_card`, etc.) | Server creates a charge and gets back `transaction.url`, a Tap-hosted page. The customer pays and returns to `redirect.url?tap_id=chg_...` | **Recommended.** A server-side checkout session in one call, with a charge ID to look up later. |
| Authorize API with `src_all` / `src_card` | Same hosted page, but funds are only authorized; capture or void later | For `separateAuthorise`. Cards only. |
| Invoices API (`mode: "PAY"`) | Payment-link / invoice object with its own URL, due date, expiry, SMS/email dispatch, items | Possible, but heavier: it requires `order.items`, `due` and `expiry`, and dispatches notifications by default. Better for pay-by-link than checkout. |
| Checkout SDK / Card SDK | Client-side UI that returns a token or charge ID | Not a server-created hosted checkout. |

There is no separate "Tap Checkout session" or "Payment Links" REST API in the docs. Charges with `src_all` is the hosted checkout. The mobile "Checkout SDK" pages are SDK-only.

### 3.1 Charges + `src_all` (recommended)

`POST /v2/charges`

Request fields (* = required in the schema):

| Field | Notes |
|---|---|
| `amount`* | decimal major units |
| `currency`* | ISO code |
| `customer`* | either `{id: "cus_..."}` or `{first_name*, middle_name?, last_name?, email?, phone?: {country_code, number}}`. Email or phone is required (`1139`); email alone works **(observed)**. The schema marks `email` as required too, but the error says phone *or* email. |
| `source`* | `{id: "src_all"}`. Other values below |
| `redirect`* | `{url}`. Missing gives `1110` **(observed)** |
| `post` | `{url}`, the webhook target for this charge (§6). Strongly recommended |
| `reference` | `{transaction, order, idempotent}`. `transaction` and `order` are merchant strings, < 100 chars each |
| `metadata` | flat key/value object. Key < 250 chars, value < 1000 chars. The docs use `udf1..udfN` but any key works. A limit on the number of keys is **not documented** |
| `description` | < 1000 chars |
| `statement_descriptor` | < 60 chars |
| `threeDSecure` | default true. Leave true for customer checkouts |
| `customer_initiated` | default true |
| `save_card` | default false. Needs the feature enabled on the account and, per the schema, a customer phone number |
| `receipt` | `{email, sms}`. **"This feature is no longer supported"** per the schema. Responses still echo it |
| `transaction.expiry` | `{period, type:"MINUTE"}`. Default 30, allowed 5–60 |
| `merchant` | `{id}`, optional |
| `order` | `{id}`, a Tap order object ID (rarely needed) |
| `destinations`, `payment_agreement`, `platform`, `payment_provider` | marketplace / recurring / partner fields |

`source.id` values for hosted pages and redirects:

| Source | Shows |
|---|---|
| `src_all` | every method enabled on the merchant (sandbox: card, Google Pay, Apple Pay, Tabby, Tamara **(observed)**) |
| `src_card` | cards only: Visa, Mastercard, Amex, mada |
| `src_sa.mada` | mada |
| `src_kw.knet` | KNET (direct link to the KNET page) |
| `src_bh.benefit` | BENEFIT (Bahrain debit-card switch) |
| `src_benefitpay` | BenefitPay (QR code or the BenefitPay app; Tap always returns a `transaction.url`; BHD only) |
| `src_qa.qpay` | NAPS/QPay |
| `src_omannet` (also written `src_om.omannet` on the Redirect page) | OmanNet |
| `src_eg.fawry` | Fawry (cash at store; the charge goes `IN_PROGRESS`) |
| `src_sa.stcpay` | STC Pay |
| `src_apple_pay`, `src_google_pay`, `src_samsung_pay` | wallets |
| `src_tabby.installement` (sic) | Tabby |
| `tok_...` | a token from the Card SDK, Apple Pay, or a saved card |
| `auth_...` | captures an existing authorization |

Create response **(observed, trimmed)**:

```json
{
  "id": "chg_TS06A1420261847Hc450212429",
  "object": "charge",
  "live_mode": false,
  "customer_initiated": true,
  "api_version": "V2",
  "method": "CREATE",
  "status": "INITIATED",
  "amount": 1,
  "currency": "SAR",
  "threeDSecure": true,
  "card_threeDSecure": true,
  "save_card": false,
  "product": "GOSELL",
  "description": "adapter research",
  "metadata": { "udf1": "research" },
  "order": {},
  "transaction": {
    "timezone": "UTC+03:00",
    "created": "1796237234429",
    "url": "https://checkout.tap.company/?mode=page&themeMode=&language=en&token=eyJ...",
    "expiry": { "period": 30, "type": "MINUTE" },
    "asynchronous": false,
    "amount": 1,
    "currency": "SAR",
    "date": { "created": 1796237234429, "transaction": 1796237234429 }
  },
  "reference": { "transaction": "txn_research_1", "order": "ord_research_1", "idempotent": "research-idem-20261202-1" },
  "response": { "code": "100", "message": "Initiated" },
  "customer": { "first_name": "Test", "last_name": "User", "email": "test@example.com" },
  "merchant": { "country": "SA", "currency": "KWD", "id": "599424" },
  "source": { "object": "source", "id": "src_all", "type": "", "payment_type": "", "channel": "", "on_file": false, "payment_method": "" },
  "redirect": { "status": "PENDING", "url": "https://example.com/return" },
  "post": { "status": "PENDING", "url": "https://example.com/tap-webhook" },
  "activities": [ { "id": "activity_...", "object": "activity", "created": 1796237234429, "status": "INITIATED", "currency": "SAR", "amount": 1, "remarks": "charge - created", "txn_id": "chg_..." } ],
  "auto_reversed": false,
  "intent": { "id": "intent_..." },
  "initiator": "CUSTOMER"
}
```

Return to the merchant **(observed)**: after 3DS, the browser went through `acceptance.sandbox.tap.company/gosell/v2/payment/response.aspx?...&tap_id=chg_...` and landed on

```
https://example.com/return?tap_id=chg_TS06A1420261847Hc450212429&data=D6D8A8A5...(long hex)
```

- `tap_id` is the charge ID (or `auth_...` for authorizes). The docs say only that you "receive `tap_id`". The `data` param is **not documented**: an opaque hex blob, probably encrypted **(inferred)**. Ignore it.
- `tap_id` is not signed. On return, always `GET /v2/charges/{tap_id}` with the secret key, and check that the ID belongs to the checkout you started. Tap's best-practices page says the same ("use Retrieve a Charge at the point of redirection").
- Existing query params on `redirect.url`: whether Tap appends `?tap_id` correctly when the URL already has a query string is **not documented**. Test it, or keep the return URL free of query params and encode state in the path.

### 3.2 Invoices (alternative)

`POST /v2/invoices`. Required: `due` and `expiry` (the schema says "seconds since epoch" but the defaults are 13-digit milliseconds, so test), `customer` (ID or details), and `order: {amount, currency, items:[{amount, currency, quantity, name...}]}`. Optional: `mode: INVOICE|PAY|INVOICEPAY`, `notifications: {channels:["SMS","EMAIL"], dispatch: true}` (dispatch is **on by default**), `payment_methods` (e.g. `["VISA","MASTERCARD","MADA","APPLE_PAY"]`), `currencies`, `post.url`, `redirect.url`, `reference: {invoice, order}`, `retry_for_captured`, and `metadata`.

Other endpoints: `GET /v2/invoices/{id}`, `PUT /v2/invoices/{id}`, `DELETE /v2/invoices/{id}` (cancel), `POST /v2/invoices/list`. Statuses seen in examples: `CREATED`, `DELIVERED`, `CANCELLED`, `ERROR`. A paid status is not shown in the examples; presumably `PAID` **(inferred)**. Invoice webhooks use a different hash formula (§6).

---

## 4. The charge object

Fields that matter for the adapter (create example above, captured example below):

| Field | Meaning |
|---|---|
| `id` | `chg_...`. Authorizations are `auth_...`, refunds `re_...`, customers `cus_...`, cards `card_...`, tokens `tok_...` |
| `status` | see below |
| `amount`, `currency` | requested amount. Partial refunds don't change it |
| `response.code` / `.message` | Tap's result code (table below). Use this for the failure reason |
| `acquirer.response`, `gateway.response` | raw acquirer and gateway codes. Informational |
| `reference.transaction`, `reference.order`, `reference.idempotent` | merchant references, echoed back |
| `reference.payment` | Tap payment reference (numeric string). **Used in the webhook hash** |
| `reference.gateway` | gateway reference, e.g. `"123456789"` or `"mada_pg<uuid>"`. **Used in the webhook hash**. Can be missing; then use `""` |
| `reference.track`, `reference.acquirer` | tracking / acquirer RRN |
| `transaction.url` | hosted / 3DS page. Only while `INITIATED` |
| `transaction.created` | **string** of ms since epoch. **Used in the webhook hash** |
| `transaction.date.{created,completed,transaction,posted}` | numeric ms timestamps |
| `transaction.expiry` | hosted-page expiry |
| `transaction.authorization_id` | issuer auth code, after success |
| `customer` | echoes the customer. `customer.id` (`cus_...`) appears once the charge succeeds **(observed)** |
| `card` | `{first_six, first_eight, last_four, scheme, brand, name, expiry:{month,year}}` after card payment, plus `card.id` when saved |
| `source` | after payment becomes `{object:"token", id:"tok_...", type:"CARD_NOT_PRESENT", payment_type:"DEBIT"\|"CREDIT", payment_method:"MASTERCARD"\|"MADA"\|"APPLE_PAY"\|..., channel:"INTERNET", on_file}` |
| `redirect.status`, `post.status`, `post.attempt` | `PENDING` / `SUCCESS` / `ERROR` delivery state of the redirect and the webhook |
| `security.threeDSecure`, `authentication` | 3DS details (`status: "AUTHENTICATED"`, ECI, version `3DS2`, provider `MPGS` in sandbox) |
| `activities[]` | event log: `{status, amount, currency, created, remarks:"charge - created"\|"charge - captured"}` |
| `auto_reversed` | whether Tap auto-reversed the charge |
| `payment_agreement` | present when a card was saved or an agreement was used (§7) |
| `metadata`, `description` | echoed back |
| `receipt` | `{id, email, sms}`. The receipt feature itself is "no longer supported" |
| `initiator`, `intent`, `protect`, `card_security`, `device` | newer fields **(observed)**, undocumented. `protect.status: "SCREENED"` looks like fraud screening **(inferred)** |

Captured charge **(observed, trimmed)**:

```json
{
  "id": "chg_TS06A1420261847Hc450212429",
  "method": "GET",
  "status": "CAPTURED",
  "amount": 1,
  "currency": "SAR",
  "order": { "id": "ord_1Nte6261848CyOH2Vy12A997" },
  "transaction": {
    "authorization_id": "225794",
    "created": "1796237234430",
    "date": { "created": 1796237234430, "completed": 1796237448082, "transaction": 1796237234430 }
  },
  "reference": {
    "track": "tck_...", "payment": "14022618471245292510",
    "transaction": "txn_research_1", "order": "ord_research_1", "idempotent": "research-idem-20261202-1",
    "acquirer": "633618225794", "gateway": "123456789"
  },
  "response": { "code": "000", "message": "Captured" },
  "card": { "first_six": "512345", "first_eight": "51234500", "scheme": "MASTERCARD", "brand": "MASTERCARD", "last_four": "0008", "name": "TEST USER", "expiry": { "month": "01", "year": "39" } },
  "customer": { "id": "cus_...", "first_name": "Test", "last_name": "User", "email": "test@example.com" },
  "source": { "object": "token", "type": "CARD_NOT_PRESENT", "payment_type": "DEBIT", "payment_method": "MASTERCARD", "channel": "INTERNET", "id": "tok_...", "on_file": false },
  "redirect": { "status": "SUCCESS", "url": "https://example.com/return" },
  "post": { "status": "PENDING", "url": "https://example.com/tap-webhook" },
  "authentication": { "version": "3DS2", "status": "AUTHENTICATED", "provider": "MPGS" }
}
```

Note: `transaction.created` was `...429` in the create response and `...430` on every later GET **(observed)**. See Gotchas.

### Statuses

Charges: `INITIATED, IN_PROGRESS, ABANDONED, CANCELLED, FAILED, DECLINED, RESTRICTED, CAPTURED, VOID, TIMEDOUT, UNKNOWN`. Authorizes add `AUTHORIZED`.

| Status | Meaning | Final? | Canonical mapping (suggested) |
|---|---|---|---|
| `INITIATED` | created; customer must open `transaction.url` | no | pending |
| `IN_PROGRESS` | async methods (Fawry: waiting for cash payment). Also a list filter value | no | pending |
| `AUTHORIZED` | (authorize objects) funds held | no | authorized |
| `CAPTURED` | paid | yes | paid / captured |
| `ABANDONED` | customer never finished, or the hosted page expired (code 301). The most common non-success status in the sandbox **(observed)** | yes | failed / expired |
| `CANCELLED` | customer cancelled on the page / at the method (302) | yes | canceled |
| `FAILED` | Tap-side or validation failure (401–408) | yes | failed |
| `DECLINED` | issuer, 3DS or Tap decline (501–516) | yes | failed (declined) |
| `RESTRICTED` | blocked by limits or risk (701–704) | yes | failed |
| `VOID` | on an authorization: the hold was released (601). On a charge: listed among failed payments, with no charge response code | yes | authorization → voided; charge → declined, no void (review round 7) |
| `TIMEDOUT` | gateway timeout (801) | treat as **not final**: re-check with GET (inferred) | pending → re-poll |
| `UNKNOWN` | unknown outcome (901) | treat as **not final**: re-check (inferred) | pending → re-poll |

The docs say only that everything other than `INITIATED`/`CAPTURED` means "Payment failed". Treating `TIMEDOUT`/`UNKNOWN` as possibly recoverable is my caution **(inferred)**. Refunds of these aren't possible anyway.

Sandbox mix over 200 recent charges **(observed)**: CAPTURED/000, ABANDONED/301, DECLINED/515 (Declined, Tap), DECLINED/516 (Authentication Failed), DECLINED/512, CANCELLED/302, RESTRICTED/701, INITIATED/100.

### Charge / authorize response codes

| Code | Message |
|---|---|
| 000 | Captured |
| 001 | Authorized (authorize only) |
| 100 | Initiated |
| 301 / 302 / 303 / 304 | Abandoned / Canceled / Deferred / Expired |
| 401–408 | Failed (invalid parameter, duplicate, locked, invalid card no, invalid expiry, expired card, unspecified) |
| 501–516 | Declined (CVV, 3DS incorrect, not enrolled, insufficient funds, txn type not supported, issuer variants, not authenticated, acquirer error, risk check, Tap, authentication failed) |
| 601 | Void (authorize only) |
| 701–704 | Restricted (retry limit, bank, Tap) |
| 801 | Timed out |
| 901 | Unknown |

### Customer requirements

- Inline customer: `first_name` is required (`1130`). `email` **or** `phone` is required (`1139`). Email alone works **(observed)**.
- `phone.country_code` without `+` (e.g. `966`), and `phone.number` without the country code. The schema types them as integers but examples send strings. Both appear to work **(inferred from examples)**.
- Name fields < 150 chars each.
- If `customer.id` isn't sent, Tap creates a customer on success and returns `customer.id`. Store it if we later want saved cards.
- Customers API: `POST /v2/customers` (first_name*, email or phone, plus currency, description, metadata), `GET /v2/customers/{id}`, `PUT /v2/customers/{id}`, `POST /v2/customers/list/`.

---

## 5. Operations

| Operation | Endpoint | Notes |
|---|---|---|
| Create charge | `POST /v2/charges` | §3.1 |
| Retrieve charge | `GET /v2/charges/{charge_id}` | Authoritative status. The docs' curl sends `--data '{}'` on a GET; no body is needed **(observed)** |
| Update charge | `PUT /v2/charges/{charge_id}` | only `description` and `metadata` |
| List charges | `POST /v2/charges/list` | §1 pagination. Status can be stale |
| Download charges | `POST /v2/charges/download` | CSV export, reporting only |
| Create authorize | `POST /v2/authorize` | same body as a charge, plus `auto` |
| Retrieve authorize | `GET /v2/authorize/{authorize_id}` | |
| Update authorize | `PUT /v2/authorize/{authorize_id}` | description, metadata, receipt |
| Void authorize | `POST /v2/authorize/{authorize_id}/void` | returns the authorize with `status: VOID`, code 601 |
| List authorizes | `POST /v2/authorize/list` | |
| Capture | `POST /v2/charges` with `source.id = "auth_..."` | see below |
| Create refund | `POST /v2/refunds` | |
| Retrieve refund | `GET /v2/refunds/{refund_id}` | |
| Update refund | `PUT /v2/refunds/{refund_id}` | metadata only |
| List refunds | `POST /v2/refunds/list` | filter by `charges: [chg_...]` or `refunds: [re_...]` |

There is **no endpoint to cancel or expire an `INITIATED` charge**. It times out on its own after `transaction.expiry` (5–60 min). What status an expired hosted charge ends in is likely `ABANDONED` (code 301 "Abandoned", 304 "Expired") **(inferred)**.

### Authorize, capture and void

- Authorize works **only with credit cards** (Authorize overview). Debit cards like mada can't be authorized and need direct charges **(inferred from "only with Credit Cards")**. The Get Started page also warns that not all methods support authorize.
- `source.id` can be `tok_...`, `src_card` or `src_all` (hosted page). The Get Started page uses `src_cards`; the reference uses `src_card`. Use `src_card`.
- `auto: {type: "VOID"|"CAPTURE", time: <hours>}` automatically voids or captures after 1–168 hours. One schema note says Visa/Mastercard tokens can go up to 720 hours; the client follows the authorization guide and refuses anything outside 1–168 before dispatch (review round 8). `auto` only applies when `source.id` is a token, not `src_all`/`src_card`. Responses show `auto.status: PENDING|SCHEDULED` **(observed in listings)**.
- Authorization validity, per the docs: Visa/MC up to 30 days, mada and Amex 14 days, others 7 days.
- **Capture:** `POST /v2/charges` with `source.id: "auth_..."`, the same currency (`1149` if different), `amount ≤ authorized amount`, `customer.id`, and `threeDSecure`/`customer_initiated` not set to false. The response comes back immediately with no redirect. The capture creates a **new `chg_` object**; the authorize moves to `CAPTURED`.
- Partial capture: allowed (amount "less than or equal to the originally authorized amount"). **Multiple** partial captures are **not documented**. Error `1150` "Capture amount exceeds with the outstanding authorized amount" hints that Tap tracks an outstanding balance. Assume a single capture until tested **(inferred)**.
- Void: `POST /v2/authorize/{id}/void`, no body.

### Refunds

Request (`POST /v2/refunds`):

| Field | Notes |
|---|---|
| `charge_id`* | the `chg_` ID. For an authorize-then-capture flow, the **capture charge's** ID **(inferred)** |
| `amount`* | decimal major units. 3 decimals for KWD/BHD/OMR, 2 for others. The schema says `integer`, which is wrong; examples use decimals |
| `currency`* | must match the charge |
| `reason`* | free text < 250 chars. The schema suggests `duplicate`, `fraudulent` or `requested_by_customer`; examples also send free text ("The product is out of stock") |
| `reference.merchant` | our refund reference |
| `reference.idempotent` | 24h dedupe |
| `post.url` | refund webhook |
| `metadata`, `description` | |
| `destinations` | marketplace reversal |

- **Full refund** once per charge. **Multiple partial refunds** are allowed up to the charge total (`1161` if exceeded).
- Refunds come out of the merchant's Tap wallet balance ("matured funds ready for settlement"). If the balance is short, the refund stays **`PENDING`**. Tap then retries and sends it to the bank, and the status becomes `REFUNDED` **(docs)**. The adapter must handle a refund that is not final in the create response.
- Refund statuses: `PENDING`, `IN_PROGRESS` (code 200), `REFUNDED`, `DECLINED`, `FAILED`, `RESTRICTED`, `CANCELLED` (code 301), `TIMED_OUT` (note the underscore, unlike the charge status `TIMEDOUT`), `UNKNOWN`. "Refund Logic V2" (beta, enabled per merchant by Tap support) uses `ACCEPTED` (code 101, Tap is handling it) → `REFUNDED`, or `REJECTED`. Completion sends a webhook to `post.url`.
- Refund response codes: 000 Refunded, 100 Pending, 200 In Progress, 301 Canceled, 401–403 Failed, 501 Declined, 502 Insufficient Balance, 503 Refund not Supported, 504 Partial Refund not Supported, 601–602 Restricted, 701 Timed Out, 801 Unknown. Code 504 means **some methods don't support partial refunds**, so the adapter must handle it.
- Refund object (docs example plus listing shape **(observed)**): `{id:"re_...", object:"refund", amount, currency, charge_id, created:"<ms string>", date:"<ms string>", status, reason, reference:{id, gateway, payment, acquirer, merchant, idempotent}, response:{code,message}, acquirer, gateway, transaction:{amount, currency, date:{created, completed, posted, transaction}}, post:{status,url}, summary:{charge_amount, refund_amount, refunded_count, remaing_amount (sic), remaing_percentage}, net:{amount, currency, base:{amount,currency,fee}}, wallet, merchant, metadata, charge:{...full charge...}}`. `summary` gives the running refunded total, which is useful for reconciliation. All 50 recent sandbox refunds were `REFUNDED`/000 **(observed)**.

---

## 6. Webhooks

### Registration

- **Per request only**: `post.url` on each charge, authorize, refund or invoice. Tap POSTs the full object as raw JSON to that URL.
- A dashboard-level webhook for payments is **not documented**. The only account-level webhook in the docs is for payouts (`/reference/webhook-api`).
- The URL must be publicly reachable: "The post data cannot be posted to local host". Use a tunnel for local development.
- The response object shows delivery state as `post.status` (`PENDING` → `SUCCESS`/`ERROR`) and `post.attempt` (an integer).

### Payload

- Body: the same JSON as `GET /v2/charges/{id}` (or authorize / refund / invoice), with `Content-Type: application/json` and `User-Agent: Tap-Webhooks/1.0`.
- There is no event envelope or event type. Branch on `object` (`charge` | `authorize` | `refund` | `invoice`) and `status`.
- Headers in the docs examples: `hashstring: <hex>` on all of them, and an extra `hash: <hex>` on the charge example. `hash` is undocumented; ignore it.
- Events: Tap sends one when the payment completes, and the docs mention "when a customer views a bill, when a recurring payment occurred". Whether a webhook fires for `ABANDONED`/expired charges is **not documented**. The fallback is polling `GET` on return or by a scheduled sweep **(inferred)**.

### `hashstring` verification (exact recipe)

1. Read the raw body and parse JSON.
2. Pick the fields:

   | Var | Charge / Authorize | Refund | Invoice |
   |---|---|---|---|
   | `id` | `id` | `id` | `id` |
   | `amount` | `amount`, **formatted to the currency's decimals** | same | same |
   | `currency` | `currency` | `currency` | `currency` |
   | `gateway_reference` | `reference.gateway` (`""` if missing) | `reference.gateway` | — |
   | `payment_reference` | `reference.payment` | `reference.payment` | — |
   | `updated` | — | — | `updated` |
   | `status` | `status` | `status` | `status` |
   | `created` | `transaction.created` | `created` (the PHP comment says `refund.created`) | `created` |

3. Concatenate **with literal prefixes and no separators**:
   - Charge / authorize / void / refund:
     `"x_id"+id + "x_amount"+amount + "x_currency"+currency + "x_gateway_reference"+gateway_reference + "x_payment_reference"+payment_reference + "x_status"+status + "x_created"+created`
   - Invoice:
     `"x_id"+id + "x_amount"+amount + "x_currency"+currency + "x_updated"+updated + "x_status"+status + "x_created"+created`
4. `HMAC-SHA256(key = secret API key (sk_test_/sk_live_), message = that string)`, lowercase hex.
5. Compare with the `hashstring` header. Use a constant-time comparison (Tap's PHP uses `==`).

Amount formatting: 2 decimals for SAR, AED, QAR, USD, EUR, GBP, EGP; 3 for KWD, BHD, OMR, JOD. A body amount of `1` in SAR hashes as `"1.00"`; `1` in KWD as `"1.000"`. Tap stresses this "needs to be an additional step after receiving the webhook response."

Worked example, using our observed captured charge as if it were a webhook body (key = the shared test secret):

```
x_idchg_TS06A1420261847Hc450212429x_amount1.00x_currencySARx_gateway_reference123456789x_payment_reference14022618471245292510x_statusCAPTUREDx_created1796237234430
```

TypeScript sketch:

```ts
const DECIMALS: Record<string, number> = { KWD: 3, BHD: 3, OMR: 3, JOD: 3 }; // default 2
function tapHashString(o: any): string {
  const dp = DECIMALS[o.currency] ?? 2;
  const amount = Number(o.amount).toFixed(dp);
  if (o.object === "invoice") {
    return `x_id${o.id}x_amount${amount}x_currency${o.currency}x_updated${o.updated}x_status${o.status}x_created${o.created}`;
  }
  const created = o.object === "refund" ? o.created : o.transaction?.created;
  return `x_id${o.id}x_amount${amount}x_currency${o.currency}x_gateway_reference${o.reference?.gateway ?? ""}x_payment_reference${o.reference?.payment ?? ""}x_status${o.status}x_created${created}`;
}
// expected = hmacSha256Hex(secretKey, tapHashString(body)); timingSafeEqual(expected, header "hashstring")
```

Verification status:
- I tried to reproduce the `hashstring` values in the docs' charge and authorize examples with the shared test key, with amount variants `1`, `1.0`, `1.00`, `1.000`, as HMAC and as plain SHA-256. **None matched.** Those examples were probably signed with another merchant's key **(inferred)**, so they can't serve as test vectors.
- I couldn't capture a real delivery (no public receiver in this session), so the recipe above is **from the docs, not verified live**.
- The refund formula uses `refund.created`. The refund object also has `transaction.date.created`; which one Tap actually signs is unverified.
- **Must test before shipping:** deliver one charge webhook and one refund webhook to a tunnel and check the hash. Until then, a safe fallback is to treat the webhook as a trigger only and re-fetch the object with `GET` before acting **(recommended)**.

### Retries and dedupe

- Retry policy (count, backoff, which HTTP codes count as success) is **not documented**. `post.attempt` exists, which suggests retries **(inferred)**. Answer quickly with 2xx.
- Dedupe key: `${object}:${id}:${status}` **(inferred)**. A charge sends at most one final-status webhook per status change. For refunds, `re_` ID + status. **Superseded:** the adapter uses `tap:{object}:{id}:{status}:{created}`, built from signed fields only (see "More sandbox findings").
- Webhooks can arrive before or after the browser return. Both paths must be idempotent and should converge on `GET`.

---

## 7. Customers, saved cards, tokens and recurring billing (for later)

- **Subscriptions API is deprecated**: "no longer supported for new integrations … due to regulatory updates impacting recurring payment flows". It had `sub_` objects with `term.interval` DAILY…YEARLY and trials. Don't build on it.
- **Recommended path, "Recurring Payments" / Merchant Initiated Transactions:**
  1. Ask Tap to enable **Save Card** (live non-3DS MIT also needs enabling by the account manager).
  2. First payment is customer-initiated with 3DS: a charge or authorize with `save_card: true`, `threeDSecure: true`, `customer_initiated: true`, and ideally an existing `customer.id`. The `src_all`/`src_card` hosted page also has a "Save card for later" toggle **(observed)**. The response gives `card.id`, `customer.id` and `payment_agreement.id` (`payment_agreement_...`, `type: "UNSCHEDULED"`, `contract: {id: card_..., type: "SAVED_CARD"}`).
  3. Store `customer.id`, `card.id` and `payment_agreement.id`.
  4. For each renewal: `POST /v2/tokens` with `{saved_card: {card_id, customer_id}, client_ip}` → `tok_...`. Tokens are **single-use and expire after 5 minutes**.
  5. `POST /v2/charges` with `source.id: tok_...`, `customer.id`, `customer_initiated: false`, `threeDSecure: false`, `payment_agreement.id`, and `save_card: false`. Without the agreement ID you get `1216` "Agreement id is missing". Liability shifts to the merchant for MIT.
  - Verify-only flow: `POST /v2/card/verify/` saves and validates a card without charging it. Or authorize a small amount and void it.
- Contract types (Payment Agreement doc): Card (any use), Subscription (fixed), Installment (fixed), Milestone (variable), Order (variable, charge per dispatch). How to create non-card contracts via API is on a "Creating Payment Agreement" page I couldn't find in `llms.txt`. **Not researched.**
- Saved-card scenario matrix (Save Card Use Cases doc): subsequent CIT without 3DS sets `source.on_file: true` + `payment_agreement.id` + `threeDSecure: false`. mada typically requires 3DS for CIT.
- Card endpoints: `GET /v2/card/{customer_id}` (lists the 10 most recent cards), `GET /v2/card/{customer_id}/{card_id}`, `DELETE /v2/card/{customer_id}/{card_id}`. The card object has `{id, customer, brand, scheme, funding, fingerprint, name, exp_month, exp_year, first_six, last_four}`.
- Other tokens: `POST /v2/tokens` with raw card (PCI only), encrypted card (PCI), Apple Pay / Samsung Pay payload, or a network token. `GET /v2/tokens/{id}`.
- Migrating saved cards from other providers (e.g. Stripe) is supported through Tap support.

---

## 8. Sandbox testing

### Cards (`/reference/testing-cards`)

| Brand | Number | 3DS enrolled |
|---|---|---|
| Mastercard | 5123450000000008 | Yes (used successfully **(observed)**) |
| Mastercard | 5111111111111118 | No |
| Visa | 4508750015741019 | Yes |
| Visa | 4012000033330026 | No |
| Visa | 4440000009900010 / 4440000042200014 / 4440000042200022 | Yes |
| Amex | 345678901234564 | Yes |
| Amex | 371449635398431 | No |
| mada | 4464040000000007 | Yes |
| mada | 5588480000000003 | No |
| OmanNet | 4837915060379278 | Yes |

**The expiry date picks the outcome** (Visa/MC/Amex):

| Expiry | Result |
|---|---|
| 01/39 | APPROVED |
| 05/22 | DECLINED |
| 04/27 | EXPIRED_CARD |
| 08/28 | TIMED_OUT |
| 01/37 | ACQUIRER_SYSTEM_ERROR |
| 02/37 | UNSPECIFIED_FAILURE |
| 05/37 | UNKNOWN |
| 07/30 | APPROVED (OmanNet) |

CVV: `100` match, `101` not processed, `102` no match (Amex: `1000`/`1010`/`1020`). OmanNet CVV `844`, OTP `9999`.

Local methods:

| Method | Number | Expiry | PIN/CVV | Result |
|---|---|---|---|---|
| KNET (pick "KNET Test Card [KNET1]" in the bank list) | 8888880000000001 | 09/30 | 1234 | CAPTURED |
| KNET | 8888880000000002 | 09/30 | 1234 | CAPTURED |
| KNET | 8888880000000001 | 05/21 | 1234 | NOT CAPTURED |
| Benefit | 4600410123456789 | 12/27 | 1234 | CAPTURED |
| Benefit | 7777770123456789 | 12/27 | 1234 | NOT CAPTURED |
| Benefit | 1111110123456789 | 12/27 | 1234 | DECLINED |
| NAPS/QPay | 4215375500883243 | 12/26 | 944, OTP 1234 | CAPTURED |
| NAPS/QPay | 4712580028965277 | 12/26 | 878, OTP 1234 | CAPTURED |
| NAPS/QPay | 5318012475972742 | 10/26 | 944, OTP 1234 | CAPTURED |
| Jaywan (UAE) | 6690109000011016 / …1008 | 01/39 | 100 | CAPTURED |
| Jaywan | 6690109000011032 / …1057 | 01/39 | 100 | DECLINED |

Some published expiries (KNET 09/30, Benefit 12/27, QPay 12/26 and 10/26) are near or past today's date (2026-12-02). Expect these rows to change; check the page again before relying on them.

STC Pay test phones (country code 966): `548220713`, `550955806`, `554748162`, `554774102`. The OTP is not documented.

### 3DS flow (observed)

The hosted page (`src_all`) shows wallet buttons and a card form (number, MM/YY, CVV, cardholder name ≥ 3 chars, "Save card for later" toggle). After you press Pay, an **"ACS Emulator for 3DS V2"** opens inside the page, with an "Authentication Result" dropdown (default "(Y) Authentication/Account verification successful") and a Submit button. Other dropdown values probably simulate failed or rejected authentication (N/R/U) **(inferred)**, which gives a way to test `DECLINED`/516. After Submit: Tap's response page, then `redirect.url?tap_id=...&data=...`. The whole flow took about 3 minutes with automation.

### Simulating outcomes

- Decline / expired / timeout / unknown: use the expiry table.
- Abandoned: create a charge and never open the URL, or close the page. It should go `ABANDONED` after the expiry; use `transaction.expiry.period: 5` to speed this up **(inferred)**.
- Cancelled: the ✕ on the hosted page (code 302) **(inferred)**.
- Apple Pay: it appears automatically on the Tap hosted page when Tap has enabled it. It doesn't work inside iframes or popups, and the merchant domain must be registered for SDK use. Sandbox Apple Pay testing is **not documented**. Google Pay, Tabby and Tamara also appeared on the sandbox hosted page **(observed)**.

---

## 9. Gotchas

1. **`/v2/charges/list` returned a stale status.** Minutes after the charge was `CAPTURED` per `GET`, the list still said `INITIATED`/100 **(observed)**. Use `GET /v2/charges/{id}` for truth. Use lists only to discover IDs.
2. **List date units are inconsistent in the docs.** Refunds are documented as seconds but only milliseconds work **(observed)**. Lists are capped at 31 days (`1174`).
3. **Unknown ID → HTTP 400 `9997`**, not 404 **(observed)**.
4. **Idempotency ignores the body.** A replay with a different amount silently returns the first charge **(observed)**.
5. **Extra decimals are silently rounded** (KWD 0.1234 → 0.123) **(observed)**. Refuse them locally before sending, never round: rounding would turn a refused input into a payment of another amount. The adapter and the exported `TapClient` both reject an amount finer than Tap's precision for that request (charges at the currency's ISO decimals, refunds at three decimals for BHD, KWD and OMR and two for every other currency) before any request.
6. **`transaction.created` changed by 1 ms** between the create response and later GETs **(observed)**. Always hash the webhook body's own values, never values stored at create time.
7. **The hash needs re-formatted amounts** (2 or 3 decimals by currency), and an empty string when `reference.gateway` is missing.
8. **No cancel for an `INITIATED` charge.** It only expires. Void exists only for authorizations.
9. **Capture creates a new `chg_` ID.** Refunds then target that charge **(inferred)**, so store both `auth_` and `chg_`.
10. **Authorize only works with credit cards.** mada (debit) and most local methods can't use authorize/capture.
11. **Refunds can stay `PENDING`** when the merchant wallet lacks matured funds, and some methods refuse partial refunds (refund code 504).
12. **`receipt` is deprecated**, yet still echoed. Don't promise Tap emails.
13. **`tap_id` on return is unsigned.** Re-fetch, and check the ID matches the checkout.
14. **Shared sandbox noise.** Merchant `599424` is used by everyone. Lists are full of other people's data, so filter by our own IDs and references.
15. **Schema types are unreliable.** Refund `amount` is typed `integer`, phone fields `integer`, invoice `due` documented in seconds with ms defaults. Rely on examples and tests.
16. The docs' webhook example `hashstring` values aren't reproducible with the public key, so don't use them as unit-test vectors.
17. `src_omannet` vs `src_om.omannet`, and `src_card` vs `src_cards`: different pages use different spellings. Prefer the Charges reference values (`src_card`, `src_omannet`) and test them.

---

## 10. Open questions

1. Does the documented `hashstring` recipe match real deliveries for charges **and refunds** (refund `created` vs `transaction.date.created`)? Needs one real delivery to a tunnel.
2. Webhook retry policy: how many attempts, what backoff, which HTTP codes count as success. Does a webhook fire for `ABANDONED`/expired charges?
3. Are multiple partial captures of one authorization supported?
4. Which methods refuse partial refunds (code 504)? Probably some local schemes **(inferred)**.
5. Exact per-currency minimum amounts.
6. How Tap appends `tap_id` when `redirect.url` already has a query string.
7. What the `data` query param on return contains, and whether it's verifiable.
8. Can the status of an `INITIATED` charge be expired or cancelled on demand? (No endpoint found.)
9. Is Refund Logic V2 (`ACCEPTED`/`REJECTED`) enabled on the merchants we'll serve? The adapter should handle both sets of statuses either way.
10. How does `/charges/list` status get refreshed, and does the lag affect reconciliation jobs?

---

## 11. Adapter mapping

`providerOrderId` = the Tap `chg_...` ID (or `auth_...` when using authorize). Store `reference.transaction` = our checkout ID, `reference.order` = our order ID, and `reference.idempotent` = the plugin-derived request key for the checkout (one provider checkout per order reference).

| Interface method | Tap implementation |
|---|---|
| `createCheckout(input)` | `POST /v2/charges` with `source.id: "src_all"` (or a configured method list via `src_card`, `src_sa.mada`, ...), `amount` (major units, exact at the currency's decimals; finer amounts are refused, never rounded), `currency`, `customer` (first_name + email or phone, or `id`), `redirect.url` (our return route), `post.url` (our webhook route), `reference.{transaction,order,idempotent}`, `metadata` (checkout ID etc.), `transaction.expiry`. Return `transaction.url` as the redirect URL and `id` as `providerOrderId`. For manual capture, use `POST /v2/authorize` with `src_card` instead. |
| `fetchOrder(id)` | `GET /v2/charges/{id}` (or `/v2/authorize/{id}` when `id` starts with `auth_`). Map `status` with the §4 table. Amounts come from `amount`. Refunded totals come from `POST /v2/refunds/list {charges:[id]}` and summing, or from the latest refund's `summary.refund_amount`. Treat 400 `9997` as not found. |
| `capture(id, args)` | Authorize flow only: `POST /v2/charges` with `source.id: id` (`auth_...`), `amount ≤ authorized`, same currency, `customer.id`, `reference.idempotent`. Returns a new `chg_` ID; record it as the operation reference. For plain charges, `CAPTURED` is already final, so capture is a no-op. |
| `refund(id, args)` | `POST /v2/refunds` with `charge_id` (the capture `chg_` for the authorize flow), `amount`, `currency`, `reason`, `reference.merchant` = our refund ID, `reference.idempotent`, `post.url`. `REFUNDED` = done; `PENDING`/`IN_PROGRESS`/`ACCEPTED` = pending (wait for webhook or poll `GET /v2/refunds/{id}`); `DECLINED`/`FAILED`/`RESTRICTED`/`REJECTED`/`CANCELLED` = failed. |
| `cancel(id)` | `AUTHORIZED` authorize: `POST /v2/authorize/{id}/void`. Captured charge: not supported natively; callers should refund instead. `INITIATED` charge: no endpoint, so return "unsupported" and let it expire. |
| `verifyWebhook(req)` | Parse `rawBody`, compute the `hashstring` HMAC (§6) with the secret key, timing-safe compare to the `hashstring` header. Also check `live_mode` matches the configured key. Until the recipe is verified live, optionally re-fetch with `GET` and trust the fetched object. |
| `toCanonicalEvent(payload)` | Switch on `payload.object`: `charge` → paid / failed / canceled / pending by status; `authorize` → authorized / voided / captured; `refund` → refund succeeded / failed / pending; `invoice` → ignore in v1. Use `reference.transaction` or `metadata` to find our checkout. |
| `webhookDedupKey(event)` | ~~`${object}:${id}:${status}`~~ superseded: `tap:{object}:{id}:{status}:{created}` from signed fields |
| `preCheck(input)` | No Tap endpoint. Local validation only: currency is in the supported set, amount > 0 and no finer than the currency's decimals (refused, never rounded), and customer has email or phone. |
| `authorize?(id)` | Not needed: authorization happens on the hosted page. Fetch via `GET /v2/authorize/{id}`. |
| `voidCheckout?` | Not supported for charges. For authorize-flow checkouts, same as `cancel` once `AUTHORIZED`. |
| `closePayment?` | Not supported. |

### Capability flags

| Flag | Value | Why |
|---|---|---|
| `preCheck` | `false` | no eligibility or pre-check API |
| `separateAuthorise` | `true` | Authorize API + capture via Charges, credit cards only. Expose per method; `false` if v1 sticks to direct charges |
| `voidCheckout` | `false` | no way to cancel an `INITIATED` charge |
| `closePayment` | `false` | no close endpoint |
| `partialCapture` | `true` | capture amount ≤ authorized |
| `partialRefund` | `true` | multiple partial refunds up to the total (some methods may refuse with refund code 504) |
| `multipleCaptures` | `false` | not documented. Revisit after testing |
| `disputes` | `false` | only a CSV dispute download API, no webhooks or objects |
| `captureRequiresShipping` | `false` / omit | no shipping fields on capture |
| `partialCancel` | `false` / omit | void is all-or-nothing |
| `cancelClosesPayment` | `true` for the authorize flow (void ends the authorization) | |
| `operationReferences` | `true` | refunds carry `reference.merchant` and charges carry `reference.transaction`/`order`, all echoed back |

Supported currencies for the GCC package: SAR, AED, KWD, BHD, QAR, OMR (plus USD), subject to merchant setup. Countries: SA, AE, KW, BH, QA, OM (Tap also serves EG and JO).

## Sandbox-verified findings (2026-12-02, real webhook deliveries through a cloudflared tunnel)

- **Hosted card flow works headlessly.** `src_all` hosted page → card `5123450000000008`, `01/39`, CVV `100`, holder name (min. 3 chars) → "ACS Emulator for 3DS V2" (in a nested iframe) → redirect to `redirect.url?tap_id=chg_…`. In this run the return URL carried only `tap_id`.
- **Charge webhook `hashstring` recipe confirmed** on a real `CAPTURED` delivery: HMAC-SHA256 (hex) with the secret key over
  `x_id{id}x_amount{amount, 2 or 3 decimals}x_currency{currency}x_gateway_reference{reference.gateway}x_payment_reference{reference.payment}x_status{status}x_created{transaction.created}`.
- **Refund webhook `hashstring`** uses the same recipe, with `x_created` taken from the refund's **top-level `created`** (refunds have no `transaction.created`). This settles open question 6.
- Webhook headers include `hashstring`, `idempotency-key`, `x-event-id`, `x-event-version`, `x-schema-version`, `x-trace-id`, `x-processor-name`. ~~Use `x-event-id` (or `idempotency-key`) as the dedupe key.~~ **Superseded:** both headers are unreliable (see below). Dedupe uses `tap:{object}:{id}:{status}:{created}`.
- **Refunds:** `POST /v2/refunds` returned `REFUNDED` straight away in the sandbox (no `PENDING`). **Multiple partial refunds are allowed** (0.5 then 0.3 on a 2 SAR charge). But a second refund of the **same amount** on the same charge is rejected with `1202 "Duplicate Request. Please try again later."`, even with a different `reference.merchant` and more than 70 seconds later. **Superseded:** later runs refunded the same amount sequentially and concurrently, so 1202 is a transient conflict, not a rule (see below and "Review round 1").
- After refunds the charge status stays `CAPTURED`; refunds appear under `charge.refunds.refund[]` (`id`, `amount`, `status`, `created`).

## More sandbox findings (2026-12-02, from building the adapter)

- **`x-event-id` equals the object ID and is not always sent.** Refund webhooks carry neither it
  nor `idempotency-key`. One ABANDONED event arrived twice from two notifiers with different
  bodies and headers but the same `hashstring`, and only one copy had `x-event-id`. So the adapter's
  `deliveryId` is always `tap:{object}:{id}:{status}:{created}`, built from signed fields.
- Tap appends `&tap_id=` correctly to a `redirect.url` that already has a query string.
- An idempotent create replay returns the charge's **current** state (e.g. CAPTURED, no
  `transaction.url`, with refunds), not the original response. A refund replay returns the original
  refund.
- Same-amount repeat refunds succeeded in later runs, sequential and concurrent, so error 1202
  ("Duplicate Request. Please try again later.") reads more like an in-flight conflict than a rule.
  It was seen once (see above). The adapter searches the charge's refunds for our idempotency key
  or merchant reference: a match is returned, and otherwise 1202 stays a non-rejected error so the
  money stays reserved (it no longer reports `REFUND_DUPLICATE_AMOUNT`). **Superseded in round 8:**
  only the idempotency key matches.
- `reference.merchant` longer than 50 characters fails with a generic 400 `9999` (51 fails; up to
  about 49 works). Keep merchant refund references to 50 characters or fewer.
- Rate limiting is HTTP 400 with code `1225`, after about 15 refunds on one charge in a few minutes.
- Refunding an unpaid charge: 400 `1143`. `src_sa.stcpay` needs a source phone (1263); `src_stcpay`
  and `src_om.omannet` give 1125.
- `src_card` shows Visa, Mastercard and Amex only and takes a co-branded mada card as Visa. All 11
  core currencies are accepted at create. KNET is DECLINED at create time in the sandbox.
- A newly created charge can be missing from `/v2/charges/list` (even filtered by its own ID) for
  more than 10 seconds (1249), so list-based recovery is unsafe; replay the create with the same
  `reference.idempotent` instead.

## Review round 1 (2026-12-02, sandbox checks)

Read-only checks against our own fixture charge `chg_TS03A4120261937Bm420212603`, plus one new
KNET charge. Other merchants' data on the shared account was not recorded.

- **`POST /v2/refunds/list` filtered by charge works without `period`.** `{ charges: [id], limit }`
  returned only that charge's five refunds, newest first, as full refund objects with
  `charge_id`, `reference.idempotent`, `reference.merchant` and `live_mode`. `has_more` plus
  `starting_after` (the last refund ID) pages correctly (`limit: 2` gave 2 + 2 + 1). With `period`,
  dates are milliseconds. The adapter uses this list to discover refunds the charge object does not
  embed, then re-reads each new one with `GET /v2/refunds/:id`.
- **`POST /v2/charges/list` items carry `reference.order` and `reference.idempotent`.** There is no
  server-side reference filter: `reference: { order }` is refused (3000 "Invalid JSON format") and
  `references` is ignored. Filtering by charge ID (`charges: [id]`) works. The shared sandbox has
  more than 250 charges in 30 days, so a search by order reference alone cannot finish in five
  pages; a search with the attempt's `reference.idempotent` found our charge on the first page. Since
  review round 5 every search reads all pages of its 30-day period, up to ten, and fails as
  incomplete beyond that, so it reports every charge with the same key.
- **A charge declined at creation echoes `reference.idempotent`** when one is sent (`src_kw.knet`,
  KWD, merchant country SA: DECLINED, `method: CREATE`, with a response-page URL). Replaying the
  same key with another amount returned the same charge with `method: GET`, the original amount,
  and **no `transaction.url`**. The adapter therefore requires our key on every create response.
- **`live_mode: false`** on every test-key response checked: charge, refund, and both list
  envelopes.
- `GET /v2/refunds/:unknown` answers HTTP 400 with `9997`, like charges.
- Not re-checked live: 1225 (needs about 15 refund calls on a charge with balance left, and no
  captured charge with balance was available). Its HTTP 400 + `1225` shape is from the earlier run.

## Review round 2 (2026-12-03, sandbox checks and adapter decisions)

Live checks used our own new charges only (`tests/live/tap.live.test.ts`).

- **Empty lists.** Confirmed the 1251 and 1249 shapes above on a fresh unpaid charge and on an
  unknown charge ID. Before the fix, `findRefund` stayed `inconclusive` forever on a charge with
  no refunds, `fetchOrder` logged a false discovery warning, and `findCheckoutsByReference` threw
  on an account with no charges in the window.
- **KNET declined at create** still comes back `DECLINED` with response code 515 on the shared SA
  merchant, and a replay with the same key returns the same charge. Neither carries a payable page.

Adapter decisions:

- **A refund list miss is never proof of absence.** A refund Tap had already created was missing
  from both the refund list and the charge's embedded `refunds.refund[]`, and the engine then
  released the reservation. So `findRefund` returns `found` or `inconclusive`, never `absent`,
  even after a complete search or a 1251 empty list. The `inconclusive` reason says the list may
  lag. The engine settles such a request by replaying the same `reference.idempotent` inside
  Tap's 24-hour window: Tap returns the original refund if there is one and creates it once if not.
- **Our idempotency key is the identity.** A refund that recorded another `reference.idempotent`
  is never this request's, even when its `reference.merchant` matches. Tap trims references, so
  refund `r1` and a later request with merchant reference ` r1 ` collide. The merchant reference
  decides only for a refund that recorded no key (**superseded in round 8:** it never decides).
  Untrimmed idempotency keys are refused locally,
  because Tap would echo them trimmed and the response check could never pass.
- **Refund search uses the list's own references.** Listed refunds are full objects, so the list
  names the match directly and one `GET /v2/refunds/:id` confirms it. Embedded refunds the list
  does not show yet are read one by one, at most 25. **Superseded in round 5:** every embedded
  refund the list does not show is read, whatever its amount and whatever the list matched, and a
  search that cannot examine every candidate is `inconclusive`.
- **Refund discovery pages through the whole list**, up to 20 pages of 50 (1,000 refunds). Settled
  list objects are used as they are; only `PENDING`, `ACCEPTED`, `IN_PROGRESS` and unknown ones are
  re-read, at most 25, and a failed re-read keeps the listed copy, which stays reserved. Past the
  bound `fetchOrder` logs a warning and counts only the newest 1,000. (The original note also claimed
  that no real charge comes close to 1,000 refunds. **Superseded in round 18:** Tap documents a page
  limit of 50 and no lifetime distribution, so that claim has no basis; see *Review round 18* and the
  checklist's 1,000-refund entry.) **Superseded in round 15:** listed rows are used as they are, settled or not (a pending one stays
  reserved), and a list cut at the bound is a `"limit"` unless the settled refunds it identifies
  already reach the capture.
- **No payer URL unless the charge is payable.** `checkoutUrl` is the hosted page only while the
  charge is `new` and before its expiry (**narrowed in round 5** to `INITIATED` and `IN_PROGRESS`,
  within a known lifetime). A charge declined at create, or a replay of one that has
  moved on, comes back without it, never with the plugin's return route. `expiresAt` comes from
  `transaction.created` plus `transaction.expiry` on every status, recovered charges included.
- **Error classes.** 9999 "Internal server error" (HTTP 400) is transient and not a refusal, like
  1202 and 1225, so refund recovery runs (round 5 adds 1151 and 2101). A rate-limited read is retried twice by the client for
  1225, or for a 429 on a list, which is a POST. A 429 on a GET is left to the shared HTTP helper,
  which already retried it, so retries do not multiply.
- **Error bodies are scrubbed where they are built.** The shared helper runs `sanitizeTapPayload`
  on every body an error carries, so return and notification URLs, card tokens and 3DS tokens
  appear neither in `error.body` nor in `error.cause`.
- **Local checks before any request.** The return, notification and refund notification URLs must
  be absolute http(s) (`INVALID_URL`). `expiresInMinutes` must be a positive number; it is then
  clamped to 5-60. The source a checkout resolves to, including a merchant's `defaultSourceId` such
  as `src_kw.knet`, must take the checkout's currency. The secret key must match
  `sk_(test|live)_…`, so a malformed key cannot silently skip the `live_mode` check.
- **Options.** Bad configuration throws `PROVIDER_NOT_CONFIGURED`, as `moyasar()` does. The
  provider exposes `mode` (`"test"` or `"live"`) and accepts `currencies` and `methods` to scope
  what the merchant account enables. The `sleep` test hook is gone from `TapOptions`. The public
  types are plain interfaces in `types.ts`, so the published declarations work with zod 3.24.

## Review round 4 (2026-12-03)

- **Request keys on operations.** Refund operations carry `requestKey` from the refund's
  `reference.idempotent`, from `fetchRefund`, `findRefund` and discovered refunds. Embedded
  `refunds.refund[]` entries carry no references, so an embedded refund takes the key and merchant
  reference of its full object when the refund list returns one, and keeps its embedded amount and
  state. The capture operation is the charge itself, so it carries the charge's own
  `reference.idempotent`.
- **A processing charge with no page is returned, not refused.** A create answered with a `new`
  status (`IN_PROGRESS`, `INITIATED`, …) and no `transaction.url` used to throw, which lost the
  charge ID. Once the identity and amount checks pass, it is returned with no `checkoutUrl`, and
  the engine reports it as pending.
- **One deadline for rate-limit retries.** The client's 1225 retries share one `timeoutMs`
  deadline with their sleeps: each retry gets only the time left, and a backoff that would outlast
  it ends the read with the last error.
- **Empty authorize lists.** `POST /v2/authorize/list` with no match answers HTTP 400, code 1250
  "Authorizes not found" (sandbox, 2026-12-03). `listAuthorizes` reads it as an empty list, like
  1249 and 1251.
- **Fixed transport-error messages.** The shared HTTP helper reads error messages from the
  scrubbed body. A network failure gets a fixed message (`… request failed: network error`, or
  `… timed out after Nms`), never the fetch error's own text, because a custom fetch can print the
  request URL or body there and a return route's path token would then reach logs and API
  responses. The error's `cause` holds only allowlisted diagnostics: the error class `name`, a
  system `code` such as `ECONNRESET` (from the error or its `cause`), and a `timedOut` flag. The
  thrown error, its message and any request config it carries are dropped.
- **Checkout recovery reports every match.** `findCheckoutsByReference` returns each distinct
  charge whose `reference.order` matches and, with a key, whose `reference.idempotent` equals it,
  each confirmed with `GET /v2/charges/:id`. It used to stop at the first exact-key match. Tap
  deduplicates a key for 24 hours only, so a replay that reaches Tap after that creates a second
  charge with the same key; the engine needs both to refuse the ambiguity. The engine replays a key
  only within 24 hours of its first create, so a keyed search stops once a page ends 48 hours (the
  window twice, for latency and clock skew) before the newest match's `transaction.created`.
  Without a match, or without readable timestamps, it reads to the end. The five-page bound stays,
  and a search that cannot finish within it still throws. **Superseded in round 5:** the 48-hour
  stop assumed a key's charges all fall within the replay window of the newest one, which Tap does
  not guarantee; every page of the period is read, up to ten.
- **An exact key beats a merchant reference in `findRefund`.** A refund carrying the request's
  `reference.idempotent` wins over any refund that matches only by `reference.merchant`, even a
  newer one (e.g. a dashboard refund given the same merchant reference). The merchant reference
  decides only when no refund carries the key, the search was complete, and exactly one keyless
  refund of the requested amount and currency carries it. Two such refunds, or two refunds with the
  key, are `inconclusive`. When the list names no refund with the key, embedded refunds it does
  not show yet are still read, so an unlisted exact match is not hidden by a listed
  reference-only one. **Superseded in round 5:** they are read even when the list names one.
  **Superseded in round 8:** a reference-only refund is never the answer.
- **Merchant metadata gets the same rules.** `sanitizeTapPayload` has no metadata exception: its
  rules apply at every depth, metadata included. They drop secret keys, redact JWT-looking strings,
  and drop every field named `url` or ending in `_url` (`/(^|_)url$/i`), whatever it holds. That
  covers `transaction.url`, `redirect.url`, `post.url` and a merchant's own
  `metadata.receipt_url`. Only an array under such a key stays, since a field error list carries no
  URL. **Superseded in round 5:** arrays are dropped too, except inside a field-error map.

## Review round 5 (2026-12-03)

- **Gateway timeouts are uncertain, not refusals.** Tap's published API error list
  (developers.tap.company/reference/charge-response-codes) names 1151 "Gateway timed out" and 2101
  "The server is currently unavailable (overloaded or down)". Both now join 9999, 1202 and 1225:
  the error is `rejected: false`, so a refund runs the same-key recovery search and the engine
  keeps the money reserved, and a charge create goes through checkout recovery. Tap's list has no
  other infrastructure or timeout code among its API errors (`TAP_UNCERTAIN_ERROR_CODES`).

  | Code | Meaning | Classification |
  |---|---|---|
  | 1225 | API request limit exceeded | sandbox-verified; not in Tap's published list |
  | 1202 | Duplicate request, try again later | sandbox-verified; not in Tap's published list |
  | 9999 | Internal server error | documented meaning; HTTP 400 pairing sandbox-verified |
  | 1151 | Gateway timed out | documented meaning; the uncertain class and the HTTP 400 pairing are inferred |
  | 2101 | Server unavailable (overloaded or down) | documented meaning; the uncertain class and the HTTP 400 pairing are inferred |

  Charge codes 801 "Timed Out" and 901 "Unknown", and refund codes 701 and 801, describe an
  object's status, not a failed request. The status mapping keeps them open: `new` for a charge,
  `unknown` for a refund.
- **`findRefund` examines every visible refund.** The refund list and the charge's embedded
  `refunds.refund[]` can each lag the other, so the answer must not depend on which one updated
  first. Every embedded refund the list does not show is read with `GET /v2/refunds/:id`, whatever
  its amount (a refund of another amount could still carry the key) and even when the list already
  names a refund with the key. The search no longer stops at the first keyed match. Two refunds
  with the key are ambiguous wherever each was seen. A candidate the search could not examine (a
  failed read, more than 25 unlisted refunds, a refund list that failed or has more pages than the
  search reads) leaves the answer `inconclusive`, even with one keyed match in hand.
- **Checkout search reads the whole period.** `findCheckoutsByReference` reads every page of
  `POST /v2/charges/list` for its period, up to ten pages of 50. More pages than that throws an
  incomplete-search error, which the engine treats as unresolved: it replays the create inside
  Tap's 24-hour window, and otherwise leaves the order to an operator. It never returns the matches
  seen so far as the whole answer.
- **The period is anchored on the request** (upper bound changed in round 6 to allow clock skew).
  The engine passes `firstRequestedAt`, when it first
  sent the create. The period then runs from an hour before that to an hour after Tap's 24-hour
  replay window closes (or to now, if sooner): about 26 hours that hold every charge the request
  could have produced, by the first send or a replay, and few of a busy account's other charges.
  A recovery days or months later still searches that same period. Without `firstRequestedAt` (a
  direct `findCheckoutsByReference` call from the server client), or with an unreadable or future
  time, the period is the last 30 days (Tap's longest); a charge older than that is not seen, which
  the engine reads as unresolved, never as absent.
- **A page only where the payer can act** (narrowed in round 6: `IN_PROGRESS` only for Fawry, and
  the merchant's requested lifetime wins over the default). `checkoutUrl` is handed out only for `INITIATED` (the
  status Tap documents as the one whose `transaction.url` completes the payment) and
  `IN_PROGRESS` (Fawry's asynchronous cash flow, where the page shows the order details to pay at a
  store), and only within a known lifetime: `transaction.created` plus `transaction.expiry`, or
  Tap's documented 30-minute default when the charge carries no expiry. `TIMEDOUT` and `UNKNOWN`
  (which Tap groups with failed outcomes) and the undocumented `DEFERRED` stay `new`, so the money
  outcome stays open for reconciliation, but they get no page: their URL shows a result page at
  best. A charge whose expiry is present but unreadable (an unknown unit), or whose creation time is
  missing, has no known lifetime and gets no page and no `expiresAt`. The 30-minute default is
  documented; that it runs from `transaction.created` is inferred.
- **Positive object identity.** A capture is credited only for an object whose ID prefix and
  `object` both say `charge`, the check the webhook verifier makes. `fromTapCharge` throws for a
  `chg_` object labelled `authorize`, `refund` or anything else, and `fromTapRefund` for a refund
  whose `object` contradicts its `re_` ID. Direct reads (`GET /v2/charges/:id`,
  `GET /v2/authorize/:id`, `GET /v2/refunds/:id`) and create responses (`POST /v2/charges`,
  `POST /v2/refunds`) apply the same check and fail with a non-rejected identity error, so nothing
  is credited and nothing is released.
- **Scrubbing** (extended in round 6: URLs are now redacted by value in every string).
  `sanitizeTapPayload` drops `authentication_value` along with the other 3DS fields
  (`authentication_token`, `cavv`, `xid`, `cryptogram`). A field named `url` or ending in `_url` is
  dropped whatever it holds, arrays included. The one exception is a field-error map, `errors` as
  an object at the top level of an error body: its keys name request fields, so they stay, but a
  message that is a URL is dropped and a URL inside a message becomes `[redacted-url]`. Tap's own
  errors are an array of `{ code, description }`, which the general rules cover. The shared HTTP
  helper also replaces every URL in an error body's strings, so a `description` that quotes a URL
  reaches neither `error.message` nor `error.body`. Gateway result messages (`response.message`,
  used for `failureReason`) get the same redaction.

## Review round 6 (2026-12-03)

- **Every error entry counts.** `errors` is an array, and a validation code next to 1151 still
  reports a gateway timeout. The client now classifies all entries (`tapErrorClass`, passed to the
  shared helper as `classifyError`): any uncertain code (1151, 2101, 9999, 1202, 1225) makes the
  error `rejected: false` and is reported as `providerCode`; 1225 anywhere sets `rateLimited`.
  Otherwise the first code is reported, as before. An envelope that pairs an empty-list code (1249,
  1250, 1251) with an uncertain one is not read as an empty list. Mixed envelopes are modeled: the
  docs establish the array shape and each code's meaning, not that Tap mixes them.
- **A continuation that cannot advance is an incomplete search.** A page whose `has_more` says
  more follow but which has no rows, or whose last row was already used as a cursor (a repeated or
  backward page), cannot be continued. Checkout discovery (`findCheckoutsByReference`) throws an
  incomplete-search error, which the engine treats as unresolved; refund lookup (`findRefund`,
  refund recovery) answers `inconclusive`; refund discovery for `fetchOrder` logs a warning and
  keeps what it read, since it only adds. The list schemas no longer default a missing row array to
  `[]` (see Pagination and listing). The ordinary empty-list errors still read as empty, complete
  lists.
- **A refund is confirmed on the evidence it was selected by.** `findRefund` picks a refund that
  carries the request's key over any reference-only match, then confirms it with
  `GET /v2/refunds/:id`. If that authoritative copy no longer shows the key (only the merchant
  reference), the candidate is no longer unique: the search ignored other reference matches only
  because this one had the key. The answer is `inconclusive`. A refund picked by reference whose
  copy now shows the key is confirmed (the key is the identity), and a copy with another key never
  matches. **Round 8:** the reference no longer picks a refund; it only nominates a listed keyless
  row for a read while no refund carries the key.
- **Refunds need positive identity and mode.** An embedded `charge.refunds.refund[]` entry is
  counted only with a `re_` ID and no `object` that contradicts it, the check captures already had;
  anything else makes `fromTapCharge` throw, so nothing is credited. The client refuses a list
  answer with a row whose `live_mode` contradicts the key, as it refuses such an envelope. Refund
  discovery books a listed refund the charge does not show yet without another read only when the
  row states the key's `live_mode`; a row that states no mode is read with `GET /v2/refunds/:id`
  first and left out if that read fails or the read cap (25) is reached.
- **The merchant's lifetime decides the page.** A create with `expiresInMinutes` sends the clamped
  lifetime (5–60) as `transaction.expiry` and records it as `metadata.gcc_expiry_minutes`
  (`TAP_EXPIRY_METADATA_KEY`), because Tap echoes metadata on every read. `expiresAt` is
  `transaction.created` plus the shortest lifetime known: the one the create just sent or the
  charge records, and `transaction.expiry` from the response. So a response that omits the expiry
  (a replay can) keeps the requested five minutes or hour instead of Tap's 30-minute default, and a
  later read never extends a known earlier deadline. Tap's default applies only when the merchant
  set no lifetime and the response carries none. An unreadable record (not an integer from 5 to 60)
  leaves the deadline unknown: no `expiresAt` and no page. Merchant metadata keys starting with
  `gcc_` are now reserved (`TAP_RESERVED_METADATA_PREFIX`) and refused before dispatch. The omitted
  response expiry is modeled.
- **`IN_PROGRESS` has a page only for Fawry.** Tap documents an actionable in-progress page only
  for Fawry (the payment instructions for a store). Cards, KNET, Benefit and wallets redirect at
  initiation and settle on return, so an `IN_PROGRESS` URL there is a result page and is never
  handed out. Fawry is recognized by `source.id` `src_eg.fawry` (`TAP_FAWRY_SOURCE_ID`) or a
  `payment_method` of `FAWRY`. `INITIATED` keeps its page for every method.
- **Search periods allow clock skew at the upper bound too.** `chargeSearchPeriod` never ends
  before `firstRequestedAt` plus the one-hour skew allowance, so a charge stamped by a clock running
  ahead of this one stays inside. An anchored period runs from an hour before the first request to
  the earlier of an hour after the replay window closes and an hour past now; it is always at least
  two hours wide, so the one-millisecond period just under the cut-off is gone. Without an anchor,
  or with a time more than an hour ahead, it is the 30 days ending an hour past now. Tap's sandbox
  accepted such a future `to` (see Pagination and listing). If Tap refuses one anyway, the search
  repeats the first page with `to` clamped to now and, when that is accepted, throws an
  incomplete-search error naming the interval it could not search.
- **URLs are redacted by value.** `sanitizeTapPayload` still drops `url` and `*_url` fields, and
  now replaces every URL in any other string with `[redacted-url]`, whatever its key: a merchant's
  `metadata.receipt` link, whose opaque path can be the credential, no longer survives into the
  webhook inbox. This reverses the round-5 choice to keep non-URL-named keys as they were. Kept
  verbatim, because routing and matching read them from a stored copy: `id` and any `*_id`, every
  `reference` identifier, and the plugin's `gcc_*` metadata. The shared HTTP helper applies the
  same value scrub to a 2xx body that fails its schema, as it does to error bodies.
- **Credentials are scrubbed from error bodies and messages.** The shared HTTP helper runs the
  credential patterns used for transport errors (`Bearer …`, `sk_live_…`, `password=…`, …) on
  every string of an error body, and on the status text, before the message is extracted. A Tap
  `description` that quotes an `Authorization` header no longer reaches `error.message`, the body,
  or the refund-discovery warning that logs the message.
- **An out-of-range timestamp drops the expiry.** A `transaction.created` whose deadline falls
  outside the range of a JavaScript date yields no `expiresAt` (and no page) instead of throwing,
  so a captured charge still maps its capture.
- **A Fawry default keeps Fawry's currency.** Fawry is not one of the plugin's methods, but a
  merchant can set `defaultSourceId: "src_eg.fawry"`. Its currency (EGP, per Tap's Fawry page) is
  now checked like a local method's (`TAP_SOURCE_CURRENCIES`): a checkout in another currency is
  refused with `CURRENCY_NOT_SUPPORTED_BY_PROVIDER` before any request, and a provider whose
  `currencies` leave out EGP is refused at construction.

## Follow-ups after review round 6 (2026-12-03)

- **3DS result fields are kept on purpose.** A paid charge's `authentication` object (and its
  `threeDSecure` copy) carries the ECI (`acsEci`, `acs_eci`), the 3DS protocol and transaction
  status (`version`, `protocol_version`, `transaction_status`, `trans_status`, `paRes_status`) and
  the directory-server and ACS identifiers (`ds_transaction_id`, `acs_transaction_id`,
  `acs_trans_id`, `threeds_server_transaction_id`, `ds_reference_id`, `acs_reference_id`).
  `sanitizeTapPayload` keeps them in `raw` and in stored webhook payloads. They are not sensitive
  authentication data: they say how the payer was authenticated and identify that exchange, but
  cannot authenticate another payment. The one value that can, the authentication cryptogram, is
  dropped under every name Tap or the card schemes use (`authentication_value`,
  `authentication_token`, `cavv`, `xid`, `cryptogram`), together with tokens and secrets. Keeping
  the rest lets support match a charge with Tap and the issuer when a payer disputes it.
- **The charge is the payment.** Once money moved or is held on a charge (captured, refunded after
  a capture, authorised, or an authorization's hold released), `fromTapCharge` also reports its ID
  as `providerPaymentId`, as Moyasar reports its settled payment. A declined charge, a charge-level
  VOID included, reports none. Before, Tap orders kept `providerPaymentId: null`.
- **The minimum is enforced in `toTapChargeRequest`.** The plugin's checkout already refused an
  amount below `TAP_MINIMUM_AMOUNT_MINOR`; a direct `./payments/server-client` call now gets the
  same local `AMOUNT_BELOW_MINIMUM` refusal (rejected, nothing sent), as Moyasar's does.
- **Unknown refund outcomes are warnings.** A refund whose recovery search is inconclusive is logged
  as `tap: refund on <charge> has an unknown outcome: …` at warning level, the same wording as
  Moyasar's, and the engine logs `the refund outcome is unknown` as a warning too. Only a real
  failure is logged as an error.

## Review round 7 (2026-12-03)

- **An embedded refund is booked only on consistent evidence.** `charge.refunds.refund[]` entries
  carry no references, and Tap signs none of them. An entry that names another parent
  (`charge_id`) or states the other mode (`live_mode` against the key, or the charge's own mode
  when the key's is not known) is withheld: it reports no money and no reservation
  (`tapEmbeddedRefundConflict`). A listed full refund of the same ID lends the entry its merchant
  reference and request key only when the amounts agree; one that disagrees on amount, currency,
  parent or mode contradicts the entry, and the entry is withheld, so an embedded amount is never
  combined with another refund's key. Refund discovery resolves such an entry with the refund's own
  `GET /v2/refunds/:id` (within the 25-read cap): a copy that belongs to this charge in the key's
  mode stands for the entry, amount, state and keys (`fromTapCharge`'s `verifiedRefundIds`), and
  without one the entry stays withheld with a warning. A webhook snapshot (no reads) withholds a
  contradicting entry. The contradictions are modeled.
- **Only an unambiguous empty envelope is an empty list.** A 400 whose `errors` mix 1251 (or 1249,
  1250) with any other code, such as 2107 "authorization required", is not "no rows", even when
  the empty-list code comes first: it is an ordinary refusal, so refund lookup answers
  `inconclusive` and checkout discovery throws. Every page read with a cursor, the last one
  included, must not contain a row already used as a cursor (Tap's `starting_after` is exclusive),
  or the list is incomplete before its `has_more` is believed. Before, a final page that repeated
  its own cursor ended the search as complete. A charge listed on two pages away from the cursors
  is still tolerated and read once. Mixed envelopes and repeated terminal pages are modeled.
- **A lost checkout can only be a charge.** The provider creates checkouts only through
  `POST /v2/charges`, so checkout discovery accepts only a charge (a `chg_` ID whose `object`, when
  present, is `charge`). A matching row that is an authorization or contradicts its prefix fails
  the search as incomplete instead of being read through `/v2/authorize/:id` and adopted. Direct
  reads of a known `auth_` ID still use the authorization endpoint.
- **A charge-level VOID is a failed charge.** Tap's charges reference lists `ABANDONED, CANCELLED,
  FAILED, DECLINED, RESTRICTED, VOID, TIMEDOUT, UNKNOWN` as "Payment failed"; the charge response
  codes have no VOID entry, and no charge void endpoint or CAPTURED → VOID transition is
  documented. The authorize reference describes VOID as "The authorized amount is successfully
  voided" (601). So `fromTapCharge` reads a charge-level VOID as `declined`, with Tap's response
  text as `failureReason`, a `failed` attempt, and no void operation, and its webhook maps to a
  `declined` event. Before, it emitted the charge ID as a void, the ID a capture of the same charge
  uses, which broke the one-ID-one-operation rule. A `voided` status without a void operation would
  not do either: the plugin synthesizes a void under the payment ID for it. An authorization's VOID
  is still `voided`, with one void operation under its `auth_` ID in fetch and webhook alike; that
  ID never names a capture, because capturing an authorization creates a new `chg_` charge. A
  charge-level VOID reports no `providerPaymentId`, like any other declined charge: no money moved
  on it (changed after round 8; round 6 had kept the charge ID there).
- **The earliest trusted lifetime wins.** `tapCheckoutExpiresAt` takes the shortest of the lifetime
  the create request just sent, the one the original request recorded in
  `metadata.gcc_expiry_minutes`, and `transaction.expiry`; Tap's 30-minute default applies only when
  none of them is known. Before, the current request replaced the recorded value, so a replay
  asking for an hour reopened a charge recorded at five minutes. A later read that lost both the
  record (Tap lets merchants edit charge metadata) and the response expiry can only assume the
  default; the plugin keeps the earliest deadline any read reported (`earlierExpiry`) and gates the
  page on it, so that read never extends the stored deadline (engine test "Tap deadlines never grow
  through the engine").
- **A first request outside the search period makes the search incomplete.** A readable
  `firstRequestedAt` more than the one-hour skew allowance ahead of this server still gets the
  rolling period, which ends before it. Checkout discovery now throws an incomplete-search error
  before listing, instead of answering for a period that excludes the request. An unreadable time
  has no anchor and still searches the rolling period.
- **Gateway free text and built messages are scrubbed of credentials.** Tap's `response.message`
  reaches the persisted `failureReason`, the attempt and `raw`; it now goes through the same
  credential patterns as error bodies (`Bearer …`, `sk_live_…`, `password=…`) as well as URL
  redaction. `sanitizeTapPayload` applies them to every non-routing string, so the stored webhook
  inbox gets them too. Error messages the adapter builds (an unknown status quoted in an exception,
  identity and incomplete-search errors, logged error text) are scrubbed the same way. The shared
  HTTP helper scrubs the message after joining a field-error map's field names into it, and
  scrubs those keys in the carried body. Code, class and conflict matching still read the raw
  fields.
- **Sub-minor amounts are refused in every notation.** `tapAmountToMinor` expands a JSON number in
  exponent notation exactly, so `1e-21` KWD is refused as excess precision instead of reading as
  zero. The webhook signer's formatting (`formatTapDecimal`) is unchanged.

## Review round 8 (2026-12-03)

- **Only the request key identifies a lost refund.** Every refund this adapter creates sends the
  command's key in `reference.idempotent`, and `PaymentRefundLookupRequest.idempotencyKey` is
  required, so a refund without that key is a different operation. `findRefund` (and the recovery
  after a lost `POST /v2/refunds`) answers `found` only for exactly one refund carrying the key,
  confirmed with `GET /v2/refunds/:id`. A refund that matches only by merchant reference, amount
  and currency is never accepted: while both lists lag a new refund, an earlier dashboard refund
  with the same reference can be the only one visible, and its own read truthfully confirms its
  reference. While no visible refund carries the key, such a listed row is read individually in case
  its listed copy lags the key, and it counts only if that read shows the key. Otherwise the answer
  is `inconclusive`. The plugin's same-key replay inside Tap's 24-hour window settles it (Tap returns
  the original refund), and so does a later read that shows the key. Before, a single keyless refund
  with the request's reference and amount was returned as the command's result. A listed row that
  carries the key but names another charge is a contradiction and also leaves the search
  `inconclusive`.
- **A replay never hands out a page for another method selection.** Tap replays a reused
  `reference.idempotent` with the original charge, whatever the new body says. When a checkout asked
  for anything narrower than `src_all` (one method, or a narrower `defaultSourceId`) and the
  response is an actionable hosted page whose `source.id` names another `src_…` source, for example
  `src_all` for a mada-only request, `createCheckout` throws a non-rejected identity error instead
  of returning the unrestricted URL. A response that names no source or a payment token (`tok_…`) is
  no evidence either way, and a replay that is no longer payable is returned without a page as
  before. The engine derives the checkout key from its inputs, so this guards direct provider and
  server-client callers that reuse a key.
- **A refund's individual read wins over every listed copy.** Refund discovery gathers every listed
  copy of an ID, from every page, before deciding anything, so the result no longer depends on page
  order. A refund's own `GET /v2/refunds/:id`, checked against the charge and its currency, is
  stored by ID and stands for that refund over every listed copy. Before, a second listed copy on a
  later page replaced the verified body while the ID kept its verified flag.
- **A contradiction is carried forward by ID.** For an ID the charge embeds, a listed copy that
  names another parent, is in another currency, has an object that contradicts its ID, or disagrees
  with another listed copy now marks the ID as contested. The entry is booked only from a consistent
  individual read; without one it is withheld (`fromTapCharge`'s `withheldRefundIds`) and reports
  neither money nor a reservation. Before, the list filter dropped the contradicting copy and the
  embedded entry looked uncontested. An ID the charge does not embed is still added only on
  consistent evidence: a row for another charge is skipped, and a row on this charge in another
  currency is skipped without a read.
- **An empty list needs the code on every entry Tap sent.** `orEmptyList` checks the original
  `errors` array: every entry must be an object whose `code` (string or number) is the empty-list
  code. An entry without a readable code may describe a failed read, so the envelope is an
  ordinary refusal and refund lookup answers `inconclusive`. Before, the shared code extractor
  skipped such an entry and a mixed envelope read as an empty, complete page.
- **The automatic authorization action stays within 1–168 hours** (see Authorize, capture and
  void). A direct `createAuthorize` call with `auto.time` of 169 is refused before dispatch.

## Review round 9 (2026-12-03)

- **Tap declares `refundsCarryRequestKey`.** Every refund `refund` sends records the command's key
  in `reference.idempotent` (`refund` refuses a request without one), and the reads of whole refund
  objects report it as `requestKey` (see round 8). The engine therefore never ties a Tap refund
  command to a refund by its merchant reference alone: a dashboard refund that reuses the
  `merchantRefundId` and amount does not answer the command or release its reservation, even
  provisionally. A refund carrying the key, the command's own reply or an operator settles it.

  **The echo is observed, not promised.** The claim that reads report the key rests on recorded
  responses: the SAR and KWD creates, the SAR `GET /v2/refunds/:id`, the same-key replay, and a
  sandbox `POST /v2/refunds/list` of five full refunds (see "Review round 1"), all of which carry
  `reference.idempotent`. Tap's retrieve and list documentation makes no unconditional promise that
  every read, of any age or rail, keeps echoing it, and the 24-hour replay window says nothing about
  how long a GET keeps the key. The charge's embedded `refunds.refund[]` entries routinely omit it.
  If a full read ever lacks the key after a lost response, the lookup stays `inconclusive`: the
  order books the keyless refund as money (it is real), and the command's reservation stays until
  an operator resolves it, even if support names that refund as the applied one. The adapter keeps
  strict key matching anyway: the merchant reference is exactly what a dashboard refund can reuse.
  The low-level `TapClient.createRefund` accepts an omitted `reference`, so a refund created
  outside the engine (a merchant script) can be keyless, and such a refund never answers an engine
  command.
- **Money that does not add up is a typed discrepancy.** `fromTapCharge` throws
  `PaymentProviderError` with `discrepancy: true` for refunds on a charge that captured nothing,
  succeeded refunds beyond the capture, and a refund listed twice. The engine records a block and
  refuses refunds and voids until a consistent read. Unknown statuses, unsupported currencies,
  invalid amounts, objects that are not charges or refunds, refunds in another currency and
  malformed webhook payloads stay ordinary errors.
- **A charge-level VOID reports no `providerPaymentId`.** It is a declined charge (round 7) with
  no money moved, so it is treated like DECLINED: no payment ID, so an admin lookup by payment ID
  never finds a failed charge, and the E2E expectation for declined charges (`providerPaymentId`
  null) holds for both. An authorization's VOID still reports its `auth_` ID.
- **Replay recovery and method selection.** `PaymentCheckoutLookupFilter` carries no method
  selection, so in principle a `findCheckoutsByReference` search with a reused key could return an
  older `src_all` charge for a narrower request; unlike `createCheckout`, the search does not check
  `source.id`. The engine cannot reach this: it derives the checkout key from the whole checkout
  input (`allowedMethods` included, `checkout.ts`), and an order reference takes only one input,
  so a second request with another selection answers `CHECKOUT_CONFLICT` before any provider call.
  A merchant who changes `defaultSourceId` or `methods` while a create is still being recovered
  (inside the 24-hour window) gets the charge the first request created. A direct server-client
  caller that reuses a key for a narrower request must check the charge's `source.id` itself.
- **A partial refund discovery says so (`incomplete`).** `fetchOrder` on a captured charge reads
  `POST /v2/refunds/list` to find refunds the charge does not embed yet. Before, a failed list read
  was replaced with an empty list, and a failed continuation threw away the refunds earlier pages
  had returned, so the snapshot looked complete: it could report zero refunded and clear the very
  discrepancy that list had established. Now every row already read is kept, and the snapshot
  carries `incomplete` (`PaymentOrderState.incomplete`, a short reason) whenever the list failed on
  any page or stopped early (page bound, repeated cursor, a page that says more follow with no rows
  to continue from), a refund on this charge was left out (its read failed or hit the cap, it
  states no mode, or every listed copy is in another currency or contradicts its object), or an
  embedded entry was withheld. The operations it does show are booked as usual; the engine never
  lets an incomplete snapshot clear a discrepancy. `findRefund` keeps its earlier pages too and
  stays `inconclusive` on any gap, as before.
- **One bad copy never hides a good one.** When the list shows one refund ID twice on this charge,
  once plausibly and once in another currency or with an object that contradicts its ID, the ID now
  goes through its own `GET /v2/refunds/:id`, like any other conflict, instead of being skipped as a
  whole. Only an ID whose every copy on this charge is implausible is skipped without a read (and
  the snapshot is marked `incomplete`).
- **Only this charge's refunds are evidence about its money.** An embedded entry that names another
  charge (or the other mode) is withheld and no longer turns an uncaptured charge into a
  discrepancy; it is an identity problem, so the snapshot is marked `incomplete` instead. An entry
  of this charge on an uncaptured charge is still a discrepancy.
- **Exception bodies carry the diagnostic copy.** A merchant can use a URL as its order reference,
  and `sanitizeTapPayload` keeps `reference.*` and `gcc_*` metadata verbatim because routing reads
  them. The copy an exception carries (identity errors, mapping and discrepancy errors, a refused
  refund, a response from the other mode) now goes through `tapDiagnosticPayload`, which redacts
  URLs and credentials in those fields too. Routing and matching still read the original response.
- **BenefitPay is BHD-only.** Tap's Charges reference lists `src_benefitpay` (QR or app, always a
  `transaction.url`), and Tap's BenefitPay guide says it "accepts the BHD currency only". It is now
  in `TAP_SOURCE_CURRENCIES` (`TAP_BENEFITPAY_SOURCE_ID`), so a `defaultSourceId: "src_benefitpay"`
  on a provider without BHD is refused at construction, and a non-BHD checkout on one with BHD is
  refused before any request.

## Review round 10 (2026-12-03)

- **A money discrepancy names its refunds.** When `fromTapCharge` throws its typed discrepancy
  (refunds beyond the capture, refunds on a charge that captured nothing, a refund of this charge
  listed twice), the `PaymentProviderError` now carries `refundIds`: every refund of this charge
  whose money makes up the inconsistency, whether it came from the charge's embedded entries, a
  list row or an individual read. That includes an `INITIATED` (or any uncaptured) charge that
  embeds one of its own refunds. The engine adds those IDs to the block, so a later pass must read
  each refund on its own before it can clear the block. Before, the block carried no IDs. A later
  successful list that omitted the refund cleared it, although the refund's own read still showed
  the excess (the review's blocker).
- **The charge and the list can disagree on a refund's state.** A refund can settle between the
  charge read and the list read. Discovery now compares the canonical states of the embedded entry
  and the listed copy, not only the amounts, and settles a disagreement with the refund's own
  `GET /v2/refunds/:id`. If that read fails, or the 25-read cap stops it, the refund is booked in
  the state that keeps its money reserved (`pending`, or `unknown` when either copy says so). Its
  reference and key are still taken from the listed copy, and the snapshot is marked `incomplete`.
  A copy that says `REFUNDED` still counts toward the refunds-beyond-capture check. An unsettled
  list-only row whose own read fails, or that the read cap stops, keeps its listed copy as before.
  The snapshot now says it is incomplete, because it cannot show the refund's latest state.
- **The individual read wins, and ownership comes first.** When the refund's own read is accepted,
  it supplies the operation even if the embedded copy states another currency or amount. Embedded
  entries are now grouped by ID and their ownership is checked before anything else. Entries that
  name another charge (or the other mode) are withheld and never counted as duplicates. An ID with
  both a foreign entry and one of this charge is withheld too (its copies contradict each other).
  Only two entries of this charge for one ID are a duplicate money discrepancy. A listed copy in
  another currency from the embedded entry is now a conflict that goes through the individual read.
- **A malformed list row gets one bounded read.** A list row on this charge in another currency,
  or with an `object` that contradicts its ID, used to be skipped on every pass without a read, so
  a block it caused could only clear after Tap repaired the list. Now any such row with a refund
  (`re_`) ID gets one read within the 25-read cap. The gap stays only when that read cannot settle
  the row.
- **`PENDING` charges.** Tap's card-payments guide gives `PENDING` as the initial status of a
  3-D Secure charge (the Charges reference and every recording use `INITIATED`). It now maps to
  `new`: the charge ID is kept, nothing is captured, and no page is handed out (only `INITIATED`,
  and Fawry's `IN_PROGRESS`, have an actionable page). Before, it threw on create and on every read.
- **STC Pay cannot be the default source.** `defaultSourceId: "src_sa.stcpay"` is refused at
  construction: the checkout request sends `source: { id }` alone, and Tap requires the payer's phone
  on the source (recorded refusal 1263; a customer phone goes under `customer`). `src_stcpay` (1125)
  is refused too. Tap's Charges reference names no other hosted source that needs more than
  `redirect.url`, which every request sends. Token and authorization sources are not `src_` IDs and
  were already refused (`TAP_UNSUPPORTED_DEFAULT_SOURCES`).
- **Private values stay out of logs and causes.** Every adapter log line that quotes a value Tap
  sent (a refund ID, a status, a gap reason, a malformed parent) is scrubbed, so a URL in a
  malformed `charge_id` no longer reaches the withholding warning. A request or response that fails
  its schema now carries a `ProviderValidationError` cause (issue codes and paths with URL-like,
  long or unusual segments redacted, no messages) instead of the raw `ZodError`. A ZodError keeps
  a metadata key such as a private order URL verbatim. The same summary replaces the ZodError on a
  refused metadata or `providerData` input and a malformed webhook payload.
- **`raw` is the diagnostic copy.** `PaymentOrderState.raw` now goes through
  `tapDiagnosticPayload`, so a merchant URL used as the order reference no longer appears verbatim
  there. `orderReferenceId` and `requestKey` are still read from the response, and webhook payloads
  used for routing are unchanged.
- **Gap reasons are short.** Discovery groups the refunds it left out, or kept unconfirmed, by cause
  and names at most five IDs per cause, with a count for the rest (`refunds re_1, …, re_5 and 20
  more were left out: read cap reached`). It logs one warning per cause.

## Review round 11 (2026-12-03)

- **A money discrepancy carries the money it saw, not only IDs.** Every typed discrepancy
  `fromTapCharge` throws (refunds beyond the capture, refunds on a charge that captured nothing, a
  refund of this charge listed twice) now carries `PaymentProviderError.evidence`. That is every
  refund of this charge the observation established with live money (positive, and `succeeded`,
  `pending` or `unknown`), siblings of the refund that triggered the throw included, each with its
  source. `detail` means the refund's own `GET /v2/refunds/:id`; `list` means a list row or an
  embedded entry. A refund kept reserved because its copies disagree also carries the success one
  copy claimed, and a duplicated ID carries its copies' money. Withheld (contested) entries
  established nothing and carry none. The IDs in `evidence` are also in `refundIds`. The engine
  joins this money into the block exactly as it joins a snapshot it rejected itself, so a later
  pass must account for it. Two review failures are fixed this way (blockers 1 and 2). First, a
  sibling `PENDING` refund verified in the same rejected observation is no longer forgotten once
  the block clears. Second, a refund whose own read confirmed SAR 11 succeeded is no longer
  cleared by a later read of SAR 1 for the same refund. The same holds for an `INITIATED` charge
  embedding an owned 9.00 success: a later 3.00 read keeps the block.
- **The duplicate check runs last.** Two entries of this charge for one refund ID used to throw
  before the rest of the observation was mapped, so a separate succeeded list row never reached the
  error. Now the duplicate is recorded, every other ID is mapped, and then the discrepancy is
  thrown with all of their money.
- **Embedded ordering no longer decides the outcome (important 4).** Discovery used to keep only
  the last embedded entry per ID. An ID with an entry of this charge and an entry naming another
  charge therefore gave different answers depending on order: withheld and incomplete, or a false
  duplicate discrepancy after a successful read. Discovery now groups every entry of an ID first.
  An ID with any entry that contradicts the charge is contested and is read on its own exactly once.
  The mapper judges ownership on every entry whatever the read: a foreign copy is never counted as
  owned, a successful read stands for the ID once, and only two entries of this charge are a
  duplicate. Both orders give the same complete SAR 2. Without a consistent read, both orders keep
  the ID withheld and the snapshot incomplete.
- **A repeated cursor keeps its page (important 5).** A continuation that repeats a used cursor
  still stops pagination and marks the snapshot incomplete. Its rows are now kept and go through
  the same ID grouping and copy checks as any other page. The repeated row is a second copy of an
  ID already read. A new, properly owned refund on that page is booked instead of discarded.
- **A `PENDING` card charge hands out its 3-D Secure page (important 1).** Tap's card-payments guide
  starts a 3-D Secure charge in `PENDING` and has the merchant redirect the payer to
  `transaction.url` (developers.tap.company/docs/card-payments). A charge on `src_card` in `PENDING`
  now returns that URL from `createCheckout` and `fetchOrder`, after the same URL, hosted-source and
  expiry checks as `INITIATED`. `PENDING` on any other source (`src_all`, mada, KNET, …) still
  hands out no page: the guide covers cards only, and this adapter's recorded hosted creates report
  `INITIATED`.
- **Metadata stays out of diagnostics (important 3).** The reserved-prefix refusal now says "a
  metadata key uses the reserved prefix gcc_" without quoting the key, which could hold a URL or a
  credential. A validation cause (`ProviderValidationError`) now also redacts a short, plain path
  segment when the credential scrubber would change it (a metadata key such as `sk_test_…`). Its
  message is built only from those sanitized paths. Issue messages were already dropped.
- **`ProviderValidationError` is public.** The class, its `ProviderValidationIssue` type and an
  `isProviderValidationError` guard now live in the core error module and are exported from
  `./payments` and `./payments/server-client`. They are branded with a registered symbol like the
  other payment errors, so a cause created by `./tap` passes `instanceof` and the guard imported
  from another entry point. The packed-consumer check covers this under ESM and CJS.

## Review round 12 (2026-12-03)

- **Every marked exit names the withheld siblings of this charge (blocker 1).** The three typed
  discrepancies (refunds beyond the capture, a refund listed twice, refunds on a charge that
  captured nothing) now name the same set of refunds through one helper: every refund operation
  the observation mapped, in any state, every duplicated or unsettled ID, and every refund ID the
  charge lists as its own, withheld ones included. An embedded entry that names no other parent or
  mode is this charge's, even when its listed copy disagrees with it. Before, the excess and
  duplicate exits dropped an owned refund withheld for a disputed amount (the list said SAR 3, the
  charge SAR 4, and its own read failed), so the engine cleared the block after reading only the
  refund that triggered it while the sibling still read SAR 4 pending. The disputed amount is still
  withheld: the ID is named, with no money in `evidence`. An ID whose every copy names another
  charge or mode is never named, so the engine is never asked to read a refund that was not shown
  to be this charge's. A voided authorization that lists refunds also names its own release in
  `voidIds`, with the released amount as `list` evidence.
- **A contradictory embedded summary is settled by its own read.** When the charge is the only
  place listing a refund and its summary contradicts the refund ID (`object: "charge"`) or the
  charge's currency, discovery now reads `GET /v2/refunds/:id` within the usual read cap, as it
  already did for a parent or mode conflict. A consistent read books the refund. Without one, the
  entry is withheld and the snapshot is incomplete and names it; the other refunds are returned as
  usual. Before, the mapper threw an ordinary mapping error and the whole charge was unreadable on
  every pass. `fromTapCharge` called directly also withholds such an entry instead of throwing. An
  entry whose ID is not a refund ID at all (the charge's own ID) still throws.
- **Only well-formed Tap IDs become operation IDs or evidence (nit 3).** A Tap ID must be `chg_`,
  `auth_` or `re_` followed by letters, digits, `_` or `-`. An embedded refund entry with a `re_`
  prefix and anything else after it is never booked, named, read or logged. The snapshot says it is
  incomplete, counting such entries without quoting them; a success one claims still counts in the
  refunded total and in the excess check, and a repeated one is still a duplicate. A listed row
  with such an ID is left out and counted the same way. (**Superseded in round 13:** its claimed
  success counts too.) A charge whose own ID is malformed, or a
  refund read whose `charge_id` is, is an identity error.
- **Refunds check the whole charge ID first (nit 1).** `refund` now rejects a `chg_` ID that is not
  well-formed with `INVALID_RESOURCE_ID` before any request or log line. Before, the
  missing-notification warning and the recovery warning both quoted it.
- **`TIMEDOUT` and `UNKNOWN` charges keep Tap's reason (important 3).** These stay `new`, with no
  page, as described in the status table: a later capture must still be possible. The response text
  (for example `Timed Out (801)`, `Unknown (901)`) is now reported as `failureReason` on the order
  and its attempt, scrubbed like any gateway text.
- **A `PENDING` card-token charge hands out its 3-D Secure page (card case).** Tap's card guide funds
  3-D Secure charges from tokens as well as from the hosted card source. A `PENDING` charge whose
  source is a card token (`object: "token"`, a `tok_` ID) with a card scheme as `payment_method`
  (Visa, Mastercard, Amex and the other schemes) now returns its unexpired `transaction.url`, after
  the same URL and expiry checks. Such a page counts as the card source for the requested-method
  check: it answers an unrestricted or card-only checkout, and a mada-only (or other method) request
  that gets it back fails with an identity error. A wallet token, a mada token, or any other
  `PENDING` source still gets no page. (**Superseded in round 13:** a mada token gets its page.) A hosted charge returning this combination while `PENDING`
  is inferred from the guide; there is no recording of it.
- **Amounts and codes stay out of errors.** A checkout or refund amount the money parser refuses is
  no longer quoted: the message says what is wrong in fixed words ("it is not a non-negative decimal
  string") and the cause is a `PaymentMoneyParseError` with the parse code and no `input`
  (important 1). An unknown request currency is quoted only when it looks like a currency code.
  A provider error code is classified on its raw value, but `providerCode` now holds it only when it
  is short and plain (letters, digits, `_`, `.`, `-`) and nothing the scrubber would change;
  otherwise it holds `[redacted]`. The charge failure text leaves such a code out (nit 2).
- **Credential fields in any spelling are dropped (important 4).** Both adapters' diagnostic copies
  (`raw`, error bodies, request-validation bodies) now drop ordinary credential and card fields
  whatever their case or separators: `password`, `passwd`, `pass`, `secret`, `token`, `api_key` /
  `apiKey`, `authorization`, `cookie`, `card_number`, `cvc`, `cvv`, `pin` and similar. Free text
  also redacts `passwd=`, `api_key=`, `private_key=`, `card_number=`, `cvc=` and `cvv=` values.

## Review round 13 (2026-12-03)

- **Tap's reads share no snapshot, so a result is complete only when its copies agree (blocker 1).**
  `GET /v2/charges/:id`, each page of `POST /v2/refunds/list` and each `GET /v2/refunds/:id` is a
  separate read at its own moment, and Tap offers no token that ties them to one moment. Discovery
  reads a refund on its own when its copies disagree or its listed copy is unsettled. When that
  read shows another state or amount than a listed or embedded copy of the same refund, the refund
  changed between the reads. The refund is still booked from its own read, but the snapshot is now
  marked incomplete ("refund re_… changed between reads"), so the engine reads the order again.
  Before, the fresh read was merged into the earlier list and the snapshot was complete: a pending
  refund that settled after a new refund was created ahead of the list cursor produced a total no
  single moment had, and that complete snapshot could release money an earlier read reported
  without listing it (now a block's unexplained hold). A read that matches every
  copy keeps the snapshot complete. Copies that name another charge, or whose `object` or currency
  contradicts the refund, are not compared: they are contradictions the read settles, not earlier
  states. The case where a single read shows a newer refund while an older one is not visible yet
  cannot be detected from that read; the engine settles it from each refund's creation time (see
  *Round 13 engine design* below).
- **The adapter relies on Tap's default list order.** `POST /v2/refunds/list` has no order field:
  its body takes `period`, `refunds`, `charges`, `starting_after` and `limit`, and the reference says
  "the refunds are returned in sorted order, with the most recent refunds appearing first"
  (developers.tap.company/reference/list-all-refunds, read 2026-12-03). The adapter sends no order
  and pages with `starting_after`, the last row's ID. If Tap changed the order, pages could repeat
  or skip rows. A page that repeats a cursor already used marks the snapshot incomplete, and the
  "changed between reads" rule above still applies, but a skipped row would not be detected by
  itself. The charge's embedded `refunds.refund[]` is a second source compared with the listed
  copies, but it can lag too.
- **Refund `created` (for the engine).** A refund's top-level `created` is a string of epoch
  milliseconds. The recordings carry it on the detail read, the create reply, the same-key replay,
  both refund webhook deliveries and every embedded copy, and the same refund has the same value in
  each (`re_TS05A16…` is `1796240476670` in its create reply, its GET and the charge). Tap signs it
  in the refund webhook's `hashstring`. The five recorded refunds of one charge increase in creation
  order, and the charge embeds them oldest first. List rows carry `created` too, per Tap's reference
  and the sandbox listing noted above, but no list response is recorded as a fixture. The schemas
  accept it as missing on every shape, and two refunds can share a millisecond.
- **Refunds listed on this charge are named on every marked exit (blocker 2).** Discovery now keeps
  the ID of every well-formed refund that a listed row places on this charge, whatever else is
  wrong with it: copies that disagree on the amount, a failed own read, a missing mode, or an
  embedded copy that names another charge. The excess, duplicate and uncaptured discrepancies name
  these IDs, so the engine's block needs each one read again before it clears. Their disputed
  amounts still carry no evidence. Before, a refund seen only in the list (or one whose only
  embedded copy named another charge) was left out of the snapshot and its ID was lost, so after
  the triggering refund failed, an empty lagging list cleared the block while the refund's own
  endpoint still said SAR 4 pending. An ID that only another charge's copies claim is never named.
- **A listed success with a malformed ID keeps its money (important 4).** A listed row whose ID is
  not a well-formed Tap refund ID is still never named or read, but when it names this charge, says
  it is a refund, states no other mode, is in the charge's currency and says `REFUNDED`, its amount
  now counts in the refunded total and in the excess check, as an embedded entry with a malformed
  ID already did. The snapshot stays incomplete ("1 listed refund not named"). Identical copies
  count once. Copies that disagree cannot be settled by a read, so the largest amount any of them
  claims counts, and an excess still raises a discrepancy. When the charge itself embeds the same
  malformed ID for this charge, the embedded entry decides and the money counts once. Before, the
  row was counted in a gap and its amount dropped: SAR 2 reported nothing refunded, and SAR 11 on a
  SAR 10.50 charge raised no discrepancy.
- **A mada card token gets its PENDING 3-D Secure page (important 2).** Tap's card guide names mada
  among its cards and funds 3-D Secure charges from tokens. A `PENDING` charge whose source is a
  token (`object: "token"`, a `tok_` ID) with `payment_method` `MADA` now returns its unexpired
  `transaction.url`, like a card-scheme token. Whether the page answers the merchant's requested
  method is a separate check: a mada token answers an unrestricted or mada-only checkout, and a
  card-only (or other method) request that gets it back fails with an identity error. A
  card-scheme token still answers unrestricted or card-only requests. A wallet token or any other
  `PENDING` source still gets no page. The exact combination is inferred from the guide; there is no
  recording of it.
- **A refund reply needs a well-formed refund ID (important 5).** `refund` now checks the whole ID
  of Tap's reply (`re_` followed by letters, digits, `_` or `-`) together with the object, parent,
  amount, currency and key. A reply that fails is an identity error that is not marked rejected, so
  the engine keeps the outcome uncertain and the money reserved instead of booking an operation ID
  it could never read again. The same check now runs wherever a full refund object becomes an
  operation (`fromTapRefund`), so a refund webhook with such an ID is refused too.
- **A duplicate copy that contradicts the refund adds no evidence (important 6).** When the charge
  lists one refund ID twice, each copy's money goes into the discrepancy's evidence only if the
  copy says it is a refund and is in the charge's currency. Before, a copy saying `object: "charge"`
  added its SAR 9 next to the refund's own read of SAR 1.
- **Free text redacts the same credential labels as structured fields (important 3).** The scrubber
  for messages and failure reasons now takes its labels from the same list that drops credential
  fields from bodies, so `passphrase=…`, `PIN: …` and `"cvv2": "…"` lose their values, as do
  two-word labels such as `card number: …`. Longer names also match at the end of a label
  (`client_secret`, `db_password`). The short ones (`pin`, `pan`, `cvv`) match only as the whole
  label.
- **Smaller fixes (nits).** A refund lookup no longer reads the matched refund a second time to
  confirm it: the search's own read is the confirmation, and when it has not read it yet, that read
  counts against the 25-read bound. A list page whose last row has a malformed ID is not used as a
  cursor: the snapshot is incomplete with a reason that does not quote the ID. A JWT-shaped
  provider code now becomes `[redacted]` in `providerCode`, the same check the body already got;
  documented codes such as `1251` are unchanged.

## Round 13 engine design (2026-12-03)

- **A refund lookup returns the charge it read (finding A).** `findRefund` now returns `order` in
  every answer made after the charge read: the charge's state, with the refunds the search read on
  their own (`GET /v2/refunds/:id`, the confirmation included) booked as their own reads. The search
  reads the refund list to find one key, not to settle every listed refund as `fetchOrder` does, so
  this order is always `incomplete` ("read by a refund search: listed refunds it did not read
  individually are not included"): the engine books it in the lookup's write and keeps discovery
  due. A charge read that fails, or a charge the adapter cannot map, returns no order. Before a
  refund is sent again, the engine verifies the balance with this order instead of a second read.
  (**Superseded in round 14:** the order is built by the same discovery as an order read, and an
  incomplete lookup order makes the engine read the order before a re-send.)
- **Refunds report when Tap created them (finding C).** `PaymentMoneyOperation.createdAt` is the
  refund's top-level `created` (epoch milliseconds, as a string or a number) as ISO 8601. Detail
  reads, create replies, replays, webhooks and embedded copies carry it (fixture-verified); list
  rows are documented to, but no recorded list shows it, and the schemas allow it to be missing. It
  is read only when it is a safe integer between 2000 and 2100 in milliseconds (a value in seconds
  reads as 1970 and is refused). When the copies of one refund that state it disagree, it is absent.
  The engine uses it so that a refund made after a block's hold rose never explains older money:
  that covers the case above where one read shows a newer refund while an older one is missing.
  (**Superseded in round 14:** no read clears an unexplained hold, so `createdAt` is informational.)
  Refund webhook events do not carry it: the engine's clearing passes use reads, not webhooks.
- **Unreadable refund IDs carry their money on a marked exit (finding C).** The duplicate, the
  refunds-on-an-uncaptured-charge and the excess exits now carry what refunds with an unreadable ID
  claim as `PaymentProviderError.unexplained.refundMinor` (each distinct ID once, the largest
  success among disagreeing listed copies, an embedded entry deciding for a listed copy of its ID).
  Those IDs are never booked, named or carried as evidence, so nothing is counted twice. A
  snapshot that is not rejected already reports that money in its refunded total beyond what it
  lists, which the engine holds the same way.

## Review round 14 (2026-12-04)

- **A refund lookup's order is built like an order read (blocker 1).** The round-13 search order
  booked only the refunds the search read individually, so a dashboard refund the list showed beside
  the engine's was dropped, and a detail that disproved the request's amount was lost. The search
  now passes its charge, its refund list and its own reads to the same discovery `fetchOrder` uses
  (`discoverRefunds`: ownership, conflicts, contested copies, the shared read cap), so every
  undisputed listed refund and every attributable read is booked, matched or not. The order stays
  `incomplete` ("read by a refund search for one request: the order's own read confirms the rest"):
  the engine keeps discovery due and reads the order before any re-send. A money discrepancy in that
  order is thrown, as `fetchOrder` throws it (important 6), instead of returning an inconclusive
  answer without it. An order ID that is not a Tap charge ID is never read or quoted (nit).
- **The refund recovery returns what it read.** After an uncertain create, `refund` searches the
  charge; the order that search read now travels with the answer, on the result when the refund is
  found and on the thrown error otherwise (`withObservedOrder`, keeping its classification), so the
  engine books a sibling such as a dashboard refund in the same write as the outcome.
- **A paginated refund list is checked once more (blocker 2).** Pages are separate requests with no
  shared snapshot, so a list read over several pages can show an older refund's later state while
  missing a refund created between the pages. After a list that took more than one page, the first
  page is read again; a refund ID above the earlier head (or the head gone) marks the snapshot
  incomplete ("the refund list changed while its pages were read"). A one-page list, the ordinary
  case, costs no extra call.
- **No mode read for rows naming this charge (engine decision 3).** A listed refund naming this
  charge is in the charge's mode: the charge was read with this key (the client checks its mode),
  and the client refuses a list row stating the other mode. A settled row is booked as listed
  whether or not it states `live_mode`. Before, every row without the optional mode needed its own
  read, so a charge with more than 25 such refunds could never be read completely and its block
  could not be lifted. Unsettled rows are still re-read, and the engine's hint
  (`ProviderContext.knownRefunds`) gives the reads to refunds it does not already know in the listed
  state and amount first, so a charge with more refunds to verify than one pass allows finishes
  over a few passes. **Superseded by F11-1 (live sandbox round 11):** a settled row the charge does
  not embed is booked without its own read only when the same pass corroborates it; see *Live
  sandbox round 11 (F11-1)*.
- **The charge's refund summary is never money (important 1).** When `refunds.summary.refund_amount`
  reads cleanly for this charge (exact decimal, `charge_amount` and the remaining amount consistent)
  and exceeds the refunds the read identifies, the snapshot is marked incomplete with that reason.
  The aggregate is never added to the refunded total and never becomes unexplained money: it would
  count again the refunds it sums once they are identified, and no recording shows a positive one.
- **An unreadable refund ID claims once (important 4).** Its claim is the largest valid success
  across its embedded entries and listed rows together, whatever their order or location; a
  repeated embedded entry is still a duplicate discrepancy.
- **Creation times need every copy to agree (important 7).** `createdAt` is set only when every
  comparable copy the read saw (listed rows, embedded entries, the refund's own read) states the
  same `created`; any disagreement leaves it absent. It is informational: since round 14 no read
  clears an unexplained hold, so it never decides money.
- **No payer identity in `raw` (important 2).** An order snapshot's `raw` (`fetchOrder`, lookups,
  observed orders) is a minimal copy: the charge's IDs, object, status, amount, currency and mode,
  and each embedded refund's ID, status, amount and currency. The engine never stores or returns it.

## Review round 15 (2026-12-04)

- **Complete means no money is omitted.** States may lag toward pending, never the reverse. A later
  copy of a refund that only moved forward (pending to `REFUNDED` or `FAILED`, the same amount) is a
  fresher observation: it stands for the refund and the snapshot stays complete. Any other change
  (another amount, a settled copy now pending) makes the copies contested; the refund's own read
  settles them, and the snapshot is a gap ("changed between reads").
- **Pending rows are not read on their own (engine 8).** A listed row naming this charge is used as
  listed, settled or not; a pending one keeps its money reserved. The snapshot needs no read to omit
  no money, so a charge with 26 or more pending refunds reads completely and its block can be lifted.
  A row in another currency, contested copies and an embedded entry in another state are still read.
  (F11-1: pending rows still need no read; a settled row the charge does not embed needs the pass's
  corroboration or its own read.)
- **The first page's second read keeps what it shows (engine 5, adapter B2).** After a list that took
  more than one page, the first page is read again and compared whole: rows above the earlier head
  join the result (they are money, never discarded) and make the snapshot a gap; rows it shows again
  are compared with the copies read first (forward state changes are fresher; other changes contest
  the ID); a head no longer on the page, or a failed second read, is a gap. The second read's
  creation times join the agreement check for `createdAt` (nit).
- **Incompleteness has a kind.** A withheld embedded entry, an unreadable row, a summary above what
  the read identifies, a failed page or second read, or a refund that changed between reads is a
  `"gap"`. A refund search's order and a create response that carries money are a `"scope"`.
- **The 1,000-refund bound (adapter B4b).** Discovery reads at most 20 pages of 50. A list cut there
  is a `"limit"`: an operator may lift a block on it, audited as `partialRead`. When the settled
  refunds the read identifies already reach the capture, nothing more can carry money, so the read
  is complete even past the bound (1,001 settled refunds that refund the whole charge converge).
- **An uncaptured charge with listed refunds is read again (adapter B3).** A refund lookup whose
  charge read is not captured while the list shows refunds of it reads the charge once more, then maps
  that read whatever it shows: a charge still not captured raises its typed discrepancy naming every
  refund with its evidence, instead of dropping them.
- **An impossible summary is corrupt data (nit).** A refund summary above the charge's own amount is
  ignored as corrupt data: it is neither a discrepancy nor a sign of missing rows.
- **The create response is an observation (engine 2).** `createCheckout` returns the charge it showed
  as `order` (a `"scope"` once it carries money: refunds only the list shows are not in it), and the
  engine books it in the write that binds the checkout, so a same-key replay of a charge already
  refunded keeps its refunds even when the verification read lags.
- **Webhook routing passes its read on (engine 7).** `resolveWebhookTarget(payload, ctx)` returns the
  refund it read and validated as `refund`; the engine applies it after checking the order and the
  currency.
- **IDs are checked before any request (nit).** `fetchOrder` refuses a malformed charge ID with
  `INVALID_RESOURCE_ID`, and the not-found message never quotes the caller's value.
- **Minimal `raw`, no payer identity in errors (adapter I3).** The observed `raw` keeps only embedded
  refunds that describe a refund of this charge; error bodies lose customer objects, names, emails,
  phones and IPs.

## Review round 16 (2026-12-04)

- **The 1,000-refund limit (adapter I5, engine 3, Neon 1).** Discovery reads at most 20 pages of 50.
  At that bound the first page is read once more: when it shows the same head and the same rows, the
  read is a `"limit"`; a moved head, a new row or a failed second read makes it a `"gap"`. A refund
  summary above what a read cut at the bound identifies is a `"limit"` too: the unread tail explains
  it. A `"limit"` is never a gap. It lets an operator lift a block (`admin.resolveDiscrepancy`,
  audited as `partialRead`), but it does not clear a block by itself, does not end discovery, and
  never lets a refund be re-sent unattended. Discovery stays due and backs off to one read every 6
  hours. There is no resume cursor: every read starts at the newest refund, so refunds older than
  the newest 1,000 are never booked from the list (a 1,001st refund of one unit stays unbooked), and
  reading again from the head cannot promise to find an older list-only refund past the bound. Tap's
  own ceiling still refuses a refund that money would make excessive. An operator books the refunds
  past the bound by ID with `admin.verifyRefunds` (round 17).
- **The repeated first page keeps every new ID (adapter B2).** A row on the second read of the first
  page that the first read did not return is kept wherever it sits on the page, and any change in
  which rows the page holds is a `"gap"`.
- **Opposite final states are a gap (adapter I8, engine 4).** Copies of one refund that disagree on
  a final state (`REFUNDED` in one, `FAILED` in another) book it pending and make the snapshot a
  `"gap"`. A pending copy beside a final one is still a forward change: the final copy stands, and a
  lagging pending detail never replaces a listed success.
- **An uncaptured lookup carries its list failure (adapter I4).** A refund lookup whose list read
  failed reports it as a `"gap"`; a success behind an unreadable ID stays unexplained money.
- **A routing refund survives a failed charge read (engine 5).** The refund a signed delivery's
  routing read verified is booked even when the plugin's own read of the charge then fails; the
  delivery stays retryable.
- **A newer refund can be listed before an older one (adapter I10, residual).** If Tap's list ever
  exposes a newer refund while an older one is not yet visible, a read can pass every check and still
  miss the older refund. A refund the order already knows (`knownRefunds`) that the list omits is
  read on its own and booked only from that read. A refund the plugin has never seen that the list
  does not show yet is found by a later read; the plugin cannot detect it sooner.
- **Minimal projections (adapter I1, I2).** The webhook inbox stores `tapWebhookProjection(payload)`
  and each event's `raw` is the same projection: IDs, object, status, amount, currency, references,
  response codes, the source's type, the `gcc_*` metadata and the refunds' own fields, never the
  customer, the card holder or free-form text. A refund result's `raw` is `tapRefundRaw(refund)`.
- **No caller values in messages (adapter I6).** The charge search's reason does not quote the order
  reference. `fetchRefund` refuses a malformed charge or refund ID locally, and its not-found message
  quotes neither.

## Review round 17 (2026-12-04)

- **Opposite final states in any copies (engine B3, adapter B3).** The rule now covers all three
  sources: the charge's embedded entry, the list (the second read of its first page included) and
  the refund's own `GET /v2/refunds/:id`. When any copy says `REFUNDED` and another says `FAILED`,
  the refund is booked `pending` at the success's amount, the money stays reserved, the success
  counts against the capture, and the snapshot is a `"gap"`. No copy outranks another: a detail
  that says `FAILED` does not release a listed success, and a detail that says `REFUNDED` does not
  settle a listed failure, until a later read shows the copies agree. This holds when the detail is
  unavailable and the success came only from the list or its repeat page. A pending copy beside an
  agreed final one is still a forward change. **Superseded (round 21):** do not wait for a
  later agreeing read. Opposite final states freeze the refund, and an operator settles it with
  `admin.resolveRefund`, naming the refund's current `generation`.
- **A known refund the list omits (engine I1, adapter B4).** A refund the order already books
  (`knownRefunds`) that neither the charge nor a list read to its end shows is read on its own. When
  that read fails, or the read budget (`MAX_REFUND_READS`, 25 per call) leaves it unread, the
  snapshot is a `"gap"` naming it, never complete. The hint is still never booked on its own.
  **Superseded in round 18:** a budget that leaves it unread is a `"limit"`; a failed read stays a
  gap.
- **The repeated head must be the same page (adapter B5).** At the bound and after any multi-page
  list, the second read of the first page must show the same rows, in the same order, the same
  number of them and the same `has_more`. A shorter page (1 of 50 rows) is a `"gap"`; a refund
  summary above what the read identifies counts as `"limit"` only after this check passes. (Round
  18: `has_more` is compared as sent, presence included.)
- **Unreadable IDs on the repeat page (adapter I2).** A row whose ID is not a Tap refund ID that the
  repeat page shows again joins that ID's other copies: the largest credible success among them is
  counted once as unexplained money, and the snapshot stays a `"gap"`.
- **One state for a keyed lookup (adapter I3).** `findRefund`'s `found.operation` and a lost refund
  POST's recovered result carry the state the order selected from every checked copy (a listed
  success over a lagging pending detail; pending for opposite finals), with the confirmed read's
  identity and amount.
- **Projections without free text (adapter I4).** The webhook projection keeps the response code
  only (never `response.message`, and no `response` at all without a code), the one metadata key
  the plugin reads back (`gcc_expiry_minutes`; any other key, `gcc_*` included, is dropped: account
  webhooks also see charges made elsewhere), and the refund summary's scalar money fields
  (`refund_amount`, `charge_amount`, `refunded_count`, the remaining amount). An event mapped from a
  delivery therefore reports a declined charge's reason as its response code alone; the order's own
  read still carries Tap's message. The plugin projects stored rows again on read.
- **Booking the tail (engine I4).** `admin.verifyRefunds({ refundIds })` reads each named refund
  with `GET /v2/refunds/:id` (at most 50 per call), checks it belongs to this charge and currency,
  and books the verified ones in one guarded write with an audit entry. It never sends money and
  never lifts a block; the unattended re-send guard on a `"limit"` read stays.
- **Contact details in diagnostics (adapter I6).** Every outward diagnostic string (log lines, error
  messages, transport exception messages) has emails and GCC mobile numbers redacted, written
  plain, with `+`/`00`, or in groups (`055 123 4567`). IDs, amounts, epochs, timestamps, BINs and
  authorization codes stay. A bare 11-12 digit run shaped like a mobile number is redacted too (an
  accepted false positive).

## Review round 18 (2026-12-04)

### Merchant ownership

`TapOptions.merchantId` is now checked everywhere a Tap object reports its account (`merchant.id`,
a string or a number; never the merchant's own refund reference, `reference.merchant`):

- **Refund reads.** `fetchRefund` refuses a refund whose `merchant.id` is another merchant's with an
  identity refusal (`PaymentProviderError.foreign`), so `admin.verifyRefunds` reports it `foreign`
  and books nothing. A refund that states no merchant is proven through its parent: the adapter
  reads the order's charge (`GET /v2/charges/:id`), which must be that charge and not another
  merchant's. When that read fails, the refund is unreadable (`unreadable`, not booked).
- **Order reads.** A charge read that reports another merchant is refused as an identity refusal. A
  charge that states no merchant is the order's own by its ID (the plugin created it). A listed row
  or an embedded entry of the order's charge that reports another merchant is never booked on its
  own word: it is settled only through its own read, and that read refuses it, so the row is left
  out (or the entry withheld) and the snapshot is a `"gap"`, because such a row may stand for missing
  money. A row naming another charge stays another charge's refund, whatever merchant it names.
- **Recovery.** A refund search treats a keyed row of the charge that reports another merchant, and
  a read that answers for another merchant, as a gap: the lookup stays `inconclusive`. A checkout
  search skips a charge of another merchant whatever reference it carries.
- **Webhooks.** A refund delivery whose routing read reports another merchant (or, with `merchantId`
  set, states none) still routes to the charge it names, without the refund read: the order's own
  read decides, and discovery reports the gap above.
- **Without `merchantId`** nothing is checked against a merchant: behaviour is unchanged.

Set `merchantId` on a key shared by several sub-merchants. A refund GET whose `merchant.id` names
another store was accepted before this round.

### Other round 18 changes

- **Opposite finals with different amounts (adapter B3).** The positive claim is computed first,
  from the copies that are individually credible as this charge's refund (its object, its charge,
  its currency, no other merchant): when any says `REFUNDED` and another `FAILED`, the largest
  success is reserved once, booked `pending` with `disputed: true`, whatever else the copies
  disagree on (a SAR 1 failure and a SAR 2 success reserve SAR 2). When the copies disagree on the
  keys (`reference.idempotent`, `reference.merchant`), the reservation carries none. Agreement on the
  rest is required only for the ordinary agreed-state path. The engine keeps a disputed refund
  reserved, with no terminal callback, until an operator records what it settled with
  `admin.resolveRefund`, naming the refund's current `generation` (`openRefunds[].generation`). No
  read resolves it, however complete or consistent (round 21, freeze and decide; round 19 also let a
  complete read planned after the dispute settle it; design, *Disputed refunds*).
- **A known ID shown only under another charge (adapter I1).** Only attributable evidence covers a
  known refund the indexes omit: a listed row placing it on this charge, the charge's entry, or its
  own read. A row of another charge with the same ID no longer stops the direct read.
- **The detail budget (engine I2, adapter I5).** A known refund the indexes omit that the budget of
  25 refund reads per order read leaves unread is now a `"limit"` (a documented work bound: the
  audited lift may take it, and `verifyRefunds` books it); one whose own read failed stays a
  `"gap"`. The reads rotate across passes: the provider instance remembers, per charge (at most
  1,000 charges, the oldest forgotten first), the last known ID it read, and starts after it in ID
  order, wrapping around. With unchanged indexes every known ID is read within ceil(n / 25) passes.
  The rotation is in memory: a restart starts it again from the first ID, and no proof rests on it.
  Round 19: the guarantee holds only on a stable instance that keeps its cursor and has the budget;
  unknown listed IDs rotate the same way, and an exhausted budget never confirms a row.
- **Raw `has_more` on the repeated head (adapter I4).** The second read of the first page must send
  the same `has_more` as the first: present or missing, and its value. An explicit `true` that comes
  back missing is a `"gap"`, whatever the page-size default would infer; the default still drives
  ordinary traversal.
- **Projection values (adapter I2).** `transaction.expiry` keeps only `period` and `type`, and every
  kept scalar is checked for its type and domain (IDs, statuses and codes as tokens, amounts as
  numbers or decimal strings, references without control characters, `gcc_expiry_minutes` as one or
  two digits). An object with nothing left is left out.
- **IP addresses in diagnostics (adapter I3).** IPv4 and IPv6 addresses are redacted in every
  outward free-text diagnostic, transport exception messages included.
- **Identity refusals are `foreign`.** Every response that is not the object asked for (another ID,
  another charge, another merchant) is an identity refusal (`PaymentProviderError.foreign`):
  `verifyRefunds` reports it `foreign`, not `unreadable`.

## Review round 19 (2026-12-04)

- **The summary no longer corroborates (adapter blocker 1).** A charge whose refund summary covered
  the total let a new settled list row be booked under an ID Tap does not know, in a complete read.
  Now a new list-only row is booked without its own read only when the charge embeds that ID or the
  engine already books it in exactly that state and amount; otherwise its own read, checked for its
  ID, charge, currency and merchant, is the only thing booked. The summary only detects missing
  money. See *Live sandbox round 11* below for the rule in full. Cost: one refund read per new
  list-only refund per pass until it is booked; once the engine books it, later passes read it no
  more.
- **Pending and failed list rows (adapter important 3).** The same rule covers a new pending row (it
  would reserve money) and a new failed row (it would end a command). Until its own read answers, the
  row is left out and the read is a `"gap"`, so the observation stays visible.
- **Merchant checks on a checkout replay (adapter blocker 2).** Every charge-to-order mapping,
  a replayed create and its binding write included, checks the charge's merchant (`merchantId`) and
  each embedded refund's. A charge or entry of another merchant is withheld, never attributed, and a
  verified read is arranged instead.
- **Embedded failure beside a listed success (adapter blocker 5).** When the charge's entry and a
  listed copy show opposite finals, one `pending` operation with `disputed: true` reserves the
  largest success attributable to this charge, before any copy matching, and the read stays a gap.
- **Repeated head with a merchant change (adapter important 1).** With `merchantId` configured, the
  repeated first page's copies are compared with their normalized merchant, so a row whose merchant
  changed between the two reads is a disagreement, not the same copy.
- **Keys on the detail path (adapter important 2).** A refund's own read and its listed copies must
  agree on `reference.idempotent` and `reference.merchant`; when they do not, the booked operation
  carries neither key, so a disputed key never settles a command.
- **Rotation of unknown listed IDs (adapter important 4).** See above: the budget's leftovers rotate,
  and an exhausted budget is a gap, never a confirmation.
- **`has_more: null` (adapter nit).** The repeated head compares the raw field: `null`, missing and a
  boolean are three different answers, so a page that once said `has_more: null` and once omitted it
  disagrees.
- **Projections (adapter important 6).** Object IDs must have Tap's shape (a lower-case prefix, `_`
  and a body of letters, digits, `_`, `.` and `-`); another value is stored as `"[invalid id]"`,
  behind the `chg_`, `auth_` or `re_` prefix it started with (`"re_[invalid id]"`), so the delivery is
  still recognized and its ID refused. Source IDs keep Tap's `src_…` shape or the redacted
  `tok_[redacted]`. The expiry unit keeps only `MINUTE` or `HOUR` (any case); another unit is stored
  as `"unrecognized"`, which the deadline reader treats as unreadable, as it treated the original. An
  embedded refund with nothing left is stored as `{ "id": "[invalid id]" }`, never `{}`. The
  references (`reference.order`, `reference.idempotent`, `reference.merchant`) stay verbatim: they are
  routing values the plugin wrote or the merchant chose.
- **Diagnostics (adapter important 5, nit).** An IPv6 address right after a field label
  (`payer_ip:2001:db8::1`) is redacted; clock times, MAC-like runs, IDs and a value labeled a version
  (`version=1.2.3.4`) are kept.
- **Unshown holds do not replan (Neon N2).** A pass that raises the unshown-refund hold itself does
  not read the order again: the phantom in *Live sandbox round 11*, step 3, is read once per pass.

## Review round 20 (2026-12-04)

- **Contradictory rows are not identity (adapter blocker 1).** Two list copies of a new ID, one
  settled and one failed, used to book a `disputed` pending operation under that ID when its own read
  failed. Now nothing is booked under such an ID unless the charge's entries carry it, the engine
  already books a refund of that ID, or its own read answers. The claimed success is held as
  unexplained money: it counts in `refundedAmountMinor` with no operation behind it, so the engine
  raises its `discrepancy.unexplained` hold, and the read is a `"gap"` naming the ID ("its listed
  copies show opposite final states, and no entry of the charge, earlier booking or own read
  identifies it"). Once a later pass identifies the refund it is booked normally; the unexplained
  hold stays until an operator lifts it with `admin.resolveDiscrepancy`, whose audit compares it with
  what the pass listed.
- **An unrelated row does not suppress a dispute (adapter blocker 2).** Opposite final states are
  taken from the copies individually attributable to this charge (a refund object naming this charge,
  in its currency, reporting no other merchant) before the other copies are judged. A copy of another
  merchant no longer drops the reservation of an embedded refund whose entry and owned listed copy
  disagree; its amount is not part of the claim, and the claim counts once.
- **A final state keeps only agreed keys (adapter blocker 3).** When a refund's own read still says
  pending and a listed copy of the same amount already shows it settled, the settled state is booked
  (states only move forward), with the read's request keys only when every listed copy showing that
  state states the same keys. Otherwise the operation carries neither key and the read is a gap, so
  the next pass reads it again.
- **Keyed answers agree with their order (adapter important 1).** `findRefund` and the recovery of a
  refund create return the matched refund only when the order they carry books it at the same amount,
  not `disputed`, and under the same key. Otherwise the lookup is `inconclusive` (a recovery keeps the
  money reserved and replays the same key later) and carries the order, so the engine books the
  disputed claim.
- **Another merchant's malformed row (adapter important 2).** A listed row whose ID is not a Tap
  refund ID and that reports another merchant claims nothing: it never enters the refunded total or
  the excess check. The read names it as a gap ("… reports another merchant and has an ID that is not
  a Tap refund ID: left out").
- **Webhook ownership (adapter important 3).** The webhook projection keeps `merchant.id` (trimmed;
  another stated value becomes `"[invalid id]"`) on the charge, each embedded refund and a refund
  delivery. With `merchantId` configured, the provider's verification, projection and canonical
  mapping drop every embedded refund that reports another merchant, and a charge or refund that
  reports another merchant keeps only its identity, its parent and
  `merchant: { id: "[another merchant]" }`, and maps to `updated` alone. `onPayload` and the canonical
  events never carry another merchant's refund.
- **Every attempted read moves the cursor (adapter important 4, residual s2).** The rotation of
  unknown listed IDs records every attempted read of a listed ID, a contested ID's read included,
  before it is made; a read that fails still uses its turn. Coverage limits: the cursor lives in the
  provider instance's memory (a restart starts again from the first ID, and at most 1,000 charges are
  remembered, the oldest forgotten first), and the 25-read budget is shared with known refunds the
  lists omit and with a search's own reads, so a pass that spends it elsewhere advances the rotation
  less. No proof rests on the rotation: an unread row is always a gap.
- **ID grammars in the projection (adapter important 8).** A signed object's ID (`chg_…`, `auth_…`,
  `re_…`) is kept only in the native grammar the mapping admits (letters, digits, `_` and `-`), so
  `re_Jane.Doe` becomes `re_[invalid id]`. Other objects' IDs keep a lower-case prefix and a body
  without dots. A source ID is a `src_` source named by lower-case letters and digits in segments
  joined by `.` or `_` (`src_all`, `src_sa.mada`, `src_kw.knet`, `src_apple_pay`) or `tok_[redacted]`;
  anything else (`customer_Jane.Doe`) is `"[invalid id]"`. Every recorded delivery ID and source
  survives.
- **Diagnostics (adapter importants 6 and 7).** `server=192.0.2.17` is redacted: only a whole
  `version` or `ver` field name keeps a four-part version. An IPv6 address behind an all-hex label
  (`fe:2001:db8:1:2:3:4:5:6`) is redacted with its label, and the scan's work is bounded.
- **A gap or a disputed refund (nit).** An `incomplete` reason naming an ID "left out" (not confirmed
  by its own read, the budget ran out, or opposite finals with nothing identifying it) means the
  snapshot does not know which refund that is: nothing is booked under the ID, and the money it may
  carry is either missing or, for opposite finals, held as unexplained money. A refund whose ID is
  identified but whose copies disagree on the final state is one `pending` operation with
  `disputed: true` at the largest claimed success, reported "kept reserved: copies of it … show
  opposite final states". It appears in `openRefunds[].disputed`, and only `admin.resolveRefund`
  settles it, naming the dispute's current `generation` (`openRefunds[].disputed.generation`); a
  stale or missing generation answers `409 DECISION_STALE` with the current scope. No read settles
  it, however complete (round 21).

## Review round 21 (2026-12-04)

- **Two refunds with one request key are no answer (adapter blocker 3).** A keyed lookup
  (`findRefund`) and the recovery of a refund create now scan the first page's second read too, so a
  refund that carries the request's key under another ID there is one more candidate. When the order
  the answer carries books another refund under the same key, the answer is `inconclusive` ("refunds
  A, B carry this request's key"): one command cannot have two outcomes, so neither is one. A
  recovery keeps the money reserved and replays the same key later; the engine books what the order
  shows.
- **The final state's own source decides the keys (adapter blocker 4).** When a refund's own read
  is still pending and another copy supplies the settled state, every copy supplying that state is
  compared with the read's keys, the charge's embedded entries included whether or not they carry
  `charge_id` (recorded summaries usually do not). An entry that states no key is neutral; one that
  states another key withholds the keys, the operation carries none, and the read is a gap. A keyed
  lookup on such a refund stays inconclusive.
- **A foreign embedded entry does not erase an owned claim (adapter blocker 5).** Discovery
  identifies a listed refund through the charge's entries only when at least one entry under that ID
  is individually credible (this charge, its currency and mode, no other merchant). An entry of
  another merchant names nothing, so two owned list rows with opposite final states and an unreadable
  detail still hold their claimed success as unexplained money (`discrepancy.unexplained`), and the
  mapping keeps any claim it could not tie to a booked operation unexplained.
- **A wrong-currency embedded entry does not name a disputed refund (adapter blocker 6).** The same
  credibility rule applies to the opposed-claim branch: a KWD entry under a SAR charge identifies
  nothing, so no named `disputed` operation is booked from it; the claim stays unexplained until an
  entry, an earlier booking or the refund's own read identifies it.
- **Every refund that needs a read takes its turn (adapter important 4).** The rotation now covers
  every listed ID that needs a read, a refund the engine already books included when its copies
  conflict (a repeated page showing another state, an entry that disagrees). Only an exact,
  uncontested booking (every copy as the engine books it, nothing in conflict) needs no read and
  stays out of the rotation, so it still costs no detail request. Coverage limits, as in round 20:
  the cursor lives in the provider instance's memory, so a restart starts again from the first ID and
  at most 1,000 charges are remembered (the oldest forgotten first); separate instances (serverless
  workers, several processes) keep separate cursors; and the 25-read budget is shared with known
  refunds the lists omit and with a search's own reads. No proof rests on the rotation: an unread
  row is always a gap.
- **An authorization as a charge source (adapter nit 1).** Tap names the authorization as the source
  of a capture of authorized funds. The projection keeps a source ID that is an `auth_…` ID in Tap's
  native grammar (`auth_TS015320221616g5FJ0906442`); an `auth_` prefix with a dotted body is still
  `"[invalid id]"`, and spent card tokens are still `tok_[redacted]`.
- **A foreign delivery keeps only routing fields (adapter nit 2).** With `merchantId` configured, a
  charge or refund delivery that reports another merchant is projected to its `id`, `object`, a
  refund's `charge_id`, and `merchant: { id: "[another merchant]" }`; its status, mode, amounts and
  embedded refunds are dropped, and it maps to `updated` alone.
- **Where the projection lives.** `tapWebhookProjection` is internal; it is not exported from
  `better-auth-gcc-payments/tap`. Call `provider.projectWebhookPayload(payload)` on the `tap({ ... })`
  instance (it applies the configured `merchantId`), or pass `merchantId` to the exported
  `verifyTapWebhook(req, secretKey, merchantId)` and `toTapCanonicalEvents(delivery, merchantId)`,
  which apply the same projection.
- **Block reasons, quoted exactly.** Every block reason the engine writes itself starts with the
  exact prefix `gcc-payments: `: `gcc-payments: settled refunds booked but not shown by the provider:
  provider order <chg> no longer shows <re> (10 minor units); check them with verify-refunds and lift
  the block`, `gcc-payments: refunds would exceed the money captured on order …`, and
  `gcc-payments: refund <re> is disputed (its provider copies contradict each other); an operator
  decides it with resolve-refund`. A block raised from the adapter's own typed discrepancy keeps the
  adapter's message, which starts with `tap: `. The reasons quoted elsewhere in this guide without a
  prefix are the parts after it. Match on the structured fields (`discrepancy.unexplained`,
  `unshown`, `captures`, `refundIds`), not on the text.
- **Diagnostics (adapter important 5).** An IPv6 address followed by ordinary punctuation
  (`peer <address>: connection closed`) is redacted: the scan also tries an end before a trailing
  colon, within the same work bound as before.

## Review round 22 (2026-12-04)

- **Explicit keys are compared on the common path (adapter blocker 3).** Every refund operation the
  mapping books with request identity (`reference.idempotent`, `reference.merchant`) is checked
  against the copies of the same refund the read supplies: an owned entry of this charge, in the
  same state and at the same amount, that states another key withholds the identity from the
  operation (`withoutIdentity`), and the snapshot is a `"gap"` naming it. Embedded summaries often
  omit references; an omitted key is neutral, only an explicit other key disputes.
- **Final copies that disagree on the key are inconclusive (adapter blocker 4).** A keyed lookup whose
  final copies of one refund (its own read, a list row, an embedded entry) state different explicit
  keys answers inconclusive, never found, whichever copy came first.
- **The opposed-claim branches check keys too (adapter important 3).** The branch that books a
  disputed refund from opposite finals, and the state-only branch, carry a key only when every copy
  that states one agrees.
- **A repeated page gets the same checks (adapter important 4).** The second read of a page (`list.repeat`)
  runs the same row scan as the first: an unreadable ID or a row that changed its parent is a gap on
  either read.
- **One rotation for every read the pass plans (adapter importants 5 and 6, residual u4).** Every
  refund the pass would read on its own takes its turn in one per-charge rotation: listed IDs that
  need a read, IDs only the charge's entries contest (an embedded-only conflict), and known refunds
  the lists omit. The rotation orders them from the cursor, grants the first ones the budget allows
  (25 reads per order read, less any reads already spent), and records each attempted read before it
  is made, so a failed read still uses its turn. Fairness holds only within one warm provider
  instance and its budget: the cursor lives in that instance's memory (a restart starts again, at
  most 1,000 charges are remembered, separate instances keep separate cursors), and reads spent
  elsewhere in the pass leave fewer turns. No proof rests on the rotation: an unread row is a gap
  or, for a known refund at the bound, a `"limit"`.

## Review round 23 (2026-12-04)

- **A second refund claiming the key keeps a lookup inconclusive (adapter blocker 3).** The refund
  search and discovery record every explicit `reference.idempotent` that a credible copy states, by
  refund ID, as they gather the copies: listed rows of this charge (including the second read of the
  first page), the charge's entries (whether or not the list shows their ID), and individual reads.
  This happens before any booking withholds a disputed key. When a second refund ID claims the
  request's key, `findRefund` and a lost create's recovery answer inconclusive ("2 refunds (A, B)
  carry this request's key: each has a credible copy that states it"; round 24 wording). This holds
  even when that refund's list row states another key and its booking carries none. Each refund's
  money stays booked once under its own ID. Round 24 corrects one gap: the order these lookups
  attached could still carry the key on one claimant, and a command could complete from it. See
  round 24, adapter blocker 1.
- **One credibility test for charge entries (adapter important 1).** The mapping's key comparison
  uses the test discovery uses (`tapCredibleEntry`: no other parent or mode, a summary that agrees
  with the refund ID and the charge's currency, no other merchant). A KWD summary that states another
  key no longer withholds the key of a SAR refund whose own read and list row agree on it. The refund
  search uses the same test for the key claims above.
- **A charge summary stays a summary (adapter important 2).** Discovery keeps the source of each copy
  it gathers (list row or charge entry) and classifies copies by that source, never by whether a copy
  carries `charge_id`. A keyless charge summary that also names its parent is still neutral about the
  keys it omits, in the state-only branch and in the opposed-finals branch. A settled summary beside a
  pending keyed list row and read resolves to the keyed success, with or without the parent field.
- **Round 17's advice to wait is superseded (nit).** The round-17 paragraph on opposite final states
  now says that operators settle such a refund with `admin.resolveRefund` and the refund's current
  `generation`, instead of waiting for a later agreeing read.

## Review round 24 (2026-12-04)

- **A contested key completes no command (adapter blocker 1).** When credible copies give one request
  key to two or more refund IDs, discovery withholds that key from every claimant, in the listed and
  the individually read copies alike, and records a gap naming them. The attached order then carries
  no refund with the key, so a command's reply, recovery or lookup cannot complete from it, and the
  money of each refund stays booked once under its own ID. The search and discovery share one
  ledger of claims (`KeyClaims`; `KeyLedger` since round 25), so a claim seen during the search counts
  in discovery too.
- **A claim seen before a failure is kept (adapter important 1, review w4).** The claims ledger
  belongs to the caller, so a claimant discovery recorded before an exception later in the read, or
  before the final mapping fails, still makes the lookup inconclusive.
- **A found refund needs a mapped order (adapter blocker 4).** `findRefund` and a lost create's
  recovery answer `found` only when the order the search read could be mapped. Otherwise the
  refund's state across its copies cannot be checked, and opposite final states could pass as a
  success, so the lookup answers inconclusive ("refund X carries this request's key, but the order
  the search read could not be mapped").
- **A wrong-currency row is read, not trusted (adapter important 2).** A list row of the charge that
  states the request's key but fails the credibility test (another currency, say) no longer blocks a
  verified lookup or counts as a claim. The search reads that refund on its own. A detail in the
  charge's currency that states the key is a claim; a detail in another currency is a gap.
- Fixture refunds that tests synthesize now carry their own keys (`withOwnKey`): two distinct refund
  IDs whose copies state one key contest it. Repeated observations of one refund (its list row, the
  charge's summary and its own read) are one claimant and contest nothing. No recorded fixture has
  two refund IDs with one key.

## Review round 25 (2026-12-04)

- **An unverified suspect withholds the key (adapter blocker 1, completes round 24's important 2).**
  The key ledger (`KeyLedger`) now holds two kinds of evidence per key. Claimants are refund IDs whose
  credible copies state the key. Suspects are refund IDs whose other copies on this charge state it:
  a list row of the charge or a charge entry that fails the credibility test (another currency,
  merchant or object), or such a copy whose ID is not a Tap refund ID. A suspect is settled only by
  its own read, checked against the charge and its currency. A read that states the key makes it a
  claimant; one that states another key or none excludes it. While any suspect of a key is unsettled,
  the key has no owner. The refund search answers inconclusive. Discovery, on an ordinary refresh as
  well as on a lookup or a lost create's recovery, withholds the key from every refund and records a
  gap naming the claimant and the suspect. So the order attached to an error carries no operation with
  the key, and no command completes from it. Each refund's money stays booked once under its native
  ID. One helper (`recordListedKey`, `recordEntryKey`, `keyOwnership`) classifies copies for the
  search and for discovery, and `keyConflict` gives the same answer to the lookup and the recovery.
  A list row that names another charge is that charge's refund and never a suspect for this charge's
  key. The refund search still counts a keyed one as a gap in the list.
- **Currencies must agree before a match (adapter important 1).** `findRefund` and a lost create's
  recovery answer `found` only when the request, the charge and the selected refund's own read are in
  one currency. Equal minor units in two currencies (SAR 1.00 and KWD 0.100 are both 100) are not one
  amount. The comparison between the found operation and the order's booking of the same refund ID
  checks the currency as well as the amount. The other comparisons of minor units across copies
  already run only on copies checked against the charge's currency (the credibility test, the copy
  signature, and the currency check on a refund's own read).

## Review round 26 (2026-12-04)

One attribution resolver replaces the round 24–25 key ledger (`KeyLedger`, `recordListedKey`,
`recordEntryKey`, `keyOwnership`, `keyConflict` and the per-path key bookkeeping are gone). Every path
that books Tap refunds (an ordinary refresh, the refund search, a lookup, a lost create's recovery and
the order an error carries) reads into one pass and decides from it.

- **One pass, one read cache (adapter important 2).** A pass (`RefundPass`) holds the charge (the
  last read of it), its refund list and every refund GET it attempted, by ID, failures included. A
  refund is read at most once per pass, whichever path asks first: a failed read is not retried until
  the next pass, and every read counts against one budget of 25 (`MAX_REFUND_READS`). The case the
  review measured (a wrong-currency sibling absent from the list whose read fails) now costs one GET,
  not three.
- **Every copy is collected before deciding (adapter blockers 1 and 2).** `keyStatements` lists every
  copy on the charge that states a request key (`reference.idempotent`), with its source: a list row,
  the list's reread of its first page, a charge entry, a row that names another charge, a refund's own
  read, or a read the adapter rejected (another currency, charge or object). A statement is never
  dropped for being unusable: usability decides what money books, never whether a claim counts. So a
  sibling whose own wrong-currency read is the first copy to state the key is a claimant, and its KWD
  amount stays off the SAR order.
- **One pure decision per key.** `decideKey` turns the statements into one decision: `owner` (a single
  claimant, not doubtful), `contested` (two or more claimants with usable copies of the key) or
  `unresolved`. A claimant is doubtful when no usable copy of it states the key, when any copy of it
  that states the key is unusable, or when any copy of it states another key. The search, discovery,
  an ordinary refresh, the lookup, recovery and every attachment use the same decision.
- **A contradicting copy withholds the key (adapter blocker 2).** Even with an owner, the key is
  withheld when any copy of that refund contradicts its identity (`copyContradiction`): a list row
  naming another charge, in another currency, of another object or merchant; a charge entry that is
  not credible; its own read answering for something else, in another currency, or stating no request
  key; or copies showing different amounts. The refund's money stays booked once under its native ID,
  without the key, and the read reports a gap.
- **A foreign-charge row makes the key unresolved (adapter blocker 3, residual y1).** A list row that
  names another charge and states this request's key is a claimant whose copies are unusable for this
  charge. While it is shown, the key is unresolved on an ordinary refresh as well as on recovery:
  the local refund keeps its money under its native ID, without the key, and the foreign money never
  books on this order.
- **Positive identity completes a command.** A lookup, a lost create's recovery, and the order
  either one carries, complete the request's command only when `completionVerdict` holds: the key has
  one owner, the refund search vouched for every refund (no scan gap), the request and the charge are
  in one currency, no copy contradicts the owner, and the owner's own read in this pass states the key
  and agrees on native ID, charge, currency and amount. The confirmation read is made only when the
  decision names an owner and the search found no gap. An ordinary refresh needs no detail GET: it
  keeps a key for a refund the decision names as owner when no copy contradicts it, so the
  zero-detail-read cost of ordinary partial refunds is unchanged. *Corrected in round 27:* that
  refresh key rests on list and charge copies alone, which do not prove the refund is the request's,
  so it now travels as observed and completes no command. Round 26's "no scan gap" also missed a
  visible refund whose read failed during discovery; see round 27.
- **The final order's currency is checked last (adapter important 1).** `lookupAnswer` checks, after
  the verdict, that the order read last (a charge reread during discovery included) is in the
  operation's currency before it looks for the booking of the selected refund, then that the booking
  agrees on amount, currency and key, and that no other operation carries the key. A charge that
  rereads in KWD after a SAR confirmation answers inconclusive.
- **Rewritten expectations.** Earlier rounds' tests that let a refund keep a key while one of its
  copies stated another key, or was in another currency, now expect the key withheld and the read
  marked `"gap"` (money unchanged); each carries a "Rewritten in round 26" comment. Synthesized
  foreign noise rows in `provider.test.ts` now carry their own keys (`withOwnKey`): a noise row that
  states the request's key is, by this round's rule, a claimant.
- Tests: `tests/payments/adapters-r26.test.ts` ports the review's six reproductions and five
  controls, and adds a seeded property test (400 scenarios across refresh, lookup, recovery and the
  error attachment) whose oracle withholds a key whenever any copy doubts it and completes a command
  only with positive identity.

## Review round 27 (2026-12-04)

- **Observed versus confirmed attribution (adapter blockers 1 and 2).** Every refund operation the
  adapter returns now says how far its request key is established
  (`PaymentMoneyOperation.requestKeyAttribution`). A key is confirmed only where the pass positively
  identifies the refund as the key's one owner: the key's decision names it, the pass vouched for
  every refund it could see, no copy contradicts it, and the refund's own read in this pass states
  the key (for the request's own key, the command's whole `completionVerdict`). Every other key is
  marked `"observed"`: a plain refresh's keys (it reads no detail when the indexes agree), other keys
  on a lookup's order (unless that sibling's own detail read in the same pass positively identifies
  it as the key's one owner, under the same rule), a refund read on its own (`fetchRefund`, a named reconcile) and a webhook's
  routing read (`resolveWebhookTarget`). The money of an observed operation books as before, once
  under its native ID; the engine completes no command, proves no failure and answers no lookup from
  it. When a refresh, a webhook or an admin reconcile shows a pending command's key only as observed,
  the engine runs the sweep's lookup for that command inline, never re-sending.
  - The z2 case: after a lost reply, the list gives an independent SAR 2.00 refund the pending
    command's key while that refund's own detail names another request. The lookup answers
    inconclusive, the refresh books the 2.00, and the command stays pending.
  - The z1 case: a signed refund webhook whose routing GET, or the reconcile GET for the named ID,
    shows the disputed key no longer completes the unexecuted command; the native money still books.
- **Every charge read counts (adapter blocker 3).** A pass keeps every read of the charge
  (`RefundPass.charges`). Identity checks (the key statements, copy contradictions, unlisted entries)
  use the entries of all of them, so a claimant shown by an earlier read stays a claimant after a
  reread drops it. The latest read alone decides balances and the final currency.
- **What discovery could not read is recorded before any verdict (adapter important 1).** A visible
  refund that discovery left unread, withheld or could not read (a detail GET that failed) is
  recorded as a scan gap before the request's verdict and before any key is confirmed, so a lookup
  over a pass with an unreadable sibling answers inconclusive, not found. The search's own scope
  marker (`SEARCH_ORDER_INCOMPLETE`, set on every search order because a search reads one charge) is
  kept distinct: it goes on the order only and never counts as a scan gap.
- **Costs.** Unchanged for ordinary traffic: two partial refunds with distinct keys cost one charge
  GET, one list POST and no refund-detail GET; a found lookup costs one detail GET for the owner. A
  command whose key a refresh only observes costs one lookup on that refresh, as the sweep would.
- Tests: `tests/payments/adapters-r27.test.ts` ports the review's reproductions.
  `tests/payments/adapters-r26.test.ts`'s seeded property now also rereads a charge that changed
  within the pass, fails a detail once during discovery, and reads each refund on its own and while
  routing; its oracle requires every key not marked observed to be positively identified, and every
  standalone or routing key to be observed. `tests/payments/round27-attribution.test.ts` checks the
  engine side over refresh, webhooks (paid and refund), admin reconcile, verify-refunds, the sweep and
  recovery: a pending command completes only after a confirmed read, a lookup's `found` or a direct
  reply.

## Review round 28 (2026-12-04)

- **A confirmed key needs an undisputed booking (adapter blocker 1).** Tap can book a refund
  `disputed` when its copies disagree on the money. Before, the same refund could still carry a
  confirmed request key, so an inconclusive lookup's attached order completed the command and booked
  success. A key is now confirmed only when the pass's confirmation names it and the operation's final
  booking is not disputed (`confirmedOperation`, used for the lookup answer and the refund reply).
  Otherwise the key is `"observed"`. The engine adds a guard of its own: every key on an inconclusive
  lookup's attached order is treated as observed, whatever the adapter marks, so that order books its
  money and never completes a command.
- **Public mappers default to observed (adapter important 3).** `fromTapRefund` and the refunds that
  `fromTapCharge` maps from a charge's embedded list have no pass to prove ownership, so their keys
  are `"observed"`. A caller that has proved ownership sets `requestKeyAttribution: "confirmed"`
  itself. Discovery, `findRefund` and the
  direct refund reply still confirm a key that the pass positively identifies.
- **Every failed read attempt is a scan gap (adapter important 1).** A sibling detail read that fails
  or that the budget denies is recorded as a scan gap where it is attempted, before any verdict. This
  applies to the reads in `resolve` and in the branch for copies that differ. The search's read of the
  owner is covered too: a failed, budget-denied or foreign owner read records a gap, so a sibling's
  confirmed key can no longer make the lookup answer `found`.
- **Observed failure reports get the inline lookup (adapter important 2).** A failed refund whose key
  is only observed now runs the same inline lookup for the pending command as a live one does. Only a
  confirmed answer proves the request failed.
- **JOD refund precision (adapter important 4).** See the table in §2: a JOD refund takes two
  decimals, and a finer amount is refused locally before the POST. Charges keep ISO decimals, and the
  webhook hash keeps three decimals for JOD.
- Tests: `tests/payments/adapters-r28.test.ts` ports the review's reproductions. The identity oracle in
  `tests/payments/adapters-r26.test.ts` now independently refuses to confirm a key when any copy's own
  detail read failed. It also checks that no confirmed key sits on a disputed booking.
  `tests/payments/round28-engine.test.ts` covers the engine's inconclusive guard and the observed
  failure lookup. The exact-object expectations in `tests/payments/providers/tap/adapter.test.ts`
  (mapper → observed) and `provider.test.ts` (discovered or found refund → confirmed) now state the
  attribution, with a comment explaining each rewrite.

## Review round 29 (2026-12-04)

- **Opposite final states are compared across every charge read in a pass (adapter blocker 1).** A
  lookup can read the charge twice (the first read was not yet captured). The pass kept every charge
  read for identity and amount, but discovery took refund states only from the last one. A keyed
  SAR 1.00 refund that the first charge read showed `REFUNDED`, and the list, the refund's own GET and
  the second charge read showed `FAILED`, was booked as a confirmed failure, and the lookup answered
  `found`: a caller could release the reservation after seeing money leave. Now every credible entry of
  every charge read counts when discovery compares states, and one final check compares refunds the
  list shows or that were read on their own with every credible copy of their ID that the pass holds.
  Such a refund is booked once, `pending` and `disputed`, at the largest success any copy shows; its
  key stays `"observed"` until the conflict resolves, and the lookup answers `inconclusive`. (Corrected
  in round 30: this check did not cover a refund only the charge shows whose own read did not succeed,
  so not every booking was covered. See round 30. Corrected again in round 31: a refund another branch
  had already booked as opposed, or held as unexplained, kept the smaller claim that branch computed.
  See round 31.)
- **The owner's own read must be in the charge's currency (adapter important 1).** The search's read of
  the refund that owns the request key now uses the same check as every other read: a read that is
  denied, fails, answers for something else or answers in another currency is a scan gap. A sibling read
  in the same pass keeps its money, but no key in the pass is confirmed.
- **The exported `TapClient` refuses excess precision (adapter important 2).** `createCharge`,
  `createAuthorize`, `captureAuthorize` and `createRefund` validate the amount's exact decimals before
  dispatch: charges at the currency's ISO 4217 decimals (`tapChargeRequestDecimals`), refunds at three
  decimals for BHD, KWD and OMR and at most two for every other currency (`tapRefundRequestDecimals`,
  so a JOD refund takes two). The client's wider currency domain is kept: any ISO code is accepted,
  with its own exponent as the ceiling. A finer amount fails validation (`rejected`, nothing sent);
  nothing is rounded.
- **Guide.** §2 and §9 now say to refuse excess decimals locally, never to round.
- Tests: `tests/payments/adapters-r29.test.ts` ports the review's reproductions and the 11-currency
  precision table. The identity oracle in `tests/payments/adapters-r26.test.ts` now draws each source's
  refund status on its own (the first charge read's summary included) and computes opposite final
  states itself from the copies the call was served, never from the adapter's `disputed` flag: such a
  booking must be pending and disputed, and never the outcome of a lookup or recovery. Removing the new
  checks fails that property.

## Review round 30 (2026-12-04)

- **The final check covers every refund the pass saw (adapter blocker 1).** Round 29's check compared
  only refunds the list showed or that were read on their own. A refund only the charge shows, whose
  own read failed, was denied by the read budget, answered for another refund or charge, or answered
  in another currency, escaped it. Example: a lookup's first charge read (not yet captured) shows the
  refund `REFUNDED`, the list omits it, its own GET fails, and the second charge read shows it
  `FAILED`. The lookup correctly answered `inconclusive`, but its attached order booked the refund
  `failed` (or `succeeded` in the reverse order), and the engine released the SAR 3.00 it had reserved
  for it. Now the check runs over every refund ID the pass saw, from any source: list rows, the first
  page's second read, the entries of every charge read, and refund reads. It compares each with every
  credible copy of it in the pass (corrected in round 31: it skipped a refund another branch had
  already booked as opposed or held as unexplained, see round 31):
  - A refund with a listed or read body is booked as in round 29: `pending` and `disputed`, its key
    kept only where every credible copy agrees.
  - A refund only the charge shows is booked from the last charge read's entry, `pending` and
    `disputed` at the largest success any copy shows, so the reservation stands.
  - When the last charge read no longer shows the refund and no read books it, nothing is booked
    under its ID. The largest success is held as unexplained money (the engine's
    `discrepancy.unexplained` hold), and the snapshot is a `"gap"`.

  A withheld refund books nothing, so there is nothing to keep pending; it stays a gap as before.
  The check was meant not to depend on which branch booked a refund. Round 31 corrected the one
  dependency left: an ID another branch had already decided was skipped.
- **Precision helpers exported (docs review N1).** `tapChargeRequestDecimals` and
  `tapRefundRequestDecimals` are now exported from `better-auth-gcc-payments/tap`, and the
  `TapClient` JSDoc says which requests refuse excess decimals and how.
- Tests: `tests/payments/adapters-r30.test.ts` ports the review's reproductions, plus every kind of
  doubtful own read in both orders, and the case where the last read omits the refund. The identity
  property in `tests/payments/adapters-r26.test.ts` adds 120 seeds of the blocker's family: a refund
  only the charge shows, an own read that fails, answers for another charge, answers in another
  currency or is denied by the budget, and opposite states across the two charge reads. With the
  round-29 check put back, the property fails on the first seed of each kind.

## Review round 31 (2026-12-04)

- **The final check raises a claim another branch already decided (adapter important 1).** Three
  earlier branches (the listed entries, the conflict between listed copies, and the resolution of a
  refund's copies) book a refund as opposed, or hold it as unexplained money, from the list rows and the
  charge read last only. The final check skipped every such ID, so an earlier charge read's larger
  success never counted. Example: a lookup's first charge read (not yet captured) shows the refund
  `REFUNDED` at SAR 3.00, the list shows it `REFUNDED` at SAR 1.00, the second charge read shows it
  `FAILED` at SAR 1.00, and its own GET fails. The refund was booked `pending` and `disputed` at
  SAR 1.00, while the same copies with a working own read gave SAR 3.00. Now the check compares every ID
  the pass saw with every credible copy of it, whichever branch decided it, and an ID already booked
  opposed or held keeps the larger of the two claims. It is never booked or held twice. So an opposed
  refund is booked, and an unidentified one held, at the largest success any copy shows. A withheld
  refund still books nothing.
- **A success only an earlier charge read showed is held (adapter nit 1).** When the first charge read
  shows a refund `REFUNDED`, and the second charge read, the list and its own GET all omit it, nothing
  booked it and the order's only incomplete note was the routine `"scope"`. Now its largest success is
  held as unexplained money, the order and the pass are a `"gap"`, and the gap reads "an earlier read of
  the charge showed it succeeded, the charge read last and the list do not show it". A pending entry
  only an earlier read showed is not held: it is not money Tap says moved. The `"gap"` clears on the
  next consistent read, but the `discrepancy.unexplained` hold does not: an operator checks the refund
  ID on Tap's dashboard (or books it with `admin.verifyRefunds` once its own read answers) and lifts
  the hold with `admin.resolveDiscrepancy`.
- **Read cost of a key that can never be confirmed (live note N17-3, documented, not changed).** While
  a refund command stays pending, every sweep or refresh runs its lookup, and a lookup reads the
  refund that states the command's key on its own (one refund GET) to confirm it. When that refund
  can never confirm the key (its own record states another key or amount, or its copies disagree),
  each lookup repeats that one GET until the command settles or an operator resolves it. Skipping it
  would need the outcome of earlier passes kept per refund, which the adapter deliberately does not
  keep, so the cost stays bounded at one GET per lookup.
- Tests: `tests/payments/adapters-r31.test.ts` ports the review's reproductions and controls. The
  identity property in `tests/payments/adapters-r26.test.ts` adds 120 seeds (521–640) in which the first
  charge read shows one refund at SAR 3.00 while every other source shows its own amount, mostly in
  opposite final states with a doubtful own read. The oracle asserts that an opposed booking is at
  least the largest success the call was served. With the round-30 skip put back, the property fails
  on seed 522. The round-30 family's filler entries (which only spend the read budget) are now
  pending: as successes the new hold would exceed the capture on every lookup of that family.
## Review round 32 (2026-12-05)

- **Tap's "no such refund" reaches the engine (adapter important 1).** `fetchRefund` turned Tap's
  answer for a refund ID it never issued into `PaymentPluginError("ORDER_NOT_FOUND")`, while the
  engine looked for a `PaymentProviderError` with HTTP status 404. Tap answers that ID with HTTP 400
  and a code, so an operator's hold naming a typo'd ID could never be released by `not_applied`.
  Now the contract has one typed signal, `refundNotFound` (`PaymentProviderError.notFound`, read by
  `isRefundNotFound` along the `cause` chain), and the engine reads only that, never a status. Tap's
  `fetchRefund` still throws `ORDER_NOT_FOUND`, with the signal as its cause, for its refund answers:
  9997 (observed for `GET /v2/refunds/:unknown`, see above), 1159 and 1160 (refund ID invalid / not
  found), and a 404 with no code. A charge or authorize code on a refund read (1113, 1115, 1143,
  1144) keeps `ORDER_NOT_FOUND` without the signal. Two effects follow: `not_applied` releases a hold
  whose named ID Tap does not know, and an engine reconciliation counts that ID's read as complete
  instead of failed, so a typo'd hold no longer keeps every pass from being complete as a whole.
  `verify-refunds` still reports the ID `unreadable`.
- **A larger success only an earlier charge read showed makes the pass a gap (adapter nit 2).** The
  final check compared amounts across charge reads only for opposite final states, and held a success
  only when no read booked the refund. A refund every copy shows `REFUNDED`, but the lookup's first
  (uncaptured) charge read at SAR 3.00 and the list and second charge read at SAR 1.00, was booked at
  SAR 1.00 and the order said `"scope"`. Now such a refund adds a `"gap"` and a scan gap: "an earlier
  read of the charge showed it succeeded with more money than the charge read last, the list and its
  own read show". The booking stays at what the charge read last, the list and the refund's own read
  show. The larger amount is not reserved: that would need a new hold for a booked ID. Tap's refund
  amounts do not change, and Tap refuses a refund above the charge's balance.
- Tests: `tests/payments/adapters-r32.test.ts` ports the review's reproductions and controls (its "I1
  root cause" expectation now checks the typed signal, not a 404). `tests/payments/round32-fixer.test.ts`
  pins which Tap answers carry the signal.

## Live sandbox round 11 (F11-1)

**Finding.** The live sandbox run (E2E round 11, on the round-17 build) rewrote one
`POST /v2/refunds/list` response so a real 0.10 refund appeared under a well-formed ID Tap does not
have. Admin reconcile answered 200 with no incomplete flag, booked the phantom as a settled 0.10
refund (refunded 0.40 instead of 0.30) and sent a `refunded` callback for it. Tap's own GET of that ID
answers `400` code `1160` "Refund id not found". A later clean, complete read showed 0.30 refunded,
and the order kept 0.40 with no block, so the operator had nothing to act on. The cause: a settled
list row naming the charge was booked without its own read (round 14, decision 3) even though the
charge read in the same pass did not embed that ID, and no check compared a complete read's settled
refunds with what the order books.

**Adapter: identify, or read (decision 1; tightened in round 19).** A listed row of this charge
that the charge's entries do not carry is booked without its own read only when:

- the charge's entries (`refunds.refund[]`) list that ID (the ordinary case: Tap's charges embed
  their refunds, so an ordinary reconcile still makes no refund read, TD1);
- or the engine already books it in exactly the listed state and amount (`knownRefunds`): an
  earlier read verified it, and the row books nothing new.

Round 19 removed a third way: the charge's refund summary (`refunds.summary.refund_amount`) covering
every settled refund the pass identifies. A summary is a total, not an identity: it confirmed the
amount of a phantom row under an ID Tap does not have (adapter blocker 1). The summary now only
detects money the pass is missing. The rule covers pending and failed rows too (adapter important
3): a new pending row would otherwise reserve money on the list's word, and a list-only failure is
never applied as a command's terminal failure without identity evidence.

Otherwise the row is read on its own (`GET /v2/refunds/:id`, within the budget of 25 reads), and only
that read is booked. A confirmed read books the refund (the charge was lagging). A read that fails,
answers "not found" (1160, 9997), or answers for another refund, charge or merchant leaves the row
out, and the snapshot is a `"gap"` naming it ("a new listed refund the charge does not show was not
confirmed by its own read"). A row the budget leaves unread is left out the same way ("… was not
read: the read budget ran out"): an exhausted budget is never a confirmation. The unknown listed IDs
the pass must read rotate across passes on the same provider instance (round 19), so a later pass
starts with rows an earlier one skipped; that freshness depends on a stable instance, its retained
in-memory cursor and an available budget, and no proof rests on it. The same rule covers listed
copies that disagree only on the state.

**A known refund Tap does not know.** A refund the engine books that neither the charge nor the list
shows is still read on its own (round 16). When Tap answers that it does not exist ("not found"),
the indexes and Tap's own record agree that the charge has no such refund: the snapshot stays
complete without it, so the engine's check below can raise its hold. Any other failed read is still a
gap (round 17).

**Engine: booked but not shown (decision 2).** A reconciliation's own complete read that omits a
settled refund the order booked before the read started, or shows it with less settled money, raises
the block's unshown-refund hold (`discrepancy.unshown`) naming those refunds. Nothing is retracted:
an overstated refund only understates what may still be refunded. The operator checks each ID with
`admin.verifyRefunds` (Tap's "not found" is reported `unreadable`) and lifts the block with
`admin.resolveDiscrepancy`, which acknowledges them; a complete read that shows them again drops the
hold on its own. See the README's *Refunds the provider no longer shows*.

**What the e2e harness should now see (UX1, L1).**

1. Rewritten list (step 2): admin reconcile answers 200 with `remote.incompleteKind: "gap"` and
   `remote.incomplete` naming the fake ID; exactly one `GET /v2/refunds/<fakeId>` (answering 1160);
   `refundedAmountMinor` stays 30; no `tap:refunded:<fakeId>` entry; no `refunded` callback. The
   order stays due for discovery.
2. Faults cleared (step 5): complete, `remote.refundedAmountMinor` 30, charge 1 + list 1 + 0 refund
   GETs, order 30, no block.
3. A phantom that was booked before (an order from the round-17 build, or a lie that both the charge
   and the list tell): the clean read reads the phantom's ID once (1160) and stays complete; the order
   keeps 40 and now carries `discrepancy.unshown` naming the ID (shortfall 10), with a block reason
   starting `gcc-payments: settled refunds booked but not shown by the provider` (every block reason
   the engine writes itself starts with the exact prefix `gcc-payments: `). The reconcile itself
   answers 200: the read succeeded, and the hold is on the order. New refunds answer 409.
   `verify-refunds` reports the ID `unreadable`; `resolve-discrepancy` answers `outcome: "lifted"`
   with `resolution.unshown` naming it; later reads raise nothing and read it no more.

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
  `defaultSourceId`) BHD. Apple Pay takes AED, SAR, KWD, QAR, BHD,
  OMR and USD. Other pairs are refused before any request with
  `CURRENCY_NOT_SUPPORTED_BY_PROVIDER`. A `defaultSourceId` that takes none of the configured
  `currencies` (for example `src_kw.knet` with only SAR) is refused when the provider is created.
- **Scope `currencies` and `methods` to the live account.** By default the provider offers every
  currency and method Tap supports, but a live merchant has only what Tap activated. Set
  `currencies` and `methods` to that list, so a checkout Tap would refuse (1119) or show an empty
  page for is refused locally instead.
- **`src_bh.benefit` is BENEFIT, not BenefitPay.** Tap documents `src_bh.benefit` as the BENEFIT
  debit-card redirect (BHD only), and the adapter's `benefit` method uses it. BenefitPay, the
  wallet and QR app, is a separate method with its own source, `src_benefitpay`, listed in Tap's
  Charges reference (Tap always returns a `transaction.url` for it; the payer scans a QR code or
  opens the BenefitPay app). Tap's BenefitPay guide says it accepts BHD only. No `allowedMethods`
  value selects it, but you can set `defaultSourceId: "src_benefitpay"` on a provider whose
  `currencies` include BHD; the adapter refuses that source without BHD, and refuses a non-BHD
  checkout on it before any request. It also appears on a `src_all` page when Tap enables it. Its
  payments read as `benefit`. Ask Tap to enable BenefitPay on the account first.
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
- **`urls.cancel` is unused.** Tap sends a payer who closes the page to `redirect.url` as well; the
  engine's return route tells the outcomes apart by re-reading the charge.
- **Unpaid charges cannot be cancelled.** An `INITIATED` charge only expires.
- **Captured charges cannot be voided.** Void exists only for authorizations, which the v1
  provider does not create. Refund a captured charge instead. A charge that reads `VOID` is a
  failed charge (Tap lists it among failed payments) and is reported as declined.
- **Some methods refuse refunds.** Refund response 503 means the method cannot be refunded and 504
  that it cannot be refunded partially. Both map to `REFUND_NOT_SUPPORTED_FOR_METHOD`.
- **Refund response 502 means insufficient balance.** Tap pays refunds from your Tap balance, so a
  live refund fails with 502 when the balance cannot cover it. The refund reads `failed` and the
  engine releases the reserved amount. Top up or wait for settlement, then refund again.
- **Several entities on one key.** Pass `merchantId` so charges land on the right entity. With it,
  the adapter also checks ownership: another merchant's charge or refund is never booked, refund
  reads refuse it (`verifyRefunds` reports it `foreign`), and a row of your charge that reports
  another merchant makes the read a gap. A key shared by several sub-merchants should always set it.
  See *Review round 18*.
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
  never booked from the list: book them by ID with `admin.verifyRefunds`. See *Review round 16*.
- **Rows the charge does not embed.** A listed refund the charge does not embed, settled, pending or
  failed, is booked without its own read only when the engine already books that ID in exactly the
  listed state and amount; otherwise only its own read is booked, and until that read answers the row
  is left out and the read is a gap. The charge's refund summary never identifies a refund: it only
  detects missing money. Tap's charges embed their refunds, so ordinary reads make no refund read. An
  `incomplete` reason naming an ID "left out" means the refund is not identified yet (nothing is
  booked under it); a refund booked `disputed: true` is identified, and only its amount is in
  question. See *Live sandbox round 11 (F11-1)* and *Review round 20*.
- **More than 25 known refunds the lists omit.** Each order read reads at most 25 of them on their
  own and reports the rest as a `"limit"`; on one warm provider instance with budget to spare the
  reads rotate, so every one is read again within a few passes (a restart, another instance or a
  budget spent elsewhere delays that). `admin.verifyRefunds` books any of them at once. See *Review
  round 18* and *Review round 22*.
- **1202, 1151, 2101, 9999 and 1225.** 1202 "Duplicate Request", 1151 "Gateway timed out", 2101
  "server unavailable" and 9999 "Internal server error" arrive as HTTP 400 but prove nothing: the
  adapter looks for the refund and otherwise keeps the money reserved; retry the same command
  later. 1225 is a rate limit sent as HTTP 400 after about 15 refund calls; it is reported as
  rate-limited, never as a refusal. Each code counts wherever it sits in the `errors` array.
- **Payer links live 30 minutes by default.** The plugin hands out Tap's page only while the charge
  is `INITIATED` (or `IN_PROGRESS` for a Fawry charge) and inside its lifetime: the shortest of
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
