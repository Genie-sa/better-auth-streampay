# Tap fixtures

Recorded from Tap's sandbox on 2026-12-02 with Tap's shared public test merchant (`599424`) and
its published test key (listed at developers.tap.company/docs/testing-keys). Every object here was created for these fixtures: other
merchants' data on the shared account is never recorded.

Charges were paid headlessly through the hosted page (Mastercard `5123450000000008`, CVV `100`;
expiry `01/39` approves, `02/37` gives `FAILED`/408) and the 3DS "ACS Emulator". Webhooks were
received through a `cloudflared` tunnel.

## Redaction

- `transaction.url` tokens, 3DS `authentication_token` and transaction IDs are replaced.
- The tunnel host is replaced by `https://merchant.example`.
- The customer is the synthetic `Test User` / `test@example.com` / `+966 500000001`.
- Webhook headers keep only Tap's own (`hashstring`, `x-event-id`, …), not Cloudflare's.

`hashstring` signs only id, amount, currency, references, status and created, so the recorded
signatures still verify after redaction. Each recorded `hashstring` verified against Tap's
published test key, and was then re-signed with the placeholder key in
`tests/payments/providers/tap/helpers.ts` so that no Tap key is committed. The live sandbox runs in
`examples/gcc-payments-e2e` check Tap's real signatures.

## Files

| File | What it is |
|---|---|
| `charge-initiated-sar.json` | `POST /v2/charges` response, `src_all`, 10.50 SAR, email and phone |
| `charge-captured-sar.json` | `GET` after payment |
| `charge-partially-refunded-sar.json` | `GET` after four refunds (2 + 2 + 2 + 1.50) |
| `charge-fully-refunded-sar.json` | `GET` after the last 3.00 refund; status stays `CAPTURED` |
| `charge-idempotent-replay-captured.json` | `POST /v2/charges` with the first key and a different amount: Tap returns the current charge (`method: GET`, no URL) |
| `charge-initiated-kwd.json`, `charge-captured-kwd.json` | 1.234 KWD |
| `charge-failed.json` | `FAILED` / 408, expiry `02/37` |
| `charge-cancelled.json` | `CANCELLED` / 302, payer closed the hosted page |
| `charge-declined-at-create-knet.json` | `src_kw.knet` charge the sandbox declined at creation (515), with a response-page URL |
| `refund-create-sar.json`, `refund-get-sar.json` | refund create and single read (with `reference.merchant`) |
| `refund-create-kwd.json` | 0.123 KWD refund |
| `refund-idempotent-replay.json` | refund replayed with the same key and a different amount: Tap returns the original |
| `error-*.json` | error envelopes: 9997 (unknown ID, HTTP 400), 1139, 1161 |
| `error-1251-refunds-not-found.json`, `error-1249-charges-not-found.json`, `error-1250-authorizes-not-found.json` | an empty list: `POST /v2/refunds/list` for a charge with no refunds, `POST /v2/charges/list` or `POST /v2/authorize/list` with no match. Sent with **HTTP 400** and `http_code: "404"` |
| `webhooks/*.json` | real deliveries: `{ headers, rawBody }` |

`webhooks/charge-abandoned-legacy-notifier.json` and `charge-abandoned-merchant-notifier.json` are
the same ABANDONED event delivered twice by two notifiers: different bodies and headers (only the
second has `x-event-id`), same signed fields and `hashstring`. Refund deliveries carry no
`x-event-id`.
