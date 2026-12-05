# Moyasar fixtures

Recorded from the Moyasar test entity on 2026-12-02 with real API calls (test keys only).

- `api/*.json`: `{ status, body }` of real API responses, including error responses.
- `webhooks/*.json`: real account-webhook deliveries, `{ headers, rawBody }`, captured through a
  temporary tunnel. The webhook shared secret is replaced by `whsec_fixture_moyasar_0001`.

Redactions: payer IP addresses are replaced with `203.0.113.10`, the tunnel host with
`merchant.example`, and the (already used) verification code with `482913`. Card data is the
public Moyasar test card (`4111 11XX XXXX 1111`, "Test User"). No API keys appear anywhere.

Recorded later on 2026-12-02 for the round-2 fixes:

- `api/refund-below-minimum-error.json`: a 99 minor-unit refund on a paid payment (a 100 refund
  on the same payment then succeeded). Evidence for the 100 minor-unit refund minimum.
- `api/webhook-resend-throttled.json`: `resend_verification` called right after the webhook was
  created.
- `api/webhook-created-duplicate-url.json`: a second webhook created for a URL that already had
  one; Moyasar accepted it. The probe URL is replaced with `merchant.example`.

`invoice-created.json` predates the adapter's `gcc_request_key`; tests add it through
`createdInvoiceBody()` (Moyasar echoes create metadata verbatim, which the live suite checks).
