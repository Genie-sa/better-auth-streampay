# gcc-payments end-to-end sandbox run

Nineteen rounds against the real Moyasar test entity and Tap's shared test merchant (599424). Secrets,
tunnel hostnames, return tokens and hosted-page tokens are redacted.

- **Round 19** (2026-12-05, 01:52–02:56 UTC; build: frozen snapshot `/private/tmp/gcc-r35-snapshot/dist`, 4,554 tests passing,
  copied to `.dist-snapshot/`; the final fix). The build adds the typed `refundNotFound` signal, the `not_applied` release of holds
  whose unrecorded IDs the provider says do not exist (`unshownRefundIds` and `actor` on the released record), the in-flight 409 on
  completed commands, the 50-ID held-read cap, reopened failed commands and the Tap opposed/unshown/outgrown gaps.

  Tunnel: Pinggy. Fresh database per run. **Round 18 (r33 build) was lost:** a network/API outage at about 22:00 local
  (18:00 UTC) on 2026-12-04 cut its runs off before they wrote a clean pair, and it has no section below.
  - Clean pair: Moyasar M2 **137 PASS, 0 FAIL, 11 NOTE**; Tap T1 **71 PASS, 0 FAIL, 7 NOTE**.
  - M1 (136/1/10) failed only S0, a harness defect (H19-1: the non-public probe right after Pinggy came up had no retry).
  - **No engine bug, 0 totals and 0 ledger mismatches in all three runs.**
  - New NF1 passes on both providers: a hold naming a made-up refund ID is released by `not_applied` (200 `released`,
    `unshownRefundIds: [typo]`, `actor`), with no money moved. On Moyasar this holds for a `<uuid>:refund` and for
    `<paymentId>:refund` of a never-refunded payment; on Tap for a well-formed ID Tap never issued (Tap answers 400, code 9997).
  - New HR1 (Moyasar): every pass read exactly 50 of 60 held IDs; two reconciles covered all 60; `not_applied` with 60 unrecorded
    IDs → 409 with no reads; corrected to 50 → released with all 50 unshown.
  - New IF1: `resolve-command` right after a dispatch → 409 `MONEY_COMMAND_CONFLICT` with the `commandId` for 55 s, accepted at
    the next retry (~60 s, the grace) on both providers.
- **Round 17** (2026-12-04, 15:15–16:53 UTC; build: frozen snapshot `/private/tmp/gcc-r32-snapshot/dist`,
  3,895 tests passing, copied to `.dist-snapshot/`). The build adds one operator ownership model (`disownRefundIds` on
  `not_applied`, the new `resolve-refund-owner`, `refundOwnership` on admin orders, 1,000-ID limits, contested keys answering 409),
  `observedMinor` in the `DECISION_STALE` scope, capture fixes (explicit 0 reports, carried-forward rejections, fixed floors), Tap
  local precision checks and inline lookups from failure reports, and Moyasar standalone payment mapping.

  Tunnel: Pinggy. Fresh database per run.
  - Clean pair: Moyasar M2 **133 PASS, 0 FAIL, 10 NOTE**; Tap T2 **70 PASS, 0 FAIL, 7 NOTE**.
  - M1 (131/3/10) and T1 (69/1/7) failed only on harness defects: H17-1 (RC5 assumed the old 50-ID limit) and H17-2 (TPREC's
    assertion on the refusal's code and text).
  - **No engine bug, 0 totals and 0 ledger mismatches in all four runs.**
  - New OW1: a refund made straight through Tap's API carries a pending command's key with another amount. The key stays
    observed, a plain `not_applied` answers 409 naming the ID and `disownRefundIds`, and the disown releases the command with the
    refund still booked and one callback. A same-key reissue (OW1r) meets Tap's idempotent replay of the disowned refund and is not
    completed by it.
  - New OW2/OW2b: `resolve-refund-owner` records an audited decision (`updated`, then `unchanged`) and refuses an unknown command
    (404), an unrecorded refund, a released command and a refund another command's result names (409).
  - New TA2: an admin reconcile runs the inline lookup for an observed key and completes the command. New TPREC: excess decimals
    are refused before any Tap request. N16-1 is fixed (CP1).
  - Four notes (N17-1 to N17-4), no money involved.
- **Round 16** (2026-12-04, 13:21–14:13 UTC; build: frozen snapshot `/private/tmp/gcc-r30-snapshot/dist`,
  3,743 tests passing, copied to `.dist-snapshot/`). The build adds Tap key attribution (`requestKeyAttribution`
  observed/confirmed, with an inline confirming lookup for pending commands), capture `observedMinor` and stale tokens on any new
  value, rejections covering exactly the rejected values (`rejectedMinor`), the narrower `releasableMinor` and
  `awaitingProviderMinor`, and the thrown-reply-vs-sweep fix.

  Tunnel: Pinggy. Fresh database per run.
  - Clean pair: Moyasar M2 **133 PASS, 0 FAIL, 10 NOTE**; Tap T2 **63 PASS, 0 FAIL, 8 NOTE**.
  - M1 (128/5/10) and T1 (57/2/7) failed only on harness defects: H16-1 (D2 retried inside the grace after a real Moyasar 429)
    and H16-2 (a throttle regex matched "1225" inside a charge ID).
  - **No engine bug, 0 totals and 0 ledger mismatches in all four runs.**
  - New TA1: a Tap command whose key a refresh only observes stays pending (`keyObserved: true`, money booked). The next plain
    refresh runs the inline lookup (charge 2, list 2, detail 1) and completes it. Repeats make 0 detail GETs, with no re-send and
    one callback.
  - TS1 completes in the same request (2 detail GETs: owner + unlisted sibling).
  - CP1: a new observed value inside the range (4.00) → `observedMinor [300,400,500]`, new generation, old token
    `DECISION_STALE`.
  - Three notes (N16-1 to N16-3), no money involved.
- **Round 15** (2026-12-04, 12:20–13:13 UTC; build: frozen snapshot `/private/tmp/gcc-r29-snapshot/dist`,
  3,651 tests passing, copied to `.dist-snapshot/`). The build adds the capture ceiling (`ceilingMinor`), floor-only
  rejections (`rejectable`), `amend-capture`, `releasableMinor`, Tap positive identity, Moyasar immutable copies, and the
  N14-1 fix (`settleThrownReply`).

  Tunnel: Pinggy. Fresh database per run.
  - Clean pair: Moyasar M1 **133 PASS, 0 FAIL, 10 NOTE**; Tap T2 **62 PASS, 0 FAIL, 8 NOTE**.
  - Tap T1 was 51/1/4: the hosted page's card field timed out in the browser at T7a.
  - **No engine bug, 0 totals and 0 ledger mismatches.**
  - N14-1 is fixed: TR1 answers 200 with the saved result, the command completes, one callback, floor 100 (no double count).
  - amend-capture works live: +100 `:moved:1`, −50 `:corrected:2`, retry `unchanged`, stale id 409, deltas = booking.
  - Every disputed capture carries `ceilingMinor`.
  - A plain Tap refresh of partial refunds makes 0 detail GETs.
  - `rejectable` and 409 `CAPTURE_BELOW_REFUNDS` are not reachable on Moyasar (CP3, see "not covered").
  - Three notes (N15-1 to N15-3), no money involved.
- **Round 14** (2026-12-04, 08:37–11:53 UTC; build: frozen snapshot `/private/tmp/gcc-r27-snapshot/dist`,
  3,538 tests passing, copied to `.dist-snapshot/`). The build adds or changes:
  - one guarded evidence writer;
  - capture callback IDs `:moved:<n>` / `:corrected:<n>`;
  - the capture refund floor (`refundFloorMinor`, `CAPTURE_BELOW_REFUNDS`);
  - claim-bound partial tokens;
  - `disputedRefunds` on 409 `PROVIDER_DISCREPANCY` (N13-3) and `reported` on frozen refund entries (N13-4).

  Tunnel: Pinggy. Fresh database per run.
  - Clean pair: Moyasar run M3 **131 PASS, 0 FAIL, 11 NOTE**; Tap run T5 **62 PASS, 0 FAIL, 7 NOTE**.
  - Moyasar M1 was 125/3/9 (new probes the sandbox can't meet; H14-1 to H14-3).
  - Tap T2 was 58/4/7: a Pinggy DNS outage plus a hosted-page browser failure.
  - T1 and M2 were stopped on a Pinggy outage, T3 on a hung 3DS screenshot, and T4 was lost with the agent
    session.
  - **No engine bug, 0 totals and 0 ledger mismatches in the clean pair.**
  - N13-3, N13-4 and N13-5 are fixed.
  - Capture IDs `:corrected:1` → `:moved:1` sum to the booked capture.
  - A read at the reviewed claim keeps a capture decision final.
  - A typed conflict below the reviewed proven reopens it.
  - The floor refuses 3.00 below a 4.00 reservation (400).
  - A lost refund reply answers 200 (TR0).
  - Four notes (N14-1 to N14-4), no money involved.
  - Not reachable in the sandbox: 409 `CAPTURE_BELOW_REFUNDS`, the partial-token round trip, and "200 with the
    saved result" for a thrown Moyasar reply (N14-1).
- **Round 13** (2026-12-04, 05:52–07:37 UTC; build: frozen snapshot `/private/tmp/gcc-r24-snapshot/dist`,
  3,253 tests passing, copied to `.dist-snapshot/`). This build fixes F12-1 (a cancel settled by Moyasar's
  reply answers 200 even when every later read fails) and adds:
  - freeze and decide for contradictory refund evidence (`resolve-refund` with `generation`,
    `DECISION_STALE`, `NOTHING_TO_RESOLVE`);
  - capture disputes and `resolve-capture` (`captureDecisions`, correction callbacks);
  - Tap identity evidence for list-only rows, and `merchant.id` in projections.

  Tunnel: Pinggy. Fresh database per run. Split runs: Tap 1, 5, 6 and Moyasar 2, 3, 4, 7.
  - Run 6 (Tap): **62 PASS, 0 FAIL, 7 NOTE**.
  - Run 7 (Moyasar): **122 PASS, 0 FAIL, 9 NOTE**. Run 4 (Moyasar) was also clean: 122/0/9.
  - Earlier runs failed on harness expectations (H13-1 to H13-5), one Moyasar 429 and one Tap 502.
  - **No engine bug, 0 totals mismatches.** The only ledger mismatches are CP1's deliberate operator
    correction (3.00 decided on a 5.00 capture) and run 1's DS1, which stopped before deciding.
  - New behaviour holds:
    - CU1/CUB (F12-1 fixed: 200, plus `discrepancy` under a block, retry replays);
    - DS1 (frozen, a consistent read changes nothing, stale → 409 `DECISION_STALE`, the current generation
      settles with one terminal callback, repeat → `unchanged`);
    - new CP1 (Moyasar capture dispute: one payment GET per pass, `resolve-capture`, a −200 correction
      callback with `correction: true`, `captureDecisions`).
  - Five notes (N13-1 to N13-5), no money involved.
- **Round 12** (2026-12-04, 02:08–04:25 UTC; build: frozen snapshot `/private/tmp/gcc-r21-snapshot/dist`,
  3,085 tests passing, copied to `.dist-snapshot/`). This build fixes F11-1 (an uncorroborated settled Tap
  list row is read on its own), and adds:
  - the unshown-refund hold (`discrepancy.unshown`);
  - `verify-refunds`;
  - per-refund `disputed` markers;
  - Tap `merchantId` ownership;
  - minimal `onPayload` projections, run after the money write;
  - Moyasar local ID checks.

  Tunnel: Pinggy. Fresh database per run. Split runs: Moyasar 1, 5, 7 and Tap 2, 3, 4, 6.
  - Run 6 (Tap): **62 PASS, 0 FAIL, 6 NOTE**.
  - Run 7 (Moyasar): **116 PASS, 2 FAIL (CU1, CUB: F12-1), 6 NOTE**.
  - Earlier runs failed on harness issues, Tap's list lag (1251 for about 3 minutes on a fresh charge), a
    Tap sandbox outage (run 3, void) and one Moyasar 429.
  - **0 totals mismatches.** The one ledger mismatch (run 2) is a refund outside the engine that nothing
    could read yet.
  - New behaviour holds:
    - UX1 (F11-1 fixed: gap, one GET answering 1160, nothing booked);
    - UN1 (hold, 409, `unreadable`, lift with `resolution.unshown`, clears by itself on a showing read);
    - DS1 (disputed, reserved, no terminal callback, a consistent read books it);
    - VF1 (`booked`, `unreadable`, `foreign`, 51 IDs → 400, the repeat books nothing);
    - MO1, MI1, WH1 (the README projection, after the money write), LGI.
  - One engine finding, **F12-1**: a Moyasar cancel whose verifying read fails answers 409 with a
    `commandId` (unknown outcome, or `PROVIDER_DISCREPANCY` under a block), yet that request already
    completed the command, canceled the order and fired the `canceled` callback. No money involved.
- **Round 11** (2026-12-03/04, 22:16–01:29 UTC; build: frozen snapshot `/private/tmp/gcc-r17-snapshot/dist`,
  2,821 tests passing, copied to `.dist-snapshot/`). This build removes the spending bound
  (`discrepancy.unexplained` instead), books what the provider observed with refund/void results and
  refusals, changes Tap discovery (no own read for settled rows naming the charge, head re-read after a
  multi-page list) and adds `outcome`, `id` and `actor` to the operator exit. Tunnel: Pinggy. Fresh
  database per run.
  - Run 1 void (Pinggy closed the tunnel after 2 minutes).
  - Run 2 (both providers): **144 PASS, 6 FAIL, 7 NOTE**: all harness or sandbox limits (SW, MS2, TD1,
    LGW harness; MP1 and L1: Tap refuses repeated refund amounts).
  - Run 3 (both providers): **148 PASS, 2 FAIL (MP1, L1: Tap stops accepting refunds on a charge after
    16), 7 NOTE**.
  - Runs 4–7 (Tap only, adding UX1 from run 5): 51/3/5, 50/4/6, 52/3/6, and run 7 **53 PASS, 2 FAIL
    (UX1 and L1: F11-1), 6 NOTE**.
  - Run 8 (Moyasar only, adding VR1): **115 PASS, 1 FAIL (LGW, harness), 5 NOTE**.
  - No money moved at a provider wrongly, and 0 totals mismatches. The ledger mismatches all come from
    F11-1 or from refunds made outside the engine that nothing read afterwards. New behaviour holds:
    Moyasar refund and void refusals book a dashboard refund (MD1, VR1), Tap recovery books a dashboard
    sibling (TS1), concurrent lifts give one 200 and one 409 (LC1), no own reads for settled Tap rows
    (TD1), F10-2 fixed (MS2). One engine finding: **F11-1**, a settled Tap list row under an ID Tap does
    not know is booked as a refund (a phantom, with its callback), and no later complete read undoes it.
    Not reachable here: a second Tap list page (the sandbox caps refunds per charge) and any
    `discrepancy.unexplained` hold.
- **Round 10** (2026-12-03, 20:08–21:09 UTC; build: frozen snapshot `/private/tmp/gcc-r15-snapshot/dist`,
  2,681 tests passing, copied to `.dist-snapshot/`). This build adds the operator exit
  (`resolve-discrepancy`), the coverage cap, verify-before-re-send for refund recovery, a 5-minute
  discovery confirmation, the F9-2 fix and Moyasar/Tap scrubbing changes. Tunnel: Pinggy.
  - Run 1 (both providers): **136 PASS, 7 FAIL, 4 NOTE**. FAILs: F72, D1a, DT2 (F10-1), B1 (harness:
    admin reads now carry `refundEvidence`), MS2 (F10-2), TI3 (harness, H10-1), DT3 (DT2's leftover block).
  - Run 2 (both providers, harness adapted): **137 PASS, 4 FAIL, 7 NOTE**. FAILs: MS2 (F10-2), and
    M7.1a, WI1 and LGW, which all trace back to one transient Moyasar network error at checkout.
  - Run 3 (Moyasar only, LGW fixed): **110 PASS, 1 FAIL (MS2, F10-2), 5 NOTE**.
  - **0 ledger and 0 totals mismatches** in all three runs. No money moved wrongly. The operator exit,
    the coverage cap clearing on its own (DT4), the F9-2 fix and verify-before-re-send all work against
    both sandboxes. Two engine findings: F10-1, a typed adapter block now keeps the impossible amount
    as evidence, so blocks that cleared on their own in round 9 (D1a, F72, DT1→DT2) now need the operator
    exit; and F10-2, a malformed money amount is quoted back in the 400 body.
- **Round 9** (2026-12-03, 17:47–18:27 UTC; build: frozen snapshot `/private/tmp/gcc-r13-snapshot/dist`,
  2,514 tests passing, copied to `.dist-snapshot/`). This build makes typed discrepancies name their
  refunds and voids (F8-1), keeps each required refund's money on the block (`refundEvidence`),
  answers every reconcile discrepancy with 409 (N8-1), keeps incomplete reads scheduled
  (`incompleteRead`), and makes a void or cancel verification failure under a block answer
  `PROVIDER_DISCREPANCY`. Tunnel: Pinggy.
  - Run 1 (both providers): **133 PASS, 5 FAIL, 2 NOTE**. Two FAILs were a harness bug (VCB, which
    then broke VC2; H9-1). DT3 is an engine finding (F9-1). TI3 failed only because DT3's block was
    still standing. CUB failed on F9-2.
  - Run 2 (both providers, harness fixed, TI3 moved before DT3, CUB records F9-2 as a NOTE):
    **137 PASS, 1 FAIL (DT3, F9-1), 4 NOTE (M9, CUB-RETRY, TAPREF, X8)**.
  - **0 ledger and 0 totals mismatches** in both runs. No money moved wrongly. Two engine findings:
    F9-1, a Tap block that no consistent read can ever clear (refunds and voids on the charge stay
    refused for good), and F9-2, a cancel retried inside the grace under a block answers
    `CANCEL_OUTCOME_UNKNOWN`, not `PROVIDER_DISCREPANCY`. One design consequence: F72P, a typed
    Moyasar block on an unrefunded payment never clears.
- **Round 8** (2026-12-03, 16:59–17:14 UTC; build: frozen snapshot `/private/tmp/gcc-r12-snapshot/dist`,
  2,436 tests passing, copied to `.dist-snapshot/`). This build clears discrepancy blocks by generation,
  adds `PaymentOrderState.incomplete`, typed adapter discrepancies (F7-2 fixed), input-first
  `resolve-refund` validation (F7-1 fixed), Tap `refundsCarryRequestKey`, and new error precedence
  for blocks and void/cancel unknown outcomes. Tunnel: Pinggy.
  - One full run: **127 PASS, 1 FAIL (X4: harness, H8-1), 3 NOTE (M9, TAPREF, X8)**. With the X4 fix
    re-evaluated offline on the same logs: every scenario passes.
  - **0 ledger and 0 totals mismatches.** No engine money bug. One design-level finding (F8-1: a block
    raised inside `fetchOrder` names no `refundIds`, so the next clean snapshot clears it without an
    individual refund read).
- **Round 7** (2026-12-03, 15:29–15:50 UTC; build: frozen snapshot `/private/tmp/gcc-e2e-r7-snapshot/dist`,
  copied to `.dist-snapshot/`). This build adds callback `totals`, signed void callbacks, the
  discrepancy block (409 `PROVIDER_DISCREPANCY`), `resolve-refund`, `openRefunds`/`discrepancy` on
  admin reads, `unproven` in the sweeper, `refundIds[]`, direct void facts and a routine
  `ensureWebhook` that never deletes. Tunnel: Pinggy.
  - Full run: **96 PASS, 10 FAIL, 2 NOTE**. Every Tap scenario passed; the Moyasar FAILs came from
    Moyasar's account rate limit (429) and three harness defects.
  - Moyasar-only run 2: **65 PASS, 7 FAIL, 4 NOTE** (429s again). Run 3, with pacing: **88 PASS, 0 FAIL, 4 NOTE**.
  - Every scenario passed. **0 ledger and 0 totals mismatches.** No engine money bug; two
    documentation-level findings (F7-1 `resolve-refund` check order, F7-2 Moyasar adapter rejections
    set no discrepancy block).
- **Round 6** (2026-12-03, 12:47–13:17 UTC; build: frozen snapshot `/private/tmp/gcc-e2e-r6-snapshot/dist`,
  copied to `.dist-snapshot/`). This build rebuilds the money ledger: one entry per native ID,
  Moyasar `<paymentId>:refund` and attempt IDs, 409 `VOID_OUTCOME_UNKNOWN`, warn-level unknown
  outcomes, percent-encoded callback IDs, Tap `providerPaymentId` and a local Tap minimum.
  Tunnel: Pinggy.
  - Full run: **92 PASS, 3 FAIL (T6a, T7a: browser stall on Tap's hosted page; X1: harness, H6-1), 1 NOTE (M9)**.
  - Tap-only re-run: **36 PASS, 1 NOTE (X8 not hit)**.
  - Every scenario passed. **0 ledger mismatches.** No engine bug was found.
- **Round 5** (2026-12-03, 11:21–11:41 UTC; build: frozen snapshot `/private/tmp/gcc-r7-snapshot/dist`
  from 14:03 local, copied to `.dist-snapshot/`). The engine adds operator holds by `commandId`,
  `awaiting_reconciliation`, refused re-sends, a Tap sweeper re-send, and 503 on a throttled
  webhook. Tunnel: Pinggy, because Cloudflare quick tunnels answer `error code: 1015` for this machine.
  - Full run: **91 PASS, 2 FAIL (T5, TP3: harness, H5-1), 1 NOTE (M9)**.
  - Tap-only re-run after the harness fix: **33 PASS**.
  - Every scenario passed. No engine bug was found.
  - An earlier round-5 attempt (10:43–11:08 UTC, r6 snapshot) was blocked by quick-tunnel failures.
- **Round 4** (2026-12-03, 09:44 UTC; build 09:38 UTC): the engine after round 4 (one provider
  checkout per order reference, uncertain-refund handling, operator `resolve-command`). Built once
  from the frozen snapshot `/private/tmp/gcc-r4-snapshot`, then its `dist/` copied to `.dist-snapshot/`.
  Full run: **73 PASS, 2 FAIL (RT, X5), 1 NOTE (M9)**. RT failed on a wrong harness expectation:
  the engine behaved correctly (see below). X5 fails only on `null`-valued url keys (R4-1).
- **Round 3** (2026-12-02, 22:48 UTC; build 22:44 UTC): the engine after the round-2 fixes.
  `pnpm build`, then `dist/` copied to `.dist-snapshot/` right away. Result: **64 PASS, 1 FAIL (X5),
  1 NOTE (M9)**.
- **Round 2** (2026-12-02, 21:52 UTC): the engine after the round-1 fixes. `pnpm build`, then
  `dist/` copied to `.dist-snapshot/`. Result: **54 PASS, 1 FAIL (X2b), 1 NOTE (M9)**.
- **Round 1** (2026-12-02, 20:26 UTC build): the engine before the fixes. Its tables are kept below for comparison.

## How to run

```sh
pnpm build && rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R dist examples/gcc-payments-e2e/.dist-snapshot
# round 4 instead built a frozen copy of the tree: (cd /private/tmp/gcc-r4-snapshot && pnpm build), then copied its dist/
node --env-file=.env.local examples/gcc-payments-e2e/run.mjs              # both providers (~10 min)
node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --only tap   # one provider
node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy   # skip cloudflared (round 5)
# round 5: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r7-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
# round 6: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-e2e-r6-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
# round 7: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-e2e-r7-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#          node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy [--only moyasar|tap]
#          Moyasar pacing: MOYASAR_MIN_GAP_MS (server, 900), MOYASAR_RUNNER_GAP_MS (runner, 900), MOYASAR_SETUP_PAUSE_MS (12000)
# round 8: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r12-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#          node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy   (same pacing as round 7)
# round 9: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r13-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#          node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy   (same pacing; browser session e2e-r9)
# round 10: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r15-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#           node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy [--only moyasar]   (same pacing; session e2e-r10; ~25 min, TI3 waits ~5 min)
# round 11: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r17-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#           node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy [--only moyasar|tap]   (same pacing; session e2e-r11; both ~35 min, Tap only ~25 min)
# round 12: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r21-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#           node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only tap        (session e2e-r12; ~30 min, DS1 waits ~3 min for Tap's list)
#           PORT=3211 E2E_SESSION=e2e-r12m node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only moyasar   (beside it; ~10 min)
# round 13: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r24-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#           PORT=3210 E2E_SESSION=e2e-r13 node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only tap        (~35 min)
#           PORT=3211 E2E_SESSION=e2e-r13m node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only moyasar   (beside it; ~12 min)
# round 14: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r27-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#           PORT=3211 E2E_SESSION=e2e-r14m node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only moyasar   (~17 min)
#           PORT=3213 E2E_SESSION=e2e-r14v nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only tap &   (~32–80 min; detach it)
# round 15: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r29-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#           PORT=3211 E2E_SESSION=e2e-r15m nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only moyasar & disown   (~19 min)
#           PORT=3214 E2E_SESSION=e2e-r15u nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only tap & disown       (~33 min; beside it)
# round 16: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r30-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#           PORT=3211 E2E_SESSION=e2e-r16m nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only moyasar > m.log 2>&1 &   (~18 min)
#           PORT=3215 E2E_SESSION=e2e-r16v nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only tap > t.log 2>&1 &       (~36 min; beside it; TA1 waits ~3 min for Tap's list)
# round 17: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r32-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#           PORT=3216 E2E_SESSION=e2e-r17m nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only moyasar > m.log 2>&1 & disown   (~21 min)
#           PORT=3218 E2E_SESSION=e2e-r17w nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only tap > t.log 2>&1 & disown       (~46 min, inside Pinggy's 60; TA1, TA2 and OW1 each wait ~3–4 min for Tap's list)
# round 18: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r33-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#           PORT=3233 E2E_SESSION=e2e-r18m5 nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only moyasar > m.log 2>&1 &   (~27 min; HR1 adds ~5 min)
#           PORT=3231 E2E_SESSION=e2e-r18t2 nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only tap > t.log 2>&1 &       (~48 min)
#           PORT=3232 E2E_SESSION=e2e-r18n4 nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only tapnew > n.log 2>&1 &    (~9 min; one fresh charge: SF1, SF2, IF1, SF1c)
#           start each tunnel at least a minute after the previous one (a Pinggy start 3 s after another printed no URL)
# round 19: rm -rf examples/gcc-payments-e2e/.dist-snapshot && cp -R /private/tmp/gcc-r35-snapshot/dist examples/gcc-payments-e2e/.dist-snapshot
#           PORT=3242 E2E_SESSION=e2e-r19t nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only tap > t1.log 2>&1 & disown        (~60 min: at Pinggy's limit, see N19-3)
#           PORT=3243 E2E_SESSION=e2e-r19m2 nohup node --env-file=.env.local examples/gcc-payments-e2e/run.mjs --tunnel pinggy --only moyasar > m2.log 2>&1 & disown  (~31 min; NF1/NF1b/HR1 add ~12 min; start a minute after the Tap run)
```

`run.mjs` starts `cloudflared tunnel --url`, falling back to a Pinggy SSH tunnel (round 5), then starts `server.mjs` with the tunnel as the Better Auth
`baseURL`. The server runs node:sqlite, email and password, and `gccPayments()` with Moyasar and Tap
plus `checkout`, `orders`, `webhooks` and `admin`. Callbacks go to `.data/run-*/callbacks.jsonl` and
logs to `logs.jsonl`. The runner also reads the sqlite file read-only. Only the webhook paths, the
return paths and `/payment/*` are reachable through the tunnel. At the end the runner deletes every
Moyasar webhook on its tunnel host (round 7; before, only the one it registered), then stops the server, the tunnel and the browser session
(`agent-browser --session e2e-r8`; round 7 used `e2e-r7`, round 6 used `e2e-r6`, round 5 `e2e-r5`; earlier rounds used `e2e-r4`, `e2e-r3` and `e2e-r2`).

Round 2 added these local-only control routes to `server.mjs`, under `/e2e/`. The tunnel answers 404 for them.

| Route | What it does |
|---|---|
| `POST /e2e/reconcile-pending` | Calls the SERVER_ONLY sweeper `auth.api.gccPaymentsReconcilePending({ body })`. |
| `POST /e2e/drop` `{ kind, match }` | The server answers a matching webhook (200) or return (a plain page) itself; the engine never sees it. `DELETE` clears the rules. |
| `GET /e2e/deliveries` | Metadata of every webhook delivery received (provider, event type, object IDs, status, engine ack). Never the body. |
| `POST /e2e/redeliver/:n` | Re-POSTs delivery `n`'s exact raw body and headers to the public webhook URL, through the tunnel. |
| `POST /e2e/fault` `{ method, urlIncludes, urlExcludes?, bodyIncludes?, mode, times? }` (round 4) | The next matching outbound provider request fails with `TypeError: fetch failed`. `drop-request` never sends it, so the provider never sees it. `drop-response` sends it, reads the provider's answer, then throws, like a connection lost after the provider acted. `server.mjs` wraps `globalThis.fetch` before it constructs the providers, so rules match Moyasar and Tap requests alike. Round 8: `delay-response` with `delayMs` sends the request and hands the engine its real answer `delayMs` later. `DELETE` clears the rules and `GET /e2e/fault-hits` lists the hits. Round 7: `skip` lets the first N matching requests through, and `rewrite-response` with `rewrite: { matchId, set }` sends the request and hands the engine the provider's real JSON with `set` merged into every object whose `id` is `matchId` (an inconsistent read; nothing changes at the provider). Round 12: `omit-object` with `rewrite: { matchId }` removes every array element with that `id` from the real answer, and `rewrite-url` with `rewrite: { from, to }` sends the request to another URL and hands the engine that real answer. |

Webhooks now reach Better Auth through `auth.handler(new Request(...))` with the buffered body, so the
server can keep raw deliveries. Raw bodies stay in the server's memory only: Moyasar's carry the
webhook secret.

**How the sweeper scenarios stay honest.** The provider really delivers the webhook, and the payer's
browser really hits the return URL. The server answers both itself, so the engine learns nothing
from them. The order stays `new` while the provider shows it paid, and only the sweeper can settle
it. Afterwards the dropped delivery is replayed, as a late webhook would arrive.

## Round 19 runs

Build: the frozen snapshot `/private/tmp/gcc-r35-snapshot/dist` (prebuilt, 4,554 tests passing), copied with
`rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r35-snapshot/dist .dist-snapshot`. `diff -rq` was clean before every run.
Nothing was built in the live repo or the snapshot, and `src/`, `tests/` and `docs/` were not touched. Every run starts on a
fresh sqlite database. Tunnel: **Pinggy** (`--tunnel pinggy`), with a fresh tunnel per run. Pacing as in rounds 7–17: 900 ms
between the engine's Moyasar requests, 900 ms between the runner's, and 12 s between paid-order setups. Every runner was started
detached (`nohup … & disown`).

**Round 18 was lost.** Its runs on the r33 build (`run-2026-12-04T17-…` and `T18-…`) were cut off by a network/API outage at
about 22:00 local (18:00 UTC) on 2026-12-04 (`getaddrinfo ENOTFOUND <tunnel>`, "Tap … request failed: network error") and no
results section was written. Its harness edits were reviewed for round 19: the setup retry (H18-1), `ownerCallWaiting` and the
`tapnew` phase are kept. Its HR1 is replaced: it used a refund that really landed at Moyasar, so the resolution's own pass found
that refund by identity and cleared the hold at once (H18-6), and the two-pass rotation was never shown.

| Run | Scope | Port / session | Time (UTC) | Result |
|---|---|---|---|---|
| `run-2026-12-05T01-52-20-726Z` (T1) | Tap | 3242 / `e2e-r19t` | 01:52–02:52 | **71 PASS, 0 FAIL, 7 NOTE** (F10-1, TS1-READS, DS1-OTHER, MP1-LIMIT, TPEND, N9-UNSHOWN, TAPREF). NF1T and IF1 passed, and every round-17 Tap step passed again. Tap: 245 requests (221 × 200, 18 × 400, 6 × 429 on charge GETs at 01:53–01:54 from the shared sandbox, absorbed by retries). Step time 60.1 min (N19-3) |
| `run-2026-12-05T01-53-48-984Z` (M1) | Moyasar | 3241 / `e2e-r19m` | 01:53–02:24 | **136 PASS, 1 FAIL, 10 NOTE**. Only S0 failed: the ping through the tunnel succeeded, then the one-shot probe of a non-public path threw "fetch failed" (Pinggy had just come up). Every later step reached the server through the same tunnel. Harness defect **H19-1**, fixed for M2. NF1, NF1b and HR1 passed. Moyasar: 499 engine requests (471 × 200, 26 × 201, 2 × 429 on invoice GETs at 02:00:58, absorbed by the adapter's back-off) |
| `run-2026-12-05T02-25-05-585Z` (M2) | Moyasar | 3243 / `e2e-r19m2` | 02:25–02:56 | **137 PASS, 0 FAIL, 11 NOTE** (M9, F10-1 × 2, CP1-BOOKED, CP1-ABOVE, CP3-INFEASIBLE, PX1-INFEASIBLE, HR1-429-1, WH1-NULL, TAPREF, X8). H19-1 fixed. Moyasar: 506 engine requests (471 × 200, 26 × 201, 9 × 429: 6 in HR1's first held-read burst at 02:47:52–56 and 3 in its first reconcile pass at 02:49:48–50, absorbed by the adapter; no step affected) |

**Round-19 verdict:** the clean pair is Moyasar **M2 (137/0/11)** and Tap **T1 (71/0/7)**. No engine bug, no money moved wrongly,
and 0 totals and 0 ledger mismatches in all three runs. M1's only FAIL is harness defect H19-1. M1's NF1, NF1b and HR1 evidence
matches M2's.

**What round 19 shows:**
- **NF1, typo-ID release on Moyasar** (new; M1, M2 identical). A 1.00 refund whose POST was dropped before Moyasar (0 POSTs
  reached it) → 409 `REFUND_OUTCOME_UNKNOWN`, pending. After IF1 (below), `applied` naming a made-up `<uuid>:refund` → 200
  `completed` with a hold (`awaiting_reconciliation` 100 on the admin read). **`not_applied` → 200 `released`**; the released
  record has `unshownRefundIds: [the typo]` and `actor`; the answer is
  `{resolved, commandId, command: "released", operation, reference, outcome}` (the IDs are on the stored record and in the warn
  line "an operator (<admin id>) released refund command … its hold named refund …, which the order never recorded and whose own
  provider read showed no money"). The release read made 2 invoice GETs and 0 POSTs. A repeat → 200 `unchanged`. Moyasar
  refunded 0, order 500/0/0, nothing reserved, 0 refunded callbacks; ledger and totals agree.
- **NF1b, `<paymentId>:refund` of a never-refunded payment** (new; M1, M2). Same setup with 2.00, `applied` naming
  `<paymentId>:refund` → hold, nothing recorded under that ID. **`not_applied` → 200 `released`, `unshownRefundIds:
  ["<pid>:refund"]`, `actor`**: the payment's own read showed 0 refunded and not succeeded. No money moved; ledger and totals agree.
- **HR1, the held-read cap** (new; M1, M2 identical in counts). A 3.00 refund whose POST never reached Moyasar; after the grace,
  `applied` naming 60 made-up `<uuid>:refund` IDs → a hold on 60.
  - Pass 0 (the resolution's follow-up read): **50 held IDs read** (50 warn lines), 52–56 invoice GETs.
  - Reconcile 1 and 2, 65 s apart: **50 each** (51–53 invoice GETs), overlap 40, **union 60 of 60**. The rotation continued
    where the previous pass on the process stopped.
  - `not_applied` with 60 unrecorded IDs → **409** `MONEY_COMMAND_CONFLICT` ("… or is unrecorded and its own read shows money
    or could not be made"), **0 invoice GETs** (more than 50 proves nothing), hold kept.
  - `applied` correcting the hold to 50 of the IDs → 200 `updated` (its pass read all 50); **`not_applied` → 200 `released` with
    exactly those 50 in `unshownRefundIds`** (51 invoice GETs). No money moved; ledger and totals agree. Each Moyasar held read
    costs one full invoice GET (N19-1).
- **NF1T, typo-ID release on Tap — the round-32 adapter finding** (new; T1). On the sweeper's charge after OW2b: an engine
  refund of 0.29 whose POST never reached Tap (0 real POSTs), recovery starved → 409, pending. After IF1, `applied` naming a
  well-formed ID Tap never issued (`re_TS00A0000000000NF1…`) → hold on 29. **`not_applied` → 200 `released`** (r33/r34: 409),
  **`unshownRefundIds: [typo]`, `actor`**; repeat → `unchanged`. The typo was read three times, each a GET answered **400 (code
  9997)**: by the hold's follow-up read (warn "could not be read: tap: the refund was not found"), by the release, and by
  **`verify-refunds`, which still answers `unreadable` ("tap: the refund was not found")**. Tap refunds 7 → 7, 0 new callbacks,
  order 300/79/0 unchanged, no open command; ledger and totals agree.
- **IF1, the in-flight 409** (new; M1, M2, T1). Called right after the dispatch, `resolve-command applied` answered **409
  `MONEY_COMMAND_CONFLICT` with the command's `commandId`** ("A dispatch of this command may still be in flight; retry shortly").
  Retried every 5 s: still 409 at 55 s, then accepted (200) on the next try, on both providers (the dispatch ended with its lease, so
  the grace is 60 s). `results.json` `round19.inflight` also lists the runner's automatic waits: NF1b's `applied` 62 s and HR1's
  106–110 s (that try includes the 50-ID follow-up read). No completed command made during its dispatch was met, so the ~2-minute
  grace was not observed.
- **Tap read cost** (`round15.tapRefundGets`, T1). A plain refresh or reconcile of ordinary partial refunds makes **0** refund
  detail GETs: TL, TD1, T5, MP1 (16 refunds). OW2, OW2b and TPREC 0. Observed-key confirmation: TA1 3, TA2 3; OW1 1, OW1r 1 (N17-3);
  NF1T 3 (all on the typo). Anomalous by design: RT 9, TS1 4, DT2 10, DT3 14, DT4 13, TI2 5, VF1 4.
- **Unchanged behaviour still holds** (M2, T1): OW1, OW1r, OW2, OW2b, TA1, TA2, TPREC, CP1 (`observedMinor [300,400,500]` in the
  stale scope), DTO1 (M2 60 reads, all `refundOwnership: []`; T1 23 reads, 10 non-empty, decision keys `actor, commandId,
  decidedAt, id, overruledKeys, reason, refundIds`), TR0–TR2, TS1 (NOTE TS1-READS), CP2, CP3 (CP3-INFEASIBLE), DS1, CU1/CUB, UN1,
  VF1, WH1, MI1, MO1, LGI, UX1, TD1, MP1 (MP1-LIMIT), DT2–DT4, TI1–TI3, SW (`settled 3, unresolved 1`), SWU (`unproven` 0 in every
  sweep), RS2, TP2/TP2b, MD1, VR1, LC1, MS1/MS2, W2s, X1 (M2 84 callbacks, T1 42, all distinct), X5, X8, X9 (M2 16 orders, T1 3,
  monotonic), LGR, LGM, N9 (M2 16/16, T1 7/7 → 409), RC5 (1,001 IDs → 400), C1, C2.

Moyasar webhooks on the account: **1 before round 19**, left by round 18's interrupted 18:34 UTC run (a Pinggy URL), deleted at
01:52 UTC → **0** (independent `GET /v1/webhooks` before and after). M1 and M2 each created 3 (setup, W2s, W2); W2 deleted two and
C1 the third ("before run 0, before cleanup 1 … now 0"). An independent count between M1 and M2 (02:24:57) was 0. Tap runs create
none. **0 after the last run**: an independent `GET /v1/webhooks` at 02:56:43 UTC.

### Harness changes made in this round

- **`run.mjs`:**
  - Session `e2e-r19` (`E2E_SESSION` overrides it), a "Round 19" header paragraph, and a `round19` block in `results.json`.
  - **`adminCall` waits out the in-flight 409** on `resolve-command` and `resolve-refund-owner` (409 with "may still be in flight":
    retried every 5 s for up to 4 minutes, each wait recorded in `round19.inflight`). `adminCallRaw` returns the first answer, for
    RA1's two in-grace probes and the round-18 `tapnew` IF1. `ownerCallWaiting` records into `round19.inflight`.
  - **Moyasar:** round 18's `Q0hr`/HR1 replaced by `Q0nf` (a 5.00 order never refunded) with NF1 (+ IF1), NF1b and HR1 (above).
  - **Tap:** new NF1T (+ IF1) after OW2b on the sweeper's charge; `^NF` added to the refund-detail GET step filter.
  - **H19-1:** S0's non-public probe is retried like the ping.
  - Kept from round 18: H18-1 (setup retry on a runner-side "fetch failed"), `ownerCallWaiting`, `--only tapnew` (SF1, SF2, IF1
    via `resolve-refund-owner`, SF1c; not run in round 19).
- **`server.mjs`:** unchanged.

## Round 19 steps

M2 for Moyasar, T1 for Tap. **new** marks a scenario first run in round 19.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| NF1 **new** | Typo-ID release, Moyasar `<uuid>:refund` | **PASS** (M1, M2) | POST dropped (0 real) → 409, pending; `applied [typo]` → hold 100; `not_applied` → 200 `released`, `unshownRefundIds [typo]`, `actor`; repeat `unchanged`; 2 invoice GETs, 0 POSTs; Moyasar 0, order 500/0/0, 0 callbacks; ledger/totals agree |
| NF1b **new** | Typo-ID release, Moyasar `<paymentId>:refund` of a never-refunded payment | **PASS** (M1, M2) | `applied [<pid>:refund]` → hold, nothing recorded under it; `not_applied` → 200 `released`, `unshownRefundIds ["<pid>:refund"]`, `actor`; no money; ledger/totals agree |
| NF1T **new** | Typo-ID release, Tap ID never issued | **PASS** (T1) | POST dropped (0 real) → 409; `applied [typo]` → hold 29; `not_applied` → 200 `released`, `unshownRefundIds [typo]`, `actor`; repeat `unchanged`; typo GETs 3 × 400 (9997); `verify-refunds` → `unreadable`; Tap 7 → 7, 0 callbacks, order 300/79/0; ledger/totals agree |
| HR1 **new** | Held-read cap (60 held IDs) | **PASS** (M1, M2) + NOTE HR1-429-1 (M2) | Passes 0/1/2 read 50/50/50 held IDs, union 60/60; invoice GETs 51–56 per pass; `not_applied` with 60 → 409, 0 reads; corrected to 50 → `updated`; `not_applied` → `released`, the 50 unshown; no money |
| IF1 **new** | In-flight 409 right after a dispatch | **PASS** (M1, M2, T1; inside NF1 and NF1T) | First `resolve-command` → 409 `MONEY_COMMAND_CONFLICT` + `commandId`; 409 through 55 s; accepted at ~60 s (Moyasar 62 s; Tap 88 s including the follow-up read) |
| S0 | Tunnel reaches the server | PASS (M2, T1) / FAIL (M1, H19-1) | M1: ping 200, then the one-shot non-public probe threw "fetch failed" |
| OW1, OW1r, OW2, OW2b, TA1, TA2, TPREC | Round-17 ownership and lookup steps (Tap) | PASS (T1) | As round 17: OW1 listed after 233 s, refresh charge 2 / list 2 / detail 1, disown released; TA1 listed after 161 s; TA2 after 154 s, reconcile charge 2 / list 2 / detail 1 |
| CP1, DTO1, RC5, SW, others | Round-17 set | PASS (M2, T1) | See "Unchanged behaviour still holds" |

### Ledger and totals mismatches

`totalsMismatches`: **none** in any run (`results.json` `round9.totalsMismatches` is `[]` in T1, M1 and M2), including after NF1,
NF1b, HR1 and NF1T. `ledgerMismatches`: **none**. Every scenario-level three-way check (order vs provider vs callbacks) passed,
including NF1, NF1b, HR1, NF1T, OW1, OW1r, OW2, TA1, TA2, TS1, CP1, CP2, CP3, TR0–TR2, MD1, VR1, LC1, DS1, VF1, UN1, UX1, TP2b, MP1
and TL. L1 agreed on every order (M2 21 orders, T1 3).

## Round 19 findings

**No engine bug found in `src/`: no money moved wrongly, and nothing contradicts the docs.** Notes for the fixer:

**N19-1. Each held Moyasar refund ID costs a full invoice GET.** With 50 or more held IDs a pass makes ~50 invoice GETs in a burst. At
900 ms pacing this met 6 and 3 Moyasar 429s in M2's HR1 (absorbed by the adapter, every read made). This is the cost the cap bounds; a
hold naming many Moyasar IDs could reuse one invoice read per pass. Cost only.

**N19-2. `unshownRefundIds` is not in the `resolve-command` answer.** The release answer is `{resolved, commandId, command, operation,
reference, outcome, order}`. The released IDs are on the stored record and in the warn line (with the admin's user ID), and admin
order reads do not list released commands, so an operator sees them only in the logs. As documented (r34: internal only). Docs only.

**N19-3. The full Tap run now sits at Pinggy's 60-minute limit.** T1's steps add up to 60.1 minutes (01:52–02:52); TD1 alone took
237 s (Tap list lag) against 19 s in round 17. The tunnel held, but any further Tap step or a slower sandbox would cross the limit.
Split the Tap run for the next round (for example, move the round-17 ownership steps and NF1T to `--only tapnew`). Harness only.

**Harness defect fixed this round:** H19-1 (S0's non-public probe had no retry).

## Round 19: not covered

- **Engine I1 and I2 (reopen-and-hold on one write, `splitCarries` with `some`):** need a provider that splits a refund; neither
  sandbox does (as the r35 summary says).
- **The ~2-minute grace on a completed command a read finished during its dispatch:** no such command was met. Every in-flight 409
  seen ended ~60 s after its dispatch ended.
- **`resolve-refund-owner` in flight (IF1 via the owner route), SF1/SF2 (`SINGLE_FAILURE_NAMED`, a hold on a command saved as
  failed):** they live in `--only tapnew`, which was not run (T1 was already at Pinggy's limit). Round 18's tapnew runs on r33 saw
  the owner-route 409 last ~60 s; they are not evidence for r35.
- **A refund command saved as failed reopening as a hold:** needs a later live refund carrying its confirmed key; Tap's idempotent
  replay returns the original refund, and Moyasar has no key.
- **Tap `unidentified` holds and the `UNSHOWN_OPPOSED`, `UNSHOWN_SUCCESS` and `OUTGROWN_SUCCESS` gaps; `incompleteKind: "gap"`
  after an earlier larger charge read:** need opposite or stale copies of one refund across reads in one pass, which were not
  constructed. UX1 and UN1 cover the neighbouring gap and unshown paths.
- **Moyasar invoice 404 during `not_applied` → 409, and an ID of another invoice reported `foreign`:** NF1's typo names no payment
  of the invoice (foreign + not-found, released); a 404 on the invoice itself and a payment of another invoice were not constructed.
- **HR1 on Tap:** not run; 60 detail GETs per pass on the shared sandbox would add minutes to a run already at the tunnel limit.
- **Unchanged from round 17:** contested keys / non-empty `overruledKeys`, a disown refused by a confirmed key, `rejectable` /
  `awaitingProviderMinor`, PX1, a second Tap list page (MP1-LIMIT), TPEND, JOD/KWD money end to end, BenefitPay, X8.

## Round 17 runs

Build: the frozen snapshot `/private/tmp/gcc-r32-snapshot/dist` (prebuilt, 3,895 tests passing), copied with
`rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r32-snapshot/dist .dist-snapshot`. `diff -rq` was clean before every run.
Nothing was built in the live repo or the snapshot, and `src/`, `tests/` and `docs/` were not touched. Every run starts on a
fresh sqlite database. Tunnel: **Pinggy** (`--tunnel pinggy`), with a fresh tunnel per run. Pacing as in rounds 7–16: 900 ms
between the engine's Moyasar requests, 900 ms between the runner's, and 12 s between paid-order setups. Every runner was started
detached (`nohup … &`, then `disown`).

| Run | Scope | Port / session | Time (UTC) | Result |
|---|---|---|---|---|
| `run-2026-12-04T15-15-46-779Z` (M1) | Moyasar | 3216 / `e2e-r17m` | 15:15–15:48 | **131 PASS, 3 FAIL, 10 NOTE**. RC5 sent 51 `refundIds` expecting 400, but the limit is now 1,000 (`MAX_NAMED_REFUNDS`), so the engine accepted them as an `applied` hold (200, `awaiting_reconciliation`; nothing moved). RA2 then found that hold instead of a fresh pending command, and SW settled 2 of 3 because the hold waits for 51 IDs that never appear. Harness defect **H17-1**, fixed for M2. Moyasar: 297 engine requests (266 × 200, 25 × 201, 6 × 429: six invoice GETs at 15:22:45–50, absorbed by the adapter's back-off, no step affected) |
| `run-2026-12-04T15-15-26-757Z` (T1) | Tap | 3217 / `e2e-r17v` | 15:15–16:06 | **69 PASS, 1 FAIL, 7 NOTE**. Only TPREC failed, on the harness's own assertion: the engine refuses SAR 1.005 at its body schema (400 `VALIDATION_ERROR` "Amount has more decimals than its currency supports (TOO_MANY_DECIMALS)"), not `INVALID_AMOUNT`, and the TapClient's message is the generic "request body failed validation". Every refusal happened before fetch, and every positive control reached the stub. Harness defect **H17-2**, fixed for T2. All new ownership scenarios passed (OW2, TA2, OW1, OW1r, OW2b). Tap: 243 requests (211 × 200, 17 × 400, 15 × 429 on charge GETs from the shared sandbox, absorbed by retries) |
| `run-2026-12-04T15-48-47-600Z` (M2) | Moyasar | 3216 / `e2e-r17m` | 15:48–16:09 | **133 PASS, 0 FAIL, 10 NOTE** (M9, F10-1 × 2, CP1-BOOKED, CP1-ABOVE, CP3-INFEASIBLE, PX1-INFEASIBLE, WH1-NULL, TAPREF, X8). H17-1 fixed. Moyasar: 239 engine requests (214 × 200, 25 × 201), 0 × 429 |
| `run-2026-12-04T16-07-01-668Z` (T2) | Tap | 3218 / `e2e-r17w` | 16:07–16:52 | **70 PASS, 0 FAIL, 7 NOTE** (F10-1, TS1-READS, DS1-OTHER, MP1-LIMIT, TPEND, N9-UNSHOWN, TAPREF). H17-2 fixed. Every new step passed again with the same evidence as T1 (OW1 listed after 250 s, TA2 after 188 s). Tap: 249 requests (211 × 200, 16 × 400, 21 × 429 on charge GETs and 1 × 502 on a refund-list POST at 16:19:47, all from the shared sandbox and absorbed by retries) |

**Round-17 verdict:** the clean pair is Moyasar **M2 (133/0/10)** and Tap **T2 (70/0/7)**. No engine bug, no money moved wrongly, and 0
totals and 0 ledger mismatches in all four runs. The FAILs in M1 and T1 are harness defects H17-1 and H17-2.

**What round 17 shows:**
- **OW1, operator disown on Tap** (new; T1, T2). The engine's 0.13 refund POST was dropped before it reached Tap (1 dropped
  POST, 0 real), and its recovery reads were starved → 409 `REFUND_OUTCOME_UNKNOWN`, command pending. A 0.14 refund made straight
  through Tap's API then carried the command's request key as `reference.idempotent` (Tap echoed it). This is the README's
  "dashboard refund tagged with the key" case, and it is honest: the command's request really never landed.
  - Tap's list showed the outside refund after 250 s (T1).
  - A plain refresh (charge 2, list 2, detail 1: the plain read plus the inline lookup) **booked 0.14 with `keyObserved: true`**
    and left the command **pending**. The lookup cannot confirm a refund of another amount. No block was raised.
  - **A plain `not_applied` → 409 `MONEY_COMMAND_CONFLICT`**, naming the refund and the exact `disownRefundIds` to send.
  - Refusals: `applied` + `disownRefundIds` → 400 `VALIDATION_ERROR`; disowning the no-key sibling → 409 ("does not carry this
    command's request key as an observed-only record"); 1,001 IDs → 400. None changed the command.
  - **Disown → 200 `released`, `disownedRefundIds: [the refund]`**; a repeat → 200 `unchanged` with the same IDs. The journal
    entry is `released` with `disownedRefundIds` and the same `requestKey`.
  - The refund **stays booked** (refunded 65 → 79), one `refunded` callback for it (14), none at the release; Tap shows 6 → 7
    refunds, 0 engine POSTs. A later refresh makes 0 detail GETs and reopens nothing. Ledger and totals agree.
- **OW1r, a same-key reissue after the disown** (new). The same body again (same `merchantRefundId` and amount, so the same key).
  The engine POSTed once, and Tap replayed `reference.idempotent` onto the disowned 0.14 refund (no new refund at Tap).
  - The engine answered **409 `REFUND_OUTCOME_UNKNOWN` "tap: refund response identity mismatch"** and kept the new command
    pending: the disowned refund did not complete it. A refresh after the grace left it pending too.
  - `applied` naming the disowned refund → 409 ("the order records it with 14 minor units"); a plain `not_applied` → 409 naming
    the same observed carrier.
  - The README route for this row worked: `resolve-refund-owner` with `commandId: null` → 200 `updated`, then a plain
    `not_applied` → 200 `released`. Money unchanged (79), no callback, ledger and totals agree.
- **OW2, `resolve-refund-owner`** (new). On TA1's completed command, naming its own refund → **200 `updated`**,
  `overruledKeys: []`, one `refundOwnership` entry `{id, actor, decidedAt, refundIds, commandId, overruledKeys, reason}`; a repeat
  → 200 `unchanged` with no new entry. No money, callback or command state moved.
  - Refusals: an unknown command → 404 `MONEY_COMMAND_NOT_FOUND`; an unrecorded refund → 409 `MONEY_COMMAND_CONFLICT` ("The order
    records no refund …"); no `reason` → 400; 1,001 IDs → 400 ("<=1000 items"); the buyer → 403.
  - The no-key dashboard sibling decided for no command → 200 `updated`, repeat `unchanged`, still booked; the ledger entry
    carries an `owner`.
  - **OW2b:** naming OW1's released command → 409 ("This command was released; it cannot own a refund"); naming TA1's refund for
    TA2's completed command → 409 ("Command …'s result or hold names refund …; resolve that command first"). Nothing changed.
- **TA2, the inline lookup from an admin reconcile** (new). TA1's setup with 0.12: POST reply dropped, recovery starved → 409,
  pending. Tap's list showed it after 188 s. The first read after that was `POST /orders/:id/reconcile`, not a refresh:
  **charge 2, list 2, owner detail 1**, the command **completed** (`request` set), one `refunded` callback (12). A repeat reconcile
  made 0 detail GETs. Four held webhooks → 200, 0 new callbacks. Tap 5 → 6, 0 re-sends, ledger agrees.
- **TA1** (T1, T2): identical to round 16. Starved refresh → `keyObserved: true`, pending; plain refresh → charge 2, list 2,
  detail 1, completed; repeats 1/1/0; late webhooks no callback; Tap 4 → 5.
- **TPREC, Tap precision** (new). An admin refund of SAR 1.005 → 400 `VALIDATION_ERROR` ("Amount has more decimals than its currency
  supports (TOO_MANY_DECIMALS)"), **0 Tap POSTs**, no journal entry. The exported `TapClient` (with a blocking fetch stub) refused
  refunds of SAR 1.005, JOD 1.001 and KWD 1.0005 and a JOD 1.0001 charge **before fetch**; refunds of JOD 1.01 and KWD 1.005 and a
  JOD 1.001 charge passed validation and reached the stub. So JOD refunds take 2 decimals and JOD charges 3, as documented.
- **CP1** (M1, M2): **N16-1 is fixed.** The old token's 409 `DECISION_STALE` scope now carries `observedMinor: [300, 400, 500]`,
  equal to the admin read's, under the new generation. The stale-generation call's scope keys are `captureId, generation,
  provenMinor, claimedMinor, observedMinor, bookedMinor, refundFloorMinor, ceilingMinor, decidable`. The rest of CP1 passes as in
  round 16 (decide 3.00, amend +100 / −50, old generation `unchanged`, reopen, 5.00; deltas sum to 500).
- **DTO1:** every admin read carried `refundOwnership` as an array: M2 56 reads, all `[]`; T1 21 reads, 8 non-empty after OW2,
  every decision with `actor`, `decidedAt`, `refundIds`, `commandId` (string or null), `overruledKeys`, `reason` and an `id`.
- **Tap read cost** (refund-detail GETs per step, `results.json` `round15.tapRefundGets`, T1):
  - A plain refresh or reconcile of ordinary partial refunds makes **0**: TL, TD1, T5, MP1 (16 refunds), TA1's and TA2's repeats,
    OW1's post-release refresh.
  - Observed-key confirmation: 1 owner detail GET per completing refresh (TA1) or reconcile (TA2). OW1's unconfirmable key also
    costs 1 detail GET per lookup while the command is pending. OW1r 1, OW2 0, OW2b 0, TPREC 0.
  - TS1 4, TA1 3, TA2 3; anomalous by design: RT 8, TP2b 2, TP3 2, TI2 5, DT2 10, DT3 14, DT4 13, UX1 1, UN1 1, DS1 1, VF1 4,
    T4b 2, T4c 2.
- **Unchanged behaviour still holds** (M2, T1, T2): TR0–TR2, PX1, TS1 (completed in the same request, NOTE TS1-READS again),
  CP2, CP3 (CP3-INFEASIBLE), DS1, CU1/CUB, UN1, VF1, WH1, MI1, MO1, LGI, D2, VD, VR1, MD1, LC1, MS1, MS2, W2s, X1 (M2 82 callbacks,
  T1 42, all distinct), X5, X8, X9 (M2 16 orders, T1 3, monotonic), LGR, LGM, N9 (M2 16/16, T1 7/7 → 409), SW (`settled 3,
  unresolved 1`), SWU (`unproven` 0 in every sweep), TD1, MP1, DT2–DT4, TI1–TI3, RS2, TP2, TP2b, C1, C2.

Moyasar webhooks on the account: **0 before the first run** (an independent `GET /v1/webhooks` at 15:15:14 UTC). M1 and M2 each
created 3 (setup, W2s, W2); W2 deleted two and C1 the third ("before run 0, before cleanup 1, … now 0"). An independent count
between the runs (15:48:47) was 0. Tap runs create none. **0 after the last run**: an independent `GET /v1/webhooks` at 16:53:02 UTC.**

### Harness changes made in this round

- **`run.mjs`:**
  - Session `e2e-r17` (`E2E_SESSION` overrides it), a "Round 17" header paragraph, and a `round17` block in `results.json`.
  - `adminOrder` requires `refundOwnership` (an array; each decision with `actor`, `decidedAt`, non-empty `refundIds`, `commandId`
    string or null, `overruledKeys` array, `reason`), asserted in DTO1.
  - **CP1:** the old token's 409 `DECISION_STALE` scope must carry `observedMinor` equal to the admin read's (300, 400, 500), and the
    stale-generation call's scope must carry `observedMinor`.
  - **New Tap steps** on the sweeper's charge after TA1: TPREC, OW2, TA2, OW1, OW1r and OW2b (above). Their Tap refund-detail GETs
    are recorded like the others (`^OW` added to the step filter).
  - **H17-1:** RC5 sends 1,001 `refundIds` (the limit is now 1,000).
  - **H17-2:** TPREC accepts 400 `VALIDATION_ERROR` or `INVALID_AMOUNT` at the engine, and judges the TapClient's refusals by
    "refused before fetch", not by the message text.
- **`server.mjs`:** unchanged.

## Round 17 steps

M2 for Moyasar, T2 for Tap. **new** marks a scenario first run in round 17. Every round-16 scenario without its own row
passed unchanged, with totals checked in each LG* call.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| OW1 **new** | Operator disown of an observed-only carrier (Tap) | **PASS** (T1, T2) | POST dropped before Tap → 409, pending; outside 0.14 refund with the command's key; refresh: charge 2 / list 2 / detail 1, entry `{succeeded 14, keyObserved true}`, pending. Plain `not_applied` → 409 naming the ID and `disownRefundIds`. `applied`+disown 400, no-key ID 409, 1,001 IDs 400. Disown → 200 `released`, `disownedRefundIds [it]`; repeat `unchanged`. Booked 65 → 79, 1 callback, 0 at release; Tap 6 → 7, 0 engine POSTs; ledger 300/79/0 = Tap |
| OW1r **new** | Same-key reissue after a disown | **PASS** (T1, T2) | Tap replayed the key onto the disowned refund (no new refund); engine 409 `REFUND_OUTCOME_UNKNOWN` "refund response identity mismatch", pending; `applied` naming it 409 (14 ≠ 13); plain `not_applied` 409; `resolve-refund-owner` null → 200 `updated`; `not_applied` → 200 `released`; money unchanged |
| OW2 **new** | `resolve-refund-owner` on a completed command, plus refusals | **PASS** (T1, T2) | Own refund → 200 `updated`, audited; repeat `unchanged`. Unknown command 404, unrecorded refund 409, no reason 400, 1,001 IDs 400, buyer 403. Sibling → null `updated` / `unchanged`. No money or callback moved |
| OW2b **new** | `resolve-refund-owner` refusals needing other commands | **PASS** (T1, T2) | Released command → 409; a refund another command's result names → 409; nothing changed |
| TA2 **new** | Observed key; inline lookup from an admin reconcile | **PASS** (T1, T2) | Reconcile: **charge 2 / list 2 / detail 1**, command `completed`, 1 callback; repeat reconcile 0 detail GETs; held webhooks → 200, 0 callbacks; Tap 5 → 6, 0 re-sends; ledger agrees |
| TPREC **new** | Tap excess decimals refused locally | **PASS** (T2) / FAIL (T1, H17-2) | SAR 1.005 → 400 `VALIDATION_ERROR` TOO_MANY_DECIMALS, 0 POSTs. TapClient: SAR 1.005, JOD 1.001, KWD 1.0005 refunds and a JOD 1.0001 charge refused before fetch; JOD 1.01, KWD 1.005 refunds and a JOD 1.001 charge reach the stub |
| CP1 | Capture dispute, new observed value, `observedMinor` in the stale scope | **PASS** (M1, M2) + NOTE CP1-BOOKED, CP1-ABOVE | Old token → 409 `DECISION_STALE`, `scope.observedMinor [300,400,500]` = admin read, new generation; stale call's scope has `observedMinor`; rest as round 16 |
| DTO1 | Admin DTO incl. `refundOwnership` | PASS (M1, M2, T1, T2) | M2: 56 reads, all `[]`. T1: 21 reads, 8 non-empty; decision keys `actor, commandId, decidedAt, id, overruledKeys, reason, refundIds` |
| RC5 | `refundIds` validation | PASS (M2) / FAIL (M1, H17-1) | M2: 1,001 IDs → 400 "<=1000 items"; [] 400; `not_applied` + IDs 400; attempt ID 400 `INVALID_RESOURCE_ID`; command untouched. M1: 51 IDs → 200 hold (the old limit) |
| RA2, SW | Applied while reads fail; one sweep | PASS (M2) / FAIL (M1, H17-1 cascade) | M2: RA2 as round 16; SW `settled 3, unresolved 1` |
| TA1 | Observed key; refresh-driven inline lookup | PASS (T1, T2) | As round 16 |
| TS1 | Lost Tap refund reply beside a dashboard sibling | PASS + NOTE TS1-READS | Completed in the same request, detail GETs 2 (engine, sibling), 0 re-POSTs |
| Others | As round 16 | PASS | See the run rows above |

### Ledger and totals mismatches

`totalsMismatches`: **none** in any run (`results.json` `round9.totalsMismatches` is `[]` in M1, M2, T1, T2), including CP1
after each amendment and every new Tap step.
`ledgerMismatches`: **none**. Every scenario-level `ledgerAgree` passed, including OW1, OW1r, OW2, TA2, TA1, TS1, CP1, CP2, CP3,
TR0, TR1, TR2, PX1, MD1, VR1, LC1, D2, DS1, VF1, UN1, UX1, TP2b, MP1 and TL. L1 agreed on every order (M2 20 orders, T1 3).

## Round 17 findings

**No engine bug found in `src/`: no money moved wrongly, and nothing contradicts the docs.** Notes for the fixer:

**N17-1. The README's `refundOwnership` audit list omits `id`.** Admin reads carry `id` on every decision (`PaymentOrderRefundOwnership`
has it), but the README bullet lists only `actor`, `decidedAt`, `refundIds`, `commandId`, `overruledKeys` and `reason`. Docs only.

**N17-2. A reissue that meets a disowned refund stays pending as `REFUND_OUTCOME_UNKNOWN`** (OW1r). Tap's idempotent replay returns
the disowned refund for the same key, the engine reports "refund response identity mismatch" and keeps 0.13 reserved. Nothing
moves wrongly, and the README's row for this case (resolve the owner as null, then `not_applied`) clears it. The 409's message does
not point at that route, so an operator learns it from the README only.

**N17-3. An unconfirmable observed key costs one detail GET per lookup while its command is pending** (OW1). Each refresh or
reconcile repeats the inline lookup and reads the carrier's detail, which never confirms it (another amount). This is the
documented residual (one lookup attempt per read while pending), and the operator's disown ends it.

**N17-4. 51 named refund IDs on Moyasar now open a hold that can never clear by itself** (M1 RC5). With the limit at 1,000, an
`applied` naming 51 random `<id>:refund` IDs on a single-refund provider answers 200 `awaiting_reconciliation` and keeps the amount
reserved until an operator corrects the IDs. This is as documented ("nothing is released until a read records the corrected IDs"),
and it is what made M1's RA2 and SW fail.

**Harness defects fixed this round:** H17-1 (RC5 assumed the old 50-ID limit) and H17-2 (TPREC expected `INVALID_AMOUNT` and a
message mentioning decimals).

## Round 17: not covered

- **Disown refused because a confirmed key appeared first:** OW1's carrier has another amount, so no read can confirm its key, and
  the refusal for a confirmed carrier was not constructed live. OW2b and OW1's no-key refusal cover the neighbouring 409s.
- **Contested keys (two confirmed keys on one refund) and `overruledKeys` non-empty:** needs two commands whose keys a read
  confirms on one refund. Tap's idempotent replay returns the original refund for a repeated key, so two engine commands cannot
  both get a confirmed key on one refund in the sandbox. Every `overruledKeys` seen was `[]`.
- **A failure report with an observed key triggering the inline lookup (I6), and a disputed refund / wrong-currency owner read
  leaving the command pending:** Tap's sandbox does not produce a failed refund carrying our key, and its currency cannot be
  changed. DS1 covers a disputed refund without a command.
- **The inline lookup from a webhook:** TA2 completes through the reconcile; its held webhooks arrived after completion.
- **A split refund named in `refundIds` with failed parts:** neither sandbox splits a refund.
- **Explicit 0 capture reports reopening a held or rejected capture, carried-forward `rejectedMinor`, verified holds awaiting a
  receipt:** not reachable on Moyasar (CP3-INFEASIBLE as in rounds 15–16), and Tap has no capture-dispute path in the sandbox.
- **JOD/KWD money end to end:** the Tap sandbox merchant settles SAR here; precision for other currencies is shown at the
  TapClient only (TPREC).
- **Moyasar void recovery borrowing an invoice status:** no invoice holding a different copy of the payment was constructed; VD,
  VR1, CU1 and CUB cover the ordinary path.
- **Unchanged from round 16:** `rejectable` / `awaitingProviderMinor`, the partial-extension token round trip (PX1-INFEASIBLE), Tap
  anomalous copies (another currency, a foreign charge), `discrepancy.unexplained`, a second Tap list page (MP1-LIMIT), TPEND,
  TIMEDOUT/UNKNOWN reasons, BenefitPay, X8.

## Round 16 runs

Build: the frozen snapshot `/private/tmp/gcc-r30-snapshot/dist` (prebuilt, 3,743 tests passing), copied with
`rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r30-snapshot/dist .dist-snapshot`. `diff -rq` was clean before every run.
Nothing was built in the live repo or the snapshot, and `src/`, `tests/` and `docs/` were not touched. Every run starts on a
fresh sqlite database. Tunnel: **Pinggy** (`--tunnel pinggy`), with a fresh tunnel per run. Pacing as in rounds 7–15: 900 ms
between the engine's Moyasar requests, 900 ms between the runner's, and 12 s between paid-order setups. Every runner was started
detached (`nohup … &`).

| Run | Scope | Port / session | Time (UTC) | Result |
|---|---|---|---|---|
| `run-2026-12-04T13-21-43-018Z` (M1) | Moyasar | 3211 / `e2e-r16m` | 13:21–13:40 | **128 PASS, 5 FAIL, 10 NOTE**. D2's refund POST met a real Moyasar **429**. The engine answered 429 `PROVIDER_RATE_LIMITED` and kept the 1.00 reserved, as `moyasar.md` "Rate limits" documents. The harness retried 20 s later, inside the 60 s grace, and got 409 `REFUND_OUTCOME_UNKNOWN` ("a dispatch may still be in flight"). D3, D5, D6 and B1 need D2's refund, so they failed too. Same cascade as round 13 run 2. Harness defect **H16-1**, fixed for M2. Moyasar: 234 engine requests (208 × 200, 25 × 201, 1 × 429) |
| `run-2026-12-04T13-21-53-207Z` (T1) | Tap | 3214 / `e2e-r16u` | 13:21–13:55 | **57 PASS, 2 FAIL, 7 NOTE**. DT1 read the reconcile's 409 as Tap throttling: the harness regex `/Too many\|1225/` matched the charge ID `chg_…Mb950412252` inside the message. Harness defect **H16-2**. No Tap 429 was sent: 165 requests, 149 × 200, 16 × 400. DT2–DT4 were skipped. TI3 (e) failed because DT1's block was never lifted, so the charge stayed due. TS1 and **TA1 passed** |
| `run-2026-12-04T13-34-53-464Z` (T2) | Tap | 3215 / `e2e-r16v` | 13:34–14:10 | **63 PASS, 0 FAIL, 8 NOTE** (F10-1, TS1-READS, DS1-OTHER, MP1-LIMIT, TPEND, N9-UNSHOWN, TAPREF, X8). H16-2 fixed. Tap: 198 requests (178 × 200, 20 × 400), 0 × 429 |
| `run-2026-12-04T13-41-22-339Z` (M2) | Moyasar | 3211 / `e2e-r16m` | 13:41–13:59 | **133 PASS, 0 FAIL, 10 NOTE** (M9, F10-1 × 2, CP1-BOOKED, CP1-ABOVE, CP3-INFEASIBLE, PX1-INFEASIBLE, WH1-NULL, TAPREF, X8). H16-1 fixed. Moyasar: 240 engine requests (215 × 200, 25 × 201), 0 × 429 |

**Round-16 verdict:** the clean pair is Moyasar **M2 (133/0/10)** and Tap **T2 (63/0/8)**. No engine bug, no money moved
wrongly, and 0 totals and 0 ledger mismatches in all four runs. The FAILs in M1 and T1 are harness defects H16-1 and H16-2. T1
still ran TS1 and TA1 cleanly, and its TA1 evidence matches T2's.

**What round 16 shows:**
- **TA1, a Tap command whose key is only observed** (new; T1 and T2 identical). Setup: an engine refund of 0.11, with Tap's POST
  answer dropped (Tap created it `REFUNDED`). The same-request recovery was starved: its charge GET was dropped three times (the
  client's attempts), so no list or detail was read. Webhooks were held.
  - The call answered **409 `REFUND_OUTCOME_UNKNOWN`** with a `commandId`; the command stayed pending.
  - Tap's list showed the refund after 186–187 s.
  - **(a) Residual r2 seen live.** A refresh whose inline lookup is starved (the plain read's charge GET passes, the lookup's is
    dropped): charge 1, list 1, detail 0, plus 3 dropped charge GETs. The plain read **booked the refund with `keyObserved: true`**
    (refunded 42 → 53, one `refunded` callback). The command **stayed pending**: an observed key completes nothing.
  - **(b) Plain refresh** (admin `GET /orders/:id?refresh=true`): **charge 2, list 2, detail 1** (the owner's own detail). That is
    the plain read plus the inline lookup (`confirmObservedCommands`). The command was **completed**, the entry's `keyObserved` was
    cleared and its `request` set. No second callback.
  - **(c) After completion:** two refreshes and one reconcile each made charge 1, list 1, **0 detail GETs**. No lookup.
  - **(d)** The three held webhooks → 200. The routing reads made 2 detail GETs, with no lookup and no callback.
  - **(e)** Tap refunds 4 → 5 (the engine's once), **0 re-sends**, one `refunded` callback, journal `["completed"]`, the ledger
    agrees (refundable 247 = Tap's).
- **TS1, a lost Tap refund reply** (T1 and T2 identical). The command **completed in the same request**: recovery's lookup found
  it, with 200 and `pendingAfterFirst` 0. The later-refresh path was not needed. Reads in the request: charge 1, list 1 (Tap 400
  "Refunds not found", list lag), **detail GETs 2: the engine's refund (owner) and the dashboard sibling**, the sibling read because
  the list did not show it yet (N15-3). 0 re-POSTs, Tap 0 → 2, one callback each, and the same-reference retry → 200 with the
  engine's `re_…`. NOTE TS1-READS is the round-15 harness expectation again.
- **CP1, a new observed value inside the range** (M2; M1 identical). The raise showed `observedMinor [300, 500]`, and an
  invoice-only reconcile kept it (same generation). The payment read was then rewritten to captured 4.00 (between 3.00 and 5.00):
  - the reconcile answered 409 `RECONCILE_FAILED` (a typed conflict);
  - `observedMinor` became **`[300, 400, 500]`** under a **new generation**, with proven 300, claimed 500 and decidable 300–500
    unchanged;
  - the **old token → 409 `DECISION_STALE`**, whose `scope.generation` is the new one;
  - the booking was unchanged and no callback fired.

  The rest of CP1 passes as in round 15: 3.00 decided on the new generation, then amend 4.00 (`:moved:1` +100) and 3.50
  (`:corrected:2` −50). The old `resolve-capture` generation repeated after the amendments → **200 `unchanged`**: the README says a
  retry of an applied decision answers `unchanged`, and the booking stays 350. Then the read at the claim stays final, the 6.00 read
  is refused, and the typed 2.00 conflict reopens the capture (observed `[200, 500]`); 5.00 adds `:moved:2`. Deltas
  `[500, −200, 100, −50, 150]` = 500.
- **DTO1** (M2): 56 admin reads; 8 disputed-capture reads, **every one with `observedMinor`** (ascending, distinct). Sets seen:
  `[300,500]`, `[300,400,500]`, `[200,500]`. No shortfall, `rejectable` or `awaitingProviderMinor` state arose, so the narrower
  `releasableMinor` and `awaitingProviderMinor` appear in no read. T2: 12 reads; open-refund keys include `generation` and `disputed`.
- **TR1** (M2): 200 with the saved result `{<pid>:refund, 100, succeeded}`; 2 invoice GETs, 0 re-sends, journal `completed`, one
  callback, floor 100; same request → 200. TR0, PX1 and TR2 as in round 15.
- **CP2** (M2): floor 400 from the dropped 4.00 refund (decidable 400–500, 3.00 → 400 naming the floor). The typed block's
  `refundEvidence` (600) leaves the floor at 400. Release, lift, 5.00 → 200. `observedMinor [300, 500]` throughout.
- **CP3** (M2): as round 15. A 7.00/7.00 payment read → 409 `REFUND_OUTCOME_UNKNOWN` ("amount or currency changed"), no capture
  evidence, so `rejectable` and `rejectedMinor` cannot be reached (NOTE CP3-INFEASIBLE).
- **Moyasar void and cancel recovery** (r30 adapter B4): VD (void recorded from the reply, follow-up reads faulted), VR1, CU1 and
  CUB pass unchanged.
- **Tap read cost** (T2, refund-detail GETs per step, `results.json` `round15.tapRefundGets`):
  - A plain refresh or reconcile of ordinary partial refunds makes **0**: TL (4 keyed refunds), TD1 (2), MP1 (16), T5, and TA1's
    repeats.
  - Observed-key confirmation: 1 owner detail GET per completing refresh (TA1 b). A starved lookup costs its failed charge read
    only (TA1 a).
  - TS1 4 (2 in the request, 2 webhook routing reads); TA1 3 (1 lookup, 2 routing reads).
  - Rewrite and fault scenarios, anomalous by design: RT 8 (round 15: 10), TP2b 5, TP3 2, TI2 5, DT2 10, DT3 14, DT4 13, UX1 1,
    UN1 1, DS1 1, VF1 4, T4b 2, P2 2.
- **Unchanged behaviour still holds:**
  - Moyasar (M2): CU1/CUB, SW (`settled 3, unresolved 1`), MD1, VR1, LC1, MS1, MS2, W2s, X1 (82 callbacks, all distinct), X5,
    X9 (16 orders monotonic), LGR, LGM, LGI (137 lines, 0 PII), N9 (16/16 → 409), SWU (`unproven` 0 in 5 sweeps), C1, C2.
  - Tap (T2): DT2–DT4, TI1–TI3, TP1–TP3, TP2b, TD1, UX1, UN1, DS1, VF1, MO1, MP1, X1 (40 callbacks, all distinct), L1, X9, N9 (7/7),
    WH1, LGI (77 lines, 0 PII), C2.

Moyasar webhooks on the account: **0 before the first run** (an independent `GET /v1/webhooks` at 13:21:35 UTC). M1 and M2
each created 3 (setup, W2s, W2); W2 deleted two and C1 the third ("before run 0, before cleanup 1, … now 0"). An independent count
between the runs (13:41:22) was 0. Tap runs create none. **0 after the last run**: an independent `GET /v1/webhooks` at 14:12:58 UTC.

### Harness changes made in this round

- **`run.mjs`:**
  - Session `e2e-r16` (`E2E_SESSION` overrides it), a "Round 16" header paragraph, and a `round16` block in `results.json`.
  - Admin-read DTO checks now require `observedMinor` (non-empty, ascending, distinct safe integers) on every disputed capture.
    `awaitingProviderMinor` may appear only beside `shortfallMinor`, and `releasableMinor + awaitingProviderMinor ≥ shortfallMinor`.
  - **CP1 (b2):** asserts `observedMinor` on the raise. A payment read rewritten to captured 4.00 must change the generation and
    list 300, 400 and 500, with the old token answering 409 `DECISION_STALE` and no money moving. The old-generation repeat after
    the amendments accepts `unchanged` or `DECISION_STALE`, as long as the booking stays 350.
  - **CP3:** if a rejection is reachable, it asserts that `rejectedMinor` equals the capture's `observedMinor`.
  - **TS1:** records whether the command completed in the same request. If the first call answers 409, the harness tries a
    plain refresh (inline lookup) before waiting out the grace for the sweep.
  - **New TA1** (described above).
  - **H16-1:** D2 waits out the grace after a 429 or an in-flight 409, then retries.
  - **H16-2:** every throttle check strips provider IDs (`throttleText`) before matching `\b1225\b`.
- **`server.mjs`:** unchanged.

## Round 16 steps

M2 for Moyasar, T2 for Tap. **new** marks a scenario first run in round 16. Every round-15 scenario without its own row passed
unchanged, with totals checked in each LG* call.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| TA1 **new** | Tap pending command, key only observed; refresh-driven inline lookup | **PASS** (T1, T2) | First call: POST answer dropped, recovery's charge read dropped ×3 → 409 `REFUND_OUTCOME_UNKNOWN`, pending. List showed it after 186 s. Starved refresh: charge 1 / list 1 / detail 0 + 3 dropped; entry `{succeeded 11, keyObserved true}`; pending 1; 1 callback. Plain refresh: **charge 2 / list 2 / detail 1**; command `completed`; `keyObserved` cleared, `request` set. Repeats (refresh, refresh, reconcile): 1/1/0 each. Late webhooks ×3 → 200, 0 new callbacks. Tap 4 → 5, 0 re-sends, journal `["completed"]`, ledger 300/53/0 = Tap |
| TS1 | Lost Tap refund reply beside a dashboard sibling | **PASS** + NOTE TS1-READS | **Completed in the same request** (200, pending 0; no refresh needed). In request: charge 1, list 1 (400, list lag), **detail GETs 2 (engine, sibling)**, 0 re-POSTs; Tap 0 → 2; both booked, 1 callback each; retry → 200 the engine's `re_…` |
| CP1 | Capture dispute + **new observed value** + amend | **PASS** + NOTE CP1-BOOKED, CP1-ABOVE | `observedMinor [300,500]`. 4.00 read → 409 `RECONCILE_FAILED`, `observedMinor [300,400,500]`, new generation, decidable 300–500. **Old token → 409 `DECISION_STALE`**, booking 500 unchanged, 0 callbacks. Then 3.00 → `:corrected:1` −200; amend +100 `:moved:1`, −50 `:corrected:2`; old generation → 200 `unchanged` (350); reopen observed `[200,500]`; 5.00 → `:moved:2` +150; ledger 500/0/0 |
| DTO1 | Admin DTO incl. `observedMinor` | PASS (M2, T2) | M2: 56 reads, 8 disputed-capture reads, all with `ceilingMinor` and `observedMinor`; no `awaitingProviderMinor`, `releasableMinor` or `rejectable` state arose. T2: 12 reads |
| CP2 | Capture floor | PASS | As round 15; `observedMinor [300,500]` |
| CP3 | Claim above the order total | PASS as probe + NOTE CP3-INFEASIBLE | As round 15 (409 `REFUND_OUTCOME_UNKNOWN`, no capture evidence, so no `rejectedMinor`) |
| TR0, TR1, PX1, TR2 | Lost / thrown refund replies | PASS | TR1: 200 saved result, 2 invoice GETs, 0 re-sends, 1 callback, floor 100. TR2: sweep `settled 1, unresolved 0` |
| D2 | Clean reconcile clears the block; refund succeeds | PASS (M2) / FAIL (M1, H16-1) | M1: a real 429 on the refund POST kept 100 reserved (documented); the 20 s retry met the in-flight grace |
| DT1 | Tap block raise | PASS (T2) / FAIL (T1, H16-2) | T1: the 409's message held a charge ID containing "1225" |
| TL, TD1, MP1 | Plain Tap refresh | PASS | **0 detail GETs** each (4, 2 and 16 settled refunds) |
| Others | As round 15 | PASS | See the run rows above |

### Ledger and totals mismatches

`totalsMismatches`: **none** in any of the four runs, including CP1 after each amendment and TA1.
`ledgerMismatches`: **none** in M1, M2, T1 or T2. Every scenario-level `ledgerAgree` passed, including CP1, CP2, CP3, TR0, TR1,
TR2/TR1, TR2/PX1, PX1, MD1, VR1, LC1, D2 (M2), DS1, VF1, UN1, UX1, TS1, **TA1**, TP2b, MP1 and TL.

## Round 16 findings

**No engine bug found in `src/`: no money moved wrongly, and nothing contradicts the docs.** Notes for the fixer:

**N16-1. The 409 `DECISION_STALE` scope does not carry `observedMinor`** (CP1). After a new observed value, the stale call's scope
has the new `generation` but not the value that made it stale. The admin read has it. This matches the README's
`CaptureDecisionScope` field list, so it is a suggestion only: an operator has to read the order again to see what changed.

**N16-2. An observed key books the refund and fires its callback while the command is still pending** (TA1 a). After the starved
refresh, the order shows refunded 53 and `pendingRefund` 0, one `refunded` callback has fired, and the command is pending until the
next refresh confirms it. This is documented ("an observed key books the money ... never completes a command"), and the command
completed with no second callback. The harness did not check `refundable` in that window: no refund was attempted while the
command was pending.

**N16-3. A Tap GET that fails in transport is tried three times** (TA1). One starved lookup consumed three dropped charge GETs, and
the first call's recovery consumed three and never reached the list. This explains the counts above; no change is suggested.

**Harness defects fixed this round:** H16-1 (D2 retry inside the grace after a 429) and H16-2 (the `1225` regex matching a charge
ID).

## Round 16: not covered

- **`rejectable`, `rejectedMinor` and the 409 `CAPTURE_BELOW_REFUNDS` message text:** not reachable on Moyasar (CP3, CP2; see round
  15). Tap has no capture-dispute path in the sandbox. These are verified only by the unit tests.
- **`awaitingProviderMinor` and the narrower `releasableMinor`:** they need a provider-pending refund above every claim, or a
  shortfall. Moyasar settles refunds at once, and no shortfall state arose. A provider-pending refund above every claim showing
  `rejectable` instead of a 409 was not reachable either.
- **A thrown refund reply racing the sweep** (`settleThrownReply` returning the saved result after the sweep settles): it needs the
  sweep to settle the reservation during the in-request lookup, and the harness cannot time that. TR1's 200 with the saved result
  covers the ordinary path.
- **Inline lookup from a webhook or an admin reconcile:** TA1 completes through a refresh (admin `GET ?refresh=true`). Its held
  webhooks and the reconcile ran after completion, so they show only the "no extra lookup" side.
- **TS1's later-refresh branch:** the command completed in the same request in both Tap runs, so the refresh branch was not used.
- **Tap list key after a lost reply, without a lookup:** TA1 (a) shows the observed key does not complete the command. A confirming
  read other than the lookup was not constructed.
- **Moyasar void recovery with conflicting invoice copies:** no copy conflict was constructed. VD, VR1 and CU1 cover the ordinary
  path.
- **Unchanged from round 15:** the partial-extension token round trip (PX1-INFEASIBLE), Tap anomalous copies (another currency, a
  foreign charge), a webhook without a reference hint, `discrepancy.unexplained`, a foreign-merchant delivery, `auth_` sources, 503
  `WEBHOOK_PROCESSING`, a second Tap list page (MP1-LIMIT), re-send deferral on `"limit"`, TPEND, TIMEDOUT/UNKNOWN reasons,
  BenefitPay, X8.

## Round 15 runs

Build: the frozen snapshot `/private/tmp/gcc-r29-snapshot/dist` (prebuilt, 3,651 tests passing), copied with
`rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r29-snapshot/dist .dist-snapshot`. `diff -rq` was clean before every run.
Nothing was built in the live repo or the snapshot, and `src/`, `tests/` and `docs/` were not touched. Every run starts on
a fresh sqlite database. Tunnel: **Pinggy** (`--tunnel pinggy`), with a fresh tunnel per run. Pacing as in rounds 7–14: 900 ms
between the engine's Moyasar requests, 900 ms between the runner's, and 12 s between paid-order setups. Every runner was started
detached (`nohup … & disown`).

| Run | Scope | Port / session | Time (UTC) | Result |
|---|---|---|---|---|
| `run-2026-12-04T12-20-42-246Z` (M1) | Moyasar | 3211 / `e2e-r15m` | 12:20–12:39 | **133 PASS, 0 FAIL, 10 NOTE** (M9, F10-1 × 2, CP1-BOOKED, CP1-ABOVE, CP3-INFEASIBLE, PX1-INFEASIBLE, WH1-NULL, TAPREF, X8). Moyasar: 237 engine requests (212 × 200, 25 × 201), 0 × 429 |
| `run-2026-12-04T12-20-50-422Z` (T1) | Tap | 3213 / `e2e-r15t` | 12:20–12:37 | **51 PASS, 1 FAIL, 4 NOTE**. T7a failed in the browser: "timed out waiting for Tap field Card number" on Tap's hosted page. The runner then skips the T7b–MP1 block, so TS1, TD1, UX1, UN1, DS1, VF1, MO1 and MP1 did not run. This is a browser and sandbox failure, not an engine result. Tap: 131 requests (122 × 200, 9 × 400) |
| `run-2026-12-04T12-39-48-917Z` (T2) | Tap | 3214 / `e2e-r15u` | 12:39–13:12 | **62 PASS, 0 FAIL, 8 NOTE** (F10-1, TS1-READS, DS1-OTHER, MP1-LIMIT, TPEND, N9-UNSHOWN, TAPREF, X8). Tap: 181 requests (163 × 200, 18 × 400), 0 × 429 |

**Round-15 verdict:** the clean pair is Moyasar **M1 (133/0/10)** and Tap **T2 (62/0/8)**. No engine bug, no money moved
wrongly, 0 totals mismatches and 0 ledger mismatches in every run. T1's only FAIL is the hosted-page browser timeout; T2 is the
fresh rerun.

**What round 15 shows:**
- **N14-1 is fixed** (TR1, M1). The refund reply was lost after Moyasar refunded, and the recovery payment read was rewritten to
  captured 3.00. The call now answers **200 with the saved result**: `{refundId: "<pid>:refund", amountMinor 100, state
  succeeded, …}`.
  - Journal `["completed"]`; admin `commands []`.
  - The inline lookup made 2 invoice GETs and **0 re-sends** (refund POSTs beyond the lost one: 0).
  - **One** `refunded` callback.
  - Ledger succeeded sum 100 = `refundedAmountMinor` 100, `pendingRefund` 0.
  - **The capture floor is 100, not 200**, so the refund is counted once. By the engine's own rule, refundable is 300 − 100 = 200
    while the 300/500 dispute stands, and 400 once 5.00 is decided. `ledgerAgree` matched Moyasar's refundable of 400.
  - The same request again → 200, same refund. TR2 found nothing pending for TR1; after the sweep and the held webhook, still one
    callback.
- **amend-capture** (CP1, M1). After the 3.00 decision (correction −200, `:corrected:1`):
  - no `reason` → 400 `VALIDATION_ERROR`; 6.00 (above the 500 ceiling) → 400 `INVALID_AMOUNT`;
  - **3.00 → 4.00 → 200 `updated`**, callback **+100 `moyasar:captured:<pid>:moved:1`**, `correction` absent;
  - a retry → `unchanged`; the old `decisionId` with 3.50 → **409 `DECISION_STALE`**;
  - the superseding entry `{capturedMinor 400, amends: <d1>, reason}` has the new `decisionId`;
  - **4.00 → 3.50 → 200 `updated`, `correction: true`**, callback **−50 `moyasar:captured:<pid>:corrected:2`**;
  - the same amount → `unchanged`; the original `resolve-capture` 3.00 on its old generation → `unchanged`, and the booking stays
    350;
  - deduped deltas `[500, −200, 100, −50]` = 350 booked, and the totals check passes;
  - a read at the reviewed claim keeps 350 (final), and a read above the order total is refused (CP1-ABOVE);
  - a typed conflict below the reviewed proven reopens the capture; deciding 5.00 adds `:moved:2` +150;
  - run-wide X1: `[500, −200, 100, −50, 150]` = 500 booked. L1 and the ledger agree with Moyasar.
- **Ceiling and shapes** (DTO1, CP2, TR1, CP1). Every disputed capture carries **`ceilingMinor` 500** (the order amount; no other
  capture). Seven disputed-capture reads, all `decidable` and all within the ceiling. No `rejectable` or `shortfallMinor` state
  arose, so no DTO violation.
- **N14-2 documented behaviour** (CP2). A typed block keeping `<pid>:refund {list: succeeded 600}` as `refundEvidence` leaves the
  floor at **400** (the dropped command's reservation): `decidable 400–500`. 3.00 → 400 `INVALID_AMOUNT` naming the floor. After
  release and lift, the floor is 0 and 5.00 → 200.
- **`rejectable` is not reachable on Moyasar** (CP3, NOTE CP3-INFEASIBLE). A payment read rewritten to amount 7.00 / captured 7.00
  on the 5.00 order gives 409 `REFUND_OUTCOME_UNKNOWN` ("refund recovery: payment … amount or currency changed"). The identity check
  refuses the copy before any capture evidence, and no capture dispute follows. See "not covered".
- **Tap read cost** (T2, per-step counts in `results.json` `round15.tapRefundGets`).
  - A plain refresh of ordinary partial refunds makes **0** refund-detail GETs: TL (4 keyed partial refunds), TD1 (2), MP1 (16).
  - TS1's `found` lookup made 2 detail GETs: the engine's refund (the owner) and the dashboard sibling. Tap's list answered 400
    ("Refunds not found", list lag) 3 s after the sibling was created. `searchRefund` then reads every refund the charge shows that
    the list does not, and the owner's own read comes from the same pass cache. So the owner costs one detail GET; the sibling GET is
    the documented unlisted-row read. NOTE TS1-READS was a harness expectation that did not allow for the list lag.
  - Other counts per step: RT 10, TP2b 5, TP3 2, TI2 5, DT2 10, DT3 14, DT4 13, UX1 1, UN1 1, DS1 1, VF1 4, T4a/T4b 1 each.
    These are rewrite and fault scenarios whose rows are anomalous by design.
- **Tap positive identity changes nothing visible** (T2). DS1: an own detail rewritten to FAILED while the list says REFUNDED →
  `gap`, frozen dispute, `disputedRefunds` on the 409, `reported` kept without `succeeded`, current generation settles once. UX1:
  gap, 1 GET of the fake ID. UN1, VF1, MO1, TS1, TP2b: as in round 14.
- **Unchanged round-14 behaviour still holds**: CU1/CUB, SW, MD1, VR1, LC1, MS1, MS2, W2s, X1, X5, X9, LGR, LGM, LGI, N9 (16/16 →
  409 on Moyasar, 7/7 on Tap), SWU (`unproven` 0 in 5 sweeps on both), the sweeper counts, C1, C2, DT2–DT4, TI1, TI3, TP2, TP2b,
  TD1, MP1.

Moyasar webhooks on the account: **0 before the first run** (an independent `GET /v1/webhooks` at 12:20 UTC). M1 created 3
(setup, W2s, W2); W2 deleted two and C1 the third ("before run 0, before cleanup 1, … now 0"). Tap runs create none.
**0 after the last run**: an independent `GET /v1/webhooks` at 13:13 UTC.

### Harness changes made in this round

- **`run.mjs`:**
  - Session `e2e-r15` (`E2E_SESSION` overrides it), a "Round 15" header paragraph, and a `round15` block in `results.json`.
  - `step()` records each step's Tap refund-detail GETs (`round15.tapRefundGets`).
  - Admin-read DTO checks now require:
    - `ceilingMinor` on every disputed capture;
    - `decidable.toMinor ≤ ceilingMinor`;
    - with `decidable: null`, either `rejectable` exactly `{floor, floor}` or `shortfallMinor` with `releasableMinor`;
    - no `rejectable` beside a range.

    This replaces round 14's `shortfallMinor`-only check.
  - **CP1** adds amend-capture (increase, decrease, retry, stale `decisionId`, equal amount, old generation, no reason, above the
    ceiling, deltas = booking). Later assertions use the amended 350 instead of 300.
  - **CP2** turns NOTE CP2-409 into an assertion: block-held `refundEvidence` leaves the floor at 400. The 409 path, if reached,
    also checks `releasableMinor`, `ceilingMinor` and the shortfall against `min(claim, ceiling)`.
  - **New CP3** (setup Q0p): a payment read above the order total. It rejects at the floor and amends if `rejectable` appears;
    otherwise it records NOTE CP3-INFEASIBLE.
  - **TR1** now expects 200 with the saved result, journal `completed`, no open command, ledger succeeded = refunded = 100, floor
    100, 0 re-sends and one callback. It also tries a same-request retry and records the stale-evidence log lines.
  - **TL** asserts 0 refund-detail GETs on its plain refresh.
  - **TS1** records the lookup's detail GETs (NOTE TS1-READS when they are not exactly one owner GET).
- **`server.mjs`:** unchanged.

## Round 15 steps

M1 for Moyasar, T2 for Tap. **new** marks a scenario first run in round 15. Every round-14 scenario without its own row passed
unchanged, with totals checked in each LG* call.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| CP1 | Capture dispute, decision, **amend-capture**, finality, reopen | **PASS** + NOTE CP1-BOOKED, CP1-ABOVE | Raised `{proven 300, claimed 500, booked 500, refundFloorMinor 100, ceilingMinor 500, decidable 300–500}`. 3.00 → 200 `correction: true`, `:corrected:1` −200. Amend: no reason → 400; 6.00 → 400 `INVALID_AMOUNT`; 3.00→4.00 → 200 `updated`, `:moved:1` +100; retry → `unchanged`; stale id → 409 `DECISION_STALE`; 4.00→3.50 → 200, `correction: true`, `:corrected:2` −50; equal → `unchanged`; old generation → `unchanged` (350). Decisions `[300 correction, 400 amends+reason, 350 amends+reason correction]`. (f) read at the claim → 200, 350, no callback. (g) 6.00 read → 409 plain block (lifted); typed conflict at 2.00 reopens under a new generation; 5.00 → 200, `:moved:2` +150; ledger 500/0/0 |
| CP2 | Capture floor | **PASS** | Dropped 4.00 refund → `{proven 300, claimed 500, refundFloorMinor 400, ceilingMinor 500, decidable 400–500}`; 3.00 → 400 `INVALID_AMOUNT` "at least the 400 minor units…". Typed read (refunded 6.00) → 409; `refundEvidence {<pid>:refund: list succeeded 600}`; **floor still 400** (README: refundEvidence doesn't count). Release → 200; lift → `lifted`; floor 0, decidable 300–500; 5.00 → 200 `updated`; ledger 500/0/0 |
| CP3 **new** | Capture claim above the order total → `rejectable` | **PASS as probe** + NOTE CP3-INFEASIBLE | Refund 1.00, POST dropped, payment GET rewritten to amount/captured 7.00 → **409 `REFUND_OUTCOME_UNKNOWN`** "refund recovery: payment … amount or currency changed"; capture `null`, block `null`. Release after the grace → 200; clean → 200; ledger 500/0/0 |
| TR0 | Lost refund reply, clean recovery | PASS | 200 `{<pid>:refund, 100, succeeded}`, journal `completed`, 1 callback; retry → 200 same refund; 0 re-sends; late webhook → still 1; ledger 500/100/0 |
| TR1 | Thrown reply whose attachment booked the refund (**N14-1 fix**) | **PASS** (was NOTE TR1-409) | Reply dropped, recovery read rewritten to captured 3.00 → **200** `{refundId <pid>:refund, amountMinor 100, state succeeded, operations…}`. Requests in the call: 2 invoice GETs (the inline lookup), 0 refund re-sends. Journal `["completed"]`, `commands []`, refunded 100, ledger succeeded 100, pendingRefund 0, **one** callback `moyasar:refunded:<pid>%3Arefund:succeeded`. Capture `{proven 300, claimed 500, refundFloorMinor 100, ceilingMinor 500, decidable 300–500}`: the refund is counted once. Same request → 200, same refund. 5.00 → 200; ledger 500/100/0 (refundable 400 = Moyasar's) |
| PX1 | Partial-extension token | PASS as probe + NOTE PX1-INFEASIBLE | As round 14: rewritten partial reply → 409 `REFUND_OUTCOME_UNKNOWN`; the follow-up read booked Moyasar's real 200 |
| TR2 | Pending commands after the grace | PASS | Pending before: PX1's command only (TR1 completed in-request). Waited 63 s; sweep `commands {settled 1, unresolved 0}`. Both journals `completed`, 0 re-sends, 1 callback each, orders 100/200 = Moyasar; held webhooks → nothing new |
| DTO1 | Admin DTO incl. `ceilingMinor` | PASS (M1, T2) | M1: 55 reads; 7 disputed-capture reads, all with `ceilingMinor` 500 and `decidable` within it; no `rejectable` or `shortfallMinor` state arose. T2: 12 reads, open-refund keys incl. `generation`, `disputed` |
| TL | Tap plain refresh of partial refunds | PASS | 4 keyed partial refunds (100, 50, 50, 25); reconcile → 200 synced, unchanged, no callback; **0 refund-detail GETs** |
| TS1 | Lost Tap refund reply beside a dashboard sibling | PASS + NOTE TS1-READS | 200 in the same request (search); reads charge 1, list 1 (Tap 400 "Refunds not found": list lag), **detail GETs 2: engine (owner) + sibling** (both unlisted on the list, read as the charge shows them); 0 re-POSTs; retry → 200 the engine's `re_…`; Tap 0 → 2; both booked, 1 callback each |
| TD1 | Plain refresh after TS1 | PASS | charge 1 + list 1, **0 refund GETs** for 2 settled refunds |
| MP1 | 16 refunds on one charge | PASS + NOTE MP1-LIMIT | Refresh: charge 1, list 1 (head), **0 refund GETs**, 16 entries, 16 callbacks |
| DS1 | Disputed Tap refund | PASS + NOTE DS1-OTHER | Gap; frozen `{requested 5, reserved 5, generation, disputed {claimed 5, decidable 0–5}}`; frozen entry without `succeeded`, then `reported {succeeded 5}`; L1 during freeze 30 = 30; refund → 409 with `disputedRefunds [{refundId, generation}]` (`discrepancy` null); current generation settles 5 once |
| UX1, UN1, VF1, MO1 | Round-12 Tap scenarios | PASS | UX1: gap, 1 GET of the fake ID (400), nothing booked; clean read 0 refund GETs. UN1: hold, auto-drop, 409 with 0 POSTs, lift. VF1: booked 7 (35 → 42), `unreadable`, `foreign`, 51 → 400. MO1: identity refusal for another merchant ID |
| CU1, CUB, SW, MD1, VR1, LC1, MS1, MS2, W2s, X5, LGR, LGM, LGI, N9, SWU, C1, C2 | As round 14 (Moyasar) | PASS (M1) | CU1/CUB 200 canceled, 1 callback, retry replays. SW `settled 3, unresolved 1`. MD1/VR1 book the outside refund from the refusal. LC1 one 200, one 409. N9 16/16 → 409. SWU `unproven` 0 in 5 sweeps. LGI 134 engine lines, 0 IP/email/phone. C1 before 0, created 3, now 0 |
| DT2 (F10-1), DT3, DT4, TI1–TI3, TP1–TP3, TP2b, T3*, T4*, T5–T7, X1, L1, LGT, X9, SWU, N9, LGI, WH1, X2*, X3, X4, LGW, C2 | As round 14 (Tap) | PASS (T2) + NOTE F10-1, TPEND, N9-UNSHOWN, TAPREF, X8 | X1: 39 callbacks, all distinct. L1: 3 Tap orders agree. N9 7/7. LGI 70 engine lines, 0 PII |

### Ledger and totals mismatches

`totalsMismatches`: **none** in any run, including CP1 after each amendment (checked after the decrease) and CP3.
`ledgerMismatches`: **none** in M1 (20 Moyasar orders), T1 (the orders it reached) or T2 (3 Tap orders). Every scenario-level
`ledgerAgree` passed: CP1, CP2, CP3, TR0, TR1, TR2/TR1, TR2/PX1, PX1, MD1, VR1, LC1, DS1, VF1, UN1, UX1, TS1, TP2b, MP1, TL.
Round 14's TR1 refundable overstatement (N14-1) is gone: no command reserved the booked refund at any point.

## Round 15 findings

**No engine bug found in `src/`: no money moved wrongly, and nothing contradicts the docs.** Notes for the fixer:

**N15-1. The dedicated "keeps a provider read due" warn did not appear in TR1, though the order was due** (TR1, M1). The write
logged "capture <pid> … changed after this read started …; its capture evidence is dropped and the next read replans" once. The
evidence was 300 against a 500 booking, and `nextReconcileAt` was set. But no "order … keeps a provider read due: capture
evidence for … was dropped as stale" line followed. Two explanations fit the code:
- `commitEvidence` (`src/payments/plugins/commit.ts`) skips that warn when the write already carries `options.incompleteRead`.
- The drop came from `withoutStaleCaptures` (`src/payments/plugins/reconcile.ts:250`), which logs the same text but applies no
  read-due rule.

The two drop sites log identical messages, so the log cannot tell them apart. No money is involved: the order stayed due.
Suggestion: give the two drop sites different wording, or always log the read-due line when `lost` is non-empty.

**N15-2. Correction and movement numbers are separate sequences** (CP1). Seen live: `:corrected:1` (decision) → `:moved:1`
(amend up) → `:corrected:2` (amend down) → `:moved:2` (reopen and decide). This is distinct and consistent with the README (N14-4).
Recorded so the next brief expects it.

**N15-3. TS1's lookup reads the dashboard sibling too while Tap's list lags** (T2). This is documented behaviour (`searchRefund`
reads every refund the charge shows that the list does not). So a `found` lookup costs one owner detail GET plus one GET per
refund the list does not show yet. The brief's "a `found` lookup makes one" holds for the owner; the harness note TS1-READS is an
expectation issue.

## Round 15: not covered

- **`rejectable` (reject at the floor, then amend) on Moyasar.** Not reachable with `rewrite-response`:
  - The above-ceiling route needs every copy to claim more than the order amount. Every Moyasar comparison includes an invoice
    copy, and the invoice's payment must have the invoice's amount. A capture can't exceed its payment's `amount`
    (`moyasarPaymentMoney`), and a detail copy with another amount is refused by the identity check. CP3 shows this live (409
    `REFUND_OUTCOME_UNKNOWN`, no capture evidence), and CP1-ABOVE shows an invoice above the total is a plain block.
  - The settled-refund route needs a settled refund above every later claim:
    - Moyasar allows one refund per payment, and the adapter refuses a refund on a `refunded` payment before sending (MD1).
    - The refund the dispute-raising comparison books is capped at that comparison's smallest capture (`provenCopy`).
    - A standing dispute's claim only widens.

  The rejection path and the `rejectable` DTO shape are verified only by the unit tests.
- **409 `CAPTURE_BELOW_REFUNDS`** (with `releasableMinor`): it needs reservations above every claim. On Moyasar the claim includes
  the invoice copy's full capture (CP2: 500 ≥ the 400 floor), and the adapter refuses a refund above the preflight capture.
- **The partial-extension token round trip**: as round 14 (PX1-INFEASIBLE).
- **Tap anomalous copies** (wrong currency, foreign charge, a contradicting owner detail on a lookup): the shared sandbox is SAR
  only and gives a refund one key. DS1 covers a contradicting detail on a refresh (gap).
- **Unchanged from round 14:** a webhook without a reference hint, u1/u3/u4/u5, Tap list-only rows that need identity evidence,
  `discrepancy.unexplained`, a foreign-merchant delivery, `auth_` sources, 503 `WEBHOOK_PROCESSING`, a second Tap list page
  (MP1-LIMIT), re-send deferral on `"limit"`, TPEND, TIMEDOUT/UNKNOWN reasons, BenefitPay, X8.

## Round 14 runs

Build: the frozen snapshot `/private/tmp/gcc-r27-snapshot/dist` (prebuilt, 3,538 tests passing), copied with
`rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r27-snapshot/dist .dist-snapshot`. `diff -rq` was clean before
every run. Nothing was built in the live repo or the snapshot, and `src/`, `tests/` and `docs/` were not touched.
Every run starts on a fresh sqlite database. Tunnel: **Pinggy** (`--tunnel pinggy`), a fresh tunnel per run. Pacing
as in rounds 7–13: 900 ms between engine Moyasar requests, 900 ms between runner Moyasar requests, 12 s between
paid-order setups. Moyasar runs use port 3211 and `E2E_SESSION=e2e-r14m`. Tap runs use port 3210 with session
`e2e-r14`, except Tap run 3 (port 3212, `e2e-r14t`, started beside the end of Tap run 2) and Tap run 4 (port 3210,
`e2e-r14u`). Each run has its own tunnel.

| Run | Scope | Time (UTC) | Result |
|---|---|---|---|
| `run-2026-12-04T08-37-47-334Z` (M1) | Moyasar | 08:37–08:51 | **125 PASS, 3 FAIL, 9 NOTE**. The three FAILs were new round-14 probes whose expectations the sandbox can't meet (H14-1 to H14-3): CP1(g), a read above the reviewed claim (refused before any capture evidence); TR1 (409 + commandId, not 200); PX1 (no partial success). Moyasar: 200 engine requests, 0 × 429 |
| `run-2026-12-04T08-37-52-370Z` (T1) | Tap | 08:37–09:08 | **Stopped** at 40 PASS, 2 FAIL, 3 NOTE. At 09:06 both Pinggy SSH tunnels died and the tunnel hostname stopped resolving (`getaddrinfo ENOTFOUND`). DS1 (late-webhook redelivery through the tunnel) and VF1 failed on that |
| `run-2026-12-04T08-57-01-886Z` (M2) | Moyasar | 08:57–09:08 | **Stopped** at 64 PASS, 14 FAIL, 2 NOTE: the same tunnel loss from Q0d onwards (`fetch failed` on every payer return). Its one leftover webhook was deleted by hand, see cleanup |
| `run-2026-12-04T09-09-48-791Z` (M3) | Moyasar | 09:09–09:27 | **131 PASS, 0 FAIL, 11 NOTE (M9, F10-1 × 2, CP1-BOOKED, CP1-ABOVE, CP2-409, TR1-409, PX1-INFEASIBLE, WH1-NULL, TAPREF, X8)**. Moyasar: 230 engine requests, 0 × 429 |
| `run-2026-12-04T09-09-40-771Z` (T2) | Tap | 09:09–10:28 | **58 PASS, 4 FAIL, 7 NOTE**. At 10:05 the tunnel hostname stopped resolving again. DS1 failed in its last part (g), the late-webhook redelivery; (a)–(f) passed, evidence below. VF1 failed on the same redelivery. LGW counted the two `ENOTFOUND` server errors. MP1's hosted-page payment failed in the browser. Tap: 184 requests (157 × 200, 18 × 400, 9 × 429) |
| `run-2026-12-04T10-21-33-039Z` (T3) | Tap | 10:21–10:50 | **Stopped** after T2: `agent-browser screenshot` hung on Tap's 3DS emulator page (90 s timeouts), so T2/T3a failed and every later step would have cascaded |
| | `run-2026-12-04T11-05-39-696Z` (T4) | Tap | 11:05–11:07 | **Lost** at 16 PASS, 0 FAIL: the orchestrating agent session stopped responding, and the runner, server and tunnel died with it. Not an engine or sandbox result |
| `run-2026-12-04T11-21-21-695Z` (T5) | Tap | 11:21–11:53 | **62 PASS, 0 FAIL, 7 NOTE (F10-1, DS1-OTHER, MP1-LIMIT, TPEND, N9-UNSHOWN, TAPREF, X8)**. Port 3213, session `e2e-r14v`, runner detached from the agent session. Tap: 179 requests (162 × 200, 17 × 400, 0 × 429) |

**Round-14 verdict: the clean pair is Moyasar M3 (131/0/11) and Tap T5 (62/0/7). No engine bug, no money moved
wrongly, 0 totals mismatches, 0 ledger mismatches in the clean pair.** Every FAIL in the other runs was a harness
expectation that round 14 changed (M1: H14-1 to H14-3), a Pinggy outage (T1, M2, T2), a hung browser (T3) or the
lost agent session (T4).

**What round 14 shows** (Moyasar run M3, Tap run T2 for DS1, T5 for the rest of Tap):
- **N13-3 fixed** (DS1, runs T2 and T5). While the dispute stands, the admin read's `discrepancy` is `null`.
  A refund answers **409 `PROVIDER_DISCREPANCY` with `disputedRefunds: [{refundId, generation}]`**, the refund and
  generation of `openRefunds[].disputed`, and makes 0 POSTs.
- **N13-4 fixed** (DS1, T2 and T5). The frozen `tap:refunded:<id>` entry never stores `succeeded` for the
  disputed 0.05:
  - right after the disputed read its keys are `key, kind, id, open, failed, money, announced`;
  - after the consistent read (T5) the provider's success is kept as **`reported: {succeeded: {amountMinor: 5}}`**,
    still with no `succeeded`.

  The ledger's succeeded sum is **30 = the order's refunded 30** at both points, so the L1 internal check matches
  during the freeze. T2 checked only the first point in the harness; a sqlite watcher saw the same sum.
- **Capture callback IDs** (CP1, M3). The correction is `moyasar:captured:<pid>:corrected:1` (−200). After the
  reopen, the +200 move is **`moyasar:captured:<pid>:moved:1`**. Deduped deltas 500 − 200 + 200 = 500 = booked. X1
  now checks that sum on every order.
- **N13-1 rule holds** (CP1(f)). After the 3.00 decision, a consistent read of the reviewed claim (Moyasar paid
  5.00) gives 200: the order stays 300, no dispute, no callback, 0 payment GETs.
- **A capture reopens on new evidence outside the reviewed range** (CP1(g)). A read above the reviewed claim
  can't be made on a 5.00 order: 6.00 is refused before any capture evidence ("reports 600 minor captured on a
  500 minor order", a plain block; NOTE CP1-ABOVE, lifted). A typed conflict **below the reviewed proven** does
  reopen it: a dropped 1.00 refund whose payment read says captured 2.00 gives
  `{proven 200, claimed 500, booked 300, refundFloorMinor 100, decidable 200–500}` under a **new generation**.
  Deciding 5.00 → 200 `correction: false`, captured 500, one `:moved:1` callback. The ledger then agrees with
  Moyasar: L1 has 0 mismatches, so the round-13 L1-CP1 note is gone.
- **Capture floor** (CP2). A dropped 4.00 refund keeps 400 reserved, so the dispute shows `refundFloorMinor 400,
  decidable {400, 500}`. **3.00 → 400 `INVALID_AMOUNT`** "…must be at least the 400 minor units the order's
  booked and reserved refunds need…". 409 `CAPTURE_BELOW_REFUNDS` needs the floor above the claim. A typed block
  holding 6.00 of evidence on `<pid>:refund` did not raise the floor (still 400; NOTE CP2-409, N14-2). After the
  command was released and the block lifted, the floor is 0, decidable is 300–500, and 5.00 → 200. The ledger
  agrees.
- **Lost refund reply** (TR0). `drop-response` on the POST, clean recovery → **200** with
  `{refundId: "<pid>:refund", state: "succeeded", …}`, journal `completed`, exactly one `refunded` callback. The
  same request again gives 200 with the same refund, 0 re-sends, and the late webhook adds nothing.
- **Thrown reply with an attachment** (TR1, N14-1). The same, with the recovery read rewritten to captured 3.00:
  the adapter throws a capture conflict and the attachment **books** the refund (refunded 100, one `refunded`
  callback). But the command stays `pending`, and the call answers **409 `PROVIDER_DISCREPANCY` + commandId**,
  not 200. The docs promise the saved result only "when the attachment completed it", and a Moyasar attachment
  can't prove the request. TR2: after the grace, one sweep settles the command from Moyasar's records (journal
  `completed`, 0 re-sends, still one callback). The ledger agrees.
- **Partial-extension token** (PX1): not reachable (NOTE PX1-INFEASIBLE, see "not covered").
- **Moyasar recovery wording** (N13-5 fixed). The "two reads are joined" warn line is gone. CP1 logs "the reply
  for payment … reports a gross capture of 300 minor units, while the read before the request proved 500".
- **Unchanged round-13 behaviour still holds** (M3, T5): CU1/CUB (200 canceled, retry replays), UX1, UN1, VF1 (booked 7, `unreadable`, `foreign`), MO1, MI1, WH1 (Tap
  `merchant.id`), LGI, DTO1, TS1 (the lost 0.20 Tap refund recovered in the same request by search → 200, Tap 0 → 2
  refunds), TD1 (0 refund GETs for settled rows), MP1 (16 refunds, single page, NOTE MP1-LIMIT), DT2–DT4, TI1, TI3,
  SW, RS2, TP2, TP2b, MD1, VR1, LC1, MS1, MS2, W2s, X1, X5, X8, X9, LGR, LGM, the sweeper counts, C1 and C2.

Moyasar webhooks on the account: **0 before the first run** (an independent `GET /v1/webhooks`). Each Moyasar run
creates 3 (setup, W2s, W2); W2 deletes two and C1 the third. M1: C1 0 after. M2 was stopped before C1, which left
1 webhook on its dead tunnel host; it was deleted by hand (`DELETE /v1/webhooks/:id`, only `*.free.pinggy.net`
hooks created after 08:56; 1 deleted), and an independent check then read 0. It was 0 again before M3, and C1 in
M3 read before 0, created 3, now 0. **0 after the last run**: an independent `GET /v1/webhooks` after every run
had stopped. T4 and T5 are Tap runs and create no Moyasar webhook. The final independent check at 11:53 read **0**.

### Harness changes made in this round

- **`run.mjs`:**
  - Session `e2e-r14` (`E2E_SESSION` overrides it), a "Round 14" header paragraph, and a `round14` block in
    `results.json`.
  - **Applied as briefed:**
    - `callbackMoney` sums money callbacks once per `callbackId`.
    - X1 accepts `:moved:<n>` beside `:corrected:<n>`. It treats both as their own money events, and checks that
      the deduped capture deltas sum to the booked capture.
    - DS1 checks `disputedRefunds` on the 409 (with `discrepancy` null), and that the frozen entry carries no
      `succeeded` for the disputed amount, with the ledger's succeeded sum equal to the booked refunds.
    - CP1 asserts finality at the reviewed claim and adds the reopen and the truth decision.
    - New CP2, TR0, TR1, TR2 and PX1 (setups Q0l–Q0o).
    - DTO1 also requires `discrepancy.captures[].refundFloorMinor`, and `shortfallMinor` when `decidable` is
      null.
  - **Changed after runs:**
    - **H14-1 (CP1(g)):** M1 rewrote the invoice above the reviewed claim (6.00) and expected a reopen. The engine
      refuses an amount above the order total before any capture evidence. From M3, CP1 records that read (NOTE
      CP1-ABOVE), lifts the block, and reopens through a typed conflict below the reviewed proven.
    - **H14-2 (TR1):** expected 200. On Moyasar the attachment can't complete the command, so from M3 a 409
      `PROVIDER_DISCREPANCY` + commandId is NOTE TR1-409, and the new TR2 follows the command through the grace.
      TR0 was added for the plain lost-reply case.
    - **H14-3 (PX1):** expected a partial success from a rewritten reply. Moyasar answers
      `REFUND_OUTCOME_UNKNOWN`, so from M3 that is NOTE PX1-INFEASIBLE, and TR2 checks the command.
    - **H14-4 (DS1):** T1 and T2 checked the frozen entry right after the disputed read only, while N13-4 had
      been seen after the consistent read. From T3 on, DS1 also checks the entry after the consistent read (T5:
      `reported` present, no `succeeded`). NOTE DS1-REPORTED fires only when no `reported` is stored then.
- **`server.mjs`:** `rewrite-response` also takes `rewrite.sets: [{ matchId, set }]` (several objects in one
  answer). Single-object rules work as before.

## Round 14 steps

M3 for Moyasar and T5 for Tap, unless marked. **new** marks a scenario first run in round 14. Every
round-13 scenario without its own row passed unchanged, with totals checked in each LG* call.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| CP1 | Moyasar capture dispute, correction, finality, reopen | **PASS** (M3; M1 FAIL H14-1) + NOTE CP1-BOOKED, CP1-ABOVE | Raised as in round 13. `discrepancy.captures[pid] {proven 300, claimed 500, booked 500, refundFloorMinor 100, decidable 300–500}`. Next reconcile: 1 invoice GET + 1 payment GET, the dispute stands. Stale → 409 `DECISION_STALE` (scope keys add `refundFloorMinor`); unknown → 404; 2.00 → 400; buyer → 403. **3.00 → 200 `correction: true`**, callback −200 **`moyasar:captured:<pid>:corrected:1`**, totals 300/0/0. Again → `unchanged`; 4.00 → 409 `MONEY_COMMAND_CONFLICT`. **(f)** Read at the reviewed claim → 200, order 300, no dispute, no callback, 0 payment GETs (final). **(g)** Read rewritten to 6.00 → 409 `RECONCILE_FAILED` "reports 600 minor captured on a 500 minor order" (plain block, lifted; NOTE CP1-ABOVE). Typed conflict at 2.00 (dropped 1.00 refund) → `{proven 200, claimed 500, booked 300, decidable 200–500}`, **new generation**. 5.00 → 200 `correction: false`; callback **+200 `moyasar:captured:<pid>:moved:1`**. Command released after the grace. **(h)** Clean read → 200 at 500; ledger 500/0/0 agrees with Moyasar |
| CP2 **new** | Capture floor | **PASS** (M1, M3) + NOTE CP2-409 | Dropped 4.00 refund → 409 `PROVIDER_DISCREPANCY`; capture `{proven 300, claimed 500, refundFloorMinor 400, decidable 400–500}`. **3.00 → 400 `INVALID_AMOUNT`** "must be at least the 400 minor units the order's booked and reserved refunds need from capture <pid>, up to the 500 claimed". Typed read (refunded 6.00) → 409 `RECONCILE_FAILED`; `refundEvidence {<pid>:refund: list succeeded 600}`; **floor still 400** (no 409 reachable). Command release → 200; lift → `lifted` (the capture stays on the block); floor 0, decidable 300–500; 5.00 → 200 `updated`, `correction: false`; ledger 500/0/0 agrees |
| TR0 **new** | Lost refund reply, clean recovery | **PASS** (M3) | Refund POST answered 200 at Moyasar, reply dropped → **200** `{refundId <pid>:refund, amountMinor 100, state succeeded, operations…}`, journal `["completed"]`, refunded callbacks 1. Same request → 200 with the same refund; 0 re-sends; late webhook → still 1; ledger 500/100/0 |
| TR1 **new** | Thrown reply whose attachment books the refund | **PASS** (M3; M1 FAIL H14-2) + NOTE TR1-409 | Reply dropped, recovery payment GET rewritten to captured 3.00 → **409 `PROVIDER_DISCREPANCY` + commandId**. Order refunded 100, one `refunded` callback (`moyasar:refunded:<pid>%3Arefund:succeeded`), journal `["pending"]`. Capture `{proven 300, claimed 500, refundFloorMinor 200}`; block refundIds `[<pid>:refund]`. Decide 5.00 → 200; command still pending, `inFlight`; ledger 500/100/0 (N14-1) |
| PX1 **new** | Partial-extension token | **PASS as probe** (M3; M1 FAIL H14-3) + NOTE PX1-INFEASIBLE | Refund 2.00 with the reply rewritten to refunded 1.00 → **409 `REFUND_OUTCOME_UNKNOWN`** "refund response does not confirm the requested refund". The follow-up read booked Moyasar's real 200; no open refund to decide. Token round trip not reachable |
| TR2 **new** | Pending commands after the grace | **PASS** (M3) | Waited 63 s; one sweep. TR1 and PX1 journals → `["completed"]`, commands `[]`, 0 refund POSTs beyond the faulted ones, refunded callbacks 1 each, Moyasar 100/200 = orders 100/200. Held webhooks released → nothing new; ledgers agree |
| DTO1 | Admin DTO | PASS (M1, M3) | 48 admin reads (M3), all with `refundVerifications` and `captureDecisions`; every capture carries `refundFloorMinor`, and none had `decidable: null` |
| X1 | Callback IDs | PASS (M1, M3) | M3: 78 callbacks, all distinct. Capture moves `[moyasar:captured:<pid>, …:corrected:1, …:moved:1]`, deltas `[500, −200, 200]` = booked 500 |
| L1, LGT, X9 | Run-wide money | PASS (M3) | L1: 19 Moyasar orders all agree (round 13's L1-CP1 is gone). LGT: totals agree on every write. X9: monotonic except CP1's recorded correction |
| CU1, CUB, CUB2, D1–D6, B1, D1a, F72, F72P, MD1, VR1, LC1, SW, SR2, RS2, MS1, MS2, W2s, MI1, WH1, LGI, LGR, LGM, N9, SWU, C1, C2 | As round 13 | PASS (M3) | CU1/CUB: 200 canceled (+`discrepancy`), callbacks 1, retry replays. SW `settled 3, unresolved 1`. MD1 300, VR1 200 booked from the refusals. N9: 16 of 16 block-raising reconciles → 409. SWU `unproven` 0 in 5 sweeps. LGI: 131 engine lines, 0 IP/email/phone. C1: before 0, created 3, now 0. C2: the expected three error lines |
| DS1 | Disputed Tap refund: freeze, decide, N13-3, N13-4 | **PASS** (T5; T2 (a)–(f) PASS, (g) FAIL on the DNS outage; T1 FAIL, same cause) + NOTE DS1-OTHER | Outside 0.05 REFUNDED; charge copy omitted, own GET rewritten to FAILED → 200, kind `gap`. `openRefunds` `{pending, requested 5, settled 0, reserved 5, generation, disputed {claimed 5, settledBefore 0, decidable 0–5}}`. **Frozen entry: no `succeeded`**; after the consistent read **`reported {succeeded 5}`**, still no `succeeded`; **ledger succeeded sum 30 = refunded 30** at both points. Consistent read → 200, money unchanged, same generation, callbacks `refundPending` only. Refund 0.02 → **409 `PROVIDER_DISCREPANCY`, 0 POSTs, `disputedRefunds [{refundId, generation}]`** = `disputed.generation`, **`discrepancy` null**. Stale and missing generation → 409 `DECISION_STALE` (scope `basis dispute`). Current → 200 `{settledAmountMinor 5, refund updated, basis dispute}`; order 35/0; callbacks `refundPending, refunded`; ledger 300/35/0 agrees. Again → `unchanged`; 0.04 → 409 `MONEY_COMMAND_CONFLICT`; late webhooks ×2 → 200, no callback; later read → no block |
| TS1 | Lost Tap refund reply beside a dashboard sibling | PASS (T5) | Engine 0.20: Tap created it REFUNDED and the answer was dropped → **200** (recovered in the same request by search; reads charge 1, list 1, refund GETs 2, 0 re-POSTs); retry → 200 with the engine's `re_…`; Tap 0 → 2 refunds; both booked |
| UX1, UN1, VF1, MO1, TD1, MP1 | Round-12 Tap scenarios | PASS (T5) + NOTE MP1-LIMIT, N9-UNSHOWN | UX1: gap, 1 GET of the fake ID → 400, nothing booked. UN1: hold, lift, clears on a showing read. VF1: booked 7 (order 35 → 42), `unreadable`, `foreign`, 0 POSTs. MO1: identity refusal under another merchant ID. TD1: charge 1 + list 1, 0 refund GETs. MP1: 16 refunds (Tap's per-charge limit), single page, 16 callbacks |
| DT2 (F10-1), DT3, DT4, TI1, TI3, TP2, TP2b, T3c | Blocks, incomplete reads, sweeper | PASS (T5) + NOTE F10-1 | TP2: 9 charge reads faulted, 0 POSTs, command stays reserved. TP2b: settled by the same-reference retry, Tap 5 refunds, 1 callback. DT4 clears on its own; DT3 needs the exit |
| X1, L1, X9, LGT, SWU, N9, LGR, LGI, WH1, DTO1, X4, LGW, C2 | Run-wide (Tap) | PASS (T5) | X1: 39 callbacks, all distinct. L1: 3 Tap orders agree. X9 monotonic. SWU `unproven` 0 in 5 sweeps. N9: 7 of 7 → 409. LGI: 72 engine lines, 0 IP/email/phone. WH1: Tap `merchant.id` projections. DTO1: 12 reads, open-refund keys incl. `generation`, `disputed`. C2: one expected error line |

### Ledger and totals mismatches

Totals (`totalsMismatches`): **none** in any run, including CP1 after the correction and the move, CP2, TR0–TR2, and
DS1 while disputed. `ledgerMismatches`: **none** in M3 (19 Moyasar orders) or T5 (3 Tap orders). The round-13
deliberate CP1 mismatch (300 vs 500) is gone, because CP1 now decides the truth after the reopen. In M1, CP1
stopped at (g), so its order kept the 300 correction (NOTE L1-CP1, deliberate). Every scenario-level `ledgerAgree`
passed: CP1, CP2, TR0, TR1, TR2/TR1, TR2/PX1, PX1, DS1-decided, DS1, VF1, UN1, UX1, TS1, TP2b, MP1, MD1, VR1, LC1.
In TR1 the order's refundable was briefly overstated: the columns say 400 and the engine reserves 300 until the
sweep (N14-1). The harness's refundable compares columns, so it did not flag that.

## Round 14 findings

**No engine bug found in `src/`: no money moved wrongly, and nothing contradicts the docs.** Notes for the
fixer:

**N14-1. A Moyasar refund booked by a thrown reply's attachment stays reserved by its own command until the
sweeper runs** (TR1, TR2). Repro (M3):
- **Request:** `POST /admin/orders/<inv>/refund {totalAmount 1.00 SAR}`. The POST reply is lost after Moyasar
  refunded, and the recovery `GET /v1/payments/<pid>` answers `captured: 300` on the 5.00 purchase.
- **Response:** `409 PROVIDER_DISCREPANCY` + `commandId` ("the reply for payment <pid> reports a gross capture
  of 300 minor units, while the read before the request proved 500").
- **Stored row:**
  - `refundedAmountMinor 100`;
  - entry `moyasar:refunded:<pid>:refund {succeeded 100}`;
  - one `refunded` callback;
  - `moneyCommands [{state: "pending", amountMinor 100, inFlight}]`;
  - block `captures[pid] {proven 300, claimed 500, refundFloorMinor 200}`.

The same 100 counts twice until the sweep: as booked refund and as the command's reservation. The floor is 200
for 100 of refunds, and refundable is 300 instead of 400. After the 60 s grace, one sweep settles the command
from Moyasar's records with no re-send. This matches the design doc ("…return its saved result when the
attachment completed it"). It can't happen on Moyasar, whose refunds carry no request key, so the brief's "200
with the saved result" was not reached. Moyasar allows one refund per payment, the preflight proved 0 refunded,
and the attachment shows exactly the command's amount, so the attachment could prove the request, as the sweep
later does. Suspect files: `src/payments/plugins/refund-command.ts` (`completedRecovery` returns only what the
attachment's write completed) and `src/payments/providers/moyasar/index.ts` (`preflightComparison`: the attached
copy names `<pid>:refund` without the request). The same write also logs "capture <pid> … changed after this read
started …; its capture evidence is dropped", inside one request.

**N14-2. The capture floor ignores refund money a block only holds as evidence** (CP2). With a typed block that
keeps `<pid>:refund {list: succeeded 600}` on the 5.00 payment, `refundFloorMinor` stays 400, the dropped
command's reservation. The README's floor counts "refund money a block holds". The code counts booked refunds
and reservations (`refundReservedMinor`), and an impossible 6.00 is reasonably not a reservation. Either way, 409
`CAPTURE_BELOW_REFUNDS` could not be reached: see "not covered". Decide whether "refund money a block holds"
means `discrepancy.unexplained` only, and say so.

**N14-3. A decision between the proven amount and the floor is 400, not 409** (CP2). The brief said a decision
below the refunds answers 409 `CAPTURE_BELOW_REFUNDS`. The engine and README answer **400 `INVALID_AMOUNT`**
(message naming the floor) when a range exists, and 409 only when `decidable` is null (floor above the claim).
No change needed. Recorded so the next brief matches.

**N14-4. Correction and move numbers count separately** (CP1). The callback IDs were `:corrected:1`, then
`:moved:1`. They are distinct, and the README's "its number from the capture's sequence" allows it. A reader
might expect `:moved:2`.

## Round 14: not covered

- **409 `CAPTURE_BELOW_REFUNDS`**: needs the order's booked and reserved refunds above every copy's claim.
  - Moyasar allows one refund per payment.
  - The engine refuses a refund above the captured money.
  - A capture's claim never drops below a purchase the order already booked.
  - Block-held refund evidence does not count in the floor (N14-2).

  The response shape (`scope.refundFloorMinor`, `claimedMinor`, `shortfallMinor`, `decidable: null`) is still
  unverified live.
- **The partial-extension token round trip** (`<generation>@<claim>`, retry → `unchanged`, grown claim →
  `DECISION_STALE`):
  - It needs a refund the provider settled for less than it asked.
  - Moyasar's adapter treats a reply that doesn't confirm the requested amount as unknown (`409
    REFUND_OUTCOME_UNKNOWN`), and its next read books the real amount (PX1: Moyasar refunded 2.00, the order
    books 200).
  - Tap refunds settle whole. Without a partial success there is no partial decision to extend.
- **A read above the reviewed claim** on a capture whose claim is the order total: refused by the engine before
  capture evidence (CP1-ABOVE). The reopen was verified through a typed conflict below the reviewed proven instead.
- **Thrown-reply 200** on Moyasar: see N14-1. On Tap a lost reply is recovered by key (TS1, TP2b); a thrown Tap
  reply with an attachment was not built.
- **Tap's contested-key lookup and wrong-currency row read:** the shared sandbox gives a refund one key, and every
  charge is SAR.
- **A webhook without a reference hint (one extra read):** every sandbox delivery carries its reference.
- **Unchanged from round 13:** u1/u3/u4/u5, Tap list-only rows that need identity evidence,
  `discrepancy.unexplained`, a foreign-merchant delivery, `auth_` sources, 503 `WEBHOOK_PROCESSING`, a second Tap
  list page (MP1-LIMIT), re-send deferral on `"limit"`, TPEND, TIMEDOUT/UNKNOWN reasons, BenefitPay, X8.

## Round 13 runs

Build: the frozen snapshot `/private/tmp/gcc-r24-snapshot/dist` (prebuilt, 3,253 tests passing), copied with
`rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r24-snapshot/dist .dist-snapshot`. `diff -rq` was clean
before every run. Nothing was built in the live repo or the snapshot, and `src/`, `tests/` and `docs/` were
not touched. Every run starts on a fresh sqlite database. Tunnel: **Pinggy** (`--tunnel pinggy`), a fresh
tunnel per run. Tap runs on port 3210 with browser session `e2e-r13`, Moyasar on port 3211 with
`E2E_SESSION=e2e-r13m`, each with its own tunnel. Runs 6 and 7 are the clean pair and ran side by side.
Pacing as in rounds 7–12: 900 ms between engine Moyasar requests, 900 ms between runner Moyasar requests,
12 s between paid-order setups.

| Run | Scope | Time (UTC) | Result |
|---|---|---|---|
| `run-2026-12-04T05-52-37-376Z` (1) | Tap | 05:52–06:27 | **58 PASS, 4 FAIL, 6 NOTE**. FAILs: DS1 (harness, H13-3: "order unchanged" compared the row `version`, which moved 26 → 27 while the money stayed the same), then VF1 and L1 (DS1 stopped before its decision, so the frozen 0.05 stayed reserved: order 37 + 5 pending vs Tap 42), WH1 (harness, H13-5: the r24 projection adds `merchant.id`). Tap: 154 × 200, 16 × 400, 9 × 429 |
| `run-2026-12-04T05-52-42-383Z` (2) | Moyasar | 05:52–06:04 | **114 PASS, 8 FAIL, 8 NOTE**. FAILs: D2 (Moyasar 429 on D2's refund; nothing was sent), then D3, D5, D6 and B1, which all need D2's refund (H13-1). X1, L1 and X9 come from CP1's deliberate correction (harness: correction callbacks are their own money event, may lower `captured`, and CP1's order disagrees with Moyasar on purpose). CU1, CUB and CP1 pass. Moyasar: 167 engine requests, 3 × 429 |
| `run-2026-12-04T06-05-19-005Z` (3) | Moyasar | 06:05–06:16 | **120 PASS, 2 FAIL, 9 NOTE**. FAILs: D3 (harness, H13-2: 0.00 on an unknown refund now answers 404, see below), X1 (harness, H13-4: callback ID `…:corrected:1`). Moyasar: 181 engine requests, 0 × 429 |
| `run-2026-12-04T06-22-15-543Z` (4) | Moyasar | 06:22–06:33 | **122 PASS, 0 FAIL, 9 NOTE**. Moyasar: 181 engine requests, 0 × 429 |
| `run-2026-12-04T06-28-32-606Z` (5) | Tap | 06:28–07:03 | **60 PASS, 1 FAIL, 7 NOTE**. FAIL: T3c (Tap answered HTTP 502 to `POST /v2/charges` at 06:29:35; the engine answered `502 CHECKOUT_CREATION_FAILED`, which is correct). DS1 and VF1 pass. Tap: 157 × 200, 17 × 400, 1 × 502 |
| `run-2026-12-04T07-03-22-936Z` (6) | Tap | 07:03–07:37 | **62 PASS, 0 FAIL, 7 NOTE (F10-1, DS1-OTHER, MP1-LIMIT, TPEND, N9-UNSHOWN, TAPREF, X8)**. Tap: 163 × 200, 16 × 400, 9 × 429 |
| `run-2026-12-04T07-03-28-960Z` (7) | Moyasar | 07:03–07:15 | **122 PASS, 0 FAIL, 9 NOTE (M9, F10-1 × 2, CP1-BOOKED, CP1-AFTER, L1-CP1, WH1-NULL, TAPREF, X8)**. Moyasar: 180 engine requests, 0 × 429 |

**Round-13 verdict: no engine finding, no money moved wrongly, 0 totals mismatches.** Every failure was a
harness expectation or a sandbox limit (a Moyasar 429, a Tap 502). The round-13 changes hold in both
sandboxes:
- **F12-1 is fixed** (CU1, CUB in runs 2, 3, 4 and 7). A Moyasar cancel whose follow-up invoice GETs all fail
  answers **200 `{providerOrderId, status: "canceled"}`**. Under a block it answers 200 with the same body
  plus `discrepancy`. Right after the 200 the stored row is `canceled`, the journal holds one `completed`
  cancel, and exactly one `canceled` callback has fired. The in-grace retry replays the same 200. The warn
  line now says the cancel "is settled by the provider's reply; the follow-up read failed and no further
  read is scheduled".
- **Freeze and decide works for a disputed Tap refund** (DS1, runs 5 and 6). List REFUNDED + own GET FAILED
  gives `openRefunds[].disputed {claimedMinor 5, settledBeforeMinor 0, generation, decidable 0–5}`. The 0.05
  is reserved, only `refundPending` fires, and a refund answers 409 `PROVIDER_DISCREPANCY` with 0 POSTs. A
  later consistent read changes nothing: same money, same generation, no terminal callback. A stale or
  missing generation answers 409 `DECISION_STALE` with the current `scope`. The current generation settles
  0.05 (`basis: "dispute"`), books 35/0 with exactly one `refunded` callback, and the ledger agrees. The same
  decision again answers `refund: "unchanged"`.
- **A Moyasar capture dispute can be raised and decided** (CP1, runs 2, 3, 4 and 7). `discrepancy.captures`
  holds the payment `{provenMinor 300, claimedMinor 500, bookedMinor 500, generation, decidable 300–500}`.
  The next reconcile makes 1 invoice GET + **1 payment GET** and does not clear the dispute: both sources
  agree on 5.00, which is not the proven amount. `resolve-capture` answers: stale → 409 `DECISION_STALE`
  (scope), unknown → 404 `CAPTURE_NOT_FOUND`, below proven → 400 `INVALID_AMOUNT`, buyer → 403. Current
  3.00 → 200 `correction: true`, with a capture callback of **−200, `correction: true`**, ID
  `moyasar:captured:<pid>:corrected:1`, totals 300/0/0. It is audited in `captureDecisions`. Again →
  `capture: "unchanged"`; 4.00 → 409 `MONEY_COMMAND_CONFLICT`.
- **Unchanged round-12 behaviour still holds:** UX1, UN1, VF1, MO1, MI1, WH1, LGI, DTO1, TS1, TD1, MP1,
  DT2–DT4, TI1, TI3, SW, RS2, TP2, TP2b, MD1, VR1, LC1, MS1, MS2, W2s, X1, X5, X8, X9, LGR, LGM, the sweeper
  counts, C1 and C2.

Moyasar webhooks on the account: **0 before the first run** (an independent `GET /v1/webhooks`). It was 0
again before runs 3, 4 and 7 (an independent check, plus M0.1 in each Moyasar run). Each Moyasar run created
3 webhooks (setup, W2s, W2); W2 deleted two and C1 the third. **0 after the last run** (C1 in run 7, and an
independent `GET /v1/webhooks` after every run had stopped: 0).

### Harness changes made in this round

- **`run.mjs`:**
  - Session `e2e-r13` (`E2E_SESSION` overrides it), a "Round 13" header paragraph, and a `round13` block
    in `results.json`.
  - Applied as briefed:
    - **CU1/CUB** expect 200 `{providerOrderId, status: "canceled"}` (CUB: plus `discrepancy`, no
      `commandId`). They check the row, journal and callback right after the 200, and that the retry
      replays it.
    - **DS1** expects the freeze, a no-op consistent read, a refused refund, stale and missing generation
      → `DECISION_STALE`, the decision with one terminal callback and an agreeing ledger, `unchanged` on a
      repeat, and nothing new from late webhooks or a later read.
    - New **CP1** (with setup Q0k).
    - **DTO1** also requires `captureDecisions`, `openRefunds[].generation` and
      `discrepancy.captures[id].{bookedMinor, generation, decidable}`.
  - Changed after runs:
    - **H13-1 (D2):** retry a refund throttled with 429 (nothing was sent), since D3–B1 depend on it.
    - **H13-2 (D3):** 0.00 on an unknown refund → 404 `REFUND_NOT_FOUND` (0 is now valid input for
      disputed and omitted refunds; README r24).
    - **H13-3 (DS1):** compare money and status, not the row `version`.
    - **H13-4 (X1):** a correction callback (`correction: true`, ID suffix `:corrected:<n>`) is its own
      money event. **X9** accepts a correction lowering `captured`. **L1** records CP1's deliberate
      300-vs-500 as NOTE L1-CP1 instead of failing.
    - **H13-5 (WH1):** `merchant.id` on the Tap charge, each embedded refund and the refund (README r24).
- **`server.mjs`:** unchanged.

## Round 13 steps

Run 7 for Moyasar and run 6 for Tap, unless marked. **new** marks a scenario first run in round 13. Every
round-12 scenario without its own row passed unchanged, with totals checked in each LG* call.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| CU1 (F12-1) | Cancel whose follow-up read fails | **PASS** (runs 2, 3, 4, 7) | 30 invoice GETs faulted (drop-request), webhooks held. `PUT /cancel` × 1 → 200. Answer **200 `{providerOrderId, status: "canceled"}`**, no `commandId`. Right after it: row `canceled`, journal `[{state: "completed"}]`, **canceled callbacks 1**. Warn: "the cancel of order … is settled by the provider's reply; the follow-up read failed and no further read is scheduled". Retry inside the grace → **200, same body**. 0 pending. Moyasar invoice canceled. CU2 later → 200, PUT × 1 in total, callbacks 1 |
| CUB (F12-1) | The same under a block | **PASS** (runs 2, 3, 4, 7) | Block from the invoice rewritten to `paid` (reconcile 409 `RECONCILE_FAILED`). Cancel → **200 `{providerOrderId, status: "canceled", discrepancy: {reason, observedAt, generation, refundIds: [], voidIds: []}}`**, the generation being the standing block's. Right after it: row `canceled`, journal `completed`, callbacks 1, **block still standing**. Retry → same 200. CUB2: the block was already cleared by the SW sweep; clean reconcile → 200; cancel → 200; callbacks 1 |
| DS1 | Disputed Tap refund, freeze and decide | **PASS** (runs 5, 6; run 1 FAIL H13-3) | Outside 0.05 REFUNDED; list showed it after 184 s. Charge copy omitted, own GET rewritten to FAILED → reconcile **200, kind `gap`**. **`openRefunds`: `{state: pending, requestedMinor 5, settledMinor 0, reservedMinor 5, generation, disputed: {claimedMinor 5, settledBeforeMinor 0, generation, decidable {0, 5}}}`**. Order refunded 30 + **pending 5**, `discrepancy` null, callbacks `refundPending` only; totals agree. **Consistent reconcile → 200 (complete), money unchanged, same generation, no terminal callback.** Refund 0.02 → **409 `PROVIDER_DISCREPANCY`, 0 POSTs**. Stale generation → **409 `DECISION_STALE`**, scope `{refundId, basis: "dispute", generation, settledBeforeMinor 0, claimedMinor 5, decidable}`. Missing generation → 409 `DECISION_STALE`. Current → **200 `{settledAmountMinor 5, releasedAmountMinor 0, pendingReleaseAmountMinor 0, refund: "updated", basis: "dispute"}`**; order 35/0; callbacks `refundPending, refunded` (**one terminal**); `refundDecisions` 1 (`basis dispute`, `disputeGeneration`, actor). **Ledger 300/35/0 agrees.** Again → **`unchanged`**. 0.04 → 409 `MONEY_COMMAND_CONFLICT` (NOTE DS1-OTHER). Late webhooks ×2 → no callback; a later read → 200, no block |
| CP1 **new** | Moyasar capture dispute | **PASS** (runs 2, 3, 4, 7) + NOTE CP1-BOOKED, CP1-AFTER, L1-CP1 | Fresh paid 5.00. Refund 1.00 with its POST dropped; the adapter's own payment read rewritten to `captured`/3.00 (Moyasar: paid, refunded 0). Answer **409 `PROVIDER_DISCREPANCY` + commandId** ("…a purchase and a manual capture of different amounts"). **`discrepancy.captures[pid] {provenMinor 300, claimedMinor 500, bookedMinor 500, generation, decidable {300, 500}}`**, block `refundIds []`. The order stays at 500 (booked before the dispute). Next reconcile → 200, **invoice GETs 1, payment GETs 1**, `corroboratedCaptures [pid]`, **dispute stands, same generation**. resolve-capture: stale → **409 `DECISION_STALE`** (scope captureId, generation, proven, claimed, booked, decidable); unknown → **404 `CAPTURE_NOT_FOUND`**; 2.00 → **400 `INVALID_AMOUNT`**; buyer → 403. Current **3.00 → 200 `{capturedAmountMinor 300, previousCapturedAmountMinor 500, capture: "updated", correction: true}`**; order `partially_captured` 300; **capture callback −200 `correction: true`**, totals 300/0/0; `captureDecisions [{capturedMinor 300, provenMinor 300, claimedMinor 500, generation, previousBookedMinor 500, correction: true, actor}]`; block gone. Again → **`unchanged`**, no callback. 4.00 → 409 `MONEY_COMMAND_CONFLICT`. Refund command released after the grace (`not_applied` → 200) |
| D3 | resolve-refund input | PASS (runs 4, 7; run 3 FAIL H13-2) | 0.00 on the settled refund → 400 `INVALID_AMOUNT` "A final settlement of 0 is accepted only for a disputed refund, or for a pending…"; **unknown + 0.00 → 404 `REFUND_NOT_FOUND`**; settled 1.00 resolved as 0.50 → **409 `NOTHING_TO_RESOLVE`**; 1.00 → 400; USD → 400; unchanged |
| DTO1 | Admin DTO | PASS (all runs) | Every admin read (33 Moyasar, 12 Tap) has `refundVerifications` and **`captureDecisions`**. Every open refund has **`generation`**: keys seen `refundId, state, requestedMinor, settledMinor, reservedMinor, generation, disputed`. `discrepancy.captures[pid]` has `bookedMinor, generation, decidable` |
| WH1 | `onPayload` projection | PASS (runs 3–7; run 1 FAIL H13-5) + NOTE WH1-NULL | Tap charge and refund now carry **`merchant.id`**, as the r24 README lists. Otherwise as round 12: no payer identity, `raw` equals the payload, declined reason `"516"`, money written first. Moyasar keeps `data.metadata: null` |
| D2, D5, D6, B1 | Blocks on qg | PASS (runs 3, 4, 7; run 2 FAIL: Moyasar 429 on D2's refund, H13-1) | As round 12 |
| UX1, UN1, VF1, MO1 | Round-12 Tap scenarios | PASS (runs 1, 5, 6; VF1 run 1 FAIL after DS1) | UX1: one GET of the fake ID → 400, nothing booked, clean read complete with 0 refund GETs. UN1: hold, 409, `unreadable`, lift with `resolution.unshown`. VF1: booked 7, `unreadable`, `foreign`, 51 → 400, repeat books nothing; ledger 300/42/0. VF1 in run 1 still booked the outside 0.07 while DS1's dispute stood (verify-refunds is not a money command) |
| MI1, LGI, TS1, TD1, MP1 | As round 12 | PASS | MI1: 0 requests. LGI: run 7 107 engine lines, run 6 75; 0 IPv4/IPv6/email/phone. TD1 (after a 151 s list wait): charge 1, list 1, **0 refund GETs**: the charge embeds both refunds, so they carry identity evidence. MP1: 16 refunds, 0 refund GETs, NOTE MP1-LIMIT |
| DT2 (F10-1), DT3, DT4, F72, D1a, F72P, LC1 | Blocks and the operator exit | PASS | As round 12 |
| TI1, TI3, SW, RS2, TP2, TP2b, MD1, VR1, MS1, MS2, W2s | As round 12 | PASS | SW: `GET invoice ×3, POST refund 200, GET invoice ×2`. TP2: 9 charge reads faulted, 0 POSTs. MD1 300, VR1 200 booked from the refusals |
| X1, X9, L1, LGT | Run-wide money | PASS (runs 4, 6, 7; run 2 FAIL, run 3 X1 FAIL: H13-4) | Run 7: 62 callbacks, all distinct, incl. `moyasar:captured:<uuid>:corrected:1`. X9 monotonic except the recorded correction (500 → 300). L1 15/15 (CP1's order as NOTE L1-CP1). Run 6: 39 callbacks, L1 3/3 |
| N9 | Block-raising reconciles → 409 | PASS + NOTE N9-UNSHOWN | Run 7: 14 of 14 → 409 `RECONCILE_FAILED`. UN1a/UN1b → 200 |
| SWU | Sweeper counts | PASS | `unproven` 0 in every sweep. Run 7: commands `["0/0","0/0","0/0","3/1"]`, checked/changed `["0/0","3/1","0/0","4/3"]`. Run 6: `["0/1","0/0","0/0","0/0","0/0"]` / `["2/0","0/0","1/1","1/0","4/1"]` |
| LGR, LGM, X4, LGW | Logs | PASS | Run 7: 540 lines, 0 payer email/name, 0 of 20 order references. Run 6: X4 left out 8 partial-list warnings from TI1/TI2's injected faults |
| T3c | Forged Tap returns | PASS (runs 1, 6; run 5 FAIL: Tap 502 on charge creation) | — |
| TPEND, X8 | As round 12 | NOTE | `src_card` INITIATED. No Tap 429 reached webhook processing (run 6: 21 Tap webhooks, all 200) |
| C1, C2 | Cleanup, error lines | PASS | C1 (run 7): before 0, created 3, now 0. C2: "reconcilePending could not re-read 1 of 4 orders" (the injected sweep read), MD1's and VR1's refusals |

### Ledger and totals mismatches

Totals (`totalsMismatches`): **none** in any run, including DS1 while disputed and CP1 after the correction.
`ledgerMismatches`:

| Run | Order | Mismatch | Cause |
|---|---|---|---|
| 1 | Tap DS1/VF1 charge (L1, VF1) | refunded order 37 + pending 5 vs Tap 42 | DS1 stopped on H13-3 before its decision, so the frozen 0.05 stayed reserved, as designed |
| 2, 3, 4, 7 | Moyasar CP1 order (scenario `CP1`, and L1 as NOTE L1-CP1) | captured order 300 vs Moyasar 500; refundable 300 vs 500 | **Deliberate.** CP1 decides 3.00 against a real gross capture of 5.00 to exercise the correction path. A later consistent reconcile (paid 5.00) keeps 300 and raises nothing (NOTE CP1-AFTER) |

Runs 5–7: no other ledger mismatch. Every scenario-level `ledgerAgree` passed, including DS1 after the
decision (300/35/0), VF1 (300/42/0), UX1, UN1, TS1, MP1, MD1, VR1, LC1 and every lift.

## Round 13 findings

**No engine bug found in `src/`.** Notes for the fixer:

**N13-1. A capture correction below the provider's truth is final** (CP1-AFTER). After the operator decides
3.00 on a payment Moyasar shows paid 5.00, the next reconcile (1 invoice GET, 0 payment GETs) books nothing
more and raises no dispute. The order stays `partially_captured` 300, refundable 300 against Moyasar's 500,
with no further capture callback. This matches the README ("the order books exactly that amount"), and the
5.00 was inside the claim the operator saw. It does mean a mistaken low decision is never revisited by later
provider evidence, unlike refunds, where growth above a decision disputes again. Decide whether that is
intended and say so in the docs.

**N13-2. The README gives two codes for another amount on a decided dispute** (DS1-OTHER). After the
dispute is decided at 0.05, 0.04 with the same generation answers **409 `MONEY_COMMAND_CONFLICT`**. The
README's disputed-refund section says both "a different amount for a generation already decided is
`409 MONEY_COMMAND_CONFLICT`" and, two sentences later, "Once decided, the refund is closed: another amount
answers `409 NOTHING_TO_RESOLVE`". The engine follows the first. D3 shows `NOTHING_TO_RESOLVE` for a settled
refund with no dispute.

**N13-3. A frozen dispute blocks the order with `discrepancy: null`.** While DS1's refund is disputed, the
admin read's `discrepancy` is null, yet refunds answer 409 `PROVIDER_DISCREPANCY`. The refusal comes from
`openRefunds[].disputed`. This is consistent with the README ("new refunds and voids on the order answer
409 PROVIDER_DISCREPANCY until it is decided"). A client that looks only at `discrepancy` to explain the 409
finds nothing, though.

**N13-4. The ledger entry keeps the provider's success while frozen.** After DS1's consistent read, the
`tap:refunded:<id>` entry stores `succeeded: 5` beside `open pending/5`, while the order books refunded 30
and reserves 5. The order's money is right, since the decision books it. Tools that sum ledger entries,
like this harness's L1 internal check in run 1, count the disputed 0.05 as settled.

**N13-5. A cosmetic warn line in CP1.** Just before the capture conflict is thrown, Moyasar's recovery logs
"invoice … read again shows payment … as paid, which disagrees with its own read (captured); the two reads
are joined", although the reads are not joined: a typed conflict follows.

## Round 13: not covered

- **"The order books the proven amount"** for a capture first booked by the conflicting read. In the sandbox,
  a conflict can only come from a recovery or void path on an order that already booked its 5.00 purchase,
  so `bookedMinor` stays 500 (NOTE CP1-BOOKED, as the README allows). A capture dispute that clears on its
  own also needs both sources to agree on the proven 3.00, which real Moyasar never reports for a 5.00
  purchase.
- **u1 (out-of-order partial refund reports), u3 at scale, u4 (Tap rotation across instances), u5:** not
  reproducible here. One server process, and neither sandbox reorders a partial failure before its success.
- **Tap list-only rows that need identity evidence (pending/failed), `discrepancy.unexplained`, a
  foreign-merchant delivery (`updated` only), `auth_` sources on a real capture:** the shared sandbox holds no
  foreign-merchant objects, Tap never left a list-only row unidentified here except UX1's fake ID, and every
  Tap charge in this round was a direct purchase.
- **A raised claim under a new generation** (a genuinely stale generation): DS1 sends a fabricated older
  generation. Raising the claim needs a second, larger copy of the same Tap refund, which Tap cannot produce.
- **Unchanged from round 12:** 503 `WEBHOOK_PROCESSING`, a second Tap list page (MP1-LIMIT), re-send
  deferral on `"limit"`, TPEND, TIMEDOUT/UNKNOWN reasons, BenefitPay, X8.

## Round 12 runs

Build: the frozen snapshot `/private/tmp/gcc-r21-snapshot/dist` (prebuilt, 3,085 tests passing), copied with
`rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r21-snapshot/dist .dist-snapshot`. `diff -rq` was clean
before every run. Nothing was built in the live repo or the snapshot, and `src/`, `tests/` and `docs/` were
not touched. Every run starts on a fresh sqlite database. Tunnel: **Pinggy** (`--tunnel pinggy`), a fresh
tunnel per run. Runs 6 and 7 ran side by side: Tap on port 3210 with browser session `e2e-r12`, Moyasar on port
3211 with `E2E_SESSION=e2e-r12m`, each with its own tunnel. Pacing as in rounds 7–11: 900 ms between
engine Moyasar requests, 900 ms between runner Moyasar requests, 12 s between paid-order setups.

| Run | Scope | Time (UTC) | Result |
|---|---|---|---|
| `run-2026-12-04T02-08-53-173Z` (1) | Moyasar | 02:08–02:19 | **115 PASS, 4 FAIL, 5 NOTE**. FAILs: CU1, CUB (**F12-1**; first read as a webhook race and given H12-1), MI1 (harness: no `idempotencyKey`, so `refund` failed on that check first), WH1 (harness: Moyasar's `metadata: null`). Moyasar: 174 engine requests, 3 × 429 |
| `run-2026-12-04T02-21-23-983Z` (2) | Tap | 02:21–02:50 | **57 PASS, 6 FAIL, 4 NOTE**. FAILs: UX1 and DS1 (Tap's refund list answered 1251 for the fresh charge: list lag, N12-2), UN1 (harness: the reason carries a `gcc-payments: ` prefix; the hold itself was raised correctly), VF1 and L1 (DS1's outside 0.05 refund was never read: order 37 vs Tap 42), N9 (an unshown raise answers 200; now NOTE N9-UNSHOWN). Tap: 141 × 200, 17 × 400, 3 × 429 |
| `run-2026-12-04T02-53-13-470Z` (3) | Tap | 02:53–03:06 | **Void: sandbox outage.** Tap's `POST /v2/refunds/list` timed out (30 s) again and again from 03:00 (so DT2's lift was refused on the resulting gap, which is correct), and the hosted page failed to load (T6a, T7a: `chrome-error://chromewebdata/`). 43 PASS, 6 FAIL, 4 NOTE; nothing after T7a ran on the TS1 charge |
| `run-2026-12-04T03-11-00-555Z` (4) | Tap | 03:11–03:40 | **61 PASS, 1 FAIL, 6 NOTE**. FAIL: UN1 (harness: looked for `resolution.unshown` one level too deep; the lift and the audit were right). UX1, DS1, VF1 and MO1 pass. Tap: 154 × 200, 17 × 400, 11 × 429 |
| `run-2026-12-04T03-42-48-031Z` (5) | Moyasar | 03:42–03:52 | **112 PASS, 5 FAIL, 6 NOTE**. FAILs: CU1, CUB (F12-1); D1 (harness, H12-3: a Moyasar 429 throttled D1's reconcile, so no block stood and D1's own 1.00 refund really went out, see N12-3); M8 and W3 (that refund's `payment_refunded` arrived while the rewrite was active: 500 `WEBHOOK_HANDLER_FAILED`, then Moyasar's redelivery got 200). MI1 and WH1 pass |
| `run-2026-12-04T03-55-59-447Z` (6) | Tap | 03:56–04:25 | **62 PASS, 0 FAIL, 6 NOTE (F10-1, MP1-LIMIT, TPEND, N9-UNSHOWN, TAPREF, X8)**. Tap: 156 × 200, 17 × 400, 9 × 429 |
| `run-2026-12-04T03-56-04-478Z` (7) | Moyasar | 03:56–04:05 | **116 PASS, 2 FAIL (CU1, CUB: F12-1), 6 NOTE (M9, F10-1 × 2, WH1-NULL, TAPREF, X8)**. Moyasar: 173 engine requests, 2 × 429 |

**Round-12 verdict: one engine finding (F12-1, no money), no money lost by the engine, 0 totals
mismatches.** The round-12 changes hold in both sandboxes:
- **F11-1 is fixed** (UX1, runs 4 and 6). A settled list row under an ID Tap does not know is read on its
  own (one GET, 1160), left out, and the read is a `"gap"` naming it. Nothing is booked and no callback
  fires. The next clean read is complete with 0 refund GETs.
- **The unshown-refund hold works end to end** (UN1, run 6). A complete read that omits a booked settled
  refund raises `discrepancy.unshown`, and refunds then answer 409. A read that shows the refund again
  drops the hold by itself. verify-refunds on a nonexistent ID answers `unreadable`. The lift
  acknowledges the refund, and an omitting read after the lift raises nothing.
- **Disputed Tap refunds** (DS1): when the list says REFUNDED and the refund's own GET says FAILED, the
  refund is booked pending with `disputed`, the amount is reserved, the read is a `"gap"` and no terminal
  callback fires. A consistent read books it once.
- **verify-refunds** (VF1): `booked`, `unreadable`, `foreign`, 51 IDs → 400, and a repeat books nothing.
  It never sends a refund POST and is audited in `refundVerifications`.
- **Tap `merchantId` ownership** (MO1): set to another merchant, it gives an identity refusal (`foreign`).
- **Moyasar local ID checks** (MI1): `INVALID_RESOURCE_ID` with 0 HTTP calls on all five methods.
- **`onPayload`** (WH1) receives exactly the README projection, after the money write.
- **No IP address, email or phone number** appears in engine log lines (LGI).

One finding:
- **F12-1:** a Moyasar cancel whose verifying read fails answers `409 CANCEL_OUTCOME_UNKNOWN` (under a
  block, `409 PROVIDER_DISCREPANCY`) with a `commandId`. By then the same request has already completed
  that command, canceled the order and fired the `canceled` callback. The docs say the command stays
  pending. Repro below.

Moyasar webhooks on the account: **0 before the first run** (an independent `GET /v1/webhooks` before run 1).
It was 0 again before runs 5 and 7 (an independent check, plus M0.1 in each Moyasar run). Each Moyasar run
created 3 webhooks (setup, W2s, W2); W2 deleted two and C1 the third. **0 after the last run** (C1 in run 7,
and an independent `GET /v1/webhooks` after every run had stopped: 0).

### Harness changes made in this round

- **`server.mjs`:**
  - New fault mode `omit-object` `{ rewrite: { matchId } }`: it sends the request and removes every array
    element whose `id` matches (and fixes `count`/`total_count`).
  - New fault mode `rewrite-url` `{ rewrite: { from, to } }`: it sends the request to another URL and hands
    the engine the provider's real answer. UN1 uses it to get Tap's 1160 for a refund GET redirected to an
    ID Tap does not have.
  - `onPayload` now writes `payloads.jsonl`: the projection, whether each event's `raw` equals it, and the
    order's money at that moment.
- **`run.mjs`:**
  - Session `e2e-r12` (`E2E_SESSION` overrides it), a "Round 12" header paragraph, and a `round12` block
    in `results.json`.
  - Applied as briefed:
    - **UX1** rewrites only the list and expects the fixed behaviour.
    - New steps: **UN1, DS1, VF1, MO1** (Tap), **MI1** (Moyasar), and run-wide **WH1, LGI, DTO1**.
    - X4 leaves out discovery lines within 60 s of a round-12 injected Tap response.
  - Changed after runs:
    - **H12-1 (CU1/CUB):** these steps now hold the invoice's webhooks during the step and record the
      state right after the first cancel. The failure turned out to be F12-1, not a race: the
      `canceled` callback fires before the webhook arrives.
    - **H12-2 (MI1):** pass `idempotencyKey` (the adapter checks it before the invoice ID).
    - **WH1:** accept Moyasar's `metadata: null` (nothing is copied), recorded as NOTE WH1-NULL.
    - **TD1/DS1:** wait until Tap's list shows the refunds (N12-2).
    - **UN1:** allow the `gcc-payments: ` reason prefix, and read `unshown` at the top level of the audit
      entry and of the lift response's `resolution`.
    - **N9:** an unshown-only raise answering 200 is NOTE N9-UNSHOWN.
    - **DS1:** if an earlier failed step left a block, DS1 lifts it first.
    - **H12-3 (D1):** retry a throttled reconcile, and send nothing unless the block stands.

## Round 12 steps

Run 7 for Moyasar and run 6 for Tap, unless marked. **new** marks a scenario first run in round 12. Every
round-11 scenario without its own row passed unchanged, with totals checked in each LG* call:
- **Moyasar:** S0–S2, M0.1, M0.2, W1, W2, M1–M6.2, P1, M7.1a–M7.3e, ML1, M10a–d, R1, WI1–WI3, Q0a–j, RC1–RC5,
  RA1–RA3, RS1, RS3, SR1, VC1, VCB, VC2, EP1, EP2, MR1, RL, SWB, VD, CU0, CU0b, CU2, CUB2, PD, D2–D6, B1, M8,
  XM8, W3.
- **Tap:** T1–T3d, TM, T4a–c, P2, RT, TL, T5, TP1, TP3, TI2, DT1, DT2, T6a–c, T7a–c.
- **Run-wide:** X2a, X2b, X3, LGT, LGW, N9, C1, C2.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| UX1 (F11-1) | Fake-ID list row | **PASS** (runs 4, 6) | List rewritten once (the sibling 0.10 renamed `re_TS00A…`): reconcile **200, `remote.incompleteKind: "gap"`, `remote.incomplete` "refund <fake> was left out: a settled listed refund the charge does not show was not confirmed by its own read"**. **`GET /v2/refunds/<fake>` × 1 → 400 (1160)**. Order 30 → 30, **0 `tap:refunded:<fake>` entries, 0 callbacks**, no block, still due. Clean reconcile → 200, complete, **`remote.refundedAmountMinor` 30, reads charge 1 + list 1 + 0 refund GETs**, no block. Ledger 300/30/0 agrees |
| UN1 **new** | Unshown-refund hold | **PASS** (run 6; the hold was correct in runs 2 and 4, the harness checks were wrong) | **(a)** List and charge omit the booked sibling, and its GET is redirected (Tap 1160 twice). Reconcile → **200**. Stored and admin `discrepancy.unshown {refundIds: [sibling], shortfallMinor: 10, raisedAt}`, reason "gcc-payments: settled refunds booked but not shown by the provider: provider order <chg> no longer shows <re> (10 minor units); check them with verify-refunds and lift the block". Order 30, ledger agrees. Clean reconcile → 200, **hold dropped by itself**, no block. **(b)** Raised again → 200. Refund 0.04 → **409 `PROVIDER_DISCREPANCY`, 0 POSTs**. verify-refunds on a nonexistent ID → **`unreadable` "tap: the refund was not found"**, hold still standing. Lift → **200 `outcome: "lifted"`, `resolution.unshown {refundIds: [sibling], shortfallMinor: 10}`**, audit `unshown` the same, entry `unshownAcknowledged` = the lift's ID, `actor` = admin. **(c)** Omitting read after the lift → 200, no block. Clean → 200. Order refunded 30 throughout; totals and ledger agree at every step |
| DS1 **new** | Disputed Tap refund | **PASS** (runs 4, 6) | Outside 0.05 REFUNDED, webhooks held. The list shows it after 153–181 s. Reconcile with its charge entry omitted and its own GET rewritten to FAILED → **200, `incompleteKind: "gap"`**, "refund <id> kept reserved: copies of it (the charge, the refund list, its own read) show opposite final states". Entry **`open pending/5`, `disputed {amountMinor: 5}`**, order refunded 30 + **pendingRefund 5**, callbacks **`refundPending` only** (no refunded/refundFailed), `openRefunds` lists it; totals agree. Consistent reconcile → 200, entry `succeeded 5`, **`disputed` null**, order 35/0, **refunded callback × 1**. Late webhooks ×2 → no new callback. Ledger 300/35/0 agrees |
| VF1 **new** | verify-refunds on Tap | **PASS** (runs 4, 6) | Outside 0.07 REFUNDED, webhooks held. verify → **200 `[{refundId, outcome: "booked", state: "succeeded", amountMinor: 7}]`**, `verification {id, actor: admin}`. Reads: 1 refund GET, **0 POSTs**. Order 35 → 42, **refunded callback × 1 (totals 42)**, one new `refundVerifications` entry. Nonexistent ID → **`unreadable`** "tap: the refund was not found". A refund of the main Tap charge → **`foreign`** "tap: retrieved refund identity mismatch", nothing booked. **51 IDs → 400 `VALIDATION_ERROR` "[body.refundIds] Too big: expected array to have <=50 items"**, no audit. Repeat → `booked`, **0 new callbacks, refunded +0**; audits 5 (one per successful call). Ledger 300/42/0 agrees |
| MO1 **new** | Tap merchant ownership (adapter) | PASS (runs 2, 4, 6) | `tap({ merchantId: "100001" }).fetchRefund(<chg>, <sibling>)` → `PaymentProviderError`, **`foreign: true`, `isIdentityRefusal` true**, "tap: the retrieved refund belongs to another merchant". With `merchantId: "599424"` → succeeded 10. The server runs without `merchantId` |
| MI1 **new** | Moyasar local invoice ID check | PASS (runs 5, 7; run 1 FAIL H12-2) | `fetchOrder`, `refund`, `voidPayment`, `cancelCheckout` and `fetchRefund` on `chg_…` → **`INVALID_RESOURCE_ID` (rejected) on all five; 0 Moyasar requests** |
| WH1 **new** | `onPayload` projection | PASS (runs 2, 4–7; run 1 FAIL harness) + NOTE WH1-NULL | Tap (11 calls) charge fields: `amount, currency, id, live_mode, metadata.gcc_expiry_minutes, object, reference.{idempotent,order}, response.code, source.{id,object,payment_method,payment_type,type}, status, transaction.created, transaction.expiry.{period,type}`. Tap refund fields: `amount, charge_id, created, currency, id, live_mode, object, reference.{idempotent,merchant}, response.code, status`. Moyasar (30 calls) payment events: `id, type, created_at, live, data.{id,status,amount,currency,captured,refunded,invoice_id,*_at,source.{type,company,response_code}}` plus **`data.metadata: null`**. `invoice_canceled` carries `metadata.{gcc_order_reference,gcc_request_key}` and `payments: []`. **No payer identity, no `message`/`description`, no `e2e_user`/`e2e_product` merchant metadata, every `raw` equals the payload.** Declined reason **`"516"`** (code only; the order's `failureReason` keeps "Declined, Authentication Failed (516)", as documented). **10 Tap and every Moyasar money event: the order already held the money when the hook ran** |
| LGI **new** | Contact details in diagnostics | PASS (all runs) | Run 7: 104 engine lines, run 6: 78. **0 IPv4, 0 IPv6, 0 email, 0 GCC phone** |
| DTO1 **new** | Admin DTO | PASS (all runs) | Every admin order read (29 Moyasar, 10 Tap) carries `refundVerifications` (array). `remote.incompleteKind` is on reconcile answers (UX1, DS1) |
| CU1, CUB | Cancel whose verifying read fails | **FAIL (F12-1)** runs 1, 5, 7 | Right after the first cancel: answer **409 `CANCEL_OUTCOME_UNKNOWN`** (CUB: **409 `PROVIDER_DISCREPANCY`**) with a `commandId`, but **journal `[{state: "completed", sameId: true}]`, order `canceled`, `canceled` callback already fired** (04:01:04.938, before the `invoice_canceled` webhook at 04:01:05.161). The in-grace retry → **200** (expected 409 with the same commandId). LGW's warn line still says "the cancel outcome is unknown; the command stays pending until it is verified" |
| D1 | Inconsistent Moyasar read blocks refunds | PASS (runs 1, 7; run 5 FAIL H12-3) | Reconcile → 409 `RECONCILE_FAILED` "…reports 2000 minor captured on a 1000 minor order", block stored and on the admin read; refund and void → 409 `PROVIDER_DISCREPANCY`, 0 money POSTs |
| TS1 | Lost Tap refund POST beside a sibling | PASS (runs 2, 4, 6) | In-request search → 200 with the engine's `re_…` (charge 1, list 1, refund GETs 2, 0 re-sends). Tap +2 refunds, the engine's once. Both booked, refunded callback × 1 each, still due, `incompleteRead` present. Ledger 300/30/0 |
| TD1 | Ordinary Tap reconcile read count | PASS (runs 2, 4, 6) | After the list showed both refunds (6 s wait): **charge 1, list 1, 0 refund GETs**, `remote.incomplete` null. Run 2's list answered 1251 (lag), so its "list 1" was a failed list call |
| MP1 | Multi-page Tap list | NOTE MP1-LIMIT; single-page PASS (runs 2, 4, 6) | 16 outside refunds 0.01–0.17, then "Duplicate Request". Reconcile → 200, **charge 1, list 1, 0 refund GETs** (the charge embeds all 16: corroborated), refunded 0 → 140, 16 callbacks. Ledger 1500/140/0 |
| DT2 (F10-1), DT3, DT4, F72, D1a, F72P, LC1 | Blocks and the operator exit | PASS (DT2 run 3 FAIL: Tap list outage) | As round 11. DT3 clean read `{charge 1, list 1, refundGet 1, otherRefundGets 4}`, block stands, stale → 409, current → 200, again → 404. DT4 clears on its own. LC1 → `["200", "409 DISCREPANCY_CHANGED"]`, 1 audit entry |
| TI1, TI3 | Incomplete reads | PASS (runs 2, 4, 6; run 3 FAIL: outage) | TI1 marker stored, `unexplained` null, no `spendingBound`. TI3 (a)–(e) as round 11 |
| SW, RS2, TP2, TP2b | Verify before re-send | PASS | SW: `GET invoice ×3, POST refund 200, GET invoice ×2`. RS2: 6 invoice GETs faulted, 0 POSTs, "could not be verified before sending it again". TP2: 9 charge reads faulted, 0 POSTs. TP2b: same-reference retry, 0 POSTs, ledger 300/250/0 |
| MD1, VR1 | Moyasar refusals book a dashboard refund | PASS | MD1: 400 `REFUND_LIMIT_REACHED`, 1000/0 → 1000/300, refunded callback × 1. VR1: 400 `VOID_FAILED`, 500/0 → 500/200 |
| W2s, MS1, MS2 | As round 11 | PASS | W2s: 1 GET of the new webhook within 2,419 ms. MS2: no input echoed; TOO_MANY_DECIMALS and AMOUNT_TOO_LARGE wording fixed |
| LGR, LGM, X4 | Logs | PASS | Run 7: 529 lines, 0 with payer email or name; 0 of 19 order references. Run 6: X4 left out 1 line after an injected response (UX1's "ignoring discovered refund … was left out") |
| X1, X5, X9, L1, SWU | Run-wide | PASS | Run 7: 58 callbacks, all distinct; L1 14/14 agree. Run 6: 39 callbacks (incl. 1 `refundPending` from DS1), X9 monotonic, L1 3/3 agree. SWU `unproven` 0 in every sweep (run 7: commands `["0/0","0/0","0/0","3/1"]`, checked/changed `["0/0","3/1","0/0","4/3"]`; run 6: `["0/1","0/0","0/0","0/0","0/0"]` / `["2/0","0/0","1/1","1/0","4/1"]`) |
| N9 | Block-raising reconciles → 409 | PASS + NOTE N9-UNSHOWN | Run 7: 14 of 14 → 409 `RECONCILE_FAILED`. UN1a/UN1b (unshown only) → 200 |
| TPEND, X8 | As round 11 | NOTE | `src_card` still INITIATED. No Tap 429 reached webhook processing (the engine's own reads met 9–11 × 429 per Tap run and backed off) |
| C1, C2 | Cleanup, error lines | PASS | C1 (run 7): before run 0, created 3, listWebhooks now 0. C2 (run 7): the injected sweep read, MD1's refusal, VR1's refusal. Run 5 also logged "moyasar webhook processing failed: …reports 2000 minor captured…" (N12-3) |

### Ledger and totals mismatches

Totals (`totalsMismatches`): **none** in any run, including DS1's disputed state (totals only, since the order
reserves what Tap shows settled). X9: no total went backwards. `ledgerMismatches`:

| Run | Order | Mismatch | Cause |
|---|---|---|---|
| 2 | Tap TS1 charge (VF1-booked, L1) | refunded order 37 vs Tap 42 | DS1's outside 0.05 refund was never read. Tap's list still answered 1251 for the charge (N12-2) while DS1's faults omitted it from the charge, so the engine could not know it, and DS1 stopped there. A harness timing problem, fixed by waiting for the list |

Runs 4–7: **0 ledger mismatches.** Every scenario-level `ledgerAgree` passed, including UX1, UN1 (after
every phase), DS1 (after the consistent read), VF1 (after booking and at the end), TS1, MP1, MD1, VR1, LC1 and
every lift.

## Round 12 findings

**F12-1 (engine, Moyasar cancel): a cancel whose verifying read fails answers "outcome unknown" (or
`PROVIDER_DISCREPANCY`) with a `commandId` for a command the same request already completed.**
- **Repro (CU1, runs 1, 5, 7; run 7 shown).** Unpaid Moyasar checkout (invoice `e6db0c9b…`).
  1. `POST /e2e/fault {method: "GET", urlIncludes: "/v1/invoices/<inv>", mode: "drop-request", times: 30}`.
  2. `POST /api/auth/gcc-payments/admin/orders/<inv>/cancel {reason}` → **409 `CANCEL_OUTCOME_UNKNOWN`
     with `commandId`**. Logs: `PUT /v1/invoices/<inv>/cancel` 200 at 04:01:04.553, "moyasar: canceled invoice",
     then 3 faulted invoice GETs (04:01:04.559–.933).
  3. Right after that answer, before any webhook: the stored row is `status: "canceled"`, version 8, and
     `moneyCommands` is `[{key: ["cancel", <inv>], id: <the 409's commandId>, state: "completed", result:
     {providerOrderId, status: "canceled"}}]`. The `canceled` callback
     (`moyasar:<ref>:v4:canceled`) fired at 04:01:04.938, and the `invoice_canceled` webhook arrived at
     04:01:05.161.
  4. The same cancel again, inside the 60 s grace, → **200** canceled.
  5. CUB has a block standing (the invoice read rewritten to `paid`). There the first cancel answers
     **409 `PROVIDER_DISCREPANCY` with `commandId`**, with the same completed command, canceled order and
     callback; the retry → 200.
- **Expected (docs).** `payments-state-machines.md`, money-command table: "a void's or cancel's outcome
  lost …, the read after it fails …: stays `pending`, lease ended; … 409 `VOID_OUTCOME_UNKNOWN` /
  `CANCEL_OUTCOME_UNKNOWN` with its `commandId`". The README says the same. The P7 row that settles a void
  from its reply ("its failure is logged …, never a 409") has no cancel counterpart.
- **Effect.** No money. A client is told the cancel's outcome is unknown, or that a discrepancy blocks it,
  and given a `commandId` to resolve. That command is already completed, the order is canceled, and the
  merchant got the `canceled` callback. `resolve-command` with that ID finds no pending command. Under a
  block, a status change was booked while the answer said the block stops it. The LGW warn line still says
  "the command stays pending until it is verified". New since round 11, where CU1/CUB passed: round 19 makes
  `cancelCheckout` return the invoice it read.
- **Suspect.** `src/payments/plugins/admin.ts`, `gccPaymentsAdminCancel` (~lines 1423–1456). It calls
  `applyObservedOrder(ctx, engine, provider, where, result?.order)` with the cancel reply's canceled invoice
  "before the verifying read". That write books the canceled status and settles the pending cancel command.
  Then `readAfter(…, "CANCEL_OUTCOME_UNKNOWN", commandId)` fails and throws the unknown-outcome 409, or
  `PROVIDER_DISCREPANCY` under a block, with the now-completed command's ID.
- **Possible fixes.** Once the observed order settles the command, answer 200 and only log the failed
  follow-up read, as the void's P7 path does (document it as a cancel row). Or keep the observed order from
  settling the command until the verifying read succeeds.

**N12-1. Observation: an unshown-only raise answers 200.** UN1a and UN1b raise `discrepancy.unshown`
through admin reconcile, and the reconcile answers `200` with the hold on the order. Every other
block-raising reconcile answers `409 RECONCILE_FAILED` (N9). The docs only promise 409 while a read
"meets such money" (impossible amounts), and they describe the hold as provider truth, so this looks
intended. It is not stated, though. The stored reason starts with `gcc-payments: `, while `tap.md` says
the reason starts with "settled refunds booked but not shown by the provider".

**N12-2. Observation: Tap's refund list lags a fresh charge by about 3 minutes.**
`POST /v2/refunds/list` answers 400 code 1251 "Refunds not found" for a charge whose refunds were made
1–3 minutes earlier, while `GET /v2/charges/:id` already embeds them (probed directly: 1251 at 02:45:0x,
listed at 02:45:32 for refunds made at 02:42). The engine treats the 1251 as an empty list and the read as
complete, because the charge embeds every refund. That is consistent, but it means run 2's TD1 passed on a
failed list call. TD1 and DS1 now wait for the list (6 s and 153–181 s in run 6).

**N12-3. Observation: a Moyasar refund preflight cannot compare the invoice amount with the order.**
In run 5, a Moyasar 429 throttled D1's reconcile, so no block stood. D1's refund of 1.00 then read an
invoice and payment both rewritten to 20.00, which agree with each other, and Moyasar sent the refund.
The engine raised the block only afterwards ("…reports 2000 minor captured on a 1000 minor order"). The
outcome was unknown, and the command settled later; L1 agrees. `PaymentRefundArgs` carries no expected
amount, so this is by contract: the engine's own ledger (1.00 ≤ the real 10.00) is the guard, and the money
moved was within it. The refund's real `payment_refunded` webhook then met the rewrite and got **500
`WEBHOOK_HANDLER_FAILED`** (error line "moyasar webhook processing failed: …"). Moyasar redelivered it
63 s later and got 200: the documented retryable path.

**N12-4. Observation: a disputed refund fires `refundPending`** (DS1). The disputed reservation announces
itself pending (`announced.pending`), as a provider-pending refund does. Only terminal callbacks are held.

## Round 12: not covered

- **503 `WEBHOOK_PROCESSING`** (another worker took over the webhook's claim): it needs two engine
  processes racing on one delivery and a stalled claim renewal; this harness runs one server.
- **A Moyasar recovery whose two copies conflict** (typed discrepancy instead of a silent join): it needs a
  lost refund POST whose recovery reads disagree between the invoice and the payment GET. That would mean
  rewriting one of two reads inside a single recovery, which the fault rules cannot target separately
  without guessing the engine's read order.
- **Tap `merchantId` in the engine** (discovery and recovery refusing a foreign row, webhooks routing
  without the refund): the server runs without `merchantId` so other scenarios keep round-11 behaviour.
  MO1 checks the adapter's refusal directly. No foreign-merchant object can be planted on the shared
  sandbox.
- **Re-send deferral on `"limit"`:** not reachable here (the 1,000-refund bound, a 25-read budget).
  `"gap"` deferral is what RS2/TP2 show indirectly: a failed verifying read keeps the reservation.
- **A second Tap list page, its head re-read, and `"limit"` lifts:** unchanged from round 11 (MP1-LIMIT:
  16 refunds per charge).
- **`discrepancy.unexplained`:** no read in this round reported money it could not tie to a refund. The
  only renamed-ID case (UX1) is now a gap.
- **Unchanged from round 11:** TPEND, TIMEDOUT/UNKNOWN reasons, `delay-response` refund recovery,
  BenefitPay, `:status-void`, `closed` precedence, the Tap operator-only path after 24 h, X8.

## Round 11 runs

Build: the frozen snapshot `/private/tmp/gcc-r17-snapshot/dist` (prebuilt, 2,821 tests passing),
copied with `rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r17-snapshot/dist .dist-snapshot`
(`diff -rq` clean, checked again before every run). Nothing was built in the live repo or the snapshot,
and `src/`, `tests/` and `docs/` were not touched. Every run starts on a fresh sqlite database
(`.data/run-*/e2e.sqlite`), so no stored ledger from an earlier build (with `spendingBound`) was read.
Tunnel: **Pinggy** (`--tunnel pinggy`), a fresh tunnel per run. Browser session `e2e-r11`. Pacing as in
rounds 7–10: 900 ms between engine Moyasar requests, 900 ms between runner Moyasar requests, 12 s between
paid-order setups.

| Run | Scope | Time (UTC) | Result |
|---|---|---|---|
| `run-2026-12-03T22-16-42-206Z` | Moyasar + Tap | 22:16–22:19 | **Void.** Pinggy closed the tunnel after 2 minutes ("Connection … closed by remote host"); M10d, R1 and Q0a failed on `fetch failed`/`UND_ERR_SOCKET` through the tunnel, then the runner was stopped. Its one Moyasar webhook was deleted by hand (0 left) |
| `run-2026-12-03T22-21-21-178Z` | Moyasar + Tap | 22:21–22:53 | **144 PASS, 6 FAIL, 7 NOTE**. FAILs: SW, MS2 (harness, H11-1/H11-2), TD1 (harness: Tap 429 not retried), MP1 (Tap refused a repeated refund amount), L1 (MP1's one unread outside refund), LGW (harness, H11-4). Moyasar: 173 engine requests, **0 × 429**. Tap: 134 × 200, 13 × 400, 12 × 429 |
| `run-2026-12-03T22-53-59-379Z` | Moyasar + Tap | 22:54–23:29 | **148 PASS, 2 FAIL, 7 NOTE**. FAILs: MP1 (Tap stops accepting refunds on a charge after 16), L1 (its 16 unread outside refunds). Every other step passes, MD1 and LC1 included. Moyasar: 172 engine requests, **0 × 429**. Tap: 135 × 200, 13 × 400, 9 × 429 |
| `run-2026-12-03T23-32-22-687Z` | Tap only | 23:32–23:55 | **51 PASS, 3 FAIL, 5 NOTE**. FAILs: MP1 (a natural PENDING 0.13 refund needed its own read), X1 (harness, H11-5), L1 (that refund settled at Tap after the read) |
| `run-2026-12-03T23-56-05-252Z` | Tap only | 23:56–00:21 | **50 PASS, 4 FAIL, 6 NOTE**. First run of UX1: **FAIL, F11-1**. DT3 (harness timing, H11-6), MP1 (wait timed out on the PENDING 0.13), L1 (F11-1 and MP1) |
| `run-2026-12-04T00-22-28-361Z` | Tap only | 00:22–00:48 | **52 PASS, 3 FAIL, 6 NOTE**. UX1 (F11-1, characterised), L1 (F11-1), DT4 (harness timing, H11-3). MP1 passes (single-page discovery) |
| `run-2026-12-04T00-50-41-887Z` | Tap only | 00:50–01:15 | **53 PASS, 2 FAIL (UX1 and L1, both F11-1), 6 NOTE (F10-1, UX1-NOT-RAISED, MP1-LIMIT, TPEND, TAPREF, X8)**. Tap: 139 × 200, 17 × 400, 9 × 429 |
| `run-2026-12-04T01-19-04-481Z` | Moyasar only | 01:19–01:29 | **115 PASS, 1 FAIL, 5 NOTE (M9, F10-1 ×2, TAPREF, X8)**. Adds VR1 (PASS). FAIL: LGW (harness, H11-4: VR1's definite void refusal logs at error; the exclusion now covers it). L1 over 14 Moyasar orders: 0 mismatches. Moyasar: 171 engine requests, **0 × 429** |

Outside the runs, two small Tap probes on our own charges established the sandbox limits behind MP1: on
run 2's leftover tsw charge, 0.02 and 0.03 were accepted, then a repeated 0.03 and 0.01 were refused
("Duplicate Request"); on run 3's bulk charge, 0.17 (never refunded there) was still refused 30 minutes
later. Those refunds (0.05 on tsw) moved only sandbox money on orders whose runs had already finished.

**Round-11 verdict: one engine finding (F11-1), no money lost.** The round-11 changes hold in both sandboxes:
- `spendingBound` is gone: no stored ledger has the key, and `discrepancy.unexplained` is null on
  every ordinary read (TI1, TI3, DT3, F72P, every lift);
- the operator exit answers `outcome: "lifted"` with an audit `id` and `actor` (F72, D1a, DT2, DT3, F72P,
  LC1), and two concurrent lifts of one generation give one 200 and one 409 `DISCREPANCY_CHANGED` (LC1);
- Moyasar refund refusals book the refund the preflight invoice shows (MD1). so do void refusals (VR1);
- Tap recovery after a lost refund POST books the engine's refund and a dashboard sibling in one write,
  and the order stays due (TS1);
- an ordinary Tap reconcile no longer reads settled refunds on their own (TD1: 0 `GET /v2/refunds/:id`);
- money-parse messages no longer echo input (MS2 passes, with fixed wording for the parse codes);
- no log line or order row carries the payer's email or name (LGR).

One finding:
- **F11-1:** one inconsistent Tap list (a settled row under a refund ID Tap does not know) books a phantom
  refund and fires a refunded callback for it. A later clean, complete read reports less refunded money
  than the order books, and leaves it booked, with no block and no hold. Repro below.

Ledger and totals: **0 mismatches in every scenario that did not deliberately inject F11-1 or make refunds
outside the engine that nothing read afterwards** (details in the mismatch section).

Moyasar webhooks on the account: **0 before each run** (an independent `GET /v1/webhooks` before run 1 and
between runs, and M0.1 in runs 2, 3 and 8). Runs 2, 3 and 8 each created 3 (setup, W2s, W2), W2 deleted
two and C1 the third. Run 1's one webhook was deleted by hand after the tunnel died. **0 after the last
run** (C1 in run 8, and an independent `GET /v1/webhooks`: 0).

### Harness changes made in this round

- **`server.mjs`:** a 15.00 SAR product `e2e-tap-bulk` for MP1; `provider request` log lines carry
  `startingAfter: true` on a paged list call.
- **`run.mjs`:**
  - Session `e2e-r11`. The header comment gains a "Round 11" paragraph. `results.json` gains a
    `round11` block.
  - Applied as briefed:
    - every `spendingBound` read (TI1, TI3, DT3, F72P) now reads `discrepancy?.unexplained`, null
      expected; TI1 also checks the ledger has no `spendingBound` key;
    - `liftStuck` expects `outcome: "lifted"`, an audit `id` and `actor` (the admin's user ID), and
      `resolution.unexplained.{refunds|voids}` with `requiredMinor`/`countedMinor` when the block held
      unexplained money; F72P expects `outcome: "lifted"`;
    - MS2 adds TOO_MANY_DECIMALS (`1.00<d>` SAR) and AMOUNT_TOO_LARGE variants, which must answer the
      fixed `(<CODE>)` wording without the input;
    - LGR also scans every log line and order row for the payer's email and name;
    - the ledger's Tap read pages `POST /v2/refunds/list` once a charge holds 40+ refunds.
  - Not needed: no assertion depended on `nextReconcileAt == null` after a refund lookup or Tap recovery,
    no Tap list count was asserted exactly, DT3's capacity already counted only other refunds' settled
    successes, and M6.2 is refused locally (no preflight). No exact-equality check covered operation
    `createdAt`; the stored ledger entries carry none, so it was not observable (see "not covered").
  - Changed after runs:
    - **H11-1 (SW):** the Moyasar re-send now needs ≥ 3 invoice reads before its POST (was ≥ 4). The
      lookup's own complete read now verifies the balance, so there is no separate verification read:
      sweep read, findRefund, pre-dispatch read, POST (run 2).
    - **H11-2 (MS2):** a 4-decimal amount fails the format check first (`DECIMAL_PATTERN` allows 3
      decimals), so the TOO_MANY_DECIMALS variant uses 3 decimals on SAR.
    - **TD1/MP1/UX1:** retry the admin reconcile on the engine's 429 `PROVIDER_RATE_LIMITED`.
    - **H11-3 (DT4):** wait until the rest refund's Tap webhook is processed before raising the block
      (run 6: its re-planned read cleared the new block through the cap before the half-clean step).
    - **H11-4 (LGW):** a definite Moyasar refusal ("has already been refunded", MD1's 400) is not an
      unknown outcome.
    - **H11-5 (X1):** a provider-pending refund's `refundPending` carries the operation-shaped ID
      `tap:refunded:<re_…>:pending`; X1 now checks `refundPending`/`refundFailed` with the operation format.
    - **H11-6 (DT3):** compare the `commands` list without `inFlight` (the grace can lapse during a slow,
      rate-limited lift).
    - **MP1:** pays its own 15.00 charge, uses distinct amounts and skips 0.13 (Tap keeps a 0.13 refund
      PENDING for minutes), and checks single-page discovery when Tap stops accepting refunds (NOTE
      MP1-LIMIT).
  - New steps: **MD1**, **LC1**, **VR1** (Moyasar), **TS1**, **TD1**, **UX1**, **MP1** (Tap).

## Round 11 steps

Run 3 for Moyasar, run 7 for Tap, unless marked. **new** marks a scenario first run in round 11. Every
round-10 scenario without its own row passed unchanged in run 3 (and Tap in run 7), with totals checked in
each LG* call: S0–S2, M0.1, M0.2, W1, W2s, W2, M1–M6.2, P1, M7.1a–M7.3e, ML1, M10a–d, R1, WI1–WI3,
Q0a–h, RC1–RC5, RA1–RA3, RS1–RS3, SR1, SR2, F0, VC1, VCB, VC2, EP1, EP2, MR1, RL, SWB, VD, CU0–CU2, CU0b,
CUB, CUB2, PD, F72, D1–D6, B1, D1a, F72P, MS1, M8, XM8, W3, T1–T3d, TM, T4a–c, P2, RT, TL, T5, TP1, TP2,
TP2b, TP3, TI1, TI2, DT1–DT4, TI3, T6a–c, T7a–c, X1, X2a, X2b, X3, X4, X5, X9, LGT, LGM, LGR, LGW, SWU, N9, C1, C2.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| MD1 **new** | Moyasar refusal books a dashboard refund | PASS (runs 2, 3, 8) | `payment_refunded` webhook held back; `refundPayment(pid, {amount: 300})` straight through Moyasar's API → `refunded/300`. Engine refund 2.00 → **400 `REFUND_LIMIT_REACHED` "moyasar: payment <uuid> has already been refunded"**, 0 refund POSTs, 1 invoice read (the preflight). **Order 1000/0 → 1000/300 `partially_refunded`, ledger `moyasar:refunded:<pid>:refund` succeeded 300, refunded callback ×1 (amount 300, totals 1000/300/0)**; commands 0, no block; `nextReconcileAt` null (Moyasar reads are complete). Late webhook → 200, callbacks unchanged. Three-way ledger 1000/300/0 agrees |
| VR1 **new** | Moyasar void refusal books a dashboard refund | PASS (run 8) | Paid 5.00 order; webhook held back; `refundPayment(pid, {amount: 200})` through Moyasar's API → `refunded/200`. Engine void → **400 `VOID_FAILED` "moyasar: payment <uuid> is refunded and cannot be voided"**, 0 POSTs, 1 invoice read (the preflight). **Order 500/0/0 → 500/200/0 `partially_refunded`, refunded callback ×1 (200), no voided callback**; commands 0, no block. Late webhook → no new callback. Ledger 500/200/0 agrees |
| LC1 **new** | Operator exit concurrency | PASS (runs 2, 3, 8) | On MD1's order: raise `refunded: 1200` → 409; clean reconcile → 200 (2 invoice reads), block stands (F10-1 shape). Two concurrent `resolve-discrepancy` calls, same generation → **`["200", "409 DISCREPANCY_CHANGED"]`**, winner `outcome: "lifted"`, loser "The discrepancy block changed since it was read … (another operator resolved generation … first; see order.discrepancyResolutions)". 4 invoice reads for the pair. **Exactly 1 audit entry for the generation, `id` set, `actor` = the admin's user ID**, `covered: false`. One warn line "…was already resolved by <actor> (<reason>); this call recorded nothing". Third call → **404 `DISCREPANCY_NOT_FOUND`**. Ledger 1000/300/0 agrees |
| F72, D1a, DT2 (F10-1) | Typed block from a one-off corrupt read | PASS + NOTE F10-1 (all runs) | Raise → 409, block `refundEvidence {<pid>:refund: {list: succeeded 1200}}` (Tap: target list 300). **Clean reconcile → 200 (Moyasar: 2 invoice reads; Tap: target GET 1), block stands, as now documented.** Lift → **200 `outcome: "lifted"`**, `resolution.refunds = [{retained {list 1200}, read {succeeded 200 (F72) / 300 (D1a)}}]`, Tap `[{retained {list 300}, read {succeeded 100}}]`, `capped []`, `unexplained {}`, `covered false`; audit `id` set, `actor` = admin; `storedUnexplained` null. Ledger agrees after each lift |
| F72P | Exit on a paid, unrefunded payment | PASS (all runs) | As round 10: rewritten read during the exit → 409 `DISCREPANCY_UNRESOLVED` (new block), old generation → 409 `DISCREPANCY_CHANGED`, current → 200 **`outcome: "lifted"`**, resolution `refunds [{<pid>:refund, retained {list 600}, read {unknown 0}}]`, audit `actor` = admin. `unexplained` null. Order 500/0/0; ledger agrees |
| DT3 | Tap block the cap cannot clear, exit | PASS (runs 2, 3, 4, 6, 7; run 5 FAIL H11-6) | As round 10; clean reconcile reads `{charge 1, list 1, refundGet 1, otherRefundGets 4}`, block stands (honest 100 < min(300, 150)). Stale → 409 `DISCREPANCY_CHANGED`; current → 200 resolution with `id`, `actor`, `covered: false`, `capped []`, `unexplained {}`; pending 0.10 command kept; `unexplained` null → null; again → 404 |
| DT4 | Coverage cap clears on its own | PASS (runs 2–5, 7; run 6 FAIL H11-3) | Rest refunded (0.50); raise → 409; half-clean → 409; honest 100, others 200, capacity 100 → covered; clean reconcile → 200 (target GET 1, others 5), cleared without the exit. Ledger 300/300/0 agrees |
| TS1 **new** | Tap lost refund POST beside a dashboard sibling | PASS (runs 2–7) | Webhooks held back. Sibling 0.10 created straight through Tap's API (`REFUNDED`). Engine refund 0.20 with `drop-response` on its POST: Tap created it (`REFUNDED`), the answer was dropped. **The in-request recovery search answered 200 with the engine's `re_…`** (reads during the request: charge 1, list 1, refund GETs 2, **0 re-sends**). Same-reference retry → 200, same `re_…`, 20. **Tap lists exactly 2 new refunds, the engine's once. Both booked: sibling 10, engine 20 (refunded 30), refunded callback ×1 each; journal empty. `nextReconcileAt` set (due), `incompleteRead` present** (the search's read is marked incomplete). Late webhooks ×2 → 200, no new callback. Ledger 300/30/0 agrees |
| TD1 **new** | Tap discovery read count | PASS (runs 3–7; run 2 FAIL: 429 not retried) | Ordinary admin reconcile of TS1's charge (2 settled refunds): **charge 1, list 1, `GET /v2/refunds/:id` 0**, `remote.incomplete` null. Round 10 read every settled refund on its own (DT3's clean pass: others 4; that pass still reads them because the block names them) |
| MP1 **new** | Multi-page Tap list | **NOTE MP1-LIMIT** (not feasible); single-page discovery PASS (runs 6, 7) | See "not covered": Tap's sandbox refuses a repeated amount on a charge and stops accepting refunds on a charge after 16 ("Duplicate Request. Please try again later.", still refused 30 minutes later). Run 7: 15.00 charge paid in the browser, 16 refunds 0.01–0.17 (0.13 skipped) made outside the engine, webhooks held back. **Admin reconcile → 200, one list call, 0 refund GETs, `remote.incomplete` null, refunded 0 → 140 with 16 entries and 16 refunded callbacks**; no marker, not due. Ledger 1500/140/0 agrees |
| UX1 **new** | Unexplained money from a renamed refund | **FAIL (F11-1)** runs 5, 6, 7 | List and charge responses rewritten so the sibling (0.10) appears under a well-formed ID Tap does not know (`re_TS00A…`). **No hold, no block, no incomplete: reconcile → 200 and the row is booked as a new succeeded refund of 10** (order refunded 30 → 40, refunded callback `refunded 10 totals 40`). Tap: `GET /v2/refunds/<fakeId>` → 400 code 1160 "Refund id not found"; the charge embeds 2 refunds. **A clean reconcile afterwards → 200, complete, `remote.refundedAmountMinor` 30, order still 40, phantom still booked, `discrepancy` null**, order due. Ledger: order 40 vs Tap 30 |
| TI1 | Tap incomplete read | PASS | Marker stored (unconfirmed), **`discrepancy.unexplained` null (admin null), no `spendingBound` key**, `nextReconcileAt` set |
| TI3 | Discovery marker | PASS (all runs) | (a) incomplete, new generation, `unexplained` null (admin null); (b) clean sweep confirms; (c1) new generation; (c2) back-off, due in 299,995 ms; (d) confirms; (e) after 315 s → marker null, `nextReconcileAt` null |
| SW / SR2 | Lost Moyasar refund re-sent by the sweeper | PASS (run 3; run 2 FAIL H11-1) | SR order requests during the sweep: **`GET invoice ×3, POST refund 200, GET invoice ×2`** (round 10: 4 before the POST). One refund at Moyasar (refunded 400); retry → saved result; refunded callback ×1 |
| RS2, TP2, TP2b | Verify before re-send | PASS (all runs) | RS2: 6 invoice GETs faulted, 0 POSTs, "could not be verified before sending it again". TP2: 9 charge reads faulted, 0 POSTs. TP2b: same-reference retry, charge 1 + list 1, 0 POSTs, Tap +1 refund, ledger 300/250/0 |
| MS2 | Malformed amount not echoed | PASS (run 3; run 2 FAIL H11-2) | `9.9.9e<hex>` → 400 `VALIDATION_ERROR` "amount must be a canonical decimal string (e.g. \"100.00\"): …" (no input); `1.00<d>` → 400 "Amount has more decimals than its currency supports (TOO_MANY_DECIMALS)"; an 18-digit amount → 400 "Amount in minor units exceeds the safe-integer range (AMOUNT_TOO_LARGE)". None quotes the input; 0 log lines quote it; 0 POSTs. **F10-2 fixed** |
| W2s, MS1, CUB, PD, B1 | As round 10 | PASS (all runs) | W2s: 1 GET of the new webhook within 2,381 ms. MS1: no password anywhere. CUB: in-grace retry → `PROVIDER_DISCREPANCY` + same commandId |
| LGR | No merchant reference or payer identity in logs | PASS (all runs) | Run 3: **840 log lines (all levels), 0 carry the buyer's or admin's email or name; 0 order rows carry them**; 148 engine lines, 0 contain any of 24 order references or 3 merchantRefundIds |
| LGM | Moyasar lines name invoices only | PASS | 37 `moyasar:` lines, 0 of 32 references |
| X4 | No discovery warnings | PASS | 0 of 840 lines (7 partial-list warnings from TI1/TI2 faults excluded) |
| X1, X5, X9, LGT | Callbacks | PASS (run 3; X1 run 4 FAIL H11-5) | Run 3: 73 callbacks, 73 distinct IDs; X5 41 inbox rows, no url key; X9 13 orders monotonic; LGT 24 orders / 16 that moved money |
| N9 | Block-raising reconciles → 409 | PASS | Run 3: 19 of 19 → 409 `RECONCILE_FAILED` (LC1-raise included) |
| SWU | Sweeper counts | PASS | Run 3: 9 sweeps; `unproven` all 0; commands `["0/0","0/0","0/0","3/1","0/1","0/0","0/0","0/0","0/0"]`; checked/changed `["0/0","3/1","0/0","4/3","7/3","0/0","1/1","1/0","6/1"]` |
| TPEND | Tap PENDING card page | NOTE (not reproducible) | Tap answered `INITIATED` for `src_card` again |
| X8 | Tap 429 during webhooks | NOTE | Not hit (17 × 200); the engine's own reads met 9–12 × 429 per run, all backed off |
| C1, C2 | Cleanup, error lines | PASS | C2 (run 3): "reconcilePending could not re-read 1 of 4 orders" (SW's injected read), MD1's refusal "refund failed: moyasar: payment <uuid> has already been refunded", "…1 of 7 orders" (TP2's injected faults) |

### Ledger and totals mismatches

Totals (`totalsMismatches`): **none** in any run. X9: no total went backwards. Every mismatch below is
`ledgerMismatches`:

| Run | Order | Mismatch | Cause |
|---|---|---|---|
| 2 | Tap tsw charge (L1) | refunded order 30 vs Tap 31 | MP1 made one 0.01 refund outside the engine, then aborted ("Duplicate Request") before any read. Expected: nothing read the order afterwards |
| 3 | Tap bulk charge (L1) | refunded order 0 vs Tap 123 | Same: MP1 made 16 refunds outside the engine, then aborted before its reconcile |
| 4 | Tap bulk charge (L1) | refundable 1364 vs 1377; "pendingRefund 13 with no open command" | Tap kept the 0.13 refund PENDING at MP1's read; the engine booked it provider-pending (`refundPending` callback), and Tap settled it afterwards. The harness's "no open command" rule does not know provider-pending refunds (N10-2). Not an engine error |
| 5, 6, 7 | Tap TS1 charge (UX1 and L1) | refunded order 40 vs Tap 30 | **F11-1**: the phantom refund booked from the renamed list row |
| 5 | Tap bulk charge (L1) | refunded order 0 vs Tap 123 | MP1's wait for the PENDING 0.13 timed out before its reconcile |

Every scenario-level `ledgerAgree` outside these passed: all round-10 ones, plus MD1, LC1, TS1, MP1
(runs 6, 7), VR1, and the lifts (F72, D1a, DT2, DT3, F72P, LC1). Every lift booked what the read
showed and moved nothing.

## Round 11 findings

**F11-1 (engine, Tap): one inconsistent refund list books a phantom refund, and no later complete read
undoes it.**
- **Repro (UX1, runs 5, 6, 7).** TS1's charge: captured 300, refunds `re_A` 10 (made outside the engine)
  and `re_B` 20 (the engine's), both booked; order refunded 30.
  1. `POST /e2e/fault` rewrite-response on `POST /v2/refunds/list` (body contains the charge) and on
     `GET /v2/charges/<chg>`, `rewrite: { matchId: "re_A", set: { id: "re_TS00A…" } }` (a well-formed ID
     Tap does not have). One list response was rewritten.
  2. `POST /api/auth/gcc-payments/admin/orders/<chg>/reconcile` → **200**, `remote.incomplete` absent.
  3. Stored row: `refundedAmountMinor` **40**, `appliedOperations.entries` gains
     `tap:refunded:re_TS00A…` with `succeeded {amountMinor: 10}`; `discrepancy` null (no hold, no block).
     Callback: `refunded`, amount 10, `totals.refundedAmountMinor` 40.
  4. Tap: `GET /v2/refunds/re_TS00A…` → 400, code 1160 "Refund id not found". The charge embeds 2 refunds.
  5. Clear the faults; `POST …/reconcile` → **200**, complete, **`remote.refundedAmountMinor` 30**, reads
     charge 1 + list 1 + **0 refund GETs**. The order still books **40**, the phantom stays, `discrepancy`
     null.
- **Why.** Round 11 takes a settled list row that names the charge as a real refund without its own read
  (`providers/tap/provider.ts:793–801`, "review round 14, decision 3"), even when the charge's embedded
  refunds do not include that ID. Round 10 read every such row on its own, and the read (1160) would have
  stopped it. Once booked, a refund stays booked when later lists omit it (they may lag), and the
  engine's balance check guards only ceilings (`plugins/order.ts:418–432`: refunded + pending ≤
  captured). So a complete read reporting less refunded money than the order books (30 < 40) raises
  nothing.
- **Money effect:** the order overstates refunded money by the phantom's amount, permanently. Refundable
  is understated (conservative), but the merchant gets a `refunded` callback for a refund that never
  happened, and totals stay wrong until an operator acts. No path offers that: there is no block to lift.
- **Suspects:** `providers/tap/provider.ts` (listed-row acceptance without a read; the row is not
  embedded by the charge the same pass read); `plugins/order.ts` / `plugins/reconcile.ts` (no check of a
  complete read's total against booked money).
- **Possible fixes:** read a settled listed row on its own when the charge read in the same pass does not
  embed its ID (the cap only matters for charges with many refunds, which embed them); or raise a block
  when a complete read's refunded total is below what the order books.

**N11-1. Observation: Tap's sandbox keeps a 0.13 SAR refund PENDING for minutes** (runs 4 and 5, both on
the bulk charge). The engine read the PENDING row on its own (1 refund GET), booked it provider-pending
with a `refundPending` callback `tap:refunded:<re_…>:pending`, and kept the order due. Tap settled it a few
minutes later. This is the first natural provider-pending Tap refund in eleven rounds.

**N11-2. Observation: Tap's refund POST answer was recovered inside the request in every run** (TS1, runs
2–7): the search after the lost answer found the refund by request key and answered 200 at once, with 0
re-sends. The sweeper and same-reference paths were not needed there (TP2b covers them).

## Round 11: not covered

- **A second Tap list page (MP1), with its head re-read.** Not feasible on the shared sandbox: Tap
  refuses a repeated refund amount on a charge ("Duplicate Request. Please try again later."), and
  refused every refund after the 16th on a charge (runs 3–7: 0.17 or 0.18 onward, still refused 30
  minutes later with a different amount). A list needs 51 refunds. The harness checks single-page
  discovery of 16 outside refunds instead.
- **`discrepancy.unexplained` and its lift** (`resolution.unexplained`, `requiredMinor`/`countedMinor`,
  `exceedsCeiling`). UX1 tried a renamed refund, and the engine booked it instead of holding it (F11-1).
  Moyasar has no list to fall short of, and Tap's reads listed every refund they totaled. `liftStuck`
  checks `resolution.unexplained` whenever a block holds it; none did.
- **`createdAt` on operations** (Tap `created` → ISO, Moyasar `refunded_at`/`voided_at`): the stored
  ledger entries carry no `createdAt`, and callbacks do not either, so the runner cannot see it.
- **404 after a concurrent clear** (an ordinary reconcile clearing a block while an exit reads): LC1 got
  the 409 path; the 404 seen is the plain retry after the lift.
- **Unchanged from round 10:** Tap PENDING `src_card` page (TPEND); TIMEDOUT/UNKNOWN failure reasons;
  `delay-response` refund recovery; Moyasar `verificationTimeoutMs: 0`; BenefitPay; `:status-void`;
  `closed` precedence; Tap operator-only path after 24 h; 503 `WEBHOOK_PROCESSING`; X8.

## Round 10 runs

Build: the frozen snapshot `/private/tmp/gcc-r15-snapshot/dist` (prebuilt, 2,681 tests passing),
copied with `rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r15-snapshot/dist .dist-snapshot`
(`diff -rq` clean). Nothing was built in the live repo or the snapshot, and `src/`, `tests/` and
`docs/` were not touched. Tunnel: **Pinggy** (`--tunnel pinggy`), a fresh tunnel per run, each 9–26 of
its 60 minutes. Browser session `e2e-r10`. Pacing as in rounds 7–9: 900 ms between engine Moyasar
requests, 900 ms between runner Moyasar requests, 12 s between paid-order setups.

| Run | Scope | Time (UTC) | Result |
|---|---|---|---|
| `run-2026-12-03T20-08-28-643Z` | Moyasar + Tap | 20:08–20:32 | **136 PASS, 7 FAIL, 4 NOTE (M9, TPEND, TAPREF, X8)**. FAILs: F72, D1a, DT2 (F10-1); B1 (harness: admin reads now carry `refundEvidence`); MS2 (F10-2); TI3 (harness, H10-1); DT3 (DT2's block still standing, so its pending refund was refused). Moyasar: 159 engine requests, **0 × 429**. Tap: 110 × 200, 10 × 400, 9 × 429 (backed off) |
| `run-2026-12-03T20-33-22-920Z` | Moyasar + Tap | 20:33–20:59 | **137 PASS, 4 FAIL, 7 NOTE (M9, F10-1 ×3, TPEND, TAPREF, X8)**. FAILs: MS2 (F10-2); M7.1a (a real `Moyasar createInvoice request failed: network error`, no fault rule active, 502 `CHECKOUT_CREATION_FAILED`), with WI1 (no `payment_failed` row without M7.1) and LGW (that checkout error logs at error; harness, H10-2) as knock-on failures. Moyasar: 154 engine requests, **0 × 429**. Tap: 124 × 200, 10 × 400, 9 × 429 |
| `run-2026-12-03T21-00-17-180Z` | Moyasar only | 21:00–21:09 | **110 PASS, 1 FAIL (MS2, F10-2), 5 NOTE (M9, F10-1 ×2, TAPREF, X8)**. M7.1a–d, WI1 and LGW pass. Moyasar: 154 engine requests, **0 × 429** |

**Round-10 verdict: no money moved wrongly.** The round-10 changes hold against both sandboxes:
- the operator exit (DT3, F72P, and the F10-1 lifts);
- the coverage cap clearing on its own once the capacity fits (DT4);
- the F9-2 fix (CUB);
- verify-before-re-send (SR, RS2, TP2, TP2b);
- the 5-minute discovery confirmation (TI3);
- the short Moyasar verification budget (W2s);
- credential scrubbing (MS1).

Two engine findings:
- **F10-1:** typed adapter blocks now keep the impossible amount as evidence, so the round-9 blocks that
  cleared on their own (D1a, F72, DT1→DT2) now stand until an operator lifts them.
- **F10-2:** the engine's money schema quotes a malformed amount back in the 400 body.

0 ledger and 0 totals mismatches in all three runs:
- run 2: L1 over 13 orders (11 Moyasar, 2 Tap), LGT over 22 orders and 62 callbacks, X9 over 11 orders;
- run 2's per-scenario `ledgerAgree` calls include every round-9 one, plus F72 and D1a after their
  lifts, F72P after the exit, DT2 after its lift, TP2b, DT3 (after the exit and the command release)
  and DT4;
- runs 1 and 3 agreed everywhere they checked (run 3: L1 over 12 Moyasar orders).

Moyasar webhooks on the account: **0 before each run** (M0.1, and an independent `GET /v1/webhooks`
before run 1). Each run created 3: the setup, W2s's short-budget replacement and W2's rotation. W2
deleted the first two, and C1 deleted the third. **0 after each run** (C1, and an independent
`GET /v1/webhooks` after runs 1, 2 and 3: 0).

### Harness changes made in this round

- **`server.mjs`:** none.
- **`run.mjs`:**
  - Session `e2e-r10`. The header comment gains a "Round 10" paragraph. `results.json` gains a
    `round10` block. The runner's own Moyasar requests are recorded (`globalThis.__runnerMoyasar`) for
    W2s and MS1.
  - Applied as briefed:
    - TI3 as updated by the engine fixer;
    - TI1 reads `spendingBound` from the ledger, not the marker;
    - CUB's in-grace retry must answer `PROVIDER_DISCREPANCY` (was NOTE CUB-RETRY).
  - Changed:
    - **RS2:** expects "could not be verified before sending it again" and the warn "is not sent
      again: the order's balance could not be verified first" (was "re-send was refused").
    - **SW:** records the SR order's requests in order and needs ≥ 4 invoice reads before the
      re-send. Round 9 made 3 (run-2 log: the sweep's read, findRefund, the pre-dispatch read).
    - **TP2:** now the Tap variant whose verification read fails: no re-send is expected (round 9
      re-sent here).
    - **DT3:** a Tap refund command left pending first, then the exit with a stale generation, the
      current one, and again.
    - **F72P:** adds the exit.
  - New steps:
    - **W2s:** rotation with `verificationTimeoutMs: 500`.
    - **MS1:** a pre-dispatch invoice rejection carrying `metadata.password`.
    - **MS2:** a malformed refund amount.
    - **TP2b:** a clean sweep, or the same-reference retry, settles the lost Tap refund.
    - **DT4:** the coverage cap clearing on its own.
    - **TPEND:** a Tap `src_card` 3DS create.
  - After run 1:
    - **F72, D1a and DT2:** accept a typed block that a clean read leaves standing. They record
      NOTE F10-1 and lift it with `liftStuck` (the exit), then run the ledger check.
    - **B1:** expects `refundEvidence` on admin reads (the README now documents it for support).
    - **TI3:** measures the (c2) back-off at (c2) time (H10-1).
    - **LGW:** ignores a checkout creation that failed on the network (H10-2).
    - **DT3:** compares the admin `commands` list. Admin reads carry no refundable amount, so an
      early `refundableAmountMinor` comparison held trivially and was removed.

**H10-1 (harness, fixed after run 1): TI3 measured (c2)'s back-off after (e)'s 5-minute wait.**
The fixer's TI3 computed "due ≈ 5 min later" with `nextReconcileAt − now` at assert time, which comes
after (e) has waited 315 s. Run 1's trace was correct: (c2) `attempts 1`, `nextReconcileAt` 20:28:05,
about 5 minutes after the sweep. Run 2 records `dueInMs` when (c2) happens: 299,997 ms.

**H10-2 (harness, fixed for run 3): LGW counted a checkout creation failure as an unknown money
outcome.** Its regex matched "network error" in "moyasar checkout creation failed: Moyasar createInvoice
request failed: network error" (run 2's M7.1a). A failed checkout creation rightly logs at error. It
is not a money command, so LGW now excludes it.

## Round 10 steps

Run 2 unless marked. **new** marks a scenario first run in round 10. Every round-9 scenario without
its own row passed unchanged, with totals checked inside each LG* call: S0–S2, M0.1, M0.2, W1, W2,
M1.0–M6.2, P1, M7.2a–M7.3e, ML1, M10a–d, R1, WI2, WI3, Q0a–h, RC1–RC5, RA1–RA3, RS1, SR1, F0, VC1,
VCB, VC2, EP1, EP2, MR1, RL, VD, CU0–CU2, CU0b, CUB2, PD, D1–D6, M8, W3, T1–T3d, TM, T4a–c, P2, RT,
TL, T5, TP1, TP3, TI2, DT1, T6a–c, T7a–c, X1, X2a, X2b, X3, X5, L1, LGT, X9, LGM, C1. M7.1a–d, WI1 and
LGW pass in runs 1 and 3 (run 2: transient network error, see above).

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| DT3 (F9-1 + exit) | Tap block the cap cannot clear, lifted by the operator | PASS (run 2; run 1 FAIL: DT2's leftover block refused the pending refund) | A 0.10 refund whose POST was dropped → 409 `REFUND_OUTCOME_UNKNOWN`, command pending. Raise → 409. Half-clean (only `GET /v2/refunds/<target>` rewritten to 3.00) → 409, new generation. **Clean reconcile → 200 (charge 1, list 1, target GET 1, others 4), block still standing as expected: honest 100 < min(retained 300, capacity 150 = 300 − others 150).** `resolve-discrepancy` with the raise's generation → **409 `DISCREPANCY_CHANGED`**. With the current one → **200**, `resolution.refunds = [{target, retained {detail 300, list 300}, read {succeeded 100}}]`; the same pass read charge 1, list 1, target 1, others 4. Audit entry #2 in `discrepancyResolutions` (#1 was DT2's lift): generation, block reason, our reason (ticket), `resolvedAt`, the refund. **Commands before = after: `[refund 10 pending]`**, refunded 250 unchanged, `spendingBound` null → null (never set on Tap: it lists what it totals). Again → **404 `DISCREPANCY_NOT_FOUND`**. After the grace, `resolve-command not_applied` → 200. Ledger 300/250/0 = Tap (5 × REFUNDED) = callbacks |
| DT4 **new** | Coverage cap clears on its own | PASS | Refunded the rest (0.50 → 200), so the charge is 300/300. Raise → 409; half-clean → 409 (retained detail 300). **honest 100, others 200, capacity 100 → covered; clean reconcile → 200 (target GET 1, others 5), block cleared without the exit.** Ledger 300/300/0 = Tap (6 × REFUNDED) = callbacks |
| F72P (+ exit) | Moyasar typed block on a paid, unrefunded payment | PASS (all runs) | As round 9: raise → 409, refund → 409 `PROVIDER_DISCREPANCY` with 0 POSTs, two clean reconciles → 200 with 2 invoice reads each, same generation. **Exit with `refunded: 600` still rewritten → 409 `DISCREPANCY_UNRESOLVED` "…the provider's money still does not add up…", and a new block (`0ce09c0b…`). Old generation → 409 `DISCREPANCY_CHANGED`. Current generation, clean → 200 (2 invoice reads), `resolution.refunds = [{<pid>:refund, retained {list 600}, read {unknown 0}}]`**, audit entry with the ticket. Order 500/0/0 unchanged; ledger agrees |
| F72, D1a (F10-1) | Typed `refunded: 1200` block on a refunded Moyasar order | FAIL run 1; PASS + NOTE F10-1 runs 2 and 3 | Raise → 409, block `{refundIds [<pid>:refund], refundEvidence {<pid>:refund: {list: succeeded 1200}}}`. **Clean reconcile → 200 with 2 invoice reads, but the block stands** (round 9 cleared it). Lifted with the exit: 200, `resolution.refunds = [{retained {list 1200}, read {succeeded 200 (F72) / 300 (D1a)}}]`. Ledger agrees after the lift |
| DT2 (F10-1) | DT1's typed Tap block | FAIL run 1; PASS + NOTE F10-1 run 2 | Block `refundEvidence[target] = {list: succeeded 300}`, others 25/50/25/50. Clean reconcile → 200 (charge 1, list 1, target GET 1, others 4), **block stands** (round 9 cleared it). Exit → 200, `resolution.refunds = [{target, retained {list 300}, read {succeeded 100}}]`. Ledger agrees |
| CUB (F9-2) | Cancel retried inside the grace under a block | PASS (all runs) | First cancel → 409 `PROVIDER_DISCREPANCY` + commandId, PUT `/cancel` sent once. **Retry inside the grace → 409 `PROVIDER_DISCREPANCY` + the same commandId** (round 9: `CANCEL_OUTCOME_UNKNOWN`). Block still standing at the retry. Moyasar shows the invoice canceled; CUB2 settles it |
| SW / SR2 (verify before re-send) | Lost Moyasar refund re-sent by the sweeper | PASS (all runs) | SR order requests during the sweep: `GET invoice ×4, POST refund 200, GET invoice ×2`. **4 invoice reads before the re-send (round 9: 3), the extra one being the full verification read.** One refund at Moyasar (refunded 400); same-reference retry → 200 saved result; refunded callback ×1 |
| RS2 (verification faulted) | Moyasar re-send whose verification read fails | PASS (all runs) | Every invoice GET dropped. Retry → 409 `REFUND_OUTCOME_UNKNOWN` + same commandId "…the order's current balance could not be verified before sending it again (Moyasar getInvoice request failed: network error); it stays reserved". 6 invoice GET attempts faulted (findRefund ×3, verification ×3). Warn "refund command <uuid> is not sent again: the order's balance could not be verified first…". **0 refund POSTs**; journal 1 pending (300) |
| TP2 (verification faulted) | Tap sweeper re-send with charge reads failing | PASS (both runs) | After the 58 s grace, sweep with every `GET /v2/charges/:id` dropped: commands 0/1, failed 1. **0 refund POSTs** (round 9 re-sent here), command still pending, the same warn. 9 charge-read attempts faulted |
| TP2b **new** | Clean recovery of the lost Tap refund | PASS (both runs) | The sweep checked 0 orders (backed off after TP2's failed read), so the same-reference retry ran the recovery: 1 charge read, 1 list read, **0 POSTs** (Tap already held it), 200 with the lost answer's `re_…`, succeeded 25. **Tap lists exactly +1 refund**; refunded callback ×1; commands []; ledger 300/250/0 agrees |
| TI3 (updated) | Discovery marker | PASS (run 2; run 1 FAIL: H10-1) | (a) faulted list → 200, `remote.incomplete`, marker `9a692c44…` unconfirmed, due now, `spendingBound` null (also on the admin read). (b) clean sweep (1/1) → **same generation, confirmed**, still scheduled. (c1) faulted again → new generation `d0250e02…`, unconfirmed, due. (c2) faulted sweep (1/0) → attempts 1, **due in 299,997 ms**. (d) clean reconcile → confirmed. (e) after waiting 315 s, clean reconcile → **marker null, `nextReconcileAt` null**. Order 300/250/0 unchanged. Run 1's (e) cleared the marker too, but DT1's standing block kept the order due |
| TI1 | Tap incomplete read | PASS (both runs) | As round 9; stored `incompleteRead {generation e3654c74…, confirmed false}`, **`spendingBound` null** (admin null), `nextReconcileAt` set |
| B1 | Weaker read | PASS (runs 2 and 3; run 1 FAIL, harness) | As round 9. The admin read now carries `refundEvidence {<pid>:refund: {list: succeeded 100}}`, as the README documents |
| W2s **new** | Rotation with `verificationTimeoutMs` 500 | PASS (all runs) | `recreated`; **1 `GET /v1/webhooks/<new>`** within 2,608 ms (listing and create included); not yet verified, so deleted 0 and retained 1 (as documented). W2's 30 s rotation then deleted both and left exactly 1, verified |
| MS1 **new** | `metadata.password` on a pre-dispatch rejection | PASS (all runs) | `client.createInvoice({ amount: 1, metadata: { password } })` threw `PaymentProviderError` "Moyasar createInvoice request body failed validation". 0 `POST /v1/invoices`. The value is nowhere in message, body, cause, raw or stack, and neither is the word "password" |
| MS2 **new** | Malformed refund amount not echoed | **FAIL (F10-2)** all runs | Admin refund with amount `9.9.9e<hex>` → 400 `VALIDATION_ERROR` "…[body.totalAmount.amount] Amount \"9.9.9e981bdc\" is not a valid decimal string". 0 log lines quote it; 0 POSTs; order unchanged |
| TPEND **new** | Tap PENDING card page | NOTE (not reproducible) | Adapter with `defaultSourceId: "src_card"`: Tap answered **`INITIATED`**, `source {object: "source", id: "src_card"}`, `threeDSecure: true`, `transaction.url` present; `createCheckout` → status `new`, `checkoutUrl` returned. Tap did not give PENDING (both runs) |
| N9 | Block-raising reconciles → 409 | PASS | 18 of 18 → 409 `RECONCILE_FAILED`: VCB, EP1, CUB, F72, D1, D4, D5, D6 (gen1, B, A), B1, D1a, F72P, DT1, DT3-raise, DT3-half, DT4-raise, DT4-half. The exit's own rejection answers 409 `DISCREPANCY_UNRESOLVED`, which is listed separately |
| SWU | Sweeper counts | PASS | Run 2: 9 sweeps; `unproven` all 0; commands `["0/0","0/0","0/0","3/1","0/1","0/0","0/0","0/0","0/0"]`; checked/changed `["0/0","3/1","0/0","4/3","4/0","0/0","1/1","1/0","5/1"]`. The 0/1 is TP2 (re-send suppressed); 1/1 and 1/0 are TI3 (b) and (c) |
| X4 | No discovery warnings | PASS | 0 discovery lines of 752; 7 partial-list warnings excluded (TI1/TI2 faults) |
| LGR / LGM | No merchant order reference in logs | PASS (all runs) | Run 2: 138 engine lines (64 Moyasar-, 36 Tap-named), 0 contain any of 22 order references or 3 merchantRefundIds. LGM: 35 `moyasar:` lines, 0 of 31 references |
| X8 | Tap 429 during webhooks | NOTE | Not hit (14 × 200). The engine's Tap reads met 9 × 429 per run, all backed off |
| C2 | Error lines | PASS (review) | Run 2: the M7.1a checkout network error, and twice "reconcilePending could not re-read 1 of 4 orders" (SW's injected qh read, TP2's injected charge faults) |

### Ledger and totals mismatches

**None** in any run. Every `ledgerAgree` call agreed on all sides: the order's totals and refundable
amount, the provider API, the money callbacks and their `totals`. No total went backwards (X9).
Every lift booked what the read showed and moved nothing: F72 1000/200/0, D1a 1000/300/0, F72P
500/0/0, DT2 and DT3 300/250/0. DT3's lift left the pending 0.10 command and its reservation in
place, and they were released only by `resolve-command`.

## Round 10 findings

**F10-1 (engine, both providers): a typed adapter block now keeps the impossible amount as evidence,
so blocks that cleared on their own in round 9 now need the operator exit.**
- **Repro (Moyasar F72; also D1a, all runs).** Order qh: Moyasar payment captured 1000, refunded 200.
  1. `POST /e2e/fault` rewrites the payment to `refunded: 1200` in `GET /v1/invoices/<inv>` and
     `GET /v1/payments/<pid>`. `POST /api/auth/gcc-payments/admin/orders/<inv>/reconcile` → 409
     `RECONCILE_FAILED` "moyasar: payment amounts are inconsistent".
  2. Clear the faults. `POST …/reconcile` → **200**, with 2 invoice reads (fetchOrder + fetchRefund,
     which reads 200 succeeded).
  3. Admin read (run 1) after step 2:
     `discrepancy {"reason":"moyasar: payment amounts are inconsistent","generation":"70a3484b-…","refundIds":["0aeb5b44-…:refund"],"voidIds":[],"refundEvidence":{"0aeb5b44-…:refund":{"list":{"state":"succeeded","amountMinor":1200}}}}`.
     The block stands, and every later clean read leaves it.
- **Repro (Tap DT1 → DT2).** Charge 300 captured, refunds 100, 50, 50, 25, 25.
  1. Rewrite the 100 refund to `amount: 3` in the charge, the list and its own GET, then reconcile →
     409 "tap: charge chg_… refunds exceed the captured amount".
  2. Clear the faults and reconcile → 200. The pass read the target on its own (100). The block stands.
  3. Stored `refundEvidence[target] = {list: {succeeded, 300}}`.
- **Why.**
  - Round 9's typed blocks carried no money ("a typed error carries IDs, not money"), so the first
    clean read cleared them.
  - This build attaches evidence to typed errors: on Moyasar, `moyasarMoneyEvidence` keeps the
    payment's `refunded` as list evidence (`providers/moyasar/adapter.ts:181–211`), even when that
    amount is above the payment's own amount, the very thing that made it a discrepancy.
  - The coverage cap (`plugins/discrepancy.ts:395`) needs a read of `min(retained, capacity)`. On
    Moyasar there is one refund per payment, so the capacity is the whole capture: min(1200, 1000)
    = 1000, and the honest 200 never covers it. On Tap: min(300, 300 − 150) = 150 > 100.
  - So the cap rescues only the narrow DT4 shape (a fully refunded charge), and a single bad read of
    a refunded total now blocks refunds and voids on the order until an operator lifts it.
- **Money effect:** none. Nothing was booked from the bad read, and each lift booked the honest read.
  Availability effect: every such block needs `resolve-discrepancy`. The README's "a list entry for
  more than the refund really moved" describes this case, but the round-12 change list did not
  mention that D1a, F72 and DT1 stop clearing on their own.
- **Suspects:**
  - `providers/moyasar/adapter.ts:181–211` (`moyasarMoneyEvidence`);
  - the Tap typed error's evidence for the rewritten refund (`providers/tap/provider.ts`);
  - `plugins/discrepancy.ts:380–420` (`accountsFor` / `readCoversRefund`).
- **Possible fixes:** don't keep evidence above what the payment or capture itself allows (cap a
  payment's `refunded` evidence at its `captured`, or drop evidence that exceeds it); or cap a list
  success at the honest read once a complete pass has the refund's own record agreeing with the list.

**F10-2 (engine, minor): the request schema quotes a malformed money amount back to the caller.**
- **Repro (MS2, all runs).**
  - Request: `POST /api/auth/gcc-payments/admin/orders/<inv>/refund`
    `{"totalAmount":{"amount":"9.9.9e981bdc","currency":"SAR"},"merchantRefundId":"ms2-…"}`.
  - Response: **400** `{"message":"[body.totalAmount.amount] amount must be a canonical decimal string (e.g. \"100.00\"): no separators, sign, or scientific notation; [body.totalAmount.amount] Amount \"9.9.9e981bdc\" is not a valid decimal string","code":"VALIDATION_ERROR"}`.
  - Stored row: unchanged; no command, no log line quoting the value.
- **Why.** `moneySchema.superRefine` (`plugins/shared.ts:36–46`) copies `parseAmount`'s message into
  the issue, and `core/money.ts:87–92` builds it with `JSON.stringify(money.amount)`. The
  `TOO_MANY_DECIMALS` and `AMOUNT_TOO_LARGE` messages (`core/money.ts:70–98`) quote the input too.
  Round 12's "rejected amounts are not quoted" covered the Moyasar adapter only. The `refine` before it
  already gives a fixed-wording message.
- **Effect:** the caller's own input comes back to the same caller, and no log line quoted it, so the
  exposure is small. It does contradict the stated rule.
- **Fix:** use fixed wording (the parse code) in the `superRefine` issue, or drop it when the `refine`
  already failed.

**N10-1. Observation: refund recovery after a lost Tap answer never re-sends with clean reads.** With
reads clean, Tap's lookup finds the refund by request key (TP2b: 0 POSTs). With reads failing, the
verification fails (TP2: 0 POSTs). The re-send path now runs only when a lookup proves the refund
absent and the verification read succeeds. That is the Moyasar drop-request case (SR), where the
re-send went out once after the extra read. `delay-response` past the client timeout would land the
refund, the lookup would find it, and nothing would be re-sent, so it was not run separately.

**N10-2. Observation: `pendingRefundAmountMinor` does not include command reservations.** While TP's
and DT3's refund commands were pending, the column stayed 0. It counts provider-pending refund
operations, while command reservations live in `moneyCommands` and show on admin reads as
`commands`. Admin reads carry no refundable amount, so DT3 checks `commands` before and after the lift.

## Round 10: not covered

- **A non-zero `spendingBound`**, so "the exit never lowers it" was checked only as null → null, and
  "rejected reads raise `spendingBound`" could not be observed. Tap's reads listed every refund they
  totaled, and Moyasar has no list to fall short of. It needs a provider total above the listed
  operations.
- **A void or cancel verification read with partial discovery leaving the marker.** CUB's verification
  read failed outright (Moyasar has no partial reads), and no Tap void exists (captures only).
- **Tap PENDING `src_card` or card-token page.** The sandbox answered `INITIATED` for `src_card`
  (TPEND). A card token needs card data tokenised with the publishable key; not scripted.
- **Tap TIMEDOUT/UNKNOWN `failureReason`, a contradictory embedded refund summary, withheld refunds
  named in errors.** The sandbox gave none of these states, and a contradictory summary needs a charge
  and a list rewrite of different shapes on one read.
- **`delay-response` refund recovery** (see N10-1) and Moyasar `verificationTimeoutMs: 0` (no read by
  design).
- **Unchanged from round 9:** BenefitPay BHD-only; `<paymentId>:status-void`; voided callbacks with
  `:<n>`; `closed` precedence; multi-page listings; Tap replay source checks; the Tap operator-only
  path after 24 h; 503 `WEBHOOK_PROCESSING`; an unpaid `closed` order on return; `resolve-refund`'s
  partial-success paths.

## Round 9 runs

Build: the frozen snapshot `/private/tmp/gcc-r13-snapshot/dist` (prebuilt, 2,514 tests passing),
copied with `rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r13-snapshot/dist .dist-snapshot`
(`diff -rq` clean). Nothing was built in the live repo, and `src/`, `tests/` and `docs/` were not
touched. Tunnel: **Pinggy** (`--tunnel pinggy`), a fresh tunnel per run, each about 20 of its 60
minutes. Browser session `e2e-r9`. Pacing as in rounds 7 and 8: 900 ms between engine requests, 900 ms
between runner requests, 12 s between paid-order setups.

| Run | Scope | Time (UTC) | Result |
|---|---|---|---|
| `run-2026-12-03T17-47-22-555Z` | Moyasar + Tap | 17:47–18:08 | **133 PASS, 5 FAIL, 2 NOTE (M9, TAPREF)**. FAILs: VCB (harness, H9-1), VC2 (VCB's leftover block), CUB (F9-2), DT3 (F9-1), TI3 (DT3's leftover block). Moyasar: 150 engine requests, **0 × 429**. Tap: 109 × 200, 11 × 400 (1249/1251 empty lists), 15 × 429 (backed off). X8 PASS: one Tap webhook answered 503 `PROVIDER_RATE_LIMITED` |
| `run-2026-12-03T18-08-42-263Z` | Moyasar + Tap | 18:08–18:27 | **137 PASS, 1 FAIL (DT3, F9-1), 4 NOTE (M9, CUB-RETRY, TAPREF, X8)**. Moyasar: 153 engine requests, **0 × 429**. Tap: 89 × 200, 10 × 400, 9 × 429 |

**Round-9 verdict: no money moved wrongly, and every round-8 scenario passed again.** The F8-1 and
N8-1 fixes work against both sandboxes. Two engine findings and one design consequence are below:
- **F9-1:** a Tap block that no consistent read can clear;
- **F9-2:** a cancel retried inside the grace under a block answers `CANCEL_OUTCOME_UNKNOWN`;
- **F72P:** a typed Moyasar block on an unrefunded payment never clears.

0 ledger and 0 totals mismatches in both runs:
- run 2: L1 over 14 orders (12 Moyasar, 2 Tap), LGT over 22 orders and 62 callbacks, X9 over 11 orders;
- run 2's per-scenario `ledgerAgree` calls: M6.1, M7.2c, M10c, RC3, VC2, MR1 (×3), VD, D2, D6, B1,
  D1a, PD, F72, TL, TP2, DT2 and T7b;
- run 1 agreed everywhere it checked.

Moyasar webhooks on the account: **0 before each run** (M0.1). Each run created 2 (the setup and the
rotation's replacement); the rotation deleted the first and C1 deleted the second. **0 after** (C1,
and an independent `GET /v1/webhooks` after run 2: 0).

### Harness changes made in this round

- **`server.mjs`:** none. The `rewrite-response`, `drop-request` and `delay-response` modes covered
  every new scenario.
- **`run.mjs`:**
  - Session `e2e-r9`. The header comment gains a "Round 9" paragraph. `results.json` carries a
    `round9` block (every block seen, with its stored `refundEvidence`; every block-raising reconcile
    with its status; per-scenario read counts and traces; mismatches).
  - `blockView` reads `refundEvidence` from the stored row (admin reads do not carry it).
  - **N9 tracking:** every reconcile that records a block goes through `noteBlockReconcile`.
  - Changed expectations:
    - **D1a:** requires `<paymentId>:refund` in the block, and records the clearing pass's invoice
      reads, which must be 2 or more (fetchOrder + fetchRefund).
    - **PD:** the preflight rewrite is `captured` 20.00, not `refunded` 12.00. The new adapter names
      `<paymentId>:refund` for a `refunded` rewrite, and on an unrefunded payment that block can
      never clear (F72P), which would have stopped the rest of PD.
    - **F72:** now runs after PD, on qh, which PD refunded 2.00. It requires `<paymentId>:refund` in
      the block and a clearing pass of 2 or more invoice reads.
    - **DT1:** requires the rewritten refund in `refundIds`.
    - **DT2:** requires the refund's own `GET /v2/refunds/:id` during the clearing pass.
    - **TI1:** requires the stored `incompleteRead` marker and a `nextReconcileAt`.
  - New steps:
    - **VCB:** a void retry inside the grace with a block standing.
    - **CU0b, CUB, CUB2:** a cancel whose verifying read fails while a block stands.
    - **B1:** a weaker read.
    - **F72P:** a typed Moyasar block on an unrefunded payment.
    - **DT3:** only the refund's own GET still disagrees.
    - **TI3:** incomplete-read scheduling.
    - **N9:** the N8-1 regression.
    - **LGR:** no engine log line names a merchant order reference, for either provider.

**H9-1 (harness, fixed after run 1): VCB retried the void with a different `reason`.** VC1's void
used `reason: "e2e lost void"`, and VCB's retry used another reason. The engine answered 409
`MONEY_COMMAND_CONFLICT` "Money command reference was already used with different input", which is
correct. The step failed before its clean reconcile, so qe's block stayed, and VC2 then answered 409
`PROVIDER_DISCREPANCY` + commandId (correct too). Run 2 reuses VC1's reason. If the retry does not
answer `PROVIDER_DISCREPANCY`, VCB now clears its own block before returning.

**Run-1 ordering (fixed in run 2): TI3 ran after DT3.** DT3's block never cleared (F9-1), which kept
the Tap order due. So TI3's "(b) a clean sweep clears the marker and the schedule" found the marker
cleared but `nextReconcileAt` still set. Run 2 runs TI3 before DT3.

## Round 9 steps

Run 2 unless marked. **new** marks a scenario first run in round 9. Every round-8 scenario without
its own row passed unchanged, with totals checked inside each LG* call: S0–S2, M0.1, M0.2, W1–W3,
M1.0–M5.1, M6–M6.2, P1, M7.1a–M7.3e, ML1, M10a–d, R1, WI1–WI3, Q0a–h, RC1–RC5, RA1–RA3, RS1–RS3,
SR1, SR2, F0, VC1, VC2, MR1, RL, VD, M8, EP1, EP2, SW, SWB, CU0–CU2, D1–D6, T1–T3d, TM, T4a–c, P2,
RT, TL, T5, TP1–TP3, TI2, T6a–c, T7a–c, X1, X2a, X2b, X3, X5, L1, LGT, X9, LGM, LGW, C1.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| D1a (F8-1) | Typed block on a refunded Moyasar order | PASS | `refunded` rewritten to 1200 on the 10.00 payment (300 refunded). Reconcile → **409 `RECONCILE_FAILED`** "moyasar: payment amounts are inconsistent" (was 502). Block `{generation cf5de0af…, refundIds ["<pid>:refund"]}`, no `refundEvidence` (a typed error carries IDs, not money). Refund and void → 409 `PROVIDER_DISCREPANCY`. Nothing booked (1000/300). **The clearing reconcile made 2 invoice reads (fetchOrder + fetchRefund)**, as D4 does. Ledger agrees |
| F72 (F8-1) | Typed block on qh after PD's 2.00 refund | PASS | Reconcile → 409 `RECONCILE_FAILED`. Block `{refundIds ["<pid>:refund"]}`; admin read keys `reason, observedAt, generation, refundIds, voidIds` (no `refundEvidence`). Refund and void → 409 `PROVIDER_DISCREPANCY`, 0 money POSTs. **Clearing pass: 2 invoice reads**, block cleared. Ledger 1000/200/0 agrees |
| F72P **new** | Typed block on a paid, unrefunded payment | PASS (design consequence, see F72P below) | M10's order (5.00, nothing refunded): `refunded` rewritten to 600 → 409 `RECONCILE_FAILED`, block `{refundIds ["<pid>:refund"]}`. Refund 1.00 → 409 `PROVIDER_DISCREPANCY`, 0 POSTs. **Two clean reconciles → 200 each, 2 invoice reads each, block unchanged (same generation).** Ledger holds only the capture; order 500/0/0; `nextReconcileAt` set. Run 1 shows the sweeper revisiting it with backoff (`reconcileAttempts` 2 by the end) |
| PD | Refund preflight discrepancy (`captured` rewrite) | PASS | Refund 1.00 → 409 `PROVIDER_DISCREPANCY`, no `commandId`. 0 refund POSTs. Block `{refundIds []}` (`captured` > `amount` names no refund). EP3 retry → 409 `PROVIDER_DISCREPANCY`. Clean reconcile cleared it; a real 2.00 refund → 200. Ledger 1000/200/0 agrees |
| B1 **new** | Weaker read keeps an engine-level block | PASS | qg (1.00 refunded): `amount` rewritten to 2000 → 409. **Stored `refundEvidence {"<pid>:refund": {list: {state: succeeded, amountMinor: 100}}}`**, absent from the admin read. Next reconcile with the payment rewritten to `status: paid, refunded: 0` (2 responses: fetchOrder and fetchRefund) → **200, remote refunded 0, block unchanged (same generation)**. The booked refund stays succeeded 100 (order 1000/100). A clean reconcile (2 invoice reads) cleared it. Ledger agrees |
| N9 **new** (N8-1) | Every block-raising reconcile → 409 | PASS (both runs) | 16 block-raising reconciles, **all 409 `RECONCILE_FAILED`**: VCB, EP1, CUB, F72, D1, D4, D5, D6-gen1, D6-B, D6-A (re-planned), B1, D1a, F72P, DT1, DT3-raise, DT3-half. Engine-level and adapter-typed alike, both providers. No 502 |
| VCB **new** | Void retry inside the grace under a block | PASS (run 2; run 1 FAIL, H9-1) | VC1's lost void pending. Block raised on qe (`amount` 1000 on the 5.00 invoice) → 409. **Void retry → 409 `PROVIDER_DISCREPANCY` + the void's commandId.** 0 money POSTs. A clean reconcile (1 invoice read) cleared the block; the void command stayed pending; VC2 sent it once after the grace |
| CUB **new** | Cancel verification under a block | PASS on the first answer; NOTE CUB-RETRY (F9-2) | Unpaid invoice read rewritten to `status: paid` → typed "invoice … is paid but has no settled payment", 409 `RECONCILE_FAILED`, block `{}` (no IDs). Every invoice GET faulted, then cancel: **PUT `/cancel` sent once (200) → 409 `PROVIDER_DISCREPANCY` + commandId.** Journal: 1 pending cancel. **Retry inside the grace → 409 `CANCEL_OUTCOME_UNKNOWN` + the same commandId** "A dispatch of this command may still be in flight" (both runs). The block was still standing: the cancel webhook's clean read came only after the fault rules were cleared. Moyasar shows the invoice canceled |
| CUB2 **new** | Block cleared, cancel settles | PASS | The SW sweep had already cleared the block and completed the cancel. Retry → 200 `canceled`; PUT sent once in total; one canceled callback |
| TI1 | Tap incomplete read | PASS | As round 8, plus **stored `incompleteRead {generation 3ecfb29c…, unexplainedRefundedMinor 0}`** and `nextReconcileAt` set. The charge's embedded entries explained all 250 |
| DT1 (F8-1) | Tap block names the refunds | PASS | One refund rewritten 1.00 → 3.00 in the charge (1) and the list (6). Reconcile → **409 `RECONCILE_FAILED`** "tap: charge chg_… refunds exceed the captured amount" (was 502). **Block `refundIds` = all 5 refunds of the charge, including the rewritten one.** Refund 0.10 → 409 `PROVIDER_DISCREPANCY`, 0 POSTs |
| DT2 (F8-1) | Tap block cleared by the refunds' own reads | PASS | Clean reconcile: **1 `GET /v2/charges/:id`, 1 `POST /v2/refunds/list`, and `GET /v2/refunds/:id` for the target plus the 4 others** → 200, block cleared, `remote.incomplete` null. Ledger 300/250/0 = Tap (5 × REFUNDED) = callbacks |
| DT3 **new** | Only the refund's own GET still disagrees | **FAIL (F9-1)** both runs | DT1-style raise → 409. Then the charge and list read clean, but `GET /v2/refunds/<target>` said 3.00 (1 response rewritten). Reconcile → **409 `RECONCILE_FAILED`** "gcc-payments: refunds would exceed the money captured…", and **the block stayed** (a new generation), as required. **But the next fully clean reconcile → 200 and the block still stands.** Stored `refundEvidence[target] = {detail: {succeeded, 300}, list: {succeeded, 100}}`. The clean pass read the target on its own (`GET /v2/refunds/:id`: 100). Booked entry: succeeded 100 |
| TI3 **new** | Incomplete-read scheduling | PASS (run 2; run 1 FAIL, ordering) | (a) Refund list faulted → reconcile 200, `remote.incomplete`, marker `46038de0…`, `nextReconcileAt` = now (it was null before). (b) **Clean sweep: checked 1, changed 1, marker null, `nextReconcileAt` null.** (c) Faulted again → marker `2fd15ddf…`, due now. Faulted sweep: checked 1, changed 0, **`reconcileAttempts` 1, `nextReconcileAt` +5 min** (18:27:46), marker kept. (d) Clean admin reconcile → marker null, `nextReconcileAt` null. Order unchanged (300/250/0) |
| SW, SWB | Sweeps | PASS | SW `{"checked":4,"changed":3,"failed":[qh "…2000 minor captured…"],"commands":{"settled":3,"unresolved":1},"unproven":0}`. SWB: 0 refund POSTs for qh, its command stayed pending, the block stood (new generation) |
| SWU | Sweeper counts | PASS | Run 2: 8 sweeps. `unproven` `[0,0,0,0,0,0,0,0]`. Commands (settled/unresolved) `["0/0","0/0","0/0","3/1","1/0","0/0","0/0","0/0"]`. checked/changed `["0/0","3/1","0/0","4/3","5/1","1/1","1/0","5/1"]`; the 1/1 and 1/0 sweeps are TI3 (b) and (c). Run 1: commands `[…,"3/2","1/1",…,"0/1"]`, where the extra unresolved is qe's void (H9-1) |
| X4 | No discovery warnings | PASS | 0 discovery lines. 7 partial-list warnings excluded, all within 60 s after an injected refund-list fault (TI1, TI2, TI3) |
| LGR **new** | No merchant order reference in any engine log line | PASS (both runs) | Run 2: 121 engine log lines (58 Moyasar-named, 30 Tap-named). 0 contain any of 22 order references; 0 contain either of the 2 merchantRefundIds in the journals. LGM (`moyasar:` lines): 35 lines, 0 of 31 references |
| X8 | Tap 429 during webhooks | PASS (run 1), NOTE (run 2) | Run 1: one Tap refund webhook → 503 `PROVIDER_RATE_LIMITED` "The provider is throttling requests; try again shortly", warn line, no 500. Run 2: 13 × 200 |
| C2 | Error lines | PASS (review) | Run 2: 2 error lines, "reconcilePending could not re-read 1 of 4 orders" (SW's injected qh read) and "… 1 of 5 orders" (TP2's injected charge faults). Injected discrepancies now log at warn ("the reconcile met provider money that does not add up"), not error, so N7-1 is resolved |

Blocks seen (run 2, `results.json` → `round9.blocksSeen`):
- **Adapter-typed blocks now name their refunds:**
  - Moyasar D1a, F72 and F72P: `["<pid>:refund"]`;
  - Tap DT1 and DT3-raise: all 5 refunds of the charge;
  - typed errors that name nothing (PD's `captured` rewrite, CUB's paid invoice with no payment): `[]`.
- **Engine-level blocks carry `refundEvidence`:**
  - D4, D5, D6 and B1: `{list: succeeded 100}`;
  - DT3-half: `detail` + `list` for every refund, with the target at `detail` 300.
- Typed blocks carry none.

### Ledger and totals mismatches

**None** in either run. Every `ledgerAgree` call agreed on all sides: the order's totals and
refundable amount, the provider API, the money callbacks and their `totals`. No total went backwards
(X9). No block, weaker read or incomplete read moved booked money. B1's refund stayed succeeded
when a read showed it absent. DT3's permanent block left the order at 300/250/0, and F72P's left it
at 500/0/0.

## Round 9 findings

The round-9 changes held against the real sandboxes:
- typed adapter discrepancies name their refunds (Moyasar `<paymentId>:refund`; Tap the charge's
  refunds), and clearing needs each refund's own read (D1a, F72: 2 invoice reads; DT2: `GET
  /v2/refunds/:id`);
- every reconcile that records a block answers 409 `RECONCILE_FAILED` (N9: 16 of 16);
- a block keeps each refund's money, and a weaker read does not clear it (B1);
- an incomplete read keeps the order scheduled, the sweeper revisits it and backs off 5 minutes,
  and a complete pass clears the marker (TI3);
- a void retried inside the grace under a block answers `PROVIDER_DISCREPANCY` with its commandId
  (VCB), and so does a cancel's first verification failure (CUB);
- no engine log line names a merchant order reference (LGR).

**F9-1 (engine, Tap): a block whose stored evidence is the impossible amount can never be cleared
by a consistent read.**
- **Repro (DT3, both runs).** Tap charge `chg_TS04A5020261816Dr450312003` (run 2): captured 300,
  five refunds of 100, 50, 50, 25 and 25, all REFUNDED.
  1. Raise a block (DT1-style): `POST /e2e/fault` rewrites refund `re_TS07A4720261817h4TH0312518`
     to `amount: 3` in `GET /v2/charges/:id`, `POST /v2/refunds/list` and `GET /v2/refunds/:id`.
     `POST /api/auth/gcc-payments/admin/orders/<chg>/reconcile` → 409 `RECONCILE_FAILED`.
  2. Clear the faults, then rewrite only `GET /v2/refunds/re_TS07A…` to `amount: 3` and reconcile
     again. The charge and list read clean, fetchRefund reads 300. Response: **409**
     `{"code":"RECONCILE_FAILED","message":"Provider reconcile failed: gcc-payments: refunds would exceed the money captured on order As2W4S6x…"}`.
  3. Clear the faults and reconcile with nothing rewritten. Response: **200** `{"synced":true,…}`,
     and the block still stands.
- **Stored row after step 3** (`appliedOperations.discrepancy`):
  `{"reason":"gcc-payments: refunds would exceed the money captured on order As2W4S6x…","generation":"9b0dd4b0-…","refundIds":[all 5],"refundEvidence":{"re_TS07A4720261817h4TH0312518":{"detail":{"state":"succeeded","amountMinor":300},"list":{"state":"succeeded","amountMinor":100}}, …the other four: detail = list = their real amounts}}`.
  The ledger entry `tap:refunded:re_TS07A…` is succeeded 100. Order 300/250/0. `nextReconcileAt` set.
- **Why it can never clear.** `accountsFor` (`src/payments/plugins/discrepancy.ts:183–199`) covers a
  retained `detail` success only with a success of at least its amount: "a kept success is covered
  only by a success of at least its amount". The clean `GET /v2/refunds/:id` reads 100, which is less
  than the retained 300, so it does not cover. But a read of 300 would put the refunds at 450 on a
  300 capture, and the same engine-level check would reject it and raise again. Every consistent read
  answers 100. So no read can satisfy `coversDiscrepancy`. Refunds and voids on this charge are
  refused for good, there is no operator exit, and the sweeper re-reads it with backoff up to 6 h.
- **How it differs from what the design accepts.** The design accepts a permanent block for a refund
  that reads 404 for good, and for "a success the refund's own record reported" that a later read
  calls failed. Here the provider's own record returned to its real, consistent value. The block
  holds an amount that was itself the inconsistency: refunds above the capture.
- **Money effect:** none (nothing booked or released). Availability effect: the order is stuck.
- **Suspects:**
  - `src/payments/plugins/reconcile.ts:296–311` and `:372`. On an engine-level rejection, the
    pass's evidence keeps each refund's `detail` money from the rejected observation, including the
    amount that made it impossible.
  - `discrepancy.ts:183–199`. "Money never regresses" also applies to that amount.
- **Possible fixes** (for whoever owns `src/`):
  - don't retain a refund's money from an observation whose own totals exceeded the capture, or cap
    the retained amount at what the capture leaves for that refund;
  - or let a complete pass whose every refund read agrees with the list, and whose totals fit the
    capture, cover a retained success larger than any amount the capture allows.

**F9-2 (engine, error precedence): a cancel retried inside the grace under a block answers
`CANCEL_OUTCOME_UNKNOWN`, while its first answer was `PROVIDER_DISCREPANCY`.**
- **Repro (CUB, both runs).** Unpaid Moyasar invoice `e78aa7a5-…` (run 2).
  1. Rewrite its `GET /v1/invoices/:id` to `status: "paid"` and call `POST …/admin/orders/<inv>/reconcile`
     → 409 `RECONCILE_FAILED`. Block stored, with no IDs.
  2. Fault every `GET /v1/invoices/<inv>` (drop-request), then `POST …/cancel {"reason":"e2e cancel under a block"}`
     → **409** `{"code":"PROVIDER_DISCREPANCY","commandId":"9b111987-…"}`. The PUT `/cancel` went
     out once (200).
  3. Repeat the same call at once → **409** `{"code":"CANCEL_OUTCOME_UNKNOWN","message":"The provider's cancel outcome is not known yet; … (A dispatch of this command may still be in flight; retry shortly)","commandId":"9b111987-…"}`.
- **Stored row between 2 and 3:** `discrepancy {reason "moyasar: invoice … is paid but has no settled payment", generation 29e65020…}`
  and the journal's one pending cancel. The cancel webhook's clean read came only after the faults
  were cleared, after step 3.
- **Why.** The design says: "A command a block keeps unresolved answers 409 `PROVIDER_DISCREPANCY`
  with its `commandId`, whatever else also keeps it open (… a void or cancel whose verifying read
  lags …)". The void path does this (VCB). For a cancel, the guarded claim checks the block only for
  refunds and voids (`src/payments/plugins/money-command.ts:336–338`), so the in-flight grace
  (`:344`) answers first. The admin path then maps "busy" to `CANCEL_OUTCOME_UNKNOWN`.
- **Money effect:** none. The same commandId is returned and the next read settles the cancel (CUB2).
- **Fix:** either check `standingDiscrepancy` for a pending cancel before `dispatchMayBeActive`, or
  state in the design that a cancel retry inside the grace answers `CANCEL_OUTCOME_UNKNOWN`.

**F72P (design consequence, Moyasar): a typed block on a paid, unrefunded payment never clears.**
- The adapter now names `<paymentId>:refund` whenever a rejected payment reports `refunded > 0`.
- On a paid card payment with nothing refunded, Moyasar's `fetchRefund` answers `unknown` with 0
  (`providers/moyasar/index.ts:836–879`: "a refund that timed out can still land"), and "a read of
  `unknown` or `pending` with no money covers nothing".
- Two clean reconciles (F72P) and the sweeper's later passes (run 1: `reconcileAttempts` 2, due
  10 min later) left the block standing. Refunds and voids on that order are refused until Moyasar
  reports a refund or a void, or until support steps in ("A block that persists" in the README).
- This matches the design's "a refund the provider no longer acknowledges keeps the block". But on
  Moyasar it means **one bad read that shows a refunded amount on an unrefunded payment blocks the
  order for good**, because a paid payment with nothing refunded can never prove the refund absent.
- The harness avoided it only by changing PD's rewrite from `refunded` to `captured`. Worth a
  sentence in the Moyasar provider doc, or a rule that a settled `paid` payment with `refunded: 0`
  covers a required refund that had no retained money (the typed case).

**N9-1. Observation: injected discrepancies no longer log at error.** Round 8 logged each injected
discrepancy as a warn and an error line (N7-1). Round 9 logs two warn lines ("refunds and voids are
blocked…" and "the reconcile met provider money that does not add up…"), and the only error lines
are the sweeper's "could not re-read 1 of N orders" for injected read faults.

**N9-2. Observation: VD's warn text now says whether a read is still scheduled.** It reads "…the
follow-up read failed and no further read is scheduled (the order has no open money work)…". The
text depends on the order: `admin.ts:1091` picks "the order stays scheduled for another read" when
work is open. For a fully voided order this is the expected branch. VD passed.

## Round 9: not covered

- **A void whose verifying read fails while a block stands.** A block refuses every new void and every
  void re-send claim, so a void's post-send read can fail under a block only if the block is raised
  between the void POST and its read. The harness cannot time a raise into that window. VCB covers
  the in-grace retry instead, and CUB covers the cancel case.
- **`resolve-refund`'s new paths** (a downward correction to exactly the recorded success; a
  repeat after newer money). Both need a `finalSettled` refund, so first a partial success. Moyasar
  refunds are all-or-nothing, and Tap's settled in full. D3 re-ran unchanged.
- **Refund settlement conflicts → 409 `PROVIDER_DISCREPANCY` with commandId.** They need a command
  reply or lookup whose settlement contradicts the ledger. No scenario produced one without
  inventing a reply shape `rewrite-response` cannot make (it only merges fields into objects by ID).
- **Tap refund state disagreements settled by the refund's own GET or marked `incomplete`.** They
  need an embedded entry and a listed copy that disagree on state at the same amount. All five
  sandbox refunds were REFUNDED in both copies, and the harness has one rewrite per request: a
  charge rewrite and a list rewrite on different URLs were possible but not scripted this round.
- **Tap `PENDING` charge status, STC Pay refused as a default source, scrubbed validation errors.**
  The hosted charges here start `INITIATED`. The harness runs one Tap configuration (`src_all`),
  and a provider-construction refusal is a unit-level check.
- **Moyasar rotation to a real deadline.** W2 rotated and verified within its 30 s budget. A rotation
  that times out needs Moyasar to withhold verification.
- **Unexplained totals counting as spent** (`unexplainedRefundedMinor`). TI1 and TI3's incomplete
  snapshots listed every refund in the charge's embedded entries, so the unexplained amount was 0.
  Producing a non-zero one needs a charge whose `refunded` total exceeds its embedded entries.
- **Unchanged from round 8:** BenefitPay BHD-only; `<paymentId>:status-void`; voided callbacks with
  `:<n>`; `closed` precedence; multi-page listings; Tap replay source checks; the Tap operator-only
  path after 24 h; 503 `WEBHOOK_PROCESSING`; an unpaid `closed` order on return.

## Round 8 runs

Build: the frozen snapshot `/private/tmp/gcc-r12-snapshot/dist` (prebuilt, 2,436 tests passing),
copied with `rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r12-snapshot/dist .dist-snapshot`
(`diff -rq` clean). Nothing was built in the live repo, and `src/`, `tests/` and `docs/` were not
touched. Tunnel: **Pinggy** (`--tunnel pinggy`), one tunnel for the whole run (about 15 of its 60
minutes). Browser session `e2e-r8`. Pacing as in round 7 run 3: 900 ms between engine requests, 900 ms
between runner requests, 12 s between paid-order setups.

| Run | Scope | Time (UTC) | Result |
|---|---|---|---|
| `run-2026-12-03T16-59-17-690Z` | Moyasar + Tap | 16:59–17:14 | **127 PASS, 1 FAIL (X4), 3 NOTE (M9, TAPREF, X8)**. Moyasar: 136 engine requests, **0 × 429**. Tap: 51 × 200, 10 × 400 (1249/1251 empty lists), 9 × 429 (TL's admin reconcile backed off 8 + 16 + 32 s, then passed). |

Per phase: Moyasar 88 PASS, 1 NOTE (M9); Tap 28 PASS; run-wide checks 11 PASS, 1 FAIL (X4), 2 NOTE
(TAPREF, X8).

**Round-8 verdict: every scenario passed, and no engine money bug was found.**
- X4 failed only because it counted the partial-list warnings that TI1/TI2 cause on purpose (H8-1).
  With the fixed filter, re-run offline on this run's `logs.jsonl`: 4 discovery lines, all 4 within
  the injected refund-list faults, 0 left, so PASS. Tap was not re-run for a log-filter change.
- 0 ledger and 0 totals mismatches:
  - L1 over 14 orders (12 Moyasar, 2 Tap), LGT over 21 orders and 60 callbacks, X9 over 11 orders;
  - every per-scenario `ledgerAgree`: M6.1, M7.2c, M10c, RC3, VC2, MR1 (×3), VD, D2, D6, D1a, PD, T3b,
    TL, TP2, DT2 and T7b.

Moyasar webhooks on the account: **0 before the run** (M0.1). The run created 2 (the setup and the
rotation's replacement); the rotation deleted the first and C1 deleted the second. **0 after** (C1:
`listWebhooks` returns 0).

### Harness changes made in this round

- **`server.mjs`:** a fourth fault mode, `delay-response` with `delayMs`. The request is sent at once,
  the hit is recorded when it leaves, and the real answer reaches the engine `delayMs` later (D6).
  The fault hook already wraps every provider fetch, so Tap requests (`POST /v2/refunds/list`,
  `GET /v2/charges/:id`, `GET /v2/refunds/:id`) can be faulted and rewritten like Moyasar's. TI1, TI2
  and DT1 needed no hook change.
- **`run.mjs`:** session `e2e-r8`. The header comment gains a "Round 8" paragraph. `results.json`
  carries a `round8` block: every block seen, D4's read count, and the ledger and totals mismatches.
  - Changed expectations:
    - **VC1:** the retry inside the grace → `VOID_OUTCOME_UNKNOWN` + commandId (was `MONEY_COMMAND_CONFLICT`).
    - **D1:** requires `generation`.
    - **D3:** requires 400 `INVALID_AMOUNT` for 0.00, on a settled and on an unknown refund (F7-1).
      NOTE D3-400 is removed.
    - **D1a:** requires a block with a generation (F7-2) and records the refund and void answers.
    - **T6b:** requires `providerPaymentId` null on the declined charge.
    - **TAPREF:** text updated; Tap now declares `refundsCarryRequestKey`.
  - New steps: Q0h, EP1, CU0–CU2, SWB, EP2, F72, PD (with EP3), D4, D5, D6, TI1, DT1, TI2, DT2.
  - **SW** keeps Q0h's reads inconsistent during the sweep (a rewrite on Q0h only), so SWB can check
    the sweeper under a standing block.

**H8-1 (harness, fixed after the run): X4 counted injected discovery warnings.** TI1 and TI2 fail
`POST /v2/refunds/list` on purpose. The adapter then logs "tap: refund discovery for chg_… reads only
part of the list: listing refunds failed: … network error" at warn, which is exactly what those steps
test. X4 now ignores such a line when it falls within 60 s after an injected refund-list fault.
Re-evaluated offline on run `16-59-17`: 4 lines, 4 excluded, 0 left.

## Round 8 steps

**new** marks a scenario first run in round 8. Every round-7 scenario without its own row passed
unchanged, with totals checked inside each LG* call: S0–S2, M0.1, M0.2, W1, W2, W3, M1.0–M5.1,
M6–M6.2, P1, M7.1a–M7.3e, ML1, M10a–d, R1, WI1–WI3, Q0a–g, RC1–RC5, RA1–RA3, RS1–RS3, SR1, SR2, F0,
VC2, MR1, RL, VD, M8, T1–T3d, TM, T4a–c, P2, RT, TL, T5, TP1–TP3, T6a, T6c, T7a–c, X1, X2a, X2b, X3,
X5, L1, LGT, X9, LGM, C1.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| VC1 | Lost void, retry in the grace | PASS | First → 409 `VOID_OUTCOME_UNKNOWN` + commandId = the journal's pending void. **Retry inside the grace → 409 `VOID_OUTCOME_UNKNOWN` + the same commandId.** 0 void POSTs sent. A refund meanwhile → 409 `MONEY_COMMAND_CONFLICT` naming the void |
| D1 | Engine-level rejection → block | PASS | Payment `amount` rewritten to 2000 on a 1000 invoice. Reconcile → 409 `RECONCILE_FAILED`. Stored `discrepancy {reason "…reports 2000 minor captured on a 1000 minor order", observedAt, generation 68d6ba68…}`, no `refundIds` (no refund yet). Refund and void → 409 `PROVIDER_DISCREPANCY`. 0 money POSTs |
| D2 | Clean read clears | PASS | Reconcile → 200, `discrepancy` null. A 1.00 refund succeeded. Ledger = Moyasar = callbacks |
| D3 (F7-1) | `resolve-refund` validation | PASS | **0.00 on the settled refund → 400 `INVALID_AMOUNT`** "A final settlement must be more than 0…". **0.00 on an unknown refund → 400 `INVALID_AMOUNT`** (input before state). -1.00 → 400 `VALIDATION_ERROR`. 1.00 (= requested) → 400 `INVALID_AMOUNT`. 0.50 → 409 `MONEY_COMMAND_CONFLICT` "reserves no money". Unknown refund → 404 `REFUND_NOT_FOUND`. USD → 400. Buyer → 403. Order unchanged |
| D4 **new** | Block on a refunded order, cleared | PASS | Rewrite `amount` 2000 on Q0g (1.00 refunded) → 409. Block `{generation 0b69bf3f…, refundIds ["<pid>:refund"]}`. Clean reconcile → 200, `order.discrepancy` null, admin read null. **The clean pass made 2 `GET /v1/invoices/:id`: fetchOrder plus fetchRefund of the required refund**, so the refund was read on its own |
| D5 **new** | Required refund read fails | PASS | Block `{generation b1712f4f…, refundIds ["<pid>:refund"]}`. In the next reconcile, fetchOrder's invoice read was let through (`skip: 1`) and fetchRefund's read was faulted 3× (client retries). Reconcile → 200, warn "moyasar refund <pid>:refund could not be read…". **Block unchanged, same generation**; the admin read shows it. A later clean reconcile (2 invoice reads) cleared it |
| D6 **new** | Concurrent reconciles | PASS | Generation 1: 3106afc2…. Reconcile A: fetchOrder passed, fetchRefund held back 9 s. Meanwhile B read rewritten money → 409 and **raised generation 2** da681a8c… (refundIds ["<pid>:refund"]). A finished → 409 `RECONCILE_FAILED`: its write met generation 2, so it re-planned; its new reads were inconsistent too, and it raised generation 3 43db047e…. **The block A did not plan for was not cleared.** Reads: 2 real + 4 rewritten (B 2, A's re-plan 2). Part 2: two concurrent clean reconciles → 200 / 200, 4 invoice reads, **final block cleared**, admin `discrepancy` null. Ledger agrees (1000/100/0) |
| D1a (F7-2) | Adapter-rejected read, refunded order | PASS | `refunded` rewritten to 1200 on the 10.00 payment (300 really refunded). Reconcile → **502 `RECONCILE_FAILED`** "moyasar: payment amounts are inconsistent". **Block stored** `{generation 2be30b12…, reason "moyasar: payment amounts are inconsistent"}`, **no `refundIds`** (F8-1). Admin read keys: `reason, observedAt, generation, refundIds, voidIds`. Refund → 409 `PROVIDER_DISCREPANCY`; void → 409 `PROVIDER_DISCREPANCY`. Nothing booked (1000/300). A clean reconcile (1 invoice read) cleared it. Ledger agrees |
| F72 **new** (F7-2) | Adapter-rejected read, paid order | PASS | Q0h, paid, nothing refunded: `refunded` 1200 → reconcile 502. Block `{generation 74612c40…}`, no `refundIds`/`voidIds`. **Refund → 409 `PROVIDER_DISCREPANCY` (no commandId); void → 409 `PROVIDER_DISCREPANCY`.** 0 money POSTs. A clean reconcile (1 invoice read) cleared it |
| PD **new** | Refund preflight discrepancy | PASS | Q0h, every invoice read rewritten to `refunded` 1200. Refund 1.00 → **409 `PROVIDER_DISCREPANCY`, no `commandId`** "The provider reported money that does not add up… (moyasar: payment amounts are inconsistent)". 1 invoice read rewritten: the adapter's pre-dispatch read; the engine made none before it. **0 refund POSTs.** Block `{generation 72baf504…}` recorded, no pending command, `pendingRefund` 0, 1 warn line. Clean reconcile → cleared. A real 2.00 refund → 200. Ledger 1000/200/0 = Moyasar = callbacks |
| EP1 **new** | Block inside the in-flight grace | PASS | Lost refund (drop-request) → 409 `REFUND_OUTCOME_UNKNOWN`, commandId 9a57ebf0…. Block raised (reconcile 409, generation 5b98004b…). **Immediate retry inside the grace (inFlight=true) → 409 `PROVIDER_DISCREPANCY` + the same commandId.** Void → 409 `PROVIDER_DISCREPANCY`. 0 money POSTs. Moyasar refunded 0 |
| EP3 **new** | Retry after a preflight block | PASS (in PD) | The immediate retry of PD's refund → 409 `PROVIDER_DISCREPANCY`, no commandId (the first dispatch was refused and released) |
| SWB **new** | Sweeper under a block | PASS | Q0h's reads kept inconsistent during SW. **0 refund POSTs for Q0h; its lost-refund command stayed pending.** The sweep's read raised a new generation (b44955c7…). Sweep `{"checked":4,"changed":3,"failed":[Q0h "…reports 2000 minor captured…"],"commands":{"settled":3,"unresolved":1},"unproven":0}`. SR, RA and RS settled as in round 7 (refund POSTs: SR 1, RA 0, RS 0) |
| EP2 **new** | Clear, then release | PASS | Clean reconcile → 200 (1 invoice read), block cleared. `resolve-command not_applied` → 200 released. Order 1000/0/0. Moyasar refunded 0 |
| CU1 **new** | `CANCEL_OUTCOME_UNKNOWN` | PASS | Unpaid invoice, every invoice GET faulted. PUT `/cancel` sent once (200) → **409 `CANCEL_OUTCOME_UNKNOWN` + commandId** "…the provider read that verifies it failed". **Retry inside the grace → 409 `CANCEL_OUTCOME_UNKNOWN` + the same commandId.** Moyasar invoice really canceled |
| CU2 **new** | Cancel settles | PASS | The SW sweep had already settled the cancel (journal `completed`). The retry → 200 `{status: "canceled"}`. PUT sent once in total; one canceled callback |
| SW + SWU | Sweeps | PASS | `unproven` on every sweep: `[0,0,0,0,0,0]`. Commands per sweep (settled/unresolved): `["0/0","0/0","0/0","3/1","1/0","0/0"]`. The 3/1 sweep is SW (Q0h unresolved under its block); the 1/0 sweep is TP2 |
| TI1 **new** | Tap incomplete read | PASS | `POST /v2/refunds/list` faulted (3 attempts). Admin reconcile → 200, **`remote.incomplete` "listing refunds failed: Tap listRefunds request failed: network error"**, remote refunded 250 (from the embedded entries). The admin `?refresh=true` read carries `remote.incomplete`; **the buyer `?refresh=true` read has `remote` without `incomplete`**. Order unchanged (300/250/0), all 5 succeeded refund entries kept, `pendingRefund` 0, no callback. Warn: "tap reported an incomplete snapshot of <ref>; what it lists is applied, and it answers no discrepancy" |
| DT1 **new** | Tap block | PASS | One 1.00 refund rewritten to 3.00 in `GET /v2/charges/:id` (1 response) and `POST /v2/refunds/list` (6). The refund's own `GET /v2/refunds/:id` was never called. Reconcile → **502 `RECONCILE_FAILED`** "tap: charge chg_… refunds exceed the captured amount". Block `{generation de58d010…}`, **no `refundIds`** (F8-1). Refund 0.10 → 409 `PROVIDER_DISCREPANCY`. 0 refund POSTs. Order unchanged |
| TI2 **new** | Incomplete read under a block | PASS | Refund list faulted → reconcile 200 with `remote.incomplete`. **Block unchanged (same generation).** Order unchanged |
| DT2 **new** | Tap block cleared | PASS | Clean reconcile (1 `GET /v2/charges/:id` + 1 `POST /v2/refunds/list`, no individual refund read) → 200, `remote.incomplete` null, block cleared. Ledger 300/250/0 = Tap (5 × REFUNDED) = callbacks |
| T6b | Declined Tap charge | PASS | Order `declined`, **`providerPaymentId` null**, failureReason "Declined, Authentication Failed (516)". One declined callback |
| X4 | No discovery warnings | FAIL, then PASS offline | 4 "reads only part of the list" warnings, all from TI1/TI2's injected faults (H8-1) |
| LGW | Unknown outcomes at warn | PASS | 14 warn lines, now including "the cancel outcome is unknown…" (CU1). 0 error lines for them |
| TAPREF | Reference-only bindings | NOTE | None, as expected: Tap declares `refundsCarryRequestKey`, and every Tap refund carried its key |
| X8 | Tap 429 during webhooks | NOTE | 13 Tap webhook responses, all 200 |
| M9 | Underpayment | NOTE | As in every round: Moyasar refuses an amount other than the invoice amount |
| C1 | Cleanup | PASS | Before 0, created 2, 1 left before cleanup, 1 deleted, `listWebhooks` → 0 |
| C2 | Error lines | PASS (review) | 12 error lines. All but one are "reconcile failed: …" for the injected inconsistent reads (D1, D4–D6, D1a, F72, EP1, DT1). The other is "reconcilePending could not re-read 1 of 4 orders" (SW's injected Q0h read). N7-1 unchanged |

Blocks seen (`results.json` → `round8.blocksSeen`):
- Engine-level rejections name the refunds in the snapshot. D4, D5 and D6 stored
  `refundIds ["<pid>:refund"]`. D1 and EP1 stored none because the order had no refund.
- Every adapter-typed rejection stored neither `refundIds` nor `voidIds`: D1a, F72 and PD on Moyasar,
  DT1 on Tap.

### Ledger and totals mismatches

**None.** Every `ledgerAgree` call agreed on all sides: the order's captured, refunded and voided
totals and refundable amount, the provider API, the money callbacks and the callbacks' `totals`. No
total went backwards (X9). No block or incomplete read moved booked money: every block scenario left
the order's balances exactly as they were.

## Round 8 findings

No engine money bug was found. Each round-8 change behaved as specified against the real sandboxes:
- blocks carry `generation`, and only a pass planned against that generation clears them (D4, D6);
- a required refund whose own read fails keeps the block (D5);
- an incomplete Tap snapshot is applied, never clears a block, and shows on admin reads only (TI1, TI2);
- typed adapter discrepancies raise blocks on Moyasar (D1a, F72) and Tap (DT1);
- the refund preflight's discrepancy answers 409 `PROVIDER_DISCREPANCY` without a commandId and sends
  nothing (PD);
- a standing block answers `PROVIDER_DISCREPANCY` inside the in-flight grace (EP1), and the sweeper's
  re-send claim is refused under it (SWB);
- `resolve-refund` validates input first (D3);
- void and cancel retries inside the grace answer their unknown-outcome code (VC1, CU1);
- a declined Tap charge carries no `providerPaymentId` (T6b).

**F8-1 (design gap, no money effect seen): a block raised by a typed discrepancy thrown inside
`fetchOrder` names no `refundIds`, so the next complete snapshot clears it without any individual
refund read.**
- **D1a (Moyasar, refunded order).** The read was rewritten to `refunded` 1200.
  - Request: `POST /api/auth/gcc-payments/admin/orders/<invoiceId>/reconcile`.
  - Response: **502** `{"code":"RECONCILE_FAILED","message":"…moyasar: payment amounts are inconsistent"}`.
  - Stored row: `appliedOperations.discrepancy = {"reason":"moyasar: payment amounts are inconsistent","observedAt":"2026-12-03T17:06:56.913Z","generation":"2be30b12-…"}`,
    with no `refundIds`. Yet the ledger holds `moyasar:refunded:<pid>:refund` (300), and the rejected
    read was about that refund.
  - The clean reconcile that cleared it made **1** invoice read. D4's engine-level block needed 2.
- **DT1/DT2 (Tap).** The rewritten refund made `fromTapCharge` throw "refunds exceed the captured
  amount". The stored block was `{reason, observedAt, generation de58d010…}`, with no `refundIds`.
  DT2 cleared it with one `GET /v2/charges/:id` and one `POST /v2/refunds/list`, and **no
  `GET /v2/refunds/:id`**.
- **Why it matters.** The design covers a refund only "by its own successful read", because "a list
  may lag in membership, state or amount", and says "only an individual read that answers clears it".
  A block raised inside `fetchOrder` requires nothing. So on Tap, a lagging list that drops the
  offending refund without failing (and so without `incomplete`) would clear the block. The design
  text ("the native IDs the rejected observation needs explained") does not cover a rejection that
  produced no snapshot.
- **Suspect:** `src/payments/plugins/reconcile.ts:259`, which calls `recordDiscrepancy(ctx, where, error)`
  with no evidence when `fetchOrder` throws. The same holds for `admin.ts:675` (`readAfter`) and
  `refund-command.ts:550`.
- **Possible fixes:**
  - carry the offending IDs on the adapter's `PaymentProviderError` (Tap's `discrepancyError` already
    receives the charge);
  - fall back to every refund the ledger already books with live money as evidence;
  - or document that adapter-typed blocks clear on the next complete snapshot.

**N8-1. Observation: the admin reconcile answers a discrepancy with two status codes.** An
engine-level rejection answers 409 `RECONCILE_FAILED` (D1, D4–D6, EP1). An adapter-typed one answers
502 `RECONCILE_FAILED` (D1a, F72, DT1). Both store the same kind of block, and refund and void answer
409 `PROVIDER_DISCREPANCY` either way. But a client that treats 502 as an outage may keep retrying a
read that retries cannot fix.

**N8-2. Observation: a refused first dispatch leaves no journal record.** After PD the journal held no
entry for the refused reference (the command was released and dropped). RC3's operator release, by
contrast, keeps a `released` record. The 409 carries no commandId either, so the only traces are the
warn line and the block. This matches the design ("a refused first dispatch released its command").

**N8-3. Observation: the next sweep settled a cancel whose verifying read had failed.** CU1 left a
pending cancel. SW settled it (journal `completed`), and CU2's retry answered 200 from the order state
without a second PUT.

**N7-1 unchanged:** each injected discrepancy logs one warn line ("refunds and voids are blocked…")
and one error line ("reconcile failed: …"). This run has 12 error lines, all expected.

## Round 8: not covered

- **A successful `resolve-refund`** (`releasedAmountMinor`, `pendingReleaseAmountMinor`,
  `refund: "corrected"` with `previousSettledAmountMinor`). It needs a refund that succeeded for less
  than it asked (`openRefunds` non-empty). Moyasar refunds are all-or-nothing, and Tap's settled in full.
- **A required refund that later reads 404.** Moyasar's `fetchRefund` re-reads the invoice (a Moyasar
  refund has no object of its own), and a Tap refund cannot be made to disappear. A rewrite cannot
  turn a 200 into a 404: `rewrite-response` only merges fields.
- **Tap incomplete reads from a failed continuation, a page cap or a withheld entry.** The charge has 5
  refunds, so its list is one page. Only the first-page failure was produced (TI1, TI2).
- **BenefitPay BHD-only.** `src_benefitpay` is reachable only through a provider-level
  `defaultSourceId`. The harness runs one Tap configuration (`src_all`), and nothing on the shared
  sandbox is set up for BHD charges.
- **Moyasar: an empty refund key, a `captured` amount on a status that precludes capture, a detail read
  without `payments`, and a 404 or empty-body webhook delete.**
  - The engine always sends a refund key.
  - The two read shapes could be faked with rewrites, but neither was scripted this round, and the
    harness cannot delete a key (`set` only merges).
  - The webhook deletes need two overlapping rotations.
- **`VOID_OUTCOME_UNKNOWN` on a lagging post-send read, and a void whose verifying read raises a
  block.** VD still records the void from its reply when the follow-up read fails. A lagging read
  would need Moyasar to answer the void without the voided status.
- **Unchanged from round 7:**
  - `<paymentId>:status-void`;
  - voided callbacks with `:<n>` or a negative change;
  - `closed` precedence;
  - rotation timeouts and multi-page listings;
  - `resolve-command` correcting a provisional match (none can occur now that Tap's refunds carry keys);
  - Tap replay source checks;
  - Tap 503 during webhooks (X8);
  - an unpaid `closed` order on return, and a later `expiresAt`;
  - a Moyasar recovery read with another source;
  - the Tap operator-only path after 24 h;
  - 503 `WEBHOOK_PROCESSING`.

## Round 7 runs

Build: the frozen snapshot `/private/tmp/gcc-e2e-r7-snapshot/dist` (prebuilt, 2309 tests passing),
copied with `rm -rf .dist-snapshot && cp -R /private/tmp/gcc-e2e-r7-snapshot/dist .dist-snapshot`
(`diff -rq` clean). Nothing was built in the live repo, and `src/`, `tests/` and `docs/` were not
touched. Tunnel: **Pinggy** (`--tunnel pinggy`) for all three runs, each on a fresh tunnel well inside
the 60-minute limit. Browser session `e2e-r7`.

| Run | Scope | Time (UTC) | Result |
|---|---|---|---|
| `run-2026-12-03T15-29-03-886Z` | Moyasar + Tap | 15:29–15:39 | **96 PASS, 10 FAIL, 2 NOTE (TAPREF, X8)**. Every Tap scenario passed. Moyasar answered 429 to the engine 8 times in 15:29–15:30 (H7-1): ML1, M9, M10a, RS1 and then VC1, F0 and SW failed because of it. VD, D3 and W3 failed on harness defects (H7-2, H7-3, H7-4). |
| `run-2026-12-03T15-39-20-037Z` | Moyasar only, engine paced at 700 ms | 15:39–15:42 | **65 PASS, 7 FAIL, 4 NOTE**. The runner's own 3DS and payment traffic still pushed the account over its limit (10 × 429): Q0b–Q0f failed. M8 and W3 failed on one delivery the engine answered 503 `PROVIDER_RATE_LIMITED`, which Moyasar redelivered 71 s later and the engine took with 200 (correct behaviour; H7-5). D1, D2, D3, D1a, W1, W2, RC1–RC3 passed. |
| `run-2026-12-03T15-43-28-757Z` | Moyasar only, engine and runner paced, setups 12 s apart | 15:43–15:50 | **88 PASS, 0 FAIL, 4 NOTE (M9, D3-400, TAPREF, X8)**. 0 × 429. |

**Round-7 verdict: every scenario passed, and no engine money bug was found.** 0 ledger mismatches
and 0 totals mismatches in every run: 11 per-scenario `ledgerAgree` calls in run 3, 12 in run 1
(4 of them Tap: T3b, TL, TP2, T7b) and 6 in run 2, plus L1 over 12 orders (run 1) and 11 orders (run 3), and LGT over every order of each run. Two
documentation-level findings (F7-1, F7-2) and some observations are below.

Combined, counting each scenario once by its best result: **every scenario PASS; NOTEs M9 (as in
every round), D3-400, TAPREF and X8 (no Tap throttling during webhooks this round)**. Moyasar's
version of X8 happened naturally in run 2 (XM8, H7-5).

Moyasar webhooks on the account: **0 before the round**; each run created 2 (the first setup and the
rotation's replacement), the rotation deleted the first, C1 deleted the second. **0 after the round**
(checked again after run 3).

### Harness changes made in this round

- **`server.mjs`:**
  - Fault rules take `skip` (let the first N matching requests through) and a new mode
    `rewrite-response` with `rewrite: { matchId, set }`: the request is sent, and the engine receives
    the provider's real JSON with `set` merged into every object whose `id` is `matchId`. Nothing
    changes at the provider. D1 and D1a use it to produce inconsistent reads.
  - Real Moyasar requests are spaced `MOYASAR_MIN_GAP_MS` apart (default 900 ms). Pacing only delays
    a request; it never changes or retries one.
- **`run.mjs`:**
  - Session `e2e-r7`. Header comment gains a "Round 7" paragraph.
  - **Totals.** `ledgerAgree` now also runs `totalsCheck`. Callbacks owed by one write carry the same
    totals and run in order, so each run of consecutive callbacks with identical totals counts as one
    write. After its money deltas (`captured`, `refunded` and the signed `voided`) the running sums
    must equal its totals, and the last callback must equal the final order. Problems go into
    `ledgerMismatches` and `totalsMismatches`. **LGT** runs it on every order; **X9** checks that
    totals never go backwards (a void total may fall only when a refund rises in the same callback).
  - The admin order helper requires `openRefunds` and `discrepancy` on every admin read.
  - **New steps:**
    - **W1:** M0.3 renamed. The second `ensureWebhook` must delete nothing, and either reuse the first
      webhook or report it in `retained`; the step records which.
    - **W2:** `ensureWebhook({ url, recreate: true, verificationTimeoutMs: 30000 })` with the same secret.
    - **W3:** every Moyasar delivery after W2 → 200.
    - **VD:** void with the follow-up invoice read faulted.
    - **D1, D1a, D2, D3:** discrepancy block, its clearing, and `resolve-refund` validation.
    - **RC5:** `refundIds[]` validation.
    - **SWU:** `unproven` on every sweep.
    - **LGM:** `moyasar:` log lines carry no merchant reference.
    - **XM8:** Moyasar throttling during webhook processing.
    - **TAPREF:** NOTE listing reference-only refund bindings.
  - The round-6 inbox steps W1–W3 are renamed **WI1–WI3**.
  - M7.2c also checks the voided callback: ID `moyasar:voided:<paymentId>%3Avoid`, `event.amountMinor`
    500, `totals` 500/0/500, and the ledger's `announcedVoid {total: 500, count: 1}`.
  - X1 compares the sum of voided callbacks with `voidedAmountMinor` (a void total can change more
    than once) and keys voided callbacks by callback ID.
  - TL lists each refund callback's delta and `totals.refundedAmountMinor`.
  - **C1** deletes every webhook on this run's tunnel host and every ID the run created, because a
    routine `ensureWebhook` no longer removes duplicates.
  - The runner's own Moyasar requests are spaced `MOYASAR_RUNNER_GAP_MS` apart (default 900 ms), its
    Moyasar reads back off on 429, and the seven paid-order setups pause `MOYASAR_SETUP_PAUSE_MS`
    (12 s) apart.

**H7-1 (environment): Moyasar's account rate limit.** In run 1 the first two minutes carried 37 and
35 engine requests, plus the runner's own payment creation, 3DS emulation (about six requests per
payment) and reads. Moyasar answered 429 "Too many requests hit the API too quickly" to 8 engine
requests. RS1's refund POST got a 429, so that refund never happened. The SW sweep therefore re-sent
it, which looks like a regression but is the correct outcome. VC1's pre-void read got a 429 too. The
engine handled every 429 correctly:
- checkout → 429 `PROVIDER_RATE_LIMITED`;
- the ML1 replay answered `outcome: "pending"` with no URL, because the invoice could not be verified;
- the webhook answered 503 (H7-5).

Run 3, with both processes paced, saw no 429.

**H7-2 (harness, fixed): VD let the follow-up read through.** VD took its `skip` count from M7.2b's
log. That count was 2, because a concurrent webhook's invoice read fell inside the window. The
adapter's void reads the invoice once before its POST (`loadForMutation`), so `skip` is now fixed
at 1. Run 3: 1 read let through, then 5 follow-up reads faulted.

**H7-3 (harness, fixed): W3's log pattern matched "401" inside UUIDs** (`…-4401-…`, `…-401e-…`).
Only whole-word codes and secret failures count now.

**H7-4 (harness, adjusted): D3 expected 400 for `settledAmount` 0.00 on a settled refund.** The
engine checks the refund before the amount (F7-1). D3 now requires a 4xx and no change, and records
the check order as NOTE D3-400.

**H7-5 (harness, adjusted): one Moyasar delivery answered 503 `PROVIDER_RATE_LIMITED` (run 2).**
`payment_paid` delivery #15 at 15:40:52 hit Moyasar's limit during processing. The engine answered
503, and Moyasar redelivered the same event as #17 at 15:42:03, which got 200. That is the intended
path, so M8 and W3 now accept such a 503 only when a later delivery of the same event got 200, and
**XM8** reports it.

## Round 7 steps

Run 3 for Moyasar and run 1 for Tap, unless marked. **new** marks a scenario first run in round 7.
Every round-6 scenario not in its own row passed unchanged, with totals now checked inside each
LG* call: S0–S2, M0.1–M0.2, M1.0–M5.1, M6.2, P1, M7.1a–M7.3e, M10a–b, M10d, R1, WI1–WI3, Q0a–e,
RC1, SR1, RC4, RA2, RS2, SR2, RA3, RS3, RL, M8, T1–T3d, TM, T4a–b, P2, T5, TP1, TP3, T6a–c, T7a–c,
X2a, X2b, X3, X4.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| M0.2 + W1 **new** | `ensureWebhook` twice | PASS (all 3 runs) | First: `action=created`, `deleted=[]`, `retained=[]`, handshake handled by the engine, verified. Second: **REUSED** (`action=reused`, same ID, `deleted=[]`, `retained=[]`, `verificationResent=false`); 1 webhook for the URL. Neither run deleted anything |
| W2 **new** | Same-secret rotation | PASS (all 3 runs) | `action=recreated`; new webhook verified (1 handshake handled by the engine during the call); `deleted` = exactly the 1 webhook listed before the create; `retained=[]`; `listWebhooks` for the URL: exactly 1, verified |
| W3 **new** | Deliveries after the rotation | PASS (run 3) | 19 original deliveries after W2, all 200: `payment_paid` 10, `payment_refunded` 4, `payment_voided` 3, `payment_failed` 1, `invoice_canceled` 1. No verification failure. The pre-rotation webhook was deleted, so all came through the replacement. Run 2: one 503 later redelivered → 200 (H7-5) |
| M6.1 | Refund webhook + ledger | PASS | Callback `moyasar:refunded:<paymentId>%3Arefund:succeeded`. Order 1000/300, refundable 700 = Moyasar = callbacks. Totals `[captured+statusChange→1000/0/0, refunded+statusChange→1000/300/0]` |
| M7.2c | Void + ledger + totals | PASS | Voided callback `moyasar:voided:<paymentId>%3Avoid`, `event.amountMinor` 500, totals `{captured 500, refunded 0, voided 500}`; ledger `announcedVoid {total: 500, count: 1}`. Order/Moyasar/callbacks agree, refundable 0 |
| M10c | Sweeper capture | PASS | Sweep result `{"checked":3,"changed":1,…,"commands":{"settled":0,"unresolved":0},"unproven":0,…}`; captured callback once; totals 500/0/0 |
| RC2, RA1, RS1 | Uncertain refunds | PASS | As round 6. **Ledger refund entries `[]`** in all three while the command is pending (N6-1 unchanged) |
| VC1 | Void request lost | PASS | 409 `VOID_OUTCOME_UNKNOWN` + `commandId` = the journal's pending void; retry in the grace → 409 `MONEY_COMMAND_CONFLICT`, nothing sent; refund meanwhile → 409 naming the void |
| RC3 | Release, then a new refund | PASS | As round 6; totals `[captured+statusChange→1000/0/0, refunded+statusChange→1000/100/0]` |
| RC5 **new** | `resolve-command` `refundIds[]` validation | PASS (runs 1, 3) | 51 IDs → **400 `VALIDATION_ERROR`** "Too big: expected array to have <=50 items"; `[]` → 400 `VALIDATION_ERROR`; `not_applied` + `refundIds` → 400 "refundIds applies only to outcome \"applied\""; `[<attempt ID>]` → 400 `INVALID_RESOURCE_ID`. The command stayed pending with no hold |
| VC2 | Void after the grace | PASS | 1 void POST in total; voided callback once; ledger `captured` 500 + `voided:<paymentId>:void` 500; totals `voided+statusChange→500/0/500` |
| SW + SWU **new** | Sweep; `unproven` | PASS (run 3) | `{"checked":3,"changed":3,"failed":[],"commands":{"settled":3,"unresolved":0},"unproven":0,"callbacks":{…}}`; refund POSTs SR 1, RA 0, RS 0. **`unproven` on every sweep: run 1 [0, 0, 0] (SW, TP2, T7b), run 3 [0, 0, 0, 0] (M10b, M10c, M10d, SW)** |
| MR1 | Attempts settle on `<paymentId>:refund` | PASS | SR 400, RA 200, RS 300: one succeeded entry each, no attempt entry, totals agree |
| VD **new** | Direct void fact | PASS (run 3) | Void → **200** `{status: "voided", voidId: "<paymentId>:void"}`, no 409. 1 pre-dispatch invoice read let through, then **5 follow-up invoice reads faulted**; 1 void POST (200). Ledger `voided:<paymentId>:void`; journal empty; `commands=[]`. **Warn** "the void of gccp_… is recorded; the follow-up read failed and the order stays scheduled: Moyasar getInvoice request failed: network…"; 0 error lines. Voided callback once (500, totals 500/0/500); ledger = Moyasar = callbacks |
| D1 **new** | Inconsistent read → block | PASS (runs 1–3) | The server rewrote the paid payment's `amount` to 2000 in the invoice read (the invoice stays 1000). Admin reconcile → **409 `RECONCILE_FAILED`** "…reports 2000 minor captured on a 1000 minor order". Stored `discrepancy {reason: "…reports 2000 minor captured on a 1000 minor order", observedAt: ISO}`; admin read shows `discrepancy` (and `openRefunds []`). Refund → **409 `PROVIDER_DISCREPANCY`** "The provider reported money that does not add up; refunds and voids are blocked until a consistent provider re…"; void → **409 `PROVIDER_DISCREPANCY`**. 0 money POSTs; order unchanged 1000/0/0; 1 warn line; Moyasar payment really `paid` 1000 |
| D2 **new** | Clean read clears it | PASS (runs 1–3) | 1.5 s later a clean admin reconcile → 200 `synced`, `order.discrepancy=null`; admin read `discrepancy=null`; no `discrepancy` key in the ledger. A 1.00 refund then succeeded (`<paymentId>:refund`); ledger = Moyasar = callbacks, totals `refunded+statusChange→1000/100/0` |
| D3 **new** | `resolve-refund` validation | PASS + NOTE D3-400 (runs 2, 3) | Buyer → 403. Unknown `<uuid>:refund` → **404 `REFUND_NOT_FOUND`** (with 0.00 as well); unknown `re_…` → 404. `USD` → 400 `CURRENCY_NOT_SUPPORTED_BY_PROVIDER`. `-1.00` → 400 `VALIDATION_ERROR` (the schema wants a canonical decimal). **0.00 on the settled refund → 409 `MONEY_COMMAND_CONFLICT`** "Refund <paymentId>:refund reserves no money; nothing is left to resolve"; 0.50 and 1.00 → the same 409. Order unchanged; `openRefunds []`. 400 `INVALID_AMOUNT` not reachable (F7-1) |
| D1a **new** | Refund-amount rewrite the adapter rejects | PASS (runs 1–3) | The server rewrote `refunded` to 1200 on the 10.00 payment (300 really refunded). Admin reconcile → **502 `RECONCILE_FAILED`** "moyasar: payment amounts are inconsistent". **No discrepancy block stored** (F7-2); nothing booked (still 1000/300). A clean reconcile → 200, `discrepancy` null; ledger agrees |
| M8 | Every Moyasar delivery verified | PASS (run 3) | 27 deliveries, all 200 |
| XM8 **new** | Moyasar throttling during webhook processing | observed in run 2 (checked offline; the step was added afterwards) | Delivery #15 (`payment_paid`) → 503 `PROVIDER_RATE_LIMITED` "The provider is throttling requests; try again shortly"; Moyasar redelivered the same event as #17 71 s later → 200; one captured callback |
| T3b, T7b | Tap capture, sweeper | PASS (run 1) | Totals `captured+statusChange→300/0/0`; `providerPaymentId` = the charge ID |
| RT | Tap refund answer lost | PASS (run 1) | Recovered inside the adapter by request key → 200 with Tap's `re_…` at once. Tap +1, no duplicate; `reference.idempotent` = the response's `requestKey` |
| T4c, TL | Tap partial refunds, reconcile | PASS (run 1) | 4 × `refund.REFUNDED` processed; refund callbacks (delta→`totals.refundedAmountMinor`) **100→100, 50→150, 50→200, 25→225**, captured 300 on each. Reconcile → 200, no change, no callback. Ledger: one entry per `re_` ID. Order 300/225, refundable 75 = Tap = callbacks |
| TP2 | Tap sweeper re-send | PASS (run 1) | Same key, same `re_…`, Tap +1, one callback. Totals trace `…, refunded→300/225/0, refunded→300/250/0`; order 300/250 = Tap (5 × REFUNDED) = callbacks. Sweep `unproven: 0` |
| X1 | Callbacks once per money event | PASS (runs 1, 3) | Run 1: 50 callbacks, 50 distinct IDs (captured 12, statusChange 23, refunded 11, voided 2, canceled 1, declined 1). Run 3: 42/42. Voided IDs `moyasar:voided:<uuid>%3Avoid` (no `:<n>` suffix: every void total was announced once) |
| L1 | Ledger vs provider vs callbacks | PASS (runs 1, 3) | Run 1: 12 orders (10 Moyasar, 2 Tap); run 3: 11 Moyasar. All agree, totals included; 0 mismatches |
| LGT **new** | Callback totals on every order | PASS (all runs) | Run 1: 19 orders, 50 distinct callbacks, all with totals; 12 that moved money: every write's totals = the running sums of its deltas; last callback = final order. Run 3: 14 orders, 42 callbacks, 11 with money |
| X9 **new** | Totals never go backwards | PASS (all runs) | Run 1: 9 orders with ≥ 2 money events (8 Moyasar: captured→refunded or captured→voided; 1 Tap: captured + 5 refunds), monotonic in every one. Run 3: 9 Moyasar orders |
| LGM **new** | Moyasar logs name no merchant reference | PASS (all runs) | Run 3: 28 `moyasar:` lines, 0 containing any of 27 order references and merchantRefundIds; 15 name an invoice ID ("moyasar: created invoice <uuid>", "moyasar: canceled invoice <uuid>", …) |
| LGW | Unknown outcomes at warn | PASS (all runs) | Run 1: 10 warn lines (Moyasar refund, void, Tap refund); 0 error lines for them |
| TAPREF **new** | Reference-only Tap bindings | NOTE | **None seen.** No ledger refund entry with `request.inferred`, no journal command marked `unproven`, `unproven` 0 on every sweep. Every Tap refund in this run carried the request key (RT, TP2), so the provisional reference-only path never came up |
| X5 | Payload scrub | PASS (runs 1, 3) | Run 1: 28 payloads (20 Moyasar, 8 Tap): 0 url keys, links, tokens, JWTs or 3DS cryptogram keys |
| X8 | Tap 429 during webhooks | NOTE | No Tap throttling during webhook processing (13 Tap webhook responses, all 200). Tap throttled the runner's admin reconcile in TL (backed off 8 + 16 + 32 s) and 9 engine reads in total |
| C1 | Cleanup | PASS (all runs) | Each run: before 0, created 2 (first setup + rotation), 1 left before cleanup (the rotation deleted the first), 1 deleted, `listWebhooks` → 0 |
| C2 | Error log review | PASS | Run 3 error lines: "reconcile failed: …reports 2000 minor captured…" (D1) and "reconcile failed: moyasar: payment amounts are inconsistent" (D1a), both injected. Run 1 also: 2 × "moyasar checkout creation failed: Too many requests…" (H7-1) and "reconcilePending could not re-read 1 of 2 orders" (TP2's injected faults) |

### Ledger and totals mismatches

**None.** Every `ledgerAgree` call agreed on all sides in all three runs: the order's captured,
refunded and voided totals and refundable amount, the provider API, the money callbacks, and now the
callbacks' `totals`. Every write's totals equalled the running sums of its deltas, every order's last
callback equalled its final state, and no total went backwards.

## Round 7 findings

No engine money bug was found. Each round-7 change behaved as specified against the real sandboxes:
- callback `totals` on every callback;
- voided callbacks with the signed change and `announcedVoid`;
- a direct void fact recorded with a warn when the follow-up read fails;
- the discrepancy block: 409 `PROVIDER_DISCREPANCY` for refunds and voids, cleared by a later clean read;
- `openRefunds` and `discrepancy` on admin reads;
- `refundIds[]` validation;
- `unproven` in the sweeper result;
- the safe `ensureWebhook`: a routine setup never deletes, and a rotation deletes only after its
  replacement verifies;
- no merchant references in Moyasar logs.

**F7-1. `resolve-refund` checks the refund before the amount, so 400 `INVALID_AMOUNT` for an amount
≤ 0 is unreachable for a refund that reserves nothing.**
- Request: `POST /api/auth/gcc-payments/admin/orders/<invoiceId>/resolve-refund`
  `{"refundId":"<paymentId>:refund","settledAmount":{"amount":"0.00","currency":"SAR"}}`.
- Response: **409** `{"code":"MONEY_COMMAND_CONFLICT","message":"Refund <paymentId>:refund reserves no money; nothing is left to resolve"}`.
- Stored row (unchanged): status `partially_refunded`, 1000/100/0/0, ledger
  `"moyasar:refunded:<pid>:refund": {"succeeded":{"amountMinor":100},"request":{"key":"gccp-…","reference":"d2-…"},"announced":{"succeeded":100}}`,
  no `finalSettled`.
- An unknown refund with 0.00 answers 404 `REFUND_NOT_FOUND`; `-1.00` fails the schema (400 `VALIDATION_ERROR`).
- Suspect: `src/payments/plugins/refund-command.ts`, `resolveRefundRemainder` (lines 640–664). It
  checks `REFUND_NOT_FOUND`, then `finalSettled`, then "reserves no money" (409), and only then
  `settledMinor <= 0 || >= requested` (400).
- The docstring describes this order, so it may be intended. But it does not match the brief's
  "400 on amount ≤ 0", and the README's "must be more than 0 … (400 INVALID_AMOUNT or 409 …)" reads
  as if the amount comes first.
- No money effect. If input validation should come first, move the `settledMinor <= 0` check (it
  needs no ledger) ahead of the lookup. The `>= requested` check needs the entry and can stay.

**F7-2. A Moyasar read the adapter rejects for inconsistent money sets no discrepancy block.**
- D1a rewrote `refunded` to 1200 on a 10.00 payment. `moyasarPaymentMoney` threw
  `PaymentProviderError("moyasar: payment amounts are inconsistent")` without `discrepancy: true`.
  The admin reconcile answered 502 `RECONCILE_FAILED`, nothing was booked, and **no block was stored**.
- Repro: `POST /e2e/fault {"method":"GET","urlIncludes":"/v1/invoices/<invoiceId>","mode":"rewrite-response","rewrite":{"matchId":"<paymentId>","set":{"refunded":1200}},"times":30}`
  (and the same for `/v1/payments/<paymentId>`), then
  `POST /api/auth/gcc-payments/admin/orders/<invoiceId>/reconcile` → 502.
  `GET /admin/orders/<invoiceId>` → `discrepancy: null`; the ledger has no `discrepancy` key.
- The README draft says the block also applies when "an adapter rejects such a record".
  `docs/payments-design.md` ("Inconsistent money is typed") makes the flag optional, and
  `docs/payments-state-machines.md` enters the block only on a typed error. So this matches the
  design, but not the README's wording.
- Money-safe: nothing is recorded, and the next refund still goes through the normal checks. But an
  operator gets no `PROVIDER_DISCREPANCY` for this case.
- Suspect: `src/payments/providers/moyasar/adapter.ts`, `moyasarPaymentMoney` (lines 149–184:
  "payment amounts are inconsistent", "contradicts its refunded amount", "refunded more than it
  captured"), via `providerError`, which never passes `{ discrepancy: true }`. Either type those
  three throws or soften the README sentence.

**N7-1. Observation: a discrepancy from an admin reconcile logs one warn and one error line.**
"refunds and voids are blocked until a consistent provider read: …" (warn), then "reconcile failed:
…" (error) from the same request. The error line is the reconcile's own failure. It is the only
error-level trace of an expected provider condition, so operators may treat it as an outage.

**N7-2. Observation: N6-1 is unchanged.** RC2, RA1 and RS1 still store no ledger entry while the
command is pending. The new rule ("a named attempt is marked failed only on a verified void of a
non-SADAD payment with nothing refunded") therefore had no attempt entry to act on in these runs.

**N7-3. Observation: Moyasar's account rate limit is now reachable by one e2e run** (H7-1). The
engine's behaviour under it was right on every path seen: checkout 429 `PROVIDER_RATE_LIMITED`, a
replay answering `pending` rather than handing out an unverified URL, webhook 503 then a redelivery
taken with 200, and a lost refund left for the sweeper.

## Round 7: not covered

- **400 `INVALID_AMOUNT` from `resolve-refund`, and a successful `resolve-refund`.** Both need a refund
  that succeeded for less than it asked (`openRefunds` non-empty). Neither sandbox produces one: a
  Moyasar refund is all-or-nothing, and Tap refunds settled in full.
- **`<paymentId>:status-void`.** The Moyasar adapter always reports a voided payment with an explicit
  void operation, and Tap has no void. A status-only void cannot come from either sandbox. Rewriting
  the read would drop the operation, which the adapter also derives from the status.
- **A voided callback with `:<n>` or a negative change.** That needs a void while a refund is
  pending, or a refund recorded after a void. Moyasar refuses a void after a refund and a refund
  after a void.
- **`closed` precedence.** Neither sandbox reports a `closed` status.
- **Discrepancy edge cases.** Not tested: an older read finishing late, a block naming `refundIds`,
  the sweeper clearing a block, and a discrepancy on Tap. D1 is a Moyasar captured-over-amount
  snapshot. A Tap version would need several rewritten reads on the shared, throttled sandbox.
- **Rotation that times out (`retained` non-empty), and webhook or invoice listings over several
  pages.** The account holds at most two webhooks, so every listing is one page.
- **`resolve-command` correcting or denying a provisional match.** No provisional (reference-only)
  match occurred (TAPREF).
- **Tap: refusing a replay whose payable page names another `src_…`, `auto.time` 1–168 h, and error
  1251 only when it is every entry.** The engine does not authorize on Tap here, and neither case can
  be produced on the shared sandbox. X4 still found 0 discovery or 1251 lines.
- **Tap 503 during webhook processing (X8).** Not throttled this round. The Moyasar version happened (XM8).
- Unchanged from round 6: an unpaid `closed` order on return, a later `expiresAt`,
  `CANCEL_OUTCOME_UNKNOWN`, a Moyasar recovery read with another source, `unresolved` sweeps, the Tap
  operator-only path after 24 h, and 503 `WEBHOOK_PROCESSING`.

## Round 6 runs

Build: the frozen snapshot `/private/tmp/gcc-e2e-r6-snapshot/dist` (prebuilt, 2112 tests passing),
copied with `rm -rf .dist-snapshot && cp -R /private/tmp/gcc-e2e-r6-snapshot/dist .dist-snapshot`.
Nothing was built in the live repo, and `src/`, `tests/` and `docs/` were not touched. Tunnel:
**Pinggy** (`--tunnel pinggy`) in both runs, each run on a fresh tunnel well inside the 60-minute
limit. Browser session `e2e-r6`.

| Run | Scope | Time (UTC) | Result |
|---|---|---|---|
| `run-2026-12-03T12-47-29-335Z` | Moyasar + Tap | 12:47–13:04 | **92 PASS, 3 FAIL (T6a, T7a, X1), 1 NOTE (M9)**. Every Moyasar scenario passed. T6a and T7a: Tap's hosted page stayed blank in agent-browser (`get url failed`, then `Operation timed out` on `open`). The saved screenshot is an empty dark page. X1 failed on a defect in the new round-6 callback-ID check (H6-1), not in the engine. |
| `run-2026-12-03T13-06-32-134Z` | Tap only, after the H6-1 fix | 13:06–13:17 | **36 PASS, 0 FAIL, 1 NOTE (X8: no throttling this time)**. T6a–T7c pass; so do X1 and L1 on Tap data. |

**Round-6 verdict: every scenario passed, and no engine bug was found.** No ledger mismatch occurred:
0 in the per-scenario checks and 0 in L1, on both runs. The 3 FAILs in run 1 are a browser stall
on Tap's hosted page (it passed on the re-run) and a harness defect, now fixed. Run 1 created one
Moyasar webhook (`afd64d11-…`) and deleted it in C1. Run 2 created none.

Combined over the two runs, counting each scenario once by its best result: **every scenario PASS,
2 NOTEs (M9, X8 in run 2; X8 itself passed in run 1)**.

### Harness changes made in this round

- **`server.mjs`:** the catalogue gains `e2e-tap-tiny` (0.05 SAR), which is below Tap's 0.100 minimum, for TM.
- **`run.mjs`:**
  - Session `e2e-r6`.
  - The `refunds` column no longer exists. P2, T4c and TP2 read the ledger instead (`appliedOperations.entries`, keyed `<provider>:<kind>:<nativeId>`).
  - **`ledgerAgree(order)`** compares three sources:
    - the order's booked captured, refunded and voided totals, and its refundable amount (captured − refunded − pendingRefund − voided);
    - the provider API for our own objects: Moyasar `GET /v1/payments/:id`, or Tap `GET /v2/charges/:id` plus `GET /v2/refunds/:id` for each refund, paced;
    - the money callbacks the merchant received.

    It also checks that the ledger's succeeded refunds sum to `refundedAmountMinor`, and that no
    `pendingRefund` is left without an open command. Every mismatch goes into `ledgerMismatches`.
    It runs after M6.1, M7.2c, M10c, RC3, VC2, MR1 (×3), T3b, TL, TP2 and T7b, and as the run-wide L1.
  - **VC1** expects 409 `VOID_OUTCOME_UNKNOWN` with the pending void's `commandId`.
  - **M6** requires the refund ID to be exactly `<paymentId>:refund`. RC2, RA1 and RS1 record the
    ledger's refund entries, and fail if `<paymentId>:refund` is booked before the sweep, or if any
    refund ID is neither `<paymentId>:refund` nor `<paymentId>:refund-attempt:gccp-…`.
  - **New steps:**
    - **RC4:** `resolve-command` with an attempt ID → 400.
    - **MR1:** the attempts settle on `:refund`.
    - **TM:** the Tap minimum is enforced locally.
    - **TL:** an admin reconcile after Tap's partial refunds changes nothing.
    - **L1:** the run-wide ledger comparison.
    - **LGW:** unknown outcomes log at warn.
  - T3b and T7b require `providerPaymentId` = the charge ID.
  - **X1** checks callback IDs:
    - operation callbacks match `<provider>:<kind>:<nativeId>[:event][:total]`, and the percent-decoded native ID equals the event's ID;
    - Moyasar refund callbacks decode to `<uuid>:refund`;
    - every other callback matches `<provider>:<reference>:v<n>:<status>`.
  - **X5** also fails on any 3DS cryptogram key: `authentication_value`, `authentication_token`,
    `cavv`, `xid`, `cryptogram`, `eci_cryptogram` or `tavv`.

**H6-1 (harness, fixed): X1's new ID check put `canceled` in the operation-callback class.** The
check sent every callback that carries `event` through the operation shape. The `canceled` callback
of an unpaid Moyasar invoice carries an event but has no native money ID. Its ID is
`moyasar:<reference>:v4:canceled`, which is the order shape that `orderCallbackId` documents. The fix
applies the operation shape only to `captured`, `refunded` and `voided`. Re-checked offline on
run 1's `callbacks.jsonl`: 42 callbacks, 42 distinct IDs, 0 off-format. Run 2's X1 passed live.

## Round 6 steps

Run 1 unless marked. **new** marks a scenario first run in round 6. Every round-5 scenario not in
its own row passed unchanged (S0–S2, M0.1–M5.1, M6.2, P1, M7.1a–M7.3e, ML1, M10a–b, M10d, R1,
W1–W3, Q0a–e, RC1, SR1, RA2, RS2, F0, M8, T1–T3d, T4a–b, P2, T5, TP1, TP3, X2a, X2b, X4).

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| M6 | Partial refund 3.00 | PASS | `refundId` is exactly `<paymentId>:refund`; same-reference replay → the same ID |
| M6.1 | Refund webhook + ledger | PASS | Callback `moyasar:refunded:<paymentId>%3Arefund:succeeded`. Ledger: order 1000/300/0/0, refundable 700 = Moyasar 1000/300 = callbacks |
| M7.2c | Void + ledger | PASS | Callback `moyasar:voided:<paymentId>%3Avoid`. Order captured 500, voided 500, refundable 0 = Moyasar `voided` = callbacks |
| M10c | Sweeper capture + ledger | PASS | Order 500 = Moyasar `paid` 500 = callback 500 |
| RC2 | Lost refund request | PASS | Unchanged from round 5: 409 `REFUND_OUTCOME_UNKNOWN` + `commandId`, retries and conflicts name it. **Ledger refund entries `[]`**: no attempt entry and no `:refund` entry is stored while the command is pending (N6-1) |
| RA1, RS1 | Refund reached Moyasar, answer and re-read lost | PASS | As round 5. Moyasar refunded 200 / 300; order refunded 0; ledger refund entries `[]` |
| VC1 | Void request lost | PASS | **409 `VOID_OUTCOME_UNKNOWN` + `commandId` = the journal's pending void** ("The provider's void outcome is not known yet; retry the same void, or resolve the command, …"). Retry inside the grace → 409 `MONEY_COMMAND_CONFLICT` + the same ID, nothing sent. Refund meanwhile → 409 naming the void |
| RC3 | Release, then a new refund | PASS | As round 5, plus the ledger after the new 1.00 refund: one entry `<paymentId>:refund` succeeded 100. Order 1000/100, refundable 900 = Moyasar = callbacks. The released reference again → 400 `REFUND_LIMIT_REACHED` (single refund used) |
| RC4 **new** | `resolve-command` with an attempt ID | PASS | `applied` + `<paymentId>:refund-attempt:gccp-…` → **400 `INVALID_RESOURCE_ID`** ("names a failed or unknown moyasar refund request, which never carries money"). A second attempt ID → 400 `INVALID_RESOURCE_ID`. `not_applied` + `refundId` → **400 `VALIDATION_ERROR`** "refundId applies only to outcome \"applied\"". The command stays `pending` with no hold. The attempt ID was synthetic, because RA1 stored none (N6-1) |
| VC2 | Void after the grace | PASS | 1 void POST in total; `voidId` `<paymentId>:void`; 1 voided callback. Ledger: `captured` 500 + `voided:<paymentId>:void` 500, both announced. Order/Moyasar/callbacks agree, refundable 0 |
| SW | One sweep | PASS | `{"checked":3,"changed":3,"failed":[],"commands":{"settled":3,"unresolved":0}}`. Refund POSTs: SR 1 (the re-send), RA 0, RS 0 |
| SR2, RA3, RS3, RL | Settlement and late webhooks | PASS | As round 5: refunded 400 / 200 / 300, one refunded callback each, held deliveries → 200 with no new callback |
| MR1 **new** | Attempts settle on `<paymentId>:refund` | PASS | For SR, RA and RS: exactly one ledger refund entry, `moyasar:refunded:<paymentId>:refund`, succeeded 400 / 200 / 300, attributed to the command (`request`) and announced once. No attempt entry is booked as money. `pendingRefund` 0. Moyasar `status=refunded`, `refunded` equals the amount (one refund). Callback IDs `moyasar:refunded:<paymentId>%3Arefund:succeeded`. Order = Moyasar = callbacks; refundable 600 / 800 / 700 |
| TM **new** | Tap amount below the minimum | PASS (both runs) | 0.05 SAR checkout → **400 `AMOUNT_BELOW_MINIMUM`** "Amount is below the provider's minimum for this currency". 0 `POST /v2/charges` sent; no order row |
| T3b | Tap capture | PASS (both runs) | **`providerPaymentId` = the charge ID** (`chg_…`; R2-3 fixed). Order 300 = Tap `CAPTURED` 300 = callback 300 |
| RT | Tap refund answer lost | PASS (both runs) | Run 1: Tap throttled the adapter's recovery read, so the engine answered 409 `REFUND_OUTCOME_UNKNOWN`, then 200 with Tap's `re_…` on the retry. Run 2: recovered inside the adapter → 200 at once. Tap lists +1, no duplicate |
| T4c | Tap refund webhooks | PASS (both runs) | 4 × `refund.REFUNDED` processed; callbacks [100, 50, 50, 25]. Run 1's Tap responses include one 503 (X8) |
| TL **new** | Tap partial refunds, then a full reconcile | PASS (both runs) | Admin reconcile → 200 `synced`; remote captured 300, refunded 225. The order is unchanged, with no callback. The ledger has 4 refund entries, one per `re_` ID [100, 50, 50, 25]. Order 300/225, refundable 75 = Tap (4 × `REFUNDED`, 225) = callbacks 225 |
| TP2 | Tap sweeper re-send | PASS (both runs) | As round 5: same key, same `re_…`, Tap +1, one callback. The ledger entry `tap:refunded:re_…` is succeeded 25. Order 300/250, refundable 50 = Tap (5 × `REFUNDED`) = callbacks 250 |
| T6a–c | Tap 3DS (N) → declined | FAIL run 1 (browser) / **PASS run 2** | Run 1: Tap's hosted page stayed blank in agent-browser. Run 2: `DECLINED/516`; return → failure; 1 declined callback `tap:<reference>:v3:declined`; `providerPaymentId` null (never captured); same reference → `closed`/`declined` |
| T7a–c | Tap sweeper | FAIL run 1 (browser) / **PASS run 2** | Run 2: sweep settles it, with **`providerPaymentId` = the charge ID**. Order 300 = Tap = callback; the return after the sweep → success, no second callback |
| X1 | Callbacks exactly once per money event | FAIL run 1 (harness, H6-1) / PASS run 2 | Run 1, by the corrected check: 42 callbacks, 42 distinct IDs (captured 10, refunded 10, voided 2, canceled 1, statusChange 19); every order's callbacks match its stored amounts; no money event fired twice. Run 2: 12/12; IDs `tap:captured:chg_…`, `tap:refunded:re_…:succeeded`, `tap:<reference>:v3:declined` |
| L1 **new** | Ledger vs provider vs callbacks, run-wide | PASS (both runs) | Run 1: 10 orders (9 Moyasar, 1 Tap), all agree, 0 mismatches. Run 2: 2 Tap orders, all agree |
| LGW **new** | Unknown outcomes log at warn | PASS (both runs) | Run 1: 13 warn lines: "moyasar: refund of <uuid> has an unknown outcome"; "gcc-payments: the refund outcome is unknown; the command stays pending until it is verified: …"; "gcc-payments: the void outcome is unknown; …"; "tap: refund on chg_… has an unknown outcome: …". **0 error-level lines for them** (N5-2 fixed). The only error line: "reconcilePending could not re-read 1 of 4 orders" (TP2's injected read faults) |
| X5 | Payload scrub | PASS (both runs) | Run 1: 26 payloads (20 Moyasar, 6 Tap), run 2: 7 Tap. 0 keys matching `/url/i` (null included), 0 links, no `token=`, no JWT, none of the known tokens. **0 3DS cryptogram keys.** Tap keeps the non-secret 3DS metadata (N5-1, unchanged) |
| X8 | Tap 429 during webhook processing | PASS run 1 (natural) / NOTE run 2 | Run 1: a refund delivery at 12:55:29 → **503 `PROVIDER_RATE_LIMITED`**, warn "tap webhook processing failed: Too many requests. Request limit exceeded.; the provider will redeliver it". Tap redelivered at 12:56:36 → processed, `attempts=2`; one callback for that refund. Run 2: no throttling |
| X3 | `createPaymentClient` | PASS (both runs) | Moyasar `partially_refunded` 1000/300; Tap 300/250 |
| C1 | Cleanup | PASS | Webhook `afd64d11-…` deleted. `listWebhooks` → 0, checked again after run 2: 0 |
| C2 | Error log review | PASS | Only "reconcilePending could not re-read 1 of N orders" (injected in TP2) |

### Ledger mismatches

**None.** Every `ledgerAgree` call agreed on all three sides: the order's captured, refunded and
voided totals and refundable amount, what Moyasar or Tap reports for our objects, and the money
callbacks. That held for 16 per-scenario calls plus L1 over 10 + 2 orders.

## Round 6 findings

No engine bug was found. The round-6 changes behaved as specified against both real sandboxes:
- one ledger entry per native ID;
- `<paymentId>:refund` for every Moyasar success;
- 409 `VOID_OUTCOME_UNKNOWN` with `commandId`;
- warn-level unknown outcomes;
- percent-encoded callback IDs;
- `providerPaymentId` on Tap orders;
- the local Tap minimum;
- 400s from `resolve-command`.

N5-2 and R2-3 are fixed.

**N6-1. Observation: an unknown Moyasar refund attempt never reaches the stored ledger.**
- In RC2, RA1 and RS1 the adapter answered `unknown`. The engine logged "the provider answered
  unknown without establishing the refund", kept the money in the pending command's claim, and
  stored **no** ledger entry: no `<paymentId>:refund-attempt:<requestKey>` and no `<paymentId>:refund`.
- After the sweep the only refund entry was `<paymentId>:refund`, so the attempt ID never appeared
  in any stored row, callback or response.
- The money is right either way: the claim and `pendingRefund` never double-counted. But the
  "attempt entry, then success entry" path in the ledger was not exercised against real data.
- RC4's attempt ID was therefore synthetic. The engine rejects it by shape (`refundIdCarriesMoney`), so the check is valid.
- Repro: RC2 with `/e2e/fault` `drop-request` on `POST /v1/payments/:id/refund`, then
  `SELECT json_extract(appliedOperations,'$.entries') FROM gccPaymentOrder WHERE providerOrderId = ?`.

**N6-2. Observation: Moyasar delivered `invoice_expired` for round-5 invoices.**
- Two `invoice_expired` deliveries reached run 1's webhook, for invoices with no local order (the
  round-5 invoices expiring 60 min after creation; Moyasar sends account-wide events to every webhook).
- The engine stored them as `ignored` and answered 200. Nothing changed.

**N6-3. Observation: Tap's hosted page sometimes stays blank under agent-browser.** It happened in
run 1 for T6a and T7a after about 20 earlier Tap calls. The same steps passed on a fresh browser
session in run 2. This is not an engine issue.

## Round 6: not covered

- **Return route: an unpaid `closed` order → failure.** Neither sandbox produced an unpaid order
  whose provider status maps to `closed`. Canceled goes to cancel (M7.3d), declined to failure (T6b).
- **Expiry: a later `expiresAt` never extends a payment link.** A provider would have to report a
  later expiry for an existing link, and neither sandbox does that on demand.
- **`CANCEL_OUTCOME_UNKNOWN`.** No fault was injected on a cancel. Only the void path was made uncertain.
- **Moyasar recovery read with a different payment source → `unknown`.** It cannot be produced: the source never changes in test mode.
- **A stored Moyasar attempt entry** (N6-1). The engine never stored one.
- **`unresolved` sweeps, the Tap operator-only path after 24 h, and 503 `WEBHOOK_PROCESSING`.** Same reasons as round 5.

## Round 5 runs

Build: the frozen snapshot `/private/tmp/gcc-r7-snapshot/dist` (built 14:03 local), copied to
`.dist-snapshot/` with `rm -rf .dist-snapshot && cp -R /private/tmp/gcc-r7-snapshot/dist .dist-snapshot`.
Nothing was built in the live repo. Tunnel: **Pinggy** free SSH tunnel (`*.free.pinggy.net`) in
both runs. Browser session `e2e-r5`.

| Run | Scope | Result |
|---|---|---|
| `run-2026-12-03T11-21-16-821Z` | Moyasar + Tap | **91 PASS, 2 FAIL (T5, TP3), 1 NOTE (M9)**. cloudflared was tried once and failed (`error code: 1015`), so the run fell back to Pinggy. Every Moyasar scenario passed. T5 and TP3 failed in the harness: `/e2e/redeliver` could not re-POST Tap refund deliveries (H5-1 below). The engine was never called for those replays. |
| `run-2026-12-03T11-32-29-130Z` | Tap only, after the H5-1 fix (`--tunnel pinggy`) | **33 PASS, 0 FAIL**. T5 and TP3 pass. Every other Tap scenario passed again, and so did the cross-checks on Tap data. |

**Round-5 verdict: every scenario passed. No engine bug was found.** The 2 FAILs were a harness
defect, fixed and re-run. Notes: M9 (sandbox, as before), plus N5-1 to N5-3 below.

The databases are fresh per run (`.data/run-*/e2e.sqlite`). Each run took about 10 minutes, well
inside Pinggy's 60-minute tunnel lifetime, so the tunnel was not restarted between phases. Run 1
created one Moyasar webhook (`7800fd29-…`) and deleted it in C1. Run 2 created none.

### Harness changes made in this round

- **Tunnel fallback** (`run.mjs`). `startTunnel()` tries `cloudflared tunnel --url` once (30 s).
  If that fails, it starts `ssh -p 443 -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -R0:127.0.0.1:<PORT> a.pinggy.io`,
  with stdin from /dev/null, and takes the `https://<id>.free.pinggy.net` URL. `--tunnel pinggy`
  skips cloudflared. The tunnel's own log is saved with the host masked.
- **Masking.** `redact()` and the X5 link report now mask `trycloudflare.com`, `pinggy.net`,
  `pinggy.link`, `pinggy.io`, `pinggy.online` and `pinggy-free.link` origins and hosts. The console
  prints `tunnel pinggy <tunnel>`. No results file and no part of this document holds a raw tunnel host.
- **Browser past Pinggy's notice page.** Before the Tap phase, `primeBrowser()` opens
  `<tunnel>/payment/ping` with `agent-browser --session e2e-r5 --headers '{"X-Pinggy-No-Screen":"true"}'`.
  agent-browser scopes the header to the tunnel origin for the whole session, so Tap's hosted page
  and its 3DS frames never get it. The redirect back to the tunnel skips the notice. This was
  probed first: a cross-origin navigation to the tunnel reached the server with the header. If
  priming fails, the runner records a `BR` NOTE, and the hosted-page steps (T2, T6a, T7a) fail
  with that reason while the API scenarios still count. Priming worked in both runs, so no `BR` note was needed.
- **`server.mjs`.**
  - `viaTunnel` also accepts `x-forwarded-for` and `forwarded`, which Pinggy sends. Pinggy keeps its
    own `Host`, so the "only public paths through the tunnel" rule still holds: S0 got 404 on a
    non-public path.
  - `forwarded`, `x-pinggy-no-screen` and the hop-by-hop headers `keep-alive`, `expect`, `upgrade`,
    `te`, `trailer` and `proxy-connection` are stripped before the engine sees a request and before
    a redelivery.
  - The `webhook headers` log line now lists the header names, never their values.
  - `server error` lines carry the error's `cause`.
  - `/e2e/redeliver` retries an immediate `TypeError` twice.

**H5-1 (harness, fixed): Tap refund deliveries could not be redelivered through Pinggy.** Tap sends
refund webhooks with Apache-HttpClient and `Expect: 100-continue`. Cloudflare drops that header and
Pinggy passes it through. `/e2e/redeliver` copied it into `fetch()`, and undici throws
`TypeError: expect header not supported` before sending anything. That is the 4 ms
`server error: TypeError: fetch failed` in run 1. Charge deliveries, which have no `expect`, were
redelivered fine. Run 2's header-name log confirms `expect` on Tap refund deliveries. With it
stripped, T5 replayed 1 charge and 4 refund deliveries (all 200 `duplicate:true`), and TP3 replayed
the held refund delivery, with no retries.

## Round 5 steps

Run 1 unless marked. **new** marks a scenario first run in round 5. Every round-4 scenario not in its own row passed unchanged.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| S0–S2 | Tunnel, sign-up and sign-in | PASS | Pinggy: `/payment/ping` → 200; non-public path → 404 |
| M0.1–M0.3, M1.0 | No leftover webhooks; `ensureWebhook` created then reused; refused client fields | PASS | `[]` before. `action=created`, handshake through the engine, `verified=true`, then `action=reused`, one webhook for the URL |
| M1–M10d, ML1, P1, R1, W1–W3, M8 | Round-4 Moyasar regression | PASS | Unchanged from round 4. M10c: `commands:{settled:0,unresolved:0}`, no `released`. W3 has `order.commands=[]` |
| M9 | Underpayment | NOTE | Moyasar again refuses 5.00 on a 10.00 invoice |
| Q0a–e | Five paid orders for the command scenarios | PASS | Four 10.00 orders and one 5.00 order, all `fully_captured` |
| RC1 | `resolve-command` with no command | PASS | Buyer → 403. Unknown `commandId` → 404 `MONEY_COMMAND_NOT_FOUND` for `applied` and for `not_applied`. No `commandId` → 400 `VALIDATION_ERROR`. Round-4 body → 400. `commands=[]` |
| RC2 | Refund request lost before Moyasar (`drop-request`) | PASS | 409 `REFUND_OUTCOME_UNKNOWN` + `commandId`; 1 fault hit; journal 1 pending (200). `getOrder`, `getOrderByReferenceId` and `listOrders` all list the command: `pending`, **`inFlight: true`**, reference, SAR, `reservedAt` ISO, no private columns. Moyasar refunded 0. Same retry → 409 `REFUND_OUTCOME_UNKNOWN` + the same `commandId`. Another reference → 409 `MONEY_COMMAND_CONFLICT` + `commandId`. `not_applied` and `applied` inside the grace → 409 `MONEY_COMMAND_CONFLICT` + `commandId` "A dispatch of this command may still be in flight" |
| SR1 | Second lost request (4.00), left for the sweeper | PASS | 409 + `commandId`; 1 pending (400); `nextReconcileAt` set |
| RA1 **new** | Refund that **reached** Moyasar: answer dropped after dispatch, adapter re-read failed 3× | PASS | `drop-response` hit: Moyasar answered `refunded`, 200. 409 `REFUND_OUTCOME_UNKNOWN` + `commandId`. Moyasar shows refunded=200, the order 0. Command `pending`, `inFlight: true`. The `payment_refunded` webhook was held back; 0 callbacks |
| RS1 **new** | Same setup on another order (3.00) | PASS | 409 + `commandId`; Moyasar refunded=300; journal 1 pending (300) |
| VC1 **new** | Void request lost | PASS | First void → 502 `VOID_FAILED` (no `commandId` on that answer, see N5-2). Journal 1 pending void; `getOrder` lists it, `inFlight: true`. Retry inside 60 s → 409 `MONEY_COMMAND_CONFLICT` + `commandId`, nothing sent. Refund meanwhile → 409 naming the void's `commandId` |
| F0 | Every injected fault fired | PASS | `unused=0`, 11 hits |
| RC3 | Operator release after the grace | PASS | Waited 64 s. `getOrder` → **`inFlight: false`**. `not_applied` → 200 `command=released`, with `commandId`, operation and reference. The response order has `commands=[]` and no private columns. Journal holds only the released record; refunded 0; Moyasar 0. **Repeat → 200 `unchanged`** (from the stored record). `applied` now → 409. **The hold is released:** a new 1.00 refund → 200 `succeeded`, Moyasar refunded=100. No `refundPending` or `refundFailed` callback |
| RA2 **new** | `applied` while every provider read fails | PASS | 200 `command=completed`. The order lists the command as **`awaiting_reconciliation`**, 200 still reserved, `inFlight: false`, refunded 0. 12 reads failed (follow-up read and `findRefund`). Warn: "could not verify … after an operator resolution; it stays scheduled". Repeat → 200 `unchanged`, still `awaiting_reconciliation`. `not_applied` → 409 "already has a verified result". Another refund → 400 `REFUND_LIMIT_REACHED`. `listOrders` shows `awaiting_reconciliation`. 0 callbacks |
| RS2 **new** | Refused re-send | PASS | 409 `REFUND_OUTCOME_UNKNOWN` + **the same `commandId`**, "the re-send was refused … the earlier dispatch may still land; it stays reserved". 9 invoice reads failed (3 logical reads × 3 tries). **0 refund POSTs sent.** Journal still 1 pending (300); refunded 0; `getOrder` `pending`. 0 callbacks |
| VC2 **new** | Void after the grace | PASS | 200 `voided`; exactly 1 void POST in total; Moyasar `voided`; `payment_voided` processed; **1 `voided` callback**; `commands=[]` |
| SW | One sweep | PASS | `{"checked":3,"changed":3,"failed":[],"commands":{"settled":3,"unresolved":0}}`, no `released`. Refund POSTs during the sweep: SR 1 (the re-send), RA 0, RS 0 (both settled from `findRefund`) |
| SR2 | Sweeper re-send | PASS | `partially_refunded`/400; Moyasar 400 (one refund); same-reference retry → 200 the saved result; **1 `refunded` callback** (400) |
| RA3 **new** | The operator hold settles from the sweep | PASS | refunded 200, `partially_refunded`. Journal entry `completed`, its hold gone; `commands=[]`; **1 `refunded` callback** (200) |
| RS3 **new** | The refused re-send settles once | PASS | refunded 300; `commands=[]`; Moyasar 300 (one refund); **1 `refunded` callback** |
| RL **new** | Held `payment_refunded` deliveries arrive late | PASS | 200; `refunded` callback count unchanged |
| T1–T3d, T4a–b, P2 | Round-4 Tap regression (hosted page via agent-browser through Pinggy) | PASS | Browser ended at `<tunnel>/payment/success`; return `viaTunnel=true` 302; `charge/CAPTURED` processed with `hashstring`; 1 `captured` callback; replays as in round 4 |
| RT | Tap refund answer lost after Tap created it | PASS (both runs) | Run 1: the adapter recovered it by `requestKey` → **200 `succeeded` with Tap's own refund ID**. Run 2: Tap answered **429** to the adapter's 3 recovery reads, so the engine answered 409 `REFUND_OUTCOME_UNKNOWN` four times. Retries inside the grace did reads only, with **no second `POST /v2/refunds`**. It settled from `findRefund` at about 51 s once reads recovered → 200 with Tap's ID. Both runs: Tap lists +1 refund, no duplicate; `reference.idempotent` = the response's `requestKey`; journal empty |
| T4c | Refund webhooks | PASS | 4 × `refund.REFUNDED/refunded:processed`; callbacks [100, 50, 50, 25]. Tap responses include **one 503** (see X8) |
| T5 | Tap redelivery | FAIL run 1 (harness, H5-1) / **PASS run 2** | Run 2: `charge/CAPTURED` and 4 × `refund/REFUNDED` → 200 `duplicate:true`; `callbacks.jsonl` unchanged; each refund inbox row is one row on the paid charge |
| TP1 **new** | Tap refund pending: answer dropped after dispatch, recovery read failed 3× | PASS (both runs) | `drop-response` hit: 200 `REFUNDED` `re_…`. Warn "refund recovery … is inconclusive". 409 `REFUND_OUTCOME_UNKNOWN` + `commandId`; journal 1 pending (25); `inFlight: true`; Tap lists +1; order refunded unchanged (225) |
| TP2 **new** | Sweeper re-sends with the same key inside 24 h | PASS (both runs) | Waited 58 s. Sweep `commands:{settled:1,unresolved:0}`, and this order's own read failed as injected (6 failed charge reads). **Refund POSTs for the charge 3 → 4:** the re-send, HTTP 200, and Tap answered with **the same `re_…`**. Stored once, `succeeded`; refunded 250. Same-reference retry → 200, same refund ID. **Tap lists exactly +1 refund.** **1 `refunded` callback.** `commands=[]` |
| TP3 **new** | Held Tap refund webhook arrives late | FAIL run 1 (harness, H5-1) / **PASS run 2** | Run 2: the held delivery → 200; the charge's callback count unchanged |
| T6a–c | Tap 3DS (N) → declined; closed replay; fresh reference | PASS (both runs) | `DECLINED/516`; 1 `declined` callback; same reference → `closed`/`declined`, same charge; fresh reference → new charge |
| T7a–c | Tap sweeper | PASS (both runs) | `checked:2, changed:1`, `fully_captured`/300, 1 `captured` during the sweep; late webhook 200; return → success |
| X1 | Callbacks exactly once per money event | PASS (both runs) | Run 1: 46 callbacks, 46 distinct IDs, no money event twice (captured 11, refunded 10, voided 2, canceled 1, declined 1, statusChange 21). Every order's callbacks match its stored amounts, including the RA, RS, SR, VC and TP orders. Run 2: 12/12 |
| X2a, X2b | No return token, hosted URL or hosted token stored | PASS (both runs) | Run 1: 17 return tokens, 17 hosted URLs, 5 Tap hosted tokens; 0 in any column or raw byte |
| X5 | Strict: no url-named key, link or token in inbox payloads; **new:** no 3DS value | PASS (both runs) | Run 1: 25 payloads (18 Moyasar, 7 Tap), **0 keys matching `/url/i`, `null` included** (R4-1 fixed). No link, `token=`, JWT or known token. 3DS: none of the scrubbed cryptogram fields (`authentication_value`, `authentication_token`, `cavv`, `xid`, `cryptogram`) appears in any payload; Moyasar payloads have no 3DS key at all. Tap keeps non-secret 3DS metadata (N5-1). Run 2: 8 Tap payloads, same result |
| X4 | Zero Tap discovery warnings | PASS | 0 in 401 lines |
| X8 **new** | Tap rate limit during webhook processing | PASS (both runs, hit naturally) | Run 1: Tap answered 429 while the engine processed refund delivery #29. The engine answered **503 `PROVIDER_RATE_LIMITED`** "The provider is throttling requests; try again shortly" and logged at **warn**: "tap webhook processing failed: Too many requests. Request limit exceeded.; the provider will redeliver it". No 500 and no error-level line (R4-2 fixed). Tap redelivered 68 s later (#30) → 200; the row ended `processed` with `attempts=2`, and that refund has one callback. Run 2: one more 503, same handling |
| X3 | `createPaymentClient` | PASS | Moyasar `partially_refunded` 1000/300; Tap 300/250, Tap's total confirming TP2's one refund. No url, token or JWT in `raw` |
| C1 | Cleanup | PASS | Webhook `7800fd29-…` deleted; `listWebhooks` → 0 (checked again after run 2: 0) |
| C2 | Error log review | PASS | Error-level lines are only the injected faults: "void failed: … network error" (VC1), "refund failed: Tap createRefund … network error" (TP1, and RT in run 2), "reconcilePending could not re-read 1 of 4 orders" (TP2), plus run 1's two harness `fetch failed` lines (H5-1). See N5-2 |

### Round 4 → round 5 comparison

| Area | Round 4 | Round 5 |
|---|---|---|
| `resolve-command` body | `{operation, merchantRefundId, outcome}` | `{commandId, outcome}`; the round-4 body → 400 |
| Pending command visibility (R4-3) | journal only | `commands[]` on the admin `getOrder`, `getOrderByReferenceId` and `listOrders`, with `inFlight`; 409s carry `commandId` |
| `applied` on a dispatched refund | not covered | held as `awaiting_reconciliation`, then settled once by the sweep |
| Refused single-refund re-send | not covered | 409 + same `commandId`, nothing sent, reservation kept |
| Tap pending refund + sweeper re-send | not covered | same key, same `re_…`, one refund at Tap |
| `null` url keys in Moyasar payloads (R4-1) | 12 | 0 |
| Tap 429 in webhook processing (R4-2) | 500 + error log | 503 `PROVIDER_RATE_LIMITED` + warn |

## Round 5 findings

No engine bug was found. Money moved exactly once in every scenario, and callbacks fired exactly
once per money event. R4-1, R4-2 and R4-3 are fixed.

**N5-1. Observation: Tap inbox payloads keep non-secret 3DS metadata.**
- Stored `charge.*` payloads keep:
  - `authentication.{id, status, version, mode, provider, transaction_id, acsEci, paRes_status, protocol_version, transaction_status, ds_transaction_id, acs_transaction_id}`;
  - `security.threeDSecure.{id, status}`;
  - the booleans `threeDSecure` and `card_threeDSecure`.
- The cryptogram fields are dropped as documented (`docs/providers/tap.md`, "Scrubbing"; `SECRET_KEYS` in `src/payments/providers/tap/webhook.ts`).
- So this matches the docs. If "3DS values" was meant to include the ECI and the DS/ACS transaction
  IDs, they are not scrubbed.
- Repro: `SELECT json_extract(payload,'$.authentication') FROM gccPaymentWebhookEvent WHERE provider='tap' AND eventType LIKE 'charge.%'`.

**N5-2. Low: uncertain outcomes are logged and answered less precisely than refunds.**
- A void whose request is lost answers **502 `VOID_FAILED`** without a `commandId`. Yet the void
  command stays pending and blocks other money commands for 60 s, and every later 409 names it.
  An operator has to read `commands[]` on the order to learn the ID. A lost refund answers 409
  `REFUND_OUTCOME_UNKNOWN` with the `commandId`.
- The engine logs uncertain outcomes at **error** level as "void failed: …" and "refund failed: Tap
  createRefund request failed: network error", even when the answer is the uncertain 409. The
  Moyasar refund path logs a warn ("has an unknown outcome").
- Suspect: the void route's error mapping and the money-command failure log in `src/payments/` (engine refund/void handlers).
- Repro: VC1 (void with `/e2e/fault` `drop-request`) and TP1.

**N5-3. Observation: Tap's sandbox produced the pending path without any injected fault.**
- In run 2, Tap answered 429 to the adapter's lost-response recovery reads. RT therefore went through
  409 `REFUND_OUTCOME_UNKNOWN` instead of the in-adapter recovery.
- The retries inside the grace only read: there was no second `POST /v2/refunds`. They settled from
  `findRefund` once Tap stopped throttling.
- This is the same behaviour TP1–TP2 test with injected faults.

**Carried over.** Every Tap order still has `providerPaymentId = null` (R2-3).

## Round 5: not covered

- **A refund result of `unknown` from the provider itself.** Not produced in either sandbox, as in round 4.
- **The Tap operator-only path after 24 h.** It needs a pending Tap command older than Tap's idempotency window.
- **`unresolved` sweeps.** Every sweep settled what it found (`unresolved: 0`).
- **503 `WEBHOOK_PROCESSING`** (a second delivery during a held processing lease). It cannot be timed against real providers.
- **Pending `cancel` commands.** Only refund and void commands were made uncertain with the fault route.
- **The lease-takeover and generation-check fixes.** They are covered only indirectly: no takeover
  race happened, and every repeated resolution answered from the stored record.

## Round 5 attempt 1 (blocked: no tunnel)

The first round-5 attempt (2026-12-03, 10:43–11:08 UTC, snapshot `/private/tmp/gcc-r6-snapshot`)
never ran. In run `run-2026-12-03T10-43-00-138Z`, `cloudflared` exited 1 with `failed to parse quick Tunnel ID`.
A probe then asked for a quick tunnel 25 times over 25 minutes, and every attempt failed. At that
time no other tunnel tool was used. The harness changes listed below were made then, and the r7
snapshot run above used them.

### Harness changes for round 5 (scenario design)

- `server.mjs` logs every real outbound provider request as `provider request`, with method, host,
  path and status (plus the `chg_` ID found in a Tap body). It logs no query, header or body. The
  runner counts dispatches and re-sends from these lines.
- The runner's own Tap reads (`tapc`, and X3's `fetchOrder`) back off on 429 or code 1225.
- **RC1–RC3** use `{ commandId, outcome }`:
  - unknown `commandId` → 404 for both outcomes; missing `commandId` → 400; the round-4 body → 400;
  - the 409s must carry the `commandId`;
  - `getOrder`, `getOrderByReferenceId` and `listOrders` list the command, with `inFlight` true
    inside the grace and false after it;
  - `applied` on a released command → 409; a repeat answers `unchanged`.
- M5.1: the buyer DTO must not carry `commands`. W3 and RC3 allow `commands` on admin orders.
  SW, SR2 and TP2 require the sweeper result to be `commands: {settled, unresolved}`, without `released`.
- RT passes on a 200 `succeeded` with Tap's refund ID, which is the adapter's recovery by request key.
- **New scenarios:**
  - **RA1–RA3:** a Moyasar refund whose POST reaches Moyasar. Both the answer and the adapter's
    `GET /v1/payments/:id` re-read are lost, and the `payment_refunded` webhook is held back. Then
    `applied` is sent while every provider read fails. Expected: `awaiting_reconciliation`,
    refunded 0, another refund → 400 `REFUND_LIMIT_REACHED`, and a warn log. Then one sweep settles
    it through `findRefund` with one callback, and the late webhook adds no callback.
  - **RS1–RS3:** the same setup on another order. After the grace, 9 failed invoice reads make
    `findRefund` inconclusive, refuse the single-refund re-send before dispatch, and make the second
    lookup fail. Expected: 409 `REFUND_OUTCOME_UNKNOWN` with the same `commandId`, the reservation
    kept, and no refund POST sent. The next sweep settles it once.
  - **VC1–VC2:** a void request is dropped. A retry inside 60 s → 409 `MONEY_COMMAND_CONFLICT`
    with the `commandId`, and nothing is sent. A refund meanwhile → 409 naming the void. After the
    grace: one void POST and one `voided` callback.
  - **TP1–TP3:** a Tap refund whose answer is lost and whose `GET /v2/charges/:id` recovery read
    fails, so it stays pending. After the grace, the sweeper runs with that charge's reads failing.
    Expected: it re-sends `POST /v2/refunds` with the same key, Tap returns the same `re_…`, there
    is one refund at Tap, one callback, and the held webhook adds nothing.
  - **F0:** every injected fault fired; no rule is left unused.
  - **X8:** if a Tap rate limit hits webhook processing naturally, the answer must be 503
    `PROVIDER_RATE_LIMITED` with a warn log and never a 500. Otherwise X8 is a NOTE.
- X1 (callbacks once per money event) and the strict X5 (no `url`/`*_url` key, `null` included)
  are unchanged.

## Round 4 runs

| Run | Scope | Result |
|---|---|---|
| `run-2026-12-03T09-44-49-039Z` | Moyasar + Tap | **73 PASS, 2 FAIL (RT, X5), 1 NOTE (M9)**. Every scenario ran in this one run. |
| `run-2026-12-03T09-54-41-741Z` | Tap only, RT rewritten | 23 PASS, 4 FAIL. RT: Tap answered 429 to the runner's own reads. T6a–c and T7a: browser 3DS flakes (the click landed on Cancel, so the charge was `CANCELLED/302`; then a decline on the sweeper charge). T6c still answered correctly for that charge: `closed` / `canceled`. |
| `run-2026-12-03T10-01-28-454Z` | Tap only | 28 PASS, 1 FAIL (RT: Tap 429 on the runner's follow-up read again). Every other Tap scenario passed again, the strict X5 on Tap payloads included. |

The database is new in every run (`.data/run-*/e2e.sqlite`), so it has no `attemptHistory` or
`attemptBalances` columns. T6c checks this.

Harness changes for round 4:
- `attempt` is gone. `checkoutFor` now fails if any checkout response carries `attempt` (M7.3r,
  T3r and the replay checks). M5.1 checks that the public order DTO has no `attempt`,
  `attemptHistory` or `attemptBalances`. `server.mjs` records `hasAttempt` for each
  `onCheckoutCreated` context, and T6c asserts it is always `false`.
- T6c was rewritten for the new closed outcome. M7.3e, ML1, RC1–RC3, SR1–SR2 and RT are new. X5 is
  now strict: any key matching `/url/i` fails it, including a `null`-valued one.
- `server.mjs` gained the `/e2e/fault` routes. The two pending refunds below come from real lost
  requests: in RC2 and SR1 the request never reached Moyasar, so `not_applied` is the true answer.

## Round 4 steps (run 09-44-49)

**new** marks a scenario added in round 4. Every round-3 scenario not listed in its own row passed unchanged.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| S0–S2, M0.1–M0.3, M1.0 | Tunnel, sign-in, `ensureWebhook`, refused client fields | PASS | Same as round 3: webhook `action=created` → handshake through the engine, `verified=true`, then `action=reused`. Client price → 400 `CHECKOUT_CLIENT_FIELDS_FORBIDDEN`; padded reference → 400 `VALIDATION_ERROR` |
| M1–M5.1 | Checkout, 3DS, verified return, `payment_paid`, buyer reads | PASS | No `attempt` in the checkout response, the paid replay or the public DTO (no `attemptHistory` or `attemptBalances` either). Paid replay → `outcome=paid`, no `checkoutUrl` |
| M6–M6.2, P1 | Refund 3.00, webhook, limit, padded references | PASS | Unchanged from round 3 |
| M7.1a–d, M7.2a–c | Failed then paid; void | PASS | Unchanged |
| M7.3a–d, M7.3r | Forged returns, back link, payable replay, cancel | PASS | Replay → `outcome=payable`, same invoice, `checkoutUrl` = `GET /v1/invoices/:id .url` (no `attempt`) |
| M7.3e **new** | Replay of the canceled reference | PASS | 200 `outcome=closed`, `status=canceled`, same invoice, no `checkoutUrl`; one row for the reference |
| ML1 **new** | Moyasar Arabic checkout (`locale: "ar"`) | PASS | First `checkoutUrl` = `checkout.moyasar.com/invoices/:id?lang=ar`. The invoice metadata has `gcc_locale=ar`. The URL equals `invoice.url` with `lang=ar`. Replay with the same body → `payable`, same invoice, identical `lang=ar` URL. The same reference without `locale`, or with `locale: "en"`, → 409 `CHECKOUT_CONFLICT`, because locale is part of the request identity. (A checkout without a locale gets Moyasar's own `lang=en`.) |
| M9 | Underpayment | NOTE | Moyasar again refuses 5.00 on a 10.00 invoice (400 "Amount (500 SAR) is not equal to invoice amount (1000 SAR)") |
| M10a–d | Moyasar sweeper | PASS | `checked:3, changed:1`, `fully_captured`/500, 1 `captured` callback during the sweep. The result now includes `commands:{settled,released,unresolved}`. Late webhook → 200; return → success |
| R1, W1–W3, M8 | Redelivery, inbox, admin redeliver and reconcile | PASS | Same as round 3. M8: 16 Moyasar deliveries, all 200 |
| Q0a–b **new** | Two paid 10.00 Moyasar orders | PASS | Both `fully_captured`/1000 |
| RC1 **new** | `resolve-command` with no money command | PASS | Buyer → 403. Refund `applied` → **404 `MONEY_COMMAND_NOT_FOUND`**; void `applied` → 404 `MONEY_COMMAND_NOT_FOUND`. Refund `not_applied` → 200 `command=unchanged` (a no-op by design). Refund without `merchantRefundId` → 400 `INVALID_RESOURCE_ID`. Order unchanged |
| RC2 **new** | Refund request lost before Moyasar (`drop-request`) | PASS | First → **409 `REFUND_OUTCOME_UNKNOWN`** "the amount stays reserved until it is reconciled". One fault hit: the request never left the server. Journal: 1 pending refund, 200 minor, `requestKey` recorded. Moyasar `refunded=0`. Same retry inside 60 s → 409 `REFUND_OUTCOME_UNKNOWN` ("a dispatch … may still be in flight"). Another refund reference → 409 `MONEY_COMMAND_CONFLICT`. `resolve-command not_applied` inside the grace → 409 `MONEY_COMMAND_CONFLICT` "may still be in flight" |
| SR1 **new** | A second lost refund, 4.00 on the other order, left for the sweeper | PASS | 409 `REFUND_OUTCOME_UNKNOWN`; 1 pending (400); Moyasar `refunded=0`; `nextReconcileAt` set |
| RC3 **new** | Operator release after the grace | PASS | Waited 63 s with no retry and no sweep. `not_applied` → 200 `command=released`, and the response's order has no private columns. Journal empty, order `fully_captured`, refunded 0, Moyasar `refunded=0`. Repeat → 200 `unchanged`; `applied` now → 404. **The reservation is released:** a new refund (1.00, new reference) → 200 `succeeded`, Moyasar `refunded=100`. The released reference again → 400 `REFUND_LIMIT_REACHED` (Moyasar allows one refund per payment). No `refundPending` or `refundFailed` callback fired |
| SR2 **new** | Sweeper re-sends the lost Moyasar refund | PASS | Sweep → `{"checked":1,"changed":1,"commands":{"settled":1,"released":0,"unresolved":0}}`. Order `partially_refunded`/400, journal empty. Moyasar `refunded=400`: one refund. A retry with the same reference → 200 `succeeded` 400 (the saved result). `payment_refunded` processed; 1 `refunded` callback (400) |
| T1–T3d | Tap checkout, hosted page (Y), return, webhook, forgeries, replays | PASS | T3r: `outcome=payable`, same charge, URL = `transaction.url` (no `attempt`); T3d: `outcome=paid` |
| T4a–b, P2 | Tap refunds 1.00, 0.50, 0.50; padded references | PASS | Unchanged; Tap lists 3 refunds |
| RT **new** | Tap refund whose response was lost after Tap created it (`drop-response`) | **FAIL** (harness expectation; behaviour correct) | Tap answered the create 200 (`REFUNDED`, `re_…`) and the server dropped the answer. The step expected `REFUND_OUTCOME_UNKNOWN`. Instead the admin call answered **200 `succeeded`** with Tap's own refund ID. The Tap adapter's `refund()` recovers the lost response itself (`recoverRefund`, lookup by `requestKey`), so no uncertain state reaches the engine. Checked against Tap: the charge lists exactly 4 refunds (no duplicate), and the new refund's `reference.idempotent` equals the response's `requestKey`. Runs 2 and 3 used the corrected step and gave the same engine result: one 0.25 refund, stored `succeeded` under Tap's ID, journal completed, refunded 225. Both times the step itself then died on a Tap 429 to the runner's own follow-up reads |
| T4c | Refund webhooks | PASS | 4 × `refund.REFUNDED/refunded:processed`; callbacks [100, 50, 50, 25]; refunded 225 |
| T5 | Tap redelivery | PASS | `charge/CAPTURED` and 4 × `refund/REFUNDED` → 200 `duplicate:true`; `callbacks.jsonl` unchanged |
| T6a–b | Tap 3DS (N) → declined | PASS | `DECLINED/516`; order `declined`; 1 `declined` callback |
| T6c | **Changed:** closed after a decline, then a fresh reference | PASS | Same reference → 200 **`outcome=closed`, `status=declined`, same charge**, no `checkoutUrl` (twice). One order row for the reference; `onCheckoutCreated` still 1 for it, so no new charge. No `attemptHistory`/`attemptBalances` columns. The declined charge's return → `/payment/failure?orderReferenceId=…`. Admin GET by the charge → 200 `declined`, no `attempt`. Fresh reference → `payable`, **new charge**, fresh return token, charge `INITIATED`. 13 `onCheckoutCreated` contexts, none with `attempt` |
| T7a–c | Tap sweeper | PASS | `checked:5, changed:1`, `fully_captured`/300, 1 `captured` callback during the sweep; late webhook 200; return → success |
| X1 | Callbacks exactly once per money event | PASS | 33 callbacks, 33 distinct IDs, no money event twice. Captured 8, refunded 7, voided 1, canceled 1, declined 1, statusChange 15. Every order's callbacks match its stored amounts, including the RC/SR orders (100 and 400) |
| X2a | No plaintext return token stored | PASS | 14 tokens (9 Moyasar, 5 Tap): 0 in the raw db+WAL bytes, 0 in any column |
| X2b | Hosted URLs stored nowhere | PASS | 14 hosted URLs, the Arabic one included, and 5 Tap hosted tokens: 0 in any column or raw byte |
| X5 | **Changed (strict):** zero url-named keys in inbox payloads | **FAIL** | 19 payloads. No string-valued url key, no `logo_url` (R3-1 fixed), no http(s) link, no `token=`, no JWT, no known token or URL. 12 `null`-valued keys remain: `data.source.transaction_url` on `payment_paid`, `payment_refunded`, `payment_failed` and `payment_voided`, and `data.callback_url` on `invoice_canceled`. Tap payloads have no url key at all (runs 1 and 3). See R4-1 |
| X4 | Zero Tap discovery warnings | PASS | 0 in 187 log lines. The warn lines: 2 expected "refund … has an unknown outcome" (RC2, SR1) and the forged-`tap_id` warnings |
| X3 | `createPaymentClient` | PASS | Moyasar `partially_refunded` 1000/300; Tap `partially_refunded` 300/225. Tap's own total confirms the RT refund landed once. No url, token or JWT in `raw` |
| C1–C2 | Cleanup, error log | PASS | Webhook `59ff78b6-…` deleted, `listWebhooks` → 0; no error-level lines |

### Round 3 → round 4 comparison

| Area | Round 3 | Round 4 |
|---|---|---|
| Same reference after a decline | New attempt (`attempt=2`), new charge | `closed`/`declined` on the same charge; a new reference creates a new charge |
| `attempt` field and attempt columns | present | gone from the response, DTO, hook context and schema |
| Moyasar `logo_url` in the inbox | present (R3-1) | gone; `null`-valued url keys remain (R4-1) |
| Moyasar locale on replay | not covered | `lang=ar` kept |
| Lost refund request | not covered | 409 `REFUND_OUTCOME_UNKNOWN`, 60 s grace, operator release, sweeper re-send: all PASS |
| Lost Tap refund response | not covered | Recovered inside the adapter by `requestKey`; one refund |

## Round 4 findings

No money bug found. Callbacks were exactly once per money event in every run.

**R4-1. Low: the Moyasar scrubber keeps `null`-valued `*_url` keys.**
- Where: the URL scrubber in the Moyasar adapter (snapshot `src/payments/providers/moyasar/adapter.ts`,
  `URL_FIELD = /(^|_)url$/i`). Its comment says URL fields are "dropped wherever they hold a string".
  The round-4 change note says the scrubber "drops every `*_url` field".
- Effect: none on security, since the values are `null`. But a scan for "no URL fields" fails, and the
  stored payload shape differs from the change note.
- Repro:
  1. Pay any Moyasar invoice, or cancel one.
  2. When the webhook has arrived, run `SELECT eventType, json_type(payload,'$.data.source.transaction_url'), json_type(payload,'$.data.callback_url') FROM gccPaymentWebhookEvent WHERE provider='moyasar'`.
  3. It returns `null` types for `payment_*`. `invoice_canceled` keeps `data.callback_url: null`.
- Fix options: drop the key whatever its value, or correct the change note and let X5 accept `null`.

**R4-2. Low: a provider 429 during webhook processing becomes a 500 `WEBHOOK_HANDLER_FAILED` with an error-level log.**
- Seen twice (Tap-only runs 2 and 3), right after RT. The adapter's lost-response lookup, the refund
  webhook's processing and the runner's reads hit Tap's sandbox rate limit together.
- The engine logged `gcc-payments: tap webhook processing failed: Too many requests. Request limit
  exceeded.` and answered 500. Tap redelivered about 55 s later, and the row ended `processed` with
  `attempts=2` and one callback. So nothing was lost.
- Suggestion: treat a rate-limited `PaymentProviderError` in webhook processing as a retryable
  503/429, logged at warn, so it does not look like a handler crash.

**R4-3. Observation: a pending (uncertain) refund is not visible on the order.**
- During RC2 the order read `fully_captured`, refunded 0, `pendingRefundAmountMinor` 0. The hold
  lives only in the private `moneyCommands` journal.
- The hold works: other refunds get 409 `MONEY_COMMAND_CONFLICT`. But the admin order DTO shows
  nothing that needs `resolve-command`, nor the `merchantRefundId` to pass. An operator has to know
  it from the original 409.
- Suggestion: expose a summary of pending commands (operation, reference, amount, `reservedAt`) on
  the admin order read.

**Carried over.** Every Tap order still has `providerPaymentId = null` (R2-3).

**Sandbox observations.**
- Tap's `POST /v2/refunds/list` filtered by `charges` returned an empty list for a charge with 4
  refunds. A one-hour `period` listing also missed them. `GET /v2/charges/:id` `refunds.refund[]` lists them.
- Tap's shared sandbox rate-limits bursts of a few reads (429).
- Tap's ACS emulator click is still flaky. In run 2, one payment ended `CANCELLED/302` and another
  was `DECLINED` instead of captured.

No `src/` file was changed. The engine agent kept working in `src/payments/` during the runs, which
used only the snapshot build.

## Round 4: not covered

- **Create-time decline → 200 `closed`.** Every sandbox decline happens in 3DS, after creation. The closed replay is covered (T6c, M7.3e).
- **A refund result of `unknown`** (the provider answers without establishing the refund) → 409. Not produced.
  The lost-request path answered the same 409 `REFUND_OUTCOME_UNKNOWN`.
- **Tap sweeper re-send with the same key inside 24 h.** On Tap, a lost response is recovered inside
  the adapter (RT), so the engine never held a pending Tap command. A Tap `drop-request` would
  exercise this path but was not run, because of the rate limit and the remaining run time.
- **`resolve-command applied`** on a genuinely pending command, and pending `void`/`cancel` commands.
  Only refund commands can be made uncertain with the fault route here.
- **The operator-only Tap path after 24 h**, `unresolved` sweeps, 503 `WEBHOOK_PROCESSING`. The rest of round 3's list still applies.

## Round 3 runs

| Run | Scope | Result |
|---|---|---|
| `run-2026-12-02T22-48-47-402Z` | Moyasar + Tap | **64 PASS, 1 FAIL (X5), 1 NOTE (M9)**. Every scenario ran in this one run. |

Harness changes for the round-2 fixes:
- `server.mjs` reads `input.additionalData` and registers `onAuthorized`.
- `run.mjs` sends `additionalData` and uses `/orders/reference-id/:referenceId` and `/admin/webhook-events/:id/redeliver`.
- X2b now requires the hosted URLs to be in no column at all.
- The Tap delivery summary reads `charge_id` for refund bodies (`body.charge_id ?? body.charge?.id`).
  It was already fixed after round 2 and is exercised for the first time here (T5).

After the run, X5 and X3 were changed so that a URL-named key holding `null` no longer counts as
a finding. This was a harness overreach: 9 of X5's 10 hits were `null` values. The changed logic
was checked against this run's stored database, not re-run end to end. That check found exactly one
finding, the same one listed below, so the verdict does not change.

## Round 3 steps (run 22-48-47)

**new** marks a scenario added in round 3. "Same" means the round-2 check, unchanged apart from the renamed API.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| S0–S2 | Tunnel, buyer and admin sign-up/sign-in | PASS | ping 200, non-public path 404; both sessions return their user |
| M0.1–M0.3 | No leftover webhooks; `ensureWebhook` created, then reused | PASS | `[]` before; `action=created`, handshake through the engine, `verified=true`; second run `action=reused`, `verificationResent=false`, one webhook for the URL |
| M1.0 | Client price refused, **new:** old `data` field and padded `orderReferenceId` | PASS | 400 `CHECKOUT_CLIENT_FIELDS_FORBIDDEN`; a body with `data` → 400 `UNKNOWN_PRODUCT` (field stripped, as noted); `" e2e-padded-ref "` → 400 `VALIDATION_ERROR` "must not start or end with whitespace" |
| M1–M5 | Checkout, return URL, 3DS Y, verified return, `payment_paid` | PASS | `outcome=payable`, `expiresAt` ISO; return 302 → success, `new`/0 → `fully_captured`/1000 before any webhook; inbox `payment_paid→captured:processed`; 1 `captured` callback |
| M5.1 | Buyer read, **new:** `GET /orders/reference-id/:referenceId` | PASS | 200, same order, no `returnTokenHash`/`checkoutUrl`/journals; other user 404; old `/orders/reference/` → 404; paid replay → `outcome=paid`, no `checkoutUrl` |
| M6–M6.2 | Partial refund 3.00, webhook, second refund refused | PASS | buyer 403; 200 `succeeded`, same response on replay; `payment_refunded→refunded:processed`, 1 callback (300); then 400 `REFUND_LIMIT_REACHED` |
| P1 **new** | Padded `merchantRefundId` (Moyasar) | PASS | `" rf-…-1"`, `"rf-…-1 "`, `"\trf-…-p"` → 400 `VALIDATION_ERROR` (not `REFUND_LIMIT_REACHED`, so it is refused before the handler); order and Moyasar still refunded=300 |
| M7.1a–d | Failed 3DS, then paid | PASS | N → pending, `new`; `payment_failed→updated:processed`, no `declined`; Y → `fully_captured`/800, invoice `[failed, paid]`, 1 `captured` |
| M7.2a–c | Void | PASS | 200 `voided`; Moyasar `voided`; repeat same; refund → 400 `REFUND_EXCEEDS_CAPTURED`; 1 `voided` callback |
| M7.3a–c | Forged returns, back link | PASS | 4 forgeries → pending; `/cancel` → cancel page |
| M7.3r **new** | Checkout replay of a payable Moyasar attempt | PASS | Same `orderReferenceId` → `outcome=payable`, `attempt=1`, same invoice; `checkoutUrl` equals `GET /v1/invoices/:id`'s `url`; no `checkoutUrl` column on the row |
| M7.3d | Admin cancel | PASS | 200 `canceled`, invoice `canceled`, 1 callback, repeat 200, return → cancel, paying → Moyasar 400 |
| M9 | Underpayment | NOTE | Moyasar again refuses 5.00 on a 10.00 invoice (400 "Amount … is not equal to invoice amount") |
| M10a–d | Sweeper (Moyasar) | PASS | Default sweep `checked:0`; `staleAfterMinutes:0` → `checked:2, changed:1`, `fully_captured`/500, 1 `captured` during the sweep; second sweep `checked:0`; late `payment_paid` → 200 processed; return → success; still 1 callback |
| R1 | Moyasar raw redelivery | PASS | `payment_paid`, `payment_refunded`, `payment_voided` → 200 `duplicate:true`; `callbacks.jsonl` unchanged (28 lines) |
| W1 | Admin webhook inbox | PASS | `payment_paid/captured`, `payment_refunded/refunded`, `payment_voided/voided`, `payment_failed/updated`; no `payload`/`processingToken`/`deliveryState`; buyer 403 |
| W2 **new** | Admin `POST /admin/webhook-events/:id/redeliver` | PASS | `payment_refunded` → 200 `{"redelivered":true,"received":true,"kind":"refunded"}`, `payment_paid` → same with `captured`; buyer 403; unknown id 404; old `/replay` → 404; no callback; order unchanged |
| W3 **new** | Admin `POST /admin/orders/:providerOrderId/reconcile` | PASS | 200 `synced:true`, order and remote `partially_refunded`, no token or raw fields, `createdAt` ISO; no callback |
| M8 | Every Moyasar delivery verified | PASS | 12 deliveries, all 200 |
| T1–T3b | Tap checkout, hosted page (Y), return, charge webhook | PASS | `checkout.tap.company`; browser at `/payment/success`; return 302 with `tap_id`; `charge/CAPTURED→captured:processed`, hashstring; 1 `captured`; `fully_captured`/300 |
| T3c | Forged Tap returns | PASS | 4 forgeries → pending; `tap_id` mismatches get a plain pending page with no reference |
| T3r **new** | Checkout replay of a payable Tap attempt | PASS | `outcome=payable`, `attempt=1`, same charge (`INITIATED`); `checkoutUrl` equals `GET /v2/charges/:id`'s `transaction.url` (Tap returns the same URL as the first response) |
| T3d **new** | Replay of the paid Tap order | PASS | `outcome=paid`, `fully_captured`, no `checkoutUrl` |
| T4a–b | Tap refunds 1.00, 0.50, 0.50 | PASS | all `succeeded`; refunded 200 |
| P2 **new** | Padded `merchantRefundId` on Tap | PASS | 3 padded variants (2 of them pad an existing reference) → 400 `VALIDATION_ERROR`; stored refunds still 3, Tap lists 3 |
| T4c | Refund webhooks | PASS | 3 × `refund.REFUNDED/refunded:processed`; callbacks [100, 50, 50] |
| T5 | Tap redelivery, **new:** refund deliveries too | PASS | `charge/CAPTURED` and 3 × `refund/REFUNDED` → 200 `duplicate:true`; `callbacks.jsonl` unchanged (40 lines); each refund's inbox row is one row with `providerOrderId` = the paid charge, `processed` |
| T6a–b | Tap failed 3DS (N) → declined | PASS | browser at `/payment/failure`; `DECLINED/516`; order `declined`, 1 `declined` callback, `charge.DECLINED/declined:processed` |
| T6c | New attempt after the decline, **new:** admin lookup by the replaced charge | PASS | `outcome=payable`, `attempt=2`, new charge, fresh token; attempt 1's return → plain pending; `GET /admin/orders/<attempt-1 charge>` → 200, the order now on attempt 2's charge; `POST …/reconcile` with attempt 1's charge → 200 |
| T7a–c | Tap sweeper | PASS | `checked:3, changed:1`, `fully_captured`/300, 1 `captured` during the sweep; late webhook 200; return → success; still 1 callback |
| X1 | Callback counts | PASS | 24 callbacks, 24 distinct IDs; captured 6, refunded 4, voided 1, canceled 1, declined 1, statusChange 11; every order matches its stored amounts |
| X2a | No plaintext return token stored | PASS | 11 tokens (6 Moyasar, 5 Tap): 0 in the raw db+WAL bytes, 0 in any column of 6 tables |
| X2b | **Changed:** hosted checkout URLs in no column at all | PASS | No `checkoutUrl` column. 11 hosted URLs (replays included) and 5 Tap hosted-page tokens: 0 in any column, 0 in raw bytes. `checkout.moyasar.com`, `checkout.tap.company`, `/invoices/`: 0 anywhere. (Round 2: FAIL.) |
| X5 **new** | Inbox payloads have no `url` fields or tokens | **FAIL** | 14 payloads. No return token, hosted URL, hosted token, `token=` or JWT. Moyasar's invoice `url`, `success_url` and `back_url` are gone (R2-1 fixed). One field remains: `invoice_canceled` `data.logo_url = https://api.moyasar.com/…/default-logo.png`. Two keys survive with `null` values (`data.source.transaction_url`, `data.callback_url`). Tap payloads have no url key at all. See R3-1. |
| X4 **new** | Zero Tap refund-discovery warnings | PASS | 0 discovery / 1249 / 1251 lines in 152 log lines (round 2: 6). The only warn lines are 2 × "a return named another provider order; ignoring it", from the forged `tap_id` returns in T3c. |
| X3 **new** | `createPaymentClient` smoke test (`./payments/server-client`) | PASS | `moyasar.fetchOrder` → `partially_refunded` 1000/300; `tap.fetchOrder` → `partially_refunded` 300/200. Both match the stored rows, and the generic `client.fetchOrder(id, …)` agrees. No `checkoutUrl`. Moyasar `raw` has no non-null url key; Tap `raw` has no url, token or JWT. |
| C1 | Cleanup | PASS | Webhook `2a0e84fd-…` deleted; `listWebhooks` → 0 |
| C2 | No error-level log lines | PASS | none |

### Round 2 → round 3 comparison

| Area | Round 2 | Round 3 |
|---|---|---|
| Hosted checkout URL storage | In `gccPaymentOrder.checkoutUrl`, plus one Moyasar URL in an inbox payload (X2b FAIL) | Stored nowhere. Replays read it fresh from the provider and it matches (M7.3r, T3r). |
| Moyasar invoice `data.url` in the inbox | present (R2-1) | gone; `logo_url` remains (R3-1) |
| Tap refund discovery | 6 "Refunds not found" warnings | 0 |
| Tap refund redelivery | not exercised (harness read `charge.id`) | duplicate ack; inbox rows name the real charge |
| Padded references | not checked | 400 for `merchantRefundId` (both providers) and `orderReferenceId` |
| Admin redeliver, admin reconcile, lookup by a replaced attempt | not covered | PASS |

## Round 3 findings

**R3-1. Low: the Moyasar scrubber removes only a fixed list of key names, so `logo_url` survives.**
- Where: `scrubValue` in the Moyasar adapter (snapshot `payments/providers/moyasar/index.js`,
  `URL_FIELDS = {url, success_url, back_url, callback_url, transaction_url}`). It drops these keys
  only when the value is a string.
- Effect: the `invoice_canceled` inbox payload keeps `data.logo_url`, Moyasar's static
  default-logo PNG on `api.moyasar.com`. It carries no secret and no invoice ID, so the impact is
  nil. But "no URLs in inbox payloads" is not literally true, and any new `*_url` field Moyasar adds
  would pass through as well. `null`-valued `transaction_url` and `callback_url` keys also survive,
  which is harmless.
- Repro:
  1. Create a Moyasar checkout.
  2. Cancel it with `POST /gcc-payments/admin/orders/:providerOrderId/cancel`.
  3. When the `invoice_canceled` delivery has arrived, run
     `SELECT json_extract(payload,'$.data.logo_url') FROM gccPaymentWebhookEvent WHERE eventType='invoice_canceled'`.
  4. It returns the logo URL.
- Fix options: drop every string-valued key matching `/(^|_)url$/i`, or decide that `logo_url` is
  allowed and say so in the sanitizer's comment. If it is allowed, the harness's X5 should allow it too.

**Carried over.** R2-3 / round-1 finding 3: every Tap order still has `providerPaymentId = null`.

**Sandbox observations.**
- Tap delivered every charge webhook, including the DECLINED one.
- Tap's hosted URL for an `INITIATED` charge is stable, so the replay URL equals the first one.
- Moyasar again refused mismatched amounts (M9).

No `src/` file was changed. The engine agent kept working in `src/payments/plugins/` during the run.
The run used only `.dist-snapshot/` from the 22:44 UTC build.

## Round 3: not covered

- **`onAuthorized` / `authorized` events.** Both sandboxes capture on payment, so no authorization-only state happens.
  The rename is checked only by `server.mjs` registering the new key without error.
- **Tap decline at charge creation.** Rule: a create-time decline must hand out no payer URL. Every
  sandbox decline happened in 3DS, after creation. The terminal-replay half of the rule is covered by T3d.
- **Moyasar `fetchRefund` → `unknown`.** Moyasar refunds settle synchronously in the sandbox, so no
  refund was ever unconfirmed while still refundable.
- **429 `PROVIDER_RATE_LIMITED` and 503 `WEBHOOK_PROCESSING`.** Same reason as round 2.
- **Server-API `Date` objects.** Only HTTP JSON was observed: `createdAt`, `receivedAt` and `expiresAt` are ISO strings.
  The in-process `auth.api` return types were not asserted.
- The rest of round 2's list still applies: `UNDERPAID`/`AMOUNT_MISMATCH`, Tap `live_mode`,
  `ensureWebhook` replace/recreate, checkout expiry, Tap void/cancel, Moyasar's hosted card form,
  and callback retry after a throwing handler.

## Round 2 runs

| Run | Scope | Result |
|---|---|---|
| `run-2026-12-02T21-48-18` | Moyasar | 38 PASS, 1 FAIL (X2, then a single step: the same Moyasar `invoice_canceled` URL as X2b), 1 NOTE (M9) |
| `run-2026-12-02T21-52-10` | Moyasar + Tap | **54 PASS, 1 FAIL (X2b), 1 NOTE (M9)**. Every scenario ran in this one run. |

Before the full run, two throwaway 1.00 SAR Tap charges (redirect to `example.com`, no webhook) were
used to find out how to pick "(N)" in the ACS emulator. Arrow keys did not change the select, and
that charge was CAPTURED. Type-ahead `(` `N` did, and that charge was DECLINED/516. Neither charge
was refunded, and nothing about them is stored in committed files.

## Round 2 steps (run 21-52-10)

New scenarios are marked **new**. "Same" means the round-1 check, updated for the new API.

| ID | Scenario | Result | Evidence |
|---|---|---|---|
| S0 | Tunnel serves `/payment/ping`; other paths 404 | PASS | 200; non-public path 404 |
| S1/S2 | Buyer and admin sign-up, sign-in, session | PASS | 200/200, `get-session` returns the user |
| M0.1 | Account starts with no leftover webhooks | PASS | `listWebhooks` → `[]` (round 1 cleaned up) |
| M0.2 | `ensureWebhook` registers the tunnel URL; handshake goes through the engine | PASS | `action=created`, `deleted=[]`, `retained=[]`; log `moyasar webhook handshake handled: verified webhook ddf72f1c-…`; `verified=true` |
| M0.3 **new** | `ensureWebhook` run twice | PASS | Second run: `action=reused`, same ID, `deleted=[]`, `retained=[]`, `verificationResent=false`; exactly one webhook for the URL |
| M1.0 | Client-sent price refused | PASS | 400 `CHECKOUT_CLIENT_FIELDS_FORBIDDEN` |
| M1 | Checkout returns the union response | PASS | `outcome=payable`, `attempt=1`, `checkoutUrl`, `expiresAt` ISO; row 1000 SAR, owner = buyer |
| M2 | Invoice `success_url` = engine return URL; `gcc_request_key` in metadata; pay via API | PASS | `/return/moyasar/<22-char token>`; `metadata.gcc_request_key` present (53 chars); payment `initiated` with 3DS URL |
| M3 | 3DS emulator (Y) redirects to the return URL | PASS | `?id=…&status=paid&message=APPROVED` |
| M4 | Return verifies with Moyasar before redirecting | PASS | Before: `new`/0, no webhook yet; 302 → `/payment/success?orderReferenceId=…`; after: `fully_captured`/1000 |
| M5 | `payment_paid` processed; paid once | PASS | inbox `payment_paid→captured:processed`; 1 `captured` callback; ledger has one operation |
| M5.1 | Buyer order read; replayed checkout | PASS | 200, journals stripped, `createdAt` ISO; other user 404; checkout again with the same `orderReferenceId` → `outcome=paid`, `attempt=1`, no `checkoutUrl` |
| M6 | Partial refund 3.00 of 10.00 | PASS | Buyer 403; admin 200 `succeeded`; `partially_refunded`/300; same `merchantRefundId` → same response |
| M6.1 | `payment_refunded` processed | PASS | inbox `payment_refunded→refunded:processed` (round 1: `captured`); 1 `refunded` callback (300) |
| M6.2 | Second refund refused | PASS | 400 `REFUND_LIMIT_REACHED`; Moyasar still shows `refunded=300` |
| M7.1a–d | Failed 3DS, then paid on the same invoice | PASS | N → 302 `/payment/pending`, order `new`; `payment_failed→updated:processed`, no `declined` callback; Y → success, `fully_captured`/800; invoice `paid` with `[failed, paid]`; 1 `captured` callback |
| M7.2a–c | Void | PASS | 200 `voided`, `voidId=<payment>:void`; Moyasar `voided`; repeat → same 200; refund after void → 400 `REFUND_EXCEEDS_CAPTURED`; inbox `payment_voided→voided:processed`; 1 `voided` callback |
| M7.3a–d | Forged returns, back link, cancel | PASS | 4 forged returns → `/payment/pending`; `/cancel` → `/payment/cancel`; admin cancel 200, invoice `canceled`, 1 `canceled` callback; repeat cancel 200; paying it → Moyasar 400 "Invoice was already canceled" |
| M9 **new** | Underpayment (5.00 on a 10.00 invoice) | NOTE | Moyasar refuses it: HTTP 400 "Amount (500 SAR) is not equal to invoice amount (1000 SAR)". `code=UNDERPAID` cannot be reached through this sandbox. |
| M10a **new** | Sweeper setup (Moyasar) | PASS | Payment paid at Moyasar; return answered by the server; `payment_paid` delivery #8 dropped; inbox 0 rows; order `new`/0, `nextReconcileAt` set at creation |
| M10b **new** | Sweeper with the default `staleAfterMinutes` (15) | PASS | `{"checked":0,"changed":0,…}`; order untouched |
| M10c **new** | `gccPaymentsReconcilePending({ staleAfterMinutes: 0 })` settles the order | PASS | `{"checked":2,"changed":1,"failed":[]…}`; `fully_captured`/500 with the right payment ID, `nextReconcileAt=null`; 1 `captured` callback, fired during the sweep |
| M10d **new** | Second sweep, late webhook, late return | PASS | Second sweep `checked:0`; replayed dropped `payment_paid` → 200 `{"received":true,"kind":"captured"}` (processed, no-op); return → `/payment/success`; still 1 `captured` callback |
| R1 **new** | Moyasar redelivery (same raw body and headers, via the tunnel) | PASS | `payment_paid`, `payment_refunded` and `payment_voided` → 200 `{"received":true,"duplicate":true,"kind":…}`; `callbacks.jsonl` unchanged (28 lines, `onPayload` included) |
| W1 **new** | Admin webhook inbox (`GET /gcc-payments/admin/webhook-events`) | PASS | `payment_refunded/refunded`, `payment_voided/voided`, `payment_paid/captured`, `payment_failed/updated`; no `payload`, `processingToken` or `deliveryState`; `receivedAt` ISO; buyer 403 |
| M8 | Every Moyasar delivery verified | PASS | 12 deliveries, all 200 (replays included) |
| T1 | Tap checkout | PASS | `outcome=payable`, `checkout.tap.company`; `redirect.url` = return URL, `post.url` = webhook URL |
| T2 | Pay the hosted page (agent-browser, Y) | PASS | Browser ended at `/payment/success?orderReferenceId=…` |
| T3a | Return hit with `tap_id` | PASS | 302 → `/payment/success` |
| T3b | Charge webhook verified and processed | PASS | `charge/CAPTURED→captured:processed`, `hashstring` present; 1 `captured` callback; `fully_captured`/300. Tap delivered it this time. |
| T3c | Forged Tap returns | PASS | Paid token + tampered `tap_id` → **plain** `/payment/pending`, no reference (new behaviour); unknown token → pending; unpaid charge's own return → pending (`new`); unpaid return + paid `tap_id` → plain pending |
| T4a | Refunds 1.00 and 0.50 | PASS | both `succeeded`; `partially_refunded`/150 |
| T4b | Same-amount refund (0.50 again) | PASS | 200 `succeeded`; refunded 200 (round 1: NOTE) |
| T4c | Refund webhooks and inbox labels | PASS | 3 rows `refund.REFUNDED/refunded:processed`; 3 `refunded` callbacks [100, 50, 50]; all Tap responses 200 |
| T5 **new** | Tap redelivery | PASS | `charge/CAPTURED` replay → 200 `{"received":true,"duplicate":true,"kind":"captured"}`; `callbacks.jsonl` unchanged. Only the charge delivery was replayed (see Not covered). |
| T6a **new** | Tap failed 3DS: "(N) Not Authenticated" in the ACS emulator | PASS | Browser ended at `/payment/failure?orderReferenceId=…`; Tap charge `DECLINED/516` "Declined, Authentication Failed" |
| T6b **new** | Declined order and callbacks | PASS | Order `declined`/0, `failureReason="Declined, Authentication Failed (516)"`; 1 `declined` callback, 0 `captured`; webhook `charge.DECLINED/declined:processed` |
| T6c **new** | New attempt after the decline | PASS | Checkout with the same `orderReferenceId` → `outcome=payable`, `attempt=2`, new charge, fresh return token; row back to `new` with 1 `attemptHistory` entry; attempt 1's return URL → plain pending |
| T7a **new** | Tap sweeper setup | PASS | Browser stopped at the dropped return; Tap charge `CAPTURED`; order `new`/0; 1 charge delivery dropped; inbox empty |
| T7b **new** | Sweeper settles the Tap order | PASS | `{"checked":3,"changed":1,"failed":[]…}`; `fully_captured`/300; 1 `captured` callback, fired during the sweep |
| T7c **new** | Late webhook and late return after the sweep | PASS | Replayed dropped `charge/CAPTURED` → 200 processed; return → `/payment/success`; still 1 `captured` callback |
| X1 **new** | Callback counts across the whole run | PASS | 24 callbacks, 24 distinct `callbackId`s, no money event twice (captured 6, refunded 4, voided 1, canceled 1, declined 1, statusChange 11). Each order's callbacks match its stored captured, refunded, voided and canceled amounts. |
| X2a **new** | No plaintext return token stored | PASS | 11 tokens (6 Moyasar, 5 Tap): 0 hits in the raw bytes of `e2e.sqlite` and its WAL, 0 in any column of 6 tables |
| X2b **new** | Hosted checkout URLs only in `gccPaymentOrder.checkoutUrl` | **FAIL** | Every Tap URL and hosted-page `token=` appears only in `checkoutUrl`. One Moyasar invoice URL is also in `gccPaymentWebhookEvent.payload` of the `invoice_canceled` row (`data.url`). See finding R2-1. |
| C1 | Cleanup | PASS | Webhook `ddf72f1c-…` deleted; `listWebhooks` → 0 webhooks |
| C2 | Server log has no errors | PASS | No error-level lines |

### Round 1 → round 2 comparison

| Area | Round 1 (old engine) | Round 2 |
|---|---|---|
| Inbox labels for refund / void | `captured`/`captured` (finding 2) | `payment_refunded/refunded`, `payment_voided/voided`, `refund.REFUNDED/refunded` |
| `onPayload` `deliveryId` | `["moyasar","5927…"]` storage key (finding 1) | The provider ID: a Moyasar event UUID, `tap:charge:<id>:CAPTURED:<created>`, `tap:refund:<id>:REFUNDED:<created>` |
| Tap same-amount refund | NOTE (Tap accepted it) | PASS, allowed by the engine |
| Tap `tap_id` mismatch | pending page with `orderReferenceId` | plain pending page, no reference |
| Sweeper, redelivery, Tap decline, inbox listing | not covered | PASS |

## Round 2 findings

**R2-1. Low: the Moyasar webhook sanitizer keeps the invoice's hosted URL.**
`sanitizeMoyasarWebhookPayload` → `scrubMoyasarObject` (`src/payments/providers/moyasar/adapter.ts:339-362`)
drops `success_url`, `back_url`, `callback_url` and `source.token`/`transaction_url`, but not the
invoice's `url`. The `invoice_canceled` delivery (and presumably `invoice_expired`, which was not
observed) is stored with `data.url = https://checkout.moyasar.com/invoices/<id>?lang=en`. The schema
calls `checkoutUrl` a bearer link that is returned only to the owner, and the Tap sanitizer drops
`transaction.url` for that reason.
- Impact is small. The Moyasar URL carries no secret beyond the invoice ID, which is stored in clear
  as `providerOrderId`. In practice only canceled or expired invoices' URLs are stored this way.
  The return token is not affected (X2a).
- Repro: create a Moyasar checkout and cancel it with `POST /gcc-payments/admin/orders/:id/cancel`.
  Wait for the `invoice_canceled` delivery, then run
  `SELECT payload FROM gccPaymentWebhookEvent WHERE eventType='invoice_canceled'`. The payload contains `data.url`.
- Either add `url` to the dropped invoice fields, or document that Moyasar's URL is not a secret and
  relax the "only in `checkoutUrl`" rule for it.

**R2-2. Low: Tap refund discovery never works in the sandbox and logs a warning on every Tap order read.**
`discoverRefunds` (`src/payments/providers/tap/index.ts:262-302`) calls
`POST /v2/refunds/list {charges:[chargeId], limit:50}`.
- On the sandbox this answers HTTP 400 `{"code":"1251","description":"Refunds not found"}`, both
  for a charge with no refunds and for the paid charge of this run, which had 3 refunds. That charge
  showed all 3 in `charge.refunds.refund[]` 10 minutes later.
- Without the `charges` filter, or with a one-hour `period`, the list returns other refunds and none of ours.
- The adapter catches the error and falls back to the charge's embedded list, so no state was wrong.
  But the new "fetchOrder discovers refunds through /v2/refunds/list" path did nothing, and
  `logs.jsonl` holds 6 lines like `tap: refund discovery for chg_… failed; using the charge's refund list: Refunds not found`.
- Repro (read-only):
  `curl -s -X POST https://api.tap.company/v2/refunds/list -H "Authorization: Bearer $TAP_SECRET_KEY" -H 'content-type: application/json' -d '{"charges":["<a refunded chg_ id>"],"limit":25}'`.
- Suggest treating 1251 as an empty list, without a warning, and not relying on discovery to find
  refunds missing from the charge until it is shown to work outside the sandbox.

**R2-3. Info (carried over from round-1 finding 3): Tap orders keep `providerPaymentId = null`.** All 4 Tap
order rows have it null, including the paid ones. The admin `providerPaymentId` filter still finds nothing for Tap.

**Sandbox observations.**
- Moyasar refuses a payment whose amount differs from its invoice (M9), so `UNDERPAID` and
  `AMOUNT_MISMATCH` cannot be produced through Moyasar's sandbox.
- Tap's ACS emulator select ignores arrow keys in headless Chrome; type-ahead works.
- Tap delivered every charge webhook in this run, including the DECLINED one, with no repeat of
  round-1 finding 4.
- Tap refund webhooks again carried no `x-event-id`.

No engine bug blocked any scenario. No `src/` file was changed.

## Round 2: not covered

- **429 `PROVIDER_RATE_LIMITED` and 503 `WEBHOOK_PROCESSING`.** Neither sandbox can be made to
  rate-limit on demand. A 503 needs a second delivery to arrive while the first holds the processing
  lease, which cannot be timed against real providers.
- **`code=UNDERPAID` and `code=AMOUNT_MISMATCH` returns.** Moyasar refuses mismatched amounts (M9).
  Tap charges are created by the engine at the server price.
- **Tap `live_mode` check.** Only test keys exist.
- **Tap refund redelivery.** `server.mjs` summarized Tap deliveries by `charge.id`, but refund bodies
  carry `charge_id`, so T5 replayed only the charge delivery. Fixed in `server.mjs` after the run
  (`body.charge_id ?? body.charge?.id`) and not re-run. Moyasar refund and void redelivery were covered (R1).
- **The admin replay endpoint** (`POST /admin/webhook-events/:id/replay`) and the admin per-order
  reconcile endpoint. The sweeper and raw redelivery covered the same code paths from the outside.
- **`ensureWebhook` replacement path.** Create-then-delete when an unsuitable or unverified same-URL
  webhook exists, and `recreate`. Only `created` and `reused` were exercised. Forcing the other
  branches means leaving extra webhooks on the account mid-run.
- **Checkout expiry and retry after an expired checkout.** Invoices and charges were created with
  `expiresInMinutes: 60`. Retry after a dead checkout was covered through the Tap decline (T6c).
- **Tap void and cancel.** The adapter declares neither capability.
- **Moyasar's hosted card form.** It still does not submit headlessly, so payments went through the
  API with the publishable key, as before.
- **Callback retry after a throwing handler.** The e2e callbacks never throw.

## Round 1 (old engine, kept for comparison)

How round 1 differed: it used `agent-browser --session gccp-e2e`, the sweeper was the exported
`reconcilePending()`, and the checkout response had no `outcome` field.

### Runs

| Run | Scope | Result |
|---|---|---|
| `run-2026-12-02T20-29-51` | Moyasar | 24 PASS, 5 FAIL. All 5 failures were a harness bug: the filter read `eventType` as Moyasar's event type. Fixed, see finding 2. This run also deleted the stale webhook `0ebdf092-…`. |
| `run-2026-12-02T20-42-43` | Moyasar + Tap | 36 PASS, 1 FAIL (T3b: Tap never sent the charge webhook, see finding 4), 1 NOTE |
| `run-2026-12-02T20-48-39` | Tap | 12 PASS, 1 NOTE |

So every step passed at least once against the real sandboxes, and every Moyasar step passed in a
single clean run.

### Steps (run 20-42-43; Tap from run 20-48-39)

#### Setup
- **S0 PASS**: The tunnel serves `/payment/ping` with 200. A non-public path through the tunnel returns 404.
- **S1/S2 PASS**: Buyer and admin sign-up 200, sign-in 200, and `get-session` returns the user.

#### Moyasar
- **M0.1 PASS**: The stale webhook `0ebdf092-…` was deleted in the first run. No webhooks were left on the account.
- **M0.2 PASS**: `ensureWebhook({ url })` returned `action=created`. The verification event reached
  the engine through the tunnel and the endpoint answered 200, with the log line
  `moyasar webhook handshake handled: verified webhook fabec6b5-…`. `GET /v1/webhooks/:id` then returned `verified=true`.
- **M1.0 PASS**: A checkout with a client-sent `totalAmount` was rejected with 400 `CHECKOUT_CLIENT_FIELDS_FORBIDDEN`.
- **M1 PASS**: Checkout returned the invoice `checkoutUrl`. The stored row has `amountMinor=1000`, SAR, and the buyer as owner.
- **M2 PASS**: The invoice's `success_url` is `<base>/api/auth/gcc-payments/return/moyasar/<22-char token>`
  and its `back_url` is `…/cancel`. A publishable-key payment with `invoice_id`, card 4111…, and
  `callback_url` set to that return URL came back `initiated` with a 3DS `transaction_url`.
- **M3 PASS**: The 3DS emulator was driven with form posts and result Y. It ended in a 302 to `<return URL>?id=<payment>&status=paid&message=APPROVED`.
- **M4 PASS**: Before the return the order was `new` with `captured=0`, and no webhook had arrived
  yet. The return returned 302 to `/payment/success?orderReferenceId=…` and the order became
  `fully_captured` with `captured=1000`. So the return path did the provider read and reconciliation itself.
- **M5 PASS**: The `payment_paid` webhook was processed. Exactly one `captured` callback fired
  (`moyasar:captured:<paymentId>`), and the ledger holds that one operation.
- **M5.1 PASS**: The buyer's `GET /orders/:id` returned 200 `fully_captured` with no journals or token hash. Another user got 404.
- **M6 PASS**: The buyer calling the admin refund got 403. The admin refund of 3.00 returned 200,
  `refundId=<payment>:refund`, `succeeded`, and the order became `partially_refunded` with
  `refunded=300`. A replay with the same `merchantRefundId` returned the same response.
- **M6.1 PASS**: The `payment_refunded` webhook was processed and exactly one `refunded` callback fired (amount 300).
- **M6.2 PASS**: A second refund was refused locally with 400 `REFUND_LIMIT_REACHED`. Moyasar still shows `refunded=300`.
- **M7.1 PASS** (failed 3DS, then paid):
  - Result N: the return went to `/payment/pending`, never failure, and the order stayed `new`.
  - The `payment_failed` delivery was processed as `updated`, the order stayed `new`, and no `declined` callback fired.
  - The second attempt (Y) on the same invoice returned to `/payment/success`, and the order became `fully_captured`, 800.
  - The invoice is `paid` with attempts `[failed, paid]`. Exactly one `captured` callback fired, for the paid payment.
- **M7.2 PASS** (void):
  - A fresh 5.00 payment was voided through the admin endpoint: 200 `voided`, `voidId=<payment>:void`.
  - The order is `voided` with `voided=500`, and Moyasar shows the payment `voided`.
  - Repeating the void returned the same 200 response. A refund after the void returned 400 `REFUND_EXCEEDS_CAPTURED`.
  - The `payment_voided` webhook was processed and exactly one `voided` callback fired.
- **M7.3 PASS** (forged returns, back link, cancel):
  - None of these forged returns reached success; each ended at `/payment/pending`:
    - an unknown well-formed token with `?status=paid`;
    - the real token of an unpaid invoice with `?id=<another invoice's paid payment>&status=paid`;
    - a Moyasar token under `/return/tap/`;
    - a malformed token.
  - The order stayed `new` and no `captured` callback fired.
  - The `/cancel` back link went to `/payment/cancel`.
  - Admin cancel returned 200 `canceled`. Moyasar shows the invoice `canceled` and one `canceled`
    callback fired. A repeat cancel returned 200. The return URL then went to `/payment/cancel`, and
    paying the canceled invoice was refused by Moyasar.
- **M8 PASS**: All 8 Moyasar deliveries in this run were answered 200.

#### Tap
- **T1 PASS**: Checkout returned `transaction.url` (`checkout.tap.company`). The charge's
  `redirect.url` is `<base>/api/auth/gcc-payments/return/tap/<token>` and its `post.url` is
  `<base>/api/auth/gcc-payments/webhooks/tap`.
- **T2 PASS**: agent-browser paid the hosted page: card number, MM/YY and CVV typed with `press`,
  holder name filled, the pay button clicked, then Submit at (607,356) in the ACS emulator. The
  browser ended at `<base>/payment/success?orderReferenceId=…`.
- **T3a PASS**: The return endpoint received a hit with `tap_id=<charge id>` from the headless browser through the tunnel, and answered 302 to `/payment/success`.
- **T3b PASS in run 20-48-39** (FAIL in 20-42-43, Tap's side):
  - One charge delivery arrived, with `hashstring`, `x-event-id` and `idempotency-key`.
  - The engine verified it (200) and recorded it as `charge/CAPTURED → captured:processed`.
  - Exactly one `captured` callback fired, and the order is `fully_captured` with 300.
- **T3c PASS**: None of these forged returns reached success; each ended at `/payment/pending`:
  - the paid order's token with a tampered `tap_id`;
  - an unknown token with the real `tap_id`;
  - an unpaid charge's real return with its own `tap_id` (order stays `new`);
  - an unpaid charge's return with the paid charge's `tap_id`.
- **T4a PASS**: Refunds of 1.00 and 0.50 both returned `succeeded`, and the order is `partially_refunded` with `refunded=150`.
- **T4b NOTE**: A repeat refund of 0.50 succeeded on Tap in both runs, so 1202 and
  `REFUND_DUPLICATE_AMOUNT` did not reproduce. This is an observation about the sandbox, not an engine bug.
- **T4c PASS**: Three refund webhooks arrived with `hashstring`, were verified, and were processed.
  Three distinct `refunded` callbacks fired (100, 50, 50), and the order shows `refunded=200`. Every Tap webhook was answered 200.

#### Cleanup
- **C1 PASS**: The webhook this run registered was deleted, and `listWebhooks` now returns `[]`.
- **C2 PASS**: The server log has no error-level lines.

### Findings

1. **Low: `onPayload` gets the storage key instead of the delivery ID.** `webhooks.ts:156` passes
   `deliveryId: row.dedupKey`, so a merchant receives `"[\"moyasar\",\"5927af90-…\"]"`.
   `WebhookPayloadContext.deliveryId` is documented as the delivery ID. Repro: any verified Moyasar
   delivery with `onPayload` set. Expected: `5927af90-…` (the provider event ID).
2. **Low: the webhook inbox records only the first canonical event, and `eventType` holds the
   canonical kind.** `webhook-events.ts:81-82` sets
   `eventKind = events[0].kind` and `eventType = events[0].eventType ?? events[0].kind`. Moyasar
   events carry no `eventType`, and the adapter emits `[captured, refunded]` for
   `payment_refunded` and `[captured, voided]` for `payment_voided`. As a result:
   - refund and void deliveries are stored, and listed by `GET /admin/webhook-events`, as `captured`/`captured`;
   - `payment_failed` is stored as `updated`;
   - Moyasar's own event type is kept only inside the payload JSON.

   Repro: refund a paid Moyasar order, then list the webhook events. Expected:
   `eventType=payment_refunded`, and an `eventKind` that reflects the refund. Processing is
   unaffected, because events are only routing hints.
3. **Info: Tap orders keep `providerPaymentId = null`.** The admin `providerPaymentId` filter
   therefore finds nothing for Tap. Moyasar fills it with the paid payment ID. This may be
   intended, since the Tap charge is the payment.
4. **Sandbox: Tap did not deliver the charge webhook in run 20-42-43.** Three minutes after
   `CAPTURED`, `GET /v2/charges/:id` still showed `post.status: "PENDING"`, so Tap never attempted
   delivery. The refund webhooks to the same URL arrived within a second. In run 20-48-39 the charge
   webhook arrived 4 s before the browser return. The engine handled both orderings. When the
   webhook is missing, the return path records the payment, which is why the order was paid once
   and refunds worked. This supports running `reconcilePending()` on a schedule.
5. **Sandbox: Tap refund webhooks carry no `x-event-id` or `idempotency-key`.** Charge webhooks do.
   The adapter's fallback dedupe key `tap:refund:<id>:<status>:<created>` worked.
6. **Sandbox noise was handled correctly.** Moyasar account webhooks fired for other developers'
   test objects (`probe_*` invoices and unrelated payments). The engine acknowledged them with 200
   and stored them as `ignored`.

No engine or adapter bug blocked the run, and no workaround was needed in the harness.

### Not covered

- **Tap failed 3DS (N) and declined charges.** Each Tap payment needs about 3 minutes of browser
  automation, and the scope asked only for the paid path.
- **Tap void and cancel.** The adapter declares `void: false` and `cancelPendingCheckout: false`.
- **Moyasar's hosted invoice card form.** It does not submit headlessly, so payments went through
  the API with the publishable key, as the brief describes.
- **Other engine paths:**
  - webhook redelivery and duplicate handling: no provider redelivered during the runs;
  - the `reconcilePending()` sweeper;
  - checkout expiry and retry after a dead checkout;
  - `AMOUNT_MISMATCH`;
  - rate limits.
- **The known pre-fix issues** (create-time decline skipping `onDeclined`, partial underpayment
  redirecting to success, a throwing callback not being retried) were not exercised.
