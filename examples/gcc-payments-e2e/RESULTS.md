# gcc-payments end-to-end sandbox run

`run.mjs` drives the built engine against the real Moyasar test entity and Tap's shared test merchant
(599424). Every step prints PASS, FAIL or NOTE with its evidence. Secrets, tunnel hostnames, return
tokens and hosted-page tokens are redacted from this file.

## How to run

```sh
pnpm build && rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R dist examples/gcc-payments-e2e/.dist-snapshot
node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy                  # both providers
node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only moyasar   # or tap, or tapnew
```

The harness imports the engine from `.dist-snapshot/`, so copy a fresh build there first. It needs test
keys only (`sk_test_`, `pk_test_`). `run.mjs` holds the scenarios; `lib/` holds the modules they share
(config, step runner, sqlite reads, HTTP and admin calls, tunnel and server, browser, provider calls,
money checks).

| Flag or variable | Meaning |
|---|---|
| `--only moyasar\|tap\|tapnew` | Run one phase. `tapnew` runs SF1, SF2, IF1 and SF1c on one fresh Tap charge. |
| `--tunnel pinggy` | Skip cloudflared and use Pinggy's free SSH tunnel (60-minute lifetime). |
| `--keep-webhook` | Keep the Moyasar webhooks this run created. |
| `MOYASAR_SECRET_KEY`, `MOYASAR_PUBLISHABLE_KEY`, `MOYASAR_WEBHOOK_SECRET`, `TAP_SECRET_KEY` | Required. The runner uses the publishable key to create Moyasar payments the way a browser would. |
| `PORT` (3210), `E2E_SESSION` | Give each parallel run its own port and agent-browser session. |
| `MOYASAR_MIN_GAP_MS` (900), `MOYASAR_RUNNER_GAP_MS` (900), `MOYASAR_SETUP_PAUSE_MS` (12000) | Moyasar pacing: the engine's requests, the runner's requests, and the pause between paid-order setups. Moyasar rate-limits the whole account. |
| `TAP_CHARGE_WEBHOOK_WAIT_MS` (300000) | How long to wait for a Tap charge webhook. |

A full Tap run takes about 60 minutes, which is Pinggy's limit; a Moyasar run takes about 31. Run them
side by side on different ports and sessions, and start each tunnel at least a minute after the
previous one (a Pinggy start a few seconds after another printed no URL). Detach long runs
(`nohup … > t.log 2>&1 & disown`).

`run.mjs` starts a tunnel, then starts `server.mjs` with the tunnel as the Better Auth `baseURL`. The
server runs node:sqlite, email and password, and `gccPayments()` with Moyasar and Tap plus `checkout`,
`orders`, `webhooks` and `admin`. Each run gets a fresh database under `.data/run-<time>/`, with
`callbacks.jsonl`, `logs.jsonl`, `payloads.jsonl` and `results.json`. The runner also reads the sqlite
file read-only. Only the webhook paths, the return paths and `/payment/*` are reachable through the
tunnel. At the end the runner deletes every Moyasar webhook on its tunnel host, then stops the server,
the tunnel and the browser session.

Webhooks reach Better Auth through `auth.handler(new Request(...))` with the buffered body, so the
server can keep raw deliveries. Raw bodies stay in the server's memory only: Moyasar's carry the
webhook secret.

### Control routes

`server.mjs` serves these local-only routes under `/e2e/`. The tunnel answers 404 for them.

| Route | What it does |
|---|---|
| `POST /e2e/reconcile-pending` | Calls the server-only sweeper `auth.api.gccPaymentsReconcilePending({ body })`. |
| `POST /e2e/drop` `{ kind, match }` | The server answers a matching webhook (200) or return (a plain page) itself, so the engine never sees it. `DELETE` clears the rules. |
| `GET /e2e/deliveries` | Metadata of every webhook delivery received (provider, event type, object IDs, status, engine ack), never the body. |
| `POST /e2e/redeliver/:n` | Re-POSTs delivery `n`'s exact raw body and headers to the public webhook URL, through the tunnel. |
| `POST /e2e/fault` `{ method, urlIncludes, urlExcludes?, bodyIncludes?, mode, times?, skip? }` | Fails or alters the next matching outbound provider request. `skip` lets the first N matches through. `DELETE` clears the rules; `GET /e2e/fault-hits` lists the hits. |

Fault modes:

- `drop-request`: never sends the request, so the provider never sees it. The engine gets `TypeError: fetch failed`.
- `drop-response`: sends the request, reads the answer, then throws, like a connection lost after the provider acted.
- `delay-response` with `delayMs`: sends the request and hands the engine the real answer `delayMs` later.
- `rewrite-response` with `rewrite: { matchId, set }` or `rewrite.sets: [{ matchId, set }]`: hands the engine the real JSON with `set` merged into every object whose `id` is `matchId`. This makes an inconsistent read without changing anything at the provider.
- `omit-object` with `rewrite: { matchId }`: removes every array element with that `id` from the real answer.
- `rewrite-url` with `rewrite: { from, to }`: sends the request to another URL and hands the engine that answer.

The sweeper scenarios stay honest this way: the provider really delivers the webhook and the payer's
browser really hits the return URL, but the server answers both itself. The order stays `new` while
the provider shows it paid, and only the sweeper can settle it. The dropped delivery is replayed
afterwards, as a late webhook would arrive.

## Latest run (2026-12-06, after cleanup round 2)

Build: the round-2 tree (4,227 tests passing), copied to `.dist-snapshot/`. Tunnel: Pinggy, a fresh
tunnel and database per run, default pacing.

| Run | Scope | Time (UTC) | Result |
|---|---|---|---|
| M | Moyasar | 23:24–23:55 | **137 PASS, 0 FAIL, 11 NOTE** |
| T1 | Tap | 00:07–01:01 | 69 PASS, 2 FAIL, 7 NOTE |
| T2 | Tap | 01:06–02:03 | **71 PASS, 0 FAIL, 7 NOTE** |

Both clean runs match the runs before round 2 (Moyasar 137 PASS / 10 to 11 NOTE, Tap 71 PASS / 7 NOTE).
The extra Moyasar NOTE is HR1-429-2: Moyasar answered 429 during a held-read pass, which the adapter
absorbs. No money moved wrongly, and there were 0 totals and 0 ledger mismatches. Every three-way check
(order, provider, callbacks) passed. The Moyasar account had 0 webhooks after the run.

T1's two failures were the harness, not the engine. MP1 waits for Tap's own refund list to show its 16
outside refunds settled before it reconciles; Tap's shared sandbox took longer than the 2-minute wait,
so MP1 stopped before its reconcile, and the run-wide L1 check then saw that order at 0 refunded against
Tap's 1.40. An admin reconcile of that order, run afterwards on a copy of T1's database, booked all 16
refunds (1.40, 17 ledger entries, no discrepancy) and a second reconcile changed nothing. The wait is now
4 minutes, and T2 passed MP1 and L1.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| NF1 | Release a hold naming a made-up Moyasar `<uuid>:refund` | PASS | POST dropped (0 reached Moyasar) → 409, pending; `applied [typo]` → hold 100; `not_applied` → 200 `released`, `unshownRefundIds [typo]`, `actor`; repeat `unchanged`; 2 invoice GETs, 0 POSTs; no money, 0 callbacks |
| NF1b | Same, with `<paymentId>:refund` of a never-refunded payment | PASS | `not_applied` → 200 `released`, `unshownRefundIds ["<pid>:refund"]`; the payment's own read showed 0 refunded |
| NF1T | Same, with a well-formed Tap refund ID Tap never issued | PASS | hold 29; `not_applied` → 200 `released`; each read of the ID → 400 code 9997; `verify-refunds` → `unreadable`; Tap refunds and order unchanged |
| HR1 | Held-read cap (60 held Moyasar IDs) | PASS | each pass reads 50 held IDs, two reconciles cover all 60; `not_applied` naming 60 unrecorded IDs → 409 with 0 reads; corrected to 50 → `updated`, then `released` with those 50 unshown |
| IF1 | `resolve-command` right after a dispatch | PASS | 409 `MONEY_COMMAND_CONFLICT` with `commandId` through 55 s, accepted at about 60 s on both providers |
| OW1, OW1r, OW2, OW2b, TA1, TA2, TPREC | Tap refund ownership and key lookup | PASS | an observed key stays pending until its lookup confirms it; a disown releases the command with the refund still booked; `resolve-refund-owner` refuses unknown, released and contested targets |
| CP1, DTO1, RC5, SW and the rest of the suite | Captures, admin reads, limits, sweeper, callbacks, webhooks | PASS | a plain Tap refresh of ordinary partial refunds makes 0 refund detail GETs; RC5 (1,001 IDs) → 400; callbacks all distinct; order versions monotonic |

## Known gaps

The sandboxes cannot produce these cases, or the last run did not reach them:

- A provider that splits one refund into parts: neither sandbox does.
- The longer grace for a command a read completed during its dispatch: every in-flight 409 seen ended
  about 60 s after its dispatch ended.
- `--only tapnew` (SF1, SF2, IF1 through `resolve-refund-owner`) was not run on the latest build,
  because the full Tap run already sits at Pinggy's 60-minute limit. Move more Tap steps into `tapnew`
  before adding any.
- A refund command saved as failed reopening as a hold: it needs a later live refund carrying its
  confirmed key. Tap's idempotent replay returns the original refund, and Moyasar has no key.
- Tap `unidentified` holds and the `UNSHOWN_OPPOSED`, `UNSHOWN_SUCCESS` and `OUTGROWN_SUCCESS` gaps:
  they need opposite or stale copies of one refund across reads in one pass.
- A Moyasar invoice 404 during `not_applied`, and an ID of another invoice reported `foreign`.
- HR1 on Tap: 60 detail GETs per pass would add minutes to a run already at the tunnel limit.
- Contested keys with a non-empty `overruledKeys`, a disown refused by a confirmed key, `rejectable`
  and `awaitingProviderMinor`, 409 `CAPTURE_BELOW_REFUNDS` on Moyasar, a second Tap list page, JOD and
  KWD money end to end, and BenefitPay.
- Each held Moyasar refund ID costs one full invoice GET, so a pass with 50 held IDs bursts about 50
  GETs and can meet Moyasar 429s. The adapter absorbs them; it is a cost, not a fault.
- `unshownRefundIds` is on the stored command record and in the warn line, not in the
  `resolve-command` answer, so an operator sees released IDs only in the logs.
