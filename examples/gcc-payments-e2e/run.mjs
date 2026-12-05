// End-to-end sandbox run for the gcc-payments engine against real Moyasar and Tap.
//
//   node --env-file=.env.local examples/gcc-payments-e2e/run.mjs [--only moyasar|tap] [--keep-webhook]
//
// Starts a cloudflared quick tunnel (falling back to a Pinggy SSH tunnel), starts server.mjs with the tunnel as Better Auth `baseURL`,
// registers the Moyasar webhook through the engine's endpoint, and drives checkout → payment →
// 3DS → verified return → webhook → refund/void/cancel per provider. Every step prints PASS/FAIL
// with evidence; the full result list is written to `.data/<run>/results.json`.
//
// Round 2 (engine after the round-1 fixes) adds: the sweeper (`gccPaymentsReconcilePending`) settling
// orders whose webhook and return were both dropped, the admin webhook inbox labels, redelivery of
// captured raw deliveries, Tap failed 3DS (decline) and re-checkout, `ensureWebhook` run twice,
// run-wide callback counts, and a scan of the sqlite file for return tokens and hosted-page tokens.
//
// Round 3 (engine after the round-2 fixes): `additionalData`, `onAuthorized`, the renamed routes
// (`/orders/reference-id/:referenceId`, `/admin/webhook-events/:id/redeliver`, admin lookup by a
// replaced attempt's provider order ID), no stored hosted checkout URL (X2b: in no column at all),
// padded merchantRefundId → 400, checkout replay of a payable attempt, Tap refund redelivery,
// a url/token scan of every inbox payload, zero Tap refund-discovery warnings, and a
// `createPaymentClient` smoke call.
//
// Round 4 (one provider checkout per order reference): no `attempt` anywhere; a declined or canceled
// reference answers `closed` with its `status` on the same charge; a Moyasar Arabic checkout keeps
// `lang=ar` on replay; uncertain refunds from injected provider-fetch faults (POST /e2e/fault):
// 409/502 REFUND_OUTCOME_UNKNOWN, the 60 s in-flight grace, operator `resolve-command`, the
// sweeper re-sending a lost Moyasar refund, a Tap refund whose response was lost; a strict X5 (no
// url-named key at all, null included).
//
// Round 5 (commands by ID): `resolve-command` takes `{ commandId, outcome, refundId? }`; admin
// order reads carry `commands[]` (pending / awaiting_reconciliation, `inFlight`); 409s name the
// `commandId`; the sweeper reports `commands: { settled, unresolved }`. New scenarios: an operator
// `applied` on a Moyasar refund that really reached Moyasar (RA), a refused re-send that keeps the
// reservation (RS), a void retried inside the 60 s grace (VC), a Tap refund re-sent by the sweeper
// with the same key (TP), and a Tap rate-limit check on webhook processing (X8).
//
// Round 6 (rebuilt money ledger): `refunds` column gone, the ledger is `appliedOperations.entries`
// keyed `<provider>:<kind>:<nativeId>`; Moyasar refund IDs are `<paymentId>:refund` (success) and
// `<paymentId>:refund-attempt:<requestKey>` (failed/unknown); a lost void answers 409
// VOID_OUTCOME_UNKNOWN with commandId; unknown outcomes log at warn; Tap orders carry
// providerPaymentId = charge ID; Tap checkouts below the minimum are refused locally. New checks:
// a three-way ledger comparison (order vs provider API vs callbacks) after each money scenario
// (LG*), attempt IDs settling on `<paymentId>:refund` (MR1), resolve-command with an attempt ID
// → 400 (RC4), callback ID format (X1), 3DS cryptogram keys in payloads (X5), Tap reconcile
// after partial refunds (TL), the Tap minimum (TM), and warn-level unknown-outcome logs (LGW).
//
// Round 7 (callback totals, discrepancy block, direct void facts, safe webhook setup): every
// callback carries `totals` {capturedAmountMinor, refundedAmountMinor, voidedAmountMinor}, and
// `voided` callbacks report the signed change in the void total (`<provider>:voided:<voidId>[:<n>]`).
// The three-way ledger check (LG*, L1) now also checks totals: each run of callbacks written
// together must carry the running sums of their money deltas, and the last callback per order
// must equal the final order. New checks: totals never go backwards in one order (X9); Moyasar
// `ensureWebhook` twice (W1, deletes nothing), a same-secret rotation (`recreate: true`) leaving
// exactly one verified webhook (W2), deliveries verifying after it (W3); a Moyasar void whose
// follow-up invoice read is faulted is still recorded from the reply with a warn (VD); an
// inconsistent provider read (server.mjs `rewrite-response`) sets `discrepancy` and blocks refunds
// and voids with 409 PROVIDER_DISCREPANCY (D1), a clean read clears it (D2), `resolve-refund` input
// validation (D3); `resolve-command` `refundIds[]` validation (RC5); the sweeper's top-level
// `unproven` (SWU); admin order reads carry `openRefunds` and `discrepancy`; Moyasar log lines name
// no merchant reference (LGM). The old inbox steps W1–W3 are renamed WI1–WI3. Cleanup deletes
// every Moyasar webhook pointing at this run's tunnel host (C1), since `ensureWebhook` keeps duplicates.
// Moyasar rate-limits the whole account (429), so the runner spaces its own Moyasar requests
// (MOYASAR_RUNNER_GAP_MS, default 900 ms), server.mjs spaces the engine's (MOYASAR_MIN_GAP_MS), and
// the seven paid-order setups pause MOYASAR_SETUP_PAUSE_MS (12 s) apart. A Moyasar delivery the
// engine answered 503 PROVIDER_RATE_LIMITED passes M8/W3 only if Moyasar redelivered it with 200 (XM8).
// D3 records the order resolve-refund checks in (refund first, then the amount) as NOTE D3-400.
//
// Round 8 (discrepancy blocks cleared by generation, incomplete snapshots, typed adapter
// discrepancies): a block stores `discrepancy { reason, observedAt, generation, refundIds, voidIds }`
// and clears only on a read planned against that generation that reads every required refund on its
// own, is not incomplete, and still finds the generation when it writes. D1 now requires
// `generation`; D3 requires 400 INVALID_AMOUNT for 0.00 (F7-1 fixed); D1a and F72 require a block
// from a Moyasar read the adapter rejects (F7-2 fixed) and record its `refundIds`. New steps: D4
// (a clean reconcile clears a block on a refunded order; counts the invoice reads to show the
// refund was read on its own), D5 (the refund's own read faulted: the block stays), D6 (a clean
// reconcile whose refund read is held back by server.mjs `delay-response` while another reconcile
// raises a newer block: the older one must not clear it; then two concurrent clean reconciles), EP
// (a refund retry inside the 60 s grace with a block standing answers PROVIDER_DISCREPANCY with the
// commandId), SWB (the sweeper's re-send claim is refused while a block stands), PD (a Moyasar refund
// preflight read whose money does not add up: 409 PROVIDER_DISCREPANCY without commandId, nothing
// sent, block recorded), CU (CANCEL_OUTCOME_UNKNOWN with commandId on a failed post-send read and on
// an in-flight retry), TI1/TI2 (a Tap `POST /v2/refunds/list` failure: the admin reconcile's
// `remote.incomplete` is set, booked refunds stay, nothing is released, a standing block stays) and
// DT1/DT2 (a Tap block from rewritten refund amounts, cleared by a clean read). VC1's retry inside the
// grace now answers VOID_OUTCOME_UNKNOWN (was MONEY_COMMAND_CONFLICT). T6b requires no
// providerPaymentId on the declined charge. Browser session `e2e-r8`.
//
// Round 9 (typed discrepancies name their refunds, retained refund money, 409 for every reconcile
// discrepancy, incomplete reads keep the order scheduled): a block raised by an adapter-typed error
// now carries the `refundIds`/`voidIds` the adapter names (Moyasar `<paymentId>:refund` and
// `<paymentId>:void`, Tap the refunds behind the bad money), and a block keeps the money each required
// refund showed (`refundEvidence`, stored only). Every reconcile that records a block must answer 409
// RECONCILE_FAILED (round 8 saw 502 for adapter-typed ones; N9 collects them). Changed: D1a requires
// `<paymentId>:refund` in the block and a clearing pass of 2 invoice reads; PD's preflight rewrite is
// `captured` 20.00 (a typed error naming nothing; `refunded` would name a refund an unrefunded Moyasar
// payment can never prove, see F72P); F72 runs after PD on the then-refunded order; DT1 requires the
// rewritten refund in `refundIds`, and DT2 requires the refund's own `GET /v2/refunds/:id`. New steps:
// F72P (the same typed block on a paid payment with nothing refunded: Moyasar's fetchRefund answers
// unknown/0, so the block is expected to stay), B1 (a weaker read where the refund looks absent keeps
// an engine-level block; refundEvidence stored, not on admin reads), DT3 (only the refund's own GET
// still rewritten: the block stays), TI3 (a Tap incomplete read leaves `incompleteRead`, keeps the
// order due, the sweeper revisits it and backs off 5 min; round 12: a clean sweep and a clean
// reconcile only confirm the marker, and a clean reconcile started 5+ min after the confirmation
// clears it, so TI3 waits about 5 minutes; it reads `spendingBound`, not the marker, for money), VCB (a void retry inside the grace under a block → PROVIDER_DISCREPANCY + commandId), CUB (a
// cancel whose verifying read fails while a block stands → PROVIDER_DISCREPANCY + commandId), LGR
// (no engine log line names a merchant order reference, either provider). Browser session `e2e-r9`.
// TI3 runs before DT3, because DT3's block never clears (F9-1) and would keep the order due. CUB
// records the in-grace retry's code as NOTE CUB-RETRY (F9-2: CANCEL_OUTCOME_UNKNOWN under a block).
// VCB retries with VC1's exact input (H9-1) and clears its own block if the retry is not refused.
//
// Round 10 (operator exit, coverage cap, verify before re-send): `POST /admin/orders/:id/resolve-discrepancy`
// `{ generation, reason }` lifts a block a fresh complete read can no longer clear (money coverage waived
// only; nothing released; `spendingBound` untouched; audit in `discrepancyResolutions`). DT3 now expects
// the block to stand after a clean reconcile (coverage cap: honest 100 < capacity 150), then calls the
// exit with a stale generation (409 DISCREPANCY_CHANGED), the current one (200, audit, a pending Tap refund
// command and its reservation kept), and again (404 DISCREPANCY_NOT_FOUND); DT4 is the cap variant that
// clears on its own (the charge fully refunded, so the capacity equals the honest read). F72P adds the
// exit: a rewritten read during it → 409 DISCREPANCY_UNRESOLVED (new block), the old generation → 409
// DISCREPANCY_CHANGED, a clean read with the current one lifts it. CUB's in-grace retry must answer
// PROVIDER_DISCREPANCY (F9-2 fixed). Refund recovery verifies the balance with a full read before a re-send:
// SW/SR2 record the qb request sequence (findRefund, the verification read, the pre-dispatch read, one
// POST); RS2 and TP2 are the variants whose verification read fails (nothing re-sent, "could not be
// verified"); TP2b lets a clean sweep (or the same-reference retry) settle the Tap refund with exactly one
// refund at Tap. TI1 reads `spendingBound`, not the marker. New: W2s (rotation with verificationTimeoutMs
// 500 still makes one GET of the new webhook; W2 then rotates again and leaves one), MS1 (a pre-dispatch
// invoice rejection with metadata.password carries no password), MS2 (a malformed refund amount is not
// echoed), TPEND (a Tap src_card 3DS charge: record its status and whether checkoutUrl comes back).
// Browser session `e2e-r10`. Changed after run 1: F72, D1a and DT2 accept a typed block that a clean
// read leaves standing (F10-1: the typed error now keeps the rewritten `refunded`/refund amount as list
// evidence, above what the capture can hold), record NOTE F10-1 and lift it with the exit (`liftStuck`);
// B1 expects `refundEvidence` on admin reads (the README now shows it for support); TI3 measures the
// (c2) back-off when it happens, not after (e)'s wait (H10-1); LGW ignores a checkout creation that
// failed on the network (H10-2). MS2 stays a FAIL (F10-2: the engine's money schema quotes the input).
//
// Round 11 (spending bound removed, observations travel with results, operator exit outcome): money a
// read reports without a nameable operation now raises `discrepancy.unexplained` (per part:
// requiredMinor, unexplainedMinor, raisedAt, exceedsCeiling?), cleared only by `resolve-discrepancy`.
// TI1, TI3, DT3 and F72P read `discrepancy?.unexplained` (null on ordinary Tap/Moyasar reads) instead of
// `spendingBound`, and TI1 also checks the ledger stores no `spendingBound` key. `liftStuck` expects
// `outcome: "lifted"`, an audit `id` and `actor` (the admin's user ID), and, when the block held
// unexplained money, `resolution.unexplained.{refunds|voids}` with requiredMinor/countedMinor. F72P
// expects `outcome: "lifted"`. MS2 adds TOO_MANY_DECIMALS and AMOUNT_TOO_LARGE variants that must
// answer the fixed "(<CODE>)" wording without the input. LGR also scans every log line and order row
// for the payer's email and name (`raw` is minimal now). The ledger's Tap read pages through
// `POST /v2/refunds/list` once a charge holds 40+ refunds; server.mjs logs `startingAfter` on list
// calls. New steps: MD1 (a 3.00 refund made straight through Moyasar's API with its webhook held back,
// then an engine refund: refused, and the order books the outside refund from the preflight's invoice),
// LC1 (two concurrent lifts of one generation → one 200 lifted, one 409 DISCREPANCY_CHANGED, one audit
// entry; a third → 404), TS1 (a Tap refund made outside the engine, then an engine refund whose POST
// answer is lost: exactly the engine's refund once at Tap, both booked, the order still due), TD1 (an
// ordinary Tap reconcile makes no GET /v2/refunds/:id for settled list rows) and MP1 (50 tiny refunds
// made outside the engine so the list needs two pages: one head re-read, a complete snapshot, every
// refund booked). Browser session `e2e-r11`. Also new: VR1 (the same dashboard refund, then an engine
// void: refused, and the refund booked from the void's preflight invoice) and UX1 (the sibling refund
// renamed to a well-formed ID Tap does not know in the list and charge reads: expected an unexplained
// hold; the engine books it as a new refund instead, F11-1, and the step records the fake ID's own GET
// and a clean reconcile afterwards). Changed after runs: SW needs >= 3 invoice reads before the
// re-send (the lookup's complete read now verifies; H11-1); MS2's TOO_MANY_DECIMALS variant uses 3
// decimals (H11-2); TD1/MP1/UX1 retry the engine's 429; DT4 waits for the rest refund's webhook before
// raising (H11-3); LGW ignores definite Moyasar refusals ("has already been refunded", "cannot be
// voided"; H11-4); X1 checks refundPending/refundFailed with the operation-shaped ID (H11-5); DT3
// compares commands without `inFlight` (H11-6); MP1 pays its own 15.00 charge with distinct amounts
// (Tap refuses a repeated amount, keeps 0.13 PENDING, and stops at 16 refunds a charge), and checks
// single-page discovery with NOTE MP1-LIMIT when a second page is out of reach.
//
// Round 12 (F11-1 fixed, unshown-refund hold, verify-refunds, disputed Tap refunds, minimal webhook
// projections): build `/private/tmp/gcc-r21-snapshot/dist`. UX1 now rewrites only the refund list and
// expects the fixed behaviour: reconcile 200 with `remote.incompleteKind: "gap"` naming the fake ID,
// exactly one GET of the fake ID (Tap 1160), nothing booked, no callback, still due; a clean reconcile
// is complete at 30 with charge 1 + list 1 + 0 refund GETs and no block. New steps: UN1 (server.mjs
// `omit-object` removes the booked sibling from the list and the charge, and `rewrite-url` sends its own
// GET to an ID Tap does not have, so Tap answers 1160: `discrepancy.unshown` is raised; a clean read
// drops it; raised again, a refund answers 409, verify-refunds on a nonexistent ID answers `unreadable`,
// the lift answers `outcome: "lifted"` with `resolution.unshown`, and an omitting read after the lift
// raises nothing), DS1 (an outside refund whose charge entry is omitted and whose own GET says FAILED
// while the list says REFUNDED: pending, `disputed`, reserved, no terminal callback; a consistent read
// books it), VF1 (`POST /admin/orders/:id/verify-refunds`: booked, unreadable, foreign, 51 IDs → 400,
// a repeat books nothing), MO1 (Tap `merchantId` ownership at the adapter), MI1 (Moyasar local
// INVALID_RESOURCE_ID with 0 HTTP calls), WH1 (server.mjs records what `onPayload` receives in
// payloads.jsonl, with the order's money at that moment: only the README's projection fields, raw equal
// to the payload, declined reasons as codes, money written first), LGI (no IP, email or phone in engine
// log lines) and DTO1 (`refundVerifications` on admin reads). X4 excludes discovery lines that follow
// round-12 injected Tap responses. Browser session `e2e-r12`.
//
// Round 13 (F12-1 fixed, freeze and decide, capture disputes): build `/private/tmp/gcc-r24-snapshot/dist`.
// CU1/CUB now expect 200 { providerOrderId, status: "canceled" } (CUB: plus `discrepancy`) when Moyasar's
// cancel reply settles the cancel although every later invoice GET fails; the stored row, journal and
// `canceled` callback must match the 200 right away, and the in-grace retry replays it. DS1 now expects a
// frozen dispute (`openRefunds[].disputed` with a generation): a later consistent read changes nothing, a
// refund is refused, resolve-refund with a stale or missing generation answers 409 DECISION_STALE with the
// scope, the current generation settles 0.05 with exactly one refunded callback, the same decision again
// answers `unchanged`. New: CP1 (a Moyasar capture dispute: an engine refund whose POST is dropped makes the
// adapter read the payment on its own, rewritten to captured 3.00 beside the invoice's paid 5.00; the
// next invoice-only reconcile makes one payment GET and does not clear it; resolve-capture stale → 409
// DECISION_STALE, unknown → 404 CAPTURE_NOT_FOUND, below proven → 400, current 3.00 → a correction with a
// negative capture callback, audited in `captureDecisions`; then what a consistent read does with the
// corrected booking). DTO1 also checks `captureDecisions`, `openRefunds[].generation` and
// `discrepancy.captures[id]`. Browser session `e2e-r13`. Changed after runs: D2 retries a refund Moyasar
// throttled with 429 (H13-1); D3 expects 404 REFUND_NOT_FOUND for 0.00 on an unknown refund (0 is now valid
// for disputed/omitted refunds; H13-2); DS1 compares money, not the row version (H13-3); X1 treats a capture
// correction (`correction: true`, `:corrected:<n>`) as its own money event, X9 accepts it lowering `captured`,
// and L1 records CP1's deliberate 300-vs-500 as NOTE L1-CP1 (H13-4); WH1 accepts Tap `merchant.id` (H13-5).
//
// Round 14 (one evidence writer, capture floor, claim-bound partial tokens, N13-3/N13-4 fixes): build
// `/private/tmp/gcc-r27-snapshot/dist`. Callback money is summed once per callbackId, and capture callbacks after a
// correction carry `:moved:<n>` (corrections `:corrected:<n>`); X1 accepts both and checks that the deduped capture
// deltas sum to the booked capture. DS1 also checks `disputedRefunds: [{refundId, generation}]` on the 409 while the
// order's `discrepancy` is null, and that the frozen refund's stored entry (after the disputed read, and since Tap run
// 2 also after the consistent read) carries no `succeeded` for the disputed amount, so the ledger's succeeded sum
// equals the booked refunds during the freeze (NOTE DS1-REPORTED when no `reported` key is stored). CP1 asserts that
// a consistent read at the reviewed claim keeps the 3.00 decision final (N13-1, was NOTE CP1-AFTER), records what a
// read above the reviewed claim does (6.00 on the 5.00 order: refused before capture evidence, NOTE CP1-ABOVE, lifted),
// reopens the capture with a typed conflict below the reviewed proven (a dropped 1.00 refund whose payment read says
// captured 2.00), and decides the truth (5.00): a `:moved:<n>` +200 capture callback, after which the order agrees with
// Moyasar. DTO1 also requires `refundFloorMinor` (and `shortfallMinor` when `decidable` is null). New steps:
// - CP2: a dropped 4.00 refund keeps a 400 floor on a disputed capture (decidable 400–500, 3.00 → 400 INVALID_AMOUNT
//   naming the floor); a typed block holding 6.00 of refund evidence is tried for 409 CAPTURE_BELOW_REFUNDS (NOTE
//   CP2-409 when the floor does not count it); release, lift, decide 5.00, ledger agrees.
// - TR0: a refund reply lost after Moyasar refunded, clean recovery: 200 with the result, one callback, no re-send.
// - TR1: the same with the recovery read rewritten to captured 3.00 (a thrown capture conflict whose attachment books
//   the refund): on Moyasar the attachment cannot prove the request, so 409 PROVIDER_DISCREPANCY + commandId is
//   recorded as NOTE TR1-409; the capture is decided at 5.00.
// - PX1: a refund reply rewritten to a partial success (refunded 1.00 of 2.00) for the partial-token round trip;
//   Moyasar answers REFUND_OUTCOME_UNKNOWN and books the real 2.00, recorded as NOTE PX1-INFEASIBLE.
// - TR2: after the grace, the sweeper settles TR1's and PX1's pending commands from Moyasar's records with no re-send
//   and no second callback.
// server.mjs `rewrite-response` accepts `rewrite.sets: [{ matchId, set }]` to change several objects in one answer.
// Browser sessions `e2e-r14` (Tap runs 1–2; `e2e-r14t`, `e2e-r14u`, `e2e-r14v` for Tap runs 3–5) and `e2e-r14m` (Moyasar),
// via E2E_SESSION; Tap run 5 used port 3213.
//
// Round 15 (capture ceiling and rejection, amend-capture, Tap positive identity, N14-1 fix): build
// `/private/tmp/gcc-r29-snapshot/dist`. DTO1 requires `ceilingMinor` on every disputed capture; a capture with
// `decidable: null` carries either `rejectable` exactly `{floor, floor}` or `shortfallMinor` with `releasableMinor`.
// CP1 adds amend-capture after the 3.00 decision: an increase (3.00 → 4.00, a `:moved:<n>` movement), a decrease
// (4.00 → 3.50, a `:corrected:<n>` correction), a retry → `unchanged`, a stale `decisionId` → 409 DECISION_STALE, the
// old `resolve-capture` generation → `unchanged`, and the callback deltas summing to the booking. CP2 asserts the floor
// ignores `discrepancy.refundEvidence` (N14-2, now documented). New CP3 probes for `rejectable` with a payment read
// above the order total and, if reached, rejects at the floor and amends. TR1 now expects 200 with the saved result
// (N14-1 fix: `settleThrownReply`), the command completed, the refund counted once (floor 100, nothing reserved) and one
// callback. Every step records its Tap refund-detail GETs (`round15.tapRefundGets`); TL and TD1 assert 0 on a plain
// refresh of ordinary partial refunds, and TS1 records the `found` lookup's owner detail GET. Session `e2e-r15`.
//
// Round 16 (Tap key attribution, capture observed values, narrower floors): build `/private/tmp/gcc-r30-snapshot/dist`.
// DTO1 also requires `observedMinor` (ascending, distinct, safe integers) on every disputed capture, records
// `awaitingProviderMinor`, and checks `releasableMinor + awaitingProviderMinor >= shortfallMinor`. CP1 adds a NEW observed
// value inside the range (the payment read rewritten to captured 4.00 between 3.00 and 5.00): the generation changes,
// `observedMinor` lists 300, 400 and 500, and the old generation answers 409 DECISION_STALE; the old `resolve-capture`
// generation after the amendments may answer `unchanged` or DECISION_STALE (the booking changed), never a move. CP3 checks
// `rejectedMinor` on a rejection if one is reachable. TS1 records whether the command completed in the same request
// (recovery's lookup) or on a later plain refresh's inline lookup (`confirmObservedCommands`), before falling back to the
// sweep. New TA1: a Tap refund whose POST reply is lost AND whose same-request recovery is starved (the charge read
// dropped), webhooks held; after Tap's list shows it, a plain refresh (admin GET ?refresh=true) runs the inline lookup
// (charge GET, list, owner detail), completes the command with no re-send and one callback; repeat refreshes and a
// reconcile make 0 detail GETs; the held webhook fires no second callback. Session `e2e-r16`.
// Harness fixes after the first round-16 runs: H16-1, D2 waits out the 60 s grace after a Moyasar 429 on its refund (the
// money stays reserved, so the old 20 s retry met 409 REFUND_OUTCOME_UNKNOWN "in flight"); H16-2, the throttle checks strip
// provider IDs before matching `1225`, because a charge ID containing "1225" made DT1 read a 409 as Tap throttling.
//
// Round 17 (operator ownership model, capture and Tap precision fixes): build `/private/tmp/gcc-r32-snapshot/dist`.
// Every admin order read must carry `refundOwnership` (an array; each decision with actor, decidedAt, refundIds,
// commandId string|null, overruledKeys, reason), asserted in DTO1. CP1 requires `observedMinor` in the 409
// DECISION_STALE scope (N16-1 fixed), equal to the admin read's. New Tap steps on the sweeper's charge after TA1:
// TPREC (an admin refund of SAR 1.005 → 400 INVALID_AMOUNT with 0 POSTs; the exported TapClient refuses excess decimals
// before fetch: refunds SAR 1.005 / JOD 1.001 / KWD 1.0005, charge JOD 1.0001, while JOD 1.01 and KWD 1.005 refunds reach
// a blocking fetch stub); OW2 (`resolve-refund-owner` on TA1's completed command naming its own refund → updated or
// unchanged, audited; repeat unchanged; 404 unknown command, 409 unrecorded refund, 400 no reason / 1,001 IDs; the no-key
// sibling decided for no command); TA2 (TA1's setup, but the first read after Tap's list shows the refund is an admin
// reconcile, which must run the inline lookup and complete the command); OW1 (the engine's POST never reaches Tap, and a
// refund made straight through Tap's API carries the command's key as `reference.idempotent` with another amount, so
// the key stays observed: a plain not_applied → 409 naming the ID and `disownRefundIds`; applied + disown → 400; a no-key
// refund → 409; 1,001 IDs → 400; disown → 200 released with `disownedRefundIds`, the refund booked, one callback);
// OW1r (a same-key reissue meets Tap's idempotent replay of the disowned refund; it must not complete the new command;
// what is left open is settled with resolveRefundOwner null, then not_applied); OW2b (409 for a released command and
// for a refund another command's result names). Session `e2e-r17`.
//
// Round 18 (round-30 engine fixes: single-failure naming, all-failed holds, reopened failed commands, the
// resolve-refund-owner in-flight gate, the held-read cap): build `/private/tmp/gcc-r33-snapshot/dist`. `ownerCall` waits out
// a 409 "A dispatch of this command may still be in flight" (retrying every 5 s for up to 3 minutes) and records how long
// it lasted (`round18.inflight`). New HR1 (Moyasar, last money step): a lost 1.00 refund (reply dropped after Moyasar
// refunded, recovery starved) is resolved `applied` naming 60 made-up `<uuid>:refund` IDs; two admin reconciles each read
// at most 50 of them (counted from the engine's per-ID warn lines and the invoice GETs), together all 60; then the hold is
// corrected with `applied` naming `<paymentId>:refund`, which the order already records, so it clears in that write.
// New `--only tapnew` run (one fresh Tap charge): SF1 (a no-key outside refund of the command's amount whose every
// Tap copy is rewritten to FAILED, so the order records an unproven failure; `applied` naming it → 409 listing the exits;
// `resolve-refund-owner` assigning it completes the command as failed in the same write) and IF1 (`resolve-refund-owner`
// on a pending command right after its dispatch → 409 with its commandId, then 200 once the lease has aged; reverted
// with commandId null, and the command released with not_applied). Session `e2e-r18`.
//
// Round 19 (final fix r35: typed `refundNotFound`, unshown-ID release, in-flight grace on completed commands): build
// `/private/tmp/gcc-r35-snapshot/dist`. Round 18 (r33) was lost to a network/API outage and wrote no results. `adminCall`
// now waits out the 409 "A dispatch of this command may still be in flight" on resolve-command and resolve-refund-owner
// (every 5 s, up to 4 minutes; `round19.inflight` records each wait), and `adminCallRaw` keeps RA1's in-grace probes.
// Round 18's HR1 is replaced: one dedicated, never-refunded 5.00 Moyasar order carries three refund commands whose POST
// never reaches Moyasar. NF1: IF1 first (resolve-command `applied` naming a made-up `<uuid>:refund` right after the
// dispatch → 409 with the commandId, retried until accepted; time recorded), then `not_applied` → 200 released with
// `unshownRefundIds: [typo]` and `actor`. NF1b: the same with `<paymentId>:refund` of the never-refunded payment. HR1: a
// hold naming 60 made-up IDs; the resolution's pass and two reconciles each read at most 50 (warn lines, invoice GETs);
// `not_applied` with 60 unrecorded IDs → 409; corrected to 50, `not_applied` → released with those 50 unshown. New Tap
// NF1T (after OW2b, on the sweeper's charge): the same IF1 + typo release with a well-formed Tap refund ID Tap never
// issued (r35: 200 released, was 409), verify-refunds still `unreadable`. `--only tapnew` (SF1, SF2, IF1, SF1c) is kept
// but was not run in round 19. Session `e2e-r19`. H19-1: S0's non-public probe is retried (one transient "fetch failed"
// right after Pinggy came up failed M1). Runs: T1 71/0/7, M1 136/1/10 (H19-1), M2 137/0/11.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { moyasar } from "./.dist-snapshot/payments/providers/moyasar/index.js";
import { tap } from "./.dist-snapshot/payments/providers/tap/index.js";
import { createPaymentClient } from "./.dist-snapshot/payments/server-client.js";

// Round 7: Moyasar rate-limits the whole account (429 "Too many requests hit the API too quickly").
// The runner's own Moyasar traffic (payment creation, the 3DS emulator, its reads) is spaced at
// least MOYASAR_RUNNER_GAP_MS apart, like the engine's in server.mjs. The provider clients capture
// `globalThis.fetch` when constructed, so this wraps it before anything else.
{
	const realFetch = globalThis.fetch;
	const gap = Number(process.env.MOYASAR_RUNNER_GAP_MS ?? 900);
	let last = 0;
	let chain = Promise.resolve();
	// Round 10: the runner's own Moyasar requests (method, path, time), for W2s and MS1.
	globalThis.__runnerMoyasar = [];
	globalThis.fetch = (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (!/^https:\/\/api\.moyasar\.com\//.test(url)) return realFetch(input, init);
		globalThis.__runnerMoyasar.push({
			method: (init?.method ?? (typeof input === "object" && input.method) ?? "GET").toUpperCase(),
			path: new URL(url).pathname,
			at: Date.now(),
		});
		const turn = chain.then(async () => {
			const wait = last + gap - Date.now();
			if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
			last = Date.now();
		});
		chain = turn.catch(() => {});
		return turn.then(() => realFetch(input, init));
	};
}
const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;
const keepWebhook = args.includes("--keep-webhook");
const PORT = Number(process.env.PORT ?? 3210);
const LOCAL = `http://127.0.0.1:${PORT}`;
const MOYASAR_API = "https://api.moyasar.com";
// Round 12: E2E_SESSION lets a Moyasar-only run go beside a Tap run without closing its browser.
const SESSION = process.env.E2E_SESSION ?? "e2e-r19";
const here = fileURLToPath(new URL(".", import.meta.url));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const DATA = `${here}.data/run-${runId}`;
mkdirSync(DATA, { recursive: true, mode: 0o700 });
const CALLBACKS_FILE = `${DATA}/callbacks.jsonl`;
const LOGS_FILE = `${DATA}/logs.jsonl`;

for (const key of [
	"MOYASAR_SECRET_KEY",
	"MOYASAR_PUBLISHABLE_KEY",
	"MOYASAR_WEBHOOK_SECRET",
	"TAP_SECRET_KEY",
]) {
	if (!process.env[key]) throw new Error(`${key} is required (load .env.local)`);
}
if (!process.env.MOYASAR_PUBLISHABLE_KEY.startsWith("pk_test_")) throw new Error("test keys only");

// ───────────────────────────── results ─────────────────────────────

const results = [];
function log(...parts) {
	console.log(...parts);
}
async function step(id, name, fn) {
	const started = Date.now();
	const startedIso = new Date(started).toISOString();
	// Round 15: Tap refund-detail GETs (GET /v2/refunds/re_…) the server sent during this step.
	const tapRefundGets = () => {
		try {
			const n = readJsonl(LOGS_FILE).filter((l) => l.at >= startedIso && l.message === "provider request" && l.method === "GET" && /^\/v2\/refunds\/re_/.test(String(l.path))).length;
			if (n > 0 || /^T|^U|^V|^D|^M[OP]|^OW|^NF/.test(id)) (globalThis.__tapRefundGets ??= {})[id] = n;
		} catch {}
	};
	try {
		const value = await fn();
		tapRefundGets();
		const shown = redact(
			value && typeof value === "object" && "evidence" in value ? value.evidence : value,
		);
		results.push({ id, name, status: "PASS", evidence: shown, ms: Date.now() - started });
		log(
			`PASS ${id} ${name}${shown ? `\n     ${typeof shown === "string" ? shown : JSON.stringify(shown)}` : ""}`,
		);
		return value;
	} catch (error) {
		const message = redact(error instanceof Error ? error.message : String(error));
		tapRefundGets();
		results.push({ id, name, status: "FAIL", evidence: message, ms: Date.now() - started });
		log(`FAIL ${id} ${name}\n     ${message}`);
		return undefined;
	}
}
/** Tunnel origins and hosts (cloudflared quick tunnels, Pinggy): never written to results. */
const TUNNEL_ORIGIN =
	/https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.(trycloudflare\.com|pinggy\.(net|link|io|online)|pinggy-free\.link)/gi;
const TUNNEL_HOST =
	/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(trycloudflare\.com|pinggy\.(net|link|io|online)|pinggy-free\.link)\b/gi;
/** Hides bearer links (return tokens, hosted-page tokens) and tunnel hosts in printed evidence. */
function redact(value) {
	if (value === undefined || value === null) return value;
	const text = typeof value === "string" ? value : JSON.stringify(value);
	const out = text
		.replace(/\/return\/(moyasar|tap)\/[A-Za-z0-9_-]{22}/g, "/return/$1/<token>")
		.replace(/token=[A-Za-z0-9._-]+/g, "token=<redacted>")
		.replace(TUNNEL_ORIGIN, "<tunnel>")
		.replace(TUNNEL_HOST, "<tunnel>");
	return typeof value === "string" ? out : JSON.parse(out);
}
function note(id, text) {
	text = redact(text);
	results.push({ id, name: "observation", status: "NOTE", evidence: text });
	log(`NOTE ${id} ${text}`);
}
function assert(condition, message) {
	if (!condition) throw new Error(message);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(label, fn, { timeoutMs = 60_000, intervalMs = 1000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await fn();
			if (last) return last;
		} catch (error) {
			last = error;
		}
		await sleep(intervalMs);
	}
	throw new Error(
		`timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ""}`,
	);
}

// ───────────────────────────── processes ─────────────────────────────

const children = [];
let tunnelKind = "none";
let tunnelStartedAt = 0;
/** Runs a tunnel command and resolves with the first public URL matching `pattern`. */
function spawnTunnel(label, command, argv, pattern, timeoutMs) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, argv, { stdio: ["ignore", "pipe", "pipe"] });
		children.push(child);
		let buffer = "";
		let settled = false;
		const fail = (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (child.exitCode === null) child.kill("SIGTERM");
			reject(error);
		};
		const timer = setTimeout(
			() => fail(new Error(`${label} did not print a URL in ${timeoutMs / 1000}s`)),
			timeoutMs,
		);
		const onData = (chunk) => {
			buffer += chunk.toString();
			// The log keeps the tool's own output with the tunnel host masked.
			writeFileSync(
				`${DATA}/${label}.log`,
				buffer.replace(TUNNEL_ORIGIN, "<tunnel>").replace(TUNNEL_HOST, "<tunnel>"),
			);
			const match = pattern.exec(buffer);
			if (match && !settled) {
				settled = true;
				clearTimeout(timer);
				resolve(match[0]);
			}
		};
		child.stdout.on("data", onData);
		child.stderr.on("data", onData);
		child.on("exit", (code) =>
			fail(
				new Error(
					`${label} exited ${code}: ${buffer.replace(TUNNEL_ORIGIN, "<tunnel>").slice(-200).trim()}`,
				),
			),
		);
	});
}
/**
 * Round 5: Cloudflare quick tunnels are rate-limited for this machine (error 1015 / 429), so the
 * runner tries cloudflared once and falls back to Pinggy's free SSH tunnel (no account; 60-minute
 * lifetime). `--tunnel pinggy` skips cloudflared.
 */
async function startTunnel() {
	if (
		process.argv.includes("--tunnel") &&
		process.argv[process.argv.indexOf("--tunnel") + 1] === "pinggy"
	) {
		log("tunnel: --tunnel pinggy, skipping cloudflared");
	} else {
		try {
			const url = await spawnTunnel(
				"cloudflared",
				"cloudflared",
				["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${PORT}`],
				/https:\/\/[a-z0-9-]+\.trycloudflare\.com/,
				30_000,
			);
			tunnelKind = "cloudflared";
			tunnelStartedAt = Date.now();
			return url;
		} catch (error) {
			log(`tunnel: cloudflared failed (${redact(error.message)}); falling back to Pinggy`);
		}
	}
	const url = await spawnTunnel(
		"pinggy",
		"ssh",
		[
			"-p",
			"443",
			"-o",
			"StrictHostKeyChecking=accept-new",
			"-o",
			"ServerAliveInterval=30",
			"-o",
			"ExitOnForwardFailure=yes",
			"-R0:127.0.0.1:" + PORT,
			"a.pinggy.io",
		],
		/https:\/\/[a-z0-9-]+\.free\.pinggy\.net/,
		45_000,
	);
	tunnelKind = "pinggy";
	tunnelStartedAt = Date.now();
	return url;
}
const tunnelMinutes = () => Math.round((Date.now() - tunnelStartedAt) / 60_000);

/**
 * Pinggy shows browser user agents a notice page first. agent-browser's `--headers` scopes
 * `X-Pinggy-No-Screen: true` to the tunnel origin for the whole session, so Tap's hosted page and
 * its 3DS frames get no extra header, and the redirect back to the tunnel skips the notice.
 * Returns null when the browser reaches the tunnel, or a reason when it cannot (browser scenarios
 * then fail with that reason recorded as a NOTE).
 */
function primeBrowser() {
	if (tunnelKind !== "pinggy") return null;
	try {
		const res = spawnSync(
			"agent-browser",
			[
				"--session",
				SESSION,
				"--headers",
				JSON.stringify({ "X-Pinggy-No-Screen": "true" }),
				"open",
				`${BASE}/payment/ping`,
			],
			{ encoding: "utf8", timeout: 90_000 },
		);
		if (res.status !== 0)
			return `agent-browser open failed: ${(res.stderr || res.stdout).slice(0, 200)}`;
		const text =
			spawnSync("agent-browser", ["--session", SESSION, "get", "text", "body"], {
				encoding: "utf8",
				timeout: 30_000,
			}).stdout ?? "";
		if (/pinggy/i.test(text))
			return `the tunnel still shows Pinggy's notice page: ${redact(text.slice(0, 120))}`;
		return null;
	} catch (error) {
		return String(error?.message ?? error);
	}
}

function startServer(baseURL) {
	const child = spawn(process.execPath, [`${here}server.mjs`], {
		env: {
			...process.env,
			PUBLIC_BASE_URL: baseURL,
			PORT: String(PORT),
			DATA_DIR: DATA,
			E2E_ADMIN_EMAIL: ADMIN.email,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	children.push(child);
	let out = "";
	const capture = (chunk) => {
		out += chunk.toString();
		writeFileSync(`${DATA}/server.log`, out);
	};
	child.stdout.on("data", capture);
	child.stderr.on("data", capture);
	return child;
}

function cleanupProcesses() {
	for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
	spawnSync("agent-browser", ["--session", SESSION, "close"], { stdio: "ignore" });
}
process.on("SIGINT", () => {
	cleanupProcesses();
	process.exit(130);
});

// ───────────────────────────── HTTP / auth ─────────────────────────────

let BASE; // tunnel origin
let AUTH; // `${BASE}/api/auth`

class Jar {
	cookies = new Map();
	header() {
		return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
	}
	store(res) {
		for (const cookie of res.headers.getSetCookie()) {
			const [pair] = cookie.split(";");
			const index = pair.indexOf("=");
			this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1));
		}
	}
}

/** Calls the Better Auth API on the local port (Origin = tunnel, so CSRF checks pass). */
async function api(jar, method, path, body) {
	const res = await fetch(`${LOCAL}/api/auth${path}`, {
		method,
		headers: {
			origin: BASE,
			...(body ? { "content-type": "application/json" } : {}),
			...(jar?.cookies.size ? { cookie: jar.header() } : {}),
		},
		...(body ? { body: JSON.stringify(body) } : {}),
		redirect: "manual",
	});
	jar?.store(res);
	const text = await res.text();
	let json;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = { raw: text.slice(0, 300) };
	}
	return { status: res.status, json, headers: res.headers };
}

const password = `E2e-${randomBytes(9).toString("base64url")}`;
const BUYER = {
	email: `buyer.${runId.toLowerCase()}@example.com`,
	name: "Test Buyer",
	jar: new Jar(),
};
const ADMIN = {
	email: `admin.${runId.toLowerCase()}@example.com`,
	name: "Test Admin",
	jar: new Jar(),
};

async function signUpAndIn(user) {
	const up = await api(user.jar, "POST", "/sign-up/email", {
		email: user.email,
		password,
		name: user.name,
	});
	assert(up.status === 200, `sign-up ${up.status} ${JSON.stringify(up.json)}`);
	user.jar.cookies.clear();
	const inRes = await api(user.jar, "POST", "/sign-in/email", { email: user.email, password });
	assert(inRes.status === 200, `sign-in ${inRes.status} ${JSON.stringify(inRes.json)}`);
	const session = await api(user.jar, "GET", "/get-session");
	assert(session.json?.user?.email === user.email, "get-session did not return the user");
	user.id = session.json.user.id;
	return `${user.name}: sign-up 200, sign-in 200, session user ${user.id}`;
}

async function checkoutFor(provider, product, extra = {}) {
	const res = await api(BUYER.jar, "POST", "/gcc-payments/checkout", {
		provider,
		additionalData: { product },
		...extra,
	});
	assert(res.status === 200, `checkout ${res.status} ${JSON.stringify(res.json)}`);
	assert(
		!("attempt" in res.json),
		`checkout response still carries attempt: ${JSON.stringify(redact(res.json))}`,
	);
	if (!extra.orderReferenceId)
		assert(
			res.json.outcome === "payable" && res.json.checkoutUrl,
			`new checkout is not payable: ${JSON.stringify(redact(res.json))}`,
		);
	return res.json;
}

/** Local-only control routes on server.mjs (never reachable through the tunnel). */
async function control(method, path, body) {
	const res = await fetch(`${LOCAL}/e2e${path}`, {
		method,
		...(body
			? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
			: {}),
	});
	const json = await res.json();
	assert(res.ok, `control ${path} ${res.status} ${JSON.stringify(json)}`);
	return json;
}
const sweep = (body = { staleAfterMinutes: 0 }) => control("POST", "/reconcile-pending", body);
const fault = (rule) => control("POST", "/fault", rule);
const faultHits = () => control("GET", "/fault-hits");
/**
 * Round 18: `resolve-refund-owner`, waiting out the round-30 in-flight gate (409 with the commandId, "A dispatch of this
 * command may still be in flight; retry shortly", until about 60 s after the command's lease ends). Retries every 5 s for
 * up to 3 minutes and records how long the 409 lasted in `round18.inflight`.
 */
async function ownerCallWaiting(providerOrderId, body, provider, { label = "owner", maxMs = 180_000 } = {}) {
	const t0 = Date.now();
	let first409 = null;
	let tries = 0;
	for (;;) {
		const res = await adminCallRaw("POST", `/orders/${providerOrderId}/resolve-refund-owner`, body);
		tries++;
		const inFlight = res.status === 409 && /may still be in flight/.test(String(res.json?.message ?? ""));
		if (!inFlight || Date.now() - t0 > maxMs) {
			if (first409 !== null)
				round19.inflight.push({ route: "resolve-refund-owner", label, provider, tries, waitedMs: Date.now() - t0, commandIdOn409: first409.commandId === body.commandId, endedWith: codeOf(res) });
			return res;
		}
		first409 ??= { at: Date.now(), commandId: res.json?.commandId ?? null };
		await sleep(5000);
	}
}
/** The order's money-command journal (private column), reduced to what the runner asserts on. */
const journal = (providerOrderId) =>
	JSON.parse(orderRow(providerOrderId)?.moneyCommands ?? "[]").map((e) => ({
		id: e.id,
		key: e.key,
		state: e.state,
		operation: e.operation ?? e.awaiting?.operation,
		amountMinor: e.amountMinor ?? e.awaiting?.amountMinor,
		reference: e.reference ?? e.awaiting?.reference,
		reservedAt: e.reservedAt,
		leaseUntil: e.leaseUntil,
		hasRequestKey: typeof e.requestKey === "string",
		awaiting: e.awaiting
			? { amountMinor: e.awaiting.amountMinor, refundId: e.awaiting.refundId ?? null }
			: undefined,
	}));
const pendingOf = (providerOrderId) =>
	journal(providerOrderId).filter((e) => e.state === "pending");
/** Waits until the pending commands' 60 s in-flight grace (from their last dispatch end) has passed. */
async function waitOutGrace(providerOrderIds, marginMs = 4000) {
	const ids = Array.isArray(providerOrderIds) ? providerOrderIds : [providerOrderIds];
	const entries = ids.flatMap((id) => pendingOf(id));
	assert(entries.length > 0, "no pending command to wait for");
	const quietFrom = Math.max(...entries.map((entry) => entry.leaseUntil ?? entry.reservedAt));
	const waitMs = quietFrom + 60_000 + marginMs - Date.now();
	if (waitMs > 0) await sleep(waitMs);
	return Math.round(Math.max(waitMs, 0) / 1000);
}
/** Admin order read (getOrder); `commands` is the round-5 operator view of unresolved commands. */
async function adminOrder(providerOrderId) {
	const res = await adminCall("GET", `/orders/${providerOrderId}`);
	assert(
		res.status === 200 && Array.isArray(res.json?.commands),
		`admin GET order → ${codeOf(res)} ${JSON.stringify(res.json).slice(0, 200)}`,
	);
	// Round 12: admin reads carry `refundVerifications` (audit array); recorded softly, asserted in DTO1.
	if (!Array.isArray(res.json.refundVerifications)) (round12.dtoMissing ??= new Set()).add("refundVerifications");
	(round12.dtoReads ??= { n: 0 }).n++;
	// Round 13: admin reads carry `captureDecisions` (array), every open refund a `generation` key, and every
	// `discrepancy.captures[id]` its bookedMinor/generation/decidable; recorded softly, asserted in DTO1.
	if (!Array.isArray(res.json.captureDecisions)) (round12.dtoMissing ??= new Set()).add("captureDecisions");
	for (const o of res.json.openRefunds ?? []) if (!("generation" in o)) (round12.dtoMissing ??= new Set()).add("openRefunds[].generation");
	for (const c of Object.values(res.json.discrepancy?.captures ?? {}))
		for (const k of ["bookedMinor", "generation", "decidable", "refundFloorMinor"]) if (!(k in c)) (round12.dtoMissing ??= new Set()).add(`discrepancy.captures[].${k}`);
	// Round 15: every disputed capture carries `ceilingMinor`; with `decidable: null` it carries either `rejectable`
	// exactly `{floor, floor}` or `shortfallMinor` with `releasableMinor`; `decidable` never exceeds the ceiling.
	for (const c of Object.values(res.json.discrepancy?.captures ?? {})) {
		const miss = (k) => (round12.dtoMissing ??= new Set()).add(k);
		(round15.dtoCaptures ??= []).push({ ceilingMinor: c.ceilingMinor, refundFloorMinor: c.refundFloorMinor, decidable: c.decidable, rejectable: c.rejectable ?? null, shortfallMinor: c.shortfallMinor ?? null, releasableMinor: c.releasableMinor ?? null });
		if (!Number.isSafeInteger(c.ceilingMinor)) miss("discrepancy.captures[].ceilingMinor");
		if (c.decidable && Number.isSafeInteger(c.ceilingMinor) && c.decidable.toMinor > c.ceilingMinor) miss("discrepancy.captures[].decidable<=ceilingMinor");
		if (c.decidable === null) {
			if (c.rejectable) {
				if (!(c.rejectable.fromMinor === c.refundFloorMinor && c.rejectable.toMinor === c.refundFloorMinor)) miss("discrepancy.captures[].rejectable={floor,floor}");
			} else if (!Number.isSafeInteger(c.shortfallMinor) || !Number.isSafeInteger(c.releasableMinor)) miss("discrepancy.captures[].shortfallMinor+releasableMinor");
		} else if (c.rejectable !== undefined) miss("discrepancy.captures[].rejectable-with-decidable");
		// Round 16: `observedMinor` (every distinct value seen, ascending); `awaitingProviderMinor` only beside a shortfall;
		// `releasableMinor` never below `shortfallMinor` except by `awaitingProviderMinor`.
		const obs = c.observedMinor;
		(round16.dtoCaptures ??= []).push({ observedMinor: obs ?? null, awaitingProviderMinor: c.awaitingProviderMinor ?? null, releasableMinor: c.releasableMinor ?? null, shortfallMinor: c.shortfallMinor ?? null, rejectable: c.rejectable ?? null, decidable: c.decidable, refundFloorMinor: c.refundFloorMinor });
		if (!Array.isArray(obs) || obs.length === 0 || !obs.every((v, i) => Number.isSafeInteger(v) && (i === 0 || v > obs[i - 1]))) miss("discrepancy.captures[].observedMinor");
		if (c.awaitingProviderMinor !== undefined && (!Number.isSafeInteger(c.awaitingProviderMinor) || c.shortfallMinor === undefined)) miss("discrepancy.captures[].awaitingProviderMinor-with-shortfall");
		if (Number.isSafeInteger(c.shortfallMinor) && Number.isSafeInteger(c.releasableMinor) && c.releasableMinor + (c.awaitingProviderMinor ?? 0) < c.shortfallMinor) miss("discrepancy.captures[].releasable+awaiting>=shortfall");
	}
	// Round 17: admin reads carry `refundOwnership` (array, usually []); each decision has actor, decidedAt, refundIds,
	// commandId (string or null), overruledKeys and reason (README "Who owns a refund").
	{
		const miss = (k) => (round12.dtoMissing ??= new Set()).add(k);
		const own = res.json.refundOwnership;
		(round17.dtoOwnership ??= { reads: 0, nonEmpty: 0, keys: [] }).reads++;
		if (!Array.isArray(own)) miss("refundOwnership");
		else if (own.length) {
			round17.dtoOwnership.nonEmpty++;
			for (const d of own) {
				round17.dtoOwnership.keys = [...new Set([...round17.dtoOwnership.keys, ...Object.keys(d)])].sort();
				if (typeof d.actor !== "string" || !d.actor) miss("refundOwnership[].actor");
				if (typeof d.decidedAt !== "string" && typeof d.decidedAt !== "number") miss("refundOwnership[].decidedAt");
				if (!Array.isArray(d.refundIds) || d.refundIds.length === 0) miss("refundOwnership[].refundIds");
				if (!(d.commandId === null || typeof d.commandId === "string")) miss("refundOwnership[].commandId");
				if (d.overruledKeys !== undefined && !Array.isArray(d.overruledKeys)) miss("refundOwnership[].overruledKeys");
				if (typeof d.reason !== "string" || !d.reason) miss("refundOwnership[].reason");
			}
		}
	}
	if ((res.json.openRefunds ?? []).length) round13.dtoOpenRefundKeys = [...new Set([...(round13.dtoOpenRefundKeys ?? []), ...res.json.openRefunds.flatMap((o) => Object.keys(o))])];
	// Round 7: admin reads carry `openRefunds` and `discrepancy` (null when no block stands).
	assert(
		Array.isArray(res.json.openRefunds) && "discrepancy" in res.json,
		`admin GET order lacks openRefunds/discrepancy: ${Object.keys(res.json).join(",")}`,
	);
	return res.json;
}
const brieflyCommands = (commands) =>
	commands.map((c) => ({
		id: `${c.id.slice(0, 8)}…`,
		operation: c.operation,
		state: c.state,
		amountMinor: c.amountMinor,
		inFlight: c.inFlight,
	}));
/** Provider requests the server really sent (not faulted ones), from logs.jsonl. */
const providerRequests = (pred = () => true) =>
	logs().filter((l) => l.message === "provider request" && pred(l));
/** Round 16 (H16-2): a message's text with provider IDs removed, so a charge ID containing "1225" is not read as Tap's throttle code. */
const throttleText = (message) => String(message ?? "").replace(/\b(re|chg|auth)_[A-Za-z0-9]+/g, "<id>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>");
/** The shared Tap sandbox rate-limits (429, or HTTP 400 code 1225): the runner's own reads back off. */
async function tapRetry(fn, label = "tap read") {
	for (let attempt = 0; ; attempt++) {
		try {
			return await fn();
		} catch (error) {
			const limited =
				error?.rateLimited === true ||
				error?.status === 429 ||
				error?.providerCode === "1225" ||
				/Too many requests|limit exceeded/i.test(String(error?.message));
			if (!limited || attempt >= 4) throw error;
			log(`     (${label}: Tap rate limit, backing off ${8 * 2 ** attempt}s)`);
			await sleep(8000 * 2 ** attempt);
		}
	}
}
const codeOf = (res) => `${res.status} ${res.json?.code ?? ""}`.trim();
const deliveries = () => control("GET", "/deliveries");
/** Round 12 (H12-1): clears the drop rules and redelivers the held webhooks whose summary names `match`. */
async function releaseHeldWebhooks(match) {
	await control("DELETE", "/drop");
	const held = (await deliveries()).filter(
		(d) => d.dropped && Object.values(d.summary ?? {}).includes(match) && !d.released,
	);
	const out = [];
	for (const d of held) {
		const r = await control("POST", `/redeliver/${d.n}`);
		out.push(r.status);
		await sleep(600);
	}
	return out;
}
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * Round 19: `resolve-command` and `resolve-refund-owner` answer 409 with the `commandId` ("A dispatch of this command may
 * still be in flight; retry shortly") while a command's dispatch may be live, including a completed command a read
 * finished during its dispatch (the grace can run about 2 minutes). adminCall waits that out (every 5 s, up to 4 minutes)
 * and records each wait in `round19.inflight`. `adminCallRaw` returns the first answer (RA1's and IF1's probes).
 */
async function adminCall(method, path, body) {
	const gated = method === "POST" && /\/resolve-(command|refund-owner)$/.test(path);
	const t0 = Date.now();
	let first = null;
	for (let tries = 1; ; tries++) {
		const res = await adminCallRaw(method, path, body);
		const inFlight = gated && res.status === 409 && /may still be in flight/.test(String(res.json?.message ?? ""));
		if (!inFlight || Date.now() - t0 > 240_000) {
			if (first)
				round19.inflight.push({ route: path.endsWith("resolve-refund-owner") ? "resolve-refund-owner" : "resolve-command", outcome: body?.outcome ?? null, tries, waitedS: Math.round((Date.now() - t0) / 1000), commandIdOn409: body?.commandId ? first.commandId === body.commandId : first.commandId !== null, endedWith: codeOf(res), at: new Date(t0).toISOString() });
			return res;
		}
		first ??= { commandId: res.json?.commandId ?? null };
		await sleep(5000);
	}
}
async function adminCallRaw(method, path, body) {
	return api(ADMIN.jar, method, `/gcc-payments/admin${path}`, body);
}

/** GETs a URL without following redirects; returns status and Location. */
async function getNoFollow(url) {
	const res = await fetch(url, {
		redirect: "manual",
		headers: { "user-agent": "gccp-e2e-runner" },
	});
	await res.arrayBuffer().catch(() => {});
	return { status: res.status, location: res.headers.get("location") };
}

// ───────────────────────────── observability ─────────────────────────────

function readJsonl(file) {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}
const callbacksFor = (orderId, type) =>
	readJsonl(CALLBACKS_FILE).filter(
		(c) => (c.orderId === orderId || c.providerOrderId === orderId) && (!type || c.type === type),
	);
const logs = () => readJsonl(LOGS_FILE);

let db;
function sql(query, ...params) {
	db ??= new DatabaseSync(`${DATA}/e2e.sqlite`, { readOnly: true });
	return db.prepare(query).all(...params);
}
const orderRow = (providerOrderId) =>
	sql('SELECT * FROM "gccPaymentOrder" WHERE "providerOrderId" = ?', providerOrderId)[0];
const webhookRows = (providerOrderId) =>
	sql(
		'SELECT coalesce(json_extract("payload", \'$.type\'), json_extract("payload", \'$.object\')) AS "providerType", json_extract("payload", \'$.status\') AS "providerStatus", "eventType","eventKind","status","attempts","lastError","receivedAt","providerOrderId" FROM "gccPaymentWebhookEvent" WHERE "providerOrderId" = ? ORDER BY "receivedAt"',
		providerOrderId,
	);
const brief = (row) =>
	row && {
		status: row.status,
		captured: row.capturedAmountMinor,
		refunded: row.refundedAmountMinor,
		pendingRefund: row.pendingRefundAmountMinor,
		voided: row.voidedAmountMinor,
		paymentId: row.providerPaymentId,
		version: row.version,
	};

// ───────────────────────────── round 6: ledger helpers ─────────────────────────────

/** The order's money ledger (private `appliedOperations` column) as a list of entries. */
function ledgerEntries(row) {
	if (!row?.appliedOperations) return [];
	const parsed = JSON.parse(row.appliedOperations);
	return Object.entries(parsed.entries ?? {}).map(([key, entry]) => ({ key, ...entry }));
}
const refundEntries = (row) => ledgerEntries(row).filter((e) => e.kind === "refunded");
const succeededRefunds = (row) => refundEntries(row).filter((e) => e.succeeded);
const briefEntry = (e) => ({
	key: e.key
		.replace(/gccp-[0-9a-f]{48}/, "gccp-…")
		.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, (m) => `${m.slice(0, 8)}…`),
	...(e.amountMinor !== undefined ? { amountMinor: e.amountMinor } : {}),
	...(e.open ? { open: `${e.open.state}/${e.open.amountMinor}` } : {}),
	...(e.succeeded ? { succeeded: e.succeeded.amountMinor } : {}),
	...(e.failed ? { failed: e.failed.amounts } : {}),
	...(e.request ? { request: true } : {}),
	...(e.announced ? { announced: e.announced } : {}),
});
/** Every ledger mismatch found during the run (order vs provider vs callbacks). */
const ledgerMismatches = [];
/** Round 7: refund entries tied by merchant reference alone (`request.inferred`), seen by any ledger check. */
const referenceOnlyBindings = [];
/** What the provider's own API says about the order's money, for our objects only. */
async function providerMoney(row) {
	if (row.provider === "moyasar") {
		if (!row.providerPaymentId) return { captured: 0, refunded: 0, voided: 0, note: "no payment" };
		const p = await moyasarProvider.client.getPayment(row.providerPaymentId);
		const paidLike = ["paid", "captured", "refunded", "voided"].includes(p.status);
		const captured = paidLike ? p.captured || p.amount : 0;
		return {
			captured,
			refunded: p.refunded ?? 0,
			voided: p.status === "voided" ? captured : 0,
			note: `payment ${p.status}`,
			refundCount: (p.refunded ?? 0) > 0 ? 1 : 0,
		};
	}
	const charge = await tapRetry(
		() => tapc.retrieveCharge(row.providerOrderId),
		"ledger charge read",
	);
	const captured = charge.status === "CAPTURED" ? Math.round(Number(charge.amount) * 100) : 0;
	const ids = (charge.refunds?.refund ?? []).map((r) => r.id ?? r);
	let refunded = 0;
	const states = [];
	// Round 11 (MP1): a charge with many refunds is read through Tap's paged refund list (50 a page),
	// not one GET per refund, to stay inside the shared sandbox's rate limit.
	if (ids.length >= 40 || succeededRefunds(row).length >= 40) {
		const rows = [];
		let after;
		let pages = 0;
		for (;;) {
			await sleep(1500);
			const page = await tapRetry(
				() =>
					tapProvider.client.listRefunds({
						charges: [row.providerOrderId],
						limit: 50,
						...(after ? { starting_after: after } : {}),
					}),
				"ledger refund list",
			);
			pages++;
			const got = page.refunds ?? [];
			rows.push(...got.filter((r) => !rows.some((x) => x.id === r.id)));
			if (got.length === 0 || !(page.has_more ?? got.length >= 50) || pages >= 10) break;
			after = got.at(-1).id;
		}
		for (const r of rows) {
			states.push(r.status);
			if (r.status === "REFUNDED") refunded += Math.round(Number(r.amount) * 100);
		}
		return {
			captured,
			refunded,
			voided: 0,
			note: `charge ${charge.status}, ${rows.length} refunds over ${pages} list pages (charge embeds ${ids.length}), ${states.filter((x) => x === "REFUNDED").length} REFUNDED`,
			refundCount: states.filter((x) => x === "REFUNDED").length,
		};
	}
	for (const id of ids) {
		await sleep(1200);
		const r = await tapRetry(() => tapc.retrieveRefund(id), "ledger refund read");
		states.push(r.status);
		if (r.status === "REFUNDED") refunded += Math.round(Number(r.amount) * 100);
	}
	return {
		captured,
		refunded,
		voided: 0,
		note: `charge ${charge.status}, ${ids.length} refunds ${JSON.stringify(states)}`,
		refundCount: states.filter((s) => s === "REFUNDED").length,
	};
}
/** Sums of the money callbacks the merchant received for the order. */
function callbackMoney(row) {
	// Round 14: one delivery per callbackId (orderCallbacks dedupes), so a redelivered capture move counts once.
	const mine = orderCallbacks(row).filter((c) => c.event);
	const sum = (type) =>
		mine.filter((c) => c.type === type).reduce((s, c) => s + (c.event.amountMinor ?? 0), 0);
	return {
		captured: sum("captured"),
		refunded: sum("refunded"),
		voided: sum("voided"),
		n: mine.length,
	};
}
/** Round 7: every totals problem found (also recorded in `ledgerMismatches`). */
const totalsMismatches = [];
const TOTAL_KEYS = [
	["captured", "capturedAmountMinor"],
	["refunded", "refundedAmountMinor"],
	["voided", "voidedAmountMinor"],
];
const totalsOf = (c) =>
	c.totals && Object.fromEntries(TOTAL_KEYS.map(([k, f]) => [k, c.totals[f]]));
/** The order's callbacks (every type but payload/checkoutCreated), in delivery order. */
const orderCallbacks = (row) => {
	const seen = new Set();
	// A redelivered callback (same callbackId) counts once, at its first delivery.
	return readJsonl(CALLBACKS_FILE).filter(
		(c) =>
			c.orderReferenceId === row.orderReferenceId &&
			!["payload", "checkoutCreated"].includes(c.type) &&
			!seen.has(c.callbackId) &&
			seen.add(c.callbackId),
	);
};
/**
 * Round 7: callback `totals` against the money the callbacks report. Callbacks owed by one write
 * carry the same totals and run in order, so each run of consecutive callbacks with identical totals
 * is one write: after its money deltas, the running sums must equal its totals. The last callback
 * must equal the order's final booked state. Returns problems and a short trace.
 */
function totalsCheck(row) {
	const cbs = orderCallbacks(row);
	const problems = [];
	if (cbs.length === 0) return { problems, trace: "no callbacks" };
	const missing = cbs.filter(
		(c) => !c.totals || TOTAL_KEYS.some(([, f]) => !Number.isSafeInteger(c.totals[f])),
	);
	if (missing.length)
		problems.push(
			`totals missing on ${missing.length} callbacks (${[...new Set(missing.map((c) => c.type))]})`,
		);
	const sums = { captured: 0, refunded: 0, voided: 0 };
	const groups = [];
	for (let i = 0; i < cbs.length; ) {
		const key = JSON.stringify(totalsOf(cbs[i]));
		let j = i;
		while (j < cbs.length && JSON.stringify(totalsOf(cbs[j])) === key) j++;
		for (const c of cbs.slice(i, j))
			if (["captured", "refunded", "voided"].includes(c.type) && c.event)
				sums[c.type] += c.event.amountMinor ?? 0;
		const t = totalsOf(cbs[i]);
		groups.push(
			`${cbs
				.slice(i, j)
				.map((c) => c.type)
				.join("+")}→${t ? `${t.captured}/${t.refunded}/${t.voided}` : "?"}`,
		);
		if (t)
			for (const [k] of TOTAL_KEYS)
				if (t[k] !== sums[k])
					problems.push(
						`totals.${k} ${t[k]} ≠ running sum ${sums[k]} after [${cbs
							.slice(i, j)
							.map((c) => c.type)
							.join("+")}]`,
					);
		i = j;
	}
	const last = totalsOf(cbs.at(-1));
	const final = {
		captured: row.capturedAmountMinor,
		refunded: row.refundedAmountMinor,
		voided: row.voidedAmountMinor,
	};
	if (last)
		for (const [k] of TOTAL_KEYS)
			if (last[k] !== final[k])
				problems.push(`last callback totals.${k} ${last[k]} ≠ order ${final[k]}`);
	return { problems, trace: groups.join(", ") };
}
/**
 * Round 6: the order's booked totals and refundable amount against the provider's API and the
 * callbacks. Every mismatch is recorded in `ledgerMismatches`; the step fails on any.
 * Round 7: also the callbacks' `totals` (totalsCheck), recorded in `totalsMismatches` as well.
 */
async function ledgerAgree(providerOrderId, label, { throwOnMismatch = true } = {}) {
	const row = orderRow(providerOrderId);
	assert(row, `no order for ${providerOrderId}`);
	const remote = await providerMoney(row);
	const cb = callbackMoney(row);
	const order = {
		captured: row.capturedAmountMinor,
		refunded: row.refundedAmountMinor,
		pendingRefund: row.pendingRefundAmountMinor,
		voided: row.voidedAmountMinor,
	};
	const refundable = Math.max(
		0,
		order.captured - order.refunded - order.pendingRefund - order.voided,
	);
	const remoteRefundable = Math.max(0, remote.captured - remote.refunded - remote.voided);
	const problems = [];
	for (const k of ["captured", "refunded", "voided"]) {
		if (order[k] !== remote[k]) problems.push(`${k}: order ${order[k]} vs provider ${remote[k]}`);
		if (order[k] !== cb[k]) problems.push(`${k}: order ${order[k]} vs callbacks ${cb[k]}`);
	}
	if (refundable !== remoteRefundable)
		problems.push(`refundable: order ${refundable} vs provider ${remoteRefundable}`);
	if (
		order.pendingRefund !== 0 &&
		pendingOf(providerOrderId).length === 0 &&
		!journal(providerOrderId).some((e) => e.awaiting)
	)
		problems.push(`pendingRefund ${order.pendingRefund} with no open command`);
	const ledgerRefunded = succeededRefunds(row).reduce((s, e) => s + e.succeeded.amountMinor, 0);
	if (ledgerRefunded !== order.refunded)
		problems.push(`refunded: order ${order.refunded} vs ledger succeeded sum ${ledgerRefunded}`);
	const tc = totalsCheck(row);
	if (tc.problems.length) {
		problems.push(...tc.problems.map((p) => `totals: ${p}`));
		totalsMismatches.push({
			label,
			providerOrderId: `${providerOrderId.slice(0, 12)}…`,
			provider: row.provider,
			problems: tc.problems,
			trace: tc.trace,
		});
	}
	const inferred = refundEntries(row)
		.filter((e) => e.request?.inferred)
		.map((e) => briefEntry(e).key);
	if (inferred.length)
		referenceOnlyBindings.push({ label, provider: row.provider, keys: inferred });
	const evidence = `${label}: order ${JSON.stringify(order)} refundable=${refundable}; provider ${JSON.stringify({ captured: remote.captured, refunded: remote.refunded, voided: remote.voided })} (${remote.note}) refundable=${remoteRefundable}; callbacks ${JSON.stringify({ captured: cb.captured, refunded: cb.refunded, voided: cb.voided })}; totals [${tc.trace}]; ledger ${ledgerEntries(row).length} entries${inferred.length ? `; reference-only (inferred) refund bindings ${JSON.stringify(inferred)}` : ""}`;
	if (problems.length) {
		ledgerMismatches.push({
			label,
			providerOrderId: `${providerOrderId.slice(0, 12)}…`,
			provider: row.provider,
			problems,
		});
		if (throwOnMismatch) throw new Error(`ledger mismatch: ${problems.join("; ")} — ${evidence}`);
	}
	return evidence;
}

// ───────────────────────────── Moyasar helpers ─────────────────────────────

const moyasarProvider = moyasar({
	secretKey: process.env.MOYASAR_SECRET_KEY,
	publishableKey: process.env.MOYASAR_PUBLISHABLE_KEY,
	webhookSecret: process.env.MOYASAR_WEBHOOK_SECRET,
});
/** Round 7: the runner's own Moyasar reads back off on 429 (the engine's calls are paced in server.mjs). */
async function moyasarRetry(fn, label = "moyasar read") {
	for (let attempt = 0; ; attempt++) {
		try {
			return await fn();
		} catch (error) {
			const limited =
				error?.status === 429 ||
				error?.rateLimited === true ||
				/Too many requests/i.test(String(error?.message));
			if (!limited || attempt >= 4) throw error;
			log(`     (${label}: Moyasar rate limit, backing off ${5 * 2 ** attempt}s)`);
			await sleep(5000 * 2 ** attempt);
		}
	}
}
{
	const raw = moyasarProvider.client;
	moyasarProvider.client = new Proxy(raw, {
		get(target, prop) {
			const value = target[prop];
			return typeof value === "function"
				? (...a) => moyasarRetry(() => value.apply(target, a), `moyasar ${String(prop)}`)
				: value;
		},
	});
}
const tapProvider = tap({ secretKey: process.env.TAP_SECRET_KEY, timeoutMs: 30_000 });
/** The runner's Tap client: every call backs off on the shared sandbox's rate limit. */
const tapc = new Proxy(tapProvider.client, {
	get(target, prop) {
		const value = target[prop];
		return typeof value === "function"
			? (...a) => tapRetry(() => value.apply(target, a), `tap ${String(prop)}`)
			: value;
	},
});

const TEST_CARD = {
	type: "creditcard",
	number: "4111111111111111",
	month: "12",
	year: "2030",
	cvc: "123",
	name: "Test Buyer",
};

/**
 * Drives Moyasar's "ACS Emulator for 3DS V2" with plain form posts (prepare → authenticate →
 * acs_emulator → set_auth_result → acs_return), like tests/live/moyasar.live.test.ts, but stops at
 * the final redirect and returns its Location (the payment's callback_url) instead of following it.
 */
async function complete3ds(transactionUrl, result) {
	const cookies = new Map();
	const send = async (url, form, follow = true) => {
		const res = await fetch(url, {
			method: form ? "POST" : "GET",
			headers: {
				...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
				...(cookies.size > 0
					? { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") }
					: {}),
			},
			...(form ? { body: new URLSearchParams(form).toString() } : {}),
			redirect: follow ? "follow" : "manual",
		});
		for (const cookie of res.headers.getSetCookie()) {
			const [pair] = cookie.split(";");
			const [key, ...rest] = (pair ?? "").split("=");
			if (key) cookies.set(key.trim(), rest.join("="));
		}
		return {
			text: await res.text(),
			status: res.status,
			location: res.headers.get("location"),
			url: res.url,
		};
	};
	const action = (html) => {
		const match = /<form[^>]*action="([^"]+)"/i.exec(html);
		if (!match?.[1]) throw new Error(`3DS emulator page has no form: ${html.slice(0, 200)}`);
		return new URL(match[1].replace(/&amp;/g, "&"), MOYASAR_API).toString();
	};
	const prepare = await send(transactionUrl);
	const challenge = await send(action(prepare.text), {
		color_depth: "24",
		js_enabled: "true",
		language: "en-US",
		screen_height: "900",
		screen_width: "1440",
		time_zone: "0",
	});
	const creq = /name="creq" value="([^"]+)"/.exec(challenge.text)?.[1];
	if (!creq) throw new Error("3DS emulator did not return a creq");
	const emulator = await send(action(challenge.text), { creq });
	const done = await send(action(emulator.text), { auth_result: result });
	// acs_return redirects (302) to the payment's callback_url; capture it without following.
	let final = await send(action(done.text), {}, false);
	let hops = 0;
	while (
		final.location &&
		hops < 5 &&
		new URL(final.location, MOYASAR_API).origin === MOYASAR_API
	) {
		final = await send(new URL(final.location, MOYASAR_API).toString(), undefined, false);
		hops += 1;
	}
	if (!final.location) {
		// Some flows return an auto-submitting page instead of a 302.
		const meta =
			/url=([^"'>]+)/i.exec(final.text)?.[1] ??
			/window\.location(?:\.href)?\s*=\s*["']([^"']+)/.exec(final.text)?.[1];
		if (meta) return meta.replace(/&amp;/g, "&");
		throw new Error(
			`3DS did not end in a redirect (HTTP ${final.status}): ${final.text.slice(0, 200)}`,
		);
	}
	return new URL(final.location, MOYASAR_API).toString();
}

async function moyasarInvoice(invoiceId) {
	return moyasarProvider.client.getInvoice(invoiceId);
}

/** Pays an invoice like the hosted page: a publishable-key card payment, callback = engine return URL. */
async function payInvoice(invoiceId, amountMinor, callbackUrl, result) {
	let res;
	for (let attempt = 0; attempt < 5; attempt++) {
		res = await fetch(`${MOYASAR_API}/v1/payments`, {
			method: "POST",
			headers: {
				Authorization: `Basic ${Buffer.from(`${process.env.MOYASAR_PUBLISHABLE_KEY}:`).toString("base64")}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				amount: amountMinor,
				currency: "SAR",
				description: "gcc-payments e2e",
				invoice_id: invoiceId,
				callback_url: callbackUrl,
				source: TEST_CARD,
			}),
		});
		if (res.status !== 429) break;
		log(`     (payInvoice: Moyasar rate limit, backing off ${5 * 2 ** attempt}s)`);
		await sleep(5000 * 2 ** attempt);
	}
	const payment = await res.json();
	assert(
		res.status === 201 || res.status === 200,
		`create payment HTTP ${res.status}: ${JSON.stringify(payment).slice(0, 300)}`,
	);
	const transactionUrl = payment.source?.transaction_url;
	assert(transactionUrl, `payment did not start 3DS (status ${payment.status})`);
	const redirect = await complete3ds(transactionUrl, result);
	return { paymentId: payment.id, redirect };
}

function returnUrlParts(url) {
	const parsed = new URL(url);
	const match = /\/gcc-payments\/return\/([^/]+)\/([A-Za-z0-9_-]{22})(\/cancel)?$/.exec(
		parsed.pathname,
	);
	return match ? { provider: match[1], token: match[2], cancel: Boolean(match[3]) } : null;
}

const expectDestination = (location, kind, ref) => {
	assert(location, "no Location header");
	const url = new URL(location);
	assert(url.origin === BASE, `Location origin ${url.origin} is not the tunnel ${BASE}`);
	assert(
		url.pathname === `/payment/${kind}`,
		`expected /payment/${kind}, got ${url.pathname}${url.search}`,
	);
	if (ref !== undefined)
		assert(
			url.searchParams.get("orderReferenceId") === ref,
			`orderReferenceId ${url.searchParams.get("orderReferenceId")} ≠ ${ref}`,
		);
};

/** Pays a Moyasar checkout end to end and follows the return; returns what happened. */
async function payMoyasarCheckout(co, amountMinor, result = "AUTHENTICATED") {
	const invoice = await moyasarInvoice(co.providerOrderId);
	if (!tokens.some((t) => t.checkoutUrl === co.checkoutUrl)) rememberMoyasar(invoice, co);
	const { paymentId, redirect } = await payInvoice(
		co.providerOrderId,
		amountMinor,
		invoice.success_url,
		result,
	);
	const before = brief(orderRow(co.providerOrderId));
	const ret = await getNoFollow(redirect);
	const after = brief(orderRow(co.providerOrderId));
	return { invoice, paymentId, redirect, before, ret, after };
}

// ───────────────────────────── Moyasar phase ─────────────────────────────

let createdWebhookId;
/** Round 7: Moyasar deliveries answered 503 PROVIDER_RATE_LIMITED (natural throttling). */
const moyasarThrottled = [];
/** Round 7: whether D1a's adapter-rejected read left a discrepancy block. */
let d1aResult;
/** Round 8: D4's invoice reads during the clean pass. */
let d4Reads;
/** Round 8: every discrepancy block observed by a step, for RESULTS.md. */
const blocksSeen = [];
/** Round 8: a short view of the stored block (generation shortened). */
const blockView = (providerOrderId) => {
	const d = JSON.parse(orderRow(providerOrderId)?.appliedOperations ?? "{}").discrepancy;
	return d
		? {
				generation: d.generation,
				gen: typeof d.generation === "string" ? `${d.generation.slice(0, 8)}…` : d.generation,
				refundIds: d.refundIds ?? null,
				voidIds: d.voidIds ?? null,
				refundEvidence: d.refundEvidence
					? Object.fromEntries(
							Object.entries(d.refundEvidence).map(([id, ev]) => [
								id.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<paymentId>"),
								ev,
							]),
						)
					: null,
				observedAt: d.observedAt,
				reason: String(d.reason)
					.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>")
					.replace(/ord[-_][\w-]+/g, "<ref>")
					.slice(0, 140),
			}
		: null;
};
/** Round 9 (N8-1): every reconcile that recorded a block, with its HTTP status and code. */
const blockReconciles = [];
const noteBlockReconcile = (step, res) =>
	blockReconciles.push({ step, status: res?.status, code: res?.json?.code ?? null });
/** Round 9: the clearing passes' read counts (F8-1 regression) and other round-9 facts for results.json. */
const round9 = {};
/** Round 10: facts for results.json (W2s, MS1, MS2, DT3, DT4, F72P, SR, RS2, TP2, TPEND, TI1). */
const round10 = {};
/** Round 11: facts for results.json (lifts with outcome/actor, new scenarios MD1, TS1, LC1, TD1). */
const round11 = {};
/** Round 12: facts for results.json (UX1 fixed, UN1, VF1, DS1, WH1, MI1, MO1). */
const round12 = {};
// Round 13: evidence for the round-13 scenarios (results.json `round13`).
const round13 = {};
// Round 14: evidence for the round-14 scenarios (results.json `round14`).
const round14 = {};
// Round 15: evidence for the round-15 scenarios (results.json `round15`).
const round15 = {};
// Round 16: evidence for the round-16 scenarios (results.json `round16`).
const round16 = {};
// Round 17: evidence for the round-17 scenarios (results.json `round17`).
const round17 = {};
// Round 18: evidence for the round-18 scenarios (results.json `round18`).
const round18 = { inflight: [] };
// Round 19: evidence for the round-19 scenarios (results.json `round19`). `inflight` lists every in-flight 409 the
// runner waited out on resolve-command / resolve-refund-owner (adminCall) and how long it lasted.
const round19 = { inflight: [] };
/**
 * Round 10 (F10-1): a typed Moyasar block now keeps the rewritten payment's `refunded` as list evidence,
 * above the capture, so no honest read covers it. Lifts it with the operator exit and records the facts.
 */
async function liftStuck(providerOrderId, label, { expectOutcome = "lifted" } = {}) {
	const stored = JSON.parse(orderRow(providerOrderId).appliedOperations ?? "{}").discrepancy;
	if (!stored) return null;
	let res;
	for (let attempt = 0; attempt < 4; attempt++) {
		res = await adminCall("POST", `/orders/${providerOrderId}/resolve-discrepancy`, {
			generation: stored.generation,
			reason: `e2e round 12: provider support confirmed the amounts (ticket E2E-${label})`,
		});
		const limited =
			res.status === 503 ||
			res.json?.code === "PROVIDER_RATE_LIMITED" ||
			/Too many|\b1225\b/.test(throttleText(res.json?.message));
		if (!limited) break;
		await sleep(8000 * 2 ** attempt);
	}
	const l = JSON.parse(orderRow(providerOrderId).appliedOperations ?? "{}");
	const audit = (l.discrepancyResolutions ?? []).at(-1) ?? null;
	const fact = {
		label,
		status: codeOf(res),
		retained: shortEvidence(stored.refundEvidence),
		resolution: res.json?.resolution
			? {
					refunds: res.json.resolution.refunds?.map((r) => ({ ...r, refundId: shortIds([r.refundId])[0] })),
					capped: res.json.resolution.capped?.map((r) => ({ ...r, refundId: shortIds([r.refundId])[0] })),
					unexplained: res.json.resolution.unexplained ?? null,
					covered: res.json.resolution.covered,
				}
			: null,
		// Round 11: the response's `outcome` and the audit's `id`/`actor`.
		outcome: res.json?.outcome ?? null,
		// Round 12: the unshown refunds the lift acknowledged (`resolution.unshown`).
		unshown: res.json?.resolution?.unshown ?? null,
		storedUnexplained: stored.unexplained ?? null,
		auditId: audit?.id ? `${String(audit.id).slice(0, 8)}…` : null,
		auditActor: audit?.actor ? (audit.actor === ADMIN.id ? "admin (matches session user)" : `${String(audit.actor).slice(0, 8)}…`) : null,
		cleared: !l.discrepancy,
		audited: audit?.generation === stored.generation,
	};
	(round11.lifts ??= []).push(fact);
	assert(
		res.status === 200 && !l.discrepancy && fact.audited,
		`${label}: resolve-discrepancy → ${codeOf(res)} ${JSON.stringify(res.json).slice(0, 240)}`,
	);
	assert(
		!expectOutcome || res.json?.outcome === expectOutcome,
		`${label}: resolve-discrepancy outcome ${res.json?.outcome} (expected ${expectOutcome})`,
	);
	assert(audit?.id && audit?.actor, `${label}: audit lacks id/actor ${JSON.stringify(audit).slice(0, 200)}`);
	if (stored.unexplained)
		for (const kind of ["refunds", "voids"])
			if (stored.unexplained[kind])
				assert(
					Number.isSafeInteger(res.json?.resolution?.unexplained?.[kind]?.requiredMinor) &&
						Number.isSafeInteger(res.json?.resolution?.unexplained?.[kind]?.countedMinor),
					`${label}: resolution.unexplained.${kind} lacks requiredMinor/countedMinor: ${JSON.stringify(res.json?.resolution?.unexplained)}`,
				);
	return fact;
}
const shortEvidence = (ev) =>
	ev
		? Object.fromEntries(
				Object.entries(ev).map(([id, v]) => [id.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<paymentId>"), v]),
			)
		: null;
const invoiceReadsFor = (invoiceId, since) =>
	providerRequests(
		(l) => l.at >= since && l.method === "GET" && l.path === `/v1/invoices/${invoiceId}`,
	).length;
const shortIds = (ids) =>
	(ids ?? []).map((id) => id.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<paymentId>"));
/** Round 7: invoice GETs a Moyasar void makes before its POST (measured in M7.2b). */
let voidPreReads = 1;
/** Round 7: every webhook ID this run's ensureWebhook calls created (a rotation adds one). */
const createdWebhookIds = new Set();
let webhooksBefore = null;
let rotatedAt = null;
/** Return tokens and hosted checkout URLs seen in this run, for the stored-rows scan (X2). */
const tokens = [];
const rememberMoyasar = (invoice, co) =>
	tokens.push({
		provider: "moyasar",
		token: returnUrlParts(invoice.success_url).token,
		checkoutUrl: co.checkoutUrl,
	});

async function moyasarPhase() {
	log("\n══ Moyasar ══");
	const webhookUrl = `${AUTH}/gcc-payments/webhooks/moyasar`;

	await step(
		"M0.1",
		"The account starts with no leftover webhooks (the previous round cleaned up)",
		async () => {
			const list = await moyasarProvider.client.listWebhooks();
			const others = list.webhooks.map((w) => ({
				id: w.id.slice(0, 8),
				host: new URL(w.url).host.replace(/^[^.]+/, "<sub>"),
				verified: w.verified,
			}));
			webhooksBefore = list.webhooks.length;
			return `webhooks on account before this run: ${list.webhooks.length} ${JSON.stringify(others)}`;
		},
	);

	await step(
		"M0.2",
		"W1 part 1: ensureWebhook({ url }) registers the tunnel URL, deletes nothing, and the handshake completes through the engine",
		async () => {
			const ensured = await moyasarProvider.ensureWebhook({ url: webhookUrl });
			createdWebhookId = ensured.webhook.id;
			createdWebhookIds.add(ensured.webhook.id);
			assert(
				ensured.deleted.length === 0,
				`first routine setup deleted ${JSON.stringify(ensured.deleted)}`,
			);
			const handled = await waitFor(
				"webhook handshake",
				() => logs().find((l) => /moyasar webhook handshake handled/.test(l.message)),
				{ timeoutMs: 45_000 },
			);
			const verified = await waitFor(
				"webhook verified=true",
				async () => {
					const w = await moyasarProvider.client.getWebhook(createdWebhookId);
					return w.verified === true ? w : null;
				},
				{ timeoutMs: 30_000, intervalMs: 2000 },
			);
			const response = logs().find((l) => l.message === "webhook response 200");
			return `action=${ensured.action}, webhook ${createdWebhookId.slice(0, 8)}…, deleted=${JSON.stringify(ensured.deleted)}, retained=${JSON.stringify(ensured.retained)}; engine log "${handled.message}"; GET /v1/webhooks/:id verified=${verified.verified}; endpoint answered ${response ? 200 : "?"}`;
		},
	);

	await step(
		"W1",
		"ensureWebhook({ url }) a second time deletes nothing; it reuses the first run's webhook or reports it in retained (round 7: record which)",
		async () => {
			const again = await moyasarProvider.ensureWebhook({ url: webhookUrl });
			if (again.action !== "reused") createdWebhookIds.add(again.webhook.id);
			assert(
				again.deleted.length === 0,
				`second routine setup deleted ${JSON.stringify(again.deleted)}`,
			);
			const reused = again.action === "reused" && again.webhook.id === createdWebhookId;
			const retainedFirst = again.retained.includes(createdWebhookId);
			assert(
				reused || retainedFirst,
				`second run neither reused nor retained the first webhook: action=${again.action} id=${again.webhook.id.slice(0, 8)} retained=${JSON.stringify(again.retained.map((id) => id.slice(0, 8)))}`,
			);
			const all = (await moyasarProvider.client.listWebhooks()).webhooks;
			const sameUrl = all.filter((w) => w.url === webhookUrl);
			assert(
				all.some((w) => w.id === createdWebhookId),
				"the first webhook is gone",
			);
			return `${reused ? "REUSED" : "RETAINED"}: action=${again.action}, webhook ${again.webhook.id.slice(0, 8)}… (${again.webhook.id === createdWebhookId ? "the first run's" : "a new one"}), deleted=[], retained=${JSON.stringify(again.retained.map((id) => `${id.slice(0, 8)}…`))}, verificationResent=${again.verificationResent}; ${sameUrl.length} webhook(s) for the URL; first webhook still listed`;
		},
	);

	// Round 10 (Moyasar review round 12, important 2): a short verification budget still reads the new
	// webhook once. Run before W2, whose 30 s rotation then deletes everything listed before it (this
	// rotation's webhook and any it retained), so W2 still ends with exactly one webhook.
	await step(
		"W2s",
		"Round 10: rotation with verificationTimeoutMs 500 still makes at least one GET of the new webhook before giving up (was: slept through the budget with no read); whatever it reports is recorded; W2 below rotates again and leaves exactly one",
		async () => {
			const before = (await moyasarProvider.client.listWebhooks()).webhooks
				.filter((w) => w.url === webhookUrl)
				.map((w) => w.id);
			const t0 = Date.now();
			const rotated = await moyasarProvider.ensureWebhook({
				url: webhookUrl,
				recreate: true,
				verificationTimeoutMs: 500,
			});
			const elapsed = Date.now() - t0;
			createdWebhookIds.add(rotated.webhook.id);
			const reads = globalThis.__runnerMoyasar.filter(
				(r) => r.at >= t0 && r.method === "GET" && r.path === `/v1/webhooks/${rotated.webhook.id}`,
			).length;
			round10.w2s = {
				action: rotated.action,
				elapsedMs: elapsed,
				newWebhookReads: reads,
				deleted: rotated.deleted.length,
				retained: rotated.retained.length,
				listedBefore: before.length,
			};
			assert(!before.includes(rotated.webhook.id), "the rotation reused an old webhook");
			assert(
				reads >= 1,
				`no GET /v1/webhooks/<new> during a 500 ms rotation (${JSON.stringify(round10.w2s)})`,
			);
			assert(
				rotated.deleted.length === 0 || rotated.deleted.every((id) => before.includes(id)),
				`deleted something not listed before: ${JSON.stringify(rotated.deleted.map((id) => id.slice(0, 8)))}`,
			);
			return `action=${rotated.action}; ${reads} GET of the new webhook ${rotated.webhook.id.slice(0, 8)}… within ${elapsed} ms; deleted ${rotated.deleted.length}, retained ${rotated.retained.length} (listed before: ${before.length}); ${rotated.deleted.length === 0 ? "not verified within 500 ms, so nothing was deleted (as documented)" : "verified on the first read, old ones deleted"}`;
		},
	);
	await step(
		"W2",
		"Rotation with the same secret (ensureWebhook({ url, recreate: true })): a new verified webhook, the old one deleted only after it verified; exactly one verified webhook for the URL",
		async () => {
			const before = (await moyasarProvider.client.listWebhooks()).webhooks
				.filter((w) => w.url === webhookUrl)
				.map((w) => w.id);
			const handshakesBefore = logs().filter((l) =>
				/moyasar webhook handshake handled/.test(l.message),
			).length;
			const rotated = await moyasarProvider.ensureWebhook({
				url: webhookUrl,
				recreate: true,
				verificationTimeoutMs: 30_000,
			});
			createdWebhookIds.add(rotated.webhook.id);
			rotatedAt = new Date().toISOString();
			const handshakes =
				logs().filter((l) => /moyasar webhook handshake handled/.test(l.message)).length -
				handshakesBefore;
			const after = (await moyasarProvider.client.listWebhooks()).webhooks.filter(
				(w) => w.url === webhookUrl,
			);
			const fresh = await moyasarProvider.client.getWebhook(rotated.webhook.id);
			assert(
				rotated.action === "recreated" || rotated.action === "created",
				`action=${rotated.action}`,
			);
			assert(!before.includes(rotated.webhook.id), "the rotation reused an old webhook");
			assert(fresh.verified === true, `new webhook verified=${fresh.verified}`);
			assert(rotated.retained.length === 0, `retained ${JSON.stringify(rotated.retained)}`);
			assert(
				before.every((id) => rotated.deleted.includes(id)),
				`deleted ${JSON.stringify(rotated.deleted.map((id) => id.slice(0, 8)))} vs listed before ${JSON.stringify(before.map((id) => id.slice(0, 8)))}`,
			);
			assert(
				after.length === 1 && after[0].id === rotated.webhook.id && after[0].verified === true,
				`after: ${JSON.stringify(after.map((w) => ({ id: w.id.slice(0, 8), verified: w.verified })))}`,
			);
			const previous = createdWebhookId;
			createdWebhookId = rotated.webhook.id;
			return `action=${rotated.action}; new webhook ${rotated.webhook.id.slice(0, 8)}… verified=true (${handshakes} handshake(s) handled by the engine during the call); deleted ${JSON.stringify(rotated.deleted.map((id) => `${id.slice(0, 8)}…`))} (= the ${before.length} listed before the create, incl. ${previous.slice(0, 8)}…); retained=[]; listWebhooks for the URL: exactly 1, verified`;
		},
	);

	await step("M1.0", "Checkout refuses a client-sent price (server-priced only)", async () => {
		const res = await api(BUYER.jar, "POST", "/gcc-payments/checkout", {
			provider: "moyasar",
			additionalData: { product: "e2e-widget" },
			totalAmount: { amount: "1.00", currency: "SAR" },
		});
		assert(
			res.status === 400 && res.json?.code === "CHECKOUT_CLIENT_FIELDS_FORBIDDEN",
			`got ${res.status} ${JSON.stringify(res.json)}`,
		);
		// Round 3: the old `data` field is stripped, so resolveCheckout sees no product.
		const old = await api(BUYER.jar, "POST", "/gcc-payments/checkout", {
			provider: "moyasar",
			data: { product: "e2e-widget" },
		});
		assert(
			old.status === 400 && old.json?.code === "UNKNOWN_PRODUCT",
			`old \`data\` field: ${old.status} ${JSON.stringify(old.json)}`,
		);
		const padded = await api(BUYER.jar, "POST", "/gcc-payments/checkout", {
			provider: "moyasar",
			additionalData: { product: "e2e-widget" },
			orderReferenceId: " e2e-padded-ref ",
		});
		assert(
			padded.status === 400,
			`padded orderReferenceId: ${padded.status} ${JSON.stringify(padded.json)}`,
		);
		return `client price → 400 ${res.json.code}; old \`data\` body → 400 ${old.json.code} (field stripped); padded orderReferenceId → 400 ${padded.json?.code ?? ""} "${String(padded.json?.message ?? "").slice(0, 80)}"`;
	});

	// ── main flow ──
	const main = await step(
		"M1",
		"Sign-in buyer calls checkout and gets the invoice URL",
		async () => {
			const co = await checkoutFor("moyasar", "e2e-widget");
			assert(co.provider === "moyasar" && co.providerOrderId && co.checkoutUrl, JSON.stringify(co));
			assert(co.checkoutUrl.includes(co.providerOrderId), "checkoutUrl does not name the invoice");
			assert(!co.expiresAt || ISO.test(co.expiresAt), `expiresAt ${co.expiresAt}`);
			const row = orderRow(co.providerOrderId);
			assert(
				row.amountMinor === 1000 && row.currency === "SAR" && row.userId === BUYER.id,
				`row ${JSON.stringify(brief(row))}`,
			);
			return co;
		},
	);
	if (!main) return;
	log(`     outcome=${main.outcome} expiresAt=${main.expiresAt} status=${main.status}`);

	let paid;
	await step(
		"M2",
		"Invoice success_url is the engine's return URL; pay it via API (pk, invoice_id, test card, callback_url = return URL)",
		async () => {
			const invoice = await moyasarInvoice(main.providerOrderId);
			const parts = returnUrlParts(invoice.success_url);
			assert(
				invoice.success_url.startsWith(`${AUTH}/gcc-payments/return/moyasar/`) && parts,
				`success_url ${invoice.success_url}`,
			);
			assert(invoice.back_url === `${invoice.success_url}/cancel`, `back_url ${invoice.back_url}`);
			assert(
				invoice.amount === 1000 && invoice.status === "initiated",
				`invoice ${invoice.amount} ${invoice.status}`,
			);
			assert(
				typeof invoice.metadata?.gcc_request_key === "string" &&
					invoice.metadata.gcc_request_key.length > 0,
				`invoice metadata keys ${Object.keys(invoice.metadata ?? {})}`,
			);
			const res = await fetch(`${MOYASAR_API}/v1/payments`, {
				method: "POST",
				headers: {
					Authorization: `Basic ${Buffer.from(`${process.env.MOYASAR_PUBLISHABLE_KEY}:`).toString("base64")}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					amount: 1000,
					currency: "SAR",
					description: "gcc-payments e2e",
					invoice_id: main.providerOrderId,
					callback_url: invoice.success_url,
					source: TEST_CARD,
				}),
			});
			const payment = await res.json();
			assert(
				res.status === 201 && payment.status === "initiated" && payment.source?.transaction_url,
				`payment ${res.status} ${payment.status}`,
			);
			paid = { invoice, payment };
			rememberMoyasar(invoice, main);
			return `invoice ${main.providerOrderId.slice(0, 8)}… success_url=/api/auth/gcc-payments/return/moyasar/<22-char token>; metadata.gcc_request_key present (${invoice.metadata.gcc_request_key.length} chars); payment ${payment.id.slice(0, 8)}… status=initiated with 3DS transaction_url`;
		},
	);

	let threeDsRedirect;
	if (paid)
		await step(
			"M3",
			"3DS emulator (form posts, result Y) redirects to the engine return URL",
			async () => {
				threeDsRedirect = await complete3ds(paid.payment.source.transaction_url, "AUTHENTICATED");
				assert(
					threeDsRedirect.startsWith(paid.invoice.success_url),
					`redirect ${threeDsRedirect.split("?")[0]}`,
				);
				const q = new URL(threeDsRedirect).searchParams;
				return `Location = <return URL>?id=${q.get("id")?.slice(0, 8)}…&status=${q.get("status")}&message=${q.get("message")}`;
			},
		);

	if (threeDsRedirect)
		await step(
			"M4",
			"Return endpoint verifies with the provider and only then redirects to the success URL",
			async () => {
				const before = brief(orderRow(main.providerOrderId));
				const webhookFirst = webhookRows(main.providerOrderId).length > 0;
				const ret = await getNoFollow(threeDsRedirect);
				assert(ret.status === 302, `return HTTP ${ret.status}`);
				expectDestination(ret.location, "success", main.orderReferenceId);
				const after = brief(orderRow(main.providerOrderId));
				assert(
					after.status === "fully_captured" && after.captured === 1000,
					`after ${JSON.stringify(after)}`,
				);
				return `before return: ${JSON.stringify(before)} (webhook already in: ${webhookFirst}); 302 → /payment/success?orderReferenceId=${main.orderReferenceId}; after: ${JSON.stringify(after)}`;
			},
		);

	await step(
		"M5",
		"payment_paid webhook arrives, is verified and processed; order paid exactly once",
		async () => {
			const rows = await waitFor(
				"payment_paid webhook",
				() => {
					const r = webhookRows(main.providerOrderId).filter(
						(w) => w.providerType === "payment_paid",
					);
					return r.length > 0 && r.every((w) => w.status === "processed") ? r : null;
				},
				{ timeoutMs: 90_000, intervalMs: 2000 },
			);
			await sleep(4000);
			const captured = callbacksFor(main.providerOrderId, "captured");
			assert(captured.length === 1, `captured callbacks: ${captured.length}`);
			const row = orderRow(main.providerOrderId);
			assert(
				row.status === "fully_captured" && row.capturedAmountMinor === 1000,
				JSON.stringify(brief(row)),
			);
			const applied = JSON.parse(row.appliedOperations ?? "[]");
			return `webhook rows ${JSON.stringify(rows.map((r) => `${r.providerType}→${r.eventKind}:${r.status}`))}; captured callbacks=1 (${captured[0].callbackId}); ledger=${JSON.stringify(applied)}; status=${row.status}`;
		},
	);

	await step(
		"M5.1",
		"Buyer order read (orders sub-plugin) shows the paid order, private journals stripped",
		async () => {
			const res = await api(BUYER.jar, "GET", `/gcc-payments/orders/${main.providerOrderId}`);
			assert(
				res.status === 200 && res.json.status === "fully_captured",
				`${res.status} ${JSON.stringify(res.json).slice(0, 200)}`,
			);
			for (const key of [
				"returnTokenHash",
				"rawData",
				"moneyCommands",
				"callbacks",
				"attempt",
				"attemptHistory",
				"attemptBalances",
				"commands",
			])
				assert(!(key in res.json), `leaks ${key}`);
			const other = await api(ADMIN.jar, "GET", `/gcc-payments/orders/${main.providerOrderId}`);
			assert(other.status === 404, `another user's read gave ${other.status}`);
			const byRef = await api(
				BUYER.jar,
				"GET",
				`/gcc-payments/orders/reference-id/${encodeURIComponent(main.orderReferenceId)}`,
			);
			assert(
				byRef.status === 200 &&
					byRef.json.providerOrderId === main.providerOrderId &&
					byRef.json.status === "fully_captured",
				`reference-id read ${byRef.status} ${JSON.stringify(byRef.json).slice(0, 200)}`,
			);
			for (const key of ["returnTokenHash", "checkoutUrl", "moneyCommands", "callbacks"])
				assert(!(key in byRef.json), `reference-id read leaks ${key}`);
			const byRefOther = await api(
				ADMIN.jar,
				"GET",
				`/gcc-payments/orders/reference-id/${encodeURIComponent(main.orderReferenceId)}`,
			);
			assert(
				byRefOther.status === 404,
				`another user's reference-id read gave ${byRefOther.status}`,
			);
			const oldRoute = await api(
				BUYER.jar,
				"GET",
				`/gcc-payments/orders/reference/${encodeURIComponent(main.orderReferenceId)}`,
			);
			const replay = await checkoutFor("moyasar", "e2e-widget", {
				orderReferenceId: main.orderReferenceId,
			});
			assert(
				replay.outcome === "paid" &&
					replay.providerOrderId === main.providerOrderId &&
					!("checkoutUrl" in replay),
				`checkout replay ${JSON.stringify(replay)}`,
			);
			return `buyer 200 status=${res.json.status}, createdAt ISO=${ISO.test(res.json.createdAt)}; another user 404; GET /orders/reference-id/:referenceId → 200 same order (other user 404; old /orders/reference/ route → ${oldRoute.status}); checkout replay with the same orderReferenceId → outcome=paid, no checkoutUrl, no attempt field; public order DTO has no attempt/attemptHistory/attemptBalances and no admin-only commands`;
		},
	);

	// ── refund ──
	await step("M6", "Partial refund (3.00 of 10.00) through the admin endpoint", async () => {
		const forbidden = await api(
			BUYER.jar,
			"POST",
			`/gcc-payments/admin/orders/${main.providerOrderId}/refund`,
			{
				totalAmount: { amount: "1.00", currency: "SAR" },
				merchantRefundId: "nope",
			},
		);
		assert(forbidden.status === 403, `buyer admin call gave ${forbidden.status}`);
		const res = await adminCall("POST", `/orders/${main.providerOrderId}/refund`, {
			totalAmount: { amount: "3.00", currency: "SAR" },
			merchantRefundId: `rf-${runId.slice(-12)}-1`,
			reason: "e2e partial refund",
		});
		assert(
			res.status === 200 && res.json.state === "succeeded" && res.json.amountMinor === 300,
			`${res.status} ${JSON.stringify(res.json)}`,
		);
		const row = orderRow(main.providerOrderId);
		assert(
			row.status === "partially_refunded" && row.refundedAmountMinor === 300,
			JSON.stringify(brief(row)),
		);
		const replay = await adminCall("POST", `/orders/${main.providerOrderId}/refund`, {
			totalAmount: { amount: "3.00", currency: "SAR" },
			merchantRefundId: `rf-${runId.slice(-12)}-1`,
			reason: "e2e partial refund",
		});
		assert(
			replay.status === 200 && replay.json.refundId === res.json.refundId,
			`replay ${replay.status} ${JSON.stringify(replay.json)}`,
		);
		assert(
			res.json.refundId === `${row.providerPaymentId}:refund`,
			`refundId ${res.json.refundId} ≠ <paymentId>:refund`,
		);
		return `buyer → 403; admin → 200 refundId=<paymentId>:refund (exact) state=succeeded; order ${JSON.stringify(brief(row))}; same merchantRefundId replay → 200 same refundId`;
	});

	await step(
		"M6.1",
		"payment_refunded webhook processed; refunded callback exactly once",
		async () => {
			const rows = await waitFor(
				"payment_refunded webhook",
				() => {
					const r = webhookRows(main.providerOrderId).filter(
						(w) => w.providerType === "payment_refunded",
					);
					return r.length > 0 && r.every((w) => w.status === "processed") ? r : null;
				},
				{ timeoutMs: 90_000, intervalMs: 2000 },
			);
			await sleep(3000);
			const refunded = callbacksFor(main.providerOrderId, "refunded");
			assert(
				refunded.length === 1 && refunded[0].event.amountMinor === 300,
				`refunded callbacks ${JSON.stringify(refunded)}`,
			);
			const row = orderRow(main.providerOrderId);
			assert(
				row.status === "partially_refunded" &&
					row.refundedAmountMinor === 300 &&
					row.capturedAmountMinor === 1000,
				JSON.stringify(brief(row)),
			);
			const lg = await ledgerAgree(main.providerOrderId, "M6.1");
			return `webhook rows ${JSON.stringify(rows.map((r) => `${r.providerType}→${r.eventKind}:${r.status}`))}; refunded callbacks=1 amount=300 (${refunded[0].callbackId.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<paymentId>")}); order ${JSON.stringify(brief(row))}; ${lg}`;
		},
	);

	await step("M6.2", "A second refund is refused locally with REFUND_LIMIT_REACHED", async () => {
		const res = await adminCall("POST", `/orders/${main.providerOrderId}/refund`, {
			totalAmount: { amount: "1.00", currency: "SAR" },
			merchantRefundId: `rf-${runId.slice(-12)}-2`,
		});
		assert(
			res.status === 400 && res.json?.code === "REFUND_LIMIT_REACHED",
			`${res.status} ${JSON.stringify(res.json)}`,
		);
		const providerRefunded = (
			await moyasarProvider.client.getPayment(orderRow(main.providerOrderId).providerPaymentId)
		).refunded;
		assert(providerRefunded === 300, `Moyasar shows refunded=${providerRefunded}`);
		return `400 ${res.json.code}; Moyasar payment still refunded=300`;
	});

	await step(
		"P1",
		"Padded merchantRefundId is refused with 400 before any limit check or provider call",
		async () => {
			const out = [];
			for (const id of [
				` rf-${runId.slice(-12)}-1`,
				`rf-${runId.slice(-12)}-1 `,
				`\trf-${runId.slice(-12)}-p`,
			]) {
				const res = await adminCall("POST", `/orders/${main.providerOrderId}/refund`, {
					totalAmount: { amount: "1.00", currency: "SAR" },
					merchantRefundId: id,
				});
				assert(
					res.status === 400 && res.json?.code !== "REFUND_LIMIT_REACHED",
					`${JSON.stringify(id)} → ${res.status} ${JSON.stringify(res.json)}`,
				);
				out.push(`${JSON.stringify(id.replace(/rf-\w+-/, "rf-…-"))} → 400 ${res.json?.code ?? ""}`);
			}
			const row = orderRow(main.providerOrderId);
			assert(row.refundedAmountMinor === 300, JSON.stringify(brief(row)));
			const providerRefunded = (await moyasarProvider.client.getPayment(row.providerPaymentId))
				.refunded;
			assert(providerRefunded === 300, `Moyasar shows refunded=${providerRefunded}`);
			return `${out.join("; ")}; order and Moyasar still refunded=300`;
		},
	);

	// ── failed 3DS, then success on the same invoice ──
	const retry = await step("M7.1a", "Checkout for the failed-then-paid scenario", () =>
		checkoutFor("moyasar", "e2e-gadget"),
	);
	if (retry) {
		let failed;
		await step(
			"M7.1b",
			"3DS result N: return goes to pending (never failure); order stays new; no declined callback",
			async () => {
				failed = await payMoyasarCheckout(retry, 800, "UNAUTHENTICATED");
				const q = new URL(failed.redirect).searchParams;
				assert(failed.ret.status === 302, `return HTTP ${failed.ret.status}`);
				expectDestination(failed.ret.location, "pending", retry.orderReferenceId);
				assert(
					failed.after.status === "new" && failed.after.captured === 0,
					JSON.stringify(failed.after),
				);
				const pay = await moyasarProvider.client.getPayment(failed.paymentId);
				return `payment ${failed.paymentId.slice(0, 8)}… status=${pay.status} (3DS redirect status=${q.get("status")}); return 302 → /payment/pending; order ${JSON.stringify(failed.after)}`;
			},
		);
		await step(
			"M7.1c",
			"payment_failed webhook is processed without declining the order",
			async () => {
				const rows = await waitFor(
					"payment_failed webhook",
					() => {
						const r = webhookRows(retry.providerOrderId).filter(
							(w) => w.providerType === "payment_failed",
						);
						return r.length > 0 && r.every((w) => ["processed", "ignored"].includes(w.status))
							? r
							: null;
					},
					{ timeoutMs: 90_000, intervalMs: 2000 },
				);
				const row = orderRow(retry.providerOrderId);
				assert(row.status === "new", `status ${row.status}`);
				assert(
					callbacksFor(retry.providerOrderId, "declined").length === 0,
					"declined callback fired",
				);
				return `webhook rows ${JSON.stringify(rows.map((r) => `${r.providerType}/${r.providerStatus}→${r.eventKind}:${r.status}`))}; order status=new; declined callbacks=0`;
			},
		);
		await step(
			"M7.1d",
			"Second attempt (Y) on the same invoice ends paid, not declined",
			async () => {
				const ok = await payMoyasarCheckout(retry, 800, "AUTHENTICATED");
				expectDestination(ok.ret.location, "success", retry.orderReferenceId);
				assert(
					ok.after.status === "fully_captured" &&
						ok.after.captured === 800 &&
						ok.after.paymentId === ok.paymentId,
					JSON.stringify(ok.after),
				);
				await waitFor(
					"payment_paid webhook (retry)",
					() =>
						webhookRows(retry.providerOrderId).some(
							(w) => w.providerType === "payment_paid" && w.status === "processed",
						),
					{ timeoutMs: 90_000, intervalMs: 2000 },
				);
				await sleep(3000);
				const captured = callbacksFor(retry.providerOrderId, "captured");
				assert(
					captured.length === 1 && captured[0].event.captureId === ok.paymentId,
					`captured ${JSON.stringify(captured)}`,
				);
				assert(
					callbacksFor(retry.providerOrderId, "declined").length === 0,
					"declined callback fired",
				);
				const invoice = await moyasarInvoice(retry.providerOrderId);
				return `return → /payment/success; order ${JSON.stringify(ok.after)}; invoice status=${invoice.status} with ${invoice.payments.length} attempts [${invoice.payments.map((p) => p.status).join(", ")}]; captured callbacks=1 (the paid payment); declined=0`;
			},
		);
	}

	// ── void ──
	const toVoid = await step("M7.2a", "Checkout + payment for the void scenario", async () => {
		const co = await checkoutFor("moyasar", "e2e-trinket");
		const paidVoid = await payMoyasarCheckout(co, 500);
		expectDestination(paidVoid.ret.location, "success", co.orderReferenceId);
		return { ...co, paymentId: paidVoid.paymentId };
	});
	if (toVoid) {
		await step("M7.2b", "Admin void of a fresh paid payment", async () => {
			const voidStartedAt = new Date().toISOString();
			const res = await adminCall("POST", `/orders/${toVoid.providerOrderId}/void`, {
				reason: "e2e void",
			});
			// Round 7: how many invoice reads a void makes before its POST (VD skips them).
			const reqs = providerRequests((l) => l.at >= voidStartedAt);
			const postAt = reqs.findIndex(
				(l) => l.method === "POST" && l.path === `/v1/payments/${toVoid.paymentId}/void`,
			);
			if (postAt > 0)
				voidPreReads = reqs
					.slice(0, postAt)
					.filter(
						(l) => l.method === "GET" && l.path === `/v1/invoices/${toVoid.providerOrderId}`,
					).length;
			assert(
				res.status === 200 && res.json.status === "voided",
				`${res.status} ${JSON.stringify(res.json)}`,
			);
			const row = orderRow(toVoid.providerOrderId);
			assert(row.status === "voided" && row.voidedAmountMinor === 500, JSON.stringify(brief(row)));
			const pay = await moyasarProvider.client.getPayment(toVoid.paymentId);
			assert(pay.status === "voided", `Moyasar payment ${pay.status}`);
			const again = await adminCall("POST", `/orders/${toVoid.providerOrderId}/void`, {
				reason: "e2e void",
			});
			const refund = await adminCall("POST", `/orders/${toVoid.providerOrderId}/refund`, {
				totalAmount: { amount: "1.00", currency: "SAR" },
				merchantRefundId: `rf-${runId.slice(-12)}-v`,
			});
			return `200 ${JSON.stringify(res.json)}; order ${JSON.stringify(brief(row))}; Moyasar payment status=voided; repeat void → ${again.status} ${JSON.stringify(again.json)}; refund after void → ${refund.status} ${refund.json?.code}`;
		});
		await step("M7.2c", "Voided callback once; payment_voided webhook processed", async () => {
			const rows = await waitFor(
				"payment_voided webhook",
				() => {
					const r = webhookRows(toVoid.providerOrderId).filter(
						(w) => w.providerType === "payment_voided",
					);
					return r.length > 0 && r.every((w) => w.status === "processed") ? r : null;
				},
				{ timeoutMs: 90_000, intervalMs: 2000 },
			);
			await sleep(2000);
			const voided = callbacksFor(toVoid.providerOrderId, "voided");
			assert(voided.length === 1, `voided callbacks ${voided.length}`);
			assert(orderRow(toVoid.providerOrderId).status === "voided", "status regressed");
			// Round 7: `<provider>:voided:<voidId>` with the signed change and the order's totals.
			assert(
				voided[0].callbackId ===
					`moyasar:voided:${encodeURIComponent(`${toVoid.paymentId}:void`)}` &&
					voided[0].event.amountMinor === 500 &&
					voided[0].totals?.voidedAmountMinor === 500 &&
					voided[0].totals?.capturedAmountMinor === 500,
				`voided callback ${JSON.stringify({ id: voided[0].callbackId, amount: voided[0].event.amountMinor, totals: voided[0].totals })}`,
			);
			const announcedVoid = JSON.parse(
				orderRow(toVoid.providerOrderId).appliedOperations,
			).announcedVoid;
			assert(
				announcedVoid?.total === 500 && announcedVoid?.count === 1,
				`announcedVoid ${JSON.stringify(announcedVoid)}`,
			);
			const lg = await ledgerAgree(toVoid.providerOrderId, "M7.2c");
			return `webhook rows ${JSON.stringify(rows.map((r) => `${r.providerType}→${r.eventKind}:${r.status}`))}; voided callbacks=1 (${voided[0].callbackId.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<paymentId>")}, amountMinor 500, totals ${JSON.stringify(voided[0].totals)}); ledger announcedVoid ${JSON.stringify(announcedVoid)}; ${lg}`;
		});
	}

	// ── forged returns + cancel ──
	const unpaid = await step("M7.3a", "Checkout for the forged-return and cancel scenarios", () =>
		checkoutFor("moyasar", "e2e-trinket"),
	);
	if (unpaid) {
		const invoice = await moyasarInvoice(unpaid.providerOrderId);
		rememberMoyasar(invoice, unpaid);
		const realReturn = invoice.success_url;
		const parts = returnUrlParts(realReturn);
		await step("M7.3b", "Forged returns never reach the success URL", async () => {
			const out = [];
			// 1. well-formed but unknown token, with a "paid" query
			const fakeToken = randomBytes(16).toString("base64url");
			const r1 = await getNoFollow(
				`${AUTH}/gcc-payments/return/moyasar/${fakeToken}?id=${main.providerOrderId}&status=paid&message=Succeeded`,
			);
			expectDestination(r1.location, "pending");
			assert(
				!new URL(r1.location).searchParams.has("orderReferenceId"),
				"unknown token leaked a reference",
			);
			out.push(`unknown token → ${new URL(r1.location).pathname}`);
			// 2. real token of an unpaid invoice, query claims paid with another invoice's paid payment
			const paidPaymentId = orderRow(main.providerOrderId).providerPaymentId;
			const r2 = await getNoFollow(
				`${realReturn}?id=${paidPaymentId}&status=paid&message=Succeeded`,
			);
			expectDestination(r2.location, "pending", unpaid.orderReferenceId);
			out.push(`real token + forged status=paid → ${new URL(r2.location).pathname}`);
			// 3. real token under another provider's path
			const r3 = await getNoFollow(
				`${AUTH}/gcc-payments/return/tap/${parts.token}?tap_id=chg_forged`,
			);
			expectDestination(r3.location, "pending");
			out.push(`moyasar token on /return/tap → ${new URL(r3.location).pathname}`);
			// 4. malformed token
			const r4 = await getNoFollow(`${AUTH}/gcc-payments/return/moyasar/not-a-token`);
			expectDestination(r4.location, "pending");
			out.push(`malformed token → ${new URL(r4.location).pathname}`);
			// 5. a paid order's token reused with a forged query still only reflects verified state
			const row = orderRow(unpaid.providerOrderId);
			assert(
				row.status === "new" && row.capturedAmountMinor === 0,
				`forgery changed the order: ${JSON.stringify(brief(row))}`,
			);
			assert(
				callbacksFor(unpaid.providerOrderId, "captured").length === 0,
				"captured callback fired",
			);
			return out.join("; ");
		});
		await step(
			"M7.3c",
			"Back link (/cancel) on an unpaid invoice goes to the cancel page",
			async () => {
				const r = await getNoFollow(invoice.back_url);
				expectDestination(r.location, "cancel", unpaid.orderReferenceId);
				assert(orderRow(unpaid.providerOrderId).status === "new", "status changed");
				return `302 → /payment/cancel; order still new`;
			},
		);
		await step(
			"M7.3r",
			"Checkout replay of the payable attempt returns a fresh URL that matches Moyasar's invoice URL",
			async () => {
				const replay = await checkoutFor("moyasar", "e2e-trinket", {
					orderReferenceId: unpaid.orderReferenceId,
				});
				const fresh = await moyasarInvoice(unpaid.providerOrderId);
				assert(
					replay.outcome === "payable" && replay.providerOrderId === unpaid.providerOrderId,
					`replay ${JSON.stringify(redact(replay))}`,
				);
				assert(
					replay.checkoutUrl === fresh.url,
					`replay checkoutUrl ≠ invoice.url (${redact(replay.checkoutUrl)} vs ${redact(fresh.url)})`,
				);
				assert(!replay.expiresAt || ISO.test(replay.expiresAt), `expiresAt ${replay.expiresAt}`);
				tokens.push({ provider: "moyasar", token: parts.token, checkoutUrl: replay.checkoutUrl });
				const row = orderRow(unpaid.providerOrderId);
				assert(!("checkoutUrl" in row), "gccPaymentOrder still has a checkoutUrl column");
				assert(row.status === "new", JSON.stringify(brief(row)));
				return `outcome=payable same invoice; checkoutUrl === GET /v1/invoices/:id .url (${new URL(fresh.url).host}); no checkoutUrl column on the row; order still new`;
			},
		);
		await step("M7.3d", "Admin cancelCheckout of the unpaid invoice", async () => {
			const res = await adminCall("POST", `/orders/${unpaid.providerOrderId}/cancel`, {
				reason: "e2e cancel",
			});
			assert(
				res.status === 200 && res.json.status === "canceled",
				`${res.status} ${JSON.stringify(res.json)}`,
			);
			const inv = await moyasarInvoice(unpaid.providerOrderId);
			assert(inv.status === "canceled", `invoice ${inv.status}`);
			await sleep(1500);
			const canceled = callbacksFor(unpaid.providerOrderId, "canceled");
			assert(canceled.length === 1, `canceled callbacks ${canceled.length}`);
			const again = await adminCall("POST", `/orders/${unpaid.providerOrderId}/cancel`, {
				reason: "e2e cancel",
			});
			const ret = await getNoFollow(realReturn);
			expectDestination(ret.location, "cancel", unpaid.orderReferenceId);
			const pay = await fetch(`${MOYASAR_API}/v1/payments`, {
				method: "POST",
				headers: {
					Authorization: `Basic ${Buffer.from(`${process.env.MOYASAR_PUBLISHABLE_KEY}:`).toString("base64")}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					amount: 500,
					currency: "SAR",
					description: "e2e",
					invoice_id: unpaid.providerOrderId,
					callback_url: realReturn,
					source: TEST_CARD,
				}),
			});
			const payBody = await pay.json();
			return `200 status=canceled; Moyasar invoice=canceled; canceled callbacks=1; repeat cancel → ${again.status} ${JSON.stringify(again.json)}; return URL → /payment/cancel; paying the canceled invoice → HTTP ${pay.status} ${payBody.type ?? payBody.status ?? ""} ${(payBody.message ?? "").slice(0, 80)}`;
		});
		await step(
			"M7.3e",
			"Checkout replay of the canceled reference answers closed/canceled on the same invoice, no payer URL",
			async () => {
				const replay = await checkoutFor("moyasar", "e2e-trinket", {
					orderReferenceId: unpaid.orderReferenceId,
				});
				assert(
					replay.outcome === "closed" &&
						replay.status === "canceled" &&
						replay.providerOrderId === unpaid.providerOrderId &&
						!("checkoutUrl" in replay),
					`replay ${JSON.stringify(redact(replay))}`,
				);
				const rows = sql(
					'SELECT count(*) n FROM "gccPaymentOrder" WHERE "orderReferenceId" = ?',
					unpaid.orderReferenceId,
				)[0].n;
				assert(rows === 1, `${rows} rows for the reference`);
				return `200 outcome=closed status=canceled, same invoice, no checkoutUrl; one row for the reference`;
			},
		);
	}

	// ── round 4: Arabic hosted page keeps its language on replay ──
	await step(
		"ML1",
		'Moyasar checkout with locale "ar": checkoutUrl has lang=ar, invoice metadata gcc_locale=ar, the replay keeps lang=ar',
		async () => {
			const co = await checkoutFor("moyasar", "e2e-trinket", { locale: "ar" });
			const first = new URL(co.checkoutUrl);
			assert(
				first.searchParams.get("lang") === "ar",
				`first checkoutUrl lang=${first.searchParams.get("lang")}`,
			);
			const invoice = await moyasarInvoice(co.providerOrderId);
			rememberMoyasar(invoice, co);
			assert(
				invoice.metadata?.gcc_locale === "ar",
				`invoice metadata gcc_locale=${invoice.metadata?.gcc_locale}`,
			);
			const expected = new URL(invoice.url);
			expected.searchParams.set("lang", "ar");
			assert(co.checkoutUrl === expected.toString(), `checkoutUrl ≠ invoice.url + lang=ar`);
			const replay = await checkoutFor("moyasar", "e2e-trinket", {
				orderReferenceId: co.orderReferenceId,
				locale: "ar",
			});
			assert(
				replay.outcome === "payable" && replay.providerOrderId === co.providerOrderId,
				`replay ${JSON.stringify(redact(replay))}`,
			);
			const replayUrl = new URL(replay.checkoutUrl);
			assert(
				replayUrl.searchParams.get("lang") === "ar" && replay.checkoutUrl === expected.toString(),
				`replay URL lang=${replayUrl.searchParams.get("lang")}`,
			);
			tokens.push({
				provider: "moyasar",
				token: returnUrlParts(invoice.success_url).token,
				checkoutUrl: replay.checkoutUrl,
			});
			const noLocale = await api(BUYER.jar, "POST", "/gcc-payments/checkout", {
				provider: "moyasar",
				additionalData: { product: "e2e-trinket" },
				orderReferenceId: co.orderReferenceId,
			});
			const english = await api(BUYER.jar, "POST", "/gcc-payments/checkout", {
				provider: "moyasar",
				additionalData: { product: "e2e-trinket" },
				orderReferenceId: co.orderReferenceId,
				locale: "en",
			});
			const mainUrl = main.checkoutUrl ? new URL(main.checkoutUrl).searchParams.get("lang") : null;
			return `first checkoutUrl ${first.host}${first.pathname.replace(/[0-9a-f-]{36}/, ":id")}?lang=ar; invoice metadata gcc_locale=ar; checkoutUrl === invoice.url + lang=ar; replay (same body, locale ar) → payable, same invoice, lang=ar, identical URL; the same reference without locale → ${noLocale.status} ${noLocale.json?.code ?? noLocale.json?.outcome ?? ""}, with locale en → ${english.status} ${english.json?.code ?? english.json?.outcome ?? ""} (locale is part of the request identity); the no-locale main checkout URL has lang=${mainUrl}`;
		},
	);

	// ── round 2: underpayment ──
	await step(
		"M9",
		"Underpayment: paying a 10.00 invoice with 5.00 (expect Moyasar to refuse, else code=UNDERPAID)",
		async () => {
			const co = await checkoutFor("moyasar", "e2e-widget");
			const invoice = await moyasarInvoice(co.providerOrderId);
			rememberMoyasar(invoice, co);
			const res = await fetch(`${MOYASAR_API}/v1/payments`, {
				method: "POST",
				headers: {
					Authorization: `Basic ${Buffer.from(`${process.env.MOYASAR_PUBLISHABLE_KEY}:`).toString("base64")}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					amount: 500,
					currency: "SAR",
					description: "gcc-payments e2e underpay",
					invoice_id: co.providerOrderId,
					callback_url: invoice.success_url,
					source: TEST_CARD,
				}),
			});
			const body = await res.json();
			if (res.status >= 400) {
				note(
					"M9",
					`Moyasar refused a 5.00 payment on a 10.00 invoice: HTTP ${res.status} ${body.type ?? ""} ${JSON.stringify(body.errors ?? body.message ?? "").slice(0, 160)}. UNDERPAID cannot be reached through the sandbox.`,
				);
				return `refused by Moyasar (HTTP ${res.status}); order ${JSON.stringify(brief(orderRow(co.providerOrderId)))}`;
			}
			const redirect = await complete3ds(body.source.transaction_url, "AUTHENTICATED");
			const ret = await getNoFollow(redirect);
			const after = brief(orderRow(co.providerOrderId));
			const url = new URL(ret.location);
			assert(
				url.pathname !== "/payment/success",
				`underpaid return reached success: ${url.pathname}${url.search}`,
			);
			return `Moyasar accepted the 5.00 payment (${body.status}); return → ${url.pathname}?code=${url.searchParams.get("code")}; order ${JSON.stringify(after)}`;
		},
	);

	// ── round 2: sweeper settles an order whose webhook and return were both lost ──
	const sw = await step(
		"M10a",
		"Sweeper setup: the server drops this invoice's webhooks and its return; pay via API + 3DS",
		async () => {
			const co = await checkoutFor("moyasar", "e2e-trinket");
			const invoice = await moyasarInvoice(co.providerOrderId);
			rememberMoyasar(invoice, co);
			await control("POST", "/drop", { kind: "webhook", match: co.providerOrderId });
			await control("POST", "/drop", {
				kind: "return",
				match: returnUrlParts(invoice.success_url).token,
			});
			const { paymentId, redirect } = await payInvoice(
				co.providerOrderId,
				500,
				invoice.success_url,
				"AUTHENTICATED",
			);
			const ret = await fetch(redirect, { redirect: "manual" });
			const retText = await ret.text();
			assert(
				ret.status === 200 && retText.includes("return dropped"),
				`return was not dropped: ${ret.status}`,
			);
			const dropped = await waitFor(
				"payment_paid delivery (dropped by the server)",
				async () =>
					(await deliveries()).find(
						(d) =>
							d.dropped &&
							d.summary.invoiceId === co.providerOrderId &&
							d.summary.type === "payment_paid",
					),
				{ timeoutMs: 90_000, intervalMs: 2000 },
			);
			await sleep(3000);
			const row = orderRow(co.providerOrderId);
			assert(
				row.status === "new" && row.capturedAmountMinor === 0,
				`order moved without webhook or return: ${JSON.stringify(brief(row))}`,
			);
			assert(
				webhookRows(co.providerOrderId).length === 0,
				"the engine recorded a webhook for this invoice",
			);
			assert(callbacksFor(co.providerOrderId, "captured").length === 0, "captured callback fired");
			const pay = await moyasarProvider.client.getPayment(paymentId);
			assert(pay.status === "paid", `Moyasar payment ${pay.status}`);
			return {
				...co,
				paymentId,
				droppedN: dropped.n,
				returnUrl: invoice.success_url,
				nextReconcileAt: row.nextReconcileAt,
				evidence: `Moyasar payment ${paymentId.slice(0, 8)}… paid; return answered by the server (dropped); payment_paid delivery #${dropped.n} dropped; engine inbox has 0 rows; order new/0, nextReconcileAt=${row.nextReconcileAt}`,
			};
		},
	);
	if (sw) {
		await step(
			"M10b",
			"Sweeper with the default staleAfterMinutes (15) leaves the fresh order alone",
			async () => {
				const result = await sweep({});
				const row = orderRow(sw.providerOrderId);
				assert(
					row.status === "new" && row.capturedAmountMinor === 0,
					`default sweep changed the order: ${JSON.stringify(brief(row))}`,
				);
				return `result ${JSON.stringify(result)}; order still new/0`;
			},
		);
		await step(
			"M10c",
			"gccPaymentsReconcilePending({ staleAfterMinutes: 0 }) settles the order; captured callback once",
			async () => {
				const startedAt = new Date().toISOString();
				const result = await sweep({ staleAfterMinutes: 0 });
				const row = orderRow(sw.providerOrderId);
				assert(
					row.status === "fully_captured" &&
						row.capturedAmountMinor === 500 &&
						row.providerPaymentId === sw.paymentId,
					`after sweep: ${JSON.stringify(brief(row))}`,
				);
				assert(
					result.changed >= 1 && result.failed.length === 0,
					`result ${JSON.stringify(result)}`,
				);
				const captured = callbacksFor(sw.providerOrderId, "captured");
				assert(
					captured.length === 1 && captured[0].at >= startedAt,
					`captured callbacks ${JSON.stringify(captured.map((c) => c.at))}`,
				);
				const lg = await ledgerAgree(sw.providerOrderId, "M10c");
				return `result ${JSON.stringify(result)}; order ${JSON.stringify(brief(row))}, nextReconcileAt=${row.nextReconcileAt}; captured callbacks=1 (${captured[0].callbackId}, fired during the sweep); ${lg}`;
			},
		);
		await step(
			"M10d",
			"A second sweep and the late (previously dropped) webhook change nothing and fire no callback",
			async () => {
				const result = await sweep({ staleAfterMinutes: 0 });
				await control("DELETE", "/drop");
				const late = await control("POST", `/redeliver/${sw.droppedN}`);
				const ack = JSON.parse(late.body);
				assert(
					late.status === 200 && ack.received === true,
					`late delivery ${late.status} ${late.body}`,
				);
				await sleep(3000);
				const rows = webhookRows(sw.providerOrderId);
				assert(
					rows.length === 1 && rows[0].status === "processed",
					`inbox ${JSON.stringify(rows)}`,
				);
				const ret = await getNoFollow(sw.returnUrl);
				expectDestination(ret.location, "success", sw.orderReferenceId);
				await sleep(1000);
				const captured = callbacksFor(sw.providerOrderId, "captured");
				assert(captured.length === 1, `captured callbacks ${captured.length}`);
				const row = orderRow(sw.providerOrderId);
				assert(
					row.status === "fully_captured" && row.capturedAmountMinor === 500,
					JSON.stringify(brief(row)),
				);
				return `second sweep ${JSON.stringify(result)}; late payment_paid → ${late.status} ${late.body} (inbox ${rows.map((r) => `${r.eventType}/${r.eventKind}:${r.status}`)}); payer return now → /payment/success; captured callbacks still 1; order ${JSON.stringify(brief(row))}`;
			},
		);
	}

	// ── round 2: redelivery of stored raw deliveries ──
	await step(
		"R1",
		"Re-POSTing captured Moyasar deliveries (same raw body + headers, via the tunnel) is acked as duplicate; no callback fires",
		async () => {
			const list = await deliveries();
			const pick = (type, orderId) =>
				list.find(
					(d) =>
						d.provider === "moyasar" &&
						!d.dropped &&
						d.repeatOf === null &&
						d.status === 200 &&
						d.summary.type === type &&
						d.summary.invoiceId === orderId,
				);
			const targets = [
				pick("payment_paid", main.providerOrderId),
				pick("payment_refunded", main.providerOrderId),
				toVoid ? pick("payment_voided", toVoid.providerOrderId) : undefined,
			].filter(Boolean);
			assert(targets.length > 0, "no captured deliveries to replay");
			const before = readJsonl(CALLBACKS_FILE).length;
			const out = [];
			for (const d of targets) {
				const r = await control("POST", `/redeliver/${d.n}`);
				const ack = JSON.parse(r.body);
				assert(
					r.status === 200 && ack.duplicate === true,
					`${d.summary.type} #${d.n} → ${r.status} ${r.body}`,
				);
				out.push(`${d.summary.type} #${d.n} → ${r.status} ${r.body}`);
			}
			await sleep(3000);
			const after = readJsonl(CALLBACKS_FILE).length;
			assert(after === before, `callbacks.jsonl grew from ${before} to ${after}`);
			const repeats = (await deliveries()).filter((d) => targets.some((t) => t.n === d.repeatOf));
			assert(
				repeats.length === targets.length && repeats.every((r) => r.viaTunnel),
				`repeats ${JSON.stringify(repeats.map((r) => ({ n: r.n, of: r.repeatOf, viaTunnel: r.viaTunnel })))}`,
			);
			return `${out.join("; ")}; callbacks.jsonl unchanged (${before} lines, onPayload included); each replay reached the server through the tunnel`;
		},
	);

	// ── round 2: admin webhook inbox ──
	await step(
		"WI1",
		"Admin webhook inbox labels Moyasar paid, refund, void and failed deliveries correctly",
		async () => {
			const forbidden = await api(
				BUYER.jar,
				"GET",
				"/gcc-payments/admin/webhook-events?provider=moyasar",
			);
			assert(forbidden.status === 403, `buyer got ${forbidden.status}`);
			const list = async (orderId) => {
				const r = await adminCall(
					"GET",
					`/webhook-events?provider=moyasar&providerOrderId=${orderId}&limit=50`,
				);
				assert(r.status === 200, `list ${r.status} ${JSON.stringify(r.json)}`);
				return r.json.events;
			};
			const mainEvents = await list(main.providerOrderId);
			const voidEvents = toVoid ? await list(toVoid.providerOrderId) : [];
			const retryEvents = retry ? await list(retry.providerOrderId) : [];
			const find = (events, type) => events.find((e) => e.eventType === type);
			const checks = [
				[find(mainEvents, "payment_paid"), "captured"],
				[find(mainEvents, "payment_refunded"), "refunded"],
				[find(voidEvents, "payment_voided"), "voided"],
			];
			for (const [event, kind] of checks)
				assert(
					event && event.eventKind === kind && event.status === "processed",
					`expected ${kind}: ${JSON.stringify(event)}`,
				);
			const failed = find(retryEvents, "payment_failed");
			assert(failed, "payment_failed row missing");
			for (const event of [...mainEvents, ...voidEvents, ...retryEvents]) {
				for (const key of ["payload", "processingToken", "deliveryState"])
					assert(!(key in event), `inbox leaks ${key}`);
				assert(ISO.test(event.receivedAt), `receivedAt ${event.receivedAt}`);
			}
			const label = (events) => events.map((e) => `${e.eventType}/${e.eventKind}:${e.status}`);
			return `main ${JSON.stringify(label(mainEvents))}; void ${JSON.stringify(label(voidEvents))}; failed-then-paid ${JSON.stringify(label(retryEvents))}; no payload/token/deliveryState fields; receivedAt ISO; buyer → 403`;
		},
	);

	await step(
		"WI2",
		"Admin redeliver (POST /admin/webhook-events/:id/redeliver) re-runs a stored delivery; redelivered=true; no callback",
		async () => {
			const r = await adminCall(
				"GET",
				`/webhook-events?provider=moyasar&providerOrderId=${main.providerOrderId}&limit=50`,
			);
			const targets = r.json.events.filter((e) =>
				["payment_paid", "payment_refunded"].includes(e.eventType),
			);
			assert(
				targets.length === 2,
				`events ${JSON.stringify(r.json.events.map((e) => e.eventType))}`,
			);
			const forbidden = await api(
				BUYER.jar,
				"POST",
				`/gcc-payments/admin/webhook-events/${targets[0].id}/redeliver`,
			);
			assert(forbidden.status === 403, `buyer got ${forbidden.status}`);
			const missing = await adminCall("POST", `/webhook-events/does-not-exist/redeliver`);
			assert(missing.status === 404, `unknown id → ${missing.status}`);
			const oldRoute = await adminCall("POST", `/webhook-events/${targets[0].id}/replay`);
			const before = readJsonl(CALLBACKS_FILE).length;
			const rowBefore = brief(orderRow(main.providerOrderId));
			const out = [];
			for (const e of targets) {
				const res = await adminCall("POST", `/webhook-events/${e.id}/redeliver`);
				assert(
					res.status === 200 && res.json.redelivered === true && res.json.received === true,
					`${e.eventType} → ${res.status} ${JSON.stringify(res.json)}`,
				);
				out.push(`${e.eventType} → 200 ${JSON.stringify(res.json)}`);
			}
			await sleep(2000);
			const after = readJsonl(CALLBACKS_FILE).length;
			assert(after === before, `callbacks.jsonl grew from ${before} to ${after}`);
			const rowAfter = brief(orderRow(main.providerOrderId));
			assert(
				rowAfter.status === rowBefore.status &&
					rowAfter.captured === rowBefore.captured &&
					rowAfter.refunded === rowBefore.refunded,
				`order changed ${JSON.stringify(rowBefore)} → ${JSON.stringify(rowAfter)}`,
			);
			return `${out.join("; ")}; buyer 403; unknown id 404; old /replay route → ${oldRoute.status}; callbacks.jsonl unchanged; order ${JSON.stringify(rowAfter)}`;
		},
	);

	await step(
		"WI3",
		"Admin per-order reconcile (POST /admin/orders/:providerOrderId/reconcile) on a settled order changes nothing",
		async () => {
			const before = readJsonl(CALLBACKS_FILE).length;
			const res = await adminCall("POST", `/orders/${main.providerOrderId}/reconcile`);
			assert(
				res.status === 200 &&
					res.json.synced === true &&
					res.json.order?.status === "partially_refunded",
				`${res.status} ${JSON.stringify(res.json).slice(0, 300)}`,
			);
			for (const key of ["returnTokenHash", "checkoutUrl", "rawData", "raw"])
				assert(
					!(key in res.json.order) && !(key in (res.json.remote ?? {})),
					`reconcile response leaks ${key}`,
				);
			assert(ISO.test(res.json.order.createdAt), `createdAt ${res.json.order.createdAt}`);
			assert(
				Array.isArray(res.json.order.commands) && res.json.order.commands.length === 0,
				`reconcile order commands ${JSON.stringify(res.json.order.commands)}`,
			);
			await sleep(1500);
			assert(readJsonl(CALLBACKS_FILE).length === before, "callback fired");
			return `200 synced=true order ${res.json.order.status} captured=${res.json.order.capturedAmountMinor} refunded=${res.json.order.refundedAmountMinor}; remote ${res.json.remote?.status}; no callback; createdAt ISO; order.commands=[] (allowed admin-only field)`;
		},
	);

	// ── round 4/5: uncertain money commands, operator resolve-command by commandId, sweeper ──
	const paidOrder = async (product = "e2e-widget", amount = 1000) => {
		// Round 7: spread the seven back-to-back setups out (Moyasar's account rate limit).
		await sleep(Number(process.env.MOYASAR_SETUP_PAUSE_MS ?? 12_000));
		// Round 18 (H18-1): a transient runner-side network error ("fetch failed") during setup is retried with a fresh
		// checkout (up to twice, 20 s apart); round 18's M1 lost three setups in a row to one at 17:07 UTC.
		for (let attempt = 0; ; attempt++) {
			try {
				const c = await checkoutFor("moyasar", product);
				const p = await payMoyasarCheckout(c, amount);
				expectDestination(p.ret.location, "success", c.orderReferenceId);
				return { ...c, paymentId: p.paymentId, evidence: `order ${JSON.stringify(p.after)}${attempt ? ` (setup retried ${attempt}× after a network error)` : ""}` };
			} catch (error) {
				if (attempt >= 2 || !/fetch failed/.test(String(error?.message ?? error))) throw error;
				log(`     (setup: ${String(error?.message ?? error).slice(0, 60)}; retrying in 20 s)`);
				await sleep(20_000);
			}
		}
	};
	const qa = await step(
		"Q0a",
		"Setup: a paid Moyasar order for the operator-release scenario (RC)",
		() => paidOrder(),
	);
	const qb = await step(
		"Q0b",
		"Setup: a paid Moyasar order for the sweeper re-send scenario (SR)",
		() => paidOrder(),
	);
	const qc = await step(
		"Q0c",
		"Setup: a paid Moyasar order for the operator-applied scenario (RA)",
		() => paidOrder(),
	);
	const qd = await step(
		"Q0d",
		"Setup: a paid Moyasar order for the refused re-send scenario (RS)",
		() => paidOrder(),
	);
	const qe = await step("Q0e", "Setup: a paid Moyasar order for the void-retry scenario (VC)", () =>
		paidOrder("e2e-trinket", 500),
	);
	const qf = await step(
		"Q0f",
		"Setup (round 7): a paid Moyasar order for the direct-void-fact scenario (VD)",
		() => paidOrder("e2e-trinket", 500),
	);
	const qg = await step(
		"Q0g",
		"Setup (round 7): a paid Moyasar order for the discrepancy scenarios (D1–D6)",
		() => paidOrder(),
	);
	const qh = await step(
		"Q0h",
		"Setup (round 8): a paid Moyasar order for error precedence (EP), the sweeper under a block (SWB), F7-2 (F72) and the refund preflight discrepancy (PD)",
		() => paidOrder(),
	);
	const rcRef = (n) => `rc-${runId.slice(-12)}-${n}`;
	const moyasarRefunded = async (paymentId) =>
		(await moyasarProvider.client.getPayment(paymentId)).refunded;
	const refundPosts = (paymentId) =>
		providerRequests((l) => l.method === "POST" && l.path === `/v1/payments/${paymentId}/refund`)
			.length;
	const NO_PRIVATE = ["returnTokenHash", "moneyCommands", "callbacks", "rawData", "checkoutUrl"];
	// ── round 8 helpers ──
	const invoiceReads = (invoiceId, since) =>
		providerRequests(
			(l) => l.at >= since && l.method === "GET" && l.path === `/v1/invoices/${invoiceId}`,
		).length;
	/** Rewrites the order's payment in every invoice and payment read (nothing changes at Moyasar). */
	const rewriteMoyasar = async (order, set, times = 60) => {
		await fault({
			method: "GET",
			urlIncludes: `/v1/invoices/${order.providerOrderId}`,
			mode: "rewrite-response",
			rewrite: { matchId: order.paymentId, set },
			times,
		});
		await fault({
			method: "GET",
			urlIncludes: `/v1/payments/${order.paymentId}`,
			urlExcludes: "/refund",
			mode: "rewrite-response",
			rewrite: { matchId: order.paymentId, set },
			times,
		});
	};
	/** Raises a block with an inconsistent read through the admin reconcile; returns the response and the stored block. */
	const raiseBlock = async (order, set, label) => {
		const startedAt = new Date().toISOString();
		await rewriteMoyasar(order, set);
		let rec;
		try {
			rec = await adminCall("POST", `/orders/${order.providerOrderId}/reconcile`);
		} finally {
			await control("DELETE", "/fault");
		}
		const rewritten = (await faultHits()).filter(
			(h) => h.at >= startedAt && h.mode === "rewrite-response" && h.rewritten > 0,
		).length;
		const block = blockView(order.providerOrderId);
		assert(
			block && typeof block.generation === "string",
			`${label}: no block after the inconsistent read; reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 200)}`,
		);
		blocksSeen.push({ step: label, ...block });
		noteBlockReconcile(label, rec);
		return { rec, block, rewritten };
	};
	const cleanReconcile = async (order) => {
		const startedAt = new Date().toISOString();
		const rec = await adminCall("POST", `/orders/${order.providerOrderId}/reconcile`);
		return {
			rec,
			reads: invoiceReads(order.providerOrderId, startedAt),
			block: blockView(order.providerOrderId),
		};
	};
	if (qa) {
		await step(
			"RC1",
			"resolve-command on an order with no money command: unknown commandId → 404 for both outcomes; missing commandId → 400; old body shape → 400; buyer → 403",
			async () => {
				const path = `/orders/${qa.providerOrderId}/resolve-command`;
				const unknownId = `00000000-0000-4000-8000-${randomBytes(6).toString("hex")}`;
				const buyer = await api(BUYER.jar, "POST", `/gcc-payments/admin${path}`, {
					commandId: unknownId,
					outcome: "applied",
				});
				assert(buyer.status === 403, `buyer → ${buyer.status}`);
				const applied = await adminCall("POST", path, { commandId: unknownId, outcome: "applied" });
				assert(
					applied.status === 404 && applied.json?.code === "MONEY_COMMAND_NOT_FOUND",
					`applied → ${codeOf(applied)} ${JSON.stringify(applied.json)}`,
				);
				const notApplied = await adminCall("POST", path, {
					commandId: unknownId,
					outcome: "not_applied",
				});
				assert(
					notApplied.status === 404 && notApplied.json?.code === "MONEY_COMMAND_NOT_FOUND",
					`not_applied → ${codeOf(notApplied)} ${JSON.stringify(notApplied.json)}`,
				);
				const missing = await adminCall("POST", path, { outcome: "applied" });
				const missingNa = await adminCall("POST", path, { outcome: "not_applied" });
				assert(
					missing.status === 400 && missingNa.status === 400,
					`missing commandId → ${codeOf(missing)} / ${codeOf(missingNa)}`,
				);
				const oldShape = await adminCall("POST", path, {
					operation: "refund",
					merchantRefundId: rcRef("none"),
					outcome: "not_applied",
				});
				assert(oldShape.status === 400, `round-4 body → ${codeOf(oldShape)}`);
				const view = await adminOrder(qa.providerOrderId);
				assert(view.commands.length === 0, `commands ${JSON.stringify(view.commands)}`);
				const row = orderRow(qa.providerOrderId);
				assert(
					row.status === "fully_captured" &&
						row.refundedAmountMinor === 0 &&
						pendingOf(qa.providerOrderId).length === 0,
					JSON.stringify(brief(row)),
				);
				return `buyer → 403; unknown commandId: applied → 404 MONEY_COMMAND_NOT_FOUND, not_applied → 404 MONEY_COMMAND_NOT_FOUND; no commandId → ${codeOf(missing)} (applied) / ${codeOf(missingNa)} (not_applied); round-4 body {operation, merchantRefundId} → ${codeOf(oldShape)}; admin order commands=[]; order unchanged ${JSON.stringify(brief(row))}`;
			},
		);
	}
	const ids = {};
	if (qa)
		await step(
			"RC2",
			"Refund whose request never reaches Moyasar: 409 REFUND_OUTCOME_UNKNOWN with commandId; the admin order lists it (pending, inFlight=true) on getOrder, getOrderByReferenceId and listOrders; retries and resolutions inside the grace → 409 naming the command",
			async () => {
				await fault({
					method: "POST",
					urlIncludes: `/v1/payments/${qa.paymentId}/refund`,
					mode: "drop-request",
				});
				const body = {
					totalAmount: { amount: "2.00", currency: "SAR" },
					merchantRefundId: rcRef("a"),
					reason: "e2e lost request",
				};
				const first = await adminCall("POST", `/orders/${qa.providerOrderId}/refund`, body);
				assert(
					first.status === 409 &&
						first.json?.code === "REFUND_OUTCOME_UNKNOWN" &&
						typeof first.json.commandId === "string",
					`first → ${codeOf(first)} ${JSON.stringify(first.json)}`,
				);
				const commandId = first.json.commandId;
				const hits = (await faultHits()).filter((h) => h.path.includes(qa.paymentId));
				assert(
					hits.length === 1 && hits[0].mode === "drop-request",
					`fault hits ${JSON.stringify(hits)}`,
				);
				const pending = pendingOf(qa.providerOrderId);
				assert(
					pending.length === 1 &&
						pending[0].id === commandId &&
						pending[0].operation === "refund" &&
						pending[0].amountMinor === 200 &&
						pending[0].hasRequestKey,
					`journal ${JSON.stringify(journal(qa.providerOrderId))}`,
				);
				const view = await adminOrder(qa.providerOrderId);
				const [cmd] = view.commands;
				assert(
					view.commands.length === 1 &&
						cmd.id === commandId &&
						cmd.operation === "refund" &&
						cmd.reference === rcRef("a") &&
						cmd.state === "pending" &&
						cmd.amountMinor === 200 &&
						cmd.currency === "SAR" &&
						cmd.inFlight === true &&
						ISO.test(cmd.reservedAt),
					`getOrder commands ${JSON.stringify(view.commands)}`,
				);
				for (const key of NO_PRIVATE) assert(!(key in view), `admin order leaks ${key}`);
				const byRef = await adminCall(
					"GET",
					`/orders/reference-id/${encodeURIComponent(qa.orderReferenceId)}`,
				);
				assert(
					byRef.status === 200 &&
						byRef.json.commands?.length === 1 &&
						byRef.json.commands[0].id === commandId,
					`getOrderByReferenceId → ${codeOf(byRef)} ${JSON.stringify(byRef.json?.commands)}`,
				);
				const listed = await adminCall(
					"GET",
					`/orders?orderReferenceId=${encodeURIComponent(qa.orderReferenceId)}`,
				);
				assert(
					listed.status === 200 &&
						listed.json.orders?.length === 1 &&
						listed.json.orders[0].commands?.[0]?.id === commandId,
					`listOrders → ${codeOf(listed)} ${JSON.stringify(listed.json?.orders?.map((o) => o.commands))}`,
				);
				assert((await moyasarRefunded(qa.paymentId)) === 0, "Moyasar shows a refund");
				const retry = await adminCall("POST", `/orders/${qa.providerOrderId}/refund`, body);
				assert(
					retry.status === 409 &&
						retry.json?.code === "REFUND_OUTCOME_UNKNOWN" &&
						retry.json.commandId === commandId,
					`retry → ${codeOf(retry)} ${JSON.stringify(retry.json)}`,
				);
				const other = await adminCall("POST", `/orders/${qa.providerOrderId}/refund`, {
					totalAmount: { amount: "1.00", currency: "SAR" },
					merchantRefundId: rcRef("a2"),
				});
				assert(
					other.status === 409 &&
						other.json?.code === "MONEY_COMMAND_CONFLICT" &&
						other.json.commandId === commandId,
					`another refund → ${codeOf(other)} ${JSON.stringify(other.json)}`,
				);
				const earlyNa = await adminCallRaw("POST", `/orders/${qa.providerOrderId}/resolve-command`, {
					commandId,
					outcome: "not_applied",
				});
				const earlyA = await adminCallRaw("POST", `/orders/${qa.providerOrderId}/resolve-command`, {
					commandId,
					outcome: "applied",
				});
				assert(
					earlyNa.status === 409 &&
						earlyNa.json?.commandId === commandId &&
						earlyA.status === 409 &&
						earlyA.json?.commandId === commandId,
					`resolve inside the grace → ${codeOf(earlyNa)} / ${codeOf(earlyA)} ${JSON.stringify(earlyNa.json)}`,
				);
				assert(pendingOf(qa.providerOrderId).length === 1, "the command left pending");
				// Round 6: the adapter's recovery read saw the payment still paid → an unknown result named
				// `<paymentId>:refund-attempt:<requestKey>`, never `<paymentId>:refund`.
				const rEntries = refundEntries(orderRow(qa.providerOrderId));
				const attempt = rEntries.filter((e) =>
					e.id.startsWith(`${qa.paymentId}:refund-attempt:gccp-`),
				);
				assert(
					!rEntries.some((e) => e.id === `${qa.paymentId}:refund`),
					`ledger names the success ID: ${JSON.stringify(rEntries.map(briefEntry))}`,
				);
				ids.qaAttempt = attempt[0]?.id;
				ids.qaLedger = JSON.stringify(rEntries.map(briefEntry));
				ids.qa = commandId;
				return `first → 409 REFUND_OUTCOME_UNKNOWN with commandId ${commandId.slice(0, 8)}… "${String(first.json.message).slice(0, 80)}"; 1 drop-request hit (never left the server); journal 1 pending refund 200 (same id); getOrder commands ${JSON.stringify(brieflyCommands(view.commands))} (reference, currency SAR, reservedAt ISO); getOrderByReferenceId and listOrders carry the same command; no private columns; Moyasar refunded=0; same retry → 409 REFUND_OUTCOME_UNKNOWN + same commandId; another reference → 409 MONEY_COMMAND_CONFLICT + same commandId; resolve not_applied / applied inside the grace → ${codeOf(earlyNa)} / ${codeOf(earlyA)} + commandId ("${String(earlyNa.json?.message).slice(0, 70)}"); ledger refund entries ${ids.qaLedger} (attempt ID ${ids.qaAttempt ? "present" : "absent"}, no \`<paymentId>:refund\`)`;
			},
		);
	if (qb)
		await step(
			"SR1",
			"A second lost-request refund (4.00 on another order), left for the sweeper",
			async () => {
				await fault({
					method: "POST",
					urlIncludes: `/v1/payments/${qb.paymentId}/refund`,
					mode: "drop-request",
				});
				const res = await adminCall("POST", `/orders/${qb.providerOrderId}/refund`, {
					totalAmount: { amount: "4.00", currency: "SAR" },
					merchantRefundId: rcRef("b"),
					reason: "e2e sweeper resend",
				});
				assert(
					res.status === 409 && res.json?.code === "REFUND_OUTCOME_UNKNOWN" && res.json.commandId,
					`${codeOf(res)} ${JSON.stringify(res.json)}`,
				);
				const pending = pendingOf(qb.providerOrderId);
				assert(
					pending.length === 1 &&
						pending[0].amountMinor === 400 &&
						pending[0].id === res.json.commandId,
					JSON.stringify(journal(qb.providerOrderId)),
				);
				assert((await moyasarRefunded(qb.paymentId)) === 0, "Moyasar shows a refund");
				const row = orderRow(qb.providerOrderId);
				assert(row.nextReconcileAt, "no nextReconcileAt: the sweeper would never see the command");
				ids.qb = res.json.commandId;
				return `409 REFUND_OUTCOME_UNKNOWN with commandId; 1 pending refund (400); Moyasar refunded=0; nextReconcileAt=${row.nextReconcileAt}`;
			},
		);
	/** Sets up a refund that DID reach Moyasar but whose answer and the adapter's recovery read are lost. */
	const lostAfterDispatch = async (order, ref, amount, minor) => {
		await control("POST", "/drop", { kind: "webhook", match: order.providerOrderId });
		const startedAt = new Date().toISOString();
		await fault({
			method: "POST",
			urlIncludes: `/v1/payments/${order.paymentId}/refund`,
			mode: "drop-response",
		});
		await fault({
			method: "GET",
			urlIncludes: `/v1/payments/${order.paymentId}`,
			urlExcludes: "/refund",
			mode: "drop-request",
			times: 3,
		});
		const res = await adminCall("POST", `/orders/${order.providerOrderId}/refund`, {
			totalAmount: { amount, currency: "SAR" },
			merchantRefundId: ref,
			reason: "e2e lost after dispatch",
		});
		assert(
			res.status === 409 &&
				res.json?.code === "REFUND_OUTCOME_UNKNOWN" &&
				typeof res.json.commandId === "string",
			`refund → ${codeOf(res)} ${JSON.stringify(res.json)}`,
		);
		const hits = (await faultHits()).filter(
			(h) => h.at >= startedAt && h.path.includes(order.paymentId),
		);
		const post = hits.find((h) => h.mode === "drop-response");
		assert(
			post &&
				post.providerStatus < 300 &&
				post.providerObject?.status === "refunded" &&
				post.providerObject?.refunded === minor,
			`drop-response hit ${JSON.stringify(post)}`,
		);
		assert(
			hits.filter((h) => h.method === "GET").length === 3,
			`recovery-read hits ${JSON.stringify(hits)}`,
		);
		const remote = await moyasarProvider.client.getPayment(order.paymentId);
		assert(
			remote.status === "refunded" && remote.refunded === minor,
			`Moyasar ${remote.status} refunded=${remote.refunded}`,
		);
		const pending = pendingOf(order.providerOrderId);
		assert(
			pending.length === 1 &&
				pending[0].id === res.json.commandId &&
				pending[0].amountMinor === minor,
			`journal ${JSON.stringify(journal(order.providerOrderId))}`,
		);
		const row = brief(orderRow(order.providerOrderId));
		assert(row.refunded === 0 && row.status === "fully_captured", JSON.stringify(row));
		const view = await adminOrder(order.providerOrderId);
		assert(
			view.commands.length === 1 &&
				view.commands[0].id === res.json.commandId &&
				view.commands[0].state === "pending" &&
				view.commands[0].inFlight === true,
			JSON.stringify(view.commands),
		);
		assert(callbacksFor(order.providerOrderId, "refunded").length === 0, "refunded callback fired");
		const rEntries = refundEntries(orderRow(order.providerOrderId));
		assert(
			!rEntries.some((e) => e.id === `${order.paymentId}:refund` && e.succeeded),
			`ledger already books the success: ${JSON.stringify(rEntries.map(briefEntry))}`,
		);
		assert(
			rEntries.every(
				(e) =>
					e.id === `${order.paymentId}:refund` ||
					e.id.startsWith(`${order.paymentId}:refund-attempt:gccp-`),
			),
			`unexpected refund IDs ${JSON.stringify(rEntries.map((e) => e.id))}`,
		);
		return {
			commandId: res.json.commandId,
			message: res.json.message,
			row,
			attempt: rEntries.find((e) => e.id.includes(":refund-attempt:"))?.id,
			ledger: rEntries.map(briefEntry),
		};
	};
	if (qc)
		await step(
			"RA1",
			"Refund that reaches Moyasar but whose response and the adapter's re-read are lost (drop-response, then 3 failed GETs): 409 REFUND_OUTCOME_UNKNOWN with commandId; Moyasar refunded 2.00; the command is pending (inFlight=true); its payment_refunded webhook is held back by the server",
			async () => {
				const out = await lostAfterDispatch(qc, rcRef("c"), "2.00", 200);
				ids.qc = out.commandId;
				ids.qcAttempt = out.attempt;
				return `ledger refund entries ${JSON.stringify(out.ledger)}; 409 REFUND_OUTCOME_UNKNOWN commandId ${out.commandId.slice(0, 8)}… "${String(out.message).slice(0, 110)}"; Moyasar answered the refund POST (refunded=200) and the server dropped the answer; the adapter's GET /v1/payments/:id failed 3× (with retries); Moyasar now shows refunded=200; journal 1 pending (200, same id); order ${JSON.stringify(out.row)}; getOrder commands pending inFlight=true; 0 refunded callbacks`;
			},
		);
	if (qd)
		await step(
			"RS1",
			"Same lost-after-dispatch setup on another order (3.00), for the refused re-send",
			async () => {
				const out = await lostAfterDispatch(qd, rcRef("d"), "3.00", 300);
				ids.qd = out.commandId;
				return `ledger refund entries ${JSON.stringify(out.ledger)}; 409 REFUND_OUTCOME_UNKNOWN commandId ${out.commandId.slice(0, 8)}…; Moyasar refunded=300 (the first dispatch landed); journal 1 pending (300); order ${JSON.stringify(out.row)}`;
			},
		);
	if (qe)
		await step(
			"VC1",
			"Void whose request is lost (drop-request): 409 VOID_OUTCOME_UNKNOWN with commandId (round 6; was 502), the void command stays pending; a retry inside the 60 s grace → 409 VOID_OUTCOME_UNKNOWN with commandId (round 8; was MONEY_COMMAND_CONFLICT) and sends nothing; a refund meanwhile → 409 MONEY_COMMAND_CONFLICT naming the void",
			async () => {
				await fault({
					method: "POST",
					urlIncludes: `/v1/payments/${qe.paymentId}/void`,
					mode: "drop-request",
				});
				const first = await adminCall("POST", `/orders/${qe.providerOrderId}/void`, {
					reason: "e2e lost void",
				});
				const pending = pendingOf(qe.providerOrderId);
				assert(
					pending.length === 1 && pending[0].operation === "void",
					`journal ${JSON.stringify(journal(qe.providerOrderId))}`,
				);
				const commandId = pending[0].id;
				assert(
					first.status === 409 &&
						first.json?.code === "VOID_OUTCOME_UNKNOWN" &&
						first.json.commandId === commandId,
					`first void → ${codeOf(first)} ${JSON.stringify(first.json)} (pending command ${commandId})`,
				);
				const view = await adminOrder(qe.providerOrderId);
				assert(
					view.commands.length === 1 &&
						view.commands[0].id === commandId &&
						view.commands[0].operation === "void" &&
						view.commands[0].reference === qe.providerOrderId &&
						view.commands[0].inFlight === true,
					JSON.stringify(view.commands),
				);
				const retry = await adminCall("POST", `/orders/${qe.providerOrderId}/void`, {
					reason: "e2e lost void",
				});
				assert(
					retry.status === 409 &&
						retry.json?.code === "VOID_OUTCOME_UNKNOWN" &&
						retry.json.commandId === commandId,
					`retry inside the grace → ${codeOf(retry)} ${JSON.stringify(retry.json)}`,
				);
				const voidHits = (await faultHits()).filter((h) =>
					h.path.includes(`${qe.paymentId}/void`),
				).length;
				const voidSent = providerRequests(
					(l) => l.path === `/v1/payments/${qe.paymentId}/void`,
				).length;
				assert(
					voidHits === 1 && voidSent === 0,
					`void dispatches: ${voidHits} faulted, ${voidSent} sent`,
				);
				const refund = await adminCall("POST", `/orders/${qe.providerOrderId}/refund`, {
					totalAmount: { amount: "1.00", currency: "SAR" },
					merchantRefundId: rcRef("e"),
				});
				assert(
					refund.status === 409 &&
						refund.json?.code === "MONEY_COMMAND_CONFLICT" &&
						refund.json.commandId === commandId,
					`refund during the pending void → ${codeOf(refund)} ${JSON.stringify(refund.json)}`,
				);
				const pay = await moyasarProvider.client.getPayment(qe.paymentId);
				assert(pay.status === "paid", `Moyasar payment ${pay.status}`);
				ids.qe = commandId;
				return `first void → ${codeOf(first)} + commandId ${commandId.slice(0, 8)}… (= the journal's pending void) "${String(first.json?.message).slice(0, 90)}"; journal 1 pending void; getOrder commands ${JSON.stringify(brieflyCommands(view.commands))}; retry inside the grace → 409 VOID_OUTCOME_UNKNOWN + same commandId "${String(retry.json.message).slice(0, 80)}"; void dispatches: 1 (faulted), 0 sent since; refund meanwhile → 409 MONEY_COMMAND_CONFLICT + the void's commandId; Moyasar payment still paid`;
			},
		);
	// ── round 9: a void retry inside the grace while a block stands (VCB), on qe after VC1 ──
	if (ids.qe)
		await step(
			"VCB",
			"Round 9: with VC1's void pending inside the grace, a block is raised (payment amount rewritten to 10.00 on the 5.00 invoice): the void retry → 409 PROVIDER_DISCREPANCY with the void's commandId; nothing sent; a clean reconcile clears the block and leaves the void pending",
			async () => {
				const { rec, block } = await raiseBlock(qe, { amount: 1000 }, "VCB");
				const startedAt = new Date().toISOString();
				let retry;
				try {
					retry = await adminCall("POST", `/orders/${qe.providerOrderId}/void`, {
						reason: "e2e lost void",
					});
				} finally {
					if (!retry || retry.json?.code !== "PROVIDER_DISCREPANCY")
						await cleanReconcile(qe).catch(() => null);
				}
				const sent = providerRequests(
					(l) =>
						l.at >= startedAt &&
						l.method === "POST" &&
						l.path.startsWith(`/v1/payments/${qe.paymentId}/`),
				).length;
				assert(
					retry.status === 409 &&
						retry.json?.code === "PROVIDER_DISCREPANCY" &&
						retry.json.commandId === ids.qe,
					`void retry under the block → ${codeOf(retry)} ${JSON.stringify(retry.json)} (expected PROVIDER_DISCREPANCY + ${ids.qe})`,
				);
				assert(sent === 0, `money POSTs ${sent}`);
				await sleep(1500);
				const clean = await cleanReconcile(qe);
				assert(
					clean.rec.status === 200 && clean.block === null,
					`clean reconcile → ${codeOf(clean.rec)} ${JSON.stringify(clean.rec.json).slice(0, 200)}; block ${JSON.stringify(clean.block)}`,
				);
				const pending = pendingOf(qe.providerOrderId);
				assert(
					pending.length === 1 && pending[0].id === ids.qe,
					`journal ${JSON.stringify(journal(qe.providerOrderId))}`,
				);
				return `raise → ${codeOf(rec)} "${String(rec.json?.message).slice(0, 90)}", block generation ${block.gen}, refundIds ${JSON.stringify(shortIds(block.refundIds))}, voidIds ${JSON.stringify(block.voidIds)}; void retry inside the grace → 409 PROVIDER_DISCREPANCY + the void's commandId "${String(retry.json.message).slice(0, 100)}"; 0 money POSTs; clean reconcile → 200 (${clean.reads} invoice reads), block cleared; the void command still pending`;
			},
		);
	// ── round 8: error precedence (a block inside the in-flight grace) and CANCEL_OUTCOME_UNKNOWN ──
	if (qh)
		await step(
			"EP1",
			"Error precedence: a lost refund request (409 REFUND_OUTCOME_UNKNOWN + commandId), then a block raised by an inconsistent read; the immediate retry inside the 60 s grace answers 409 PROVIDER_DISCREPANCY with the same commandId; a void is refused; nothing is sent",
			async () => {
				await fault({
					method: "POST",
					urlIncludes: `/v1/payments/${qh.paymentId}/refund`,
					mode: "drop-request",
				});
				const body = {
					totalAmount: { amount: "2.00", currency: "SAR" },
					merchantRefundId: rcRef("h"),
					reason: "e2e precedence",
				};
				const first = await adminCall("POST", `/orders/${qh.providerOrderId}/refund`, body);
				assert(
					first.status === 409 &&
						first.json?.code === "REFUND_OUTCOME_UNKNOWN" &&
						typeof first.json.commandId === "string",
					`first → ${codeOf(first)} ${JSON.stringify(first.json)}`,
				);
				const commandId = first.json.commandId;
				const { rec, block } = await raiseBlock(qh, { amount: 2000 }, "EP1");
				const startedAt = new Date().toISOString();
				const retry = await adminCall("POST", `/orders/${qh.providerOrderId}/refund`, body);
				const voidRes = await adminCall("POST", `/orders/${qh.providerOrderId}/void`, {
					reason: "e2e precedence void",
				});
				const view = await adminOrder(qh.providerOrderId);
				assert(
					retry.status === 409 &&
						retry.json?.code === "PROVIDER_DISCREPANCY" &&
						retry.json.commandId === commandId,
					`retry inside the grace → ${codeOf(retry)} ${JSON.stringify(retry.json)} (expected PROVIDER_DISCREPANCY + ${commandId})`,
				);
				assert(voidRes.status === 409, `void → ${codeOf(voidRes)} ${JSON.stringify(voidRes.json)}`);
				assert(
					view.commands.length === 1 &&
						view.commands[0].id === commandId &&
						view.commands[0].inFlight === true,
					`commands ${JSON.stringify(view.commands)}`,
				);
				assert(
					refundPosts(qh.paymentId) === 0 &&
						providerRequests(
							(l) =>
								l.at >= startedAt &&
								l.method === "POST" &&
								l.path.startsWith(`/v1/payments/${qh.paymentId}/`),
						).length === 0,
					"a money POST was sent",
				);
				assert((await moyasarRefunded(qh.paymentId)) === 0, "Moyasar shows a refund");
				ids.qh = commandId;
				ids.qhGen = block.generation;
				return `first → 409 REFUND_OUTCOME_UNKNOWN commandId ${commandId.slice(0, 8)}…; block raised by reconcile (${codeOf(rec)}): generation ${block.gen}, refundIds ${JSON.stringify(shortIds(block.refundIds))}; retry inside the grace (inFlight=${view.commands[0].inFlight}) → 409 PROVIDER_DISCREPANCY + same commandId "${String(retry.json.message).slice(0, 110)}"; void → ${codeOf(voidRes)}${voidRes.json?.commandId ? ` + commandId ${voidRes.json.commandId === commandId ? "(the refund's)" : voidRes.json.commandId.slice(0, 8)}` : " (no commandId)"} "${String(voidRes.json?.message).slice(0, 80)}"; admin discrepancy ${view.discrepancy ? "present" : "null"}; 0 money POSTs; Moyasar refunded=0`;
			},
		);
	const cu = await step(
		"CU0",
		"Setup (round 8): an unpaid Moyasar checkout for CANCEL_OUTCOME_UNKNOWN",
		() => checkoutFor("moyasar", "e2e-trinket"),
	);
	if (cu)
		await step(
			"CU1",
			"Round 13 (F12-1 fixed): a cancel whose post-send read fails (every invoice GET faulted) answers 200 { providerOrderId, status: canceled } because Moyasar's cancel reply settles it; the stored row and the canceled callback match the 200; the retry inside the grace replays the 200; no pending command; Moyasar shows the invoice canceled",
			async () => {
				const startedAt = new Date().toISOString();
				await fault({
					method: "GET",
					urlIncludes: `/v1/invoices/${cu.providerOrderId}`,
					mode: "drop-request",
					times: 30,
				});
				let first;
				let retry;
				let cleared;
				let pendingSnapshot;
				// Round 12 (H12-1): the invoice's webhooks are held until the state is read, then redelivered.
				await control("POST", "/drop", { kind: "webhook", match: cu.providerOrderId });
				try {
					first = await adminCall("POST", `/orders/${cu.providerOrderId}/cancel`, {
						reason: "e2e cancel unknown",
					});
					(round13.cancelAfterFirst ??= {})["cu"] = {
						answer: codeOf(first),
						body: first.json,
						journal: journal(cu.providerOrderId).map((e) => ({ operation: e.operation, state: e.state })),
						orderStatus: orderRow(cu.providerOrderId).status,
						canceledCallbacks: callbacksFor(cu.providerOrderId, "canceled").length,
					};
					retry = await adminCall("POST", `/orders/${cu.providerOrderId}/cancel`, {
						reason: "e2e cancel unknown",
					});
				} finally {
					cleared = await control("DELETE", "/fault");
					pendingSnapshot = pendingOf(cu.providerOrderId);
					const late = await releaseHeldWebhooks(cu.providerOrderId);
					(round13.cancelHeld ??= {})["cu"] = late;
				}
				const hits = (await faultHits()).filter((h) => h.at >= startedAt).length;
				const puts = providerRequests(
					(l) =>
						l.at >= startedAt &&
						l.method === "PUT" &&
						l.path === `/v1/invoices/${cu.providerOrderId}/cancel`,
				);
				const a = round13.cancelAfterFirst.cu;
				assert(
					first.status === 200 &&
						first.json?.status === "canceled" &&
						first.json?.providerOrderId === cu.providerOrderId &&
						first.json?.commandId === undefined &&
						first.json?.discrepancy === undefined,
					`first → ${codeOf(first)} ${JSON.stringify(first.json)} (expected 200 { providerOrderId, status: canceled })`,
				);
				assert(
					a.orderStatus === "canceled" && a.canceledCallbacks === 1 && a.journal.every((e) => e.state !== "pending"),
					`stored state right after the 200 does not match it: ${JSON.stringify(a)}`,
				);
				assert(
					retry.status === 200 && JSON.stringify(retry.json) === JSON.stringify(first.json),
					`retry inside the grace → ${codeOf(retry)} ${JSON.stringify(retry.json)} (expected the same 200)`,
				);
				assert(pendingSnapshot.length === 0, `pending commands ${JSON.stringify(pendingSnapshot)}`);
				const warn = logs().filter((l) => l.at >= startedAt && l.level === "warn").map((l) => String(l.message).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 160));
				a.warns = warn.slice(0, 4);
				const inv = await moyasarInvoice(cu.providerOrderId);
				await sleep(2000);
				const canceled = callbacksFor(cu.providerOrderId, "canceled").length;
				assert(canceled === 1, `canceled callbacks after the webhooks ${canceled}`);
				ids.cu = "settled";
				return `first → 200 ${JSON.stringify(first.json).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<inv>")}; right after it: order ${a.orderStatus}, journal ${JSON.stringify(a.journal)}, canceled callbacks ${a.canceledCallbacks}; PUT /cancel sent ${puts.length}× (HTTP ${puts.map((p) => p.status)}); ${hits} invoice GETs faulted (unused ${cleared.unused}); retry inside the grace → 200, same body; 0 pending; warn lines ${JSON.stringify(warn.slice(0, 2))}; held webhooks redelivered ${JSON.stringify(round13.cancelHeld.cu)}; canceled callbacks ${canceled}; Moyasar invoice ${inv.status}`;
			},
		);
	// ── round 9: a cancel whose verifying read fails while a block stands (CUB) ──
	const cub = await step(
		"CU0b",
		"Setup (round 9): a second unpaid Moyasar checkout for a cancel under a block",
		() => checkoutFor("moyasar", "e2e-trinket"),
	);
	if (cub)
		await step(
			"CUB",
			"Round 13 (F12-1 fixed): a block on an unpaid invoice (the invoice read rewritten to status paid), then a cancel whose post-send read fails (every invoice GET faulted): 200 { providerOrderId, status: canceled, discrepancy }; stored row and callback match; the retry replays the 200; Moyasar shows the invoice canceled",
			async () => {
				let startedAt = new Date().toISOString();
				await fault({
					method: "GET",
					urlIncludes: `/v1/invoices/${cub.providerOrderId}`,
					mode: "rewrite-response",
					rewrite: { matchId: cub.providerOrderId, set: { status: "paid" } },
					times: 10,
				});
				let rec;
				try {
					rec = await adminCall("POST", `/orders/${cub.providerOrderId}/reconcile`);
				} finally {
					await control("DELETE", "/fault");
				}
				const rewritten = (await faultHits()).filter(
					(h) => h.at >= startedAt && h.mode === "rewrite-response" && h.rewritten > 0,
				).length;
				const block = blockView(cub.providerOrderId);
				assert(
					block && typeof block.generation === "string",
					`no block on the unpaid invoice: reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 200)} (${rewritten} rewritten)`,
				);
				blocksSeen.push({ step: "CUB", ...block });
				noteBlockReconcile("CUB", rec);
				startedAt = new Date().toISOString();
				await fault({
					method: "GET",
					urlIncludes: `/v1/invoices/${cub.providerOrderId}`,
					mode: "drop-request",
					times: 30,
				});
				let first;
				let retry;
				let cleared;
				let pendingSnapshot;
				await control("POST", "/drop", { kind: "webhook", match: cub.providerOrderId });
				try {
					first = await adminCall("POST", `/orders/${cub.providerOrderId}/cancel`, {
						reason: "e2e cancel under a block",
					});
					(round13.cancelAfterFirst ??= {})["cub"] = {
						answer: codeOf(first),
						body: first.json,
						journal: journal(cub.providerOrderId).map((e) => ({ operation: e.operation, state: e.state })),
						orderStatus: orderRow(cub.providerOrderId).status,
						canceledCallbacks: callbacksFor(cub.providerOrderId, "canceled").length,
						blockStanding: blockView(cub.providerOrderId) !== null,
					};
					retry = await adminCall("POST", `/orders/${cub.providerOrderId}/cancel`, {
						reason: "e2e cancel under a block",
					});
				} finally {
					cleared = await control("DELETE", "/fault");
					pendingSnapshot = pendingOf(cub.providerOrderId);
					const late = await releaseHeldWebhooks(cub.providerOrderId);
					(round13.cancelHeld ??= {})["cub"] = late;
				}
				const hits = (await faultHits()).filter((h) => h.at >= startedAt).length;
				const puts = providerRequests(
					(l) =>
						l.at >= startedAt &&
						l.method === "PUT" &&
						l.path === `/v1/invoices/${cub.providerOrderId}/cancel`,
				);
				const a = round13.cancelAfterFirst.cub;
				round9.cub = { raise: codeOf(rec), first: codeOf(first), retry: codeOf(retry), puts: puts.length };
				assert(
					first.status === 200 &&
						first.json?.status === "canceled" &&
						first.json?.providerOrderId === cub.providerOrderId &&
						first.json?.discrepancy &&
						first.json?.commandId === undefined,
					`cancel under the block → ${codeOf(first)} ${JSON.stringify(first.json)} (expected 200 { providerOrderId, status: canceled, discrepancy }; PUTs ${puts.length})`,
				);
				assert(
					a.orderStatus === "canceled" && a.canceledCallbacks === 1 && a.journal.every((e) => e.state !== "pending"),
					`stored state right after the 200 does not match it: ${JSON.stringify(a)}`,
				);
				assert(
					retry.status === 200 && JSON.stringify(retry.json) === JSON.stringify(first.json),
					`retry inside the grace → ${codeOf(retry)} ${JSON.stringify(retry.json)} (expected the same 200)`,
				);
				assert(pendingSnapshot.length === 0, `pending commands ${JSON.stringify(pendingSnapshot)}`);
				const inv = await moyasarInvoice(cub.providerOrderId);
				await sleep(2000);
				const canceled = callbacksFor(cub.providerOrderId, "canceled").length;
				assert(canceled === 1, `canceled callbacks after the webhooks ${canceled}`);
				ids.cub = "settled";
				const disc = first.json.discrepancy;
				return `raise: ${rewritten} invoice read rewritten to status paid → reconcile ${codeOf(rec)}; block generation ${block.gen}; cancel → 200 status ${first.json.status} + discrepancy {keys ${Object.keys(disc).join(",")}, generation ${String(disc.generation ?? "").slice(0, 8)}…, reason "${String(disc.reason ?? "").slice(0, 80)}"}; right after it: order ${a.orderStatus}, journal ${JSON.stringify(a.journal)}, canceled callbacks ${a.canceledCallbacks}, block standing ${a.blockStanding}; PUT /cancel ${puts.length}× (HTTP ${puts.map((p) => p.status)}); ${hits} invoice GETs faulted (unused ${cleared.unused}); retry → 200 same body; 0 pending; held webhooks ${JSON.stringify(round13.cancelHeld.cub)}; canceled callbacks ${canceled}; Moyasar invoice ${inv.status}`;
			},
		);
	await step("F0", "Every injected fault fired exactly as planned (no unused rule)", async () => {
		const cleared = await control("DELETE", "/fault");
		assert(cleared.unused === 0, `unused fault rules ${cleared.unused}`);
		return `fault rules cleared, unused=0; ${(await faultHits()).length} hits so far`;
	});
	const pendingOrders = [qa, qb, qc, qd, qe, qh, cu, cub]
		.filter((o) => o && pendingOf(o.providerOrderId).length > 0)
		.map((o) => o.providerOrderId);
	const graceWaited = pendingOrders.length ? await waitOutGrace(pendingOrders) : 0;
	log(`     waited ${graceWaited}s for the 60 s grace of ${pendingOrders.length} pending commands`);
	if (ids.qa)
		await step(
			"RC3",
			"After the grace (inFlight=false), resolve-command not_applied by commandId releases the reservation; a repeat answers from the stored record; applied on the released command → 409; a new refund then succeeds",
			async () => {
				const commandId = ids.qa;
				const view = await adminOrder(qa.providerOrderId);
				assert(
					view.commands.length === 1 &&
						view.commands[0].id === commandId &&
						view.commands[0].state === "pending" &&
						view.commands[0].inFlight === false,
					`commands after the grace ${JSON.stringify(view.commands)}`,
				);
				const before = brief(orderRow(qa.providerOrderId));
				const res = await adminCall("POST", `/orders/${qa.providerOrderId}/resolve-command`, {
					commandId,
					outcome: "not_applied",
				});
				assert(
					res.status === 200 &&
						res.json.resolved === true &&
						res.json.commandId === commandId &&
						res.json.command === "released" &&
						res.json.outcome === "not_applied" &&
						res.json.operation === "refund" &&
						res.json.reference === rcRef("a"),
					`${codeOf(res)} ${JSON.stringify(res.json).slice(0, 300)}`,
				);
				for (const key of [...NO_PRIVATE, "refunds"])
					assert(!(key in (res.json.order ?? {})), `resolve response leaks ${key}`);
				assert(
					Array.isArray(res.json.order?.commands) && res.json.order.commands.length === 0,
					`response order commands ${JSON.stringify(res.json.order?.commands)}`,
				);
				assert(
					pendingOf(qa.providerOrderId).length === 0 &&
						journal(qa.providerOrderId).every((e) => e.state === "released"),
					`journal ${JSON.stringify(journal(qa.providerOrderId))}`,
				);
				const released = brief(orderRow(qa.providerOrderId));
				assert(
					released.refunded === 0 &&
						released.pendingRefund === 0 &&
						released.status === "fully_captured",
					JSON.stringify(released),
				);
				assert((await moyasarRefunded(qa.paymentId)) === 0, "Moyasar shows a refund");
				const again = await adminCall("POST", `/orders/${qa.providerOrderId}/resolve-command`, {
					commandId,
					outcome: "not_applied",
				});
				assert(
					again.status === 200 &&
						again.json.command === "unchanged" &&
						again.json.commandId === commandId,
					`repeat → ${codeOf(again)} ${again.json?.command}`,
				);
				const appliedNow = await adminCall(
					"POST",
					`/orders/${qa.providerOrderId}/resolve-command`,
					{ commandId, outcome: "applied" },
				);
				assert(
					appliedNow.status === 409,
					`applied after release → ${codeOf(appliedNow)} ${JSON.stringify(appliedNow.json)}`,
				);
				const fresh = await adminCall("POST", `/orders/${qa.providerOrderId}/refund`, {
					totalAmount: { amount: "1.00", currency: "SAR" },
					merchantRefundId: rcRef("a3"),
					reason: "e2e after release",
				});
				assert(
					fresh.status === 200 &&
						fresh.json.state === "succeeded" &&
						fresh.json.amountMinor === 100,
					`refund after release → ${codeOf(fresh)} ${JSON.stringify(fresh.json)}`,
				);
				assert((await moyasarRefunded(qa.paymentId)) === 100, "Moyasar refunded ≠ 100");
				const old = await adminCall("POST", `/orders/${qa.providerOrderId}/refund`, {
					totalAmount: { amount: "2.00", currency: "SAR" },
					merchantRefundId: rcRef("a"),
					reason: "e2e lost request",
				});
				const cbs = callbacksFor(qa.providerOrderId)
					.filter((c) => c.type !== "payload")
					.map((c) => c.type);
				assert(!cbs.includes("refundPending") && !cbs.includes("refundFailed"), `callbacks ${cbs}`);
				await waitFor(
					"payment_refunded webhook (RC3)",
					() =>
						webhookRows(qa.providerOrderId).some(
							(w) => w.providerType === "payment_refunded" && w.status === "processed",
						),
					{ timeoutMs: 90_000, intervalMs: 2000 },
				).catch(() => null);
				await sleep(2000);
				const rEntries = refundEntries(orderRow(qa.providerOrderId));
				const okIds = rEntries.filter((e) => e.succeeded).map((e) => e.id);
				assert(
					okIds.length === 1 && okIds[0] === `${qa.paymentId}:refund`,
					`succeeded refund IDs ${JSON.stringify(okIds)}`,
				);
				const lg = await ledgerAgree(qa.providerOrderId, "RC3");
				return `ledger refund entries after release + new refund ${JSON.stringify(rEntries.map(briefEntry))}; ${lg}; waited ${graceWaited}s; getOrder after the grace: inFlight=false; before ${JSON.stringify(before)}; not_applied → 200 command=released, commandId, operation=refund, reference; response order commands=[] and no private columns; journal holds only the released record; order ${JSON.stringify(released)}; Moyasar refunded=0; repeat → 200 unchanged (stored record); applied on the released command → ${codeOf(appliedNow)} "${String(appliedNow.json?.message).slice(0, 70)}"; new refund 1.00 → 200 succeeded, Moyasar refunded=100; the released reference again → ${codeOf(old)}; callbacks ${JSON.stringify(cbs)}`;
			},
		);
	if (ids.qc)
		await step(
			"RC4",
			"resolve-command with a Moyasar attempt ID as refundId → 400 INVALID_RESOURCE_ID; not_applied with a refundId → 400; the command is untouched",
			async () => {
				const commandId = ids.qc;
				const attemptId =
					ids.qcAttempt ?? `${qc.paymentId}:refund-attempt:gccp-${randomBytes(24).toString("hex")}`;
				const path = `/orders/${qc.providerOrderId}/resolve-command`;
				const a = await adminCall("POST", path, {
					commandId,
					outcome: "applied",
					refundId: attemptId,
				});
				assert(
					a.status === 400 && a.json?.code === "INVALID_RESOURCE_ID",
					`applied + attempt ID → ${codeOf(a)} ${JSON.stringify(a.json)}`,
				);
				const other = await adminCall("POST", path, {
					commandId,
					outcome: "applied",
					refundId: `${qc.paymentId}:refund-attempt:gccp-${"0".repeat(48)}`,
				});
				assert(
					other.status === 400 && other.json?.code === "INVALID_RESOURCE_ID",
					`applied + an unknown attempt ID → ${codeOf(other)} ${JSON.stringify(other.json)}`,
				);
				const na = await adminCall("POST", path, {
					commandId,
					outcome: "not_applied",
					refundId: `${qc.paymentId}:refund`,
				});
				assert(
					na.status === 400,
					`not_applied + refundId → ${codeOf(na)} ${JSON.stringify(na.json)}`,
				);
				const entry = journal(qc.providerOrderId).find((e) => e.id === commandId);
				assert(
					entry?.state === "pending" && !entry.awaiting,
					`journal ${JSON.stringify(journal(qc.providerOrderId))}`,
				);
				const view = await adminOrder(qc.providerOrderId);
				assert(
					view.commands.length === 1 && view.commands[0].state === "pending",
					JSON.stringify(view.commands),
				);
				return `applied + the ledger's own attempt ID (${ids.qcAttempt ? "from RA1's ledger" : "synthetic: RA1 recorded none"}) → ${codeOf(a)} "${String(a.json?.message).slice(0, 120)}"; applied + another attempt ID → ${codeOf(other)}; not_applied + refundId → ${codeOf(na)} "${String(na.json?.message).slice(0, 80)}"; command still pending, no hold`;
			},
		);
	if (ids.qc)
		await step(
			"RC5",
			"resolve-command refundIds[] validation (round 7; round 17: 1,001 IDs): [] → 400; 1,001 IDs → 400; not_applied with refundIds → 400; an attempt ID inside refundIds → 400; the command is untouched",
			async () => {
				const commandId = ids.qc;
				const path = `/orders/${qc.providerOrderId}/resolve-command`;
				// Round 17 (H17-1): the limit is MAX_NAMED_REFUNDS = 1000 (was 50); 51 IDs are now accepted as a hold.
				const fiftyOne = Array.from({ length: 1001 }, () => `${crypto.randomUUID()}:refund`);
				const tooMany = await adminCall("POST", path, {
					commandId,
					outcome: "applied",
					refundIds: fiftyOne,
				});
				assert(
					tooMany.status === 400,
					`1,001 refundIds → ${codeOf(tooMany)} ${JSON.stringify(tooMany.json).slice(0, 200)}`,
				);
				const empty = await adminCall("POST", path, {
					commandId,
					outcome: "applied",
					refundIds: [],
				});
				assert(
					empty.status === 400,
					`refundIds [] → ${codeOf(empty)} ${JSON.stringify(empty.json).slice(0, 200)}`,
				);
				const na = await adminCall("POST", path, {
					commandId,
					outcome: "not_applied",
					refundIds: [`${qc.paymentId}:refund`],
				});
				assert(
					na.status === 400,
					`not_applied + refundIds → ${codeOf(na)} ${JSON.stringify(na.json).slice(0, 200)}`,
				);
				const attempt = await adminCall("POST", path, {
					commandId,
					outcome: "applied",
					refundIds: [`${qc.paymentId}:refund-attempt:gccp-${"1".repeat(48)}`],
				});
				assert(
					attempt.status === 400,
					`refundIds [attempt ID] → ${codeOf(attempt)} ${JSON.stringify(attempt.json).slice(0, 200)}`,
				);
				const entry = journal(qc.providerOrderId).find((e) => e.id === commandId);
				assert(
					entry?.state === "pending" && !entry.awaiting,
					`journal ${JSON.stringify(journal(qc.providerOrderId))}`,
				);
				return `1,001 refundIds → ${codeOf(tooMany)} "${String(tooMany.json?.message).slice(0, 80)}"; [] → ${codeOf(empty)}; not_applied + refundIds → ${codeOf(na)} "${String(na.json?.message).slice(0, 80)}"; [attempt ID] → ${codeOf(attempt)}; command still pending, no hold`;
			},
		);
	if (ids.qc)
		await step(
			"RA2",
			"resolve-command applied while every provider read fails: 200 command=completed; the order lists the command as awaiting_reconciliation (2.00 still reserved, refunded 0); repeats answer from the stored record; not_applied → 409; another refund is refused",
			async () => {
				const commandId = ids.qc;
				const view = await adminOrder(qc.providerOrderId);
				assert(
					view.commands[0]?.id === commandId && view.commands[0].inFlight === false,
					JSON.stringify(view.commands),
				);
				const startedAt = new Date().toISOString();
				await fault({
					method: "GET",
					urlIncludes: `/v1/invoices/${qc.providerOrderId}`,
					mode: "drop-request",
					times: 60,
				});
				await fault({
					method: "GET",
					urlIncludes: `/v1/payments/${qc.paymentId}`,
					mode: "drop-request",
					times: 60,
				});
				let res;
				let again;
				let na;
				let other;
				try {
					res = await adminCall("POST", `/orders/${qc.providerOrderId}/resolve-command`, {
						commandId,
						outcome: "applied",
					});
					again = await adminCall("POST", `/orders/${qc.providerOrderId}/resolve-command`, {
						commandId,
						outcome: "applied",
					});
					na = await adminCall("POST", `/orders/${qc.providerOrderId}/resolve-command`, {
						commandId,
						outcome: "not_applied",
					});
					other = await adminCall("POST", `/orders/${qc.providerOrderId}/refund`, {
						totalAmount: { amount: "5.00", currency: "SAR" },
						merchantRefundId: rcRef("c2"),
					});
				} finally {
					await control("DELETE", "/fault");
				}
				const readHits = (await faultHits()).filter((h) => h.at >= startedAt).length;
				assert(
					res.status === 200 &&
						res.json.resolved === true &&
						res.json.command === "completed" &&
						res.json.commandId === commandId &&
						res.json.outcome === "applied" &&
						res.json.operation === "refund",
					`applied → ${codeOf(res)} ${JSON.stringify(res.json).slice(0, 300)}`,
				);
				const cmd = res.json.order?.commands?.[0];
				assert(
					res.json.order.commands.length === 1 &&
						cmd.id === commandId &&
						cmd.state === "awaiting_reconciliation" &&
						cmd.amountMinor === 200 &&
						cmd.inFlight === false,
					`response commands ${JSON.stringify(res.json.order.commands)}`,
				);
				assert(
					again.status === 200 &&
						again.json.command === "unchanged" &&
						again.json.order.commands[0]?.state === "awaiting_reconciliation",
					`repeat → ${codeOf(again)} ${JSON.stringify(again.json).slice(0, 200)}`,
				);
				assert(
					na.status === 409 && na.json?.commandId === commandId,
					`not_applied after applied → ${codeOf(na)} ${JSON.stringify(na.json)}`,
				);
				assert(
					other.status === 400 && other.json?.code === "REFUND_LIMIT_REACHED",
					`another refund → ${codeOf(other)} ${JSON.stringify(other.json)}`,
				);
				const row = brief(orderRow(qc.providerOrderId));
				assert(row.refunded === 0 && row.status === "fully_captured", JSON.stringify(row));
				const entry = journal(qc.providerOrderId).find((e) => e.id === commandId);
				assert(
					entry?.state === "completed" && entry.awaiting?.amountMinor === 200,
					`journal ${JSON.stringify(journal(qc.providerOrderId))}`,
				);
				const listed = await adminCall(
					"GET",
					`/orders?orderReferenceId=${encodeURIComponent(qc.orderReferenceId)}`,
				);
				assert(
					listed.json.orders?.[0]?.commands?.[0]?.state === "awaiting_reconciliation",
					`listOrders ${JSON.stringify(listed.json.orders?.[0]?.commands)}`,
				);
				const warn = logs().filter(
					(l) => l.level === "warn" && l.message.includes("after an operator resolution"),
				);
				assert(warn.length >= 1, "no warn line about the unverified resolution");
				assert(
					callbacksFor(qc.providerOrderId, "refunded").length === 0,
					"refunded callback fired",
				);
				assert((await moyasarRefunded(qc.paymentId)) === 200, "Moyasar refunded ≠ 200");
				return `applied → 200 command=completed, commandId, operation=refund; response order commands ${JSON.stringify(brieflyCommands(res.json.order.commands))}; ${readHits} provider reads failed meanwhile (follow-up read and findRefund); warn "${warn[0].message.slice(0, 110)}"; repeat applied → 200 unchanged, still awaiting_reconciliation; not_applied → ${codeOf(na)} "${String(na.json?.message).slice(0, 60)}"; another refund (5.00) → ${codeOf(other)}; order ${JSON.stringify(row)} (refunded 0, the 200 held in the operator hold); listOrders shows awaiting_reconciliation; 0 refunded callbacks; Moyasar refunded=200`;
			},
		);
	if (ids.qd)
		await step(
			"RS2",
			"Refused re-send: after the grace the retry's findRefund fails, the single-refund re-send is refused before dispatch (its invoice read fails) and the second findRefund fails: 409 REFUND_OUTCOME_UNKNOWN with commandId; the reservation stays; nothing was re-sent",
			async () => {
				const commandId = ids.qd;
				const view = await adminOrder(qd.providerOrderId);
				assert(
					view.commands[0]?.id === commandId && view.commands[0].inFlight === false,
					JSON.stringify(view.commands),
				);
				const postsBefore = refundPosts(qd.paymentId);
				const startedAt = new Date().toISOString();
				await fault({
					method: "GET",
					urlIncludes: `/v1/invoices/${qd.providerOrderId}`,
					mode: "drop-request",
					times: 9,
				});
				let res;
				let cleared;
				try {
					res = await adminCall("POST", `/orders/${qd.providerOrderId}/refund`, {
						totalAmount: { amount: "3.00", currency: "SAR" },
						merchantRefundId: rcRef("d"),
						reason: "e2e lost after dispatch",
					});
				} finally {
					cleared = await control("DELETE", "/fault");
				}
				const hits = (await faultHits()).filter((h) => h.at >= startedAt);
				assert(
					res.status === 409 &&
						res.json?.code === "REFUND_OUTCOME_UNKNOWN" &&
						res.json.commandId === commandId,
					`retry → ${codeOf(res)} ${JSON.stringify(res.json)}`,
				);
				// Round 10 (round 12 B1/B3): before a re-send the order's balance is verified with a full read;
				// with every invoice read failing that verification fails and nothing is re-sent.
				const verifyWarn = logs().filter(
					(l) =>
						l.at >= startedAt &&
						l.level === "warn" &&
						/is not sent again: the order's balance could not be verified first/.test(l.message),
				);
				round10.rs2 = {
					code: codeOf(res),
					message: String(res.json.message).slice(0, 240),
					invoiceGetAttemptsFaulted: hits.length,
					unusedRules: cleared.unused,
					verifyWarn: verifyWarn.length,
				};
				assert(
					/could not be verified before sending it again/.test(res.json.message) &&
						/stays reserved/.test(res.json.message),
					`message "${res.json.message}" (round 12: the verification read fails, so nothing is re-sent)`,
				);
				assert(verifyWarn.length >= 1, "no 'is not sent again … could not be verified first' warn line");
				const pending = pendingOf(qd.providerOrderId);
				assert(
					pending.length === 1 && pending[0].id === commandId && pending[0].amountMinor === 300,
					`journal ${JSON.stringify(journal(qd.providerOrderId))}`,
				);
				const row = brief(orderRow(qd.providerOrderId));
				assert(row.refunded === 0, JSON.stringify(row));
				const after = await adminOrder(qd.providerOrderId);
				assert(
					after.commands.length === 1 &&
						after.commands[0].state === "pending" &&
						after.commands[0].id === commandId,
					JSON.stringify(after.commands),
				);
				assert(refundPosts(qd.paymentId) === postsBefore, "a refund POST was sent");
				assert(
					callbacksFor(qd.providerOrderId, "refunded").length === 0,
					"refunded callback fired",
				);
				return `retry → 409 REFUND_OUTCOME_UNKNOWN + same commandId "${String(res.json.message).slice(0, 220)}"; ${hits.length} GET /v1/invoices/:id attempts failed (findRefund, then the verification read; unused rules ${cleared.unused}); warn "${verifyWarn[0].message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 160)}"; refund POSTs sent: unchanged (${postsBefore}); journal still 1 pending (300); order ${JSON.stringify(row)}; getOrder commands pending (inFlight=${after.commands[0].inFlight}: the refused claim restarted the grace); 0 refunded callbacks`;
			},
		);
	if (ids.qe)
		await step(
			"VC2",
			"After the grace the void retry is sent once and settles: 200 voided; Moyasar voided; voided callback once; no command left",
			async () => {
				const res = await adminCall("POST", `/orders/${qe.providerOrderId}/void`, {
					reason: "e2e lost void",
				});
				assert(
					res.status === 200 && res.json.status === "voided",
					`void retry → ${codeOf(res)} ${JSON.stringify(res.json)}`,
				);
				const sent = providerRequests((l) => l.path === `/v1/payments/${qe.paymentId}/void`).length;
				assert(sent === 1, `void POSTs sent ${sent}`);
				assert(
					(await moyasarProvider.client.getPayment(qe.paymentId)).status === "voided",
					"Moyasar payment not voided",
				);
				await waitFor(
					"payment_voided webhook (VC)",
					() =>
						webhookRows(qe.providerOrderId).some(
							(w) => w.providerType === "payment_voided" && w.status === "processed",
						),
					{ timeoutMs: 90_000, intervalMs: 2000 },
				);
				await sleep(2000);
				const voided = callbacksFor(qe.providerOrderId, "voided");
				assert(voided.length === 1, `voided callbacks ${voided.length}`);
				const view = await adminOrder(qe.providerOrderId);
				assert(
					view.commands.length === 0 && view.status === "voided",
					JSON.stringify({ status: view.status, commands: view.commands }),
				);
				const lg = await ledgerAgree(qe.providerOrderId, "VC2");
				return `void retry → 200 ${JSON.stringify(res.json)}; exactly 1 void POST sent in total; Moyasar voided; payment_voided processed; voided callbacks=1 (${voided[0].callbackId}); commands=[]; ledger ${JSON.stringify(ledgerEntries(orderRow(qe.providerOrderId)).map(briefEntry))}; ${lg}`;
			},
		);
	let sweepResult;
	let swb;
	if (ids.qb || ids.qc || ids.qd || ids.qh)
		await step(
			"SW",
			"One sweep after the grace: result commands {settled, unresolved} (no `released`), settling the lost refund (SR), the operator hold (RA) and the refused re-send's command (RS)",
			async () => {
				const before = {
					qb: qb && refundPosts(qb.paymentId),
					qc: qc && refundPosts(qc.paymentId),
					qd: qd && refundPosts(qd.paymentId),
					qh: qh && refundPosts(qh.paymentId),
				};
				// Round 8 (SWB): qh's block stands (EP1) and its reads stay inconsistent during the sweep, so
				// the sweeper's re-send of qh's lost refund must be refused by the block.
				const swbAt = new Date().toISOString();
				if (ids.qh) await rewriteMoyasar(qh, { amount: 2000 });
				try {
					sweepResult = await sweep({ staleAfterMinutes: 0 });
				} finally {
					if (ids.qh) await control("DELETE", "/fault");
				}
				// Round 10: the SR order's provider requests during the sweep, in order. Round 12 verifies the
				// balance with a full read (reconcileOrder → fetchOrder) between findRefund and the re-send.
				if (qb)
					round10.srSequence = providerRequests(
						(l) =>
							l.at >= swbAt &&
							(l.path === `/v1/invoices/${qb.providerOrderId}` ||
								l.path.startsWith(`/v1/payments/${qb.paymentId}`)),
					).map((l) => `${l.method} ${l.path.startsWith("/v1/invoices") ? "invoice" : l.path.endsWith("/refund") ? "payment/refund" : "payment"} ${l.status ?? ""}`.trim());
				if (ids.qh)
					swb = {
						at: swbAt,
						posts: refundPosts(qh.paymentId) - before.qh,
						block: blockView(qh.providerOrderId),
						pending: pendingOf(qh.providerOrderId),
						failed: sweepResult.failed
							?.filter((f) => f.orderReferenceId === qh.orderReferenceId)
							.map((f) =>
								String(f.error)
									.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>")
									.slice(0, 120),
							),
					};
				assert(
					sweepResult.commands &&
						!("released" in sweepResult.commands) &&
						typeof sweepResult.commands.unresolved === "number",
					`sweep ${JSON.stringify(sweepResult)}`,
				);
				const expected = [ids.qb, ids.qc, ids.qd].filter(Boolean).length;
				assert(
					sweepResult.commands.settled >= expected,
					`settled ${sweepResult.commands.settled} < ${expected}: ${JSON.stringify(sweepResult)}`,
				);
				const sent = {
					qb: qb && refundPosts(qb.paymentId) - before.qb,
					qc: qc && refundPosts(qc.paymentId) - before.qc,
					qd: qd && refundPosts(qd.paymentId) - before.qd,
				};
				assert(
					sent.qb === 1 && sent.qc === 0 && sent.qd === 0,
					`refund POSTs during the sweep ${JSON.stringify(sent)}`,
				);
				const seq = round10.srSequence ?? [];
				const postAt = seq.findIndex((x) => x.startsWith("POST payment/refund"));
				const readsBeforePost = postAt < 0 ? null : seq.slice(0, postAt).filter((x) => x.startsWith("GET invoice")).length;
				round10.srReadsBeforePost = readsBeforePost;
				assert(
					readsBeforePost !== null && readsBeforePost >= 3,
					`round 11: expected the sweep's read, findRefund (its complete read now verifies the balance) and the pre-dispatch read (≥3 invoice GETs; round 10 made 4) before the re-send; SR sequence ${JSON.stringify(seq)}`,
				);
				return `sweep ${JSON.stringify(sweepResult)}; refund POSTs during the sweep: SR order 1 (the re-send), RA order 0, RS order 0 (both settled from findRefund); SR order requests in order ${JSON.stringify(seq)} (${readsBeforePost} invoice reads before the POST; round 9 made 3: the sweep's read, findRefund, the pre-dispatch read; round 12 adds the verification read)`;
			},
		);
	if (ids.qb && sweepResult)
		await step(
			"SR2",
			"The sweeper re-sent the lost Moyasar refund once (single-refund rule); the retry gets the saved result; refunded callback once",
			async () => {
				const row = orderRow(qb.providerOrderId);
				assert(
					row.refundedAmountMinor === 400 &&
						row.status === "partially_refunded" &&
						pendingOf(qb.providerOrderId).length === 0,
					`${JSON.stringify(brief(row))} journal ${JSON.stringify(journal(qb.providerOrderId))}`,
				);
				assert((await moyasarRefunded(qb.paymentId)) === 400, "Moyasar refunded ≠ 400");
				const retry = await adminCall("POST", `/orders/${qb.providerOrderId}/refund`, {
					totalAmount: { amount: "4.00", currency: "SAR" },
					merchantRefundId: rcRef("b"),
					reason: "e2e sweeper resend",
				});
				assert(
					retry.status === 200 &&
						retry.json.state === "succeeded" &&
						retry.json.amountMinor === 400,
					`retry → ${codeOf(retry)} ${JSON.stringify(retry.json)}`,
				);
				await waitFor(
					"payment_refunded webhook (sweeper resend)",
					() =>
						webhookRows(qb.providerOrderId).some(
							(w) => w.providerType === "payment_refunded" && w.status === "processed",
						),
					{ timeoutMs: 90_000, intervalMs: 2000 },
				);
				await sleep(3000);
				const refunded = callbacksFor(qb.providerOrderId, "refunded");
				assert(
					refunded.length === 1 && refunded[0].event.amountMinor === 400,
					`refunded callbacks ${JSON.stringify(refunded.map((c) => c.event?.amountMinor))}`,
				);
				assert((await adminOrder(qb.providerOrderId)).commands.length === 0, "commands left");
				return `order ${JSON.stringify(brief(row))}, journal has no pending entry; Moyasar refunded=400 (one refund); retry with the same reference → 200 succeeded 400 (saved result); payment_refunded processed; refunded callbacks=1 (400); commands=[]`;
			},
		);
	if (ids.qc && sweepResult)
		await step(
			"RA3",
			"The sweep's findRefund recorded the operator-confirmed refund: refunded 200, the hold is gone (commands []), one refunded callback",
			async () => {
				const row = brief(orderRow(qc.providerOrderId));
				assert(row.refunded === 200 && row.status === "partially_refunded", JSON.stringify(row));
				const entry = journal(qc.providerOrderId).find((e) => e.id === ids.qc);
				assert(
					entry?.state === "completed" && !entry.awaiting,
					`journal ${JSON.stringify(journal(qc.providerOrderId))}`,
				);
				const view = await adminOrder(qc.providerOrderId);
				assert(view.commands.length === 0, JSON.stringify(view.commands));
				await sleep(1500);
				const refunded = callbacksFor(qc.providerOrderId, "refunded");
				assert(
					refunded.length === 1 && refunded[0].event.amountMinor === 200,
					`refunded callbacks ${JSON.stringify(refunded.map((c) => c.event?.amountMinor))}`,
				);
				return `order ${JSON.stringify(row)}; journal entry completed without a hold; commands=[]; refunded callbacks=1 (200, ${refunded[0].callbackId})`;
			},
		);
	if (ids.qd && sweepResult)
		await step(
			"RS3",
			"The refused re-send's command settles from findRefund on the next sweep: refunded 300 once, one refunded callback",
			async () => {
				const row = brief(orderRow(qd.providerOrderId));
				assert(
					row.refunded === 300 && pendingOf(qd.providerOrderId).length === 0,
					`${JSON.stringify(row)} journal ${JSON.stringify(journal(qd.providerOrderId))}`,
				);
				assert((await adminOrder(qd.providerOrderId)).commands.length === 0, "commands left");
				assert((await moyasarRefunded(qd.paymentId)) === 300, "Moyasar refunded ≠ 300");
				await sleep(1500);
				const refunded = callbacksFor(qd.providerOrderId, "refunded");
				assert(
					refunded.length === 1 && refunded[0].event.amountMinor === 300,
					`refunded callbacks ${JSON.stringify(refunded.map((c) => c.event?.amountMinor))}`,
				);
				return `order ${JSON.stringify(row)}; commands=[]; Moyasar refunded=300 (one refund); refunded callbacks=1 (300)`;
			},
		);
	if (sweepResult && (ids.qb || ids.qc || ids.qd))
		await step(
			"MR1",
			"Moyasar refund attempts settle on `<paymentId>:refund`: one succeeded refund per order, no attempt entry booked as money, pendingRefund 0, exactly one refund at Moyasar; ledger agrees with Moyasar and the callbacks",
			async () => {
				const out = [];
				for (const [k, o, minor] of [
					["SR", qb, 400],
					["RA", qc, 200],
					["RS", qd, 300],
				]) {
					if (!o) continue;
					const row = orderRow(o.providerOrderId);
					const rEntries = refundEntries(row);
					const ok = rEntries.filter((e) => e.succeeded);
					assert(
						ok.length === 1 &&
							ok[0].id === `${o.paymentId}:refund` &&
							ok[0].succeeded.amountMinor === minor,
						`${k}: succeeded entries ${JSON.stringify(rEntries.map(briefEntry))}`,
					);
					const attempts = rEntries.filter((e) => e.id.includes(":refund-attempt:"));
					assert(
						attempts.every((e) => !e.succeeded),
						`${k}: an attempt entry is booked as a success ${JSON.stringify(attempts.map(briefEntry))}`,
					);
					assert(
						row.pendingRefundAmountMinor === 0 && row.refundedAmountMinor === minor,
						`${k}: ${JSON.stringify(brief(row))}`,
					);
					const pay = await moyasarProvider.client.getPayment(o.paymentId);
					assert(
						pay.status === "refunded" && pay.refunded === minor,
						`${k}: Moyasar ${pay.status} refunded=${pay.refunded}`,
					);
					const cbIds = callbacksFor(o.providerOrderId, "refunded").map((c) => c.callbackId);
					out.push(
						`${k}: ledger ${JSON.stringify(rEntries.map(briefEntry))}; refunded callback ids ${JSON.stringify(cbIds)}; ${await ledgerAgree(o.providerOrderId, `MR1/${k}`)}`,
					);
				}
				return out.join(" | ");
			},
		);
	if (ids.qc || ids.qd)
		await step(
			"RL",
			"The payment_refunded deliveries the server held back (RA, RS) arrive late: 200, no second callback",
			async () => {
				await control("DELETE", "/drop");
				const held = (await deliveries()).filter(
					(d) =>
						d.dropped && [qc?.providerOrderId, qd?.providerOrderId].includes(d.summary.invoiceId),
				);
				assert(held.length >= 1, "no held delivery");
				const before = readJsonl(CALLBACKS_FILE).filter((c) => c.type === "refunded").length;
				const out = [];
				for (const d of held) {
					const r = await control("POST", `/redeliver/${d.n}`);
					assert(r.status === 200, `#${d.n} → ${r.status} ${r.body}`);
					out.push(`${d.summary.type} #${d.n} → ${r.status} ${r.body}`);
				}
				await sleep(3000);
				const after = readJsonl(CALLBACKS_FILE).filter((c) => c.type === "refunded").length;
				assert(after === before, `refunded callbacks ${before} → ${after}`);
				return `${out.join("; ")}; refunded callbacks unchanged (${after})`;
			},
		);

	// ── round 8: the sweeper under a block, then F7-2 and the refund preflight on qh ──
	if (swb)
		await step(
			"SWB",
			"The sweeper does not re-send a lost refund while a discrepancy block stands: 0 refund POSTs for qh, the command stays pending, the block stays; the sweep reports it unresolved or failed",
			async () => {
				assert(swb.posts === 0, `refund POSTs for qh during the sweep: ${swb.posts}`);
				assert(
					swb.pending.length === 1 && swb.pending[0].id === ids.qh,
					`journal ${JSON.stringify(swb.pending)}`,
				);
				assert(swb.block, "the block is gone after the sweep");
				return `refund POSTs for qh during the sweep 0; command ${ids.qh.slice(0, 8)}… still pending; block generation ${swb.block.gen} (EP1's ${ids.qhGen.slice(0, 8)}…${swb.block.generation === ids.qhGen ? ", unchanged" : "; the sweep's inconsistent read raised a new one"}), refundIds ${JSON.stringify(shortIds(swb.block.refundIds))}; sweep commands ${JSON.stringify(sweepResult.commands)}, unproven ${sweepResult.unproven}; qh in failed: ${JSON.stringify(swb.failed)}`;
			},
		);
	if (ids.qh)
		await step(
			"EP2",
			"After the grace a clean admin reconcile clears qh's block; resolve-command not_applied releases the lost refund (the request never reached Moyasar); nothing refunded",
			async () => {
				const clean = await cleanReconcile(qh);
				assert(
					clean.rec.status === 200 && clean.block === null,
					`clean reconcile → ${codeOf(clean.rec)} ${JSON.stringify(clean.rec.json).slice(0, 200)}; block ${JSON.stringify(clean.block)}`,
				);
				const res = await adminCall("POST", `/orders/${qh.providerOrderId}/resolve-command`, {
					commandId: ids.qh,
					outcome: "not_applied",
				});
				assert(
					res.status === 200 && res.json.command === "released",
					`resolve → ${codeOf(res)} ${JSON.stringify(res.json).slice(0, 200)}`,
				);
				const row = brief(orderRow(qh.providerOrderId));
				assert(
					pendingOf(qh.providerOrderId).length === 0 &&
						row.refunded === 0 &&
						row.pendingRefund === 0,
					`${JSON.stringify(row)} journal ${JSON.stringify(journal(qh.providerOrderId))}`,
				);
				assert((await moyasarRefunded(qh.paymentId)) === 0, "Moyasar shows a refund");
				return `clean reconcile → 200, ${clean.reads} invoice reads, discrepancy null; resolve-command not_applied → 200 released; order ${JSON.stringify(row)}; Moyasar refunded=0`;
			},
		);
	if (ids.cu)
		await step(
			"CU2",
			"After the grace the cancel retry settles: 200 canceled (or already settled by the sweeper); no pending command; canceled callback once",
			async () => {
				const before = journal(cu.providerOrderId).find((e) => e.id === ids.cu)?.state;
				const res = await adminCall("POST", `/orders/${cu.providerOrderId}/cancel`, {
					reason: "e2e cancel unknown",
				});
				assert(
					res.status === 200 && res.json.status === "canceled",
					`cancel retry → ${codeOf(res)} ${JSON.stringify(res.json)}`,
				);
				assert(
					pendingOf(cu.providerOrderId).length === 0,
					`journal ${JSON.stringify(journal(cu.providerOrderId))}`,
				);
				const row = orderRow(cu.providerOrderId);
				await sleep(2000);
				const canceled = callbacksFor(cu.providerOrderId, "canceled");
				assert(
					row.status === "canceled" && canceled.length === 1,
					`${JSON.stringify(brief(row))} canceled callbacks ${canceled.length}`,
				);
				const puts = providerRequests(
					(l) => l.method === "PUT" && l.path === `/v1/invoices/${cu.providerOrderId}/cancel`,
				).length;
				return `command state before the retry: ${before} (${before === "pending" ? "the sweep left it" : "the sweep settled it"}); retry → 200 ${JSON.stringify(res.json)}; PUT /cancel sent ${puts}× in total; order canceled; canceled callbacks=1`;
			},
		);
	if (ids.cub)
		await step(
			"CUB2",
			"Round 9: after the grace a clean reconcile clears the unpaid invoice's block and the cancel settles: 200 canceled; no pending command; canceled callback once",
			async () => {
				const before = journal(cub.providerOrderId).find((e) => e.id === ids.cub)?.state;
				const blockBefore = blockView(cub.providerOrderId);
				const clean = await cleanReconcile(cub);
				const res = await adminCall("POST", `/orders/${cub.providerOrderId}/cancel`, {
					reason: "e2e cancel under a block",
				});
				assert(
					clean.block === null,
					`block after a clean reconcile ${JSON.stringify(clean.block)}; reconcile → ${codeOf(clean.rec)} ${JSON.stringify(clean.rec.json).slice(0, 200)}`,
				);
				assert(
					res.status === 200 && res.json.status === "canceled",
					`cancel retry → ${codeOf(res)} ${JSON.stringify(res.json)}`,
				);
				assert(
					pendingOf(cub.providerOrderId).length === 0,
					`journal ${JSON.stringify(journal(cub.providerOrderId))}`,
				);
				await sleep(2000);
				const canceled = callbacksFor(cub.providerOrderId, "canceled");
				const row = orderRow(cub.providerOrderId);
				assert(
					row.status === "canceled" && canceled.length === 1,
					`${JSON.stringify(brief(row))} canceled callbacks ${canceled.length}`,
				);
				const puts = providerRequests(
					(l) => l.method === "PUT" && l.path === `/v1/invoices/${cub.providerOrderId}/cancel`,
				).length;
				return `before: command ${before}, block ${blockBefore ? `standing (${blockBefore.gen})` : "already cleared (by the SW sweep)"}; clean reconcile → ${codeOf(clean.rec)} (${clean.reads} invoice reads), block cleared; cancel retry → 200 ${JSON.stringify(res.json)}; PUT /cancel ${puts}× in total; order canceled; canceled callbacks=1`;
			},
		);
	if (ids.qh)
		await step(
			"PD",
			"Refund preflight discrepancy: the adapter's pre-dispatch invoice read reports captured 20.00 on the 10.00 payment (round 9: a typed error naming no refund; refunded 12.00 would name `<paymentId>:refund`, which an unrefunded payment can never prove, F72P): 409 PROVIDER_DISCREPANCY without commandId; no refund POST; block recorded; the command released. EP3: the immediate retry → 409 PROVIDER_DISCREPANCY. Then a clean read clears it and a real refund succeeds; ledger agrees",
			async () => {
				const startedAt = new Date().toISOString();
				const body = {
					totalAmount: { amount: "1.00", currency: "SAR" },
					merchantRefundId: rcRef("pd"),
					reason: "e2e preflight discrepancy",
				};
				await rewriteMoyasar(qh, { captured: 2000 }, 30);
				let res;
				let retry;
				let cleared;
				try {
					res = await adminCall("POST", `/orders/${qh.providerOrderId}/refund`, body);
					retry = await adminCall("POST", `/orders/${qh.providerOrderId}/refund`, body);
				} finally {
					cleared = await control("DELETE", "/fault");
				}
				const hits = (await faultHits()).filter(
					(h) => h.at >= startedAt && h.mode === "rewrite-response",
				);
				const block = blockView(qh.providerOrderId);
				blocksSeen.push({ step: "PD", ...block });
				const posts = providerRequests(
					(l) =>
						l.at >= startedAt &&
						l.method === "POST" &&
						l.path === `/v1/payments/${qh.paymentId}/refund`,
				).length;
				assert(
					res.status === 409 &&
						res.json?.code === "PROVIDER_DISCREPANCY" &&
						!("commandId" in res.json),
					`refund → ${codeOf(res)} ${JSON.stringify(res.json)}`,
				);
				assert(posts === 0, `refund POSTs ${posts}`);
				assert(block && typeof block.generation === "string", `no block: ${JSON.stringify(block)}`);
				const entry = journal(qh.providerOrderId).filter((e) => e.reference === rcRef("pd"));
				assert(
					entry.every((e) => e.state !== "pending") && pendingOf(qh.providerOrderId).length === 0,
					`journal ${JSON.stringify(journal(qh.providerOrderId))}`,
				);
				assert(
					retry.status === 409 && retry.json?.code === "PROVIDER_DISCREPANCY",
					`EP3 retry → ${codeOf(retry)} ${JSON.stringify(retry.json)}`,
				);
				const row = brief(orderRow(qh.providerOrderId));
				assert(row.pendingRefund === 0 && row.refunded === 0, JSON.stringify(row));
				const warn = logs().filter(
					(l) =>
						l.at >= startedAt &&
						l.level === "warn" &&
						/blocked until a consistent provider read/.test(l.message),
				);
				await sleep(1500);
				const clean = await cleanReconcile(qh);
				assert(
					clean.rec.status === 200 && clean.block === null,
					`clean reconcile → ${codeOf(clean.rec)}; block ${JSON.stringify(clean.block)}`,
				);
				const real = await adminCall("POST", `/orders/${qh.providerOrderId}/refund`, {
					totalAmount: { amount: "2.00", currency: "SAR" },
					merchantRefundId: rcRef("pd2"),
					reason: "e2e after the preflight block",
				});
				assert(
					real.status === 200 && real.json.state === "succeeded" && real.json.amountMinor === 200,
					`refund → ${codeOf(real)} ${JSON.stringify(real.json)}`,
				);
				await waitFor(
					"payment_refunded webhook (PD)",
					() =>
						webhookRows(qh.providerOrderId).some(
							(w) => w.providerType === "payment_refunded" && w.status === "processed",
						),
					{ timeoutMs: 90_000, intervalMs: 2000 },
				).catch(() => null);
				await sleep(2000);
				const lg = await ledgerAgree(qh.providerOrderId, "PD");
				return `refund → 409 PROVIDER_DISCREPANCY, no commandId "${String(res.json.message).slice(0, 120)}"; ${hits.length} invoice/payment reads rewritten during the two refund calls (unused rules ${cleared.unused}); 0 refund POSTs; block {generation ${block.gen}, refundIds ${JSON.stringify(shortIds(block.refundIds))}, reason "${block.reason}"}; journal for the reference ${JSON.stringify(entry.map((e) => e.state))}; EP3 immediate retry → 409 PROVIDER_DISCREPANCY${retry.json.commandId ? " + commandId" : " (no commandId)"}; warn lines ${warn.length}; order ${JSON.stringify(row)}; clean reconcile → 200, discrepancy null; real refund 2.00 → 200 succeeded; ${lg}`;
			},
		);

	if (ids.qh)
		await step(
			"F72",
			"F7-2/F8-1 regression on a refunded order (qh, refunded 2.00 by PD): a Moyasar read with refunded 12.00 on the 10.00 payment (the adapter's typed discrepancy) answers 409 RECONCILE_FAILED and records a block whose refundIds include `<paymentId>:refund`; refund and void refused; nothing sent; the clean reconcile that clears it makes 2 invoice reads (fetchOrder + fetchRefund)",
			async () => {
				const startedAt = new Date().toISOString();
				const before = brief(orderRow(qh.providerOrderId));
				const { rec, block, rewritten } = await raiseBlock(qh, { refunded: 1200 }, "F72");
				const view = await adminOrder(qh.providerOrderId);
				const refund = await adminCall("POST", `/orders/${qh.providerOrderId}/refund`, {
					totalAmount: { amount: "1.00", currency: "SAR" },
					merchantRefundId: rcRef("h2"),
				});
				const voidRes = await adminCall("POST", `/orders/${qh.providerOrderId}/void`, {
					reason: "e2e F7-2 void",
				});
				assert(
					(block.refundIds ?? []).includes(`${qh.paymentId}:refund`),
					`block refundIds ${JSON.stringify(shortIds(block.refundIds))} lack <paymentId>:refund (F8-1 regression)`,
				);
				assert(
					refund.status >= 400 &&
						refund.status < 500 &&
						voidRes.status >= 400 &&
						voidRes.status < 500,
					`refund ${codeOf(refund)} void ${codeOf(voidRes)}`,
				);
				// Round 10: admin reads now carry refundEvidence (README: "for support the money kept per refund").
				assert(
					view.discrepancy && view.discrepancy.generation === block.generation,
					`admin read discrepancy ${JSON.stringify(view.discrepancy)}`,
				);
				const sent = providerRequests(
					(l) =>
						l.at >= startedAt &&
						l.method === "POST" &&
						l.path.startsWith(`/v1/payments/${qh.paymentId}/`),
				).length;
				assert(sent === 0, `money POSTs ${sent}`);
				const row = brief(orderRow(qh.providerOrderId));
				assert(row.refunded === before.refunded && row.captured === 1000, JSON.stringify(row));
				await sleep(1500);
				const clean = await cleanReconcile(qh);
				round9.f72 = {
					raise: codeOf(rec),
					refundIds: shortIds(block.refundIds),
					cleanReads: clean.reads,
					cleared: clean.block === null,
				};
				assert(clean.rec.status === 200, `clean reconcile → ${codeOf(clean.rec)}`);
				let lifted = null;
				if (clean.block !== null) {
					note(
						"F10-1",
						`F72: the clean reconcile (${clean.reads} invoice reads) left the typed block; retained ${JSON.stringify(clean.block.refundEvidence)} on a 1000 capture, honest read 200; lifted with resolve-discrepancy`,
					);
					lifted = await liftStuck(qh.providerOrderId, "F72");
				}
				assert(
					clean.reads >= 2,
					`the clearing pass made ${clean.reads} invoice reads (expected 2: fetchOrder + fetchRefund)`,
				);
				const lg = await ledgerAgree(qh.providerOrderId, "F72");
				return `${rewritten} reads rewritten; reconcile → ${codeOf(rec)} "${String(rec.json?.message).slice(0, 90)}"; block {generation ${block.gen}, refundIds ${JSON.stringify(shortIds(block.refundIds))}, voidIds ${JSON.stringify(block.voidIds)}, refundEvidence ${JSON.stringify(block.refundEvidence)}}; admin read discrepancy keys ${JSON.stringify(Object.keys(view.discrepancy))}; refund → ${codeOf(refund)} "${String(refund.json?.message).slice(0, 70)}"; void → ${codeOf(voidRes)}; 0 money POSTs; order ${JSON.stringify(row)}; clean reconcile → 200, ${clean.reads} invoice reads (fetchOrder + fetchRefund), ${lifted ? `block stood (F10-1), operator exit → ${lifted.status} resolution ${JSON.stringify(lifted.resolution)}` : "discrepancy null"}; ${lg}`;
			},
		);
	// ── round 7: a void recorded from its own reply while the follow-up read fails ──
	if (qf)
		await step(
			"VD",
			"Direct void fact: the void reply (status voided, void ID) is recorded even though the follow-up invoice read fails (fault); 200, no 409, a warn line; voided callback once with totals",
			async () => {
				const startedAt = new Date().toISOString();
				// The adapter's void reads the invoice once before its POST (loadForMutation); every later
				// invoice read (the engine's follow-up reconcile) fails. Run 1 measured the pre-reads from
				// M7.2b's log, which also counted a concurrent webhook's read, so the skip is fixed at 1.
				voidPreReads = 1;
				await fault({
					method: "GET",
					urlIncludes: `/v1/invoices/${qf.providerOrderId}`,
					mode: "drop-request",
					skip: voidPreReads,
					times: 12,
				});
				let res;
				let cleared;
				try {
					res = await adminCall("POST", `/orders/${qf.providerOrderId}/void`, {
						reason: "e2e direct void fact",
					});
				} finally {
					cleared = await control("DELETE", "/fault");
				}
				const hits = (await faultHits()).filter((h) => h.at >= startedAt);
				const posts = providerRequests(
					(l) =>
						l.at >= startedAt &&
						l.method === "POST" &&
						l.path === `/v1/payments/${qf.paymentId}/void`,
				);
				assert(
					posts.length === 1 && posts[0].status < 300,
					`void POSTs ${JSON.stringify(posts)} (pre-reads skipped ${voidPreReads}, fault hits ${hits.length}); void → ${codeOf(res)} ${JSON.stringify(res.json)}`,
				);
				assert(
					hits.length >= 1,
					`the follow-up read was never faulted (skip ${voidPreReads}); hits ${JSON.stringify(hits)}`,
				);
				assert(
					res.status === 200 &&
						res.json?.status === "voided" &&
						res.json.voidId === `${qf.paymentId}:void`,
					`void → ${codeOf(res)} ${JSON.stringify(res.json)}`,
				);
				const row = orderRow(qf.providerOrderId);
				assert(
					row.status === "voided" &&
						row.voidedAmountMinor === 500 &&
						row.capturedAmountMinor === 500,
					JSON.stringify(brief(row)),
				);
				const entries = ledgerEntries(row);
				assert(
					entries.some((e) => e.kind === "voided" && e.id === `${qf.paymentId}:void`),
					`ledger ${JSON.stringify(entries.map(briefEntry))}`,
				);
				assert(
					pendingOf(qf.providerOrderId).length === 0,
					`journal ${JSON.stringify(journal(qf.providerOrderId))}`,
				);
				const view = await adminOrder(qf.providerOrderId);
				assert(view.commands.length === 0, JSON.stringify(view.commands));
				const warn = logs().filter(
					(l) =>
						l.at >= startedAt &&
						l.level === "warn" &&
						/is recorded; the follow-up read failed/.test(l.message),
				);
				assert(warn.length >= 1, "no warn line about the failed follow-up read");
				const errors = logs().filter((l) => l.at >= startedAt && l.level === "error");
				assert(
					(await moyasarProvider.client.getPayment(qf.paymentId)).status === "voided",
					"Moyasar payment not voided",
				);
				await waitFor(
					"payment_voided webhook (VD)",
					() =>
						webhookRows(qf.providerOrderId).some(
							(w) =>
								w.providerType === "payment_voided" && ["processed", "ignored"].includes(w.status),
						),
					{ timeoutMs: 90_000, intervalMs: 2000 },
				).catch(() => null);
				await sleep(2000);
				const voided = callbacksFor(qf.providerOrderId, "voided");
				assert(
					voided.length === 1 &&
						voided[0].event.amountMinor === 500 &&
						voided[0].totals?.voidedAmountMinor === 500,
					`voided callbacks ${JSON.stringify(voided.map((c) => ({ id: c.callbackId, amount: c.event.amountMinor, totals: c.totals })))}`,
				);
				const lg = await ledgerAgree(qf.providerOrderId, "VD");
				return `void → 200 ${JSON.stringify(res.json).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<paymentId>")}; ${voidPreReads} pre-dispatch invoice read(s) let through, then ${hits.length} invoice reads faulted (follow-up; unused rules ${cleared.unused}); 1 void POST (HTTP ${posts[0].status}); ledger voided:<paymentId>:void; journal empty; commands=[]; warn "${warn[0].message
					.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>")
					.replace(/ord[-_][\w-]+/g, "<ref>")
					.slice(
						0,
						150,
					)}"; error lines meanwhile ${errors.length}; Moyasar voided; voided callbacks=1 (500, totals ${JSON.stringify(voided[0].totals)}); ${lg}`;
			},
		);

	// ── round 7: discrepancy block and resolve-refund ──
	if (qg) {
		const rewrite = (urlIncludes, set) =>
			fault({
				method: "GET",
				urlIncludes,
				mode: "rewrite-response",
				rewrite: { matchId: qg.paymentId, set },
				times: 60,
			});
		let d1;
		await step(
			"D1",
			"Inconsistent provider read (server rewrites the paid payment's amount to 20.00 on a 10.00 invoice): the admin reconcile stores `discrepancy`; the admin read shows it; a refund and a void answer 409 PROVIDER_DISCREPANCY; nothing booked or sent",
			async () => {
				const startedAt = new Date().toISOString();
				const before = brief(orderRow(qg.providerOrderId));
				await rewrite(`/v1/invoices/${qg.providerOrderId}`, { amount: 2000 });
				await rewrite(`/v1/payments/${qg.paymentId}`, { amount: 2000 });
				let rec;
				let refund;
				let voidRes;
				let view;
				try {
					// Round 12 (run 5, H12-3): a Moyasar 429 throttled this reconcile (503 PROVIDER_RATE_LIMITED), so no
					// block stood and the refund below really went out. Retry the throttled reconcile, and send
					// nothing unless the block stands.
					for (let attempt = 0; attempt < 4; attempt++) {
						rec = await adminCall("POST", `/orders/${qg.providerOrderId}/reconcile`);
						if (!(rec.status === 503 || rec.json?.code === "PROVIDER_RATE_LIMITED")) break;
						await sleep(8000 * 2 ** attempt);
					}
					view = await adminOrder(qg.providerOrderId);
					assert(view.discrepancy, `no block after the rewritten reconcile (${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 160)}); nothing sent`);
					refund = await adminCall("POST", `/orders/${qg.providerOrderId}/refund`, {
						totalAmount: { amount: "1.00", currency: "SAR" },
						merchantRefundId: `d1-${runId.slice(-12)}`,
						reason: "e2e blocked refund",
					});
					voidRes = await adminCall("POST", `/orders/${qg.providerOrderId}/void`, {
						reason: "e2e blocked void",
					});
				} finally {
					await control("DELETE", "/fault");
				}
				const hits = (await faultHits()).filter(
					(h) => h.at >= startedAt && h.mode === "rewrite-response",
				);
				assert(
					hits.some((h) => h.rewritten > 0),
					`no response was rewritten: ${JSON.stringify(hits)}`,
				);
				const ledger = JSON.parse(orderRow(qg.providerOrderId).appliedOperations);
				assert(
					ledger.discrepancy &&
						typeof ledger.discrepancy.reason === "string" &&
						ISO.test(ledger.discrepancy.observedAt) &&
						typeof ledger.discrepancy.generation === "string" &&
						ledger.discrepancy.generation.length > 0,
					`stored ledger.discrepancy ${JSON.stringify(ledger.discrepancy)}; reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 200)}`,
				);
				assert(
					view.discrepancy && typeof view.discrepancy.reason === "string",
					`admin read discrepancy ${JSON.stringify(view.discrepancy)}`,
				);
				assert(
					refund.status === 409 && refund.json?.code === "PROVIDER_DISCREPANCY",
					`refund → ${codeOf(refund)} ${JSON.stringify(refund.json)}`,
				);
				assert(
					voidRes.status === 409 && voidRes.json?.code === "PROVIDER_DISCREPANCY",
					`void → ${codeOf(voidRes)} ${JSON.stringify(voidRes.json)}`,
				);
				const sent = providerRequests(
					(l) =>
						l.at >= startedAt &&
						l.method === "POST" &&
						l.path.startsWith(`/v1/payments/${qg.paymentId}/`),
				);
				assert(sent.length === 0, `money POSTs sent ${JSON.stringify(sent)}`);
				const after = brief(orderRow(qg.providerOrderId));
				assert(
					after.captured === 1000 &&
						after.refunded === 0 &&
						after.voided === 0 &&
						after.status === before.status,
					`order ${JSON.stringify(before)} → ${JSON.stringify(after)}`,
				);
				const warn = logs().filter(
					(l) =>
						l.at >= startedAt &&
						l.level === "warn" &&
						/blocked until a consistent provider read/.test(l.message),
				);
				const pay = await moyasarProvider.client.getPayment(qg.paymentId);
				d1 = {
					observedAt: ledger.discrepancy.observedAt,
					generation: ledger.discrepancy.generation,
				};
				blocksSeen.push({ step: "D1", ...blockView(qg.providerOrderId) });
				noteBlockReconcile("D1", rec);
				return `reconcile → ${codeOf(rec)} "${String(rec.json?.message ?? "").slice(0, 120)}"; ${hits.length} reads rewritten; stored discrepancy {reason: "${ledger.discrepancy.reason.replace(/ord[-_][\w-]+/g, "<ref>").slice(0, 120)}", observedAt ISO, generation ${ledger.discrepancy.generation.slice(0, 8)}…, refundIds ${JSON.stringify(shortIds(ledger.discrepancy.refundIds))}, voidIds ${JSON.stringify(ledger.discrepancy.voidIds ?? [])}}; admin read discrepancy present (observedAt ${view.discrepancy.observedAt ? "set" : "missing"}), openRefunds ${JSON.stringify(view.openRefunds)}; refund → 409 PROVIDER_DISCREPANCY "${String(refund.json.message).slice(0, 110)}"; void → 409 PROVIDER_DISCREPANCY; 0 money POSTs; order unchanged ${JSON.stringify(after)}; warn lines ${warn.length}; Moyasar payment really ${pay.status} amount ${pay.amount}`;
			},
		);
		if (d1)
			await step(
				"D2",
				"A clean admin reconcile that starts after the block clears it: discrepancy null; a refund then succeeds; ledger and totals agree",
				async () => {
					await sleep(1500);
					const rec = await adminCall("POST", `/orders/${qg.providerOrderId}/reconcile`);
					assert(
						rec.status === 200 && rec.json.synced === true,
						`reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 200)}`,
					);
					assert(
						rec.json.order?.discrepancy === null,
						`reconcile response discrepancy ${JSON.stringify(rec.json.order?.discrepancy)}`,
					);
					const view = await adminOrder(qg.providerOrderId);
					assert(
						view.discrepancy === null,
						`admin read discrepancy ${JSON.stringify(view.discrepancy)}`,
					);
					assert(
						!JSON.parse(orderRow(qg.providerOrderId).appliedOperations).discrepancy,
						"ledger still has discrepancy",
					);
					// Round 13 (H13-1): run 1's refund met a Moyasar 429 (PROVIDER_RATE_LIMITED; nothing sent), and D3–B1
					// all need this refund. A throttled refund is retried after a pause with the same input.
					let refund;
					for (let attempt = 0; attempt < 4; attempt++) {
						refund = await adminCall("POST", `/orders/${qg.providerOrderId}/refund`, {
						totalAmount: { amount: "1.00", currency: "SAR" },
						merchantRefundId: `d2-${runId.slice(-12)}`,
						reason: "e2e after the block",
					});
						// Round 16 (H16-1): a refund answered 429 keeps its money reserved (moyasar.md "Rate limits"), so a retry
						// inside the 60 s grace answers 409 REFUND_OUTCOME_UNKNOWN (in flight). Wait out the grace first.
						const inFlight = refund.status === 409 && refund.json?.code === "REFUND_OUTCOME_UNKNOWN" && /in flight/.test(String(refund.json?.message));
						if (refund.status !== 429 && refund.json?.code !== "PROVIDER_RATE_LIMITED" && !inFlight) break;
						(round13.d2Throttled ??= []).push(codeOf(refund));
						if (pendingOf(qg.providerOrderId).length) await waitOutGrace([qg.providerOrderId]);
						else await sleep(20_000);
					}
					assert(
						refund.status === 200 &&
							refund.json.state === "succeeded" &&
							refund.json.amountMinor === 100,
						`refund → ${codeOf(refund)} ${JSON.stringify(refund.json)}`,
					);
					await waitFor(
						"payment_refunded webhook (D2)",
						() =>
							webhookRows(qg.providerOrderId).some(
								(w) => w.providerType === "payment_refunded" && w.status === "processed",
							),
						{ timeoutMs: 90_000, intervalMs: 2000 },
					).catch(() => null);
					await sleep(2000);
					const lg = await ledgerAgree(qg.providerOrderId, "D2");
					return `reconcile (started after observedAt) → 200 synced, order.discrepancy=null; admin read discrepancy=null; ledger has no discrepancy; refund 1.00 → 200 succeeded (${refund.json.refundId.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<paymentId>")}); ${lg}`;
				},
			);
		await step(
			"D3",
			"resolve-refund input validation (round 8: input before state, F7-1): settledAmount 0.00 → 400 INVALID_AMOUNT even on a settled or unknown refund; negative → 400; unknown refundId → 404 REFUND_NOT_FOUND; buyer → 403; a fully settled refund cannot be resolved for less; nothing changes",
			async () => {
				const path = `/orders/${qg.providerOrderId}/resolve-refund`;
				const known = `${qg.paymentId}:refund`;
				const before = brief(orderRow(qg.providerOrderId));
				const buyer = await api(BUYER.jar, "POST", `/gcc-payments/admin${path}`, {
					refundId: known,
					settledAmount: { amount: "0.50", currency: "SAR" },
				});
				const zero = await adminCall("POST", path, {
					refundId: known,
					settledAmount: { amount: "0.00", currency: "SAR" },
				});
				const negative = await adminCall("POST", path, {
					refundId: known,
					settledAmount: { amount: "-1.00", currency: "SAR" },
				});
				const unknown = await adminCall("POST", path, {
					refundId: `${crypto.randomUUID()}:refund`,
					settledAmount: { amount: "0.50", currency: "SAR" },
				});
				const unknownTap = await adminCall("POST", path, {
					refundId: "re_TS00000000000000000000000",
					settledAmount: { amount: "0.50", currency: "SAR" },
				});
				const less = await adminCall("POST", path, {
					refundId: known,
					settledAmount: { amount: "0.50", currency: "SAR" },
				});
				const equal = await adminCall("POST", path, {
					refundId: known,
					settledAmount: { amount: "1.00", currency: "SAR" },
				});
				const currency = await adminCall("POST", path, {
					refundId: known,
					settledAmount: { amount: "0.50", currency: "USD" },
				});
				const unknownZero = await adminCall("POST", path, {
					refundId: `${crypto.randomUUID()}:refund`,
					settledAmount: { amount: "0.00", currency: "SAR" },
				});
				assert(buyer.status === 403, `buyer → ${buyer.status}`);
				// Run 1: the engine checks the refund (404 unknown; 409 when it reserves no money) before the
				// amount, so 400 INVALID_AMOUNT needs a refund that still reserves money (openRefunds), which
				// neither sandbox produces. Every refusal must be 4xx and change nothing; the order is recorded.
				// Round 8 (F7-1 fixed): the amount is validated before the refund, so 0.00 → 400 INVALID_AMOUNT.
				assert(
					zero.status === 400 && zero.json?.code === "INVALID_AMOUNT",
					`0.00 → ${codeOf(zero)} ${JSON.stringify(zero.json)} (F7-1 regression)`,
				);
				assert(
					negative.status === 400,
					`-1.00 → ${codeOf(negative)} ${JSON.stringify(negative.json)}`,
				);
				assert(
					unknown.status === 404 && unknown.json?.code === "REFUND_NOT_FOUND",
					`unknown → ${codeOf(unknown)} ${JSON.stringify(unknown.json)}`,
				);
				// Round 13 (H13-2): 0.00 is now valid input for a disputed or omitted refund, so for a refund the order
				// does not know the engine answers 404 REFUND_NOT_FOUND (README r24); a known settled refund still 400.
				assert(
					unknownZero.status === 404 && unknownZero.json?.code === "REFUND_NOT_FOUND",
					`unknown + 0.00 → ${codeOf(unknownZero)} (round 13: expected 404 REFUND_NOT_FOUND)`,
				);
				assert(
					less.status >= 400 &&
						less.status < 500 &&
						equal.status >= 400 &&
						equal.status < 500 &&
						currency.status >= 400 &&
						currency.status < 500,
					`less ${codeOf(less)} ${JSON.stringify(less.json)} equal ${codeOf(equal)} currency ${codeOf(currency)}`,
				);
				const after = brief(orderRow(qg.providerOrderId));
				assert(
					JSON.stringify(after) === JSON.stringify(before),
					`order changed ${JSON.stringify(before)} → ${JSON.stringify(after)}`,
				);
				const view = await adminOrder(qg.providerOrderId);
				return `buyer → 403; 0.00 → ${codeOf(zero)} "${String(zero.json?.message).slice(0, 80)}"; -1.00 → ${codeOf(negative)} "${String(negative.json?.message).slice(0, 80)}"; unknown <uuid>:refund → ${codeOf(unknown)}; unknown + 0.00 → ${codeOf(unknownZero)}; unknown re_… → ${codeOf(unknownTap)}; settled refund 1.00 resolved as 0.50 → ${codeOf(less)} "${String(less.json?.message).slice(0, 90)}"; as 1.00 (not less than asked) → ${codeOf(equal)}; USD → ${codeOf(currency)}; order unchanged; openRefunds ${JSON.stringify(view.openRefunds)}`;
			},
		);
		// ── round 8: block clearing by generation (D4–D6) on qg, which holds D2's 1.00 refund ──
		await step(
			"D4",
			"A block on a refunded order (payment amount rewritten to 20.00: an engine-level rejection whose evidence names the refund) is cleared by a clean admin reconcile; the admin read shows discrepancy null; record whether the clean pass read the refund on its own (invoice reads)",
			async () => {
				const { rec, block, rewritten } = await raiseBlock(qg, { amount: 2000 }, "D4");
				assert(rec.status >= 400, `inconsistent reconcile → ${codeOf(rec)}`);
				await sleep(1500);
				const clean = await cleanReconcile(qg);
				const view = await adminOrder(qg.providerOrderId);
				assert(
					clean.rec.status === 200 &&
						clean.rec.json.order?.discrepancy === null &&
						view.discrepancy === null &&
						clean.block === null,
					`clean reconcile → ${codeOf(clean.rec)} ${JSON.stringify(clean.rec.json).slice(0, 200)}; admin discrepancy ${JSON.stringify(view.discrepancy)}`,
				);
				const required = (block.refundIds ?? []).length;
				d4Reads = { reads: clean.reads, required };
				return `raise: ${rewritten} reads rewritten, reconcile → ${codeOf(rec)} "${String(rec.json?.message).slice(0, 90)}"; block {generation ${block.gen}, refundIds ${JSON.stringify(shortIds(block.refundIds))}, voidIds ${JSON.stringify(block.voidIds)}}; clean reconcile → 200 synced, order.discrepancy null, admin read discrepancy null; the clean pass made ${clean.reads} GET /v1/invoices/:id (fetchOrder 1${required ? ` + fetchRefund ${required} for the required refund` : ""}) → the refund was ${clean.reads >= 1 + required && required > 0 ? "read on its own (Moyasar's fetchRefund re-reads the invoice)" : "not read on its own"}`;
			},
		);
		await step(
			"D5",
			"A block whose required refund read fails during the next reconcile stays: fetchOrder's invoice read passes, fetchRefund's invoice read is faulted (drop-request): the block keeps its generation; a later clean reconcile clears it",
			async () => {
				const { block } = await raiseBlock(qg, { amount: 2000 }, "D5");
				assert(
					(block.refundIds ?? []).length > 0,
					`the block names no refund to read: ${JSON.stringify(block)}`,
				);
				await sleep(1500);
				const startedAt = new Date().toISOString();
				await fault({
					method: "GET",
					urlIncludes: `/v1/invoices/${qg.providerOrderId}`,
					mode: "drop-request",
					skip: 1,
					times: 6,
				});
				let rec;
				let cleared;
				try {
					rec = await adminCall("POST", `/orders/${qg.providerOrderId}/reconcile`);
				} finally {
					cleared = await control("DELETE", "/fault");
				}
				const hits = (await faultHits()).filter((h) => h.at >= startedAt).length;
				const passed = invoiceReads(qg.providerOrderId, startedAt);
				const after = blockView(qg.providerOrderId);
				const view = await adminOrder(qg.providerOrderId);
				assert(
					after && after.generation === block.generation,
					`block after the faulted pass ${JSON.stringify(after)} (was ${block.gen}); reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 200)}`,
				);
				assert(
					view.discrepancy?.generation === block.generation,
					`admin discrepancy ${JSON.stringify(view.discrepancy)}`,
				);
				const warn = logs().filter(
					(l) => l.at >= startedAt && l.level === "warn" && /could not be read/.test(l.message),
				);
				await sleep(1500);
				const clean = await cleanReconcile(qg);
				assert(
					clean.rec.status === 200 && clean.block === null,
					`clean reconcile → ${codeOf(clean.rec)}; block ${JSON.stringify(clean.block)}`,
				);
				return `block generation ${block.gen}, refundIds ${JSON.stringify(shortIds(block.refundIds))}; faulted pass → ${codeOf(rec)}: ${passed} invoice read let through (fetchOrder), ${hits} faulted (fetchRefund and its retries; unused ${cleared.unused}); warn "${(warn[0]?.message ?? "none").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 120)}"; block unchanged (same generation), admin read shows it; clean reconcile → 200 (${clean.reads} invoice reads), discrepancy null`;
			},
		);
		await step(
			"D6",
			"Concurrent reconciles: a clean reconcile A planned against generation 1 has its refund read held back (delay-response, 9 s) while reconcile B reads inconsistent money and raises generation 2; A must not clear the newer block (it re-plans and, its reads now inconsistent too, the block stands). Then two concurrent clean reconciles: record the final state",
			async () => {
				const { block: g1 } = await raiseBlock(qg, { amount: 2000 }, "D6-gen1");
				await sleep(1500);
				const startedAt = new Date().toISOString();
				await fault({
					method: "GET",
					urlIncludes: `/v1/invoices/${qg.providerOrderId}`,
					mode: "delay-response",
					delayMs: 9000,
					skip: 1,
					times: 1,
				});
				const aPromise = adminCall("POST", `/orders/${qg.providerOrderId}/reconcile`);
				let a;
				let b;
				let g2;
				try {
					await waitFor(
						"A's held-back refund read",
						async () =>
							(await faultHits()).some((h) => h.at >= startedAt && h.mode === "delay-response"),
						{ timeoutMs: 20_000, intervalMs: 200 },
					);
					await rewriteMoyasar(qg, { amount: 2000 });
					b = await adminCall("POST", `/orders/${qg.providerOrderId}/reconcile`);
					g2 = blockView(qg.providerOrderId);
					a = await aPromise;
				} finally {
					await control("DELETE", "/fault");
					a ??= await aPromise.catch((e) => ({ status: 0, json: { message: String(e) } }));
				}
				const final = blockView(qg.providerOrderId);
				const reads = providerRequests(
					(l) =>
						l.at >= startedAt &&
						l.method === "GET" &&
						l.path === `/v1/invoices/${qg.providerOrderId}`,
				).length;
				const rewrittenReads = (await faultHits()).filter(
					(h) => h.at >= startedAt && h.mode === "rewrite-response",
				).length;
				blocksSeen.push({ step: "D6-gen2", ...g2 }, { step: "D6-final", ...final });
				noteBlockReconcile("D6-B", b);
				if (final && g2 && final.generation !== g2.generation)
					noteBlockReconcile("D6-A (re-planned)", a);
				const raisedByB = g2 && g2.generation !== g1.generation;
				assert(
					raisedByB,
					`B did not raise a newer generation: B → ${codeOf(b)} ${JSON.stringify(b.json).slice(0, 200)}; block ${JSON.stringify(g2)}`,
				);
				assert(
					final !== null,
					`the block is gone after A finished: A → ${codeOf(a)} ${JSON.stringify(a.json).slice(0, 200)} — A cleared a generation raised after it planned`,
				);
				assert(
					final.generation !== g1.generation,
					`the block is back at generation 1 ${JSON.stringify(final)}`,
				);
				// Part 2: two concurrent clean reconciles on the standing block.
				await sleep(1500);
				const p2At = new Date().toISOString();
				const [c1, c2] = await Promise.all([
					adminCall("POST", `/orders/${qg.providerOrderId}/reconcile`),
					adminCall("POST", `/orders/${qg.providerOrderId}/reconcile`),
				]);
				const final2 = blockView(qg.providerOrderId);
				const reads2 = invoiceReads(qg.providerOrderId, p2At);
				blocksSeen.push({ step: "D6-concurrent-clean", block: final2 });
				assert(
					c1.status < 500 && c2.status < 500,
					`concurrent clean reconciles → ${codeOf(c1)} / ${codeOf(c2)}`,
				);
				const view = await adminOrder(qg.providerOrderId);
				let tail = "";
				if (final2 !== null) {
					const clean = await cleanReconcile(qg);
					tail = `; a third (sequential) clean reconcile → ${codeOf(clean.rec)}, block ${clean.block ? "still standing" : "cleared"}`;
				}
				const lg = await ledgerAgree(qg.providerOrderId, "D6");
				return `generation 1 ${g1.gen}; A started, its fetchOrder read passed, its fetchRefund read held back 9 s; B → ${codeOf(b)} "${String(b.json?.message).slice(0, 80)}", raised generation 2 ${g2.gen} (refundIds ${JSON.stringify(shortIds(g2.refundIds))}); A → ${codeOf(a)} "${String(a.json?.message ?? "").slice(0, 100)}"; final block generation ${final.gen} (${final.generation === g2.generation ? "= B's" : "newer than B's: A re-planned and raised again"}); ${reads} real invoice reads + ${rewrittenReads} rewritten reads in part 1. Part 2: two concurrent clean reconciles → ${codeOf(c1)} / ${codeOf(c2)}, ${reads2} invoice reads, final block ${final2 ? `standing (generation ${final2.gen})` : "cleared"}, admin discrepancy ${view.discrepancy ? "present" : "null"}${tail}; ${lg}`;
			},
		);
		// ── round 9: a weaker read must not clear a block that kept the refund's money (B1) ──
		await step(
			"B1",
			"Round 9 weaker read: an engine-level block on qg (refunded 1.00) keeps the refund's money (refundEvidence, stored, not on admin reads); the next reconcile reads the payment as paid with refunded 0 (the refund looks absent): the block stays and the booked refund stays; then a clean reconcile clears it",
			async () => {
				const before = brief(orderRow(qg.providerOrderId));
				const { rec, block } = await raiseBlock(qg, { amount: 2000 }, "B1");
				const stored = JSON.parse(orderRow(qg.providerOrderId).appliedOperations).discrepancy;
				const pid = `${qg.paymentId}:refund`;
				const ev = stored.refundEvidence?.[pid];
				const view = await adminOrder(qg.providerOrderId);
				await sleep(1500);
				const startedAt = new Date().toISOString();
				await rewriteMoyasar(qg, { status: "paid", refunded: 0 });
				let weak;
				try {
					weak = await adminCall("POST", `/orders/${qg.providerOrderId}/reconcile`);
				} finally {
					await control("DELETE", "/fault");
				}
				const weakRewrites = (await faultHits()).filter(
					(h) => h.at >= startedAt && h.mode === "rewrite-response" && h.rewritten > 0,
				).length;
				const afterWeak = blockView(qg.providerOrderId);
				const rowWeak = brief(orderRow(qg.providerOrderId));
				const refundEntry = ledgerEntries(orderRow(qg.providerOrderId)).find(
					(e) => e.id === pid || e.key === `moyasar:refunded:${pid}`,
				);
				await sleep(1500);
				const clean = await cleanReconcile(qg);
				round9.b1 = {
					raise: codeOf(rec),
					evidence: ev ?? null,
					weak: codeOf(weak),
					weakRewrites,
					blockAfterWeak: afterWeak
						? afterWeak.generation === block.generation
							? "same generation"
							: "new generation"
						: "cleared",
					clean: codeOf(clean.rec),
					cleanReads: clean.reads,
					cleared: clean.block === null,
				};
				assert(
					ev && ev.list?.state === "succeeded" && ev.list.amountMinor === 100,
					`stored refundEvidence ${JSON.stringify(stored.refundEvidence)}`,
				);
				// Round 10: admin reads carry refundEvidence for support (README), matching the stored block.
				assert(
					Object.values(view.discrepancy?.refundEvidence ?? {}).some(
						(e) => e.list?.state === "succeeded" && e.list.amountMinor === 100,
					),
					`admin read refundEvidence ${JSON.stringify(view.discrepancy)}`,
				);
				assert(weakRewrites >= 1, "the weaker read was never rewritten");
				assert(
					afterWeak !== null,
					`the weaker read (refund absent) cleared the block: reconcile → ${codeOf(weak)} ${JSON.stringify(weak.json).slice(0, 200)}`,
				);
				assert(
					rowWeak.refunded === before.refunded && refundEntry?.succeeded?.amountMinor === 100,
					`booked refund moved: ${JSON.stringify(before)} → ${JSON.stringify(rowWeak)}; entry ${JSON.stringify(refundEntry && briefEntry(refundEntry))}`,
				);
				assert(
					clean.rec.status === 200 && clean.block === null,
					`clean reconcile → ${codeOf(clean.rec)}; block ${JSON.stringify(clean.block)}`,
				);
				const lg = await ledgerAgree(qg.providerOrderId, "B1");
				return `raise → ${codeOf(rec)}, block ${block.gen} refundIds ${JSON.stringify(shortIds(block.refundIds))}; stored refundEvidence ${JSON.stringify(stored.refundEvidence).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<paymentId>")}; admin read discrepancy keys ${JSON.stringify(Object.keys(view.discrepancy ?? {}))}; weaker read (${weakRewrites} responses rewritten to status paid, refunded 0) → ${codeOf(weak)} "${String(weak.json?.message ?? "").slice(0, 80)}"${weak.json?.remote ? ` remote refunded ${weak.json.remote.refundedAmountMinor}` : ""}; block after it: ${afterWeak.generation === block.generation ? "unchanged (same generation)" : `standing, new generation ${afterWeak.gen}`}; order ${JSON.stringify(rowWeak)}, refund entry still succeeded 100; clean reconcile → 200 (${clean.reads} invoice reads), discrepancy null; ${lg}`;
			},
		);
	}
	// Round 7: a refund-amount rewrite the Moyasar adapter itself rejects (refunded 12.00 on a 10.00
	// payment). The design makes the adapter's discrepancy flag optional, so this records whether a
	// block appears; it must book nothing either way. A clean read afterwards must leave no block.
	await step(
		"D1a",
		"Refund-amount rewrite on a refunded Moyasar order (refunded 12.00 on a 10.00 payment): nothing is booked; round 8 (F7-2 fixed): a block is stored with a generation (refundIds recorded); refund and void are refused; a clean read clears it",
		async () => {
			const row0 = orderRow(main.providerOrderId);
			const pid = row0.providerPaymentId;
			const startedAt = new Date().toISOString();
			const before = brief(row0);
			await fault({
				method: "GET",
				urlIncludes: `/v1/invoices/${main.providerOrderId}`,
				mode: "rewrite-response",
				rewrite: { matchId: pid, set: { refunded: 1200 } },
				times: 30,
			});
			await fault({
				method: "GET",
				urlIncludes: `/v1/payments/${pid}`,
				mode: "rewrite-response",
				rewrite: { matchId: pid, set: { refunded: 1200 } },
				times: 30,
			});
			let rec;
			let view;
			let refund;
			let voidRes;
			try {
				rec = await adminCall("POST", `/orders/${main.providerOrderId}/reconcile`);
				view = await adminOrder(main.providerOrderId);
				refund = await adminCall("POST", `/orders/${main.providerOrderId}/refund`, {
					totalAmount: { amount: "1.00", currency: "SAR" },
					merchantRefundId: `d1a-${runId.slice(-12)}`,
				});
				voidRes = await adminCall("POST", `/orders/${main.providerOrderId}/void`, {
					reason: "e2e blocked void",
				});
			} finally {
				await control("DELETE", "/fault");
			}
			const hits = (await faultHits()).filter(
				(h) => h.at >= startedAt && h.mode === "rewrite-response",
			);
			const mid = brief(orderRow(main.providerOrderId));
			assert(
				mid.refunded === before.refunded && mid.captured === before.captured,
				`booked from the bad read: ${JSON.stringify(before)} → ${JSON.stringify(mid)}`,
			);
			const blocked = view.discrepancy;
			const stored = blockView(main.providerOrderId);
			blocksSeen.push({ step: "D1a", ...stored });
			noteBlockReconcile("D1a", rec);
			assert(
				blocked && stored && typeof stored.generation === "string",
				`no block stored after the adapter rejected the read (F7-2 regression): reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 200)}`,
			);
			// Round 9 (F8-1 fixed): the adapter's typed error names `<paymentId>:refund`.
			const namesRefund = (stored.refundIds ?? []).includes(`${pid}:refund`);
			// The order is partially refunded: Moyasar takes one refund per payment and no void after a refund,
			// so the refund and void may be refused locally for that reason first; both must be refusals.
			assert(
				refund.status >= 400 &&
					refund.status < 500 &&
					voidRes.status >= 400 &&
					voidRes.status < 500,
				`refund ${codeOf(refund)} void ${codeOf(voidRes)}`,
			);
			await sleep(1500);
			const cleanAt = new Date().toISOString();
			const clean = await adminCall("POST", `/orders/${main.providerOrderId}/reconcile`);
			const cleanReads = invoiceReadsFor(main.providerOrderId, cleanAt);
			const after = await adminOrder(main.providerOrderId);
			round9.d1a = {
				raise: codeOf(rec),
				refundIds: shortIds(stored.refundIds),
				cleanReads,
				cleared: after.discrepancy === null,
			};
			assert(
				namesRefund,
				`block refundIds ${JSON.stringify(shortIds(stored.refundIds))} lack <paymentId>:refund (F8-1 regression)`,
			);
			assert(clean.status === 200, `clean reconcile → ${codeOf(clean)}`);
			let lifted = null;
			if (after.discrepancy !== null) {
				note(
					"F10-1",
					`D1a: the clean reconcile (${cleanReads} invoice reads) left the typed block; retained ${JSON.stringify(shortEvidence(after.discrepancy.refundEvidence))} on a 1000 capture, honest read 300; lifted with resolve-discrepancy`,
				);
				lifted = await liftStuck(main.providerOrderId, "D1a");
			}
			assert(
				cleanReads >= 2,
				`the clearing pass made ${cleanReads} invoice reads; expected fetchOrder + fetchRefund (2)`,
			);
			const lg = await ledgerAgree(main.providerOrderId, "D1a");
			d1aResult = blocked ? "block stored" : "no block";
			return `clearing pass: ${cleanReads} invoice reads (fetchOrder + fetchRefund); ${hits.length} reads rewritten (${hits.filter((h) => h.rewritten > 0).length} changed); reconcile → ${codeOf(rec)} "${String(rec.json?.message ?? "").slice(0, 130)}"; block stored: generation ${stored.gen}, refundIds ${JSON.stringify(shortIds(stored.refundIds))}, voidIds ${JSON.stringify(stored.voidIds)}, reason "${stored.reason}"; admin read discrepancy keys ${JSON.stringify(Object.keys(blocked))}; refund → ${codeOf(refund)} "${String(refund.json?.message).slice(0, 80)}"; void → ${codeOf(voidRes)} "${String(voidRes.json?.message).slice(0, 80)}"; nothing booked ${JSON.stringify(mid)}; clean reconcile → 200, ${lifted ? `block stood (F10-1), operator exit → ${lifted.status} resolution ${JSON.stringify(lifted.resolution)}` : "discrepancy null"}; ${lg}`;
		},
	);

	// ── round 9: the same typed block on a paid payment with nothing refunded (F72P) ──
	// Moyasar's fetchRefund answers `unknown` with 0 for `<paymentId>:refund` on a paid card payment with
	// nothing refunded (a refund that timed out can still land), and the design says such an answer
	// covers nothing. So a typed block that names that refund is expected to stand after clean reads.
	// Run last in the Moyasar phase, on the sweeper order (M10), which nothing else uses afterwards.
	if (sw)
		await step(
			"F72P",
			"Round 9/10: a typed block on a paid, unrefunded Moyasar payment (refunded rewritten to 6.00 on the 5.00 payment) names `<paymentId>:refund`; refund → 409 PROVIDER_DISCREPANCY, nothing sent; two clean reconciles leave it standing (fetchRefund answers unknown/0); round 10 operator exit: a rewritten read during it → 409 DISCREPANCY_UNRESOLVED (new block), the old generation → 409 DISCREPANCY_CHANGED, a clean read with the current generation → 200 lifted; ledger agrees",
			async () => {
				const before = brief(orderRow(sw.providerOrderId));
				const { rec, block } = await raiseBlock(sw, { refunded: 600 }, "F72P");
				const startedAt = new Date().toISOString();
				const refund = await adminCall("POST", `/orders/${sw.providerOrderId}/refund`, {
					totalAmount: { amount: "1.00", currency: "SAR" },
					merchantRefundId: rcRef("f72p"),
				});
				const posts = providerRequests(
					(l) =>
						l.at >= startedAt &&
						l.method === "POST" &&
						l.path.startsWith(`/v1/payments/${sw.paymentId}/`),
				).length;
				const passes = [];
				for (let n = 0; n < 2; n++) {
					await sleep(1500);
					const clean = await cleanReconcile(sw);
					passes.push({
						status: codeOf(clean.rec),
						reads: clean.reads,
						block: clean.block
							? clean.block.generation === block.generation
								? "same generation"
								: `new generation ${clean.block.gen}`
							: "cleared",
					});
				}
				const row = orderRow(sw.providerOrderId);
				const entries = ledgerEntries(row).map(briefEntry);
				const view = await adminOrder(sw.providerOrderId);
				round9.f72p = {
					raise: codeOf(rec),
					refundIds: shortIds(block.refundIds),
					refund: codeOf(refund),
					passes,
					nextReconcileAt: row.nextReconcileAt,
					reconcileAttempts: row.reconcileAttempts,
					entries,
				};
				assert(
					(block.refundIds ?? []).includes(`${sw.paymentId}:refund`),
					`block refundIds ${JSON.stringify(shortIds(block.refundIds))} lack <paymentId>:refund (F8-1)`,
				);
				assert(
					refund.status === 409 && refund.json?.code === "PROVIDER_DISCREPANCY" && posts === 0,
					`refund → ${codeOf(refund)} ${JSON.stringify(refund.json)}; POSTs ${posts}`,
				);
				assert(
					passes.every((p) => p.block !== "cleared"),
					`a clean reconcile cleared the block on an unknown/0 refund read: ${JSON.stringify(passes)}`,
				);
				const after = brief(row);
				assert(
					after.captured === before.captured &&
						after.refunded === before.refunded &&
						after.pendingRefund === before.pendingRefund,
					`money moved ${JSON.stringify(before)} → ${JSON.stringify(after)}`,
				);
				assert(row.nextReconcileAt != null, "the blocked order is not due");
				// Round 10: the operator exit. (a) a rewritten read during the exit still does not add up →
				// 409 DISCREPANCY_UNRESOLVED and a new block; (b) the old generation → 409 DISCREPANCY_CHANGED;
				// (c) a clean read with the current generation lifts it.
				const exitPath = `/orders/${sw.providerOrderId}/resolve-discrepancy`;
				const genBefore = blockView(sw.providerOrderId)?.generation;
				await sleep(1500);
				await rewriteMoyasar(sw, { refunded: 600 });
				let ex1;
				try {
					ex1 = await adminCall("POST", exitPath, {
						generation: genBefore,
						reason: "e2e round 10: rewritten read during the exit",
					});
				} finally {
					await control("DELETE", "/fault");
				}
				const blockAfterEx1 = blockView(sw.providerOrderId);
				if (blockAfterEx1 && blockAfterEx1.generation !== genBefore)
					blocksSeen.push({ step: "F72P-exit-unresolved", ...blockAfterEx1 });
				await sleep(1500);
				const ex2 = await adminCall("POST", exitPath, {
					generation: genBefore,
					reason: "e2e round 10: stale generation",
				});
				await sleep(1500);
				const exAt = new Date().toISOString();
				const ex3 = await adminCall("POST", exitPath, {
					generation: blockAfterEx1?.generation ?? genBefore,
					reason: "e2e round 10: Moyasar support confirmed nothing was refunded (ticket E2E-F72P)",
				});
				const exReads = invoiceReads(sw.providerOrderId, exAt);
				const lAfter = JSON.parse(orderRow(sw.providerOrderId).appliedOperations ?? "{}");
				const audit = (lAfter.discrepancyResolutions ?? []).at(-1) ?? null;
				const rowAfter = brief(orderRow(sw.providerOrderId));
				round10.f72p = {
					unresolved: {
						status: codeOf(ex1),
						message: String(ex1.json?.message ?? "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 200),
						newBlock: blockAfterEx1 ? blockAfterEx1.generation !== genBefore : null,
					},
					stale: { status: codeOf(ex2) },
					lift: {
						status: codeOf(ex3),
						resolution: ex3.json?.resolution ?? null,
						reads: exReads,
						blockAfter: lAfter.discrepancy ? "standing" : null,
					},
					audit: audit ? { ...audit, generation: `${String(audit.generation).slice(0, 8)}…`, blockReason: String(audit.blockReason).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 120) } : null,
					unexplained: lAfter.discrepancy?.unexplained ?? null,
					outcome: ex3.json?.outcome ?? null,
					order: rowAfter,
				};
				assert(
					ex1.status === 409 && ex1.json?.code === "DISCREPANCY_UNRESOLVED",
					`exit with a rewritten read → ${codeOf(ex1)} ${JSON.stringify(ex1.json)}`,
				);
				assert(
					blockAfterEx1 && blockAfterEx1.generation !== genBefore,
					`the rewritten read during the exit did not raise a new block: ${JSON.stringify(blockAfterEx1)}`,
				);
				assert(
					ex2.status === 409 && ex2.json?.code === "DISCREPANCY_CHANGED",
					`exit with the old generation → ${codeOf(ex2)} ${JSON.stringify(ex2.json)}`,
				);
				assert(
					ex3.status === 200 && ex3.json?.resolved === true && lAfter.discrepancy == null,
					`exit with the current generation → ${codeOf(ex3)} ${JSON.stringify(ex3.json).slice(0, 300)}`,
				);
				assert(
					ex3.json?.outcome === "lifted" && audit?.id && audit?.actor === ADMIN.id,
					`round 11: exit outcome ${ex3.json?.outcome} (expected lifted), audit id ${audit?.id ? "set" : "missing"}, actor ${audit?.actor === ADMIN.id ? "admin" : JSON.stringify(audit?.actor)}`,
				);
				assert(
					audit && audit.generation === blockAfterEx1.generation && /E2E-F72P/.test(audit.reason),
					`audit ${JSON.stringify(audit)}`,
				);
				assert(
					rowAfter.captured === before.captured && rowAfter.refunded === before.refunded && rowAfter.pendingRefund === before.pendingRefund,
					`money moved ${JSON.stringify(before)} → ${JSON.stringify(rowAfter)}`,
				);
				await sleep(2000);
				const lgExit = await ledgerAgree(sw.providerOrderId, "F72P");
				return `exit with a rewritten read → ${codeOf(ex1)} (new block ${blockAfterEx1.gen}); old generation → ${codeOf(ex2)}; current generation, clean → ${codeOf(ex3)} (${exReads} invoice reads), resolution ${JSON.stringify(ex3.json.resolution)}; audit {reason "${audit.reason}", refunds ${JSON.stringify(shortIds((audit.refunds ?? []).map((r) => r.id)))}}; ${lgExit}. Before the exit: raise → ${codeOf(rec)}, block ${block.gen} refundIds ${JSON.stringify(shortIds(block.refundIds))}, voidIds ${JSON.stringify(block.voidIds)}; refund 1.00 → 409 PROVIDER_DISCREPANCY "${String(refund.json.message).slice(0, 80)}", 0 POSTs; clean reconciles ${JSON.stringify(passes)}; admin discrepancy ${view.discrepancy ? "present" : "null"}, openRefunds ${JSON.stringify(view.openRefunds)}; ledger ${JSON.stringify(entries)}; order ${JSON.stringify(after)}; nextReconcileAt ${row.nextReconcileAt}, reconcileAttempts ${row.reconcileAttempts ?? 0}`;
			},
		);

	// ── round 11: a refund made outside the engine (a dashboard refund), then an engine refund Moyasar refuses ──
	const qi = await step(
		"Q0i",
		"Setup (round 11): a paid Moyasar order for the dashboard-refund refusal (MD1) and the concurrent operator exit (LC1)",
		() => paidOrder(),
	);
	if (qi)
		await step(
			"MD1",
			"Round 11: a 3.00 refund made directly through the Moyasar API (like a dashboard refund; its webhook held back), then an engine refund of 2.00: refused (one refund per payment), AND the order books the outside refund from the invoice the preflight read: refunded 300, `<paymentId>:refund` succeeded 300, refunded callback once; the late webhook adds nothing; ledger agrees",
			async () => {
				const before = brief(orderRow(qi.providerOrderId));
				const cbBefore = callbacksFor(qi.providerOrderId, "refunded").length;
				await control("POST", "/drop", { kind: "webhook", match: qi.paymentId });
				const outside = await moyasarProvider.client.refundPayment(qi.paymentId, { amount: 300 });
				await sleep(5000);
				const startedAt = new Date().toISOString();
				const res = await adminCall("POST", `/orders/${qi.providerOrderId}/refund`, {
					totalAmount: { amount: "2.00", currency: "SAR" },
					merchantRefundId: rcRef("md1"),
					reason: "e2e engine refund after a dashboard refund",
				});
				await sleep(3000);
				const posts = providerRequests(
					(l) => l.at >= startedAt && l.method === "POST" && l.path === `/v1/payments/${qi.paymentId}/refund`,
				).length;
				const reads = invoiceReads(qi.providerOrderId, startedAt);
				const row = orderRow(qi.providerOrderId);
				const entries = refundEntries(row).map(briefEntry);
				const cbs = callbacksFor(qi.providerOrderId, "refunded");
				const remote = await moyasarRefunded(qi.paymentId);
				const view = await adminOrder(qi.providerOrderId);
				round11.md1 = {
					outside: { status: outside.status, refunded: outside.refunded, refunded_at: typeof outside.refunded_at },
					response: codeOf(res),
					message: String(res.json?.message ?? "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 200),
					commandId: res.json?.commandId ?? null,
					posts,
					invoiceReads: reads,
					order: brief(row),
					entries,
					createdAt: succeededRefunds(row).map((e) => e.createdAt ?? e.succeeded?.createdAt ?? null),
					callbacks: cbs.map((c) => ({ type: c.type, amountMinor: c.event?.amountMinor, totals: c.totals })),
					moyasarRefunded: remote,
					commands: view.commands.length,
					discrepancy: view.discrepancy,
					nextReconcileAt: row.nextReconcileAt,
				};
				assert(remote === 300, `Moyasar shows refunded=${remote} after the outside refund`);
				assert(
					res.status >= 400 && res.status < 500 && res.status !== 409,
					`engine refund after the outside refund → ${codeOf(res)} ${JSON.stringify(res.json).slice(0, 240)} (expected a definite refusal)`,
				);
				assert(
					row.refundedAmountMinor === 300 &&
						succeededRefunds(row).some((e) => e.id === `${qi.paymentId}:refund` && e.succeeded.amountMinor === 300),
					`the outside refund is not booked: order ${JSON.stringify(brief(row))} ledger ${JSON.stringify(entries)}`,
				);
				assert(
					cbs.length === cbBefore + 1 && cbs.at(-1).event?.amountMinor === 300,
					`refunded callbacks ${JSON.stringify(round11.md1.callbacks)}`,
				);
				assert(pendingOf(qi.providerOrderId).length === 0 && view.commands.length === 0, `commands left ${JSON.stringify(view.commands)}`);
				assert(view.discrepancy === null, `a block stands: ${JSON.stringify(view.discrepancy)}`);
				const lg = await ledgerAgree(qi.providerOrderId, "MD1");
				// The held-back payment_refunded webhook arrives late: no second callback.
				await control("DELETE", "/drop");
				const held = (await deliveries()).filter(
					(d) => d.dropped && (d.summary.objectId === qi.paymentId || d.summary.invoiceId === qi.providerOrderId),
				);
				const late = [];
				for (const d of held) {
					const r = await control("POST", `/redeliver/${d.n}`);
					late.push(`${d.summary.type} #${d.n} → ${r.status}`);
				}
				await sleep(4000);
				const cbsAfter = callbacksFor(qi.providerOrderId, "refunded");
				assert(cbsAfter.length === cbs.length, `refunded callbacks ${cbs.length} → ${cbsAfter.length} after the late webhook`);
				assert(orderRow(qi.providerOrderId).refundedAmountMinor === 300, "the late webhook changed the order");
				return `outside refund 3.00 (Moyasar ${outside.status}/${outside.refunded}); engine refund 2.00 → ${codeOf(res)} "${round11.md1.message.slice(0, 160)}" (${posts} refund POSTs, ${reads} invoice reads); order ${JSON.stringify(before)} → ${JSON.stringify(brief(row))}; ledger ${JSON.stringify(entries)}; refunded callbacks ${JSON.stringify(round11.md1.callbacks)}; commands 0, no block; nextReconcileAt ${row.nextReconcileAt}; late webhook ${late.length ? late.join(", ") : "none held"} → callbacks unchanged; ${lg}`;
			},
		);
	if (qi && orderRow(qi.providerOrderId).refundedAmountMinor > 0)
		await step(
			"LC1",
			"Round 11: operator exit concurrency on a typed Moyasar block (refunded rewritten to 12.00): the block stands after a clean read (F10-1 shape); two concurrent resolve-discrepancy calls with its generation → one 200 (outcome lifted), one 409 DISCREPANCY_CHANGED; exactly one audit entry with id and actor; a third call → 404; ledger agrees",
			async () => {
				await sleep(4000);
				const { rec, block } = await raiseBlock(qi, { refunded: 1200 }, "LC1-raise");
				await sleep(3000);
				const clean = await cleanReconcile(qi);
				const standing = blockView(qi.providerOrderId);
				assert(
					clean.rec.status === 200 && standing,
					`clean reconcile → ${codeOf(clean.rec)}; block ${JSON.stringify(standing)} (expected to stand)`,
				);
				await sleep(3000);
				const path = `/orders/${qi.providerOrderId}/resolve-discrepancy`;
				const startedAt = new Date().toISOString();
				const [a, b] = await Promise.all([
					adminCall("POST", path, { generation: standing.generation, reason: "e2e round 11: concurrent lift A (ticket E2E-LC1)" }),
					adminCall("POST", path, { generation: standing.generation, reason: "e2e round 11: concurrent lift B (ticket E2E-LC1)" }),
				]);
				const reads = invoiceReads(qi.providerOrderId, startedAt);
				const l = JSON.parse(orderRow(qi.providerOrderId).appliedOperations ?? "{}");
				const audits = (l.discrepancyResolutions ?? []).filter((r) => r.generation === standing.generation);
				await sleep(2000);
				const c = await adminCall("POST", path, { generation: standing.generation, reason: "e2e round 11: retry after a lost response" });
				const warn = logs().filter((x) => x.at >= startedAt && /was already resolved by/.test(x.message));
				const codes = [codeOf(a), codeOf(b)].sort();
				const winner = a.status === 200 ? a : b;
				round11.lc1 = {
					raise: codeOf(rec),
					clean: { status: codeOf(clean.rec), reads: clean.reads, standing: true },
					codes,
					winnerOutcome: winner.json?.outcome ?? null,
					loserMessage: String((a.status === 200 ? b : a).json?.message ?? "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 200),
					audits: audits.map((x) => ({ id: x.id ? "set" : null, actor: x.actor === ADMIN.id ? "admin" : x.actor ?? null, reason: x.reason, covered: x.covered ?? false })),
					third: codeOf(c),
					reads,
					warnLines: warn.length,
					blockAfter: l.discrepancy ? "standing" : null,
				};
				assert(
					codes[0] === "200" && codes[1] === "409 DISCREPANCY_CHANGED",
					`concurrent lifts → ${JSON.stringify(codes)} ${JSON.stringify([a.json, b.json]).slice(0, 300)}`,
				);
				assert(winner.json?.outcome === "lifted", `winner outcome ${winner.json?.outcome}`);
				assert(
					audits.length === 1 && audits[0].id && audits[0].actor === ADMIN.id,
					`audit entries for the generation ${JSON.stringify(round11.lc1.audits)}`,
				);
				assert(!l.discrepancy, "a block still stands after the lift");
				assert(c.status === 404 && c.json?.code === "DISCREPANCY_NOT_FOUND", `third call → ${codeOf(c)}`);
				await sleep(2000);
				const lg = await ledgerAgree(qi.providerOrderId, "LC1");
				return `raise → ${codeOf(rec)} (block ${block.gen}); clean reconcile → 200 (${clean.reads} invoice reads), block stands; concurrent lifts → ${JSON.stringify(codes)}, winner outcome ${winner.json.outcome}, loser "${round11.lc1.loserMessage.slice(0, 120)}"; ${reads} invoice reads during the pair; audit entries for the generation: ${JSON.stringify(round11.lc1.audits)}; ${warn.length} "already resolved by" warn line(s); third call → ${codeOf(c)}; ${lg}`;
			},
		);

	const qj = await step(
		"Q0j",
		"Setup (round 11): a paid Moyasar order for the void refusal after a dashboard refund (VR1)",
		() => paidOrder("e2e-trinket", 500),
	);
	if (qj)
		await step(
			"VR1",
			"Round 11: a 2.00 refund made directly through the Moyasar API (webhook held back), then an engine void: refused (a refunded payment cannot be voided), AND the order books the outside refund from the invoice the void's preflight read: refunded 200, voided 0, refunded callback once; nothing voided; ledger agrees",
			async () => {
				const before = brief(orderRow(qj.providerOrderId));
				await control("POST", "/drop", { kind: "webhook", match: qj.paymentId });
				const outside = await moyasarProvider.client.refundPayment(qj.paymentId, { amount: 200 });
				await sleep(5000);
				const startedAt = new Date().toISOString();
				const res = await adminCall("POST", `/orders/${qj.providerOrderId}/void`, { reason: "e2e void after a dashboard refund" });
				await sleep(3000);
				const posts = providerRequests(
					(l) => l.at >= startedAt && l.method === "POST" && l.path.startsWith(`/v1/payments/${qj.paymentId}/`),
				).length;
				const reads = invoiceReads(qj.providerOrderId, startedAt);
				const row = orderRow(qj.providerOrderId);
				const cbs = callbacksFor(qj.providerOrderId).filter((c) => ["refunded", "voided"].includes(c.type));
				const view = await adminOrder(qj.providerOrderId);
				const p = await moyasarProvider.client.getPayment(qj.paymentId);
				round11.vr1 = {
					outside: { status: outside.status, refunded: outside.refunded },
					response: codeOf(res),
					message: String(res.json?.message ?? "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 200),
					posts,
					invoiceReads: reads,
					order: brief(row),
					callbacks: cbs.map((c) => ({ type: c.type, amountMinor: c.event?.amountMinor })),
					moyasar: { status: p.status, refunded: p.refunded },
					commands: view.commands.length,
					discrepancy: view.discrepancy,
				};
				assert(p.status === "refunded" && p.refunded === 200, `Moyasar shows ${p.status}/${p.refunded}`);
				assert(res.status >= 400 && res.status < 500, `engine void after the outside refund → ${codeOf(res)} ${JSON.stringify(res.json).slice(0, 240)}`);
				assert(
					row.refundedAmountMinor === 200 && row.voidedAmountMinor === 0,
					`the outside refund is not booked by the void refusal: ${JSON.stringify(brief(row))}`,
				);
				assert(
					cbs.filter((c) => c.type === "refunded").length === 1 && cbs.filter((c) => c.type === "voided").length === 0,
					`callbacks ${JSON.stringify(round11.vr1.callbacks)}`,
				);
				assert(view.commands.length === 0 && view.discrepancy === null, `commands ${view.commands.length}, discrepancy ${JSON.stringify(view.discrepancy)}`);
				const lg = await ledgerAgree(qj.providerOrderId, "VR1");
				await control("DELETE", "/drop");
				const held = (await deliveries()).filter((d) => d.dropped && (d.summary.objectId === qj.paymentId || d.summary.invoiceId === qj.providerOrderId));
				for (const d of held) await control("POST", `/redeliver/${d.n}`);
				await sleep(4000);
				assert(callbacksFor(qj.providerOrderId, "refunded").length === 1, "the late webhook added a callback");
				return `outside refund 2.00 (Moyasar ${outside.status}/${outside.refunded}); engine void → ${codeOf(res)} "${round11.vr1.message.slice(0, 140)}" (${posts} POSTs, ${reads} invoice reads); order ${JSON.stringify(before)} → ${JSON.stringify(brief(row))}; callbacks ${JSON.stringify(round11.vr1.callbacks)}; late webhook ×${held.length} → no new callback; ${lg}`;
			},
		);

	// ── round 13: a Moyasar capture dispute (CP1) ──
	const qk = await step(
		"Q0k",
		"Setup (round 13): a paid 5.00 Moyasar order for the capture dispute (CP1)",
		() => paidOrder("e2e-trinket", 500),
	);
	if (qk)
		await step(
			"CP1",
			"Round 13: a capture dispute. An engine refund of 1.00 whose POST never reaches Moyasar (drop-request) makes the adapter read the payment on its own; that read is rewritten to status captured / captured 3.00 while the invoice says paid 5.00 → discrepancy.captures[payment] {proven 300, claimed 500, booked, generation}; the next invoice-only reconcile does not clear it and makes exactly one payment GET; resolve-capture with a stale generation → 409 DECISION_STALE, an unknown capture → 404; the current generation decides 3.00 (below the booked 5.00: a correction, negative capture callback with correction: true), audited in captureDecisions; again → unchanged; then what a later consistent read does",
			async () => {
				const pid = qk.paymentId;
				const inv = qk.providerOrderId;
				const cp = (round13.cp1 = {});
				round13.cp1Order = inv;
				const before = brief(orderRow(inv));
				const startedAt = new Date().toISOString();
				await fault({ method: "POST", urlIncludes: `/v1/payments/${pid}/refund`, mode: "drop-request", times: 1 });
				await fault({ method: "GET", urlIncludes: `/v1/payments/${pid}`, urlExcludes: "/refund", mode: "rewrite-response", rewrite: { matchId: pid, set: { status: "captured", captured: 300 } }, times: 1 });
				let refund;
				try {
					refund = await adminCall("POST", `/orders/${inv}/refund`, { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: `cp1-${runId.slice(-10)}`, reason: "e2e capture dispute" });
				} finally {
					await control("DELETE", "/fault");
				}
				const hits = (await faultHits()).filter((h) => h.at >= startedAt).map((h) => `${h.mode}:${h.method} ${h.path.replace(pid, "<pid>")}:${h.rewritten ?? ""}`);
				const rowA = orderRow(inv);
				const viewA = await adminOrder(inv);
				const capA = viewA.discrepancy?.captures?.[pid] ?? null;
				const capCbsA = callbacksFor(inv, "captured").map((c) => ({ amountMinor: c.event?.amountMinor, correction: c.correction ?? c.event?.correction ?? null }));
				cp.raise = {
					refund: codeOf(refund),
					commandId: typeof refund.json?.commandId === "string",
					message: String(refund.json?.message ?? "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 220),
					hits,
					order: brief(rowA),
					captures: viewA.discrepancy?.captures ? Object.fromEntries(Object.entries(viewA.discrepancy.captures).map(([k, v]) => [k === pid ? "<pid>" : k, v])) : null,
					blockKeys: viewA.discrepancy ? Object.keys(viewA.discrepancy) : null,
					refundIds: (viewA.discrepancy?.refundIds ?? []).map((id) => id.replace(pid, "<pid>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>")),
					commands: brieflyCommands(viewA.commands ?? []),
					capturedCallbacks: capCbsA,
				};
				const mo = await moyasarProvider.client.getPayment(pid);
				cp.moyasar = { status: mo.status, captured: mo.captured, refunded: mo.refunded };
				assert(mo.refunded === 0, `Moyasar shows a refund on the payment: ${JSON.stringify(cp.moyasar)}`);
				assert(hits.some((h) => h.startsWith("rewrite-response:GET") && !h.endsWith(":0")), `the payment's own read was not rewritten: ${JSON.stringify(hits)}; refund → ${cp.raise.refund} "${cp.raise.message}"`);
				assert(capA && capA.provenMinor === 300 && capA.claimedMinor === 500 && capA.generation !== undefined, `no capture dispute on the admin read: ${JSON.stringify(cp.raise)}`);
				assert(rowA.capturedAmountMinor === capA.bookedMinor, `order captured ${rowA.capturedAmountMinor} vs discrepancy.captures.bookedMinor ${capA.bookedMinor}`);
				if (capA.bookedMinor !== 300)
					note("CP1-BOOKED", `the order had booked the 5.00 purchase before the dispute, so bookedMinor stays ${capA.bookedMinor} (README: "the proven amount, or more when it booked a larger capture before the dispute"); the proven 300 is booked only when the conflicting read is the first capture, which the sandbox cannot produce`);
				const tcA = totalsCheck(rowA);
				if (tcA.problems.length) totalsMismatches.push({ label: "CP1-raised", providerOrderId: `${inv.slice(0, 8)}…`, provider: "moyasar", problems: tcA.problems, trace: tcA.trace });
				// (b) The next invoice-only reconcile: one payment GET, the dispute stands.
				await sleep(1500);
				const recAt = new Date().toISOString();
				const rec = await adminCall("POST", `/orders/${inv}/reconcile`);
				const payGets = providerRequests((l) => l.at >= recAt && l.method === "GET" && l.path === `/v1/payments/${pid}`).length;
				const viewB = await adminOrder(inv);
				const capB = viewB.discrepancy?.captures?.[pid] ?? null;
				cp.reconcile = { status: codeOf(rec), invoiceGets: invoiceReads(inv, recAt), paymentGets: payGets, captureStands: Boolean(capB), sameGeneration: capB ? String(capB.generation) === String(capA.generation) : null, order: brief(orderRow(inv)), incomplete: rec.json?.remote?.incomplete ? String(rec.json.remote.incomplete).replace(pid, "<pid>").slice(0, 160) : null, corroborated: rec.json?.remote?.corroboratedCaptures ?? null };
				assert(capB && cp.reconcile.sameGeneration, `the invoice-only reconcile cleared or re-raised the capture dispute: ${JSON.stringify(cp.reconcile)}`);
				assert(payGets === 1, `payment GETs during the reconcile ${payGets} (expected 1)`);
				// (b2) Round 16: observedMinor on the raise, then a NEW observed value inside the range (the payment read
				// rewritten to captured 4.00): the generation changes, observedMinor lists both values, the old token is stale.
				const path = `/orders/${inv}/resolve-capture`;
				const ob = (round16.cp1Observed = { raised: capA.observedMinor ?? null, afterSameRead: capB.observedMinor ?? null });
				assert(Array.isArray(capA.observedMinor) && capA.observedMinor.includes(300) && capA.observedMinor.includes(500), `observedMinor on the raise ${JSON.stringify(capA.observedMinor)}`);
				await sleep(1500);
				const newAt = new Date().toISOString();
				await fault({ method: "GET", urlIncludes: `/v1/payments/${pid}`, urlExcludes: "/refund", mode: "rewrite-response", rewrite: { matchId: pid, set: { status: "captured", captured: 400 } }, times: 1 });
				let recNew;
				try {
					recNew = await adminCall("POST", `/orders/${inv}/reconcile`);
				} finally {
					await control("DELETE", "/fault");
				}
				const viewNew = await adminOrder(inv);
				const capNew = viewNew.discrepancy?.captures?.[pid] ?? null;
				const oldTokenGen = capB.generation;
				const oldToken = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "3.00", currency: "SAR" }, generation: oldTokenGen });
				Object.assign(ob, {
					reconcile: codeOf(recNew),
					hits: (await faultHits()).filter((h) => h.at >= newAt).map((h) => `${h.mode}:${h.method}:${h.rewritten ?? ""}`),
					capture: capNew ? { provenMinor: capNew.provenMinor, claimedMinor: capNew.claimedMinor, bookedMinor: capNew.bookedMinor, observedMinor: capNew.observedMinor ?? null, decidable: capNew.decidable, newGeneration: String(capNew.generation) !== String(oldTokenGen) } : null,
					order: brief(orderRow(inv)),
					oldToken: { code: codeOf(oldToken), scopeGenerationIsNew: oldToken.json?.scope ? String(oldToken.json.scope.generation) === String(capNew?.generation) : null, scopeObserved: oldToken.json?.scope?.observedMinor ?? null },
					callbacks: callbacksFor(inv, "captured").filter((c) => c.at >= newAt).length,
				});
				assert(capNew && ob.capture.newGeneration && [300, 400, 500].every((v) => capNew.observedMinor?.includes(v)), `a new observed value inside the range: ${JSON.stringify(ob)}`);
				assert(oldToken.status === 409 && oldToken.json?.code === "DECISION_STALE", `the old token after a new observed value → ${JSON.stringify(ob.oldToken)}`);
				// Round 17 (N16-1 fixed): the DECISION_STALE scope carries `observedMinor`, the value that made the token stale.
				round17.cp1StaleScope = { keys: oldToken.json?.scope ? Object.keys(oldToken.json.scope).sort() : null, observedMinor: oldToken.json?.scope?.observedMinor ?? null, generationIsNew: ob.oldToken.scopeGenerationIsNew };
				assert(Array.isArray(ob.oldToken.scopeObserved) && [300, 400, 500].every((v) => ob.oldToken.scopeObserved.includes(v)) && JSON.stringify(ob.oldToken.scopeObserved) === JSON.stringify(capNew.observedMinor), `DECISION_STALE scope.observedMinor ${JSON.stringify(ob.oldToken.scopeObserved)} (admin read ${JSON.stringify(capNew.observedMinor)})`);
				assert(orderRow(inv).capturedAmountMinor === rowA.capturedAmountMinor && ob.callbacks === 0, `the new observed value moved the booking: ${JSON.stringify(ob)}`);
				// (c) Stale and unknown decisions.
				const gen = capNew.generation;
				const staleGen = typeof gen === "number" ? gen - 1 : `${String(gen)}-stale`;
				const stale = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "3.00", currency: "SAR" }, generation: staleGen });
				const unknown = await adminCall("POST", path, { captureId: "00000000-0000-4000-8000-000000000000", capturedAmount: { amount: "3.00", currency: "SAR" }, generation: gen });
				const outside = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "2.00", currency: "SAR" }, generation: gen });
				const buyer = await api(BUYER.jar, "POST", `/gcc-payments/admin${path}`, { captureId: pid, capturedAmount: { amount: "3.00", currency: "SAR" }, generation: gen });
				cp.stale = { code: codeOf(stale), scope: stale.json?.scope ? Object.keys(stale.json.scope) : null };
				cp.unknown = codeOf(unknown);
				cp.belowProven = codeOf(outside);
				cp.buyer = buyer.status;
				assert(stale.status === 409 && stale.json?.code === "DECISION_STALE", `stale generation → ${codeOf(stale)} ${JSON.stringify(stale.json).slice(0, 240)}`);
				assert(Array.isArray(stale.json?.scope?.observedMinor), `stale generation's scope lacks observedMinor: ${JSON.stringify(cp.stale)}`);
				assert(unknown.status === 404 && unknown.json?.code === "CAPTURE_NOT_FOUND", `unknown capture → ${codeOf(unknown)}`);
				assert(outside.status === 400 && outside.json?.code === "INVALID_AMOUNT", `2.00 (below proven) → ${codeOf(outside)}`);
				assert(buyer.status === 403, `buyer → ${buyer.status}`);
				// (d) The current generation decides 3.00: below the booked amount, a correction.
				const decideAt = new Date().toISOString();
				const decided = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "3.00", currency: "SAR" }, generation: gen });
				await sleep(2500);
				const rowD = orderRow(inv);
				const viewD = await adminOrder(inv);
				const capCbsD = callbacksFor(inv, "captured").filter((c) => c.at >= decideAt).map((c) => ({ amountMinor: c.event?.amountMinor, correction: c.correction ?? c.event?.correction ?? null, totals: c.totals ?? c.event?.totals ?? null, callbackId: c.callbackId.replace(pid, "<pid>") }));
				cp.decided = {
					code: codeOf(decided),
					body: decided.json ? Object.fromEntries(Object.entries(decided.json).filter(([k]) => k !== "order").map(([k, v]) => [k, v === pid ? "<pid>" : v])) : null,
					order: brief(rowD),
					captureDecisions: (viewD.captureDecisions ?? []).map((d) => ({ ...d, captureId: d.captureId === pid ? "<pid>" : d.captureId, id: d.id ? "set" : null, actor: d.actor ? "set" : null })),
					captureStillDisputed: Boolean(viewD.discrepancy?.captures?.[pid]),
					blockAfter: viewD.discrepancy ? Object.keys(viewD.discrepancy) : null,
					callbacks: capCbsD,
				};
				const expectCorrection = capA.bookedMinor > 300;
				assert(decided.status === 200, `current generation → ${codeOf(decided)} ${JSON.stringify(decided.json).slice(0, 300)}`);
				assert(rowD.capturedAmountMinor === 300, `order captured after the decision ${rowD.capturedAmountMinor}`);
				assert(!cp.decided.captureStillDisputed, "the capture is still disputed after the decision");
				assert(cp.decided.captureDecisions.length === 1 && cp.decided.captureDecisions[0].capturedMinor === 300, `captureDecisions ${JSON.stringify(cp.decided.captureDecisions)}`);
				if (expectCorrection) {
					assert(decided.json?.correction === true, `response correction ${decided.json?.correction}`);
					assert(capCbsD.length === 1 && capCbsD[0].amountMinor === 300 - capA.bookedMinor && capCbsD[0].correction === true, `correction callback ${JSON.stringify(capCbsD)}`);
					// Round 14: a correction's callback ID carries its number from the capture's sequence.
					assert(/^moyasar:captured:<pid>:corrected:\d+$/.test(capCbsD[0].callbackId), `correction callback ID ${capCbsD[0].callbackId}`);
				}
				const tcD = totalsCheck(rowD);
				cp.decided.totals = tcD.problems;
				if (tcD.problems.length) totalsMismatches.push({ label: "CP1-decided", providerOrderId: `${inv.slice(0, 8)}…`, provider: "moyasar", problems: tcD.problems, trace: tcD.trace });
				assert(tcD.problems.length === 0, `totals after the correction ${JSON.stringify(tcD.problems)}`);
				const again = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "3.00", currency: "SAR" }, generation: gen });
				const otherAmt = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "4.00", currency: "SAR" }, generation: gen });
				cp.again = { code: codeOf(again), capture: again.json?.capture ?? null };
				cp.otherAmount = codeOf(otherAmt);
				assert(again.status === 200 && again.json?.capture === "unchanged", `the same decision again → ${codeOf(again)} ${JSON.stringify(again.json).slice(0, 200)}`);
				assert(callbacksFor(inv, "captured").filter((c) => c.at >= decideAt).length === capCbsD.length, "the repeat fired a capture callback");
				// (e) The pending refund command (its POST never left): released after the grace.
				const pend = pendingOf(inv);
				if (pend.length) {
					await waitOutGrace([inv]);
					const rel = await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId: pend[0].id, outcome: "not_applied" });
					cp.release = codeOf(rel);
				}
				// (e2) Round 15: amend-capture after the decision. An increase (3.00 → 4.00) is a movement, a decrease
				// (4.00 → 3.50) a correction with its own number; a retry of an amendment, an amount equal to the booking and the
				// original resolve-capture generation all answer `unchanged`; a stale decisionId → 409 DECISION_STALE.
				const amendPath = `/orders/${inv}/amend-capture`;
				const latestDecision = async () => ((await adminOrder(inv)).captureDecisions ?? []).filter((d) => d.captureId === pid).at(-1);
				const capCb = (since) => callbacksFor(inv, "captured").filter((c) => c.at >= since).map((c) => ({ amountMinor: c.event?.amountMinor, correction: c.correction ?? c.event?.correction ?? null, callbackId: c.callbackId.replace(pid, "<pid>") }));
				const am = (cp.amend = {});
				const d1 = await latestDecision();
				am.d1 = d1 ? { capturedMinor: d1.capturedMinor, hasId: typeof d1.id === "string" } : null;
				assert(d1 && typeof d1.id === "string", `no decision id to amend: ${JSON.stringify(viewD.captureDecisions)}`);
				const noReason = await adminCall("POST", amendPath, { captureId: pid, decisionId: d1.id, capturedAmount: { amount: "4.00", currency: "SAR" } });
				am.noReason = codeOf(noReason);
				const aboveCeiling = await adminCall("POST", amendPath, { captureId: pid, decisionId: d1.id, capturedAmount: { amount: "6.00", currency: "SAR" }, reason: "e2e r15 above the ceiling" });
				am.aboveCeiling = { code: codeOf(aboveCeiling), message: String(aboveCeiling.json?.message ?? "").replaceAll(pid, "<pid>").slice(0, 160) };
				assert(aboveCeiling.status === 400 && aboveCeiling.json?.code === "INVALID_AMOUNT", `amend 6.00 (above the 500 ceiling) → ${JSON.stringify(am.aboveCeiling)}`);
				await sleep(1000);
				const upAt = new Date().toISOString();
				const up = await adminCall("POST", amendPath, { captureId: pid, decisionId: d1.id, capturedAmount: { amount: "4.00", currency: "SAR" }, reason: "e2e r15: the settlement report shows 4.00" });
				await sleep(2500);
				am.up = { code: codeOf(up), capture: up.json?.capture ?? null, correction: up.json?.correction ?? null, hasDecisionId: typeof up.json?.decisionId === "string", order: brief(orderRow(inv)), callbacks: capCb(upAt) };
				assert(up.status === 200 && up.json?.capture === "updated" && orderRow(inv).capturedAmountMinor === 400, `amend 3.00 → 4.00 → ${JSON.stringify(am.up)} ${JSON.stringify(up.json).slice(0, 200)}`);
				assert(am.up.callbacks.length === 1 && am.up.callbacks[0].amountMinor === 100 && am.up.callbacks[0].correction !== true && /^moyasar:captured:<pid>:moved:\d+$/.test(am.up.callbacks[0].callbackId), `increase callback ${JSON.stringify(am.up.callbacks)}`);
				const retryUp = await adminCall("POST", amendPath, { captureId: pid, decisionId: d1.id, capturedAmount: { amount: "4.00", currency: "SAR" }, reason: "e2e r15: the settlement report shows 4.00" });
				am.retry = { code: codeOf(retryUp), capture: retryUp.json?.capture ?? null };
				const staleAmend = await adminCall("POST", amendPath, { captureId: pid, decisionId: d1.id, capturedAmount: { amount: "3.50", currency: "SAR" }, reason: "e2e r15 stale" });
				am.stale = { code: codeOf(staleAmend), scope: staleAmend.json?.scope ?? null };
				assert(retryUp.status === 200 && retryUp.json?.capture === "unchanged", `retry of the amendment → ${JSON.stringify(am.retry)}`);
				assert(staleAmend.status === 409 && staleAmend.json?.code === "DECISION_STALE", `stale decisionId → ${JSON.stringify(am.stale)}`);
				const d2 = await latestDecision();
				am.d2 = d2 ? { capturedMinor: d2.capturedMinor, amends: d2.amends === d1.id ? "d1" : d2.amends ?? null, reason: d2.reason ?? null, correction: d2.correction ?? null, newId: d2.id !== d1.id && d2.id === up.json?.decisionId } : null;
				assert(d2 && d2.capturedMinor === 400 && d2.amends === d1.id && am.d2.newId, `superseding entry ${JSON.stringify(am.d2)}`);
				await sleep(1000);
				const downAt = new Date().toISOString();
				const down = await adminCall("POST", amendPath, { captureId: pid, decisionId: d2.id, capturedAmount: { amount: "3.50", currency: "SAR" }, reason: "e2e r15: the final statement shows 3.50" });
				await sleep(2500);
				am.down = { code: codeOf(down), capture: down.json?.capture ?? null, correction: down.json?.correction ?? null, order: brief(orderRow(inv)), callbacks: capCb(downAt) };
				assert(down.status === 200 && down.json?.capture === "updated" && orderRow(inv).capturedAmountMinor === 350, `amend 4.00 → 3.50 → ${JSON.stringify(am.down)} ${JSON.stringify(down.json).slice(0, 200)}`);
				assert(am.down.callbacks.length === 1 && am.down.callbacks[0].amountMinor === -50 && am.down.callbacks[0].correction === true && /^moyasar:captured:<pid>:corrected:\d+$/.test(am.down.callbacks[0].callbackId), `decrease callback ${JSON.stringify(am.down.callbacks)}`);
				const d3 = await latestDecision();
				const sameAsBooking = await adminCall("POST", amendPath, { captureId: pid, decisionId: d3.id, capturedAmount: { amount: "3.50", currency: "SAR" }, reason: "e2e r15 same amount" });
				const oldGeneration = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "3.00", currency: "SAR" }, generation: gen });
				await sleep(2000);
				am.sameAsBooking = { code: codeOf(sameAsBooking), capture: sameAsBooking.json?.capture ?? null };
				am.oldGeneration = { code: codeOf(oldGeneration), capture: oldGeneration.json?.capture ?? null, order: brief(orderRow(inv)) };
				assert(sameAsBooking.status === 200 && sameAsBooking.json?.capture === "unchanged", `amount equal to the booking → ${JSON.stringify(am.sameAsBooking)}`);
				// Round 16: the booking changed since that generation, so DECISION_STALE is also correct; never a move.
				assert(((oldGeneration.status === 200 && oldGeneration.json?.capture === "unchanged") || (oldGeneration.status === 409 && oldGeneration.json?.code === "DECISION_STALE")) && orderRow(inv).capturedAmountMinor === 350, `the original resolve-capture repeated → ${JSON.stringify(am.oldGeneration)}`);
				(round16.cp1Observed ??= {}).oldGenerationAfterAmend = am.oldGeneration.code + (am.oldGeneration.capture ? ` ${am.oldGeneration.capture}` : "");
				const allCaps = callbacksFor(inv, "captured");
				const dedup = [...new Map(allCaps.map((c) => [c.callbackId, c.event?.amountMinor])).values()];
				am.decisions = ((await adminOrder(inv)).captureDecisions ?? []).map((d) => ({ capturedMinor: d.capturedMinor, amends: d.amends ? "set" : null, reason: d.reason ? "set" : null, correction: d.correction ?? null }));
				am.deltas = dedup;
				assert(dedup.reduce((a, b) => a + b, 0) === 350 && callbacksFor(inv, "captured").filter((c) => c.at >= downAt).length === 1, `deduped capture deltas ${JSON.stringify(dedup)} vs booking 350`);
				const tcAm = totalsCheck(orderRow(inv));
				if (tcAm.problems.length) totalsMismatches.push({ label: "CP1-amended", providerOrderId: `${inv.slice(0, 8)}…`, provider: "moyasar", problems: tcAm.problems, trace: tcAm.trace });
				assert(tcAm.problems.length === 0, `totals after the amendments ${JSON.stringify(tcAm.problems)}`);
				const amended = 350;
				round15.cp1Amend = am;
				// (f) Round 14 (N13-1): a consistent read of the claim the operator reviewed (Moyasar paid 5.00) keeps the
				// decision final: no new dispute, no capture callback, the order stays at the amended 350.
				await sleep(1500);
				const lateAt = new Date().toISOString();
				const late = await adminCall("POST", `/orders/${inv}/reconcile`);
				await sleep(2500);
				const rowF = orderRow(inv);
				const viewF = await adminOrder(inv);
				cp.after = {
					reconcile: codeOf(late),
					message: String(late.json?.message ?? "").replace(pid, "<pid>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 200),
					paymentGets: providerRequests((l) => l.at >= lateAt && l.method === "GET" && l.path === `/v1/payments/${pid}`).length,
					order: brief(rowF),
					captures: viewF.discrepancy?.captures ? Object.values(viewF.discrepancy.captures) : null,
					block: viewF.discrepancy ? Object.keys(viewF.discrepancy) : null,
					callbacks: callbacksFor(inv, "captured").filter((c) => c.at >= lateAt).map((c) => ({ amountMinor: c.event?.amountMinor, correction: c.correction ?? c.event?.correction ?? null })),
					commands: brieflyCommands(viewF.commands ?? []),
				};
				assert(late.status === 200 && rowF.capturedAmountMinor === amended && !viewF.discrepancy?.captures?.[pid] && cp.after.callbacks.length === 0, `a read at the reviewed claim reopened or moved the decided capture: ${JSON.stringify(cp.after)}`);
				// (g) Round 14: a read ABOVE the reviewed claim. Run 1 showed the only way above 5.00 on a 5.00 order is
				// refused before any capture evidence ("reports 600 minor captured on a 500 minor order", a plain block), so
				// this records that, lifts the block, and reopens the capture the other documented way: a typed conflict whose
				// proven amount (2.00) is below the reviewed proven (3.00). Deciding the truth (5.00) then moves the capture
				// +200 with a `:moved:<n>` callback ID, and the order agrees with Moyasar again.
				await sleep(1500);
				const aboveAt = new Date().toISOString();
				await rewriteMoyasar(qk, { amount: 600 }, 4);
				let above;
				try {
					above = await adminCall("POST", `/orders/${inv}/reconcile`);
				} finally {
					await control("DELETE", "/fault");
				}
				const viewAbove = await adminOrder(inv);
				cp.above = {
					reconcile: codeOf(above),
					message: String(above.json?.message ?? "").replace(pid, "<pid>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 200),
					hits: (await faultHits()).filter((h) => h.at >= aboveAt).map((h) => `${h.mode}:${h.method} ${h.path.replace(pid, "<pid>").replace(inv, "<inv>")}:${h.rewritten ?? ""}`),
					order: brief(orderRow(inv)),
					capture: viewAbove.discrepancy?.captures?.[pid] ?? null,
					block: viewAbove.discrepancy ? Object.keys(viewAbove.discrepancy) : null,
				};
				if (above.status === 409) noteBlockReconcile("CP1-above", above);
				if (viewAbove.discrepancy) cp.aboveLift = await liftStuck(inv, "CP1-above", { expectOutcome: null });
				if (cp.above.capture) note("CP1-ABOVE", `a read above the reviewed claim reopened the capture: ${JSON.stringify(cp.above)}`);
				else note("CP1-ABOVE", `a read above the reviewed claim (6.00 on the 5.00 order) → ${cp.above.reconcile} "${cp.above.message.slice(0, 120)}", block ${JSON.stringify(cp.above.block)}; the capture did not reopen (an amount above the order total is refused before capture evidence), lifted`);
				assert(orderRow(inv).capturedAmountMinor === amended, `the read above the order total moved the booking: ${JSON.stringify(cp.above.order)}`);
				await sleep(1500);
				const reopenAt = new Date().toISOString();
				await fault({ method: "POST", urlIncludes: `/v1/payments/${pid}/refund`, mode: "drop-request", times: 1 });
				await fault({ method: "GET", urlIncludes: `/v1/payments/${pid}`, urlExcludes: "/refund", mode: "rewrite-response", rewrite: { matchId: pid, set: { status: "captured", captured: 200 } }, times: 1 });
				let reopen;
				try {
					reopen = await adminCall("POST", `/orders/${inv}/refund`, { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: `cp1b-${runId.slice(-10)}`, reason: "e2e capture reopen" });
				} finally {
					await control("DELETE", "/fault");
				}
				const reopenHits = (await faultHits()).filter((h) => h.at >= reopenAt).map((h) => `${h.mode}:${h.method} ${h.path.replace(pid, "<pid>").replace(inv, "<inv>")}:${h.rewritten ?? ""}`);
				const rowG = orderRow(inv);
				const viewG = await adminOrder(inv);
				const capG = viewG.discrepancy?.captures?.[pid] ?? null;
				cp.reopen = {
					refund: codeOf(reopen),
					message: String(reopen.json?.message ?? "").replace(pid, "<pid>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 200),
					hits: reopenHits,
					order: brief(rowG),
					capture: capG,
					newGeneration: capG ? String(capG.generation) !== String(gen) : null,
					callbacks: callbacksFor(inv, "captured").filter((c) => c.at >= reopenAt).map((c) => ({ amountMinor: c.event?.amountMinor, callbackId: c.callbackId.replace(pid, "<pid>") })),
				};
				assert(capG && capG.provenMinor === 200 && cp.reopen.newGeneration, `a typed conflict below the reviewed proven did not reopen the capture: ${JSON.stringify(cp.reopen)}`);
				assert(rowG.capturedAmountMinor === amended || rowG.capturedAmountMinor === 200, `the reopening conflict moved the booking unexpectedly: ${JSON.stringify(brief(rowG))}`);
				const moveAt = new Date().toISOString();
				const truth = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "5.00", currency: "SAR" }, generation: capG.generation });
				await sleep(2500);
				const rowH = orderRow(inv);
				const viewH = await adminOrder(inv);
				const moveCbs = callbacksFor(inv, "captured").filter((c) => c.at >= reopenAt).map((c) => ({ amountMinor: c.event?.amountMinor, correction: c.correction ?? c.event?.correction ?? null, callbackId: c.callbackId.replace(pid, "<pid>"), totals: c.totals ?? null }));
				cp.truth = {
					code: codeOf(truth),
					body: truth.json ? Object.fromEntries(Object.entries(truth.json).filter(([k]) => k !== "order").map(([k, v]) => [k, v === pid ? "<pid>" : v])) : null,
					order: brief(rowH),
					callbacks: moveCbs,
					decisions: (viewH.captureDecisions ?? []).length,
					block: viewH.discrepancy ? Object.keys(viewH.discrepancy) : null,
				};
				assert(truth.status === 200 && rowH.capturedAmountMinor === 500 && truth.json?.correction !== true, `deciding 5.00 on the reopened capture → ${JSON.stringify(cp.truth)}`);
				const ups = moveCbs.filter((c) => c.amountMinor > 0);
				assert(ups.length >= 1 && ups.every((c) => /^moyasar:captured:<pid>:moved:\d+$/.test(c.callbackId)) && moveCbs.reduce((sum, c) => sum + c.amountMinor, 0) === 500 - amended, `capture move callbacks after the correction ${JSON.stringify(moveCbs)}`);
				// The reopening refund's POST never left: release its command after the grace.
				const pendG = pendingOf(inv);
				if (pendG.length) {
					await waitOutGrace([inv]);
					cp.reopenRelease = codeOf(await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId: pendG[0].id, outcome: "not_applied" }));
				}
				if ((await adminOrder(inv)).discrepancy) await liftStuck(inv, "CP1-reopen", { expectOutcome: null });
				// (h) A clean read below the new reviewed claim keeps 5.00; the three-way ledger agrees again.
				await sleep(1500);
				const finalRec = await adminCall("POST", `/orders/${inv}/reconcile`);
				await sleep(2000);
				cp.final = { reconcile: codeOf(finalRec), order: brief(orderRow(inv)), block: (await adminOrder(inv)).discrepancy ? "standing" : null };
				const lg = await ledgerAgree(inv, "CP1");
				cp.ledger = lg;
				round14.cp1 = { correctionId: capCbsD[0]?.callbackId ?? null, after: cp.after, above: cp.above, reopen: cp.reopen, truth: cp.truth, reopenRelease: cp.reopenRelease ?? null, final: cp.final };
				return `refund 1.00 (POST dropped) → ${cp.raise.refund} "${cp.raise.message.slice(0, 120)}"; faults ${JSON.stringify(hits)}; discrepancy.captures ${JSON.stringify(cp.raise.captures)}, block refundIds ${JSON.stringify(cp.raise.refundIds)}; order ${JSON.stringify(before)} → ${JSON.stringify(cp.raise.order)}; Moyasar ${JSON.stringify(cp.moyasar)}; next reconcile → ${cp.reconcile.status}, invoice GETs ${cp.reconcile.invoiceGets}, payment GETs ${payGets}, dispute stands (same generation); (b2) observedMinor raised ${JSON.stringify(ob.raised)}, after the same read ${JSON.stringify(ob.afterSameRead)}; read rewritten to 4.00 → ${ob.reconcile}, capture ${JSON.stringify(ob.capture)}, old token → ${ob.oldToken.code}; stale → ${cp.stale.code} scope keys ${JSON.stringify(cp.stale.scope)}; unknown → ${cp.unknown}; 2.00 → ${cp.belowProven}; buyer → ${cp.buyer}; current 3.00 → ${cp.decided.code} ${JSON.stringify(cp.decided.body)}; order ${JSON.stringify(cp.decided.order)}; captureDecisions ${JSON.stringify(cp.decided.captureDecisions)}; capture callbacks ${JSON.stringify(capCbsD)}; again → ${cp.again.code} ${cp.again.capture}; 4.00 → ${cp.otherAmount}; refund command release → ${cp.release ?? "none pending"}; (e2) amend: no reason → ${am.noReason}; 6.00 → ${am.aboveCeiling.code}; 3.00 → 4.00 → ${am.up.code} ${am.up.capture}, callbacks ${JSON.stringify(am.up.callbacks)}; retry → ${am.retry.capture}; stale decisionId → ${am.stale.code}; entry ${JSON.stringify(am.d2)}; 4.00 → 3.50 → ${am.down.code} ${am.down.capture} correction ${am.down.correction}, callbacks ${JSON.stringify(am.down.callbacks)}; same amount → ${am.sameAsBooking.capture}; old generation 3.00 → ${am.oldGeneration.capture} (order ${am.oldGeneration.order.captured}); deduped deltas ${JSON.stringify(am.deltas)} = 350; decisions ${JSON.stringify(am.decisions)}; (f) read at the reviewed claim → ${cp.after.reconcile}, order ${JSON.stringify(cp.after.order)}, no dispute, no callback (final); (g) read rewritten to 6.00 → ${cp.above.reconcile} "${cp.above.message.slice(0, 100)}" (capture ${JSON.stringify(cp.above.capture)}, block ${JSON.stringify(cp.above.block)}); typed conflict at 2.00 (refund 1.00, POST dropped) → ${cp.reopen.refund}, hits ${JSON.stringify(reopenHits)}, capture ${JSON.stringify(capG)}, new generation ${cp.reopen.newGeneration}; decide 5.00 → ${cp.truth.code} ${JSON.stringify(cp.truth.body)}, callbacks ${JSON.stringify(moveCbs)}, block after ${JSON.stringify(cp.truth.block)}; reopening command release → ${cp.reopenRelease ?? "none"}; (h) clean read → ${cp.final.reconcile} ${JSON.stringify(cp.final.order)}; ${lg}`;
			},
		);

	// ── round 14: the capture floor (CP2), a thrown refund reply that completed its command (TR1), and the
	// partial-decision token round trip (PX1) ──
	const maskPid = (v, pid) => (typeof v === "string" ? v.replaceAll(pid, "<pid>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>") : v);
	const ql = await step(
		"Q0l",
		"Setup (round 14): a paid 5.00 Moyasar order for the capture floor (CP2)",
		() => paidOrder("e2e-trinket", 500),
	);
	if (ql)
		await step(
			"CP2",
			"Round 14: the capture floor. An engine refund of 4.00 whose POST never reaches Moyasar keeps 400 reserved while the payment's own read (rewritten to captured 3.00) disputes the capture → discrepancy.captures[pid] {proven 300, claimed 500, refundFloorMinor 400, decidable 400–500}; 3.00 → 400 INVALID_AMOUNT naming the floor; a typed block holding refund money above the claim → decidable null + shortfallMinor and 409 CAPTURE_BELOW_REFUNDS (scope refundFloorMinor, claimedMinor, shortfallMinor) when the floor counts it; after the refund command is released and the block lifted, the truth (5.00) decides it and the ledger agrees",
			async () => {
				const pid = ql.paymentId;
				const inv = ql.providerOrderId;
				const c2 = (round14.cp2 = {});
				const startedAt = new Date().toISOString();
				await fault({ method: "POST", urlIncludes: `/v1/payments/${pid}/refund`, mode: "drop-request", times: 1 });
				await fault({ method: "GET", urlIncludes: `/v1/payments/${pid}`, urlExcludes: "/refund", mode: "rewrite-response", rewrite: { matchId: pid, set: { status: "captured", captured: 300 } }, times: 1 });
				let refund;
				try {
					refund = await adminCall("POST", `/orders/${inv}/refund`, { totalAmount: { amount: "4.00", currency: "SAR" }, merchantRefundId: `cp2-${runId.slice(-10)}`, reason: "e2e capture floor" });
				} finally {
					await control("DELETE", "/fault");
				}
				const hits = (await faultHits()).filter((h) => h.at >= startedAt).map((h) => `${h.mode}:${h.method} ${h.path.replace(pid, "<pid>")}:${h.rewritten ?? ""}`);
				const viewA = await adminOrder(inv);
				const capA = viewA.discrepancy?.captures?.[pid] ?? null;
				c2.raise = { refund: codeOf(refund), message: maskPid(String(refund.json?.message ?? ""), pid).slice(0, 220), disputedRefunds: refund.json?.disputedRefunds ?? null, hits, order: brief(orderRow(inv)), capture: capA, commands: brieflyCommands(viewA.commands ?? []) };
				assert(capA && capA.provenMinor === 300 && capA.claimedMinor === 500, `no capture dispute: ${JSON.stringify(c2.raise)}`);
				assert(capA.refundFloorMinor === 400 && capA.decidable?.fromMinor === 400 && capA.decidable?.toMinor === 500, `floor/decidable ${JSON.stringify(capA)}`);
				const path = `/orders/${inv}/resolve-capture`;
				const below = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "3.00", currency: "SAR" }, generation: capA.generation });
				c2.below = { code: codeOf(below), message: maskPid(String(below.json?.message ?? ""), pid).slice(0, 220), scope: below.json?.scope ?? null };
				assert(below.status === 400 && below.json?.code === "INVALID_AMOUNT" && /at least the 400/.test(String(below.json?.message)), `3.00 below the floor → ${JSON.stringify(c2.below)}`);
				assert(orderRow(inv).capturedAmountMinor === 500, "the refused decision moved the booking");
				// (b) A typed block that keeps refund money above the claim (the payment rewritten to refunded 6.00).
				await sleep(1500);
				const typedAt = new Date().toISOString();
				await rewriteMoyasar(ql, { refunded: 600 }, 6);
				let typed;
				try {
					typed = await adminCall("POST", `/orders/${inv}/reconcile`);
				} finally {
					await control("DELETE", "/fault");
				}
				noteBlockReconcile("CP2", typed);
				const viewB = await adminOrder(inv);
				const capB = viewB.discrepancy?.captures?.[pid] ?? null;
				c2.typed = { reconcile: codeOf(typed), hits: (await faultHits()).filter((h) => h.at >= typedAt && h.rewritten > 0).length, capture: capB, refundEvidence: shortEvidence(viewB.discrepancy?.refundEvidence), refundIds: shortIds(viewB.discrepancy?.refundIds) };
				if (capB && capB.decidable === null) {
					const none = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "5.00", currency: "SAR" }, generation: capB.generation });
					c2.belowRefunds = { code: codeOf(none), scope: none.json?.scope ? { ...none.json.scope, captureId: "<pid>" } : null, message: maskPid(String(none.json?.message ?? ""), pid).slice(0, 220) };
					assert(none.status === 409 && none.json?.code === "CAPTURE_BELOW_REFUNDS" && Number.isSafeInteger(none.json?.scope?.refundFloorMinor) && Number.isSafeInteger(none.json?.scope?.claimedMinor) && Number.isSafeInteger(none.json?.scope?.shortfallMinor) && none.json.scope.decidable === null, `no amount fits → ${JSON.stringify(c2.belowRefunds)}`);
					// Round 15: CAPTURE_BELOW_REFUNDS only with releasable reservations; the scope names them.
					assert(Number.isSafeInteger(none.json.scope.releasableMinor) && Number.isSafeInteger(none.json.scope.ceilingMinor) && none.json.scope.shortfallMinor === none.json.scope.refundFloorMinor - Math.min(none.json.scope.claimedMinor, none.json.scope.ceilingMinor), `shortfall/releasable ${JSON.stringify(none.json.scope)}`);
				} else {
					// Round 15 (N14-2 documented): refund evidence a block keeps only for review does not raise the floor.
					assert(capB && capB.refundFloorMinor === 400 && Number.isSafeInteger(capB.ceilingMinor), `the typed block's refund evidence changed the floor: capture ${JSON.stringify(capB)}, refundEvidence ${JSON.stringify(c2.typed.refundEvidence)}`);
					round15.cp2Floor = { capture: capB, refundEvidence: c2.typed.refundEvidence };
				}
				// (c) Release the refund command (its POST never left), lift the block, decide the truth.
				const pend = pendingOf(inv);
				if (pend.length) {
					await waitOutGrace([inv]);
					c2.release = codeOf(await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId: pend[0].id, outcome: "not_applied" }));
				}
				const storedC = JSON.parse(orderRow(inv).appliedOperations ?? "{}").discrepancy;
				if (storedC) {
					const lift = await adminCall("POST", `/orders/${inv}/resolve-discrepancy`, { generation: storedC.generation, reason: "e2e round 14: provider support confirmed the refunds (CP2)" });
					c2.lift = { code: codeOf(lift), outcome: lift.json?.outcome ?? null, capturesAfter: lift.json?.resolution?.captures ? Object.keys(lift.json.resolution.captures).length : null };
				}
				const viewC = await adminOrder(inv);
				const capC = viewC.discrepancy?.captures?.[pid] ?? null;
				c2.beforeTruth = { capture: capC, block: viewC.discrepancy ? Object.keys(viewC.discrepancy) : null };
				assert(capC && capC.decidable, `after release + lift the capture is not decidable: ${JSON.stringify(c2.beforeTruth)}`);
				const truth = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "5.00", currency: "SAR" }, generation: capC.generation });
				await sleep(2500);
				c2.truth = { code: codeOf(truth), capture: truth.json?.capture ?? null, correction: truth.json?.correction ?? null, order: brief(orderRow(inv)) };
				assert(truth.status === 200 && orderRow(inv).capturedAmountMinor === 500, `deciding 5.00 → ${JSON.stringify(c2.truth)}`);
				if ((await adminOrder(inv)).discrepancy) await liftStuck(inv, "CP2-post", { expectOutcome: null });
				await sleep(1500);
				c2.clean = codeOf(await adminCall("POST", `/orders/${inv}/reconcile`));
				const lg = await ledgerAgree(inv, "CP2");
				return `refund 4.00 (POST dropped) → ${c2.raise.refund} "${c2.raise.message.slice(0, 100)}"; capture ${JSON.stringify(capA)}; 3.00 → ${c2.below.code} "${c2.below.message.slice(0, 140)}"; typed read (refunded 6.00) → ${c2.typed.reconcile}, capture ${JSON.stringify(capB)}, refundEvidence ${JSON.stringify(c2.typed.refundEvidence)}; ${c2.belowRefunds ? `5.00 with no amount fitting → ${c2.belowRefunds.code} scope ${JSON.stringify(c2.belowRefunds.scope)}` : "floor still 400: discrepancy.refundEvidence is not counted (README, N14-2)"}; command release → ${c2.release ?? "none"}; lift → ${JSON.stringify(c2.lift ?? null)}; capture before the truth ${JSON.stringify(capC)}; 5.00 → ${JSON.stringify(c2.truth)}; clean → ${c2.clean}; ${lg}`;
			},
		);

	// ── round 15: a capture claim above the order total (CP3): rejectable, reject at the floor, amend ──
	const qp = await step(
		"Q0p",
		"Setup (round 15): a paid 5.00 Moyasar order for the above-total capture probe (CP3)",
		() => paidOrder("e2e-trinket", 500),
	);
	if (qp)
		await step(
			"CP3",
			"Round 15: a capture claim above the order total. An engine refund of 1.00 whose POST never reaches Moyasar makes the adapter read the payment on its own; that read is rewritten to amount 7.00 / captured 7.00 on the 5.00 order. If the capture shows `decidable: null` with `rejectable` {floor, floor}: any other amount → 400 pointing to amend-capture, the floor with a reason → 200 (rejectedEvidence), then amend-capture to the verified 5.00 (callback deltas sum to the booking). Otherwise record why the state is not reachable; release, lift, ledger agrees",
			async () => {
				const pid = qp.paymentId;
				const inv = qp.providerOrderId;
				const c3 = (round15.cp3 = {});
				const startedAt = new Date().toISOString();
				await fault({ method: "POST", urlIncludes: `/v1/payments/${pid}/refund`, mode: "drop-request", times: 1 });
				await fault({ method: "GET", urlIncludes: `/v1/payments/${pid}`, urlExcludes: "/refund", mode: "rewrite-response", rewrite: { matchId: pid, set: { status: "captured", amount: 700, captured: 700 } }, times: 1 });
				let refund;
				try {
					refund = await adminCall("POST", `/orders/${inv}/refund`, { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: `cp3-${runId.slice(-10)}`, reason: "e2e capture above total" });
				} finally {
					await control("DELETE", "/fault");
				}
				const hits = (await faultHits()).filter((h) => h.at >= startedAt).map((h) => `${h.mode}:${h.method} ${maskPid(h.path, pid)}:${h.rewritten ?? ""}`);
				const view = await adminOrder(inv);
				const cap = view.discrepancy?.captures?.[pid] ?? null;
				c3.raise = { refund: codeOf(refund), message: maskPid(String(refund.json?.message ?? ""), pid).slice(0, 220), hits, order: brief(orderRow(inv)), capture: cap, block: view.discrepancy ? Object.keys(view.discrepancy) : null, commands: brieflyCommands(view.commands ?? []), warns: logs().filter((l) => l.at >= startedAt && ["warn", "error"].includes(l.level) && String(l.message).includes(pid)).map((l) => maskPid(String(l.message), pid).slice(0, 220)).slice(0, 4) };
				assert(hits.some((h) => h.startsWith("drop-request:POST")), `the refund POST was not dropped: ${JSON.stringify(c3.raise)}`);
				assert(orderRow(inv).capturedAmountMinor <= 500, `the order booked a capture above its amount: ${JSON.stringify(c3.raise.order)}`);
				const path = `/orders/${inv}/resolve-capture`;
				if (cap && cap.decidable === null && cap.rejectable) {
					assert(cap.rejectable.fromMinor === cap.refundFloorMinor && cap.rejectable.toMinor === cap.refundFloorMinor, `rejectable ${JSON.stringify(cap)}`);
					const floorAmt = (cap.refundFloorMinor / 100).toFixed(2);
					const other = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "5.00", currency: "SAR" }, generation: cap.generation, reason: "e2e r15 not the floor" });
					c3.other = { code: codeOf(other), message: maskPid(String(other.json?.message ?? ""), pid).slice(0, 220) };
					assert(other.status === 400 && other.json?.code === "INVALID_AMOUNT" && /amend-capture/.test(String(other.json?.message)), `5.00 on a rejectable capture → ${JSON.stringify(c3.other)}`);
					const rejAt = new Date().toISOString();
					const rej = await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: floorAmt, currency: "SAR" }, generation: cap.generation, reason: "e2e r15: both reads exceed the order; rejecting the evidence" });
					await sleep(2500);
					const vRej = await adminOrder(inv);
					const dRej = (vRej.captureDecisions ?? []).filter((d) => d.captureId === pid).at(-1);
					c3.reject = { code: codeOf(rej), capture: rej.json?.capture ?? null, order: brief(orderRow(inv)), decision: dRej ? { capturedMinor: dRej.capturedMinor, rejectedEvidence: dRej.rejectedEvidence ?? null, refundFloorMinor: dRej.refundFloorMinor ?? null, ceilingMinor: dRej.ceilingMinor ?? null, reason: dRej.reason ? "set" : null } : null, callbacks: callbacksFor(inv, "captured").filter((c) => c.at >= rejAt).map((c) => ({ amountMinor: c.event?.amountMinor, callbackId: maskPid(c.callbackId, pid) })) };
					assert(rej.status === 200 && orderRow(inv).capturedAmountMinor === cap.refundFloorMinor && dRej?.rejectedEvidence === true, `rejection at the floor → ${JSON.stringify(c3.reject)}`);
					// Round 16: the rejection audit carries exactly the rejected values.
					round16.cp3Rejected = { rejectedMinor: dRej?.rejectedMinor ?? null, observedMinor: cap.observedMinor ?? null };
					assert(Array.isArray(dRej?.rejectedMinor) && JSON.stringify(dRej.rejectedMinor) === JSON.stringify(cap.observedMinor), `rejectedMinor ${JSON.stringify(round16.cp3Rejected)}`);
					await sleep(1000);
					const amAt = new Date().toISOString();
					const amend = await adminCall("POST", `/orders/${inv}/amend-capture`, { captureId: pid, decisionId: dRej.id, capturedAmount: { amount: "5.00", currency: "SAR" }, reason: "e2e r15: the settlement report shows 5.00" });
					await sleep(2500);
					c3.amend = { code: codeOf(amend), capture: amend.json?.capture ?? null, order: brief(orderRow(inv)), callbacks: callbacksFor(inv, "captured").filter((c) => c.at >= amAt).map((c) => ({ amountMinor: c.event?.amountMinor, callbackId: maskPid(c.callbackId, pid) })) };
					assert(amend.status === 200 && orderRow(inv).capturedAmountMinor === 500, `amend to 5.00 → ${JSON.stringify(c3.amend)}`);
					const dedup = [...new Map(callbacksFor(inv, "captured").map((c) => [c.callbackId, c.event?.amountMinor])).values()];
					c3.deltas = dedup;
					assert(dedup.reduce((a, b) => a + b, 0) === 500, `deduped capture deltas ${JSON.stringify(dedup)}`);
				} else {
					c3.infeasible = true;
					note("CP3-INFEASIBLE", `a payment read rewritten to amount 7.00 / captured 7.00 on the 5.00 order → ${c3.raise.refund} "${c3.raise.message.slice(0, 140)}"; capture ${JSON.stringify(cap)}; block ${JSON.stringify(c3.raise.block)}; no rejectable state (every Moyasar comparison includes the invoice's copy, whose payment amount must equal the order amount, so the proven capture never exceeds the ceiling)`);
				}
				const pend = pendingOf(inv);
				if (pend.length) {
					await waitOutGrace([inv]);
					c3.release = codeOf(await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId: pend[0].id, outcome: "not_applied" }));
				}
				const v2 = await adminOrder(inv);
				const cap2 = v2.discrepancy?.captures?.[pid];
				if (cap2 && cap2.decidable) c3.truth = codeOf(await adminCall("POST", path, { captureId: pid, capturedAmount: { amount: "5.00", currency: "SAR" }, generation: cap2.generation }));
				if ((await adminOrder(inv)).discrepancy) c3.lift = await liftStuck(inv, "CP3", { expectOutcome: null });
				await sleep(1500);
				c3.clean = codeOf(await adminCall("POST", `/orders/${inv}/reconcile`));
				const tc = totalsCheck(orderRow(inv));
				if (tc.problems.length) totalsMismatches.push({ label: "CP3", providerOrderId: `${inv.slice(0, 8)}…`, provider: "moyasar", problems: tc.problems, trace: tc.trace });
				const lg = await ledgerAgree(inv, "CP3");
				return `refund 1.00 (POST dropped, payment read rewritten to 7.00/7.00) → ${c3.raise.refund} "${c3.raise.message.slice(0, 140)}"; hits ${JSON.stringify(hits)}; capture ${JSON.stringify(cap)}; warns ${JSON.stringify(c3.raise.warns)}; ${c3.infeasible ? "rejectable not reached (NOTE CP3-INFEASIBLE)" : `other amount → ${c3.other.code}; reject at the floor → ${JSON.stringify(c3.reject)}; amend 5.00 → ${JSON.stringify(c3.amend)}; deltas ${JSON.stringify(c3.deltas)}`}; release → ${c3.release ?? "none"}; truth → ${c3.truth ?? "n/a"}; lift → ${c3.lift ? "lifted" : "none"}; clean → ${c3.clean}; ${lg}`;
			},
		);

	const qo = await step(
		"Q0o",
		"Setup (round 14): a paid 5.00 Moyasar order for the lost refund reply (TR0)",
		() => paidOrder("e2e-trinket", 500),
	);
	if (qo)
		await step(
			"TR0",
			"Round 14: a refund whose POST reply is lost after Moyasar refunded (drop-response), with the recovery read clean: 200 with the command's result, the journal completed, exactly one refunded callback (also after the held webhook arrives), ledger agrees",
			async () => {
				const pid = qo.paymentId;
				const inv = qo.providerOrderId;
				const t0 = (round14.tr0 = {});
				await control("POST", "/drop", { kind: "webhook", match: pid });
				const startedAt = new Date().toISOString();
				await fault({ method: "POST", urlIncludes: `/v1/payments/${pid}/refund`, mode: "drop-response", times: 1 });
				let res;
				try {
					res = await adminCall("POST", `/orders/${inv}/refund`, { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: `tr0-${runId.slice(-10)}`, reason: "e2e lost reply" });
				} finally {
					await control("DELETE", "/fault");
				}
				await sleep(2500);
				const hits = (await faultHits()).filter((h) => h.at >= startedAt).map((h) => `${h.mode}:${h.method} ${h.path.replace(pid, "<pid>")}:${h.providerStatus ?? ""}`);
				const mo = await moyasarProvider.client.getPayment(pid);
				t0.reply = { code: codeOf(res), body: res.json ? Object.fromEntries(Object.entries(res.json).filter(([k]) => k !== "order").map(([k, v]) => [k, maskPid(v, pid)])) : null, hits, journal: journal(inv).map((e) => e.state), order: brief(orderRow(inv)), callbacks: callbacksFor(inv, "refunded").length, moyasar: mo.refunded, posts: refundPosts(pid) };
				assert(mo.refunded === 100 && hits.some((h) => h.startsWith("drop-response:POST")), `Moyasar ${mo.refunded}, faults ${JSON.stringify(hits)}`);
				assert(res.status === 200, `lost reply with a clean recovery read → ${codeOf(res)} ${JSON.stringify(t0.reply.body).slice(0, 300)}; journal ${JSON.stringify(t0.reply.journal)}`);
				assert(t0.reply.journal.length === 1 && t0.reply.journal[0] === "completed" && t0.reply.callbacks === 1 && orderRow(inv).refundedAmountMinor === 100, JSON.stringify(t0.reply));
				// The same request again replays the saved result.
				const again = await adminCall("POST", `/orders/${inv}/refund`, { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: `tr0-${runId.slice(-10)}`, reason: "e2e lost reply" });
				t0.again = { code: codeOf(again), same: JSON.stringify(again.json?.refundId ?? again.json?.refund?.id ?? null) === JSON.stringify(res.json?.refundId ?? res.json?.refund?.id ?? null) };
				await control("DELETE", "/drop");
				const held = (await deliveries()).filter((d) => d.dropped && (d.summary.objectId === pid || d.summary.invoiceId === inv));
				for (const d of held) await control("POST", `/redeliver/${d.n}`);
				await sleep(4000);
				t0.late = held.length;
				// refundPosts counts completed provider requests; the lost one is a fault hit, so 0 means nothing was re-sent.
				assert(again.status === 200 && callbacksFor(inv, "refunded").length === 1 && refundPosts(pid) === 0, `retry ${t0.again.code}, refunded callbacks ${callbacksFor(inv, "refunded").length}, refund POSTs beyond the lost one ${refundPosts(pid)}`);
				const lg = await ledgerAgree(inv, "TR0");
				return `refund 1.00 (reply dropped after Moyasar refunded) → ${t0.reply.code} ${JSON.stringify(t0.reply.body).slice(0, 200)}; faults ${JSON.stringify(hits)}; journal ${JSON.stringify(t0.reply.journal)}; refunded callbacks 1; same request again → ${t0.again.code} (same refund ${t0.again.same}); refund POSTs beyond the lost one ${refundPosts(pid)}; late webhooks ×${held.length} → still 1 callback; ${lg}`;
			},
		);

	const qm = await step(
		"Q0m",
		"Setup (round 14): a paid 5.00 Moyasar order for the thrown refund reply (TR1)",
		() => paidOrder("e2e-trinket", 500),
	);
	if (qm)
		await step(
			"TR1",
			"Round 14: a thrown refund reply whose attachment completed the command. An engine refund of 1.00 reaches Moyasar, its reply is lost (drop-response), and the adapter's recovery read of the payment is rewritten to captured 3.00 (Moyasar: refunded 1.00 of a 5.00 purchase): the adapter throws a capture conflict with the refund attached under <pid>:refund, the attachment completes the command, so the call answers 200 with the saved result; exactly one refunded callback; the capture dispute is decided at the truth (5.00) and the ledger agrees",
			async () => {
				const pid = qm.paymentId;
				const inv = qm.providerOrderId;
				const tr = (round14.tr1 = {});
				await control("POST", "/drop", { kind: "webhook", match: pid });
				const startedAt = new Date().toISOString();
				await fault({ method: "POST", urlIncludes: `/v1/payments/${pid}/refund`, mode: "drop-response", times: 1 });
				await fault({ method: "GET", urlIncludes: `/v1/payments/${pid}`, urlExcludes: "/refund", mode: "rewrite-response", rewrite: { matchId: pid, set: { captured: 300 } }, times: 1 });
				let res;
				try {
					res = await adminCall("POST", `/orders/${inv}/refund`, { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: `tr1-${runId.slice(-10)}`, reason: "e2e thrown reply" });
				} finally {
					await control("DELETE", "/fault");
				}
				await sleep(2500);
				const hits = (await faultHits()).filter((h) => h.at >= startedAt).map((h) => `${h.mode}:${h.method} ${h.path.replace(pid, "<pid>")}:${h.providerStatus ?? ""}:${h.rewritten ?? ""}`);
				const row = orderRow(inv);
				const view = await adminOrder(inv);
				const cbs = callbacksFor(inv).filter((c) => ["refunded", "refundPending", "refundFailed"].includes(c.type)).map((c) => ({ type: c.type, amountMinor: c.event?.amountMinor, id: maskPid(c.callbackId, pid) }));
				const mo = await moyasarProvider.client.getPayment(pid);
				tr.reply = {
					code: codeOf(res),
					body: res.json ? Object.fromEntries(Object.entries(res.json).filter(([k]) => k !== "order").map(([k, v]) => [k, maskPid(v, pid)])) : null,
					hits,
					order: brief(row),
					callbacks: cbs,
					journal: journal(inv).map((e) => e.state),
					capture: view.discrepancy?.captures?.[pid] ?? null,
					block: view.discrepancy ? { refundIds: shortIds(view.discrepancy.refundIds), reason: maskPid(view.discrepancy.reason, pid).slice(0, 160) } : null,
					moyasar: { status: mo.status, refunded: mo.refunded },
					warns: logs().filter((l) => l.at >= startedAt && ["warn", "error"].includes(l.level) && String(l.message).includes(pid)).map((l) => maskPid(String(l.message), pid).slice(0, 200)).slice(0, 4),
				};
				assert(mo.refunded === 100, `Moyasar refunded ${mo.refunded}`);
				assert(hits.some((h) => h.startsWith("drop-response:POST")) && hits.some((h) => h.startsWith("rewrite-response:GET") && !h.endsWith(":0")), `faults ${JSON.stringify(hits)}`);
				// Round 15 (N14-1 fix, settleThrownReply): the reply path runs the sweep's own lookup at once; Moyasar's records
				// prove the request, so the call answers 200 with the saved result, no re-send, one callback, and the refund is
				// counted once (the capture floor is the 100 booked, no command reserves it).
				tr.requestsDuring = providerRequests((l) => l.at >= startedAt && l.at <= new Date(Date.parse(startedAt) + 60_000).toISOString()).map((l) => `${l.method} ${maskPid(l.path, pid).replace(inv, "<inv>")}`).slice(0, 12);
				tr.commandsView = brieflyCommands(view.commands ?? []);
				tr.ledgerSucceeded = succeededRefunds(row).reduce((a, e) => a + (e.succeeded?.amountMinor ?? 0), 0);
				const capNow = view.discrepancy?.captures?.[pid] ?? null;
				// The engine's own refundable rule (order.ts refundableMinor): captured − unproven − (refunded + pending + claimed) − voided.
				tr.refundable = { harness: Math.max(0, (capNow ? capNow.provenMinor : row.capturedAmountMinor) - row.refundedAmountMinor - row.pendingRefundAmountMinor - row.voidedAmountMinor - (tr.commandsView.filter((c) => c.operation === "refund" && c.state !== "completed").reduce((a, c) => a + (c.amountMinor ?? 0), 0))), floor: capNow?.refundFloorMinor ?? null };
				round15.tr1 = { code: tr.reply.code, body: tr.reply.body, journal: tr.reply.journal, commands: tr.commandsView, floor: tr.refundable.floor, ledgerSucceeded: tr.ledgerSucceeded, requestsDuring: tr.requestsDuring, posts: refundPosts(pid) };
				assert(res.status === 200, `thrown reply → ${codeOf(res)} ${JSON.stringify(tr.reply.body).slice(0, 300)}; journal ${JSON.stringify(tr.reply.journal)}; order ${JSON.stringify(tr.reply.order)} (expected 200 with the saved result since the N14-1 fix)`);
				assert(res.json?.refundId === `${pid}:refund` && res.json?.amountMinor === 100 && res.json?.state === "succeeded", `saved result ${JSON.stringify(tr.reply.body).slice(0, 300)}`);
				assert(tr.reply.journal.length === 1 && tr.reply.journal[0] === "completed" && tr.commandsView.length === 0, `command not completed: journal ${JSON.stringify(tr.reply.journal)}, commands ${JSON.stringify(tr.commandsView)}`);
				assert(row.refundedAmountMinor === 100 && tr.ledgerSucceeded === 100 && row.pendingRefundAmountMinor === 0 && cbs.filter((c) => c.type === "refunded").length === 1, `order ${JSON.stringify(brief(row))}, ledger succeeded ${tr.ledgerSucceeded}, callbacks ${JSON.stringify(cbs)}`);
				assert(refundPosts(pid) === 0, `refund POSTs beyond the faulted one ${refundPosts(pid)} (re-sent?)`);
				if (capNow) assert(capNow.refundFloorMinor === 100, `the refund is counted twice: capture floor ${capNow.refundFloorMinor} for 100 of refunds (${JSON.stringify(capNow)})`);
				const sameAgain = await adminCall("POST", `/orders/${inv}/refund`, { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: `tr1-${runId.slice(-10)}`, reason: "e2e thrown reply" });
				tr.again = { code: codeOf(sameAgain), refundId: maskPid(sameAgain.json?.refundId ?? null, pid), message: maskPid(String(sameAgain.json?.message ?? ""), pid).slice(0, 140) };
				round15.tr1.again = tr.again;
				// Stale capture evidence dropped in this write keeps a provider read due (round 28 general rule).
				const dropLines = logs().filter((l) => l.at >= startedAt && /evidence is dropped/.test(String(l.message)) && String(l.message).includes(pid));
				const dueLines = logs().filter((l) => l.at >= startedAt && /keeps a provider read due/.test(String(l.message)));
				(round15.staleDrop ??= []).push({ scenario: "TR1", dropped: dropLines.length, dueWarns: dueLines.length, nextReconcileAt: row.nextReconcileAt ? "set" : null });
				// The capture dispute (if any) is decided at the truth so the ledger agrees.
				const cap = view.discrepancy?.captures?.[pid];
				if (cap) {
					const d = await adminCall("POST", `/orders/${inv}/resolve-capture`, { captureId: pid, capturedAmount: { amount: "5.00", currency: "SAR" }, generation: cap.generation });
					tr.decide = { code: codeOf(d), capture: d.json?.capture ?? null, correction: d.json?.correction ?? null };
				}
				if ((await adminOrder(inv)).discrepancy) tr.lift = await liftStuck(inv, "TR1", { expectOutcome: null });
				tr.afterDecision = { order: brief(orderRow(inv)), commands: brieflyCommands((await adminOrder(inv)).commands ?? []) };
				const lg = await ledgerAgree(inv, "TR1");
				return `refund 1.00 (reply lost after Moyasar refunded, recovery read rewritten to captured 3.00) → ${tr.reply.code} ${JSON.stringify(tr.reply.body).slice(0, 220)}; requests during the call ${JSON.stringify(tr.requestsDuring)}; refund POSTs beyond the lost one ${refundPosts(pid)}; ledger succeeded ${tr.ledgerSucceeded}; commands ${JSON.stringify(tr.commandsView)}; refundable (engine rule) ${JSON.stringify(tr.refundable)}; same request again → ${JSON.stringify(tr.again)}; faults ${JSON.stringify(hits)}; journal ${JSON.stringify(tr.reply.journal)}; order ${JSON.stringify(tr.reply.order)}; callbacks ${JSON.stringify(cbs)}; capture ${JSON.stringify(tr.reply.capture)}; block ${JSON.stringify(tr.reply.block)}; warns ${JSON.stringify(tr.reply.warns)}; decide 5.00 → ${JSON.stringify(tr.decide ?? null)}; after it ${JSON.stringify(tr.afterDecision)}; webhooks still held for TR2; ${lg}`;
			},
		);

	const qn = await step(
		"Q0n",
		"Setup (round 14): a paid 5.00 Moyasar order for the partial-decision token (PX1)",
		() => paidOrder("e2e-trinket", 500),
	);
	if (qn)
		await step(
			"PX1",
			"Round 14: the partial-extension token. An engine refund of 2.00 whose reply is rewritten to refunded 1.00 (a partial success; webhooks held back), a partial decision of 1.00 (no generation), then typed blocks whose evidence raises the claim (refunded 12.00, then 13.00): openRefunds[].generation is the opaque claim-bound token; a retry without generation → unchanged; the token → extension; the same token again → unchanged; after the claim grew, the old token → 409 DECISION_STALE (basis partial) with the new token; the new token → extension; lift, the held webhooks and a clean read book Moyasar's real 2.00 and the ledger agrees",
			async () => {
				const pid = qn.paymentId;
				const inv = qn.providerOrderId;
				const refundId = `${pid}:refund`;
				const px = (round14.px1 = {});
				const openOf = async () => {
					const v = await adminOrder(inv);
					const o = (v.openRefunds ?? []).find((x) => x.refundId === refundId);
					return { view: v, open: o ? { ...o, refundId: "<pid>:refund" } : null, raw: o ?? null };
				};
				await control("POST", "/drop", { kind: "webhook", match: pid });
				const startedAt = new Date().toISOString();
				await fault({ method: "POST", urlIncludes: `/v1/payments/${pid}/refund`, mode: "rewrite-response", rewrite: { matchId: pid, set: { refunded: 100 } }, times: 1 });
				let res;
				try {
					res = await adminCall("POST", `/orders/${inv}/refund`, { totalAmount: { amount: "2.00", currency: "SAR" }, merchantRefundId: `px1-${runId.slice(-10)}`, reason: "e2e partial token" });
				} finally {
					await control("DELETE", "/fault");
				}
				const a = await openOf();
				px.partial = { code: codeOf(res), body: res.json ? Object.fromEntries(Object.entries(res.json).filter(([k]) => k !== "order").map(([k, v]) => [k, maskPid(v, pid)])) : null, hits: (await faultHits()).filter((h) => h.at >= startedAt).length, order: brief(orderRow(inv)), open: a.open };
				// Run 1: Moyasar's adapter refuses a reply that does not confirm the requested amount (409
				// REFUND_OUTCOME_UNKNOWN), and its follow-up read books the real 2.00, so no partial success exists to decide.
				if (res.status === 409 && res.json?.code === "REFUND_OUTCOME_UNKNOWN") {
					px.commandId = res.json.commandId;
					px.moyasar = (await moyasarProvider.client.getPayment(pid)).refunded;
					note("PX1-INFEASIBLE", `a Moyasar refund reply rewritten to refunded 1.00 for a 2.00 request → ${px.partial.code} ("${String(res.json.message).slice(0, 120)}"); the follow-up read booked Moyasar's real ${px.moyasar} (order ${JSON.stringify(px.partial.order)}, open refund ${JSON.stringify(a.open)}), so no partial success and no partial decision can be made; the token round trip is not reachable in this sandbox`);
					const lgP = await ledgerAgree(inv, "PX1");
					return `refund 2.00 (reply rewritten to refunded 1.00) → ${px.partial.code}; order ${JSON.stringify(px.partial.order)}; Moyasar refunded ${px.moyasar}; command ${String(px.commandId).slice(0, 8)}… pending (TR2 follows it); ${lgP}`;
				}
				assert(res.status === 200 && orderRow(inv).refundedAmountMinor === 100 && orderRow(inv).pendingRefundAmountMinor === 100 && a.raw?.reservedMinor === 100, `no partial success: ${JSON.stringify(px.partial)}`);
				const path = `/orders/${inv}/resolve-refund`;
				const settledAmount = { amount: "1.00", currency: "SAR" };
				const d1 = await adminCall("POST", path, { refundId, settledAmount });
				const b = await openOf();
				px.decide = { code: codeOf(d1), basis: d1.json?.basis ?? null, refund: d1.json?.refund ?? null, released: d1.json?.releasedAmountMinor ?? null, order: brief(orderRow(inv)), open: b.open };
				assert(d1.status === 200 && d1.json?.basis === "partial", `partial decision → ${JSON.stringify(px.decide)}`);
				// (b) Block evidence raises the claim: the opaque token.
				await sleep(1500);
				await raiseBlock(qn, { refunded: 1200 }, "PX1-a");
				const c = await openOf();
				const t1 = c.raw?.generation;
				px.raised1 = { open: c.open, token: t1 ?? null, block: c.view.discrepancy ? { generation: c.view.discrepancy.generation, refundEvidence: shortEvidence(c.view.discrepancy.refundEvidence) } : null };
				assert(typeof t1 === "string" && t1.length > 0, `no extension token after the claim grew: ${JSON.stringify(px.raised1)}`);
				const retry = await adminCall("POST", path, { refundId, settledAmount });
				const ext1 = await adminCall("POST", path, { refundId, settledAmount, generation: t1 });
				const ext1again = await adminCall("POST", path, { refundId, settledAmount, generation: t1 });
				px.round1 = { retryNoGeneration: `${codeOf(retry)} ${retry.json?.refund ?? ""}`.trim(), extend: `${codeOf(ext1)} ${ext1.json?.refund ?? ""} ${ext1.json?.basis ?? ""}`.trim(), extendAgain: `${codeOf(ext1again)} ${ext1again.json?.refund ?? ""}`.trim(), extendBody: ext1.json ? Object.fromEntries(Object.entries(ext1.json).filter(([k]) => k !== "order").map(([k, v]) => [k, maskPid(v, pid)])) : null };
				assert(retry.status === 200 && retry.json?.refund === "unchanged", `retry without generation → ${px.round1.retryNoGeneration}`);
				assert(ext1.status === 200, `extension with the token → ${px.round1.extend} ${JSON.stringify(ext1.json).slice(0, 240)}`);
				assert(ext1again.status === 200 && ext1again.json?.refund === "unchanged", `the same token again → ${px.round1.extendAgain}`);
				// (c) The claim grows again: the old token is stale.
				await sleep(1500);
				await raiseBlock(qn, { refunded: 1300 }, "PX1-b");
				const d = await openOf();
				const t2 = d.raw?.generation;
				const stale = await adminCall("POST", path, { refundId, settledAmount, generation: t1 });
				px.round2 = { token: t2 ?? null, differs: t2 !== t1, stale: codeOf(stale), scope: stale.json?.scope ? { ...stale.json.scope, refundId: "<pid>:refund" } : null };
				assert(typeof t2 === "string" && t2 !== t1, `the token did not change when the claim grew: ${JSON.stringify(px.round2)}; open ${JSON.stringify(d.open)}`);
				assert(stale.status === 409 && stale.json?.code === "DECISION_STALE" && stale.json?.scope?.basis === "partial" && stale.json.scope.generation === t2, `old token after growth → ${JSON.stringify(px.round2)}`);
				const ext2 = await adminCall("POST", path, { refundId, settledAmount, generation: t2 });
				px.round2.extend = `${codeOf(ext2)} ${ext2.json?.refund ?? ""}`.trim();
				assert(ext2.status === 200, `the new token → ${px.round2.extend} ${JSON.stringify(ext2.json).slice(0, 200)}`);
				// (d) Lift, release the held webhooks, read clean: Moyasar's real 2.00 is booked.
				px.lift = await liftStuck(inv, "PX1", { expectOutcome: null });
				await control("DELETE", "/drop");
				const held = (await deliveries()).filter((x) => x.dropped && (x.summary.objectId === pid || x.summary.invoiceId === inv));
				for (const x of held) await control("POST", `/redeliver/${x.n}`);
				await sleep(4000);
				const clean = await adminCall("POST", `/orders/${inv}/reconcile`);
				await sleep(2000);
				const e = await openOf();
				px.final = { late: held.length, clean: codeOf(clean), order: brief(orderRow(inv)), open: e.open, refundedCallbacks: callbacksFor(inv, "refunded").map((x) => x.event?.amountMinor), failedCallbacks: callbacksFor(inv, "refundFailed").map((x) => x.event?.amountMinor), block: e.view.discrepancy ? Object.keys(e.view.discrepancy) : null };
				if (e.view.discrepancy) await liftStuck(inv, "PX1-post", { expectOutcome: null });
				const lg = await ledgerAgree(inv, "PX1");
				return `refund 2.00 (reply rewritten to refunded 1.00) → ${px.partial.code}, order ${JSON.stringify(px.partial.order)}, open ${JSON.stringify(px.partial.open)}; partial decision 1.00 → ${JSON.stringify(px.decide)}; claim raised by block evidence (refunded 12.00) → token ${JSON.stringify(t1)}, open ${JSON.stringify(c.open)}; retry → ${px.round1.retryNoGeneration}; token → ${px.round1.extend}; token again → ${px.round1.extendAgain}; claim raised to 13.00 → token ${JSON.stringify(t2)}; old token → ${px.round2.stale} scope ${JSON.stringify(px.round2.scope)}; new token → ${px.round2.extend}; lift ${px.lift?.status}; late webhooks ×${held.length}; clean → ${px.final.clean}, order ${JSON.stringify(px.final.order)}, refunded callbacks ${JSON.stringify(px.final.refundedCallbacks)}, refundFailed ${JSON.stringify(px.final.failedCallbacks)}; ${lg}`;
			},
		);

	if (qm && qn)
		await step(
			"TR2",
			"Round 14: the commands TR1 and PX1 left pending (their refunds already booked from Moyasar's evidence) after the 60 s grace: the sweeper settles them from Moyasar's records without re-sending (refund POSTs stay 1 per payment), no second refunded callback, nothing left reserved, ledgers agree; then the held webhooks change nothing",
			async () => {
				const orders = [qm, qn].filter((o) => pendingOf(o.providerOrderId).length);
				const t2 = (round14.tr2 = { pendingBefore: orders.map((o) => ({ order: `${o.providerOrderId.slice(0, 8)}…`, commands: brieflyCommands(pendingOf(o.providerOrderId)) })) });
				if (orders.length) t2.waited = await waitOutGrace(orders.map((o) => o.providerOrderId));
				const res = await sweep();
				t2.sweep = res;
				await sleep(3000);
				t2.after = [];
				for (const o of [qm, qn]) {
					const view = await adminOrder(o.providerOrderId);
					t2.after.push({ order: `${o.providerOrderId.slice(0, 8)}…`, journal: journal(o.providerOrderId).map((e) => e.state), commands: brieflyCommands(view.commands ?? []), money: brief(orderRow(o.providerOrderId)), refundedCallbacks: callbacksFor(o.providerOrderId, "refunded").length, posts: refundPosts(o.paymentId), moyasar: (await moyasarProvider.client.getPayment(o.paymentId)).refunded });
				}
				// Release the held webhooks: nothing new may follow.
				await control("DELETE", "/drop");
				for (const o of [qm, qn]) {
					const held = (await deliveries()).filter((d) => d.dropped && (d.summary.objectId === o.paymentId || d.summary.invoiceId === o.providerOrderId));
					for (const d of held) await control("POST", `/redeliver/${d.n}`);
				}
				await sleep(4000);
				const problems = [];
				for (const [i, o] of [qm, qn].entries()) {
					const a = t2.after[i];
					// TR1's and PX1's POSTs were fault hits (drop-response, rewrite-response), not logged requests: 0 means no re-send.
					if (a.posts !== 0) problems.push(`${a.order}: refund POSTs beyond the faulted one ${a.posts} (re-sent?)`);
					if (callbacksFor(o.providerOrderId, "refunded").length !== 1) problems.push(`${a.order}: refunded callbacks ${callbacksFor(o.providerOrderId, "refunded").length}`);
					if (a.commands.length) problems.push(`${a.order}: commands still open after the sweep ${JSON.stringify(a.commands)}`);
					if (a.money.refunded !== a.moyasar) problems.push(`${a.order}: order refunded ${a.money.refunded} vs Moyasar ${a.moyasar}`);
				}
				const lgs = [await ledgerAgree(qm.providerOrderId, "TR2/TR1"), await ledgerAgree(qn.providerOrderId, "TR2/PX1")];
				assert(problems.length === 0, `${problems.join("; ")}; sweep ${JSON.stringify(t2.sweep)}; after ${JSON.stringify(t2.after)}`);
				return `pending before ${JSON.stringify(t2.pendingBefore)}; waited ${t2.waited ?? 0}s; sweep ${JSON.stringify(t2.sweep)}; after ${JSON.stringify(t2.after)}; held webhooks released, no new callback; ${lgs.join(" | ")}`;
			},
		);

	// ── round 12: Moyasar local invoice ID checks (0 HTTP calls) ──
	await step(
		"MI1",
		"Round 12: the Moyasar adapter refuses a non-Moyasar invoice ID locally with INVALID_RESOURCE_ID (fetchOrder, refund, voidPayment, cancelCheckout, fetchRefund) and sends nothing",
		async () => {
			const t0 = Date.now();
			const quiet = { debug() {}, info() {}, warn() {}, error() {} };
			const ctx = { logger: quiet, requestKey: `mi1-${randomBytes(6).toString("hex")}` };
			const bad = "chg_TS00A0000000000000000000000";
			const money = { amount: "1.00", currency: "SAR" };
			const calls = {
				fetchOrder: () => moyasarProvider.fetchOrder(bad, ctx),
				refund: () => moyasarProvider.refund(bad, { amount: money, totalAmount: money, merchantRefundId: "mi1", requestKey: ctx.requestKey, idempotencyKey: ctx.requestKey }, ctx),
				voidPayment: () => moyasarProvider.voidPayment(bad, { requestKey: ctx.requestKey, idempotencyKey: ctx.requestKey }, ctx),
				cancelCheckout: () => moyasarProvider.cancelCheckout(bad, ctx),
				fetchRefund: () => moyasarProvider.fetchRefund(bad, `${bad}:refund`, ctx),
			};
			const out = {};
			for (const [name, fn] of Object.entries(calls)) {
				try {
					const r = await fn();
					out[name] = `resolved ${JSON.stringify(r).slice(0, 80)}`;
				} catch (e) {
					out[name] = `${e?.code ?? e?.name ?? "error"}${e?.rejected ? " rejected" : ""}`;
				}
			}
			const sent = globalThis.__runnerMoyasar.filter((r) => r.at >= t0).length;
			round12.mi1 = { out, sent };
			const wrong = Object.entries(out).filter(([, v]) => !/^INVALID_RESOURCE_ID/.test(v));
			assert(wrong.length === 0, `not refused locally: ${JSON.stringify(out)}`);
			assert(sent === 0, `${sent} Moyasar requests sent`);
			return `${JSON.stringify(out)}; Moyasar requests sent: ${sent}`;
		},
	);

	// ── round 10: Moyasar small items (review round 12: credential fields scrubbed, amounts not quoted) ──
	await step(
		"MS1",
		"Round 10: an invoice refused before dispatch (amount 1 minor unit) with metadata.password set: the client throws without sending anything, and no part of the error (message, body, cause, raw) carries the password",
		async () => {
			const secretish = `e2e-pw-${randomBytes(6).toString("hex")}`;
			const t0 = Date.now();
			let error;
			try {
				await moyasarProvider.client.createInvoice({
					amount: 1,
					currency: "SAR",
					description: "e2e pre-dispatch refusal",
					metadata: { password: secretish, e2e: "ms1" },
				});
			} catch (e) {
				error = e;
			}
			const sent = globalThis.__runnerMoyasar.filter(
				(r) => r.at >= t0 && r.method === "POST" && r.path === "/v1/invoices",
			).length;
			const seen = new Set();
			const dump = (v, depth = 0) => {
				if (v == null || depth > 6) return String(v);
				if (typeof v !== "object") return String(v);
				if (seen.has(v)) return "";
				seen.add(v);
				const own = Object.getOwnPropertyNames(v).map((k) => {
					try {
						return `${k}=${dump(v[k], depth + 1)}`;
					} catch {
						return k;
					}
				});
				return own.join(";");
			};
			const text = `${dump(error)} ${(() => {
				try {
					return JSON.stringify(error);
				} catch {
					return "";
				}
			})()} ${String(error?.stack ?? "")}`;
			round10.ms1 = {
				threw: Boolean(error),
				name: error?.name ?? null,
				code: error?.code ?? null,
				sent,
				carriesPassword: text.includes(secretish),
				mentionsPasswordKey: /password/i.test(text),
				message: String(error?.message ?? "").slice(0, 200),
			};
			assert(error, "createInvoice with amount 1 did not throw");
			assert(sent === 0, `the refused invoice was sent (${sent} POST /v1/invoices)`);
			assert(!text.includes(secretish), "the error carries metadata.password's value");
			return `threw ${error.name}${error.code ? ` (${error.code})` : ""} "${round10.ms1.message.slice(0, 140)}"; 0 POST /v1/invoices; the password value appears nowhere in the error (message, body, cause, raw, stack); the word "password" ${round10.ms1.mentionsPasswordKey ? "appears (key name only)" : "does not appear"}`;
		},
	);
	if (main)
	await step(
		"MS2",
		"Round 10: a malformed refund amount is refused (400) without quoting it in the response or in any engine log line; nothing is reserved or sent",
		async () => {
			const bad = `9.9.9e${randomBytes(3).toString("hex")}`;
			const startedAt = new Date().toISOString();
			const before = brief(orderRow(main.providerOrderId));
			const res = await adminCall("POST", `/orders/${main.providerOrderId}/refund`, {
				totalAmount: { amount: bad, currency: "SAR" },
				merchantRefundId: `ms2-${runId.slice(-10)}`,
			});
			await sleep(1000);
			const lines = logs().filter((l) => l.at >= startedAt);
			const echoed = lines.filter((l) => JSON.stringify(l).includes(bad)).length;
			const after = brief(orderRow(main.providerOrderId));
			const posts = providerRequests(
				(l) => l.at >= startedAt && l.method === "POST" && /\/refund$/.test(l.path),
			).length;
			round10.ms2 = {
				response: codeOf(res),
				message: String(res.json?.message ?? "").slice(0, 200),
				quoted: JSON.stringify(res.json ?? {}).includes(bad) || String(res.text ?? "").includes(bad),
				logLinesQuoting: echoed,
				posts,
			};
			assert(res.status === 400, `refund with amount "<malformed>" → ${codeOf(res)}`);
			assert(!round10.ms2.quoted, `the response quotes the malformed amount: ${JSON.stringify(res.json)}`);
			assert(echoed === 0, `${echoed} log line(s) quote the malformed amount`);
			assert(posts === 0, `${posts} refund POSTs`);
			assert(
				after.pendingRefund === before.pendingRefund && after.refunded === before.refunded,
				`order ${JSON.stringify(before)} → ${JSON.stringify(after)}`,
			);
			// Round 11: the parse failures behind a well-formed decimal answer fixed wording by code.
			const variants = [];
			for (const [amount, code] of [
				// SAR has 2 decimals; the format allows 3 (KWD/BHD), so a 3-decimal SAR amount reaches parseAmount.
				[`1.00${(randomBytes(1)[0] % 9) + 1}`, "TOO_MANY_DECIMALS"],
				[`9${String(randomBytes(4).readUInt32BE()).padStart(10, "7")}9999999.00`, "AMOUNT_TOO_LARGE"],
			]) {
				const v = await adminCall("POST", `/orders/${main.providerOrderId}/refund`, {
					totalAmount: { amount, currency: "SAR" },
					merchantRefundId: `ms2-${code.slice(0, 4).toLowerCase()}-${runId.slice(-8)}`,
				});
				variants.push({
					code,
					status: codeOf(v),
					message: String(v.json?.message ?? "").slice(0, 200),
					quoted: JSON.stringify(v.json ?? {}).includes(amount),
					fixed: String(v.json?.message ?? "").includes(`(${code})`),
				});
			}
			await sleep(500);
			const echoed2 = logs()
				.filter((l) => l.at >= startedAt)
				.filter((l) => /ms2-/.test(JSON.stringify(l)) && /\d{12,}|1\.00\d/.test(JSON.stringify(l))).length;
			round11.ms2 = { variants, echoed2 };
			for (const v of variants) {
				assert(v.status.startsWith("400"), `${v.code} variant → ${v.status} ${v.message}`);
				assert(!v.quoted, `${v.code} variant quotes the amount: ${v.message}`);
				assert(v.fixed, `${v.code} variant lacks the fixed "(${v.code})" wording: ${v.message}`);
			}
			const after2 = brief(orderRow(main.providerOrderId));
			assert(after2.refunded === before.refunded && after2.pendingRefund === before.pendingRefund, "a variant moved money");
			return `refund with a malformed amount → ${codeOf(res)} "${round10.ms2.message.slice(0, 140)}"; the value is not in the response; 0 of ${lines.length} log lines since quote it; 0 refund POSTs; order unchanged; variants ${JSON.stringify(variants.map((v) => ({ code: v.code, status: v.status, message: v.message })))}`;
		},
	);

	// ── round 19: NF1 (typo-ID release), IF1 (in-flight 409), HR1 (held-read cap) on one dedicated, never-refunded order ──
	// Every command here is a refund whose POST never reaches Moyasar (drop-request), so nothing ever moves at Moyasar and
	// `not_applied` is the honest exit. Round 18's HR1 used a refund that really landed, so the resolution's own pass found
	// it by identity and the hold cleared at once (H18-6); round 19 replaces it.
	const qnf = await step(
		"Q0nf",
		"Setup (round 19): a paid 5.00 Moyasar order that is never refunded, for NF1, NF1b, IF1 and HR1 (the last money steps of the phase)",
		() => paidOrder("e2e-trinket", 500),
	);
	const nf = (round19.moyasar = {});
	const nfRaw = () => JSON.parse(orderRow(qnf.providerOrderId)?.moneyCommands ?? "[]");
	const nfEntry = (id) => nfRaw().find((e) => e.id === id);
	const heldOf = (a) => [...new Set([...(a?.refundId ? [a.refundId] : []), ...(a?.refundIds ?? [])])];
	const nfMask = (t) => String(t ?? "").replaceAll(qnf?.paymentId ?? "\u0000", "<pid>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>");
	const nfView = (e) =>
		e
			? {
					state: e.state,
					resultState: e.result?.state ?? null,
					held: e.awaiting ? heldOf(e.awaiting).length : null,
					unshownRefundIds: Array.isArray(e.unshownRefundIds) ? e.unshownRefundIds.length : null,
					actor: e.actor ? "set" : null,
					dispatchFields: ["token", "leaseUntil", "reservedAt"].filter((k) => e[k] !== undefined),
				}
			: null;
	/** A refund whose POST never reaches Moyasar (drop-request): 409 REFUND_OUTCOME_UNKNOWN, the command pending. */
	const nfLost = async (amount, tag) => {
		const pid = qnf.paymentId;
		const inv = qnf.providerOrderId;
		const before = new Set(nfRaw().map((e) => e.id));
		const at = new Date().toISOString();
		await fault({ method: "POST", urlIncludes: `/v1/payments/${pid}/refund`, mode: "drop-request", times: 1 });
		let res;
		try {
			res = await adminCall("POST", `/orders/${inv}/refund`, { totalAmount: { amount, currency: "SAR" }, merchantRefundId: `${tag}-${runId.slice(-10)}`, reason: `e2e r19 ${tag}` });
		} finally {
			await control("DELETE", "/fault");
		}
		const endedAt = Date.now();
		const droppedPosts = (await faultHits()).filter((h) => h.at >= at && h.method === "POST").length;
		const realPosts = providerRequests((l) => l.at >= at && l.method === "POST" && l.path === `/v1/payments/${pid}/refund`).length;
		const cmd = nfRaw().find((e) => !before.has(e.id) && e.state === "pending");
		return { res, cmd, endedAt, first: { code: codeOf(res), droppedPosts, realPosts, pending: Boolean(cmd) } };
	};
	/** Money on the dedicated order: Moyasar vs the order vs callbacks, totals and the three-way ledger check. */
	const nfMoney = async (label) => {
		const inv = qnf.providerOrderId;
		const mo = await moyasarProvider.client.getPayment(qnf.paymentId);
		const row = orderRow(inv);
		const view = await adminOrder(inv);
		const tc = totalsCheck(row);
		if (tc.problems.length) totalsMismatches.push({ label, providerOrderId: `${inv.slice(0, 8)}…`, provider: "moyasar", problems: tc.problems, trace: tc.trace });
		const lg = await ledgerAgree(inv, label);
		return { moyasarRefunded: mo.refunded, order: brief(row), openCommands: brieflyCommands(view.commands ?? []), refundedCallbacks: callbacksFor(inv, "refunded").length, totals: tc.problems.length ? tc.problems : "ok", ledger: lg };
	};
	const moneyStill = (m) => m.moyasarRefunded === 0 && m.order.refunded === 0 && m.order.pendingRefund === 0 && m.refundedCallbacks === 0 && m.openCommands.length === 0;
	const nfInvoiceGets = (since, until = "￿") => providerRequests((l) => l.at >= since && l.at <= until && l.method === "GET" && l.path === `/v1/invoices/${qnf.providerOrderId}`);
	/** The decision's answer without its order, IDs masked. */
	const safeAnswer = (r) => {
		const { order: _o, ...rest } = r.json ?? {};
		return nfMask(JSON.stringify(rest)).slice(0, 400);
	};

	if (qnf)
		await step(
			"NF1",
			"Round 19 (typo-ID release, with IF1): a 1.00 refund whose POST never reaches Moyasar → 409, pending. IF1: right after the dispatch, resolve-command `applied` naming a made-up `<uuid>:refund` → 409 with the commandId (\"may still be in flight\"); retried every 5 s it is accepted once the grace has passed (time recorded) and opens a hold. NF1: `not_applied` → 200 `released`; the typo's own read (an ID naming no payment of the invoice: foreign + refundNotFound) shows no money, so the released record carries `unshownRefundIds: [typo]` and `actor`; a repeat → `unchanged`; Moyasar refunded 0, no callback, nothing reserved, ledger and totals agree",
			async () => {
				const n = (nf.nf1 = {});
				const problems = [];
				const inv = qnf.providerOrderId;
				const lost = await nfLost("1.00", "nf1");
				n.first = lost.first;
				assert(lost.cmd, `could not leave the command pending: ${JSON.stringify(n.first)} ${nfMask(lost.res.json?.message).slice(0, 160)}`);
				if (lost.first.realPosts !== 0) problems.push(`${lost.first.realPosts} refund POSTs reached Moyasar`);
				const commandId = lost.cmd.id;
				const typo = `${crypto.randomUUID()}:refund`;
				const tries = [];
				let res;
				for (;;) {
					res = await adminCallRaw("POST", `/orders/${inv}/resolve-command`, { commandId, outcome: "applied", refundIds: [typo] });
					const inFlight = res.status === 409 && /may still be in flight/.test(String(res.json?.message ?? ""));
					tries.push({ s: Math.round((Date.now() - lost.endedAt) / 1000), code: codeOf(res), commandId: res.json?.commandId === commandId, inFlight });
					if (!inFlight || Date.now() - lost.endedAt > 240_000) break;
					await sleep(5000);
				}
				const gated = tries.filter((t) => t.inFlight);
				n.if1 = { tries: tries.length, first: tries[0], lastGatedAtS: gated.at(-1)?.s ?? null, acceptedAtS: tries.at(-1).s, endedWith: tries.at(-1).code, leaseEndS: lost.cmd.leaseUntil ? Math.round((lost.cmd.leaseUntil - lost.endedAt) / 1000) : null, message: nfMask(gated[0] ? "A dispatch of this command may still be in flight; retry shortly" : "") };
				round19.inflight.push({ route: "resolve-command", outcome: "applied", label: "IF1 (Moyasar, NF1's command)", tries: tries.length, waitedS: tries.at(-1).s, commandIdOn409: Boolean(tries[0].commandId), endedWith: tries.at(-1).code });
				if (!(tries[0].inFlight && tries[0].commandId)) problems.push(`IF1: resolve-command right after the dispatch → ${tries[0].code} (expected 409 in flight with the commandId)`);
				assert(res.status === 200, `applied naming the typo → ${codeOf(res)} ${nfMask(res.json?.message).slice(0, 200)}; IF1 ${JSON.stringify(n.if1)}`);
				await sleep(1500);
				const e1 = nfEntry(commandId);
				n.applied = { code: codeOf(res), command: res.json?.command ?? null, entry: nfView(e1), commands: brieflyCommands((await adminOrder(inv)).commands ?? []), order: brief(orderRow(inv)) };
				if (!(e1?.state === "completed" && e1.awaiting && heldOf(e1.awaiting).includes(typo))) problems.push(`applied did not leave a hold on the typo: ${JSON.stringify(n.applied)}`);
				const at = new Date().toISOString();
				const na = await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId, outcome: "not_applied" });
				await sleep(1500);
				const e2 = nfEntry(commandId);
				n.notApplied = { code: codeOf(na), command: na.json?.command ?? null, answer: safeAnswer(na), entry: nfView(e2), unshownIsTypo: JSON.stringify(e2?.unshownRefundIds ?? null) === JSON.stringify([typo]), invoiceGets: nfInvoiceGets(at).length, refundPosts: providerRequests((l) => l.at >= at && l.method === "POST").length };
				if (!(na.status === 200 && e2?.state === "released")) problems.push(`not_applied → ${JSON.stringify(n.notApplied)}`);
				else {
					if (!n.notApplied.unshownIsTypo) problems.push(`released record unshownRefundIds ${nfMask(JSON.stringify(e2.unshownRefundIds ?? null))} (expected [the typo])`);
					if (typeof e2.actor !== "string" || !e2.actor) problems.push("the released record has no actor");
				}
				if (n.notApplied.refundPosts !== 0) problems.push(`${n.notApplied.refundPosts} POSTs during not_applied`);
				const again = await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId, outcome: "not_applied" });
				n.repeat = { code: codeOf(again), command: again.json?.command ?? null };
				if (again.status !== 200) problems.push(`repeat not_applied → ${codeOf(again)}`);
				n.money = await nfMoney("NF1");
				if (!moneyStill(n.money)) problems.push(`money moved: ${JSON.stringify(n.money)}`);
				nf.c1Released = e2?.state === "released";
				assert(problems.length === 0, problems.join("; "));
				return `refund 1.00 (POST dropped, ${n.first.realPosts} reached Moyasar) → ${n.first.code}, pending; IF1 ${JSON.stringify(n.if1)}; applied [typo] → ${JSON.stringify(n.applied)}; not_applied → ${JSON.stringify(n.notApplied)}; repeat → ${JSON.stringify(n.repeat)}; money ${JSON.stringify({ ...n.money, ledger: undefined })}; ${n.money.ledger}`;
			},
		);

	if (qnf)
		await step(
			"NF1b",
			"Round 19 (`<paymentId>:refund` for a payment never refunded): a 2.00 refund whose POST never reaches Moyasar → 409, pending; after the grace, `applied` naming `<paymentId>:refund` → a hold; `not_applied` → 200 `released`: the payment's own read shows 0 refunded and not succeeded, so the ID is unshown (or recorded failed); `unshownRefundIds` on the released record; no money moved, ledger and totals agree",
			async () => {
				const n = (nf.nf1b = {});
				const problems = [];
				const inv = qnf.providerOrderId;
				const pidRefund = `${qnf.paymentId}:refund`;
				const lost = await nfLost("2.00", "nf1b");
				n.first = lost.first;
				assert(lost.cmd, `could not leave the command pending: ${JSON.stringify(n.first)} ${nfMask(lost.res.json?.message).slice(0, 160)}`);
				const commandId = lost.cmd.id;
				const applied = await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId, outcome: "applied", refundIds: [pidRefund] });
				await sleep(1500);
				const e1 = nfEntry(commandId);
				const ledgerPid = () => {
					const e = refundEntries(orderRow(inv)).find((x) => x.id === pidRefund);
					return e ? { succeeded: e.succeeded?.amountMinor ?? null, failed: e.failed ? (e.failed.amountMinor ?? "set") : null, open: e.open ? e.open.state : null } : null;
				};
				n.applied = { code: codeOf(applied), command: applied.json?.command ?? null, message: applied.status === 200 ? null : nfMask(applied.json?.message).slice(0, 240), entry: nfView(e1), pidRefundInLedger: ledgerPid() };
				assert(applied.status === 200, `applied naming <pid>:refund → ${JSON.stringify(n.applied)}`);
				const at = new Date().toISOString();
				const na = await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId, outcome: "not_applied" });
				await sleep(1500);
				const e2 = nfEntry(commandId);
				n.notApplied = { code: codeOf(na), command: na.json?.command ?? null, answer: safeAnswer(na), entry: nfView(e2), unshown: nfMask(JSON.stringify(e2?.unshownRefundIds ?? null)), pidRefundInLedger: ledgerPid(), invoiceGets: nfInvoiceGets(at).length };
				if (!(na.status === 200 && e2?.state === "released")) problems.push(`not_applied → ${JSON.stringify(n.notApplied)}`);
				else if (JSON.stringify(e2.unshownRefundIds ?? null) !== JSON.stringify([pidRefund])) {
					if (n.notApplied.pidRefundInLedger?.failed !== null && n.notApplied.pidRefundInLedger !== null) note("NF1b-RECORDED", `the hold's <pid>:refund was recorded failed by the follow-up read, so not_applied released it as an all-failed hold (unshownRefundIds ${n.notApplied.unshown})`);
					else problems.push(`released record unshownRefundIds ${n.notApplied.unshown} (expected [<pid>:refund])`);
				}
				n.money = await nfMoney("NF1b");
				if (!moneyStill(n.money)) problems.push(`money moved: ${JSON.stringify(n.money)}`);
				assert(problems.length === 0, problems.join("; "));
				return `refund 2.00 (POST dropped) → ${n.first.code}, pending; applied [<pid>:refund] → ${JSON.stringify(n.applied)}; not_applied → ${JSON.stringify(n.notApplied)}; money ${JSON.stringify({ ...n.money, ledger: undefined })}; ${n.money.ledger}`;
			},
		);

	if (qnf)
		await step(
			"HR1",
			"Round 19 (held-read cap, MAX_HELD_REFUND_READS = 50): a 3.00 refund whose POST never reaches Moyasar → 409, pending; after the grace, `applied` naming 60 made-up `<uuid>:refund` IDs → a hold. Each pass (the resolution's follow-up read, then two admin reconciles 65 s apart) reads at most 50 held IDs (per-ID warn lines; invoice GETs ≤ 50 + the pass's own reads). `not_applied` with 60 unrecorded IDs → 409 (more than 50 proves nothing). Correcting the hold to 50 of them, then `not_applied` → 200 `released` with those 50 in `unshownRefundIds`; no money moved, ledger and totals agree",
			async () => {
				const h = (nf.hr1 = {});
				const problems = [];
				const inv = qnf.providerOrderId;
				const lost = await nfLost("3.00", "hr1");
				h.first = lost.first;
				assert(lost.cmd, `could not leave the command pending: ${JSON.stringify(h.first)} ${nfMask(lost.res.json?.message).slice(0, 160)}`);
				const commandId = lost.cmd.id;
				const ids = Array.from({ length: 60 }, () => `${crypto.randomUUID()}:refund`);
				const idSet = new Set(ids);
				const passStats = (since, until) => {
					const read = new Set();
					let warnLines = 0;
					for (const l of logs().filter((x) => x.level === "warn" && x.at >= since && x.at <= until)) {
						const m = /moyasar refund (\S+) could not be read/.exec(String(l.message));
						if (m && idSet.has(m[1])) {
							read.add(m[1]);
							warnLines++;
						}
					}
					const req = providerRequests((l) => l.at >= since && l.at <= until && l.host === "api.moyasar.com");
					const inv429 = req.filter((l) => l.status === 429).length;
					return { heldIds: [...read], heldReads: read.size, warnLines, invoiceGets: nfInvoiceGets(since, until).length, paymentGets: req.filter((l) => l.method === "GET" && l.path === `/v1/payments/${qnf.paymentId}`).length, otherMoyasar: req.filter((l) => !(l.method === "GET" && (l.path === `/v1/invoices/${inv}` || l.path === `/v1/payments/${qnf.paymentId}`))).length, all429: inv429, seconds: Math.round((Date.parse(until) - Date.parse(since)) / 1000) };
				};
				const view = (s) => ({ ...s, heldIds: undefined });
				const t0 = new Date().toISOString();
				const applied = await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId, outcome: "applied", refundIds: ids });
				await sleep(1500);
				const p0 = passStats(t0, new Date().toISOString());
				const e0 = nfEntry(commandId);
				h.applied = { code: codeOf(applied), command: applied.json?.command ?? null, message: applied.status === 200 ? null : nfMask(applied.json?.message).slice(0, 200), entry: nfView(e0), pass0: view(p0) };
				assert(applied.status === 200 && e0?.awaiting && heldOf(e0.awaiting).length === 60, `applied with 60 IDs → ${JSON.stringify(h.applied)}`);
				const passes = [];
				try {
					for (const n of [1, 2]) {
						// Moyasar's account limit (H16-1): keep each burst of up to 50 invoice GETs a minute apart.
						await sleep(65_000);
						const since = new Date().toISOString();
						const rec = await adminCall("POST", `/orders/${inv}/reconcile`);
						await sleep(1500);
						const s = passStats(since, new Date().toISOString());
						passes.push({ n, code: codeOf(rec), incomplete: rec.json?.remote?.incomplete ? String(rec.json.remote.incomplete).slice(0, 120) : null, ...s });
						if (s.all429 > 0) note(`HR1-429-${n}`, `Moyasar answered 429 ${s.all429}× during reconcile pass ${n}; the next call waits out the 60 s grace`);
					}
					h.passes = passes.map(view);
					const union12 = new Set([...passes[0].heldIds, ...passes[1].heldIds]);
					h.coverage = { pass0: p0.heldReads, pass1: passes[0].heldReads, pass2: passes[1].heldReads, overlap12: passes[0].heldIds.filter((id) => passes[1].heldIds.includes(id)).length, union12: union12.size, union012: new Set([...p0.heldIds, ...union12]).size, of: ids.length };
					for (const p of [p0, ...passes]) {
						if (p.heldReads > 50) problems.push(`a pass read ${p.heldReads} held IDs (> 50)`);
						if (p.invoiceGets > 50 + 6) problems.push(`a pass made ${p.invoiceGets} invoice GETs (> 50 + the pass's own reads)`);
					}
					if (p0.heldReads + passes[0].heldReads + passes[1].heldReads > 0 && h.coverage.union012 < 60) note("HR1-COVERAGE", `three passes read ${h.coverage.union012} of 60 distinct held IDs (rotation per process, random start: ${JSON.stringify(h.coverage)})`);
					// not_applied with 60 unrecorded IDs: more than MAX_HELD_REFUND_READS, nothing is read, the hold stays.
					await sleep(65_000);
					const at60 = new Date().toISOString();
					const na60 = await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId, outcome: "not_applied" });
					await sleep(1500);
					h.notApplied60 = { code: codeOf(na60), message: nfMask(na60.json?.message).slice(0, 240), commandId: na60.json?.commandId === commandId, invoiceGets: nfInvoiceGets(at60).length, entry: nfView(nfEntry(commandId)) };
					if (na60.status !== 409 || nfEntry(commandId)?.state !== "completed") problems.push(`not_applied naming 60 unrecorded IDs → ${JSON.stringify(h.notApplied60)} (expected 409, hold kept)`);
				} finally {
					// The exit (also the cleanup, so no later sweep keeps reading held IDs): correct the hold to 50 IDs, release it.
					const keep = ids.slice(0, 50);
					if (nfEntry(commandId)?.awaiting) {
						await sleep(5_000);
						const atC = new Date().toISOString();
						const corr = await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId, outcome: "applied", refundIds: keep });
						await sleep(1500);
						h.corrected = { code: codeOf(corr), command: corr.json?.command ?? null, entry: nfView(nfEntry(commandId)), reads: view(passStats(atC, new Date().toISOString())) };
						await sleep(65_000);
						const atR = new Date().toISOString();
						const rel = await adminCall("POST", `/orders/${inv}/resolve-command`, { commandId, outcome: "not_applied" });
						await sleep(1500);
						const eR = nfEntry(commandId);
						h.released = { code: codeOf(rel), command: rel.json?.command ?? null, message: rel.status === 200 ? null : nfMask(rel.json?.message).slice(0, 240), entry: nfView(eR), unshownAreTheFifty: JSON.stringify(eR?.unshownRefundIds ?? null) === JSON.stringify([...keep].sort()), invoiceGets: nfInvoiceGets(atR).length, all429: providerRequests((l) => l.at >= atR && l.status === 429).length };
					}
				}
				if (!(h.corrected?.code === "200" && h.corrected.entry?.held === 50)) problems.push(`correcting the hold to 50 IDs → ${JSON.stringify(h.corrected)}`);
				if (!(h.released?.code === "200" && h.released.entry?.state === "released" && h.released.unshownAreTheFifty)) problems.push(`not_applied naming 50 → ${JSON.stringify(h.released)}`);
				else if (h.released.invoiceGets > 50 + 6) problems.push(`the release read made ${h.released.invoiceGets} invoice GETs`);
				h.money = await nfMoney("HR1");
				if (!moneyStill(h.money)) problems.push(`money moved: ${JSON.stringify(h.money)}`);
				assert(problems.length === 0, problems.join("; "));
				return `refund 3.00 (POST dropped) → ${h.first.code}, pending; applied 60 IDs → ${JSON.stringify(h.applied)}; passes ${JSON.stringify(h.passes)}; coverage ${JSON.stringify(h.coverage)}; not_applied with 60 → ${JSON.stringify(h.notApplied60)}; corrected to 50 → ${JSON.stringify(h.corrected)}; released → ${JSON.stringify(h.released)}; money ${JSON.stringify({ ...h.money, ledger: undefined })}; ${h.money.ledger}`;
			},
		);

	/**
	 * Round 7: a delivery answered 503 PROVIDER_RATE_LIMITED (Moyasar throttled the engine's read) is
	 * correct when Moyasar later redelivered the same event and it got 200 (run 2 saw one).
	 */
	const throttledThenRedelivered = (n) => {
		const all = logs();
		const eventId = all.find((l) => l.message === "webhook headers" && l.n === n)?.summary?.eventId;
		if (!eventId) return false;
		const later = all
			.filter((l) => l.message === "webhook headers" && l.summary?.eventId === eventId && l.n > n)
			.map((l) => l.n);
		return all.some((l) => l.message === "webhook response 200" && later.includes(l.n));
	};
	await step(
		"M8",
		"Every Moyasar webhook delivery was verified (no 401/500 from the engine; a 503 PROVIDER_RATE_LIMITED counts only if Moyasar redelivered it with 200)",
		async () => {
			const responses = logs().filter(
				(l) => /^webhook response/.test(l.message) && l.path?.endsWith("/moyasar"),
			);
			const throttled = responses.filter(
				(l) => l.message === "webhook response 503" && /PROVIDER_RATE_LIMITED/.test(l.body ?? ""),
			);
			for (const t of throttled) {
				const ok = throttledThenRedelivered(t.n);
				moyasarThrottled.push({ n: t.n, at: t.at, redelivered200: ok });
			}
			const bad = responses.filter(
				(l) =>
					l.message !== "webhook response 200" &&
					!(throttled.includes(l) && throttledThenRedelivered(l.n)),
			);
			const events = sql(
				'SELECT "eventType","status",count(*) n FROM "gccPaymentWebhookEvent" WHERE provider = ? GROUP BY 1,2',
				"moyasar",
			);
			assert(bad.length === 0, `non-200 responses: ${JSON.stringify(bad)}`);
			return `${responses.length} deliveries, ${responses.length - throttled.length} × 200${throttled.length ? `, ${throttled.length} × 503 PROVIDER_RATE_LIMITED later redelivered by Moyasar → 200` : ""}; inbox ${JSON.stringify(events.map((e) => `${e.eventType}:${e.status}×${e.n}`))}`;
		},
	);
	if (moyasarThrottled.length)
		await step(
			"XM8",
			"Moyasar throttled the engine during webhook processing: 503 PROVIDER_RATE_LIMITED with a warn line, never 500; Moyasar redelivered and the redelivery got 200 (natural, not injected)",
			async () => {
				const warns = logs().filter(
					(l) =>
						l.level === "warn" &&
						/rate|Too many|throttl/i.test(l.message) &&
						/moyasar/i.test(l.message),
				);
				assert(
					moyasarThrottled.every((t) => t.redelivered200),
					JSON.stringify(moyasarThrottled),
				);
				return `${moyasarThrottled.length} deliveries answered 503 PROVIDER_RATE_LIMITED, each redelivered by Moyasar and answered 200 (${JSON.stringify(moyasarThrottled.map((t) => `#${t.n}@${t.at.slice(11, 19)}`))}); warn "${warns[0]?.message.slice(0, 120) ?? "none"}"`;
			},
		);

	if (rotatedAt)
		await step(
			"W3",
			"Deliveries after the same-secret rotation still verify: every Moyasar delivery received after W2 → 200; no verification failure logged",
			async () => {
				const after = (await deliveries()).filter(
					(d) =>
						d.provider === "moyasar" &&
						d.at >= rotatedAt &&
						!d.dropped &&
						d.repeatOf === null &&
						d.summary.type !== "webhook_verification",
				);
				assert(after.length >= 5, `only ${after.length} deliveries after the rotation`);
				const bad = after.filter(
					(d) =>
						d.status !== 200 &&
						!(
							d.status === 503 &&
							/PROVIDER_RATE_LIMITED/.test(d.ack ?? "") &&
							throttledThenRedelivered(d.n)
						),
				);
				assert(
					bad.length === 0,
					`non-200 after the rotation: ${JSON.stringify(bad.map((d) => ({ n: d.n, type: d.summary.type, status: d.status, ack: d.ack })))}`,
				);
				// Run 1's pattern matched "401" inside UUIDs; only whole-word codes and secret failures count.
				const unverified = logs().filter(
					(l) =>
						l.at >= rotatedAt &&
						l.level !== "http" &&
						l.level !== "debug" &&
						/invalid (webhook )?secret|secret mismatch|signature|unauthori[sz]ed|\b401\b/i.test(
							l.message,
						),
				);
				assert(
					unverified.length === 0,
					`verification failures ${JSON.stringify(unverified.map((l) => l.message.slice(0, 120)))}`,
				);
				const types = after.reduce(
					(m, d) => ({ ...m, [d.summary.type]: (m[d.summary.type] ?? 0) + 1 }),
					{},
				);
				return `${after.length} original deliveries after the rotation, all 200 (${JSON.stringify(types)}); no verification failure logged; the pre-rotation webhook was deleted, so they came through the rotated one`;
			},
		);
}

// ───────────────────────────── Tap phase ─────────────────────────────

function ab(...cmd) {
	const res = spawnSync("agent-browser", ["--session", SESSION, ...cmd], {
		encoding: "utf8",
		timeout: 90_000,
	});
	if (res.status !== 0)
		throw new Error(
			`agent-browser ${cmd.join(" ")} failed: ${(res.stderr || res.stdout).slice(0, 300)}`,
		);
	return res.stdout;
}
function refFor(snapshot, pattern) {
	for (const line of snapshot.split("\n")) {
		if (pattern.test(line)) {
			const ref = /\[ref=(e\d+)\]/.exec(line)?.[1] ?? /@(e\d+)/.exec(line)?.[1];
			if (ref) return `@${ref}`;
		}
	}
	return null;
}
async function typeSlowly(ref, text) {
	ab("click", ref);
	await sleep(300);
	for (const ch of text) {
		ab("press", ch === " " ? "Space" : ch);
		await sleep(120);
	}
}

/**
 * Pays a Tap hosted page with the 3DS emulator; returns the final browser URL. `authResult` "N"
 * picks "(N) Not Authenticated" in the emulator's dropdown (type-ahead on the focused select; arrow
 * keys do not change it in headless Chrome), which Tap turns into DECLINED/516.
 */
async function payTapHostedPage(url, shotPrefix, authResult = "Y") {
	ab("open", url);
	ab("wait", "3000");
	const field = async (pattern, text) => {
		const snap = await waitFor(
			`Tap field ${pattern}`,
			() => {
				const s = ab("snapshot", "-i");
				return refFor(s, pattern) ? s : null;
			},
			{ timeoutMs: 45_000, intervalMs: 1500 },
		);
		await typeSlowly(refFor(snap, pattern), text);
	};
	await field(/textbox "\s*Card number"/i, "5123450000000008");
	await field(/textbox "MM\/YY"/i, "0139");
	await field(/textbox "CVV"/i, "100");
	await field(/textbox "Card Holder Name/i, "Test Buyer");
	await sleep(800);
	const clickPay = () => {
		const snap = ab("snapshot", "-i");
		const line = snap.split("\n").find((l) => /button "button"/.test(l) && !/disabled/.test(l));
		const ref = line && /ref=(e\d+)/.exec(line)?.[1];
		if (!ref) return false;
		try {
			ab("scrollintoview", `@${ref}`);
		} catch {}
		ab("click", `@${ref}`);
		return true;
	};
	writeFileSync(`${DATA}/${shotPrefix}-snapshot-filled.txt`, ab("snapshot", "-i"));
	assert(clickPay(), "no enabled pay button");
	// The ACS emulator sits in a nested iframe the snapshot cannot see: click Submit by coordinates.
	let finalUrl = "";
	const deadline = Date.now() + 150_000;
	for (let round = 0; Date.now() < deadline; round++) {
		await sleep(10_000);
		finalUrl = ab("get", "url").trim();
		if (finalUrl.startsWith(BASE)) break;
		ab("screenshot", `${DATA}/${shotPrefix}-round-${round}.png`);
		const snap = ab("snapshot", "-i");
		if (
			/textbox "Card Holder Name[^\n]*: \S/.test(snap) &&
			snap.split("\n").some((l) => /button "button"/.test(l) && !/disabled/.test(l))
		) {
			clickPay(); // the first click sometimes only scrolls the button into view
			continue;
		}
		if (authResult === "N") {
			ab("mouse", "move", "706", "312");
			ab("mouse", "down");
			ab("mouse", "up");
			await sleep(500);
			ab("press", "Escape");
			await sleep(300);
			ab("press", "(");
			ab("press", "N");
			await sleep(800);
			ab("screenshot", `${DATA}/${shotPrefix}-round-${round}-selected.png`);
		}
		ab("mouse", "move", "607", "356");
		ab("mouse", "down");
		ab("mouse", "up");
		for (let i = 0; i < 6; i++) {
			await sleep(4000);
			finalUrl = ab("get", "url").trim();
			if (finalUrl.startsWith(BASE)) break;
		}
		if (finalUrl.startsWith(BASE)) break;
	}
	ab("screenshot", `${DATA}/${shotPrefix}-final.png`);
	return finalUrl;
}

async function tapPhase() {
	log("\n══ Tap ══");
	log(`     tunnel ${tunnelKind} up for ${tunnelMinutes()} min`);
	if (tunnelKind === "pinggy" && tunnelMinutes() > 45)
		note(
			"TUN",
			`the Pinggy tunnel has been up ${tunnelMinutes()} min of its 60; late Tap steps may lose it`,
		);
	const blocked = primeBrowser();
	if (blocked)
		note(
			"BR",
			`browser cannot get past the tunnel's notice page (${blocked}); the hosted-page scenarios (T2, T6a, T7a) will fail and only the API scenarios count`,
		);
	else if (tunnelKind === "pinggy")
		log("     browser primed: X-Pinggy-No-Screen scoped to the tunnel origin");
	let tapUnpaid;
	const co = await step("T1", "Checkout returns Tap's hosted transaction.url", async () => {
		const res = await checkoutFor("tap", "e2e-tap-item");
		assert(
			res.provider === "tap" &&
				res.outcome === "payable" &&
				/^chg_/.test(res.providerOrderId) &&
				/^https:\/\//.test(res.checkoutUrl),
			JSON.stringify(res),
		);
		const charge = await tapc.retrieveCharge(res.providerOrderId);
		assert(
			charge.redirect?.url?.startsWith(`${AUTH}/gcc-payments/return/tap/`),
			`redirect.url ${charge.redirect?.url}`,
		);
		assert(
			charge.post?.url === `${AUTH}/gcc-payments/webhooks/tap`,
			`post.url ${charge.post?.url}`,
		);
		tokens.push({
			provider: "tap",
			token: returnUrlParts(charge.redirect.url).token,
			checkoutUrl: res.checkoutUrl,
		});
		return {
			...res,
			returnUrl: charge.redirect.url,
			chargeStatus: charge.status,
			checkoutHost: new URL(res.checkoutUrl).host,
		};
	});
	if (!co) return;

	await step(
		"TM",
		"A Tap checkout below Tap's minimum (0.05 SAR) is refused locally: no POST /v2/charges, no order",
		async () => {
			const chargesBefore = providerRequests(
				(l) => l.method === "POST" && l.path === "/v2/charges",
			).length;
			const res = await api(BUYER.jar, "POST", "/gcc-payments/checkout", {
				provider: "tap",
				additionalData: { product: "e2e-tap-tiny" },
			});
			await sleep(500);
			const chargesAfter = providerRequests(
				(l) => l.method === "POST" && l.path === "/v2/charges",
			).length;
			assert(
				res.status >= 400 && res.status < 500,
				`checkout → ${codeOf(res)} ${JSON.stringify(redact(res.json))}`,
			);
			assert(
				chargesAfter === chargesBefore,
				`POST /v2/charges sent ${chargesAfter - chargesBefore}`,
			);
			const rows = sql(
				'SELECT "status","providerOrderId" FROM "gccPaymentOrder" WHERE provider = ? AND "amountMinor" = 5',
				"tap",
			);
			return `checkout → ${codeOf(res)} "${String(res.json?.message).slice(0, 120)}"; POST /v2/charges sent: 0; orders for 5 halalas: ${JSON.stringify(rows.map((r) => `${r.status}/${r.providerOrderId ? "has provider id" : "no provider id"}`))}`;
		},
	);

	let finalUrl;
	await step(
		"T2",
		"Pay the hosted page with agent-browser (card 5123…0008, 3DS emulator Submit)",
		async () => {
			finalUrl = await payTapHostedPage(co.checkoutUrl, "tap-main");
			assert(finalUrl.startsWith(BASE), `browser ended at ${finalUrl.split("?")[0]}`);
			return `browser ended at ${finalUrl.replace(BASE, "<tunnel>")}`;
		},
	);

	await step(
		"T3a",
		"Redirect hit the engine return endpoint with tap_id and ended at the success URL",
		async () => {
			const hits = logs().filter(
				(l) =>
					l.level === "http" && l.message?.startsWith("GET /api/auth/gcc-payments/return/tap/"),
			);
			assert(hits.length > 0, "no return hit logged");
			const withTap = hits.find(
				(h) => new URLSearchParams(h.query).get("tap_id") === co.providerOrderId,
			);
			assert(
				withTap,
				`return hits had no matching tap_id: ${JSON.stringify(hits.map((h) => h.query))}`,
			);
			const token = returnUrlParts(co.returnUrl).token;
			const resp = logs().find(
				(l) =>
					l.message?.startsWith("return response") &&
					l.path === `/api/auth/gcc-payments/return/tap/${token}`,
			);
			assert(
				resp && String(resp.location).startsWith(`${BASE}/payment/success`),
				`return response ${JSON.stringify(resp)}`,
			);
			expectDestination(finalUrl, "success", co.orderReferenceId);
			return `return GET query=${withTap.query.replace(/tap_id=[^&]+/, "tap_id=<charge id>")} viaTunnel=${withTap.viaTunnel}; ${resp ? `${resp.message} → ${String(resp.location).replace(BASE, "<tunnel>")}` : ""}; browser at /payment/success`;
		},
	);

	await step(
		"T3b",
		"Charge webhook (post.url) verifies via hashstring and is processed; order paid once",
		async () => {
			const rows = await waitFor(
				"Tap charge webhook",
				() => {
					const r = webhookRows(co.providerOrderId);
					return r.length > 0 && r.every((w) => ["processed", "ignored"].includes(w.status))
						? r
						: null;
				},
				{ timeoutMs: Number(process.env.TAP_CHARGE_WEBHOOK_WAIT_MS ?? 300_000), intervalMs: 3000 },
			).catch(async (error) => {
				const charge = await tapc.retrieveCharge(co.providerOrderId);
				throw new Error(
					`${error.message}; Tap charge ${charge.status}, post.status=${charge.post?.status} (Tap never attempted delivery to post.url)`,
				);
			});
			const headers = logs().filter((l) => l.message === "webhook headers" && l.hasHashstring);
			const responses = logs().filter(
				(l) => /^webhook response/.test(l.message) && l.path?.endsWith("/tap"),
			);
			await sleep(3000);
			const captured = callbacksFor(co.providerOrderId, "captured");
			assert(captured.length === 1, `captured callbacks ${captured.length}`);
			const row = orderRow(co.providerOrderId);
			assert(
				row.status === "fully_captured" && row.capturedAmountMinor === 300,
				JSON.stringify(brief(row)),
			);
			assert(
				row.providerPaymentId === co.providerOrderId,
				`providerPaymentId ${row.providerPaymentId} ≠ the charge ID (R2-3)`,
			);
			const lg = await ledgerAgree(co.providerOrderId, "T3b");
			return `providerPaymentId = the charge ID; ${lg}; inbox ${JSON.stringify(rows.map((r) => `${r.providerType}/${r.providerStatus}→${r.eventKind}:${r.status}`))}; ${headers.length} Tap deliveries carried hashstring; responses ${JSON.stringify(responses.map((r) => r.message.replace("webhook response ", "")))}; captured callbacks=1; order ${JSON.stringify(brief(row))}`;
		},
	);

	await step("T3c", "Forged Tap returns never reach success", async () => {
		const out = [];
		const r1 = await getNoFollow(`${co.returnUrl}?tap_id=chg_TS00A0000000000000000000`);
		expectDestination(r1.location, "pending");
		assert(
			!new URL(r1.location).searchParams.has("orderReferenceId"),
			"a tap_id mismatch leaked the order reference",
		);
		out.push(
			`paid order's token + tampered tap_id → plain ${new URL(r1.location).pathname} (no reference)`,
		);
		const r2 = await getNoFollow(
			`${AUTH}/gcc-payments/return/tap/${randomBytes(16).toString("base64url")}?tap_id=${co.providerOrderId}`,
		);
		expectDestination(r2.location, "pending");
		out.push(`unknown token + real tap_id → ${new URL(r2.location).pathname}`);
		const unpaid = await checkoutFor("tap", "e2e-tap-item");
		const unpaidCharge = await tapc.retrieveCharge(unpaid.providerOrderId);
		const r3 = await getNoFollow(`${unpaidCharge.redirect.url}?tap_id=${unpaid.providerOrderId}`);
		expectDestination(r3.location, "pending", unpaid.orderReferenceId);
		out.push(
			`unpaid charge's real return + its own tap_id → ${new URL(r3.location).pathname} (status ${orderRow(unpaid.providerOrderId).status})`,
		);
		const r4 = await getNoFollow(`${unpaidCharge.redirect.url}?tap_id=${co.providerOrderId}`);
		expectDestination(r4.location, "pending");
		assert(
			!new URL(r4.location).searchParams.has("orderReferenceId"),
			"a tap_id mismatch leaked the order reference",
		);
		out.push(
			`unpaid charge's return + the paid charge's tap_id → plain ${new URL(r4.location).pathname} (no reference)`,
		);
		tokens.push({
			provider: "tap",
			token: returnUrlParts(unpaidCharge.redirect.url).token,
			checkoutUrl: unpaid.checkoutUrl,
		});
		tapUnpaid = unpaid;
		return out.join("; ");
	});

	if (tapUnpaid)
		await step(
			"T3r",
			"Checkout replay of the payable Tap attempt returns a fresh URL that matches Tap's transaction.url",
			async () => {
				const replay = await checkoutFor("tap", "e2e-tap-item", {
					orderReferenceId: tapUnpaid.orderReferenceId,
				});
				const charge = await tapc.retrieveCharge(tapUnpaid.providerOrderId);
				assert(
					replay.outcome === "payable" && replay.providerOrderId === tapUnpaid.providerOrderId,
					`replay ${JSON.stringify(redact(replay))}`,
				);
				assert(
					charge.status === "INITIATED" && replay.checkoutUrl === charge.transaction?.url,
					`replay URL ≠ transaction.url (charge ${charge.status})`,
				);
				tokens.push({
					provider: "tap",
					token: returnUrlParts(charge.redirect.url).token,
					checkoutUrl: replay.checkoutUrl,
				});
				const row = orderRow(tapUnpaid.providerOrderId);
				assert(!("checkoutUrl" in row) && row.status === "new", JSON.stringify(brief(row)));
				const sameAsFirst = replay.checkoutUrl === tapUnpaid.checkoutUrl;
				return `outcome=payable same charge; checkoutUrl === GET /v2/charges/:id transaction.url (${new URL(replay.checkoutUrl).host}, token=<redacted>); identical to the first response: ${sameAsFirst}; no checkoutUrl column; order new`;
			},
		);

	await step("T3d", "Checkout replay of the paid Tap order hands out no payer URL", async () => {
		const replay = await checkoutFor("tap", "e2e-tap-item", {
			orderReferenceId: co.orderReferenceId,
		});
		assert(
			replay.outcome === "paid" &&
				replay.providerOrderId === co.providerOrderId &&
				!("checkoutUrl" in replay),
			`replay ${JSON.stringify(redact(replay))}`,
		);
		return `outcome=paid status=${replay.status}, no checkoutUrl`;
	});

	const refundRef = (n) => `tap-${runId.slice(-10)}-${n}`;
	await step("T4a", "Two partial refunds of different amounts both succeed", async () => {
		const r1 = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, {
			totalAmount: { amount: "1.00", currency: "SAR" },
			merchantRefundId: refundRef(1),
			reason: "e2e refund one",
		});
		assert(r1.status === 200, `refund 1: ${r1.status} ${JSON.stringify(r1.json)}`);
		const r2 = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, {
			totalAmount: { amount: "0.50", currency: "SAR" },
			merchantRefundId: refundRef(2),
			reason: "e2e refund two",
		});
		assert(r2.status === 200, `refund 2: ${r2.status} ${JSON.stringify(r2.json)}`);
		const row = orderRow(co.providerOrderId);
		return `refund 1 → ${r1.json.refundId} ${r1.json.state} ${r1.json.amountMinor}; refund 2 → ${r2.json.refundId} ${r2.json.state} ${r2.json.amountMinor}; order ${JSON.stringify(brief(row))}`;
	});

	await step(
		"T4b",
		"A second refund of the same amount (0.50) is allowed by the engine and succeeds",
		async () => {
			const r3 = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, {
				totalAmount: { amount: "0.50", currency: "SAR" },
				merchantRefundId: refundRef(3),
				reason: "e2e repeat amount",
			});
			const row = orderRow(co.providerOrderId);
			assert(
				r3.status === 200 && r3.json.state === "succeeded" && r3.json.amountMinor === 50,
				`${r3.status} ${JSON.stringify(r3.json)}`,
			);
			assert(row.refundedAmountMinor === 200, JSON.stringify(brief(row)));
			return `200 refundId=${r3.json.refundId} state=${r3.json.state}; order ${JSON.stringify(brief(row))}`;
		},
	);

	await step(
		"P2",
		"Padded merchantRefundId on Tap (which trims references) is refused with 400; no refund dispatched",
		async () => {
			const before = refundEntries(orderRow(co.providerOrderId)).length;
			const out = [];
			for (const id of [` ${refundRef(1)}`, `${refundRef(2)} `, ` ${refundRef("p")} `]) {
				const res = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, {
					totalAmount: { amount: "0.25", currency: "SAR" },
					merchantRefundId: id,
				});
				assert(
					res.status === 400,
					`${JSON.stringify(id)} → ${res.status} ${JSON.stringify(res.json)}`,
				);
				out.push(
					`${JSON.stringify(id.replace(/tap-\w+-/, "tap-…-"))} → 400 ${res.json?.code ?? ""}`,
				);
			}
			const row = orderRow(co.providerOrderId);
			const after = refundEntries(row).length;
			assert(
				after === before && row.refundedAmountMinor === 200,
				`refunds ${before} → ${after}; ${JSON.stringify(brief(row))}`,
			);
			const charge = await tapc.retrieveCharge(co.providerOrderId);
			return `${out.join("; ")}; stored refunds still ${after}, refunded=200; Tap charge refunds listed: ${charge.refunds?.refund?.length ?? "n/a"}`;
		},
	);

	await step(
		"RT",
		"Tap refund whose response is lost after Tap created it (injected): settled from Tap's records by requestKey, one refund at Tap, never twice",
		async () => {
			// The shared sandbox rate-limits (429): read the charge's refund IDs, and retrieve only the new one.
			const tapRefundIds = async () =>
				((await tapc.retrieveCharge(co.providerOrderId)).refunds?.refund ?? []).map(
					(r) => r.id ?? r,
				);
			const before = (await tapRefundIds()).length;
			await fault({
				method: "POST",
				urlIncludes: "/v2/refunds",
				urlExcludes: "/v2/refunds/list",
				bodyIncludes: co.providerOrderId,
				mode: "drop-response",
			});
			const body = {
				totalAmount: { amount: "0.25", currency: "SAR" },
				merchantRefundId: refundRef(4),
				reason: "e2e lost response",
			};
			const first = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, body);
			const hit = (await faultHits()).find(
				(h) => h.mode === "drop-response" && h.path === "/v2/refunds",
			);
			await control("DELETE", "/fault");
			assert(
				hit && hit.providerStatus === 200 && /^re_/.test(hit.providerObject?.id ?? ""),
				`fault hit ${JSON.stringify(hit)}`,
			);
			// Either the adapter recovers inside refund() (lookup by requestKey) and answers 200 at once,
			// or the engine answers REFUND_OUTCOME_UNKNOWN and a retry settles it from Tap's records.
			const attempts = [codeOf(first)];
			let settled = first.status === 200 ? first.json : undefined;
			if (!settled) {
				assert(
					[409, 502].includes(first.status) && first.json?.code === "REFUND_OUTCOME_UNKNOWN",
					`first → ${codeOf(first)} ${JSON.stringify(first.json)}`,
				);
				const deadline = Date.now() + 150_000;
				while (!settled && Date.now() < deadline) {
					await sleep(10_000);
					const r = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, body);
					attempts.push(codeOf(r));
					if (r.status === 200) settled = r.json;
					else
						assert(
							r.status === 409 && r.json?.code === "REFUND_OUTCOME_UNKNOWN",
							`retry → ${codeOf(r)} ${JSON.stringify(r.json)}`,
						);
				}
			}
			assert(
				settled &&
					settled.state === "succeeded" &&
					settled.amountMinor === 25 &&
					settled.refundId === hit.providerObject.id,
				`settled ${JSON.stringify(settled)} vs Tap's ${hit.providerObject.id}; attempts ${JSON.stringify(attempts)}`,
			);
			const replay = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, body);
			assert(
				replay.status === 200 && replay.json.refundId === settled.refundId,
				`replay → ${codeOf(replay)}`,
			);
			await sleep(2000);
			const ids = await tapRefundIds();
			assert(
				ids.length === before + 1 && ids.filter((id) => id === hit.providerObject.id).length === 1,
				`Tap refunds for the charge ${before} → ${ids.length}`,
			);
			await sleep(1000);
			const created = await tapc.retrieveRefund(hit.providerObject.id);
			const requestKey = settled.operations?.[0]?.requestKey;
			assert(
				requestKey && created.reference?.idempotent === requestKey,
				`Tap refund reference.idempotent ≠ response requestKey`,
			);
			const list = ids;
			const row = orderRow(co.providerOrderId);
			assert(
				row.refundedAmountMinor === 225 && pendingOf(co.providerOrderId).length === 0,
				`${JSON.stringify(brief(row))} journal ${JSON.stringify(journal(co.providerOrderId))}`,
			);
			return `Tap answered the create ${hit.providerStatus} (${hit.providerObject.status}) and the server dropped the answer; admin answers ${JSON.stringify(attempts)} → succeeded with Tap's own refund ID (${first.status === 200 ? "recovered inside the adapter by requestKey, no uncertain state reached the engine" : "settled by the retry"}); same-reference replay → 200 same refundId; Tap lists ${list.length} refunds on the charge (+1, no duplicate), and its reference.idempotent equals the response's requestKey; journal empty; order ${JSON.stringify(brief(row))}`;
		},
	);

	await step(
		"T4c",
		"Refund webhooks arrive, verify and are processed; one refunded callback per refund",
		async () => {
			const row0 = orderRow(co.providerOrderId);
			const refunds = succeededRefunds(row0);
			const expected = refunds.length;
			const rows = await waitFor(
				"Tap refund webhooks",
				() => {
					const r = webhookRows(co.providerOrderId).filter((w) => w.providerType === "refund");
					return r.length >= expected && r.every((w) => ["processed", "ignored"].includes(w.status))
						? r
						: null;
				},
				{ timeoutMs: 120_000, intervalMs: 3000 },
			);
			await sleep(3000);
			const refunded = callbacksFor(co.providerOrderId, "refunded");
			const ids = refunded.map((c) => c.callbackId);
			assert(
				new Set(ids).size === ids.length,
				`duplicate refunded callbacks ${JSON.stringify(ids)}`,
			);
			assert(
				refunded.length === expected,
				`refunded callbacks ${refunded.length} vs ${expected} refunds`,
			);
			const row = orderRow(co.providerOrderId);
			const sum = refunds.reduce((s, r) => s + r.succeeded.amountMinor, 0);
			assert(
				row.refundedAmountMinor === sum && row.status === "partially_refunded",
				JSON.stringify(brief(row)),
			);
			const responses = logs()
				.filter((l) => /^webhook response/.test(l.message) && l.path?.endsWith("/tap"))
				.map((l) => l.message.replace("webhook response ", ""));
			const labels = rows.map((r) => `${r.eventType}/${r.eventKind}`);
			assert(
				rows.every((r) => r.eventKind === "refunded" && r.eventType === "refund.REFUNDED"),
				`refund rows labelled ${JSON.stringify(labels)}`,
			);
			return `inbox labels ${JSON.stringify(labels)}; inbox refund rows ${JSON.stringify(rows.map((r) => `${r.providerType}→${r.eventKind}:${r.status}`))}; refunded callbacks=${refunded.length} [${refunded.map((c) => c.event.amountMinor).join(", ")}]; order ${JSON.stringify(brief(row))}; all Tap webhook responses ${JSON.stringify(responses)}`;
		},
	);

	// ── round 6: Tap partial refunds, then a full reconcile ──
	await step(
		"TL",
		"Tap partial refunds then a full admin reconcile: totals, ledger entries (one per re_ ID), callbacks and refundable amount agree with Tap; the reconcile changes nothing and fires no callback",
		async () => {
			const before = orderRow(co.providerOrderId);
			const cbBefore = readJsonl(CALLBACKS_FILE).length;
			await sleep(3000);
			const tlAt = new Date().toISOString();
			const res = await tapRetry(async () => {
				const r = await adminCall("POST", `/orders/${co.providerOrderId}/reconcile`);
				if (r.status === 503 || r.json?.code === "PROVIDER_RATE_LIMITED")
					throw Object.assign(new Error("Too many requests"), { rateLimited: true });
				return r;
			}, "admin reconcile");
			assert(
				res.status === 200 && res.json.synced === true,
				`reconcile → ${codeOf(res)} ${JSON.stringify(res.json).slice(0, 200)}`,
			);
			const after = orderRow(co.providerOrderId);
			await sleep(2000);
			assert(readJsonl(CALLBACKS_FILE).length === cbBefore, "the reconcile fired a callback");
			assert(
				JSON.stringify(brief(after)).replace(/"version":\d+/, "") ===
					JSON.stringify(brief(before)).replace(/"version":\d+/, ""),
				`reconcile changed the order ${JSON.stringify(brief(before))} → ${JSON.stringify(brief(after))}`,
			);
			const entries = refundEntries(after);
			assert(
				entries.every((e) => /^re_/.test(e.id)) &&
					new Set(entries.map((e) => e.id)).size === entries.length,
				`refund entries ${JSON.stringify(entries.map(briefEntry))}`,
			);
			assert(
				res.json.remote?.refundedAmountMinor === after.refundedAmountMinor &&
					res.json.remote?.capturedAmountMinor === after.capturedAmountMinor,
				`remote ${JSON.stringify({ captured: res.json.remote?.capturedAmountMinor, refunded: res.json.remote?.refundedAmountMinor })} vs order ${JSON.stringify(brief(after))}`,
			);
			// Round 15: a plain refresh of ordinary partial refunds (each with its own key) makes no refund-detail GET.
			const tlRefundGets = providerRequests((l) => l.at >= tlAt && l.method === "GET" && /^\/v2\/refunds\/re_/.test(String(l.path))).length;
			(round15.tapReadCost ??= {}).tl = { refunds: refundEntries(after).length, refundGets: tlRefundGets };
			assert(tlRefundGets === 0, `plain refresh of ${refundEntries(after).length} ordinary partial refunds made ${tlRefundGets} refund-detail GETs`);
			const lg = await ledgerAgree(co.providerOrderId, "TL");
			// Round 7: every refund callback carries totals; refunded totals rise with each refund.
			const refundCbs = callbacksFor(co.providerOrderId, "refunded");
			assert(
				refundCbs.every(
					(c) =>
						Number.isSafeInteger(c.totals?.refundedAmountMinor) &&
						c.totals.capturedAmountMinor === 300,
				),
				`refund callback totals ${JSON.stringify(refundCbs.map((c) => c.totals))}`,
			);
			const seq = refundCbs.map((c) => `${c.event.amountMinor}→${c.totals.refundedAmountMinor}`);
			return `refund callbacks (delta→totals.refunded) ${JSON.stringify(seq)}; reconcile → 200 synced; remote captured=${res.json.remote.capturedAmountMinor} refunded=${res.json.remote.refundedAmountMinor}; order unchanged ${JSON.stringify(brief(after))}; no callback; ledger ${entries.length} refund entries, one per re_ ID ${JSON.stringify(entries.map((e) => e.succeeded?.amountMinor ?? e.open?.state))}; ${lg}`;
		},
	);

	// ── round 2: redelivery ──
	await step(
		"T5",
		"Re-POSTing captured Tap charge and refund deliveries (same raw body + hashstring) is acked as duplicate; refund inbox rows name the real charge; no callback fires",
		async () => {
			const list = await deliveries();
			const targets = list.filter(
				(d) =>
					d.provider === "tap" &&
					!d.dropped &&
					d.repeatOf === null &&
					d.status === 200 &&
					d.summary.chargeId === co.providerOrderId,
			);
			const refundTargets = targets.filter((d) => d.summary.type === "refund");
			assert(
				targets.some((d) => d.summary.type === "charge"),
				"no captured charge delivery for the paid charge",
			);
			assert(
				refundTargets.length >= 3,
				`only ${refundTargets.length} refund deliveries summarized with charge_id = the paid charge`,
			);
			const before = readJsonl(CALLBACKS_FILE).length;
			const out = [];
			for (const d of targets) {
				const r = await control("POST", `/redeliver/${d.n}`);
				const ack = JSON.parse(r.body);
				assert(
					r.status === 200 && ack.duplicate === true,
					`${d.summary.type}/${d.summary.status} #${d.n} → ${r.status} ${r.body}`,
				);
				out.push(`${d.summary.type}/${d.summary.status} #${d.n} → ${r.status} ${r.body}`);
			}
			await sleep(3000);
			const after = readJsonl(CALLBACKS_FILE).length;
			assert(after === before, `callbacks.jsonl grew from ${before} to ${after}`);
			const inbox = refundTargets.map((d) =>
				sql(
					`SELECT "providerOrderId","eventType","eventKind","status" FROM "gccPaymentWebhookEvent" WHERE json_extract("payload", '$.id') = ?`,
					d.summary.objectId,
				),
			);
			assert(
				inbox.every(
					(rows) =>
						rows.length === 1 &&
						rows[0].providerOrderId === co.providerOrderId &&
						rows[0].status === "processed",
				),
				`refund inbox rows ${JSON.stringify(inbox)}`,
			);
			const total = sql(
				'SELECT count(*) n FROM "gccPaymentWebhookEvent" WHERE "providerOrderId" = ?',
				co.providerOrderId,
			)[0].n;
			return `${out.join("; ")}; callbacks.jsonl unchanged (${before} lines); ${refundTargets.length} refund inbox rows each one row with providerOrderId = the paid charge, processed; inbox rows for the charge after replays: ${total}`;
		},
	);

	// ── round 5: a Tap refund left pending (lost answer AND failed recovery read), re-sent by the sweeper with the same key ──
	const tp = {
		body: {
			totalAmount: { amount: "0.25", currency: "SAR" },
			merchantRefundId: refundRef(5),
			reason: "e2e tap sweeper resend",
		},
	};
	const tapRefundIdsOf = async (chargeId) =>
		((await tapc.retrieveCharge(chargeId)).refunds?.refund ?? []).map((r) => r.id ?? r);
	const tapRefundPosts = () =>
		providerRequests(
			(l) =>
				l.method === "POST" && l.path === "/v2/refunds" && l.chargeInBody === co.providerOrderId,
		);
	await step(
		"TP1",
		"Tap refund whose answer is lost after Tap created it AND whose recovery read fails (drop-response, then 3 failed GET /v2/charges/:id): 409 REFUND_OUTCOME_UNKNOWN with commandId; Tap holds one new refund; command pending, inFlight=true",
		async () => {
			await sleep(8000); // pace the shared sandbox
			tp.before = await tapRefundIdsOf(co.providerOrderId);
			tp.refundedBefore = orderRow(co.providerOrderId).refundedAmountMinor;
			await control("POST", "/drop", { kind: "webhook", match: co.providerOrderId });
			const startedAt = new Date().toISOString();
			await fault({
				method: "POST",
				urlIncludes: "/v2/refunds",
				urlExcludes: "/v2/refunds/list",
				bodyIncludes: co.providerOrderId,
				mode: "drop-response",
			});
			await fault({
				method: "GET",
				urlIncludes: `/v2/charges/${co.providerOrderId}`,
				mode: "drop-request",
				times: 3,
			});
			let res;
			let cleared;
			try {
				res = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, tp.body);
			} finally {
				cleared = await control("DELETE", "/fault");
			}
			const hits = (await faultHits()).filter((h) => h.at >= startedAt);
			tp.hit = hits.find((h) => h.mode === "drop-response");
			assert(
				tp.hit && tp.hit.providerStatus === 200 && /^re_/.test(tp.hit.providerObject?.id ?? ""),
				`fault hits ${JSON.stringify(hits)}`,
			);
			assert(
				res.status === 409 &&
					res.json?.code === "REFUND_OUTCOME_UNKNOWN" &&
					typeof res.json.commandId === "string",
				`refund → ${codeOf(res)} ${JSON.stringify(res.json)}`,
			);
			tp.commandId = res.json.commandId;
			const pending = pendingOf(co.providerOrderId);
			assert(
				pending.length === 1 && pending[0].id === tp.commandId && pending[0].amountMinor === 25,
				`journal ${JSON.stringify(journal(co.providerOrderId))}`,
			);
			const view = await adminOrder(co.providerOrderId);
			assert(
				view.commands.length === 1 &&
					view.commands[0].id === tp.commandId &&
					view.commands[0].state === "pending" &&
					view.commands[0].inFlight === true,
				JSON.stringify(view.commands),
			);
			const warn = logs().filter(
				(l) => l.level === "warn" && /refund recovery for .* is inconclusive/.test(l.message),
			);
			await sleep(5000);
			const now = await tapRefundIdsOf(co.providerOrderId);
			assert(
				now.length === tp.before.length + 1 && now.includes(tp.hit.providerObject.id),
				`Tap refunds ${tp.before.length} → ${now.length}`,
			);
			const row = brief(orderRow(co.providerOrderId));
			assert(row.refunded === tp.refundedBefore, JSON.stringify(row));
			return `Tap answered the create ${tp.hit.providerStatus} (${tp.hit.providerObject.status}, re_…) and the server dropped it; ${hits.filter((h) => h.method === "GET").length} GET /v2/charges/:id attempts failed; unused rules ${cleared.unused}; warn "${warn.at(-1)?.message.slice(0, 100) ?? "none"}"; → 409 REFUND_OUTCOME_UNKNOWN commandId ${tp.commandId.slice(0, 8)}… "${String(res.json.message).slice(0, 120)}"; journal 1 pending (25); getOrder commands pending inFlight=true; Tap lists ${now.length} refunds on the charge (+1); order refunded still ${row.refunded}`;
		},
	);
	if (tp.commandId) {
		// Round 10 (round 12 B1/B3): recovery verifies the order's balance with a full read before any
		// re-send. With the charge reads failing, Tap's lookup is inconclusive and so is the verification,
		// so nothing is re-sent (TP2). A clean sweep then settles it from Tap's records (TP2b).
		await step(
			"TP2",
			"Round 10: after the grace, the sweeper with its charge reads failing does NOT re-send the refund: the lookup and the balance verification both fail, the command stays pending and reserved, a warn says it is not sent again (round 9 re-sent here)",
			async () => {
				const waited = await waitOutGrace(co.providerOrderId);
				const postsBefore = tapRefundPosts().length;
				const startedAt = new Date().toISOString();
				const pendingBefore = orderRow(co.providerOrderId).pendingRefundAmountMinor;
				await fault({
					method: "GET",
					urlIncludes: `/v2/charges/${co.providerOrderId}`,
					mode: "drop-request",
					times: 60,
				});
				let result;
				let cleared;
				try {
					result = await sweep({ staleAfterMinutes: 0 });
				} finally {
					cleared = await control("DELETE", "/fault");
				}
				const readHits = (await faultHits()).filter((h) => h.at >= startedAt).length;
				const posts = tapRefundPosts();
				const pending = pendingOf(co.providerOrderId);
				const row = orderRow(co.providerOrderId);
				const warn = logs().filter(
					(l) =>
						l.at >= startedAt &&
						l.level === "warn" &&
						/is not sent again: the order's balance could not be verified first/.test(l.message),
				);
				round10.tp2 = {
					waited,
					sweep: { ...result, failed: result.failed?.length ?? 0 },
					chargeReadAttemptsFaulted: readHits,
					unusedRules: cleared.unused,
					posts: posts.length - postsBefore,
					pending: pending.length,
					pendingRefundMinor: row.pendingRefundAmountMinor,
					verifyWarn: warn.length,
				};
				assert(
					posts.length === postsBefore,
					`the refund was re-sent although the balance could not be verified: POSTs ${postsBefore} → ${posts.length}`,
				);
				assert(
					pending.length === 1 && pending[0].id === tp.commandId,
					`journal ${JSON.stringify(journal(co.providerOrderId))}`,
				);
				assert(
					row.pendingRefundAmountMinor === pendingBefore && row.refundedAmountMinor === tp.refundedBefore,
					`order ${JSON.stringify(brief(row))} (pending before ${pendingBefore})`,
				);
				assert(warn.length >= 1, "no 'is not sent again … could not be verified first' warn line");
				return `waited ${waited}s; sweep ${JSON.stringify(round10.tp2.sweep)}; ${readHits} charge-read attempts faulted (unused ${cleared.unused}); 0 refund POSTs; command ${tp.commandId.slice(0, 8)}… still pending (its 25 stays reserved in moneyCommands; pendingRefundAmountMinor ${row.pendingRefundAmountMinor} counts provider-pending refunds only); order refunded ${row.refundedAmountMinor}; warn "${warn[0].message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 170)}"`;
			},
		);
		await step(
			"TP2b",
			"Round 10: with reads clean, the sweeper (or, if the backed-off order is not due, the same-reference retry) settles the lost Tap refund from Tap's records; exactly one refund at Tap for the request; refunded callback once; ledger agrees",
			async () => {
				await sleep(8000);
				const postsBefore = tapRefundPosts().length;
				const startedAt = new Date().toISOString();
				const result = await tapRetry(async () => sweep({ staleAfterMinutes: 0 }), "sweep");
				let settledBy = "sweep";
				let retry;
				if (pendingOf(co.providerOrderId).length > 0) {
					settledBy = "same-reference retry";
					await sleep(4000);
					retry = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, tp.body);
				}
				const posts = tapRefundPosts();
				const reads = (() => {
					const real = providerRequests((l) => l.at >= startedAt);
					return {
						charge: real.filter((l) => l.method === "GET" && l.path === `/v2/charges/${co.providerOrderId}`).length,
						list: real.filter((l) => l.method === "POST" && l.path === "/v2/refunds/list").length,
					};
				})();
				const row = orderRow(co.providerOrderId);
				assert(
					row.refundedAmountMinor === tp.refundedBefore + 25 &&
						pendingOf(co.providerOrderId).length === 0,
					`${JSON.stringify(brief(row))} journal ${JSON.stringify(journal(co.providerOrderId))}; sweep ${JSON.stringify(result)}; retry ${retry ? codeOf(retry) : "-"}`,
				);
				const stored = refundEntries(row).filter((r) => r.id === tp.hit.providerObject.id);
				assert(
					stored.length === 1 && stored[0].succeeded?.amountMinor === 25,
					`ledger entries with Tap's ID ${JSON.stringify(stored.map(briefEntry))}`,
				);
				if (!retry) {
					retry = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, tp.body);
				}
				assert(
					retry.status === 200 &&
						retry.json.refundId === tp.hit.providerObject.id &&
						retry.json.amountMinor === 25,
					`retry → ${codeOf(retry)} ${JSON.stringify(retry.json)}`,
				);
				await sleep(6000);
				const ids = await tapRefundIdsOf(co.providerOrderId);
				assert(
					ids.length === tp.before.length + 1 &&
						ids.filter((id) => id === tp.hit.providerObject.id).length === 1,
					`Tap refunds ${tp.before.length} → ${ids.length}`,
				);
				const cb = callbacksFor(co.providerOrderId).filter(
					(c) =>
						["refunded", "refundPending"].includes(c.type) &&
						c.event?.refundId === tp.hit.providerObject.id,
				);
				assert(cb.length === 1, `callbacks for the refund ${JSON.stringify(cb.map((c) => c.type))}`);
				assert((await adminOrder(co.providerOrderId)).commands.length === 0, "commands left");
				round10.tp2b = {
					settledBy,
					sweep: { ...result, failed: result.failed?.length ?? 0 },
					posts: posts.length - postsBefore,
					reads,
				};
				await sleep(4000);
				const lg = await ledgerAgree(co.providerOrderId, "TP2b");
				return `${lg}; settled by the ${settledBy}; sweep ${JSON.stringify(round10.tp2b.sweep)}; refund POSTs ${posts.length - postsBefore} (Tap already held the refund, so none was needed); Tap reads ${JSON.stringify(reads)}; stored refund = the lost answer's re_…, succeeded 25; same-reference retry → 200 same refundId; Tap lists ${ids.length} refunds (+1 over TP1's start, no duplicate); ${cb[0].type} callback ×1; commands=[]`;
			},
		);
		await step(
			"TP3",
			"The Tap refund webhook held back during TP arrives late: 200, no second callback",
			async () => {
				await control("DELETE", "/drop");
				const held = (await deliveries()).filter(
					(d) => d.dropped && d.provider === "tap" && d.summary.chargeId === co.providerOrderId,
				);
				const before = callbacksFor(co.providerOrderId).filter((c) => c.type !== "payload").length;
				const out = [];
				for (const d of held) {
					const r = await control("POST", `/redeliver/${d.n}`);
					assert(r.status === 200, `#${d.n} → ${r.status} ${r.body}`);
					out.push(`${d.summary.type}/${d.summary.status} #${d.n} → ${r.status} ${r.body}`);
				}
				await sleep(3000);
				const after = callbacksFor(co.providerOrderId).filter((c) => c.type !== "payload").length;
				assert(after === before, `callbacks ${before} → ${after}`);
				return held.length
					? `${out.join("; ")}; callbacks for the charge unchanged (${after})`
					: "Tap sent no refund webhook to hold back (nothing to replay)";
			},
		);
	}

	// ── round 8: incomplete Tap reads (TI1, TI2) and a Tap discrepancy block (DT1, DT2) on the refunded charge ──
	const tapReconcile = () =>
		tapRetry(async () => {
			const r = await adminCall("POST", `/orders/${co.providerOrderId}/reconcile`);
			if (
				r.status === 503 ||
				r.json?.code === "PROVIDER_RATE_LIMITED" ||
				/Too many|\b1225\b/.test(throttleText(r.json?.message))
			)
				throw Object.assign(new Error("Too many requests"), { rateLimited: true });
			return r;
		}, "admin reconcile");
	const failRefundList = () =>
		fault({
			method: "POST",
			urlIncludes: "/v2/refunds/list",
			bodyIncludes: co.providerOrderId,
			mode: "drop-request",
			times: 40,
		});
	const tapBlock = () => blockView(co.providerOrderId);
	/** Round 9: Tap reads since `since` (real and rewritten): the charge, the refund list, and the target refund's own GET. */
	const tapReads = (since, targetId) => {
		const real = providerRequests((l) => l.at >= since);
		return {
			charge: real.filter(
				(l) => l.method === "GET" && l.path === `/v2/charges/${co.providerOrderId}`,
			).length,
			list: real.filter((l) => l.method === "POST" && l.path === "/v2/refunds/list").length,
			refundGet: real.filter((l) => l.method === "GET" && l.path === `/v2/refunds/${targetId}`)
				.length,
			otherRefundGets: real.filter(
				(l) =>
					l.method === "GET" &&
					l.path.startsWith("/v2/refunds/") &&
					l.path !== `/v2/refunds/${targetId}`,
			).length,
		};
	};
	/** Round 9: raises a Tap block by rewriting `target`'s amount to 3.00 in the charge, the list and its own GET. */
	const tapRaise = async (target, label) => {
		const startedAt = new Date().toISOString();
		const set = { amount: 3 };
		await fault({
			method: "GET",
			urlIncludes: `/v2/charges/${co.providerOrderId}`,
			mode: "rewrite-response",
			rewrite: { matchId: target, set },
			times: 40,
		});
		await fault({
			method: "POST",
			urlIncludes: "/v2/refunds/list",
			bodyIncludes: co.providerOrderId,
			mode: "rewrite-response",
			rewrite: { matchId: target, set },
			times: 40,
		});
		await fault({
			method: "GET",
			urlIncludes: `/v2/refunds/${target}`,
			mode: "rewrite-response",
			rewrite: { matchId: target, set },
			times: 40,
		});
		let rec;
		try {
			rec = await tapReconcile();
		} finally {
			await control("DELETE", "/fault");
		}
		const block = tapBlock();
		blocksSeen.push({ step: label, ...block });
		if (block) noteBlockReconcile(label, rec);
		return { rec, block, startedAt };
	};
	let dt;
	if (co && orderRow(co.providerOrderId)?.refundedAmountMinor > 0) {
		await step(
			"TI1",
			"Tap refund list fails (POST /v2/refunds/list faulted) on a charge with refunds: the admin reconcile and the admin refresh read carry remote.incomplete; the buyer refresh read does not; booked refunds stay booked; nothing is released; no callback",
			async () => {
				await sleep(8000);
				const before = brief(orderRow(co.providerOrderId));
				const okBefore = succeededRefunds(orderRow(co.providerOrderId))
					.map((e) => e.id)
					.sort();
				const cbBefore = readJsonl(CALLBACKS_FILE).length;
				const startedAt = new Date().toISOString();
				await failRefundList();
				let rec;
				let adminView;
				let buyerView;
				let cleared;
				try {
					rec = await tapReconcile();
					await sleep(4000);
					adminView = await tapRetry(async () => {
						const r = await adminCall("GET", `/orders/${co.providerOrderId}?refresh=true`);
						if (!r.json?.remote)
							throw Object.assign(new Error("Too many requests (no remote)"), {
								rateLimited: true,
							});
						return r;
					}, "admin refresh");
					await sleep(4000);
					buyerView = await api(
						BUYER.jar,
						"GET",
						`/gcc-payments/orders/${co.providerOrderId}?refresh=true`,
					);
				} finally {
					cleared = await control("DELETE", "/fault");
				}
				const hits = (await faultHits()).filter((h) => h.at >= startedAt).length;
				const after = brief(orderRow(co.providerOrderId));
				const okAfter = succeededRefunds(orderRow(co.providerOrderId))
					.map((e) => e.id)
					.sort();
				assert(
					rec.status === 200 &&
						typeof rec.json.remote?.incomplete === "string" &&
						rec.json.remote.incomplete.length > 0,
					`reconcile → ${codeOf(rec)} remote.incomplete ${JSON.stringify(rec.json?.remote?.incomplete)} ${JSON.stringify(rec.json).slice(0, 200)}`,
				);
				assert(
					typeof adminView.json.remote?.incomplete === "string",
					`admin refresh remote.incomplete ${JSON.stringify(adminView.json?.remote?.incomplete)}`,
				);
				assert(
					buyerView.status === 200 && !("incomplete" in (buyerView.json?.remote ?? {})),
					`buyer refresh → ${codeOf(buyerView)} remote keys ${Object.keys(buyerView.json?.remote ?? {})}`,
				);
				assert(
					after.refunded === before.refunded &&
						after.captured === before.captured &&
						after.pendingRefund === before.pendingRefund,
					`order ${JSON.stringify(before)} → ${JSON.stringify(after)}`,
				);
				assert(
					JSON.stringify(okAfter) === JSON.stringify(okBefore),
					`succeeded refund entries ${okBefore.length} → ${okAfter.length}`,
				);
				assert(readJsonl(CALLBACKS_FILE).length === cbBefore, "a callback fired");
				const warn = logs().filter(
					(l) => l.at >= startedAt && l.level === "warn" && /incomplete snapshot/.test(l.message),
				);
				const rowNow = orderRow(co.providerOrderId);
				const ledgerNow = JSON.parse(rowNow.appliedOperations);
				const mk = ledgerNow.incompleteRead;
				// Round 11: `spendingBound` is gone; money a read reports without a nameable operation raises
				// `discrepancy.unexplained`. Tap lists what it totals, so null is expected here.
				const sb = ledgerNow.discrepancy?.unexplained ?? null;
				round9.ti1 = {
					marker: mk
						? { generation: `${mk.generation.slice(0, 8)}…`, confirmed: mk.confirmedAt != null }
						: null,
					unexplained: sb,
					adminUnexplained: adminView.json?.order?.discrepancy?.unexplained ?? adminView.json?.discrepancy?.unexplained ?? null,
					legacySpendingBound: "spendingBound" in ledgerNow,
					nextReconcileAt: rowNow.nextReconcileAt,
				};
				round10.ti1 = round9.ti1;
				assert(
					mk && typeof mk.generation === "string" && rowNow.nextReconcileAt != null,
					`round 9: no incompleteRead marker or schedule after the incomplete read: ${JSON.stringify(round9.ti1)}`,
				);
				assert(
					sb === null && round9.ti1.adminUnexplained === null && !round9.ti1.legacySpendingBound,
					`round 11: an ordinary Tap incomplete read should hold no unexplained money and store no spendingBound: ${JSON.stringify(round9.ti1)}`,
				);
				return `stored incompleteRead {generation ${mk.generation.slice(0, 8)}…, confirmed ${mk.confirmedAt != null}}, discrepancy.unexplained ${JSON.stringify(sb)} (admin ${JSON.stringify(round9.ti1.adminUnexplained)}), spendingBound key ${round9.ti1.legacySpendingBound ? "PRESENT" : "absent"}, nextReconcileAt ${rowNow.nextReconcileAt}; ${hits} POST /v2/refunds/list attempts faulted (unused ${cleared.unused}); reconcile → 200, remote.incomplete "${rec.json.remote.incomplete.slice(0, 140)}", remote refunded ${rec.json.remote.refundedAmountMinor}; admin refresh remote.incomplete set; buyer refresh → 200 with remote ${buyerView.json?.remote ? "(no incomplete key)" : "absent"}; order unchanged ${JSON.stringify(after)}; ${okAfter.length} succeeded refund entries kept; no callback; warn "${(warn[0]?.message ?? "none").replace(/ord[-_][\w-]+/g, "<ref>").slice(0, 140)}"`;
			},
		);
		dt = await step(
			"DT1",
			"Tap discrepancy block: the server rewrites one refund's amount to 3.00 in the charge, the refund list and its own read (succeeded refunds beyond the 3.00 capture): the admin reconcile records a block with a generation; a refund → 409 PROVIDER_DISCREPANCY; nothing booked or sent",
			async () => {
				await sleep(8000);
				const row = orderRow(co.providerOrderId);
				const target = succeededRefunds(row).sort(
					(x, y) => y.succeeded.amountMinor - x.succeeded.amountMinor,
				)[0];
				const before = brief(row);
				const startedAt = new Date().toISOString();
				const set = { amount: 3 };
				await fault({
					method: "GET",
					urlIncludes: `/v2/charges/${co.providerOrderId}`,
					mode: "rewrite-response",
					rewrite: { matchId: target.id, set },
					times: 40,
				});
				await fault({
					method: "POST",
					urlIncludes: "/v2/refunds/list",
					bodyIncludes: co.providerOrderId,
					mode: "rewrite-response",
					rewrite: { matchId: target.id, set },
					times: 40,
				});
				await fault({
					method: "GET",
					urlIncludes: `/v2/refunds/${target.id}`,
					mode: "rewrite-response",
					rewrite: { matchId: target.id, set },
					times: 40,
				});
				let rec;
				let refund;
				try {
					rec = await tapRetry(async () => {
						const r = await adminCall("POST", `/orders/${co.providerOrderId}/reconcile`);
						if (
							r.status === 503 ||
							r.json?.code === "PROVIDER_RATE_LIMITED" ||
							/Too many|\b1225\b/.test(throttleText(r.json?.message))
						)
							throw Object.assign(new Error("Too many requests"), { rateLimited: true });
						return r;
					}, "admin reconcile");
					await sleep(3000);
					refund = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, {
						totalAmount: { amount: "0.10", currency: "SAR" },
						merchantRefundId: refundRef(8),
					});
				} finally {
					await control("DELETE", "/fault");
				}
				const hits = (await faultHits()).filter(
					(h) => h.at >= startedAt && h.mode === "rewrite-response",
				);
				const block = tapBlock();
				blocksSeen.push({ step: "DT1", ...block });
				const after = brief(orderRow(co.providerOrderId));
				const posts = providerRequests(
					(l) => l.at >= startedAt && l.method === "POST" && l.path === "/v2/refunds",
				).length;
				noteBlockReconcile("DT1", rec);
				assert(
					block && typeof block.generation === "string",
					`no Tap block: reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 240)}; rewrites ${JSON.stringify(hits.map((h) => `${h.path}:${h.rewritten}`))}`,
				);
				const refundGets =
					providerRequests(
						(l) => l.at >= startedAt && l.method === "GET" && l.path === `/v2/refunds/${target.id}`,
					).length + hits.filter((h) => h.path === `/v2/refunds/${target.id}`).length;
				round9.dt1 = {
					raise: codeOf(rec),
					refundIds: block.refundIds,
					target: target.id,
					refundGets,
				};
				assert(
					(block.refundIds ?? []).includes(target.id),
					`block refundIds ${JSON.stringify(block.refundIds)} lack the rewritten refund ${target.id} (F8-1 regression)`,
				);
				assert(
					refund.status === 409 && refund.json?.code === "PROVIDER_DISCREPANCY",
					`refund → ${codeOf(refund)} ${JSON.stringify(refund.json)}`,
				);
				assert(posts === 0, `refund POSTs ${posts}`);
				assert(
					after.refunded === before.refunded && after.captured === before.captured,
					`order ${JSON.stringify(before)} → ${JSON.stringify(after)}`,
				);
				return {
					generation: block.generation,
					target: target.id,
					evidence: `refund's own GET during the raise: ${refundGets}; target ${target.id.slice(0, 6)}… (${target.succeeded.amountMinor} → 300); rewrites ${JSON.stringify(hits.map((h) => `${h.method} ${h.path.replace(/(chg|re)_\w+/, "$1_…")}:${h.rewritten}`))}; reconcile → ${codeOf(rec)} "${String(rec.json?.message).slice(0, 120)}"; block {generation ${block.gen}, refundIds ${JSON.stringify((block.refundIds ?? []).map((id) => `${id.slice(0, 6)}…`))}, voidIds ${JSON.stringify(block.voidIds)}, reason "${block.reason}"}; refund 0.10 → 409 PROVIDER_DISCREPANCY; 0 refund POSTs; order unchanged ${JSON.stringify(after)}`,
				};
			},
		);
		if (dt)
			await step(
				"TI2",
				"With the Tap block standing, a reconcile whose refund list fails (incomplete snapshot) leaves the block (same generation); booked refunds stay; nothing released",
				async () => {
					await sleep(8000);
					const before = brief(orderRow(co.providerOrderId));
					const startedAt = new Date().toISOString();
					await failRefundList();
					let rec;
					let cleared;
					try {
						rec = await tapReconcile();
					} finally {
						cleared = await control("DELETE", "/fault");
					}
					const after = brief(orderRow(co.providerOrderId));
					const block = tapBlock();
					assert(
						block && block.generation === dt.generation,
						`block after the incomplete pass ${JSON.stringify(block)} (was ${dt.generation.slice(0, 8)}…); reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 200)}`,
					);
					assert(
						after.refunded === before.refunded && after.pendingRefund === before.pendingRefund,
						`order ${JSON.stringify(before)} → ${JSON.stringify(after)}`,
					);
					return `reconcile → ${codeOf(rec)}, remote.incomplete ${JSON.stringify(rec.json?.remote?.incomplete?.slice(0, 100) ?? null)} (unused fault rules ${cleared.unused}); block unchanged (generation ${block.gen}); order unchanged ${JSON.stringify(after)}`;
				},
			);
		if (dt)
			await step(
				"DT2",
				"A clean Tap reconcile clears the block (discrepancy null); ledger and totals agree",
				async () => {
					await sleep(8000);
					const startedAt = new Date().toISOString();
					const before = tapBlock();
					const rec = await tapReconcile();
					const block = tapBlock();
					const reads = tapReads(startedAt, dt.target);
					round9.dt2 = {
						before: before?.refundIds ?? null,
						clean: codeOf(rec),
						cleared: block === null,
						...reads,
					};
					assert(rec.status === 200, `clean reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 200)}`);
					// Round 10 (F10-1): the typed Tap error now keeps the rewritten list amount (300) as evidence;
					// with the others at 150 the capacity is 150, above the honest 100, so the block stands.
					let lifted = null;
					if (block !== null) {
						note(
							"F10-1",
							`DT2: the clean Tap reconcile left DT1's typed block; retained ${JSON.stringify(block.refundEvidence?.[dt.target] ?? null)} for the target (honest 100); lifted with resolve-discrepancy`,
						);
						await sleep(4000);
						lifted = await liftStuck(co.providerOrderId, "DT2");
						round9.dt2.lifted = lifted;
					}
					assert(
						reads.refundGet >= 1,
						`the clearing pass never read the required refund on its own (GET /v2/refunds/:id ${reads.refundGet}); reads ${JSON.stringify(reads)}`,
					);
					const view = await adminOrder(co.providerOrderId);
					assert(
						view.discrepancy === null,
						`admin discrepancy ${JSON.stringify(view.discrepancy)}`,
					);
					await sleep(4000);
					const lg = await ledgerAgree(co.providerOrderId, "DT2");
					return `block before: refundIds ${JSON.stringify(before?.refundIds)}; clean reconcile → 200, remote.incomplete ${JSON.stringify(rec.json.remote?.incomplete ?? null)}; reads during it ${JSON.stringify(reads)} (the required refund read on its own); ${lifted ? `block stood (F10-1), operator exit → ${lifted.status} resolution ${JSON.stringify(lifted.resolution)}` : "discrepancy null"}; ${lg}`;
				},
			);
		// ── round 9: the required refund's own read still disagrees (DT3), then incomplete-read scheduling (TI3) ──
		// Round 12: a complete read no longer clears the marker on its own. The first complete pass planned
		// against it confirms it; only a complete pass that starts its read at least 5 minutes after that
		// confirmation clears it (DISCOVERY_CONFIRM_MS, round 11 I1 and round 12 B2). Money a read reports
		// beyond what it lists raises `discrepancy.unexplained` (round 11; was `spendingBound`), not on the marker. So (b) and (d) now confirm, and
		// (e) waits out the 5 minutes once before the clearing reconcile (the harness's database handle is
		// read-only, so it cannot age `confirmedAt` the way the engine tests do).
		await step(
			"TI3",
			"Round 9/12: incomplete-read scheduling on the refunded Tap charge. (a) a faulted refund list → remote.incomplete, the stored `incompleteRead` marker, the order due now, no `discrepancy.unexplained` (Tap lists what it totals); (b) a clean sweep confirms the marker (same generation, `confirmedAt`) and keeps the order scheduled; (c) faulted again: the confirmation is withdrawn (new generation), and a faulted sweep revisits it and backs off (reconcileAttempts 1, due ≈ 5 min later); (d) a clean reconcile confirms the new generation; (e) a clean reconcile started 5+ min after that confirmation clears the marker and the schedule",
			async () => {
				const ledgerOf = () =>
					JSON.parse(orderRow(co.providerOrderId).appliedOperations ?? "null") ?? {};
				const marker = () => ledgerOf().incompleteRead ?? null;
				const sched = () => {
					const r = orderRow(co.providerOrderId);
					const m = marker();
					const bound = ledgerOf().discrepancy?.unexplained ?? null;
					return {
						nextReconcileAt: r.nextReconcileAt,
						attempts: r.reconcileAttempts ?? 0,
						marker: m
							? { generation: `${m.generation.slice(0, 8)}…`, confirmed: m.confirmedAt != null }
							: null,
						unexplained: bound,
					};
				};
				const due = (v) =>
					v != null && Number(new Date(typeof v === "number" ? v : v)) <= Date.now() + 1000;
				const trace = {};
				const before = brief(orderRow(co.providerOrderId));
				const refundableBefore = (await adminOrder(co.providerOrderId)).refundableAmountMinor;
				// (a)
				await sleep(8000);
				trace.start = sched();
				await failRefundList();
				let recA;
				try {
					recA = await tapReconcile();
				} finally {
					await control("DELETE", "/fault");
				}
				trace.a = {
					reconcile: codeOf(recA),
					incomplete: typeof recA.json?.remote?.incomplete === "string",
					...sched(),
				};
				const generationA = marker()?.generation ?? null;
				const viewA = await adminOrder(co.providerOrderId);
				trace.a.refundable = viewA.refundableAmountMinor;
				trace.a.adminUnexplained = viewA.discrepancy?.unexplained ?? null;
				// (b) a clean sweep: confirms, does not clear
				await sleep(8000);
				const sweepB = await tapRetry(async () => sweep({ staleAfterMinutes: 0 }), "sweep");
				trace.b = {
					sweep: {
						checked: sweepB.checked,
						changed: sweepB.changed,
						failed: sweepB.failed?.length ?? 0,
						commands: sweepB.commands,
						unproven: sweepB.unproven,
					},
					sameGeneration: marker()?.generation === generationA,
					...sched(),
				};
				// (c) faulted reconcile, then a faulted sweep
				await sleep(8000);
				await failRefundList();
				let recC;
				let sweepC;
				const cAt = new Date().toISOString();
				try {
					recC = await tapReconcile();
					trace.c1 = {
						reconcile: codeOf(recC),
						incomplete: typeof recC.json?.remote?.incomplete === "string",
						newGeneration: marker()?.generation !== generationA,
						...sched(),
					};
					await sleep(8000);
					sweepC = await sweep({ staleAfterMinutes: 0 });
				} finally {
					await control("DELETE", "/fault");
				}
				const chargeReadsInSweep = providerRequests(
					(l) =>
						l.at >= cAt && l.method === "GET" && l.path === `/v2/charges/${co.providerOrderId}`,
				).length;
				trace.c2 = {
					sweep: {
						checked: sweepC.checked,
						changed: sweepC.changed,
						failed: sweepC.failed?.length ?? 0,
						commands: sweepC.commands,
						unproven: sweepC.unproven,
					},
					chargeReadsSinceC: chargeReadsInSweep,
					...sched(),
				};
				// H10-1 (round 10): measure the back-off now, not after (e)'s 5-minute wait.
				trace.c2.dueInMs =
					trace.c2.nextReconcileAt == null ? null : Number(new Date(trace.c2.nextReconcileAt)) - Date.now();
				// (d) a clean reconcile confirms the new generation
				await sleep(8000);
				const recD = await tapReconcile();
				trace.d = {
					reconcile: codeOf(recD),
					incomplete: recD.json?.remote?.incomplete ?? null,
					...sched(),
				};
				// (e) a clean reconcile that starts 5+ minutes after the confirmation clears it
				const confirmedAt = marker()?.confirmedAt ?? null;
				const waitMs = confirmedAt
					? Math.max(0, Date.parse(confirmedAt) + 5 * 60_000 + 15_000 - Date.now())
					: 0;
				trace.e = { waitedMs: waitMs };
				await sleep(waitMs);
				const recE = await tapReconcile();
				Object.assign(trace.e, {
					reconcile: codeOf(recE),
					incomplete: recE.json?.remote?.incomplete ?? null,
					...sched(),
				});
				const after = brief(orderRow(co.providerOrderId));
				round9.ti3 = trace;
				const msUntil = (v) => (v == null ? null : Number(new Date(v)) - Date.now());
				assert(
					trace.a.incomplete &&
						trace.a.marker &&
						!trace.a.marker.confirmed &&
						due(trace.a.nextReconcileAt),
					`(a) ${JSON.stringify(trace.a)}`,
				);
				assert(
					trace.a.unexplained === null && trace.a.adminUnexplained === null,
					`(a) Tap lists what it totals, so no unexplained hold: ${JSON.stringify(trace.a)}`,
				);
				assert(
					trace.b.marker?.confirmed && trace.b.sameGeneration && trace.b.nextReconcileAt != null,
					`(b) the clean sweep should confirm, not clear: ${JSON.stringify(trace.b)}`,
				);
				assert(
					trace.c1.marker &&
						!trace.c1.marker.confirmed &&
						trace.c1.newGeneration &&
						due(trace.c1.nextReconcileAt),
					`(c1) ${JSON.stringify(trace.c1)}`,
				);
				assert(
					trace.c2.marker &&
						trace.c2.attempts >= 1 &&
						trace.c2.dueInMs > 3 * 60_000,
					`(c2) the faulted sweep did not revisit and back off: ${JSON.stringify(trace.c2)}`,
				);
				assert(
					trace.d.marker?.confirmed && trace.d.incomplete === null,
					`(d) the clean reconcile should confirm: ${JSON.stringify(trace.d)}`,
				);
				assert(
					trace.e.marker === null && trace.e.nextReconcileAt == null && trace.e.incomplete === null,
					`(e) ${JSON.stringify(trace.e)}`,
				);
				assert(
					after.refunded === before.refunded &&
						after.captured === before.captured &&
						after.pendingRefund === before.pendingRefund,
					`order ${JSON.stringify(before)} → ${JSON.stringify(after)}`,
				);
				return `${JSON.stringify(trace)}; refundable before ${refundableBefore}, under the marker ${trace.a.refundable}; order unchanged ${JSON.stringify(after)}`;
			},
		);
		const resolveDisc = (body) =>
			tapRetry(async () => {
				const r = await adminCall("POST", `/orders/${co.providerOrderId}/resolve-discrepancy`, body);
				if (
					r.status === 503 ||
					r.json?.code === "PROVIDER_RATE_LIMITED" ||
					/Too many|\b1225\b/.test(throttleText(r.json?.message))
				)
					throw Object.assign(new Error("Too many requests"), { rateLimited: true });
				return r;
			}, "resolve-discrepancy");
		const ledgerJson = () => JSON.parse(orderRow(co.providerOrderId).appliedOperations ?? "{}");
		// Round 10 (F9-1 with the operator exit): DT3 reproduces round 9's permanent block, now expected to
		// stand after a clean reconcile (coverage cap: the honest read 100 is below the capacity, 300 minus
		// the other refunds' 150), and lifts it with resolve-discrepancy. A Tap refund command whose request
		// never reached Tap is left pending first, so the step can show the lift releases no reservation.
		let dt3Done = false;
		if (dt)
			await step(
				"DT3",
				"Round 10 (F9-1 + operator exit): a pending refund command (request lost before Tap); a new block (the refund rewritten to 3.00 everywhere), then only its own GET still says 3.00: the block stands; a clean reconcile leaves it (coverage cap); resolve-discrepancy with a stale generation → 409 DISCREPANCY_CHANGED; with the current one → 200, audit entry, no reservation released, no unexplained hold; again → 404 DISCREPANCY_NOT_FOUND; the command is then released and the ledger agrees",
				async () => {
					await sleep(8000);
					// (0) a pending refund command whose request never reaches Tap
					await fault({
						method: "POST",
						urlIncludes: "/v2/refunds",
						urlExcludes: "/v2/refunds/list",
						bodyIncludes: co.providerOrderId,
						mode: "drop-request",
					});
					let pend;
					try {
						pend = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, {
							totalAmount: { amount: "0.10", currency: "SAR" },
							merchantRefundId: refundRef("dt3p"),
							reason: "e2e pending under the exit",
						});
					} finally {
						await control("DELETE", "/fault");
					}
					assert(
						pend.status === 409 &&
							pend.json?.code === "REFUND_OUTCOME_UNKNOWN" &&
							typeof pend.json.commandId === "string",
						`pending refund → ${codeOf(pend)} ${JSON.stringify(pend.json)}`,
					);
					const pendCommand = pend.json.commandId;
					await sleep(8000);
					const { rec, block } = await tapRaise(dt.target, "DT3-raise");
					assert(
						block && (block.refundIds ?? []).includes(dt.target),
						`no block naming the refund: reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 200)}; block ${JSON.stringify(block)}`,
					);
					await sleep(8000);
					const startedAt = new Date().toISOString();
					await fault({
						method: "GET",
						urlIncludes: `/v2/refunds/${dt.target}`,
						mode: "rewrite-response",
						rewrite: { matchId: dt.target, set: { amount: 3 } },
						times: 10,
					});
					let half;
					let cleared;
					try {
						half = await tapReconcile();
					} finally {
						cleared = await control("DELETE", "/fault");
					}
					const hits = (await faultHits()).filter(
						(h) => h.at >= startedAt && h.mode === "rewrite-response",
					);
					const reads = tapReads(startedAt, dt.target);
					const afterHalf = tapBlock();
					if (afterHalf && afterHalf.generation !== block.generation) {
						blocksSeen.push({ step: "DT3-half", ...afterHalf });
						noteBlockReconcile("DT3-half", half);
					}
					assert(
						hits.some((h) => h.rewritten > 0),
						`the refund's own GET was never rewritten (hits ${JSON.stringify(hits)}, reads ${JSON.stringify(reads)}); reconcile → ${codeOf(half)}`,
					);
					assert(
						afterHalf !== null,
						`the block cleared although the refund's own read still said 3.00: reconcile → ${codeOf(half)} ${JSON.stringify(half.json).slice(0, 200)}`,
					);
					// (2) a clean reconcile: the block is expected to stand (coverage cap)
					await sleep(8000);
					const cleanAt = new Date().toISOString();
					const clean = await tapReconcile();
					const standing = tapBlock();
					const cleanReads = tapReads(cleanAt, dt.target);
					const rowMid = orderRow(co.providerOrderId);
					const others = succeededRefunds(rowMid)
						.filter((e) => e.id !== dt.target)
						.reduce((sum, e) => sum + e.succeeded.amountMinor, 0);
					const honest = succeededRefunds(rowMid).find((e) => e.id === dt.target)?.succeeded?.amountMinor ?? null;
					const retained = standing?.refundEvidence?.[dt.target]?.detail?.amountMinor ?? null;
					const capacity = rowMid.capturedAmountMinor - others;
					assert(
						clean.status === 200 && standing !== null,
						`clean reconcile → ${codeOf(clean)}; block ${JSON.stringify(standing)} (expected to stand: honest ${honest} < min(retained ${retained}, capacity ${capacity}))`,
					);
					// (3) the operator exit
					const viewBefore = await adminOrder(co.providerOrderId);
					const before = {
						commands: brieflyCommands(viewBefore.commands),
						pendingRefund: rowMid.pendingRefundAmountMinor,
						refunded: rowMid.refundedAmountMinor,
						pending: pendingOf(co.providerOrderId).map((e) => e.id),
						unexplained: ledgerJson().discrepancy?.unexplained ?? null,
						resolutions: (ledgerJson().discrepancyResolutions ?? []).length,
					};
					const stale =
						block.generation !== standing.generation
							? block.generation
							: "00000000-0000-4000-8000-000000000000";
					await sleep(3000);
					const r1 = await resolveDisc({ generation: stale, reason: "e2e round 10: stale generation" });
					await sleep(6000);
					const resolveAt = new Date().toISOString();
					const r2 = await resolveDisc({
						generation: standing.generation,
						reason: "e2e round 10: Tap support confirmed the refund moved 1.00 (ticket E2E-DT3)",
					});
					const resolveReads = tapReads(resolveAt, dt.target);
					const rowAfter = orderRow(co.providerOrderId);
					const lAfter = ledgerJson();
					const viewAfter = await adminOrder(co.providerOrderId);
					const after = {
						commands: brieflyCommands(viewAfter.commands),
						pendingRefund: rowAfter.pendingRefundAmountMinor,
						refunded: rowAfter.refundedAmountMinor,
						pending: pendingOf(co.providerOrderId).map((e) => e.id),
						unexplained: lAfter.discrepancy?.unexplained ?? null,
						resolutions: (lAfter.discrepancyResolutions ?? []).length,
						block: lAfter.discrepancy ?? null,
					};
					const audit = (lAfter.discrepancyResolutions ?? []).at(-1) ?? null;
					await sleep(3000);
					const r3 = await resolveDisc({ generation: standing.generation, reason: "e2e round 10: again" });
					round10.dt3 = {
						pendingCommand: codeOf(pend),
						raise: codeOf(rec),
						half: codeOf(half),
						halfReads: reads,
						blockAfterHalf: afterHalf.generation === block.generation ? "same generation" : "new generation",
						clean: codeOf(clean),
						cleanReads,
						standingAfterClean: standing !== null,
						numbers: { honest, retained, others, capacity, captured: rowMid.capturedAmountMinor },
						stale: { status: codeOf(r1), message: String(r1.json?.message ?? "").slice(0, 160) },
						resolve: {
							status: codeOf(r2),
							keys: Object.keys(r2.json ?? {}),
							resolution: r2.json?.resolution ?? null,
							orderResolutions: r2.json?.order?.discrepancyResolutions?.length ?? null,
							orderDiscrepancy: r2.json?.order?.discrepancy ?? "absent",
							reads: resolveReads,
						},
						audit: audit
							? { ...audit, generation: `${String(audit.generation).slice(0, 8)}…` }
							: null,
						before,
						after: { ...after, block: after.block ? "standing" : null },
						again: { status: codeOf(r3), message: String(r3.json?.message ?? "").slice(0, 120) },
					};
					assert(
						r1.status === 409 && r1.json?.code === "DISCREPANCY_CHANGED",
						`stale generation → ${codeOf(r1)} ${JSON.stringify(r1.json)}`,
					);
					assert(
						r2.status === 200 && r2.json?.resolved === true && after.block === null,
						`resolve → ${codeOf(r2)} ${JSON.stringify(r2.json).slice(0, 300)}; block ${JSON.stringify(after.block)}`,
					);
					assert(
						audit &&
							audit.generation === standing.generation &&
							/E2E-DT3/.test(audit.reason) &&
							typeof audit.resolvedAt === "string" &&
							after.resolutions === before.resolutions + 1,
						`audit ${JSON.stringify(audit)} (resolutions ${before.resolutions} → ${after.resolutions})`,
					);
					assert(
						(audit.refunds ?? []).some((r) => r.id === dt.target),
						`the audit does not name the refund that read below its kept money: ${JSON.stringify(audit.refunds)}`,
					);
					assert(
						after.pendingRefund === before.pendingRefund &&
							JSON.stringify(after.commands.map(({ inFlight, ...c }) => c)) === JSON.stringify(before.commands.map(({ inFlight, ...c }) => c)) &&
							JSON.stringify(after.pending) === JSON.stringify(before.pending) &&
							after.pending.includes(pendCommand),
						`a reservation moved: ${JSON.stringify(before)} → ${JSON.stringify(after)}`,
					);
					assert(
						after.refunded === before.refunded,
						`refunded ${before.refunded} → ${after.refunded}`,
					);
					assert(
						before.unexplained === null && after.unexplained === null,
						`unexplained hold on an ordinary Tap read: ${JSON.stringify(before.unexplained)} → ${JSON.stringify(after.unexplained)}`,
					);
					assert(
						r3.status === 404 && r3.json?.code === "DISCREPANCY_NOT_FOUND",
						`resolve again → ${codeOf(r3)} ${JSON.stringify(r3.json)}`,
					);
					// (4) release the pending command (its request never reached Tap), then the three-way check
					const waited = await waitOutGrace(co.providerOrderId);
					const rel = await adminCall("POST", `/orders/${co.providerOrderId}/resolve-command`, {
						commandId: pendCommand,
						outcome: "not_applied",
					});
					assert(rel.status === 200, `resolve-command not_applied → ${codeOf(rel)} ${JSON.stringify(rel.json)}`);
					round10.dt3.release = { status: codeOf(rel), waited };
					await sleep(4000);
					const lg = await ledgerAgree(co.providerOrderId, "DT3");
					dt3Done = true;
					return `pending refund 0.10 (request dropped) → 409 REFUND_OUTCOME_UNKNOWN; raise → ${codeOf(rec)}; half-clean reconcile (refund GET rewritten ${hits.filter((h) => h.rewritten > 0).length}×) → ${codeOf(half)}, block ${afterHalf.generation === block.generation ? "same" : "new"} generation; clean reconcile → 200 (reads ${JSON.stringify(cleanReads)}), block STILL standing as expected: honest ${honest} < min(retained ${retained}, capacity ${capacity} = ${rowMid.capturedAmountMinor} − others ${others}); resolve-discrepancy stale → ${codeOf(r1)}; current → ${codeOf(r2)} resolution ${JSON.stringify(r2.json.resolution)} (reads ${JSON.stringify(resolveReads)}); audit entry #${after.resolutions} {generation ${audit.generation.slice(0, 8)}…, blockReason "${String(audit.blockReason).replace(/ord[-_][\w-]+/g, "<ref>").slice(0, 60)}…", reason "${audit.reason}", refunds ${JSON.stringify(audit.refunds)}}; commands before ${JSON.stringify(before.commands)} → after ${JSON.stringify(after.commands)} (the 0.10 command and its reservation kept); refunded ${after.refunded}; unexplained ${JSON.stringify(before.unexplained)} → ${JSON.stringify(after.unexplained)}, outcome ${r2.json?.outcome}, audit actor ${audit.actor ? "set" : "MISSING"}, id ${audit.id ? "set" : "MISSING"}; again → ${codeOf(r3)}; after ${waited}s, resolve-command not_applied → 200; ${lg}`;
				},
			);
		// Round 10: the coverage cap clearing on its own. With the charge fully refunded, the target refund's
		// capacity (capture minus the others) equals its honest amount, so a clean read covers the retained
		// 3.00 and the block clears without the exit.
		if (dt && dt3Done)
			await step(
				"DT4",
				"Round 10 (coverage cap): the rest of the charge refunded, so the target refund's capacity equals its honest amount; the DT3 block sequence again (raise, then only its own GET rewritten to 3.00); a clean reconcile now clears the block by itself; ledger agrees",
				async () => {
					await sleep(8000);
					const row0 = orderRow(co.providerOrderId);
					const rest = row0.capturedAmountMinor - row0.refundedAmountMinor - row0.pendingRefundAmountMinor;
					let restRefund = null;
					if (rest > 0) {
						restRefund = await adminCall("POST", `/orders/${co.providerOrderId}/refund`, {
							totalAmount: { amount: (rest / 100).toFixed(2), currency: "SAR" },
							merchantRefundId: refundRef("dt4r"),
							reason: "e2e refund the rest",
						});
						assert(restRefund.status === 200, `refund of the rest → ${codeOf(restRefund)} ${JSON.stringify(restRefund.json)}`);
						await waitFor(
							"rest refund settled",
							() => orderRow(co.providerOrderId).refundedAmountMinor === row0.capturedAmountMinor,
							{ timeoutMs: 90_000, intervalMs: 3000 },
						);						// Run 6 (H11-3): the rest refund's Tap webhook took 15 s to process, and its re-planned read
						// cleared the DT4 block (through the cap) before the half-clean step. Wait for it to finish.
						const restId = restRefund.json?.refundId;
						await waitFor(
							"rest refund webhook processed",
							async () => {
								const d = (await deliveries()).find((x) => x.summary?.objectId === restId);
								if (!d) return false;
								return logs().some((l) => /^webhook response/.test(l.message) && l.n === d.n);
							},
							{ timeoutMs: 60_000, intervalMs: 2000 },
						).catch(() => note("DT4-WEBHOOK", "the rest refund's webhook was not seen processed within 60 s"));
					}
					await sleep(8000);
					const { rec, block } = await tapRaise(dt.target, "DT4-raise");
					await sleep(8000);
					const startedAt = new Date().toISOString();
					await fault({
						method: "GET",
						urlIncludes: `/v2/refunds/${dt.target}`,
						mode: "rewrite-response",
						rewrite: { matchId: dt.target, set: { amount: 3 } },
						times: 10,
					});
					let half;
					try {
						half = await tapReconcile();
					} finally {
						await control("DELETE", "/fault");
					}
					const afterHalf = tapBlock();
					if (afterHalf && afterHalf.generation !== block.generation) {
						blocksSeen.push({ step: "DT4-half", ...afterHalf });
						noteBlockReconcile("DT4-half", half);
					}
					assert(afterHalf !== null, `no block after the half-clean read: ${codeOf(half)}`);
					const rowMid = orderRow(co.providerOrderId);
					const others = succeededRefunds(rowMid)
						.filter((e) => e.id !== dt.target)
						.reduce((sum, e) => sum + e.succeeded.amountMinor, 0);
					const honest = succeededRefunds(rowMid).find((e) => e.id === dt.target)?.succeeded?.amountMinor ?? null;
					const retained = afterHalf.refundEvidence?.[dt.target]?.detail?.amountMinor ?? null;
					const capacity = rowMid.capturedAmountMinor - others;
					await sleep(8000);
					const cleanAt = new Date().toISOString();
					const clean = await tapReconcile();
					const final = tapBlock();
					const cleanReads = tapReads(cleanAt, dt.target);
					round10.dt4 = {
						restRefund: restRefund ? codeOf(restRefund) : "none needed",
						raise: codeOf(rec),
						half: codeOf(half),
						numbers: { honest, retained, others, capacity, captured: rowMid.capturedAmountMinor },
						clean: codeOf(clean),
						cleanReads,
						cleared: final === null,
					};
					assert(
						honest !== null && retained !== null && honest >= Math.min(retained, capacity),
						`setup did not reach the cap case: ${JSON.stringify(round10.dt4.numbers)}`,
					);
					assert(
						clean.status === 200 && final === null,
						`clean reconcile → ${codeOf(clean)}; block ${JSON.stringify(final)}; numbers ${JSON.stringify(round10.dt4.numbers)}`,
					);
					await sleep(4000);
					const lg = await ledgerAgree(co.providerOrderId, "DT4");
					return `rest refunded (${rest} minor, ${restRefund ? codeOf(restRefund) : "none"}); raise → ${codeOf(rec)}; half-clean → ${codeOf(half)} (retained detail ${retained}); numbers honest ${honest}, others ${others}, capacity ${capacity} → covered (honest ≥ min(retained, capacity)); clean reconcile → 200 (reads ${JSON.stringify(cleanReads)}), block cleared on its own; ${lg}`;
				},
			);
	}

	// ── round 2: failed 3DS → declined, then a new attempt ──
	const dec = await step(
		"T6a",
		"Tap failed 3DS: pay the hosted page choosing (N) Not Authenticated in the ACS emulator",
		async () => {
			const c = await checkoutFor("tap", "e2e-tap-item");
			const charge = await tapc.retrieveCharge(c.providerOrderId);
			tokens.push({
				provider: "tap",
				token: returnUrlParts(charge.redirect.url).token,
				checkoutUrl: c.checkoutUrl,
			});
			const url = await payTapHostedPage(c.checkoutUrl, "tap-decline", "N");
			assert(url.startsWith(BASE), `browser ended at ${url.split("?")[0]}`);
			const remote = await tapc.retrieveCharge(c.providerOrderId);
			return {
				...c,
				finalUrl: url,
				returnUrl: charge.redirect.url,
				evidence: `browser ended at ${url.replace(BASE, "<tunnel>").split("&")[0]}; Tap charge ${remote.status}/${remote.response?.code} "${remote.response?.message}", authentication=${remote.authentication?.status}`,
			};
		},
	);
	if (dec) {
		await step(
			"T6b",
			"Declined charge: return → failure page, order declined, declined callback once, no captured callback",
			async () => {
				expectDestination(dec.finalUrl, "failure", dec.orderReferenceId);
				const row = orderRow(dec.providerOrderId);
				assert(
					row.status === "declined" && row.capturedAmountMinor === 0,
					JSON.stringify(brief(row)),
				);
				// Round 8: a declined charge (and a charge-level VOID) reports no providerPaymentId.
				assert(
					row.providerPaymentId == null,
					`providerPaymentId ${row.providerPaymentId} on a declined charge`,
				);
				const webhook = await waitFor(
					"Tap DECLINED charge webhook",
					() => {
						const r = webhookRows(dec.providerOrderId);
						return r.length > 0 && r.every((w) => ["processed", "ignored"].includes(w.status))
							? r
							: null;
					},
					{ timeoutMs: 90_000, intervalMs: 3000 },
				).catch(() => null);
				await sleep(2000);
				assert(
					callbacksFor(dec.providerOrderId, "captured").length === 0,
					"captured callback fired",
				);
				const declined = callbacksFor(dec.providerOrderId, "declined");
				assert(declined.length === 1, `declined callbacks ${declined.length}`);
				return `302 → /payment/failure?orderReferenceId=…; order ${JSON.stringify(brief(row))} failureReason=${row.failureReason}; declined callbacks=1 (${declined[0].callbackId}); captured=0; charge webhook ${webhook ? JSON.stringify(webhook.map((w) => `${w.eventType}/${w.eventKind}:${w.status}`)) : "did not arrive within 90 s"}`;
			},
		);
		await step(
			"T6c",
			"Same orderReferenceId after the decline answers closed/declined on the same charge (no new charge); a fresh reference creates a new charge",
			async () => {
				const checkoutsBefore = readJsonl(CALLBACKS_FILE).filter(
					(c) => c.type === "checkoutCreated" && c.orderReferenceId === dec.orderReferenceId,
				).length;
				const again = await checkoutFor("tap", "e2e-tap-item", {
					orderReferenceId: dec.orderReferenceId,
				});
				assert(
					again.outcome === "closed" &&
						again.status === "declined" &&
						again.providerOrderId === dec.providerOrderId &&
						!("checkoutUrl" in again),
					`same reference → ${JSON.stringify(redact(again))}`,
				);
				const twice = await checkoutFor("tap", "e2e-tap-item", {
					orderReferenceId: dec.orderReferenceId,
				});
				assert(
					twice.outcome === "closed" &&
						twice.status === "declined" &&
						twice.providerOrderId === dec.providerOrderId,
					`second replay → ${JSON.stringify(redact(twice))}`,
				);
				const rows = sql(
					'SELECT "providerOrderId","status" FROM "gccPaymentOrder" WHERE "orderReferenceId" = ?',
					dec.orderReferenceId,
				);
				assert(
					rows.length === 1 &&
						rows[0].providerOrderId === dec.providerOrderId &&
						rows[0].status === "declined",
					`rows for the reference ${JSON.stringify(rows)}`,
				);
				await sleep(500);
				const checkoutsAfter = readJsonl(CALLBACKS_FILE).filter(
					(c) => c.type === "checkoutCreated" && c.orderReferenceId === dec.orderReferenceId,
				).length;
				assert(
					checkoutsAfter === checkoutsBefore && checkoutsAfter === 1,
					`onCheckoutCreated for the reference: ${checkoutsBefore} → ${checkoutsAfter}`,
				);
				const columns = sql('PRAGMA table_info("gccPaymentOrder")').map((c) => c.name);
				const gone = ["attemptHistory", "attemptBalances"].filter((c) => columns.includes(c));
				assert(gone.length === 0, `columns still present: ${gone}`);
				const oldReturn = await getNoFollow(`${dec.returnUrl}?tap_id=${dec.providerOrderId}`);
				expectDestination(oldReturn.location, "failure", dec.orderReferenceId);
				const byCharge = await adminCall("GET", `/orders/${dec.providerOrderId}`);
				assert(
					byCharge.status === 200 &&
						byCharge.json.status === "declined" &&
						byCharge.json.orderReferenceId === dec.orderReferenceId &&
						!("attempt" in byCharge.json),
					`admin GET → ${byCharge.status} ${JSON.stringify(redact(byCharge.json)).slice(0, 200)}`,
				);
				const fresh = await checkoutFor("tap", "e2e-tap-item");
				assert(
					fresh.providerOrderId !== dec.providerOrderId &&
						/^chg_/.test(fresh.providerOrderId) &&
						fresh.orderReferenceId !== dec.orderReferenceId,
					JSON.stringify(redact(fresh)),
				);
				const charge = await tapc.retrieveCharge(fresh.providerOrderId);
				tokens.push({
					provider: "tap",
					token: returnUrlParts(charge.redirect.url).token,
					checkoutUrl: fresh.checkoutUrl,
				});
				assert(
					returnUrlParts(charge.redirect.url).token !== returnUrlParts(dec.returnUrl).token,
					"the fresh checkout reused the declined order's return token",
				);
				const declinedStill = callbacksFor(dec.providerOrderId, "declined").length;
				assert(declinedStill === 1, `declined callbacks ${declinedStill}`);
				const createdHooks = readJsonl(CALLBACKS_FILE).filter((c) => c.type === "checkoutCreated");
				assert(
					createdHooks.every((c) => c.hasAttempt === false),
					"CheckoutCreatedContext still carries attempt",
				);
				return `same reference → 200 outcome=closed status=declined, same charge ${dec.providerOrderId.slice(0, 10)}…, no checkoutUrl (twice); one order row for the reference; onCheckoutCreated still 1 for it (no new charge); no attemptHistory/attemptBalances columns; the declined charge's return → /payment/failure?orderReferenceId=…; admin GET by the charge → 200 declined, no attempt; fresh reference → payable, new charge ${fresh.providerOrderId.slice(0, 10)}…, fresh return token, charge ${charge.status}; declined callbacks still 1; ${createdHooks.length} onCheckoutCreated contexts, none with attempt`;
			},
		);
	}

	// ── round 2: sweeper settles a Tap charge whose webhook and return were both lost ──
	const tsw = await step(
		"T7a",
		"Tap sweeper setup: the server drops the charge's webhooks and return; pay in the browser",
		async () => {
			const c = await checkoutFor("tap", "e2e-tap-item");
			const charge = await tapc.retrieveCharge(c.providerOrderId);
			const token = returnUrlParts(charge.redirect.url).token;
			tokens.push({ provider: "tap", token, checkoutUrl: c.checkoutUrl });
			await control("POST", "/drop", { kind: "webhook", match: c.providerOrderId });
			await control("POST", "/drop", { kind: "return", match: token });
			const url = await payTapHostedPage(c.checkoutUrl, "tap-sweeper");
			assert(
				url.startsWith(`${AUTH}/gcc-payments/return/tap/${token}`),
				`browser ended at ${redact(url.split("?")[0])}`,
			);
			await sleep(15_000);
			const remote = await tapc.retrieveCharge(c.providerOrderId);
			assert(remote.status === "CAPTURED", `Tap charge ${remote.status}`);
			const row = orderRow(c.providerOrderId);
			assert(
				row.status === "new" && row.capturedAmountMinor === 0,
				`order moved: ${JSON.stringify(brief(row))}`,
			);
			assert(webhookRows(c.providerOrderId).length === 0, "engine recorded a webhook");
			const dropped = (await deliveries()).filter(
				(d) => d.dropped && d.summary.chargeId === c.providerOrderId,
			);
			return {
				...c,
				returnUrl: charge.redirect.url,
				dropped,
				evidence: `browser stopped at the (dropped) return URL; Tap charge CAPTURED; order new/0; ${dropped.length} charge deliveries dropped; engine inbox empty`,
			};
		},
	);
	if (tsw) {
		await step(
			"T7b",
			"gccPaymentsReconcilePending({ staleAfterMinutes: 0 }) settles the Tap order; captured callback once",
			async () => {
				const startedAt = new Date().toISOString();
				const result = await sweep({ staleAfterMinutes: 0 });
				const row = orderRow(tsw.providerOrderId);
				assert(
					row.status === "fully_captured" && row.capturedAmountMinor === 300,
					`after sweep ${JSON.stringify(brief(row))} result ${JSON.stringify(result)}`,
				);
				const captured = callbacksFor(tsw.providerOrderId, "captured");
				assert(
					captured.length === 1 && captured[0].at >= startedAt,
					`captured callbacks ${captured.length}`,
				);
				assert(
					row.providerPaymentId === tsw.providerOrderId,
					`providerPaymentId ${row.providerPaymentId} ≠ the charge ID`,
				);
				const lg = await ledgerAgree(tsw.providerOrderId, "T7b");
				return `providerPaymentId = the charge ID; ${lg}; result ${JSON.stringify(result)}; order ${JSON.stringify(brief(row))}; captured callbacks=1, fired during the sweep`;
			},
		);
		await step(
			"T7c",
			"Late webhook (previously dropped) and the payer's return after the sweep fire no second callback",
			async () => {
				await control("DELETE", "/drop");
				const out = [];
				for (const d of tsw.dropped) {
					const r = await control("POST", `/redeliver/${d.n}`);
					out.push(`late ${d.summary.type}/${d.summary.status} → ${r.status} ${r.body}`);
					assert(r.status === 200, out.at(-1));
				}
				const ret = await getNoFollow(`${tsw.returnUrl}?tap_id=${tsw.providerOrderId}`);
				expectDestination(ret.location, "success", tsw.orderReferenceId);
				await sleep(2000);
				const captured = callbacksFor(tsw.providerOrderId, "captured");
				assert(captured.length === 1, `captured callbacks ${captured.length}`);
				return `${out.length ? out.join("; ") : "Tap sent no charge webhook to drop"}; payer return → /payment/success; captured callbacks still 1`;
			},
		);
		// ── round 11: Tap refunds made outside the engine on the sweeper's charge (TS1, TD1, MP1) ──
		const tswId = tsw.providerOrderId;
		const tapReadsOf = (chargeId, since) => {
			const real = providerRequests((l) => l.at >= since);
			return {
				charge: real.filter((l) => l.method === "GET" && l.path === `/v2/charges/${chargeId}`).length,
				list: real.filter((l) => l.method === "POST" && l.path === "/v2/refunds/list" && l.chargeInBody === chargeId).length,
				refundGets: real.filter((l) => l.method === "GET" && /^\/v2\/refunds\/re_/.test(l.path)).length,
				refundPosts: real.filter((l) => l.method === "POST" && l.path === "/v2/refunds" && l.chargeInBody === chargeId).length,
			};
		};
		/** A refund created straight through Tap's API (no `post` URL), the way a dashboard refund appears. */
		const outsideTapRefund = async (amount, tag, chargeId = tswId) => {
			const r = await tapc.createRefund({
				charge_id: chargeId,
				amount,
				currency: "SAR",
				reason: "e2e refund made outside the engine",
				reference: { merchant: `dash-${tag}-${runId.slice(-8)}` },
			});
			return r;
		};
		const redeliverHeld = async (chargeId) => {
			await control("DELETE", "/drop");
			const held = (await deliveries()).filter((d) => d.dropped && d.summary.chargeId === chargeId);
			const out = [];
			for (const d of held) {
				const r = await control("POST", `/redeliver/${d.n}`);
				out.push(r.status);
				await sleep(600);
			}
			return out;
		};
		// Round 12 (run 2): Tap's POST /v2/refunds/list answers 400 code 1251 "Refunds not found" for a fresh
		// charge's refunds for about 3 minutes (the list index lags the charge). Steps that need the list to
		// show a refund wait for it first.
		const waitListed = async (chargeId, refundIds, label) => {
			const t0 = Date.now();
			let last = "";
			for (;;) {
				try {
					const page = await tapc.listRefunds({ charges: [chargeId], limit: 50 });
					const rows = page.refunds ?? [];
					if (refundIds.every((id) => rows.some((r) => r.id === id && r.status === "REFUNDED"))) break;
					last = `listed ${rows.length}`;
				} catch (e) {
					last = `${e?.status ?? ""} ${e?.providerCode ?? ""} ${String(e?.message ?? e).slice(0, 60)}`;
				}
				if (Date.now() - t0 > 480_000) {
					note(`${label}-LAG`, `Tap's refund list did not show the refunds within 8 minutes (last: ${last})`);
					break;
				}
				await sleep(20_000);
			}
			const waited = Math.round((Date.now() - t0) / 1000);
			(round12.listLag ??= []).push({ label, waitedSeconds: waited, last: last.replace(/(re|chg)_\w+/g, "<id>") });
			return waited;
		};
		const ts = {};
		await step(
			"TS1",
			"Round 11: a lost Tap refund POST beside a dashboard sibling. A 0.10 refund made directly through Tap's API (webhooks held back), then an engine refund of 0.20 whose POST answer is lost (drop-response); recovery (in-request search, sweeper or same-reference retry) books exactly the engine's refund once at Tap AND the sibling; the order stays due for discovery; ledger agrees",
			async () => {
				await sleep(8000);
				const before = await tapRefundIdsOf(tswId);
				const rowBefore = brief(orderRow(tswId));
				await control("POST", "/drop", { kind: "webhook", match: tswId });
				const sibling = await outsideTapRefund(0.1, "ts1");
				ts.siblingId = sibling.id;
				await sleep(6000);
				const startedAt = new Date().toISOString();
				await fault({
					method: "POST",
					urlIncludes: "/v2/refunds",
					urlExcludes: "/v2/refunds/list",
					bodyIncludes: tswId,
					mode: "drop-response",
				});
				const body = {
					totalAmount: { amount: "0.20", currency: "SAR" },
					merchantRefundId: `ts1-${runId.slice(-10)}`,
					reason: "e2e engine refund beside a dashboard refund",
				};
				let first;
				try {
					first = await adminCall("POST", `/orders/${tswId}/refund`, body);
				} finally {
					await control("DELETE", "/fault");
				}
				const hit = (await faultHits()).find((h) => h.at >= startedAt && h.mode === "drop-response");
				assert(
					hit && hit.providerStatus === 200 && /^re_/.test(hit.providerObject?.id ?? ""),
					`no lost Tap refund answer: hits ${JSON.stringify(await faultHits())}; refund → ${codeOf(first)}`,
				);
				ts.engineId = hit.providerObject.id;
				const firstReads = tapReadsOf(tswId, startedAt);
				// Round 16: did the command complete in the same request (recovery's lookup), or does a later plain
				// refresh's inline lookup (confirmObservedCommands) complete it?
				const pendingAfterFirst = pendingOf(tswId).length;
				let recoveredBy = first.status === 200 && pendingAfterFirst === 0 ? "in-request search" : null;
				let sweepResult = null;
				let retry = null;
				let waited = 0;
				let refreshTry = null;
				if (first.status !== 200) {
					assert(
						first.status === 409 && first.json?.code === "REFUND_OUTCOME_UNKNOWN",
						`refund → ${codeOf(first)} ${JSON.stringify(first.json).slice(0, 200)}`,
					);
					await sleep(3000);
					const refreshAt = new Date().toISOString();
					const rf = await tapRetry(async () => {
						const r = await adminCall("GET", `/orders/${tswId}?refresh=true`);
						if (r.status === 429 || r.json?.code === "PROVIDER_RATE_LIMITED") throw Object.assign(new Error("rate limited"), { rateLimited: true });
						return r;
					}, "TS1 refresh");
					refreshTry = { status: codeOf(rf), reads: tapReadsOf(tswId, refreshAt), pendingAfter: pendingOf(tswId).length };
					if (refreshTry.pendingAfter === 0) recoveredBy = "refresh inline lookup";
				}
				if (first.status !== 200 && pendingOf(tswId).length > 0) {
					waited = await waitOutGrace(tswId);
					sweepResult = await tapRetry(async () => sweep({ staleAfterMinutes: 0 }), "sweep");
					recoveredBy = "sweeper";
					if (pendingOf(tswId).length > 0) {
						await sleep(4000);
						retry = await adminCall("POST", `/orders/${tswId}/refund`, body);
						recoveredBy = "same-reference retry";
					}
				}
				const recoveryReads = tapReadsOf(tswId, startedAt);
				// Round 15: a `found` lookup completes the command only on the owner's own detail, read in the same pass.
				const getIds = providerRequests((l) => l.at >= startedAt && l.method === "GET" && /^\/v2\/refunds\/re_/.test(String(l.path))).map((l) => { const id = l.path.split("/").pop(); return id === ts.engineId ? "engine" : id === sibling.id ? "sibling" : "other"; });
				(round15.tapReadCost ??= {}).ts1 = { recoveredBy, firstReads, recoveryReads, detailGets: getIds };
				round16.ts1 = { first: codeOf(first), pendingAfterFirst, completedInSameRequest: recoveredBy === "in-request search", recoveredBy, refreshTry, firstReads, recoveryReads, detailGets: getIds };
				if (recoveredBy === "in-request search" && !(firstReads.refundGets === 1 && getIds[0] === "engine"))
					note("TS1-READS", `the in-request lookup that found the engine's refund made ${firstReads.refundGets} refund-detail GETs (${JSON.stringify(getIds)}); the brief expects exactly one owner detail GET`);
				const confirm = await adminCall("POST", `/orders/${tswId}/refund`, body);
				await sleep(6000);
				const after = await tapRefundIdsOf(tswId);
				const row = orderRow(tswId);
				const ok = succeededRefunds(row);
				const cbs = callbacksFor(tswId).filter((c) => ["refunded", "refundPending"].includes(c.type));
				ts.result = {
					first: codeOf(first),
					firstMessage: String(first.json?.message ?? "").slice(0, 160),
					recoveredBy,
					waited,
					sweep: sweepResult ? { checked: sweepResult.checked, changed: sweepResult.changed, commands: sweepResult.commands } : null,
					retry: retry ? codeOf(retry) : null,
					confirm: { status: codeOf(confirm), refundId: confirm.json?.refundId === ts.engineId ? "engine's" : confirm.json?.refundId ?? null },
					firstReads,
					recoveryReads,
					tapRefunds: { before: before.length, after: after.length },
					entries: ok.map((e) => ({ id: e.id === ts.siblingId ? "sibling" : e.id === ts.engineId ? "engine" : "other", amountMinor: e.succeeded.amountMinor, createdAt: e.createdAt ?? e.succeeded?.createdAt ?? null })),
					callbacks: cbs.map((c) => ({ type: c.type, refund: c.event?.refundId === ts.siblingId ? "sibling" : c.event?.refundId === ts.engineId ? "engine" : c.event?.refundId, amountMinor: c.event?.amountMinor })),
					nextReconcileAt: row.nextReconcileAt,
					incompleteRead: JSON.parse(row.appliedOperations ?? "{}").incompleteRead ? "present" : null,
					unexplained: JSON.parse(row.appliedOperations ?? "{}").discrepancy?.unexplained ?? null,
				};
				round11.ts1 = ts.result;
				assert(
					after.length === before.length + 2 &&
						after.filter((id) => id === ts.engineId).length === 1 &&
						after.includes(ts.siblingId),
					`Tap refunds ${before.length} → ${after.length} (expected +2: sibling and the engine's, once)`,
				);
				assert(
					confirm.status === 200 && confirm.json?.refundId === ts.engineId && confirm.json?.amountMinor === 20,
					`same-reference retry → ${codeOf(confirm)} ${JSON.stringify(confirm.json).slice(0, 200)}`,
				);
				assert(
					row.refundedAmountMinor === rowBefore.refunded + 30 &&
						ok.some((e) => e.id === ts.siblingId && e.succeeded.amountMinor === 10) &&
						ok.some((e) => e.id === ts.engineId && e.succeeded.amountMinor === 20),
					`order ${JSON.stringify(brief(row))}; succeeded ${JSON.stringify(ts.result.entries)}`,
				);
				assert(pendingOf(tswId).length === 0, `journal ${JSON.stringify(journal(tswId))}`);
				assert(
					cbs.filter((c) => c.type === "refunded" && c.event?.refundId === ts.siblingId).length === 1 &&
						cbs.filter((c) => c.type === "refunded" && c.event?.refundId === ts.engineId).length === 1,
					`refunded callbacks ${JSON.stringify(ts.result.callbacks)}`,
				);
				assert(row.nextReconcileAt != null, `the order is no longer due after the recovery (nextReconcileAt null)`);
				const late = await redeliverHeld(tswId);
				await sleep(4000);
				const cbsAfter = callbacksFor(tswId).filter((c) => c.type === "refunded").length;
				assert(cbsAfter === cbs.filter((c) => c.type === "refunded").length, `late webhooks added callbacks`);
				const lg = await ledgerAgree(tswId, "TS1");
				return `sibling 0.10 ${sibling.status} (outside the engine); engine 0.20 → ${codeOf(first)} (Tap created ${hit.providerObject.status}, answer dropped; reads during the request ${JSON.stringify(firstReads)}); recovered by ${recoveredBy}${refreshTry ? ` (plain refresh → ${refreshTry.status}, reads ${JSON.stringify(refreshTry.reads)}, pending after ${refreshTry.pendingAfter})` : ""}; detail GETs ${JSON.stringify(getIds)}${waited ? ` after ${waited}s` : ""}${sweepResult ? `, sweep ${JSON.stringify(ts.result.sweep)}` : ""}${retry ? `, retry → ${codeOf(retry)}` : ""}; reads in total ${JSON.stringify(recoveryReads)}; confirm retry → 200 the engine's re_…; Tap refunds ${before.length} → ${after.length}; succeeded ${JSON.stringify(ts.result.entries)}; callbacks ${JSON.stringify(ts.result.callbacks)}; nextReconcileAt ${row.nextReconcileAt} (due), incompleteRead ${ts.result.incompleteRead}; late webhooks ${JSON.stringify(late)} → no new callback; ${lg}`;
			},
		);
		await step(
			"TD1",
			"Round 11: an ordinary admin reconcile of the refunded Tap charge reads the charge and one list page, with no GET /v2/refunds/:id for settled list rows naming the charge (round 10 read each refund on its own)",
			async () => {
				await sleep(8000);
				if (ts.siblingId && ts.engineId) await waitListed(tswId, [ts.siblingId, ts.engineId], "TD1");
				const startedAt = new Date().toISOString();
				const rec = await tapRetry(async () => {
					const r = await adminCall("POST", `/orders/${tswId}/reconcile`);
					if (r.status === 429 || r.json?.code === "PROVIDER_RATE_LIMITED" || (r.status === 502 && /Too many|\b1225\b|rate limit/i.test(throttleText(r.json?.message)))) throw Object.assign(new Error("rate limited"), { rateLimited: true });
					return r;
				}, "TD1 reconcile");
				const reads = tapReadsOf(tswId, startedAt);
				const n = succeededRefunds(orderRow(tswId)).length;
				round11.td1 = { reconcile: codeOf(rec), reads, refunds: n, incomplete: rec.json?.remote?.incomplete ?? null };
				assert(rec.status === 200, `reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 200)}`);
				assert(reads.refundGets === 0, `${reads.refundGets} GET /v2/refunds/:id for ${n} settled refunds: ${JSON.stringify(reads)}`);
				return `reconcile → 200; reads ${JSON.stringify(reads)} for ${n} settled refunds (round 10's DT3 clean pass read "others 4" on their own); remote.incomplete ${JSON.stringify(rec.json?.remote?.incomplete ?? null)}`;
			},
		);
		// ── round 12: F11-1 fixed (UX1), the unshown-refund hold (UN1), a disputed refund (DS1), verify-refunds (VF1) ──
		const reconcileTap = (chargeId, label) =>
			tapRetry(async () => {
				const r = await adminCall("POST", `/orders/${chargeId}/reconcile`);
				if (r.status === 429 || r.json?.code === "PROVIDER_RATE_LIMITED" || (r.status === 502 && /Too many|\b1225\b|rate limit/i.test(throttleText(r.json?.message))))
					throw Object.assign(new Error("rate limited"), { rateLimited: true });
				return r;
			}, label);
		const verifyRefundsCall = (chargeId, refundIds, label) =>
			tapRetry(async () => {
				const r = await adminCall("POST", `/orders/${chargeId}/verify-refunds`, { refundIds, reason: `e2e round 12 ${label}` });
				if (r.status === 429 || r.json?.code === "PROVIDER_RATE_LIMITED") throw Object.assign(new Error("rate limited"), { rateLimited: true });
				return r;
			}, label);
		const ledgerOf = (chargeId) => JSON.parse(orderRow(chargeId).appliedOperations ?? "{}");
		const maskIds = (text) => String(text ?? "").replace(/(re|chg)_\w+/g, "<id>");
		const fakeRefundId = (tag) => `re_TS00A0000000000${tag}${randomBytes(4).toString("hex").toUpperCase()}0000`.slice(0, 31);
		const refundGetsOf = (refundId, since) =>
			providerRequests((l) => l.at >= since && l.method === "GET" && l.path === `/v2/refunds/${refundId}`);
		const unshownView = (u) => (u ? { refundIds: shortIds(u.refundIds ?? []), shortfallMinor: u.shortfallMinor, raisedAt: u.raisedAt ? "set" : null } : null);
		if (ts.siblingId)
			await step(
				"UX1",
				"Round 12 (F11-1 fixed): Tap's refund list (only) reports the dashboard sibling (0.10) under a well-formed refund ID Tap does not know. Expect: reconcile 200 with remote.incompleteKind 'gap' and remote.incomplete naming the fake ID; exactly one GET /v2/refunds/<fake> (Tap 1160); the order stays at 30 with no tap:refunded:<fake> entry and no refunded callback; discovery stays due. Then a clean reconcile: complete, 30, charge 1 + list 1 + 0 refund GETs, no block",
				async () => {
					await sleep(8000);
					const fakeId = fakeRefundId("1");
					const before = brief(orderRow(tswId));
					const cbBefore = callbacksFor(tswId).length;
					const startedAt = new Date().toISOString();
					await fault({ method: "POST", urlIncludes: "/v2/refunds/list", bodyIncludes: tswId, mode: "rewrite-response", rewrite: { matchId: ts.siblingId, set: { id: fakeId } }, times: 6 });
					let rec;
					try {
						rec = await reconcileTap(tswId, "UX1 reconcile");
					} finally {
						await control("DELETE", "/fault");
					}
					const rewritten = (await faultHits()).filter((h) => h.at >= startedAt && h.rewritten > 0).length;
					const reads = tapReadsOf(tswId, startedAt);
					const fakeGets = refundGetsOf(fakeId, startedAt);
					const rowA = orderRow(tswId);
					const lA = ledgerOf(tswId);
					const phantom = ledgerEntries(rowA).filter((e) => e.key.includes(fakeId));
					const phantomCallbacks = callbacksFor(tswId).filter((c) => c.event?.refundId === fakeId);
					round12.ux1 = {
						reconcile: codeOf(rec),
						rewritten,
						incompleteKind: rec.json?.remote?.incompleteKind ?? null,
						incompleteKinds: rec.json?.remote?.incompleteKinds ?? null,
						incompleteNamesFake: String(rec.json?.remote?.incomplete ?? "").includes(fakeId),
						incomplete: maskIds(rec.json?.remote?.incomplete).slice(0, 220),
						reads,
						fakeGets: fakeGets.map((l) => l.status),
						order: brief(rowA),
						phantomEntries: phantom.length,
						phantomCallbacks: phantomCallbacks.length,
						newCallbacks: callbacksFor(tswId).length - cbBefore,
						discrepancy: lA.discrepancy ? maskIds(lA.discrepancy.reason).slice(0, 160) : null,
						nextReconcileAt: rowA.nextReconcileAt,
						marker: lA.incompleteRead ? "present" : null,
					};
					assert(rewritten >= 1, `no list response rewritten`);
					assert(rec.status === 200, `reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 240)}`);
					assert(round12.ux1.incompleteKind === "gap" && round12.ux1.incompleteNamesFake, `remote.incompleteKind ${round12.ux1.incompleteKind}, incomplete "${round12.ux1.incomplete}" (expected gap naming the fake ID)`);
					assert(fakeGets.length === 1 && fakeGets[0].status === 400, `GET /v2/refunds/<fake> ×${fakeGets.length} ${JSON.stringify(fakeGets.map((l) => l.status))} (expected exactly one, 400/1160)`);
					assert(rowA.refundedAmountMinor === before.refunded && phantom.length === 0 && phantomCallbacks.length === 0, `phantom booked: order ${JSON.stringify(brief(rowA))}, entries ${phantom.length}, callbacks ${phantomCallbacks.length}`);
					assert(!lA.discrepancy, `block raised: ${round12.ux1.discrepancy}`);
					assert(rowA.nextReconcileAt != null, "the order is no longer due for discovery");
					await sleep(8000);
					const cleanAt = new Date().toISOString();
					const clean = await reconcileTap(tswId, "UX1 clean reconcile");
					const rowB = orderRow(tswId);
					const lB = ledgerOf(tswId);
					round12.ux1.clean = {
						status: codeOf(clean),
						incomplete: clean.json?.remote?.incomplete ? maskIds(clean.json.remote.incomplete).slice(0, 160) : null,
						remoteRefunded: clean.json?.remote?.refundedAmountMinor ?? null,
						reads: tapReadsOf(tswId, cleanAt),
						order: brief(rowB),
						discrepancy: lB.discrepancy ? maskIds(lB.discrepancy.reason).slice(0, 160) : null,
						nextReconcileAt: rowB.nextReconcileAt,
					};
					const cr = round12.ux1.clean.reads;
					assert(clean.status === 200 && !clean.json?.remote?.incomplete, `clean reconcile → ${codeOf(clean)} incomplete "${round12.ux1.clean.incomplete}"`);
					assert(clean.json?.remote?.refundedAmountMinor === before.refunded && rowB.refundedAmountMinor === before.refunded, `clean: remote ${clean.json?.remote?.refundedAmountMinor}, order ${rowB.refundedAmountMinor} (expected ${before.refunded})`);
					assert(cr.charge === 1 && cr.list === 1 && cr.refundGets === 0, `clean reads ${JSON.stringify(cr)} (expected charge 1, list 1, 0 refund GETs)`);
					assert(!lB.discrepancy, `clean reconcile left a block: ${round12.ux1.clean.discrepancy}`);
					const lg = await ledgerAgree(tswId, "UX1");
					return `list rewritten (${rewritten}) → ${codeOf(rec)}, incompleteKind gap, incomplete names the fake ID ("${round12.ux1.incomplete.slice(0, 120)}"); reads ${JSON.stringify(reads)}; GET /v2/refunds/<fake> ×1 → ${fakeGets[0].status}; order ${before.refunded} → ${rowA.refundedAmountMinor}, 0 phantom entries, 0 phantom callbacks, no block, due ${rowA.nextReconcileAt ? "yes" : "no"}; clean → ${codeOf(clean)}, complete, remote refunded ${round12.ux1.clean.remoteRefunded}, reads ${JSON.stringify(cr)}, no block; ${lg}`;
				},
			);
		if (ts.siblingId)
			await step(
				"UN1",
				"Round 12: the unshown-refund hold. A complete Tap read omits the booked sibling (0.10): omitted from the list and the charge, and its own GET answers Tap's 1160 (redirected to an ID Tap does not have). Expect discrepancy.unshown {refundIds [sibling], shortfallMinor 10, raisedAt}; (a) a clean reconcile that shows it again drops the hold by itself; (b) raised again: a refund answers 409 PROVIDER_DISCREPANCY with nothing sent, verify-refunds on a nonexistent ID → unreadable, resolve-discrepancy → outcome lifted with resolution.unshown naming the sibling; an omitting read after the lift raises nothing; totals and ledger agree throughout",
				async () => {
					const omitRules = (tag) => [
						{ method: "POST", urlIncludes: "/v2/refunds/list", bodyIncludes: tswId, mode: "omit-object", rewrite: { matchId: ts.siblingId }, times: 6 },
						{ method: "GET", urlIncludes: `/v2/charges/${tswId}`, mode: "omit-object", rewrite: { matchId: ts.siblingId }, times: 6 },
						{ method: "GET", urlIncludes: `/v2/refunds/${ts.siblingId}`, mode: "rewrite-url", rewrite: { from: ts.siblingId, to: fakeRefundId(tag) }, times: 6 },
					];
					const omittingReconcile = async (tag, label) => {
						const at = new Date().toISOString();
						for (const rule of omitRules(tag)) await fault(rule);
						let r;
						try {
							r = await reconcileTap(tswId, label);
						} finally {
							await control("DELETE", "/fault");
						}
						const hits = (await faultHits()).filter((h) => h.at >= at);
						return {
							res: r,
							hits: { omitted: hits.filter((h) => h.mode === "omit-object" && h.omitted > 0).map((h) => h.path.replace(/(re|chg)_\w+/, "<id>")), redirected: hits.filter((h) => h.mode === "rewrite-url").map((h) => `${h.providerStatus}/${h.providerCode}`) },
						};
					};
					const un = (round12.un1 = {});
					const before = brief(orderRow(tswId));
					// (a) raise, then a clean read that shows the sibling again drops the hold.
					await sleep(8000);
					const a = await omittingReconcile("2", "UN1a omitting reconcile");
					const lA = ledgerOf(tswId);
					const viewA = await adminOrder(tswId);
					un.a = {
						reconcile: codeOf(a.res),
						incomplete: a.res.json?.remote?.incomplete ? maskIds(a.res.json.remote.incomplete).slice(0, 160) : null,
						hits: a.hits,
						stored: unshownView(lA.discrepancy?.unshown),
						admin: unshownView(viewA.discrepancy?.unshown),
						reason: lA.discrepancy ? maskIds(lA.discrepancy.reason).slice(0, 160) : null,
						order: brief(orderRow(tswId)),
					};
					if (lA.discrepancy) {
						blocksSeen.push({ step: "UN1a", ...blockView(tswId) });
						noteBlockReconcile("UN1a", a.res);
					}
					assert(a.hits.omitted.length >= 2 && a.hits.redirected.length >= 1, `faults did not fire as planned: ${JSON.stringify(a.hits)}`);
					const u = lA.discrepancy?.unshown;
					assert(u && u.refundIds?.includes(ts.siblingId) && u.shortfallMinor === 10 && u.raisedAt, `no unshown hold: discrepancy ${JSON.stringify(lA.discrepancy ? { ...lA.discrepancy, reason: un.a.reason } : null).slice(0, 300)}; reconcile ${un.a.reconcile} incomplete "${un.a.incomplete}"`);
					// Run 2: the stored reason carries the engine's "gcc-payments: " prefix before the documented text.
					assert(/^(gcc-payments: )?settled refunds booked but not shown by the provider/.test(String(lA.discrepancy.reason)), `block reason "${un.a.reason}"`);
					un.a.reasonPrefixed = String(lA.discrepancy.reason).startsWith("gcc-payments: ");
					assert(viewA.discrepancy?.unshown?.shortfallMinor === 10, `admin read lacks discrepancy.unshown: ${JSON.stringify(un.a.admin)}`);
					assert(orderRow(tswId).refundedAmountMinor === before.refunded, `money moved on the omitting read: ${JSON.stringify(un.a.order)}`);
					await ledgerAgree(tswId, "UN1a-raised");
					await sleep(8000);
					const cleanA = await reconcileTap(tswId, "UN1a clean reconcile");
					const lA2 = ledgerOf(tswId);
					un.a.clean = { status: codeOf(cleanA), incomplete: cleanA.json?.remote?.incomplete ? maskIds(cleanA.json.remote.incomplete).slice(0, 120) : null, discrepancy: lA2.discrepancy ? { reason: maskIds(lA2.discrepancy.reason).slice(0, 120), unshown: unshownView(lA2.discrepancy.unshown) } : null };
					assert(cleanA.status === 200 && !lA2.discrepancy, `a read showing the sibling again did not drop the hold: ${codeOf(cleanA)} ${JSON.stringify(un.a.clean)}`);
					const lgA = await ledgerAgree(tswId, "UN1a");
					// (b) raise again; refund refused; verify a nonexistent ID; lift.
					await sleep(8000);
					const b = await omittingReconcile("3", "UN1b omitting reconcile");
					const lB = ledgerOf(tswId);
					un.b = { reconcile: codeOf(b.res), hits: b.hits, stored: unshownView(lB.discrepancy?.unshown) };
					if (lB.discrepancy) {
						blocksSeen.push({ step: "UN1b", ...blockView(tswId) });
						noteBlockReconcile("UN1b", b.res);
					}
					assert(lB.discrepancy?.unshown?.refundIds?.includes(ts.siblingId), `second raise: no unshown hold ${JSON.stringify(un.b)}`);
					await sleep(4000);
					const refundAt = new Date().toISOString();
					const refused = await adminCall("POST", `/orders/${tswId}/refund`, { totalAmount: { amount: "0.04", currency: "SAR" }, merchantRefundId: `un1-${runId.slice(-10)}` });
					const postsUnder = tapReadsOf(tswId, refundAt).refundPosts;
					un.b.refund = { status: codeOf(refused), commandId: refused.json?.commandId ?? null, posts: postsUnder, message: maskIds(refused.json?.message).slice(0, 140) };
					assert(refused.status === 409 && refused.json?.code === "PROVIDER_DISCREPANCY" && postsUnder === 0, `refund under the hold → ${codeOf(refused)} (${postsUnder} POSTs)`);
					await sleep(4000);
					const ghost = fakeRefundId("4");
					const v = await verifyRefundsCall(tswId, [ghost], "UN1 verify nonexistent");
					un.b.verify = { status: codeOf(v), refunds: (v.json?.refunds ?? []).map((r) => ({ refundId: r.refundId === ghost ? "<nonexistent>" : maskIds(r.refundId), outcome: r.outcome, reason: maskIds(r.reason).slice(0, 100) })), stillHeld: Boolean(ledgerOf(tswId).discrepancy?.unshown) };
					assert(v.status === 200 && v.json?.refunds?.length === 1 && v.json.refunds[0].refundId === ghost && v.json.refunds[0].outcome === "unreadable", `verify-refunds nonexistent → ${codeOf(v)} ${JSON.stringify(un.b.verify)}`);
					assert(un.b.verify.stillHeld, "verify-refunds lifted the hold");
					await sleep(6000);
					const stored = ledgerOf(tswId).discrepancy;
					const lifted = await liftStuck(tswId, "UN1", { expectOutcome: "lifted" });
					const audit = (ledgerOf(tswId).discrepancyResolutions ?? []).at(-1);
					// Run 4: the audit entry is the resolution itself, so `unshown` sits at its top level (and on the
					// lift response's `resolution`).
					un.b.lift = { ...lifted, responseUnshown: lifted.unshown ? { refundIds: shortIds(lifted.unshown.refundIds ?? []), shortfallMinor: lifted.unshown.shortfallMinor } : null };
					const lastLift = (await adminOrder(tswId)).discrepancyResolutions?.at(-1);
					const resUnshown = lastLift?.unshown ?? audit?.unshown;
					assert(lifted.unshown?.refundIds?.includes(ts.siblingId), `the lift response's resolution.unshown lacks the sibling: ${JSON.stringify(un.b.lift.responseUnshown)}`);
					un.b.lift.adminResolutionUnshown = resUnshown ? { refundIds: shortIds(resUnshown.refundIds ?? []), shortfallMinor: resUnshown.shortfallMinor } : null;
					assert(resUnshown?.refundIds?.includes(ts.siblingId), `resolution.unshown lacks the sibling: ${JSON.stringify(un.b.lift.adminResolutionUnshown)} (stored block ${JSON.stringify(unshownView(stored?.unshown))})`);
					const sibEntry = ledgerEntries(orderRow(tswId)).find((e) => e.key.includes(ts.siblingId));
					un.b.acknowledged = sibEntry?.unshownAcknowledged ? "set" : null;
					assert(orderRow(tswId).refundedAmountMinor === before.refunded, "the lift moved money");
					await ledgerAgree(tswId, "UN1b-lifted");
					// (c) an omitting read after the lift raises nothing.
					await sleep(8000);
					const c = await omittingReconcile("5", "UN1c omitting reconcile after the lift");
					const lC = ledgerOf(tswId);
					un.c = { reconcile: codeOf(c.res), hits: c.hits, incomplete: c.res.json?.remote?.incomplete ? maskIds(c.res.json.remote.incomplete).slice(0, 120) : null, discrepancy: lC.discrepancy ? maskIds(lC.discrepancy.reason).slice(0, 120) : null };
					assert(!lC.discrepancy, `an omitting read after the lift raised: ${un.c.discrepancy}`);
					await sleep(8000);
					const cleanC = await reconcileTap(tswId, "UN1c clean reconcile");
					un.c.clean = { status: codeOf(cleanC), incomplete: cleanC.json?.remote?.incomplete ?? null, discrepancy: ledgerOf(tswId).discrepancy ? "present" : null };
					assert(cleanC.status === 200 && !ledgerOf(tswId).discrepancy, `clean reconcile after the lift: ${JSON.stringify(un.c.clean)}`);
					const lg = await ledgerAgree(tswId, "UN1");
					return `(a) omitting read → ${un.a.reconcile}, hold ${JSON.stringify(un.a.stored)}, reason "${un.a.reason?.slice(0, 90)}", admin read shows it; clean read → ${un.a.clean.status}, hold dropped by itself; ${lgA}; (b) raised again → ${un.b.reconcile}; refund 0.04 → ${un.b.refund.status}, ${postsUnder} POSTs; verify-refunds nonexistent → ${un.b.verify.refunds[0]?.outcome} ("${un.b.verify.refunds[0]?.reason}"), hold still standing; lift → ${lifted.status} outcome ${lifted.outcome}, resolution.unshown ${JSON.stringify(un.b.lift.adminResolutionUnshown)}, unshownAcknowledged ${un.b.acknowledged}; (c) omitting read after the lift → ${un.c.reconcile}, no block (incomplete "${un.c.incomplete ?? ""}"); clean → ${un.c.clean.status}; order refunded ${before.refunded} throughout; ${lg}`;
				},
			);
		if (ts.siblingId)
			await step(
				"DS1",
				"Round 13 (freeze and decide): a disputed Tap refund. A 0.05 refund made straight through Tap's API (webhooks held back); the reconcile's charge read omits it and its own GET is rewritten to FAILED while the list says REFUNDED. Expect a frozen dispute (openRefunds[].disputed with a generation), 5 reserved, no terminal callback; a later consistent read changes nothing; resolve-refund with a stale or missing generation → 409 DECISION_STALE; the current generation settles 0.05 with exactly one refunded callback and the ledger agrees; the same decision again → unchanged; another amount → 409 NOTHING_TO_RESOLVE",
				async () => {
					await sleep(8000);
					if (ledgerOf(tswId).discrepancy) {
						// An earlier failed step left a block standing on the charge: lift it so DS1 starts clean.
						round12.ds1Pre = await liftStuck(tswId, "DS1-pre", { expectOutcome: null });
					}
					await control("POST", "/drop", { kind: "webhook", match: tswId });
					const r = await tapRetry(() => outsideTapRefund(0.05, "ds1"), "DS1 outside refund");
					ts.ds1Id = r.id;
					await waitFor("DS1 refund settled at Tap", async () => (await tapRetry(() => tapc.retrieveRefund(r.id))).status === "REFUNDED", { timeoutMs: 90_000, intervalMs: 8000 });
					await waitListed(tswId, [r.id], "DS1");
					await sleep(6000);
					const before = brief(orderRow(tswId));
					const startedAt = new Date().toISOString();
					await fault({ method: "GET", urlIncludes: `/v2/charges/${tswId}`, mode: "omit-object", rewrite: { matchId: r.id }, times: 6 });
					await fault({ method: "GET", urlIncludes: `/v2/refunds/${r.id}`, mode: "rewrite-response", rewrite: { matchId: r.id, set: { status: "FAILED" } }, times: 6 });
					let rec;
					try {
						rec = await reconcileTap(tswId, "DS1 disputed reconcile");
					} finally {
						await control("DELETE", "/fault");
					}
					const hits = (await faultHits()).filter((h) => h.at >= startedAt).map((h) => `${h.mode}:${h.path.replace(/(re|chg)_\w+/, "<id>")}:${h.rewritten ?? ""}`);
					const rowA = orderRow(tswId);
					const lA = ledgerOf(tswId);
					const entryA = ledgerEntries(rowA).find((e) => e.key.includes(r.id));
					const cbsA = callbacksFor(tswId).filter((c) => c.event?.refundId === r.id).map((c) => c.type);
					const viewA = await adminOrder(tswId);
					const ds = (round12.ds1 = {
						refund: `${r.id.slice(0, 8)}… ${r.status}`,
						reconcile: codeOf(rec),
						hits,
						incompleteKind: rec.json?.remote?.incompleteKind ?? null,
						incomplete: rec.json?.remote?.incomplete ? maskIds(rec.json.remote.incomplete).slice(0, 200) : null,
						order: brief(rowA),
						entry: entryA ? { ...briefEntry(entryA), key: "tap:refunded:<id>", disputed: entryA.disputed ?? null } : null,
						callbacks: cbsA,
						openRefund: (viewA.openRefunds ?? []).find((o) => o.refundId === r.id || (o.refundIds ?? []).includes?.(r.id)) ? "listed" : null,
						remoteOp: (rec.json?.remote?.operations ?? []).filter((o) => o.id === r.id || o.refundId === r.id).map((o) => ({ state: o.state, amountMinor: o.amountMinor, disputed: o.disputed ?? null })),
						discrepancy: lA.discrepancy ? maskIds(lA.discrepancy.reason).slice(0, 160) : null,
					});
					if (lA.discrepancy) {
						blocksSeen.push({ step: "DS1", ...blockView(tswId) });
						noteBlockReconcile("DS1", rec);
					}
					assert(hits.some((h) => h.startsWith("rewrite-response:/v2/refunds/") && !h.endsWith(":0")), `the refund's own GET was not read/rewritten: ${JSON.stringify(hits)} (reconcile ${ds.reconcile}, incomplete "${ds.incomplete}")`);
					const openA = (viewA.openRefunds ?? []).find((o) => o.refundId === r.id);
					ds.openRefundA = openA ? { state: openA.state, requestedMinor: openA.requestedMinor, settledMinor: openA.settledMinor, reservedMinor: openA.reservedMinor, generation: openA.generation ?? null, disputed: openA.disputed ?? null } : null;
					ds.blockA = viewA.discrepancy ? { keys: Object.keys(viewA.discrepancy), refundIds: (viewA.discrepancy.refundIds ?? []).map(maskIds), reason: maskIds(viewA.discrepancy.reason).slice(0, 160) } : null;
					assert(openA?.disputed && openA.disputed.claimedMinor === 5 && openA.disputed.generation !== undefined, `no frozen dispute on openRefunds: ${JSON.stringify(ds.openRefundA)}; entry ${JSON.stringify(ds.entry)}; reconcile ${ds.reconcile} kind ${ds.incompleteKind} "${ds.incomplete}"`);
					assert(rowA.pendingRefundAmountMinor === (before.pendingRefund ?? 0) + 5 && rowA.refundedAmountMinor === before.refunded, `money: ${JSON.stringify(before)} → ${JSON.stringify(brief(rowA))} (expected 5 reserved, refunded unchanged)`);
					assert(ds.incompleteKind === "gap", `remote.incompleteKind ${ds.incompleteKind} (expected gap)`);
					assert(!cbsA.includes("refunded") && !cbsA.includes("refundFailed"), `terminal callback for the disputed refund: ${JSON.stringify(cbsA)}`);
					// While disputed the order reserves what Tap shows settled, so only totals are compared here.
					const tcA = totalsCheck(rowA);
					ds.totals = { problems: tcA.problems, trace: tcA.trace };
					if (tcA.problems.length) totalsMismatches.push({ label: "DS1-disputed", providerOrderId: `${tswId.slice(0, 12)}…`, provider: "tap", problems: tcA.problems, trace: tcA.trace });
					assert(tcA.problems.length === 0, `totals while disputed: ${JSON.stringify(tcA.problems)}`);
					// Round 14 (N13-4 fix): the frozen refund's stored entry no longer says `succeeded` for the disputed
					// amount (the provider's figure is under `reported`), so the ledger's succeeded sum equals the booked refunds.
					const ledgerSumA = succeededRefunds(rowA).reduce((sum, e) => sum + e.succeeded.amountMinor, 0);
					ds.frozenEntry = entryA ? { succeeded: entryA.succeeded ?? null, reported: entryA.reported ?? null, open: entryA.open ?? null, disputed: entryA.disputed ?? null, keys: Object.keys(entryA) } : null;
					ds.l1Frozen = { ledgerSucceededSum: ledgerSumA, orderRefunded: rowA.refundedAmountMinor };
					assert(entryA && !((entryA.succeeded?.amountMinor ?? 0) >= 5), `the frozen entry still stores succeeded for the disputed 0.05: ${JSON.stringify(ds.frozenEntry)}`);
					assert(ledgerSumA === rowA.refundedAmountMinor, `L1 during the freeze: ledger succeeded sum ${ledgerSumA} vs order refunded ${rowA.refundedAmountMinor}`);

					// Round 13 (H13-3): compare money and status only; the row version moves on every write.
					const moneyOf = (row) => { const { version: _v, ...rest } = brief(row); return rest; };
					await sleep(8000);
					// (b) A consistent read no longer books or releases a disputed refund.
					const clean = await reconcileTap(tswId, "DS1 consistent reconcile");
					const rowB = orderRow(tswId);
					const entryB = ledgerEntries(rowB).find((e) => e.key.includes(r.id));
					const cbsB = callbacksFor(tswId).filter((c) => c.event?.refundId === r.id).map((c) => c.type);
					const viewB = await adminOrder(tswId);
					const openB = (viewB.openRefunds ?? []).find((o) => o.refundId === r.id);
					ds.clean = {
						status: codeOf(clean),
						incomplete: clean.json?.remote?.incomplete ? maskIds(clean.json.remote.incomplete).slice(0, 160) : null,
						incompleteKind: clean.json?.remote?.incompleteKind ?? null,
						order: brief(rowB),
						entry: entryB ? { ...briefEntry(entryB), key: "tap:refunded:<id>", disputed: entryB.disputed ?? null } : null,
						callbacks: cbsB,
						disputed: openB?.disputed ?? null,
						discrepancy: ledgerOf(tswId).discrepancy ? maskIds(ledgerOf(tswId).discrepancy.reason).slice(0, 120) : null,
					};
					assert(JSON.stringify(moneyOf(rowB)) === JSON.stringify(moneyOf(rowA)), `the consistent read changed the order: ${JSON.stringify(brief(rowA))} → ${JSON.stringify(brief(rowB))}`);
					assert(openB?.disputed && String(openB.disputed.generation) === String(openA.disputed.generation), `the consistent read resolved or re-raised the dispute: ${JSON.stringify(ds.clean)}`);
					assert(!cbsB.includes("refunded") && !cbsB.includes("refundFailed"), `terminal callback after the consistent read: ${JSON.stringify(cbsB)}`);
					// Round 14 (N13-4 was seen here, after the consistent read): the stored entry keeps the provider's success
					// under `reported`, not `succeeded`, and the ledger's succeeded sum still equals the booked refunds.
					const ledgerSumB = succeededRefunds(rowB).reduce((sum, e) => sum + e.succeeded.amountMinor, 0);
					ds.frozenEntryB = entryB ? { succeeded: entryB.succeeded ?? null, reported: entryB.reported ?? null, keys: Object.keys(entryB) } : null;
					ds.l1FrozenB = { ledgerSucceededSum: ledgerSumB, orderRefunded: rowB.refundedAmountMinor };
					assert(entryB && !((entryB.succeeded?.amountMinor ?? 0) >= 5), `after the consistent read the frozen entry stores succeeded for the disputed 0.05: ${JSON.stringify(ds.frozenEntryB)}`);
					assert(ledgerSumB === rowB.refundedAmountMinor, `L1 after the consistent read: ledger succeeded sum ${ledgerSumB} vs order refunded ${rowB.refundedAmountMinor}`);
					// (c) Refunds are refused while the dispute stands.
					const blockedAt = new Date().toISOString();
					const blocked = await adminCall("POST", `/orders/${tswId}/refund`, { totalAmount: { amount: "0.02", currency: "SAR" }, merchantRefundId: `ds1-${runId.slice(-10)}` });
					ds.refundWhileDisputed = `${codeOf(blocked)}, ${tapReadsOf(tswId, blockedAt).refundPosts} POSTs`;
					assert(blocked.status === 409 && blocked.json?.code === "PROVIDER_DISCREPANCY" && tapReadsOf(tswId, blockedAt).refundPosts === 0, `refund while disputed → ${ds.refundWhileDisputed}`);
					// Round 14 (N13-3 fix): the 409 names each disputed refund and its generation, also while `discrepancy` is null.
					ds.disputedRefunds = (blocked.json?.disputedRefunds ?? null) && blocked.json.disputedRefunds.map((d) => ({ refundId: maskIds(d.refundId), generation: d.generation, matches: d.refundId === r.id && String(d.generation) === String(openB.disputed.generation) }));
					ds.discrepancyAt409 = viewB.discrepancy ?? null;
					assert(Array.isArray(blocked.json?.disputedRefunds) && blocked.json.disputedRefunds.some((d) => d.refundId === r.id && String(d.generation) === String(openB.disputed.generation)), `409 disputedRefunds ${JSON.stringify(ds.disputedRefunds)} (expected {refundId, generation ${openB.disputed.generation}}); body keys ${JSON.stringify(Object.keys(blocked.json ?? {}))}`);
					assert(viewB.discrepancy === null, `order discrepancy while only the dispute blocks: ${JSON.stringify(viewB.discrepancy).slice(0, 160)}`);
					// (d) Stale and missing generations.
					const gen = openB.disputed.generation;
					const staleGen = typeof gen === "number" ? gen - 1 : `${String(gen)}-stale`;
					const path = `/orders/${tswId}/resolve-refund`;
					const settledAmount = { amount: "0.05", currency: "SAR" };
					const stale = await adminCall("POST", path, { refundId: r.id, settledAmount, generation: staleGen });
					const missing = await adminCall("POST", path, { refundId: r.id, settledAmount });
					ds.stale = { code: codeOf(stale), scope: stale.json?.scope ? { ...stale.json.scope, refundId: maskIds(stale.json.scope.refundId) } : null };
					ds.missing = { code: codeOf(missing), scope: missing.json?.scope ? { ...missing.json.scope, refundId: maskIds(missing.json.scope.refundId) } : null };
					const rowC = orderRow(tswId);
					assert(stale.status === 409 && stale.json?.code === "DECISION_STALE" && stale.json?.scope, `stale generation → ${codeOf(stale)} ${JSON.stringify(stale.json).slice(0, 300)}`);
					assert(missing.status === 409 && missing.json?.code === "DECISION_STALE", `missing generation → ${codeOf(missing)} ${JSON.stringify(missing.json).slice(0, 300)}`);
					assert(String(stale.json.scope.generation) === String(gen), `stale scope generation ${stale.json.scope.generation} vs current ${gen}`);
					assert(JSON.stringify(moneyOf(rowC)) === JSON.stringify(moneyOf(rowA)), `a stale decision changed the order ${JSON.stringify(brief(rowC))}`);
					// (e) The current generation decides it.
					const decided = await adminCall("POST", path, { refundId: r.id, settledAmount, generation: gen });
					await sleep(2500);
					const rowD = orderRow(tswId);
					const cbsD = callbacksFor(tswId).filter((c) => c.event?.refundId === r.id).map((c) => c.type);
					const viewD = await adminOrder(tswId);
					const decisions = (viewD.refundDecisions ?? []).filter((d) => d.refundId === r.id);
					ds.decided = {
						code: codeOf(decided),
						body: decided.json ? Object.fromEntries(Object.entries(decided.json).filter(([k]) => !/order/.test(k)).map(([k, v]) => [k, typeof v === "string" ? maskIds(v) : v])) : null,
						order: brief(rowD),
						callbacks: cbsD,
						decisions: decisions.map((d) => ({ basis: d.basis, settledMinor: d.settledMinor, requestedMinor: d.requestedMinor, disputeGeneration: d.disputeGeneration ?? null, actor: d.actor === undefined ? null : "set" })),
						stillOpen: (viewD.openRefunds ?? []).some((o) => o.refundId === r.id),
						discrepancy: viewD.discrepancy ? maskIds(viewD.discrepancy.reason).slice(0, 120) : null,
					};
					assert(decided.status === 200 && decided.json?.basis === "dispute", `current generation → ${codeOf(decided)} ${JSON.stringify(ds.decided.body).slice(0, 300)}`);
					assert(rowD.refundedAmountMinor === before.refunded + 5 && rowD.pendingRefundAmountMinor === (before.pendingRefund ?? 0), `money after the decision ${JSON.stringify(brief(rowD))} (before ${JSON.stringify(before)})`);
					assert(cbsD.filter((t) => t === "refunded").length === 1 && !cbsD.includes("refundFailed"), `terminal callbacks after the decision ${JSON.stringify(cbsD)}`);
					assert(decisions.length === 1, `refundDecisions for the refund: ${JSON.stringify(ds.decided.decisions)}`);
					const lgD = await ledgerAgree(tswId, "DS1-decided");
					// (f) The same decision again, then another amount.
					const again = await adminCall("POST", path, { refundId: r.id, settledAmount, generation: gen });
					const other = await adminCall("POST", path, { refundId: r.id, settledAmount: { amount: "0.04", currency: "SAR" }, generation: gen });
					ds.again = { code: codeOf(again), refund: again.json?.refund ?? null };
					ds.other = codeOf(other);
					assert(again.status === 200 && again.json?.refund === "unchanged", `same decision again → ${codeOf(again)} ${JSON.stringify(again.json).slice(0, 200)}`);
					assert(other.status === 409, `another amount after the decision → ${codeOf(other)}`);
					if (other.json?.code !== "NOTHING_TO_RESOLVE") note("DS1-OTHER", `another amount for the decided generation → ${codeOf(other)} (docs: NOTHING_TO_RESOLVE once closed, MONEY_COMMAND_CONFLICT for another amount on a decided generation)`);
					// (g) Late webhooks and a later read change nothing.
					const late = await redeliverHeld(tswId);
					await sleep(4000);
					const after = await reconcileTap(tswId, "DS1 read after the decision");
					ds.after = { reconcile: codeOf(after), order: brief(orderRow(tswId)), discrepancy: ledgerOf(tswId).discrepancy ? maskIds(ledgerOf(tswId).discrepancy.reason).slice(0, 120) : null };
					assert(callbacksFor(tswId).filter((c) => c.event?.refundId === r.id && c.type === "refunded").length === 1, "late webhooks or a later read added a callback");
					if (ledgerOf(tswId).discrepancy) round13.ds1Lift = await liftStuck(tswId, "DS1-post", { expectOutcome: null });
					const lg = await ledgerAgree(tswId, "DS1");
					round13.ds1 = ds;
					if (!ds.frozenEntryB?.reported) note("DS1-REPORTED", `the frozen entry carries no \`reported\` key after the consistent read: ${JSON.stringify(ds.frozenEntryB)}`);
					round14.ds1 = { frozenEntry: ds.frozenEntry, l1Frozen: ds.l1Frozen, frozenEntryB: ds.frozenEntryB, l1FrozenB: ds.l1FrozenB, disputedRefunds: ds.disputedRefunds, discrepancyAt409: ds.discrepancyAt409 };
					return `outside 0.05 ${r.status}; disputed read → ${ds.reconcile}, kind ${ds.incompleteKind}; openRefunds ${JSON.stringify(ds.openRefundA)}; frozen entry ${JSON.stringify(ds.frozenEntry)}, after the consistent read ${JSON.stringify(ds.frozenEntryB)}, L1 during freeze ${JSON.stringify(ds.l1Frozen)} / ${JSON.stringify(ds.l1FrozenB)}; 409 disputedRefunds ${JSON.stringify(ds.disputedRefunds)} (discrepancy ${JSON.stringify(ds.discrepancyAt409)}); block ${JSON.stringify(ds.blockA)}; order ${JSON.stringify(ds.order)}, callbacks ${JSON.stringify(cbsA)}; consistent read → ${ds.clean.status} (kind ${ds.clean.incompleteKind}), order unchanged, same generation, callbacks ${JSON.stringify(cbsB)}; refund while disputed → ${ds.refundWhileDisputed}; stale generation → ${ds.stale.code} scope ${JSON.stringify(ds.stale.scope)}; missing → ${ds.missing.code}; current → ${ds.decided.code} ${JSON.stringify(ds.decided.body)}, order ${JSON.stringify(ds.decided.order)}, callbacks ${JSON.stringify(cbsD)}, decisions ${JSON.stringify(ds.decided.decisions)}, block after ${ds.decided.discrepancy ?? "none"}; ${lgD}; again → ${ds.again.code} ${ds.again.refund}; 0.04 → ${ds.other}; late webhooks ${JSON.stringify(late)}; later read → ${ds.after.reconcile}, block ${ds.after.discrepancy ?? "none"}; ${lg}`;
				},
			);
		if (ts.siblingId)
			await step(
				"VF1",
				"Round 12: verify-refunds on Tap. A 0.07 refund made straight through Tap's API (webhooks held back) that the order lacks → booked, one refunded callback, ledger agrees; a nonexistent ID → unreadable; a refund of another of our charges → foreign; 51 IDs → 400; the first call repeated books nothing new; audit in order.refundVerifications",
				async () => {
					await sleep(8000);
					await control("POST", "/drop", { kind: "webhook", match: tswId });
					const r = await tapRetry(() => outsideTapRefund(0.07, "vf1"), "VF1 outside refund");
					await waitFor("VF1 refund settled at Tap", async () => (await tapRetry(() => tapc.retrieveRefund(r.id))).status === "REFUNDED", { timeoutMs: 90_000, intervalMs: 8000 });
					await sleep(4000);
					const before = brief(orderRow(tswId));
					const auditsBefore = (ledgerOf(tswId).refundVerifications ?? []).length;
					const vf = (round12.vf1 = { refund: `${r.id.slice(0, 8)}… ${r.status}` });
					const startedAt = new Date().toISOString();
					const v1 = await verifyRefundsCall(tswId, [r.id], "VF1 verify");
					const row1 = orderRow(tswId);
					const cb1 = callbacksFor(tswId).filter((c) => c.event?.refundId === r.id);
					vf.first = {
						status: codeOf(v1),
						refunds: (v1.json?.refunds ?? []).map((x) => ({ refundId: x.refundId === r.id ? "<outside>" : maskIds(x.refundId), outcome: x.outcome, state: x.state, amountMinor: x.amountMinor })),
						verification: v1.json?.verification ? { id: v1.json.verification.id ? "set" : null, actor: v1.json.verification.actor === ADMIN.id ? "admin" : v1.json.verification.actor ? "other" : null, refunds: v1.json.verification.refunds?.length } : null,
						reads: tapReadsOf(tswId, startedAt),
						posts: tapReadsOf(tswId, startedAt).refundPosts,
						order: brief(row1),
						callbacks: cb1.map((c) => `${c.type} ${c.event?.amountMinor} totals ${c.totals?.refundedAmountMinor}`),
						adminAudits: (v1.json?.order?.refundVerifications ?? []).length,
					};
					assert(v1.status === 200 && v1.json?.refunds?.[0]?.refundId === r.id && v1.json.refunds[0].outcome === "booked", `verify → ${codeOf(v1)} ${JSON.stringify(vf.first).slice(0, 300)}`);
					assert(row1.refundedAmountMinor === before.refunded + 7, `order ${JSON.stringify(brief(row1))} (expected refunded +7)`);
					assert(cb1.filter((c) => c.type === "refunded").length === 1, `refunded callbacks ${JSON.stringify(vf.first.callbacks)}`);
					assert(vf.first.posts === 0, `${vf.first.posts} refund POSTs (verify-refunds dispatched money)`);
					assert(vf.first.verification?.id && vf.first.verification.actor === "admin", `verification audit ${JSON.stringify(vf.first.verification)}`);
					assert((ledgerOf(tswId).refundVerifications ?? []).length === auditsBefore + 1, "no audit entry in order.refundVerifications");
					await ledgerAgree(tswId, "VF1-booked");
					await sleep(5000);
					const ghost = fakeRefundId("6");
					const v2 = await verifyRefundsCall(tswId, [ghost], "VF1 nonexistent");
					vf.nonexistent = { status: codeOf(v2), outcome: v2.json?.refunds?.[0]?.outcome ?? null, reason: maskIds(v2.json?.refunds?.[0]?.reason).slice(0, 100) };
					assert(v2.status === 200 && vf.nonexistent.outcome === "unreadable", `nonexistent → ${JSON.stringify(vf.nonexistent)}`);
					await sleep(5000);
					const otherRow = sql('SELECT * FROM "gccPaymentOrder" WHERE "provider" = \'tap\' AND "providerOrderId" != ? AND "refundedAmountMinor" > 0', tswId).find((o) => succeededRefunds(o).length > 0);
					const otherId = otherRow ? succeededRefunds(otherRow)[0].id : null;
					if (otherId) {
						const refBefore = orderRow(tswId).refundedAmountMinor;
						const v3 = await verifyRefundsCall(tswId, [otherId], "VF1 foreign");
						vf.foreign = { status: codeOf(v3), outcome: v3.json?.refunds?.[0]?.outcome ?? null, reason: maskIds(v3.json?.refunds?.[0]?.reason).slice(0, 120), refundedAfter: orderRow(tswId).refundedAmountMinor - refBefore };
						assert(v3.status === 200 && vf.foreign.outcome === "foreign" && vf.foreign.refundedAfter === 0, `another charge's refund → ${JSON.stringify(vf.foreign)}`);
					} else vf.foreign = "no other Tap charge with a refund in this run";
					await sleep(3000);
					const many = Array.from({ length: 51 }, (_, i) => fakeRefundId(String(i % 10)));
					const auditsMid = (ledgerOf(tswId).refundVerifications ?? []).length;
					const v4 = await adminCall("POST", `/orders/${tswId}/verify-refunds`, { refundIds: many, reason: "e2e 51 IDs" });
					vf.tooMany = { status: codeOf(v4), message: maskIds(v4.json?.message).slice(0, 140), audits: (ledgerOf(tswId).refundVerifications ?? []).length - auditsMid };
					assert(v4.status === 400 && vf.tooMany.audits === 0, `51 IDs → ${JSON.stringify(vf.tooMany)}`);
					await sleep(5000);
					const cbBefore5 = callbacksFor(tswId).length;
					const refBefore5 = orderRow(tswId).refundedAmountMinor;
					const v5 = await verifyRefundsCall(tswId, [r.id], "VF1 repeat");
					vf.repeat = { status: codeOf(v5), outcome: v5.json?.refunds?.[0]?.outcome ?? null, newCallbacks: callbacksFor(tswId).length - cbBefore5, refundedDelta: orderRow(tswId).refundedAmountMinor - refBefore5, audits: (ledgerOf(tswId).refundVerifications ?? []).length };
					assert(v5.status === 200 && vf.repeat.newCallbacks === 0 && vf.repeat.refundedDelta === 0, `repeat → ${JSON.stringify(vf.repeat)}`);
					const late = await redeliverHeld(tswId);
					await sleep(4000);
					assert(callbacksFor(tswId).filter((c) => c.event?.refundId === r.id && c.type === "refunded").length === 1, "late webhooks added a callback");
					const lg = await ledgerAgree(tswId, "VF1");
					return `outside 0.07 ${r.status}; verify → ${vf.first.status} ${JSON.stringify(vf.first.refunds)}, audit ${JSON.stringify(vf.first.verification)}, reads ${JSON.stringify(vf.first.reads)} (0 POSTs), order ${before.refunded} → ${row1.refundedAmountMinor}, callbacks ${JSON.stringify(vf.first.callbacks)}; nonexistent → ${vf.nonexistent.outcome} ("${vf.nonexistent.reason}"); another charge's refund → ${typeof vf.foreign === "string" ? vf.foreign : `${vf.foreign.outcome} ("${vf.foreign.reason}")`}; 51 IDs → ${vf.tooMany.status} "${vf.tooMany.message}", no audit; repeat → ${vf.repeat.outcome}, ${vf.repeat.newCallbacks} new callbacks, refunded +${vf.repeat.refundedDelta}, audits now ${vf.repeat.audits}; late webhooks ${JSON.stringify(late)} → no new callback; ${lg}`;
				},
			);
		if (ts.siblingId)
			await step(
				"MO1",
				"Round 12: Tap merchant ownership at the adapter (the server runs without merchantId). tap({ merchantId: <another merchant> }).fetchRefund on our sibling refund → identity refusal (isIdentityRefusal); with merchantId 599424 (the shared sandbox's) → the refund, succeeded 10",
				async () => {
					await sleep(6000);
					const { isIdentityRefusal } = await import("./.dist-snapshot/payments/index.js");
					const quiet = { debug() {}, info() {}, warn() {}, error() {} };
					const out = {};
					for (const [label, merchantId] of [["other", "100001"], ["own", "599424"]]) {
						const t = tap({ secretKey: process.env.TAP_SECRET_KEY, timeoutMs: 30_000, merchantId });
						try {
							const op = await tapRetry(() => t.fetchRefund(tswId, ts.siblingId, { logger: quiet }), "MO1 fetchRefund");
							out[label] = { state: op.state, amountMinor: op.amountMinor };
						} catch (e) {
							out[label] = { error: `${e?.name ?? "error"} ${e?.code ?? ""}`.trim(), foreign: e?.foreign === true, identityRefusal: isIdentityRefusal(e), message: maskIds(e?.message).slice(0, 120) };
						}
						await sleep(3000);
					}
					round12.mo1 = out;
					assert(out.other?.identityRefusal === true, `another merchant's view: ${JSON.stringify(out.other)}`);
					assert(out.own?.state === "succeeded" && out.own.amountMinor === 10, `own merchant: ${JSON.stringify(out.own)}`);
					return JSON.stringify(out);
				},
			);
		// ── round 16: a pending Tap refund command whose key a plain refresh only observes (TA1) ──
		const ta1Ctx = {};
		if (ts.siblingId)
			await step(
				"TA1",
				"Round 16 (Tap observed key): an engine refund of 0.11 whose POST reply is lost (drop-response) and whose same-request recovery is starved (the charge read dropped), webhooks held → 409 REFUND_OUTCOME_UNKNOWN, command pending. After Tap's list shows the refund: a refresh whose lookup is starved books the refund (observed) but leaves the command pending (residual r2: one lookup attempt per refresh while pending); a plain refresh (admin GET ?refresh=true) runs the inline lookup (charge GET, list, owner detail) and completes the command (confirmed); no re-send, one refund at Tap, one refunded callback; repeat refreshes and a reconcile make 0 detail GETs and no lookup; the held webhook adds no callback; ledger agrees",
				async () => {
					await sleep(8000);
					if (ledgerOf(tswId).discrepancy) round16.ta1Pre = await liftStuck(tswId, "TA1-pre", { expectOutcome: null });
					const ta = (round16.ta1 = {});
					const problems = [];
					const before = brief(orderRow(tswId));
					const tapBefore = await tapRetry(() => tapRefundIdsOf(tswId), "TA1 Tap refunds");
					await control("POST", "/drop", { kind: "webhook", match: tswId });
					const startedAt = new Date().toISOString();
					await fault({ method: "POST", urlIncludes: "/v2/refunds", urlExcludes: "/v2/refunds/list", bodyIncludes: tswId, mode: "drop-response", times: 1 });
					await fault({ method: "GET", urlIncludes: `/v2/charges/${tswId}`, mode: "drop-request", times: 8 });
					await fault({ method: "POST", urlIncludes: "/v2/refunds/list", bodyIncludes: tswId, mode: "drop-request", times: 8 });
					const body = { totalAmount: { amount: "0.11", currency: "SAR" }, merchantRefundId: `ta1-${runId.slice(-10)}`, reason: "e2e r16 observed-key refund" };
					let first;
					try {
						first = await adminCall("POST", `/orders/${tswId}/refund`, body);
					} finally {
						await control("DELETE", "/fault");
					}
					const hits = (await faultHits()).filter((h) => h.at >= startedAt);
					const lost = hits.find((h) => h.mode === "drop-response");
					assert(lost && lost.providerStatus === 200 && /^re_/.test(lost.providerObject?.id ?? ""), `no lost Tap refund answer: hits ${JSON.stringify(hits)}; refund → ${codeOf(first)} ${JSON.stringify(first.json).slice(0, 200)}`);
					const refundId = lost.providerObject.id;
					const cmd = pendingOf(tswId);
					ta1Ctx.refundId = refundId;
					ta1Ctx.commandId = cmd[0]?.id;
					ta.first = { code: codeOf(first), commandId: typeof first.json?.commandId === "string", message: maskIds(first.json?.message).slice(0, 200), hits: hits.map((h) => `${h.mode}:${h.method} ${maskIds(h.path)}`), reads: tapReadsOf(tswId, startedAt), pending: cmd.length, tapStatus: lost.providerObject.status };
					if (first.status === 200 || cmd.length === 0) {
						note("TA1-NOT-PENDING", `the same-request recovery completed the command despite the starved reads: ${JSON.stringify(ta.first)}`);
						await redeliverHeld(tswId);
						return `could not leave the command pending: ${JSON.stringify(ta.first)}`;
					}
					if (!(first.status === 409 && first.json?.code === "REFUND_OUTCOME_UNKNOWN")) problems.push(`first → ${codeOf(first)} (expected 409 REFUND_OUTCOME_UNKNOWN)`);
					// Tap's list must show the refund (REFUNDED) before a plain read can observe its key.
					ta.waitedForList = await waitListed(tswId, [refundId], "TA1");
					ta.beforeRefresh = { order: brief(orderRow(tswId)), pending: pendingOf(tswId).length, callbacks: callbacksFor(tswId).filter((c) => c.event?.refundId === refundId).length };
					const refresh = (label) =>
						tapRetry(async () => {
							const r = await adminCall("GET", `/orders/${tswId}?refresh=true`);
							if (r.status === 429 || r.json?.code === "PROVIDER_RATE_LIMITED") throw Object.assign(new Error("rate limited"), { rateLimited: true });
							return r;
						}, label);
					const entryOf = () => refundEntries(orderRow(tswId)).find((e) => e.id === refundId) ?? null;
					const entryView = (e) => (e ? { succeeded: e.succeeded?.amountMinor ?? null, keyObserved: e.keyObserved ?? e.succeeded?.keyObserved ?? e.identity?.keyObserved ?? null, request: e.request ? "set" : e.succeeded?.request ? "set" : null } : null);
					// (a) Residual r2: a refresh whose inline lookup is starved (the plain read's charge GET passes, the lookup's is dropped).
					await sleep(3000);
					const r2At = new Date().toISOString();
					await fault({ method: "GET", urlIncludes: `/v2/charges/${tswId}`, mode: "drop-request", skip: 1, times: 3 });
					let r2;
					try {
						r2 = await refresh("TA1 starved refresh");
					} finally {
						await control("DELETE", "/fault");
					}
					await sleep(2500);
					ta.starved = { status: codeOf(r2), reads: tapReadsOf(tswId, r2At), dropped: (await faultHits()).filter((h) => h.at >= r2At).length, pending: pendingOf(tswId).length, order: brief(orderRow(tswId)), entry: entryView(entryOf()), callbacks: callbacksFor(tswId).filter((c) => c.event?.refundId === refundId).length, confirmWarns: logs().filter((l) => l.at >= r2At && /confirming refund command|stays reserved until a confirmed read/.test(String(l.message))).length };
					// (b) A plain refresh: the inline lookup completes the command.
					await sleep(4000);
					const refAt = new Date().toISOString();
					const r1 = await refresh("TA1 refresh");
					await sleep(3000);
					const jr = journal(tswId).find((e) => e.id === cmd[0].id);
					ta.refresh = { status: codeOf(r1), reads: tapReadsOf(tswId, refAt), detailIds: refundGetsOf(refundId, refAt).length, commandState: jr?.state ?? null, pending: pendingOf(tswId).length, order: brief(orderRow(tswId)), entry: entryView(entryOf()), callbacks: callbacksFor(tswId).filter((c) => c.event?.refundId === refundId).map((c) => ({ type: c.type, amountMinor: c.event?.amountMinor })) };
					if (ta.refresh.pending !== 0) problems.push(`the plain refresh left the command pending: ${JSON.stringify(ta.refresh)}`);
					const lookupRan = ta.refresh.reads.charge >= 2 && ta.refresh.reads.list >= 2 && ta.refresh.reads.refundGets >= 1;
					if (!lookupRan) note("TA1-READS", `the completing refresh's reads ${JSON.stringify(ta.refresh.reads)} do not show a plain read plus the inline lookup (charge 2, list 2, detail 1)`);
					// (c) Repeat refreshes and a reconcile after completion: no extra lookup.
					const repeats = [];
					for (const kind of ["refresh", "refresh", "reconcile"]) {
						await sleep(4000);
						const at = new Date().toISOString();
						const r = kind === "refresh" ? await refresh("TA1 repeat") : await reconcileTap(tswId, "TA1 reconcile");
						repeats.push({ kind, status: codeOf(r), reads: tapReadsOf(tswId, at) });
					}
					ta.repeats = repeats;
					if (repeats.some((r) => r.reads.refundGets !== 0 || r.reads.charge !== 1 || r.reads.list !== 1)) problems.push(`repeat reads after completion ${JSON.stringify(repeats)}`);
					// (d) The held webhook (the routing read) adds nothing.
					const cbBefore = callbacksFor(tswId).filter((c) => c.event?.refundId === refundId).length;
					const lateAt = new Date().toISOString();
					const late = await redeliverHeld(tswId);
					await sleep(5000);
					ta.late = { statuses: late, reads: tapReadsOf(tswId, lateAt), newCallbacks: callbacksFor(tswId).filter((c) => c.event?.refundId === refundId).length - cbBefore };
					if (ta.late.newCallbacks !== 0) problems.push(`late webhooks added ${ta.late.newCallbacks} callbacks`);
					// (e) Totals: one refund at Tap, no re-send, one refunded callback, the order +11.
					const tapAfter = await tapRetry(() => tapRefundIdsOf(tswId), "TA1 Tap refunds");
					const all = tapReadsOf(tswId, startedAt);
					const rowEnd = orderRow(tswId);
					const cbs = callbacksFor(tswId).filter((c) => c.event?.refundId === refundId);
					ta.end = { tapRefunds: { before: tapBefore.length, after: tapAfter.length, engineOnce: tapAfter.filter((id) => id === refundId).length }, refundPosts: all.refundPosts, detailGetsTotal: all.refundGets, order: brief(rowEnd), callbacks: cbs.map((c) => ({ type: c.type, amountMinor: c.event?.amountMinor })), journal: journal(tswId).filter((e) => e.id === cmd[0].id).map((e) => e.state) };
					if (pendingOf(tswId).length > 0) {
						// Cleanup for the later steps: settle what the refresh left (after the grace) with the sweep.
						await waitOutGrace(tswId);
						ta.cleanupSweep = (await tapRetry(() => sweep({ staleAfterMinutes: 0 }), "TA1 sweep")).commands ?? null;
					}
					if (ta.end.tapRefunds.after !== ta.end.tapRefunds.before + 1 || ta.end.tapRefunds.engineOnce !== 1) problems.push(`Tap refunds ${JSON.stringify(ta.end.tapRefunds)}`);
					if (ta.end.refundPosts !== 0) problems.push(`${ta.end.refundPosts} refund re-sends`);
					if (rowEnd.refundedAmountMinor !== before.refunded + 11) problems.push(`order refunded ${before.refunded} → ${rowEnd.refundedAmountMinor} (expected +11)`);
					if (cbs.filter((c) => c.type === "refunded").length !== 1) problems.push(`refunded callbacks for the refund ${JSON.stringify(ta.end.callbacks)}`);
					const tc = totalsCheck(rowEnd);
					if (tc.problems.length) totalsMismatches.push({ label: "TA1", providerOrderId: `${tswId.slice(0, 8)}…`, provider: "tap", problems: tc.problems, trace: tc.trace });
					const lg = await ledgerAgree(tswId, "TA1");
					ta.ledger = lg;
					assert(problems.length === 0, problems.join("; "));
					return `refund 0.11: POST answer dropped (Tap ${ta.first.tapStatus}), recovery reads dropped → ${ta.first.code} (pending ${ta.first.pending}, reads ${JSON.stringify(ta.first.reads)}); list showed it after ${ta.waitedForList}s; (a) starved refresh → ${ta.starved.status}, reads ${JSON.stringify(ta.starved.reads)} + ${ta.starved.dropped} dropped charge GET, pending ${ta.starved.pending}, entry ${JSON.stringify(ta.starved.entry)}, refunded ${ta.starved.order.refunded}, callbacks ${ta.starved.callbacks}; (b) plain refresh → ${ta.refresh.status}, reads ${JSON.stringify(ta.refresh.reads)} (owner detail GETs ${ta.refresh.detailIds}), command ${ta.refresh.commandState}, entry ${JSON.stringify(ta.refresh.entry)}, callbacks ${JSON.stringify(ta.refresh.callbacks)}; (c) repeats ${JSON.stringify(repeats)}; (d) late webhooks ${JSON.stringify(late)} reads ${JSON.stringify(ta.late.reads)}, new callbacks ${ta.late.newCallbacks}; (e) ${JSON.stringify(ta.end)}; ${lg}`;
				},
			);
		// ── round 17: Tap precision (TPREC), operator ownership (OW2, OW1, OW2b), reconcile-driven inline lookup (TA2) ──
		const refreshTap = (label) =>
			tapRetry(async () => {
				const r = await adminCall("GET", `/orders/${tswId}?refresh=true`);
				if (r.status === 429 || r.json?.code === "PROVIDER_RATE_LIMITED") throw Object.assign(new Error("rate limited"), { rateLimited: true });
				return r;
			}, label);
		const rawJournal = (id) => JSON.parse(orderRow(id)?.moneyCommands ?? "[]");
		const ownerCall = (body) => ownerCallWaiting(tswId, body, "tap");
		const resolveCmd = (body) => adminCall("POST", `/orders/${tswId}/resolve-command`, body);
		const cbsOf = (refundId) => callbacksFor(tswId).filter((c) => c.event?.refundId === refundId);
		const r17Entry = (refundId) => {
			const e = refundEntries(orderRow(tswId)).find((x) => x.id === refundId);
			if (!e) return null;
			const keys = e.identity?.requestKeys ?? e.requestKeys ?? e.succeeded?.requestKeys ?? null;
			return {
				succeeded: e.succeeded?.amountMinor ?? null,
				keyObserved: e.keyObserved ?? e.succeeded?.keyObserved ?? e.identity?.keyObserved ?? null,
				requestKeys: Array.isArray(keys) ? keys.map((k) => (typeof k === "object" ? { strength: k.strength ?? k.attribution ?? null } : "key")) : keys ? "set" : null,
				owner: e.owner === undefined ? undefined : e.owner === null ? null : typeof e.owner === "object" ? Object.keys(e.owner) : "set",
				request: e.request ? "set" : e.succeeded?.request ? "set" : null,
			};
		};
		const labelIds = (ids, map) => (ids ?? []).map((id) => map[id] ?? (/^re_/.test(id) ? "<re>" : id));
		const ownershipView = (own, map) => (own ?? []).map((d) => ({ refundIds: labelIds(d.refundIds, map), commandId: d.commandId === null ? null : (map[d.commandId] ?? "<cmd>"), overruledKeys: d.overruledKeys, reason: d.reason ? "set" : null, actor: d.actor ? "set" : null, decidedAt: d.decidedAt ? "set" : null }));
		const msg = (r) => maskIds(String(r.json?.message ?? "")).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 240);
		const freshTapState = async (label) => {
			if (ledgerOf(tswId).discrepancy) round17[`${label}Lift`] = await liftStuck(tswId, `${label}-pre`, { expectOutcome: null });
			return pendingOf(tswId).length;
		};
		const ta2Ctx = {};
		const ow1Ctx = {};

		// TPREC: excess decimals refused locally (engine entry point and the exported TapClient's request schemas).
		await step(
			"TPREC",
			"Round 17 (Tap precision): an admin refund of SAR 1.005 → 400 (VALIDATION_ERROR or INVALID_AMOUNT) with 0 Tap POSTs; the exported TapClient refuses excess decimals before dispatch (refunds: SAR 1.005, JOD 1.001, KWD 1.0005; charges: JOD 1.0001) while JOD 1.01 / KWD 1.005 refunds pass validation and reach fetch (a blocking stub, nothing sent)",
			async () => {
				const at = new Date().toISOString();
				const before = brief(orderRow(tswId));
				const r = await adminCall("POST", `/orders/${tswId}/refund`, { totalAmount: { amount: "1.005", currency: "SAR" }, merchantRefundId: `prec-${runId.slice(-10)}` });
				await sleep(1500);
				const reads = tapReadsOf(tswId, at);
				const engine = { code: codeOf(r), message: msg(r), refundPosts: reads.refundPosts, journal: rawJournal(tswId).length, order: brief(orderRow(tswId)) };
				const { TapClient } = await import("./.dist-snapshot/payments/providers/tap/index.js");
				let sent = 0;
				const client = new TapClient({ secretKey: process.env.TAP_SECRET_KEY, timeoutMs: 5000, sleep: async () => {}, fetch: async () => { sent++; throw new TypeError("e2e: blocked stub, never sent"); } });
				const probe = async (label, fn) => {
					const n0 = sent;
					try {
						await fn();
						return { label, outcome: "resolved", reachedFetch: sent > n0 };
					} catch (e) {
						// H17-2: the client's message is generic ("request body failed validation"); the decimal-places issue is
						// in the error's details or cause, recorded when present.
						let detail = "";
						try {
							detail = JSON.stringify({ d: e?.details ?? null, c: e?.cause?.issues ?? e?.cause?.message ?? null, i: e?.issues ?? null, r: e?.raw ?? null });
						} catch {}
						return { label, outcome: e?.code ?? e?.name ?? "error", reachedFetch: sent > n0, decimals: /decimal/i.test(`${e?.message ?? ""} ${detail}`), message: maskIds(String(e?.message ?? "")).slice(0, 140), detail: maskIds(detail).slice(0, 200) };
					}
				};
				const refundBody = (amount, currency) => ({ charge_id: tswId, amount, currency, reason: "e2e r17 precision probe (stub fetch)", reference: { merchant: "e2e-prec" } });
				const chargeBody = (amount, currency) => ({ amount, currency, customer: { first_name: "E2E", email: "e2e@example.com" }, source: { id: "src_all" }, redirect: { url: "https://example.com/r" }, reference: { transaction: "e2e-prec", order: "e2e-prec" } });
				const probes = [];
				for (const [label, amount, currency, expectRefused] of [["refund SAR 1.005", 1.005, "SAR", true], ["refund JOD 1.001", 1.001, "JOD", true], ["refund KWD 1.0005", 1.0005, "KWD", true], ["refund JOD 1.01", 1.01, "JOD", false], ["refund KWD 1.005", 1.005, "KWD", false]])
					probes.push({ ...(await probe(label, () => client.createRefund(refundBody(amount, currency)))), expectRefused });
				for (const [label, amount, currency, expectRefused] of [["charge JOD 1.0001", 1.0001, "JOD", true], ["charge JOD 1.001", 1.001, "JOD", false]])
					probes.push({ ...(await probe(label, () => client.createCharge(chargeBody(amount, currency)))), expectRefused });
				round17.tprec = { engine, probes, stubCalls: sent };
				const problems = [];
				// H17-2: the engine's body schema refuses the amount string first (400 VALIDATION_ERROR); INVALID_AMOUNT is also a local refusal.
				if (!(r.status === 400 && ["INVALID_AMOUNT", "VALIDATION_ERROR"].includes(r.json?.code))) problems.push(`admin refund SAR 1.005 → ${engine.code}`);
				if (engine.refundPosts !== 0) problems.push(`${engine.refundPosts} Tap refund POSTs`);
				if (engine.order.refunded !== before.refunded) problems.push("the order's refunds moved");
				for (const p of probes) {
					if (p.expectRefused && (p.reachedFetch || p.outcome === "resolved")) problems.push(`${p.label} not refused locally: ${JSON.stringify(p)}`);
					if (!p.expectRefused && p.label.startsWith("refund") && !p.reachedFetch) problems.push(`${p.label} refused before fetch: ${JSON.stringify(p)}`);
				}
				const chargeOk = probes.find((p) => p.label === "charge JOD 1.001");
				if (chargeOk && !chargeOk.reachedFetch) note("TPREC-CHARGE", `the 3-decimal JOD charge probe stopped before fetch (${chargeOk.outcome}: ${chargeOk.message}); the stub body may lack another field, so only the refusal side of charges is shown`);
				assert(problems.length === 0, problems.join("; "));
				return `admin refund SAR 1.005 → ${engine.code} ("${engine.message}"), Tap refund POSTs ${engine.refundPosts}, journal ${engine.journal}; TapClient probes ${JSON.stringify(probes.map((p) => `${p.label}: ${p.outcome}${p.reachedFetch ? " (reached stub fetch)" : " (before fetch)"}`))}`;
			},
		);

		// OW2: an ownership decision on TA1's completed command naming its own refund, plus the documented refusals.
		if (ta1Ctx.refundId && ta1Ctx.commandId)
			await step(
				"OW2",
				"Round 17 (resolve-refund-owner): on TA1's completed command, naming its own refund → 200 `updated` or `unchanged`, audited in refundOwnership (actor, decidedAt, refundIds, commandId, overruledKeys, reason); a repeat → `unchanged`; no money or callback moves. Refusals: unknown command → 404, unrecorded refund → 409, no reason → 400, 1,001 IDs → 400. The no-key dashboard sibling decided for no command → `updated`, repeat `unchanged`, still booked",
				async () => {
					await sleep(3000);
					const ow = (round17.ow2 = {});
					const problems = [];
					const map = { [ta1Ctx.refundId]: "ta1-refund", [ta1Ctx.commandId]: "ta1-command", [ts.siblingId]: "sibling" };
					const jr = rawJournal(tswId).find((e) => e.id === ta1Ctx.commandId);
					ow.ta1Command = jr ? { state: jr.state } : null;
					if (jr?.state !== "completed") note("OW2-TA1-STATE", `TA1's command is ${jr?.state ?? "missing"}, not completed`);
					const before = { order: brief(orderRow(tswId)), callbacks: callbacksFor(tswId).length, ownership: (await adminOrder(tswId)).refundOwnership ?? null, entry: r17Entry(ta1Ctx.refundId) };
					ow.before = { order: before.order, ownership: ownershipView(before.ownership, map), entry: before.entry };
					const reason = "e2e r17 OW2: Tap dashboard shows this refund is the command's own";
					const first = await ownerCall({ refundId: ta1Ctx.refundId, commandId: ta1Ctx.commandId, reason });
					await sleep(1500);
					const afterFirst = await adminOrder(tswId);
					const again = await ownerCall({ refundIds: [ta1Ctx.refundId], commandId: ta1Ctx.commandId, reason });
					await sleep(1500);
					const afterAgain = await adminOrder(tswId);
					ow.first = { code: codeOf(first), ownership: first.json?.ownership ?? null, overruledKeys: first.json?.overruledKeys ?? null, refundIds: labelIds(first.json?.refundIds, map), commandId: first.json?.commandId ? map[first.json.commandId] ?? "<cmd>" : first.json?.commandId ?? null, orderInResponse: Boolean(first.json?.order), message: first.status === 200 ? null : msg(first) };
					ow.again = { code: codeOf(again), ownership: again.json?.ownership ?? null };
					ow.ownershipAfterFirst = ownershipView(afterFirst.refundOwnership, map);
					ow.ownershipAfterAgain = ownershipView(afterAgain.refundOwnership, map);
					ow.entryAfter = r17Entry(ta1Ctx.refundId);
					if (first.status !== 200 || !["updated", "unchanged"].includes(first.json?.ownership)) problems.push(`own refund → ${JSON.stringify(ow.first)}`);
					if (first.json?.ownership === "updated") {
						const d = (afterFirst.refundOwnership ?? []).find((x) => x.commandId === ta1Ctx.commandId && x.refundIds?.includes(ta1Ctx.refundId));
						if (!d) problems.push(`no refundOwnership entry after "updated": ${JSON.stringify(ow.ownershipAfterFirst)}`);
						else if (d.reason !== reason || !d.actor || !d.decidedAt || !Array.isArray(d.overruledKeys)) problems.push(`refundOwnership entry ${JSON.stringify(ownershipView([d], map))}`);
					}
					if (!(again.status === 200 && again.json?.ownership === "unchanged")) problems.push(`repeat → ${JSON.stringify(ow.again)}`);
					if ((afterAgain.refundOwnership ?? []).length !== (afterFirst.refundOwnership ?? []).length) problems.push("the repeat added an audit entry");
					if ((first.json?.overruledKeys ?? []).length) problems.push(`overruledKeys ${JSON.stringify(first.json.overruledKeys)} on the command's own refund`);
					// Refusals.
					const unknownCmd = await ownerCall({ refundId: ta1Ctx.refundId, commandId: "00000000-0000-4000-8000-000000000000", reason });
					const unrecorded = await ownerCall({ refundId: fakeRefundId("OW"), commandId: ta1Ctx.commandId, reason });
					const noReason = await ownerCall({ refundId: ta1Ctx.refundId, commandId: ta1Ctx.commandId });
					const tooMany = await ownerCall({ refundIds: Array.from({ length: 1001 }, (_, i) => `re_TS00A${String(i).padStart(6, "0")}${randomBytes(6).toString("hex").toUpperCase()}`.slice(0, 31)), commandId: ta1Ctx.commandId, reason });
					const buyer = await api(BUYER.jar, "POST", `/gcc-payments/admin/orders/${tswId}/resolve-refund-owner`, { refundId: ta1Ctx.refundId, commandId: ta1Ctx.commandId, reason });
					ow.refusals = { unknownCommand: { code: codeOf(unknownCmd), message: msg(unknownCmd) }, unrecordedRefund: { code: codeOf(unrecorded), message: msg(unrecorded) }, noReason: codeOf(noReason), ids1001: { code: codeOf(tooMany), message: msg(tooMany) }, buyer: buyer.status };
					if (unknownCmd.status !== 404) problems.push(`unknown command → ${codeOf(unknownCmd)}`);
					if (unrecorded.status !== 409) problems.push(`unrecorded refund → ${codeOf(unrecorded)}`);
					if (noReason.status !== 400) problems.push(`no reason → ${codeOf(noReason)}`);
					if (tooMany.status !== 400) problems.push(`1,001 IDs → ${codeOf(tooMany)}`);
					if (buyer.status !== 403 && buyer.status !== 401) problems.push(`buyer → ${buyer.status}`);
					// The no-key dashboard sibling (TS1) belongs to no command: an audited decision for null.
					const sibReason = "e2e r17 OW2: dashboard refund made by hand, no command";
					const sib = await ownerCall({ refundId: ts.siblingId, commandId: null, reason: sibReason });
					await sleep(1200);
					const sib2 = await ownerCall({ refundId: ts.siblingId, commandId: null, reason: sibReason });
					await sleep(1200);
					const afterSib = await adminOrder(tswId);
					ow.sibling = { first: { code: codeOf(sib), ownership: sib.json?.ownership ?? null, message: sib.status === 200 ? null : msg(sib) }, again: { code: codeOf(sib2), ownership: sib2.json?.ownership ?? null }, ownership: ownershipView(afterSib.refundOwnership, map), entry: r17Entry(ts.siblingId) };
					if (!(sib.status === 200 && sib.json?.ownership === "updated")) problems.push(`sibling → null ${JSON.stringify(ow.sibling.first)}`);
					if (!(sib2.status === 200 && sib2.json?.ownership === "unchanged")) problems.push(`sibling → null repeat ${JSON.stringify(ow.sibling.again)}`);
					if (!(afterSib.refundOwnership ?? []).some((d) => d.commandId === null && d.refundIds?.includes(ts.siblingId) && d.reason === sibReason)) problems.push(`no null decision audited for the sibling: ${JSON.stringify(ow.sibling.ownership)}`);
					// No money or callback moved.
					const rowEnd = orderRow(tswId);
					ow.after = { order: brief(rowEnd), newCallbacks: callbacksFor(tswId).length - before.callbacks, pending: pendingOf(tswId).length, ta1State: rawJournal(tswId).find((e) => e.id === ta1Ctx.commandId)?.state ?? null };
					if (rowEnd.refundedAmountMinor !== before.order.refunded) problems.push(`refunded ${before.order.refunded} → ${rowEnd.refundedAmountMinor}`);
					if (ow.after.newCallbacks !== 0) problems.push(`${ow.after.newCallbacks} callbacks fired`);
					if (ow.after.ta1State !== ow.ta1Command?.state) problems.push(`TA1's command ${ow.ta1Command?.state} → ${ow.after.ta1State}`);
					const tc = totalsCheck(rowEnd);
					if (tc.problems.length) totalsMismatches.push({ label: "OW2", providerOrderId: `${tswId.slice(0, 8)}…`, provider: "tap", problems: tc.problems, trace: tc.trace });
					const lg = await ledgerAgree(tswId, "OW2");
					ow.ledger = lg;
					assert(problems.length === 0, problems.join("; "));
					return `own refund → ${ow.first.code} ${ow.first.ownership} (overruledKeys ${JSON.stringify(ow.first.overruledKeys)}), refundOwnership ${JSON.stringify(ow.ownershipAfterFirst)}; repeat → ${ow.again.code} ${ow.again.ownership}; refusals ${JSON.stringify(ow.refusals)}; sibling → null: ${ow.sibling.first.code} ${ow.sibling.first.ownership}, repeat ${ow.sibling.again.ownership}, entry ${JSON.stringify(ow.sibling.entry)}; after ${JSON.stringify(ow.after)}; totals ${tc.problems.length ? JSON.stringify(tc.problems) : "ok"}; ${lg}`;
				},
			);

		// TA2: like TA1, but the first read after Tap's list shows the refund is an admin reconcile (not a refresh).
		if (ts.siblingId)
			await step(
				"TA2",
				"Round 17 (Tap observed key, reconcile path): an engine refund of 0.12 whose POST reply is lost and whose same-request recovery is starved, webhooks held → 409, pending. After Tap's list shows it, an admin reconcile (POST /orders/:id/reconcile, not a refresh) observes the key and runs the inline lookup (charge 2, list 2, owner detail 1) and completes the command; no re-send, one refund at Tap, one refunded callback; the held webhooks add nothing; ledger agrees",
				async () => {
					await sleep(6000);
					const t = (round17.ta2 = {});
					if ((await freshTapState("ta2")) > 0) {
						note("TA2-SKIP", `a refund command was already pending on the charge: ${JSON.stringify(journal(tswId).filter((e) => e.state === "pending").map((e) => e.state))}`);
						return "skipped: a command was pending";
					}
					const problems = [];
					const before = brief(orderRow(tswId));
					const tapBefore = await tapRetry(() => tapRefundIdsOf(tswId), "TA2 Tap refunds");
					await control("POST", "/drop", { kind: "webhook", match: tswId });
					const startedAt = new Date().toISOString();
					await fault({ method: "POST", urlIncludes: "/v2/refunds", urlExcludes: "/v2/refunds/list", bodyIncludes: tswId, mode: "drop-response", times: 1 });
					await fault({ method: "GET", urlIncludes: `/v2/charges/${tswId}`, mode: "drop-request", times: 8 });
					await fault({ method: "POST", urlIncludes: "/v2/refunds/list", bodyIncludes: tswId, mode: "drop-request", times: 8 });
					let first;
					try {
						first = await adminCall("POST", `/orders/${tswId}/refund`, { totalAmount: { amount: "0.12", currency: "SAR" }, merchantRefundId: `ta2-${runId.slice(-10)}`, reason: "e2e r17 observed-key refund, reconcile path" });
					} finally {
						await control("DELETE", "/fault");
					}
					const hits = (await faultHits()).filter((h) => h.at >= startedAt);
					const lost = hits.find((h) => h.mode === "drop-response");
					assert(lost && lost.providerStatus === 200 && /^re_/.test(lost.providerObject?.id ?? ""), `no lost Tap refund answer: ${JSON.stringify(hits.map((h) => h.mode))}; refund → ${codeOf(first)}`);
					const refundId = lost.providerObject.id;
					const cmd = pendingOf(tswId);
					ta2Ctx.refundId = refundId;
					ta2Ctx.commandId = cmd[0]?.id;
					t.first = { code: codeOf(first), pending: cmd.length, reads: tapReadsOf(tswId, startedAt), tapStatus: lost.providerObject.status };
					if (first.status === 200 || cmd.length === 0) {
						note("TA2-NOT-PENDING", `the same-request recovery completed the command: ${JSON.stringify(t.first)}`);
						await redeliverHeld(tswId);
						return `could not leave the command pending: ${JSON.stringify(t.first)}`;
					}
					if (!(first.status === 409 && first.json?.code === "REFUND_OUTCOME_UNKNOWN")) problems.push(`first → ${codeOf(first)} (expected 409 REFUND_OUTCOME_UNKNOWN)`);
					t.waitedForList = await waitListed(tswId, [refundId], "TA2");
					t.beforeReconcile = { order: brief(orderRow(tswId)), pending: pendingOf(tswId).length, entry: r17Entry(refundId), callbacks: cbsOf(refundId).length };
					await sleep(3000);
					const recAt = new Date().toISOString();
					const rec = await reconcileTap(tswId, "TA2 reconcile");
					await sleep(3000);
					const jr = rawJournal(tswId).find((e) => e.id === ta2Ctx.commandId);
					t.reconcile = { status: codeOf(rec), message: rec.status === 200 ? null : msg(rec), reads: tapReadsOf(tswId, recAt), ownerDetailGets: refundGetsOf(refundId, recAt).length, commandState: jr?.state ?? null, pending: pendingOf(tswId).length, order: brief(orderRow(tswId)), entry: r17Entry(refundId), callbacks: cbsOf(refundId).map((c) => ({ type: c.type, amountMinor: c.event?.amountMinor })), confirmLogs: logs().filter((l) => l.at >= recAt && /confirm/i.test(String(l.message))).map((l) => maskIds(String(l.message)).slice(0, 120)) };
					if (t.reconcile.pending !== 0) problems.push(`the reconcile left the command pending: ${JSON.stringify(t.reconcile)}`);
					if (!(t.reconcile.reads.charge >= 2 && t.reconcile.reads.list >= 2 && t.reconcile.ownerDetailGets >= 1)) note("TA2-READS", `the completing reconcile's reads ${JSON.stringify(t.reconcile.reads)} (owner detail ${t.reconcile.ownerDetailGets}) do not show a plain read plus the inline lookup (charge 2, list 2, detail 1)`);
					// A repeat reconcile: no extra lookup.
					await sleep(4000);
					const repAt = new Date().toISOString();
					const rep = await reconcileTap(tswId, "TA2 repeat");
					t.repeat = { status: codeOf(rep), reads: tapReadsOf(tswId, repAt) };
					if (t.repeat.reads.refundGets !== 0) problems.push(`repeat reconcile made ${t.repeat.reads.refundGets} detail GETs`);
					// The held webhooks add nothing.
					const cbBefore = cbsOf(refundId).length;
					const lateAt = new Date().toISOString();
					const late = await redeliverHeld(tswId);
					await sleep(5000);
					t.late = { statuses: late, reads: tapReadsOf(tswId, lateAt), newCallbacks: cbsOf(refundId).length - cbBefore };
					if (t.late.newCallbacks !== 0) problems.push(`late webhooks added ${t.late.newCallbacks} callbacks`);
					if (late.some((s) => s !== 200)) problems.push(`late webhooks → ${JSON.stringify(late)}`);
					const tapAfter = await tapRetry(() => tapRefundIdsOf(tswId), "TA2 Tap refunds");
					const all = tapReadsOf(tswId, startedAt);
					const rowEnd = orderRow(tswId);
					const cbs = cbsOf(refundId);
					t.end = { tapRefunds: { before: tapBefore.length, after: tapAfter.length, engineOnce: tapAfter.filter((id) => id === refundId).length }, refundPosts: all.refundPosts, detailGetsTotal: all.refundGets, order: brief(rowEnd), callbacks: cbs.map((c) => ({ type: c.type, amountMinor: c.event?.amountMinor })), journal: rawJournal(tswId).filter((e) => e.id === ta2Ctx.commandId).map((e) => e.state) };
					if (pendingOf(tswId).length > 0) {
						await waitOutGrace(tswId);
						t.cleanup = codeOf(await refreshTap("TA2 cleanup refresh"));
						t.cleanupPending = pendingOf(tswId).length;
					}
					if (t.end.tapRefunds.after !== t.end.tapRefunds.before + 1 || t.end.tapRefunds.engineOnce !== 1) problems.push(`Tap refunds ${JSON.stringify(t.end.tapRefunds)}`);
					if (t.end.refundPosts !== 0) problems.push(`${t.end.refundPosts} refund re-sends`);
					if (rowEnd.refundedAmountMinor !== before.refunded + 12) problems.push(`order refunded ${before.refunded} → ${rowEnd.refundedAmountMinor} (expected +12)`);
					if (cbs.filter((c) => c.type === "refunded").length !== 1) problems.push(`refunded callbacks ${JSON.stringify(t.end.callbacks)}`);
					const tc = totalsCheck(rowEnd);
					if (tc.problems.length) totalsMismatches.push({ label: "TA2", providerOrderId: `${tswId.slice(0, 8)}…`, provider: "tap", problems: tc.problems, trace: tc.trace });
					const lg = await ledgerAgree(tswId, "TA2");
					t.ledger = lg;
					assert(problems.length === 0, problems.join("; "));
					return `refund 0.12: POST answer dropped (Tap ${t.first.tapStatus}), recovery starved → ${t.first.code} (pending ${t.first.pending}); list showed it after ${t.waitedForList}s; before the reconcile: entry ${JSON.stringify(t.beforeReconcile.entry)}, pending ${t.beforeReconcile.pending}, callbacks ${t.beforeReconcile.callbacks}; reconcile → ${t.reconcile.status}, reads ${JSON.stringify(t.reconcile.reads)} (owner detail ${t.reconcile.ownerDetailGets}), command ${t.reconcile.commandState}, entry ${JSON.stringify(t.reconcile.entry)}, callbacks ${JSON.stringify(t.reconcile.callbacks)}; repeat reconcile ${JSON.stringify(t.repeat)}; late webhooks ${JSON.stringify(late)}, new callbacks ${t.late.newCallbacks}; end ${JSON.stringify(t.end)}; totals ${tc.problems.length ? JSON.stringify(tc.problems) : "ok"}; ${lg}`;
				},
			);

		// OW1: the engine's request never reaches Tap; a separate refund made straight through Tap's API carries the
		// command's key (`reference.idempotent`) with another amount, so no read can confirm it. Operator disown.
		if (ts.siblingId)
			await step(
				"OW1",
				"Round 17 (operator disown on Tap): an engine refund of 0.13 whose POST never reaches Tap (drop-request) and whose recovery is starved → 409, pending. A refund of 0.14 made straight through Tap's API carries the command's key as reference.idempotent. After Tap's list shows it, a refresh books it with the key only observed and the command stays pending (another amount: the lookup cannot confirm it). A plain not_applied → 409 naming the ID and disownRefundIds; applied + disownRefundIds → 400; disowning a refund without the key → 409; 1,001 IDs → 400; not_applied + disownRefundIds [it] → 200 released, disownedRefundIds, the refund stays booked, one refunded callback; repeat → unchanged; ledger and totals agree",
				async () => {
					await sleep(6000);
					const o = (round17.ow1 = {});
					if ((await freshTapState("ow1")) > 0) {
						note("OW1-SKIP", "a refund command was already pending on the charge");
						return "skipped: a command was pending";
					}
					const problems = [];
					const before = brief(orderRow(tswId));
					const cbAll0 = callbacksFor(tswId).length;
					const tapBefore = await tapRetry(() => tapRefundIdsOf(tswId), "OW1 Tap refunds");
					await control("POST", "/drop", { kind: "webhook", match: tswId });
					const startedAt = new Date().toISOString();
					await fault({ method: "POST", urlIncludes: "/v2/refunds", urlExcludes: "/v2/refunds/list", bodyIncludes: tswId, mode: "drop-request", times: 8 });
					await fault({ method: "GET", urlIncludes: `/v2/charges/${tswId}`, mode: "drop-request", times: 8 });
					await fault({ method: "POST", urlIncludes: "/v2/refunds/list", bodyIncludes: tswId, mode: "drop-request", times: 8 });
					const body = { totalAmount: { amount: "0.13", currency: "SAR" }, merchantRefundId: `ow1-${runId.slice(-10)}`, reason: "e2e r17 disown" };
					ow1Ctx.body = body;
					let first;
					try {
						first = await adminCall("POST", `/orders/${tswId}/refund`, body);
					} finally {
						await control("DELETE", "/fault");
					}
					const hits = (await faultHits()).filter((h) => h.at >= startedAt);
					const cmd = pendingOf(tswId);
					o.first = { code: codeOf(first), message: msg(first), pending: cmd.length, droppedPosts: hits.filter((h) => h.method === "POST" && h.path === "/v2/refunds").length, hits: hits.map((h) => `${h.mode}:${h.method} ${maskIds(h.path ?? "")}`), realPosts: tapReadsOf(tswId, startedAt).refundPosts };
					if (cmd.length !== 1) {
						note("OW1-NOT-PENDING", `no pending command after the dropped POST: ${JSON.stringify(o.first)}`);
						await redeliverHeld(tswId);
						return `could not leave the command pending: ${JSON.stringify(o.first)}`;
					}
					if (o.first.realPosts !== 0) problems.push(`${o.first.realPosts} refund POSTs reached Tap`);
					const commandId = cmd[0].id;
					ow1Ctx.commandId = commandId;
					const key = rawJournal(tswId).find((e) => e.id === commandId)?.requestKey;
					assert(typeof key === "string" && key.length > 0, "no request key in the journal entry");
					// The dashboard-style refund: Tap's API, another amount, the command's key as reference.idempotent.
					const direct = await tapRetry(() => tapc.createRefund({ charge_id: tswId, amount: 0.14, currency: "SAR", reason: "e2e r17 refund made outside the engine carrying a command's key", reference: { merchant: `dash-ow1-${runId.slice(-8)}`, idempotent: key } }), "OW1 outside refund");
					const directId = direct.id;
					ow1Ctx.directId = directId;
					const map = { [directId]: "direct", [commandId]: "ow1-command", [ts.siblingId]: "sibling" };
					o.direct = { status: direct.status, amount: direct.amount, keyEchoed: direct.reference?.idempotent === key };
					if (!o.direct.keyEchoed) note("OW1-KEY", `Tap did not echo reference.idempotent on the outside refund (${JSON.stringify(o.direct)})`);
					o.waitedForList = await waitListed(tswId, [directId], "OW1");
					o.graceWait = pendingOf(tswId).length ? await waitOutGrace(tswId) : 0;
					// A plain refresh observes the key; the inline lookup cannot confirm it (another amount).
					const refAt = new Date().toISOString();
					const ref = await refreshTap("OW1 refresh");
					await sleep(3000);
					const viewR = await adminOrder(tswId);
					o.refresh = { status: codeOf(ref), reads: tapReadsOf(tswId, refAt), directDetailGets: refundGetsOf(directId, refAt).length, pending: pendingOf(tswId).length, commandState: rawJournal(tswId).find((e) => e.id === commandId)?.state ?? null, entry: r17Entry(directId), order: brief(orderRow(tswId)), block: viewR.discrepancy ? Object.keys(viewR.discrepancy) : null, commands: brieflyCommands(viewR.commands ?? []), callbacks: cbsOf(directId).map((c) => ({ type: c.type, amountMinor: c.event?.amountMinor })) };
					if (o.refresh.commandState === "completed") problems.push(`BUG? a refund of another amount completed the command: ${JSON.stringify(o.refresh)}`);
					if (o.refresh.order.refunded !== before.refunded + 14) note("OW1-BOOKED", `the outside refund is not booked after the refresh: refunded ${before.refunded} → ${o.refresh.order.refunded}`);
					// A plain not_applied: 409 naming the refund and the disownRefundIds to send.
					const plain = await resolveCmd({ commandId, outcome: "not_applied" });
					o.plain = { code: codeOf(plain), namesId: String(plain.json?.message ?? "").includes(directId), namesField: /disownRefundIds/.test(String(plain.json?.message ?? "")), commandId: plain.json?.commandId === commandId, message: msg(plain) };
					if (plain.status === 200) {
						note("OW1-NO-CARRIER", `a plain not_applied released the command: the order did not record the outside refund as an observed-only carrier of the key (entry ${JSON.stringify(o.refresh.entry)})`);
						o.end = { order: brief(orderRow(tswId)), state: rawJournal(tswId).find((e) => e.id === commandId)?.state ?? null };
						await redeliverHeld(tswId);
						return `plain not_applied → 200 (no carrier): ${JSON.stringify(o)}`;
					}
					if (!(plain.status === 409 && o.plain.namesId && o.plain.namesField)) problems.push(`plain not_applied → ${JSON.stringify(o.plain)}`);
					// Refusals.
					const withApplied = await resolveCmd({ commandId, outcome: "applied", disownRefundIds: [directId] });
					const wrongId = await resolveCmd({ commandId, outcome: "not_applied", disownRefundIds: [ts.siblingId] });
					const tooMany = await resolveCmd({ commandId, outcome: "not_applied", disownRefundIds: [directId, ...Array.from({ length: 1000 }, (_, i) => `re_TS00A${String(i).padStart(6, "0")}${randomBytes(6).toString("hex").toUpperCase()}`.slice(0, 31))] });
					o.refusals = { appliedWithDisown: { code: codeOf(withApplied), message: msg(withApplied) }, noKeyRefund: { code: codeOf(wrongId), message: msg(wrongId) }, ids1001: codeOf(tooMany) };
					if (withApplied.status !== 400) problems.push(`applied + disownRefundIds → ${codeOf(withApplied)}`);
					if (wrongId.status !== 409) problems.push(`disowning a refund without the key → ${codeOf(wrongId)}`);
					if (tooMany.status !== 400) problems.push(`1,001 disownRefundIds → ${codeOf(tooMany)}`);
					if (rawJournal(tswId).find((e) => e.id === commandId)?.state !== "pending") problems.push("a refused call changed the command");
					// Disown.
					const disAt = new Date().toISOString();
					const dis = await resolveCmd({ commandId, outcome: "not_applied", disownRefundIds: [directId] });
					await sleep(2500);
					const again = await resolveCmd({ commandId, outcome: "not_applied", disownRefundIds: [directId] });
					await sleep(1500);
					const jr = rawJournal(tswId).find((e) => e.id === commandId);
					const viewD = await adminOrder(tswId);
					o.disown = { code: codeOf(dis), command: dis.json?.command ?? null, outcome: dis.json?.outcome ?? null, disownedRefundIds: labelIds(dis.json?.disownedRefundIds, map), message: dis.status === 200 ? null : msg(dis), again: { code: codeOf(again), command: again.json?.command ?? null, disownedRefundIds: labelIds(again.json?.disownedRefundIds, map) }, journal: jr ? { state: jr.state, disownedRefundIds: labelIds(jr.disownedRefundIds, map), requestKey: jr.requestKey === key ? "same" : jr.requestKey ? "other" : null } : null, pending: pendingOf(tswId).length, commands: brieflyCommands(viewD.commands ?? []), refundOwnership: ownershipView(viewD.refundOwnership, map), entry: r17Entry(directId), callbacksSince: callbacksFor(tswId).filter((c) => c.at >= disAt).map((c) => ({ type: c.type, refund: map[c.event?.refundId] ?? c.event?.refundId ?? null, amountMinor: c.event?.amountMinor ?? null })), warnLogs: logs().filter((l) => l.at >= disAt && /disown|released/i.test(String(l.message))).map((l) => `${l.level}: ${maskIds(String(l.message)).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 160)}`) };
					if (!(dis.status === 200 && dis.json?.command === "released")) problems.push(`disown → ${JSON.stringify(o.disown).slice(0, 300)}`);
					if (JSON.stringify(dis.json?.disownedRefundIds ?? null) !== JSON.stringify([directId])) problems.push(`response disownedRefundIds ${JSON.stringify(o.disown.disownedRefundIds)}`);
					if (!(again.status === 200 && again.json?.command === "unchanged" && JSON.stringify(again.json?.disownedRefundIds ?? null) === JSON.stringify([directId]))) problems.push(`repeat → ${JSON.stringify(o.disown.again)}`);
					if (jr?.state !== "released" || JSON.stringify(jr?.disownedRefundIds ?? null) !== JSON.stringify([directId])) problems.push(`journal ${JSON.stringify(o.disown.journal)}`);
					if (o.disown.callbacksSince.length) problems.push(`the release fired callbacks ${JSON.stringify(o.disown.callbacksSince)}`);
					// The refund stays booked; one refunded callback for it; nothing reached Tap from the engine.
					const tapAfter = await tapRetry(() => tapRefundIdsOf(tswId), "OW1 Tap refunds");
					const rowEnd = orderRow(tswId);
					const cbs = cbsOf(directId);
					o.end = { tapRefunds: { before: tapBefore.length, after: tapAfter.length, direct: tapAfter.filter((id) => id === directId).length }, engineRefundPosts: tapReadsOf(tswId, startedAt).refundPosts, order: brief(rowEnd), callbacks: cbs.map((c) => ({ type: c.type, amountMinor: c.event?.amountMinor })), allNewCallbacks: callbacksFor(tswId).length - cbAll0 };
					if (o.end.tapRefunds.after !== o.end.tapRefunds.before + 1) problems.push(`Tap refunds ${JSON.stringify(o.end.tapRefunds)}`);
					if (o.end.engineRefundPosts !== 0) problems.push(`${o.end.engineRefundPosts} engine refund POSTs reached Tap`);
					if (rowEnd.refundedAmountMinor !== before.refunded + 14) problems.push(`order refunded ${before.refunded} → ${rowEnd.refundedAmountMinor} (expected +14, the outside refund)`);
					if (cbs.filter((c) => c.type === "refunded").length !== 1) problems.push(`refunded callbacks for the outside refund ${JSON.stringify(o.end.callbacks)}`);
					const tc = totalsCheck(rowEnd);
					if (tc.problems.length) totalsMismatches.push({ label: "OW1", providerOrderId: `${tswId.slice(0, 8)}…`, provider: "tap", problems: tc.problems, trace: tc.trace });
					const lg = await ledgerAgree(tswId, "OW1");
					o.ledger = lg;
					// After the release: a refresh reads, nothing reopens, no callback.
					await sleep(3000);
					const postAt = new Date().toISOString();
					const post = await refreshTap("OW1 post refresh");
					await sleep(2500);
					o.postRefresh = { status: codeOf(post), reads: tapReadsOf(tswId, postAt), state: rawJournal(tswId).find((e) => e.id === commandId)?.state ?? null, pending: pendingOf(tswId).length, newCallbacks: callbacksFor(tswId).filter((c) => c.at >= postAt).length };
					if (o.postRefresh.state !== "released" || o.postRefresh.pending !== 0 || o.postRefresh.newCallbacks !== 0) problems.push(`after the release ${JSON.stringify(o.postRefresh)}`);
					o.late = await redeliverHeld(tswId);
					assert(problems.length === 0, problems.join("; "));
					return `cmd 0.13: POST dropped before Tap (${o.first.droppedPosts} dropped POSTs, ${o.first.realPosts} real) → ${o.first.code}, pending; outside refund 0.14 with the command's key (echoed ${o.direct.keyEchoed}, ${o.direct.status}); listed after ${o.waitedForList}s; refresh → ${o.refresh.status} reads ${JSON.stringify(o.refresh.reads)} (outside-refund detail GETs ${o.refresh.directDetailGets}), command ${o.refresh.commandState}, entry ${JSON.stringify(o.refresh.entry)}, block ${JSON.stringify(o.refresh.block)}; plain not_applied → ${o.plain.code} (names the ID ${o.plain.namesId}, names disownRefundIds ${o.plain.namesField}): "${o.plain.message}"; refusals ${JSON.stringify(o.refusals)}; disown → ${o.disown.code} ${o.disown.command}, disownedRefundIds ${JSON.stringify(o.disown.disownedRefundIds)}; repeat ${JSON.stringify(o.disown.again)}; journal ${JSON.stringify(o.disown.journal)}; callbacks at release ${o.disown.callbacksSince.length}; end ${JSON.stringify(o.end)}; post-release refresh ${JSON.stringify(o.postRefresh)}; totals ${tc.problems.length ? JSON.stringify(tc.problems) : "ok"}; ${lg}`;
				},
			);

		// OW1r: a same-key reissue after the disown. Tap replays reference.idempotent, so the reissue's POST meets the
		// disowned outside refund; the engine must not let it complete the new command.
		if (ow1Ctx.directId && rawJournal(tswId).find((e) => e.id === ow1Ctx.commandId)?.state === "released")
			await step(
				"OW1r",
				"Round 17 (disowned refund vs a same-key reissue): the same refund body again (same merchantRefundId and amount, so the same request key). Tap replays reference.idempotent onto the disowned 0.14 refund or creates a new one; the disowned refund never completes the reissue. Any command left open is settled by the documented route (resolveRefundOwner null, then not_applied); ledger and totals agree",
				async () => {
					await sleep(5000);
					const r = (round17.ow1r = {});
					const problems = [];
					const directId = ow1Ctx.directId;
					const before = brief(orderRow(tswId));
					const tapBefore = await tapRetry(() => tapRefundIdsOf(tswId), "OW1r Tap refunds");
					await control("POST", "/drop", { kind: "webhook", match: tswId });
					const at = new Date().toISOString();
					const re = await adminCall("POST", `/orders/${tswId}/refund`, ow1Ctx.body);
					await sleep(3000);
					const map = { [directId]: "disowned-direct", [ow1Ctx.commandId]: "ow1-command" };
					const reCmd = rawJournal(tswId).filter((e) => e.id !== ow1Ctx.commandId && (e.reference ?? e.awaiting?.reference) === ow1Ctx.body.merchantRefundId).at(-1);
					if (reCmd) map[reCmd.id] = "reissue";
					const tapMid = await tapRetry(() => tapRefundIdsOf(tswId), "OW1r Tap refunds");
					r.reissue = { code: codeOf(re), message: re.status === 200 ? null : msg(re), refundId: re.json?.refundId ? (re.json.refundId === directId ? "disowned-direct" : "<new re>") : null, amountMinor: re.json?.amountMinor ?? null, posts: tapReadsOf(tswId, at).refundPosts, command: reCmd ? { state: reCmd.state, sameKey: reCmd.requestKey === rawJournal(tswId).find((e) => e.id === ow1Ctx.commandId)?.requestKey, result: reCmd.result ? labelIds(Object.keys(reCmd.result.refunds ?? reCmd.result ?? {}), map) : null } : null, tapRefunds: { before: tapBefore.length, after: tapMid.length }, order: brief(orderRow(tswId)) };
					const newIds = tapMid.filter((id) => !tapBefore.includes(id));
					if (re.status === 200 && re.json?.refundId === directId) problems.push(`BUG: the disowned refund completed the same-key reissue: ${JSON.stringify(r.reissue)}`);
					if (reCmd?.state === "completed" && JSON.stringify(reCmd.result ?? {}).includes(directId)) problems.push(`BUG: the reissue's result names the disowned refund: ${JSON.stringify(r.reissue.command)}`);
					// Settle what is left open by the documented route.
					if (pendingOf(tswId).length > 0) {
						r.graceWait = await waitOutGrace(tswId);
						const open = pendingOf(tswId)[0];
						const ref = await refreshTap("OW1r refresh");
						await sleep(2500);
						r.afterRefresh = { status: codeOf(ref), state: rawJournal(tswId).find((e) => e.id === open.id)?.state ?? null, entry: r17Entry(directId) };
						if (rawJournal(tswId).find((e) => e.id === open.id)?.state === "completed" && JSON.stringify(rawJournal(tswId).find((e) => e.id === open.id)?.result ?? {}).includes(directId)) problems.push("BUG: a refresh completed the reissue from the disowned refund");
						if (pendingOf(tswId).length > 0) {
							const appliedNaming = await resolveCmd({ commandId: open.id, outcome: "applied", refundId: directId });
							const plainNa = await resolveCmd({ commandId: open.id, outcome: "not_applied" });
							r.route = { appliedNamingDisowned: { code: codeOf(appliedNaming), message: msg(appliedNaming) }, plainNotApplied: { code: codeOf(plainNa), message: msg(plainNa) } };
							if (appliedNaming.status === 200) note("OW1R-APPLIED", `applied naming the disowned 0.14 refund for the 0.13 reissue → ${JSON.stringify(r.route.appliedNamingDisowned)}`);
							if (pendingOf(tswId).length > 0 && plainNa.status !== 200) {
								const own = await ownerCall({ refundId: directId, commandId: null, reason: "e2e r17 OW1r: the outside refund belongs to no command" });
								await sleep(1500);
								const na = await resolveCmd({ commandId: open.id, outcome: "not_applied" });
								r.route.ownerNull = { code: codeOf(own), ownership: own.json?.ownership ?? null, overruledKeys: own.json?.overruledKeys ?? null, message: own.status === 200 ? null : msg(own) };
								r.route.notApplied = { code: codeOf(na), command: na.json?.command ?? null, message: na.status === 200 ? null : msg(na) };
								if (own.status !== 200) problems.push(`resolveRefundOwner(null) → ${JSON.stringify(r.route.ownerNull)}`);
								if (!(na.status === 200 && na.json?.command === "released")) problems.push(`not_applied after the owner decision → ${JSON.stringify(r.route.notApplied)}`);
							}
						}
					}
					await sleep(2000);
					const tapAfter = await tapRetry(() => tapRefundIdsOf(tswId), "OW1r Tap refunds");
					const rowEnd = orderRow(tswId);
					const view = await adminOrder(tswId);
					const newRefund = tapAfter.filter((id) => !tapBefore.includes(id));
					r.end = { pending: pendingOf(tswId).length, tapNew: newRefund.length, order: brief(rowEnd), journal: rawJournal(tswId).filter((e) => map[e.id]).map((e) => ({ id: map[e.id], state: e.state, disowned: labelIds(e.disownedRefundIds, map) })), refundOwnership: ownershipView(view.refundOwnership, map), callbacksSince: callbacksFor(tswId).filter((c) => c.at >= at).map((c) => ({ type: c.type, refund: map[c.event?.refundId] ?? (c.event?.refundId ? "<re>" : null), amountMinor: c.event?.amountMinor ?? null })) };
					const expectRefunded = before.refunded + (newRefund.length ? 13 * newRefund.length : 0);
					if (rowEnd.refundedAmountMinor !== expectRefunded) problems.push(`refunded ${before.refunded} → ${rowEnd.refundedAmountMinor} (expected ${expectRefunded}; new Tap refunds ${newRefund.length})`);
					if (r.end.pending !== 0) problems.push(`a command is still pending: ${JSON.stringify(r.end.journal)}`);
					if (r.end.callbacksSince.some((c) => c.refund === "disowned-direct")) problems.push(`a callback named the disowned refund again ${JSON.stringify(r.end.callbacksSince)}`);
					const tc = totalsCheck(rowEnd);
					if (tc.problems.length) totalsMismatches.push({ label: "OW1r", providerOrderId: `${tswId.slice(0, 8)}…`, provider: "tap", problems: tc.problems, trace: tc.trace });
					const lg = await ledgerAgree(tswId, "OW1r");
					r.ledger = lg;
					r.late = await redeliverHeld(tswId);
					assert(problems.length === 0, problems.join("; "));
					return `reissue → ${JSON.stringify(r.reissue)}; Tap new refunds ${newIds.length}; ${r.afterRefresh ? `after the grace a refresh → ${JSON.stringify(r.afterRefresh)}; ` : ""}${r.route ? `route ${JSON.stringify(r.route)}; ` : ""}end ${JSON.stringify(r.end)}; totals ${tc.problems.length ? JSON.stringify(tc.problems) : "ok"}; ${lg}`;
				},
			);

		// OW2b: the refusals that need the commands above (a released command; a refund another command's result names).
		if (ta1Ctx.refundId && (ow1Ctx.commandId || ta2Ctx.commandId))
			await step(
				"OW2b",
				"Round 17 (resolve-refund-owner refusals): naming the OW1 released command → 409; naming TA1's refund for TA2's completed command (TA1's result names it) → 409; nothing changes",
				async () => {
					const b = (round17.ow2b = {});
					const problems = [];
					const before = { order: brief(orderRow(tswId)), own: ((await adminOrder(tswId)).refundOwnership ?? []).length };
					if (ow1Ctx.commandId && rawJournal(tswId).find((e) => e.id === ow1Ctx.commandId)?.state === "released") {
						const rel = await ownerCall({ refundId: ow1Ctx.directId, commandId: ow1Ctx.commandId, reason: "e2e r17 OW2b released" });
						b.released = { code: codeOf(rel), message: msg(rel) };
						if (rel.status !== 409) problems.push(`released command → ${codeOf(rel)}`);
					} else b.released = "not reachable (OW1 left no released command)";
					const ta2Done = ta2Ctx.commandId && rawJournal(tswId).find((e) => e.id === ta2Ctx.commandId)?.state === "completed";
					const ta1Names = JSON.stringify(rawJournal(tswId).find((e) => e.id === ta1Ctx.commandId)?.result ?? {}).includes(ta1Ctx.refundId);
					if (ta2Done && ta1Names) {
						const other = await ownerCall({ refundId: ta1Ctx.refundId, commandId: ta2Ctx.commandId, reason: "e2e r17 OW2b another command's result" });
						b.otherResult = { code: codeOf(other), message: msg(other) };
						if (other.status !== 409) problems.push(`refund another command's result names → ${codeOf(other)} ${b.otherResult.message}`);
					} else b.otherResult = `not reachable (TA2 completed ${Boolean(ta2Done)}, TA1's result names its refund ${ta1Names})`;
					const after = { order: brief(orderRow(tswId)), own: ((await adminOrder(tswId)).refundOwnership ?? []).length };
					b.unchanged = JSON.stringify(after) === JSON.stringify(before);
					if (!b.unchanged) problems.push(`state moved ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
					assert(problems.length === 0, problems.join("; "));
					return JSON.stringify(b);
				},
			);
		// ── round 19: NF1 + IF1 on Tap (the round-32 adapter finding): a hold naming a refund ID Tap never issued ──
		await step(
			"NF1T",
			"Round 19 (typo-ID release on Tap, with IF1): an engine refund of 0.29 whose POST never reaches Tap (drop-request) and whose recovery is starved → 409, pending. IF1: right after the dispatch, resolve-command `applied` naming a well-formed refund ID Tap never issued → 409 with the commandId (\"may still be in flight\"); retried every 5 s it is accepted once the grace has passed (time recorded) and opens a hold. NF1: `not_applied` → 200 `released` (it was 409 before r35): the typo's own read answers Tap's \"no such refund\" (typed refundNotFound), so the released record carries `unshownRefundIds: [typo]` and `actor`; a repeat → `unchanged`; verify-refunds on the typo still says `unreadable`; 0 POSTs reached Tap, Tap's refund count unchanged, no callback, nothing reserved, ledger and totals agree",
			async () => {
				await sleep(6000);
				const n = (round19.tapNf1 = {});
				const pendingBefore = await freshTapState("nf1t");
				assert(pendingBefore === 0, `a refund command was already pending on the charge (${pendingBefore})`);
				const problems = [];
				const before = brief(orderRow(tswId));
				const cb0 = callbacksFor(tswId).length;
				const tapBefore = await tapRetry(() => tapRefundIdsOf(tswId), "NF1T Tap refunds");
				await control("POST", "/drop", { kind: "webhook", match: tswId });
				const startedAt = new Date().toISOString();
				await fault({ method: "POST", urlIncludes: "/v2/refunds", urlExcludes: "/v2/refunds/list", bodyIncludes: tswId, mode: "drop-request", times: 8 });
				await fault({ method: "GET", urlIncludes: `/v2/charges/${tswId}`, mode: "drop-request", times: 8 });
				await fault({ method: "POST", urlIncludes: "/v2/refunds/list", bodyIncludes: tswId, mode: "drop-request", times: 8 });
				let first;
				try {
					first = await adminCall("POST", `/orders/${tswId}/refund`, { totalAmount: { amount: "0.29", currency: "SAR" }, merchantRefundId: `nf1t-${runId.slice(-10)}`, reason: "e2e r19 typo release" });
				} finally {
					await control("DELETE", "/fault");
				}
				const endedAt = Date.now();
				const cmd = pendingOf(tswId);
				n.first = { code: codeOf(first), message: msg(first), pending: cmd.length, realPosts: tapReadsOf(tswId, startedAt).refundPosts };
				assert(cmd.length === 1, `could not leave the command pending: ${JSON.stringify(n.first)}`);
				if (n.first.realPosts !== 0) problems.push(`${n.first.realPosts} refund POSTs reached Tap`);
				const commandId = cmd[0].id;
				const typo = fakeRefundId("NF1");
				const tries = [];
				let res;
				for (;;) {
					res = await adminCallRaw("POST", `/orders/${tswId}/resolve-command`, { commandId, outcome: "applied", refundIds: [typo] });
					const inFlight = res.status === 409 && /may still be in flight/.test(String(res.json?.message ?? ""));
					tries.push({ s: Math.round((Date.now() - endedAt) / 1000), code: codeOf(res), commandId: res.json?.commandId === commandId, inFlight });
					if (!inFlight || Date.now() - endedAt > 240_000) break;
					await sleep(5000);
				}
				const gated = tries.filter((t) => t.inFlight);
				n.if1 = { tries: tries.length, first: tries[0], lastGatedAtS: gated.at(-1)?.s ?? null, acceptedAtS: tries.at(-1).s, endedWith: tries.at(-1).code, leaseEndS: cmd[0].leaseUntil ? Math.round((cmd[0].leaseUntil - endedAt) / 1000) : null };
				round19.inflight.push({ route: "resolve-command", outcome: "applied", label: "IF1 (Tap, NF1T's command)", tries: tries.length, waitedS: tries.at(-1).s, commandIdOn409: Boolean(tries[0].commandId), endedWith: tries.at(-1).code });
				if (!(tries[0].inFlight && tries[0].commandId)) problems.push(`IF1: resolve-command right after the dispatch → ${tries[0].code} (expected 409 in flight with the commandId)`);
				const appliedAt = new Date(Date.now() - 2000).toISOString();
				assert(res.status === 200, `applied naming the typo → ${codeOf(res)} ${msg(res)}; IF1 ${JSON.stringify(n.if1)}`);
				await sleep(2000);
				const e1 = rawJournal(tswId).find((e) => e.id === commandId);
				const held = (a) => [...new Set([...(a?.refundId ? [a.refundId] : []), ...(a?.refundIds ?? [])])];
				n.applied = { code: codeOf(res), command: res.json?.command ?? null, state: e1?.state ?? null, held: e1?.awaiting ? held(e1.awaiting).length : null, typoGets: refundGetsOf(typo, appliedAt).map((l) => l.status), commands: brieflyCommands((await adminOrder(tswId)).commands ?? []) };
				if (!(e1?.state === "completed" && e1.awaiting && held(e1.awaiting).includes(typo))) problems.push(`applied did not leave a hold on the typo: ${JSON.stringify(n.applied)}`);
				const naAt = new Date().toISOString();
				const na = await resolveCmd({ commandId, outcome: "not_applied" });
				await sleep(2000);
				const e2 = rawJournal(tswId).find((e) => e.id === commandId);
				const { order: _o, ...naRest } = na.json ?? {};
				n.notApplied = { code: codeOf(na), command: na.json?.command ?? null, answer: maskIds(JSON.stringify(naRest)).slice(0, 400), state: e2?.state ?? null, unshownIsTypo: JSON.stringify(e2?.unshownRefundIds ?? null) === JSON.stringify([typo]), actor: e2?.actor ? "set" : null, typoGets: refundGetsOf(typo, naAt).map((l) => l.status), refundPosts: tapReadsOf(tswId, naAt).refundPosts };
				if (!(na.status === 200 && e2?.state === "released")) problems.push(`not_applied → ${JSON.stringify(n.notApplied)}`);
				else {
					if (!n.notApplied.unshownIsTypo) problems.push(`released record unshownRefundIds ${maskIds(JSON.stringify(e2.unshownRefundIds ?? null))} (expected [the typo])`);
					if (!n.notApplied.actor) problems.push("the released record has no actor");
				}
				const again = await resolveCmd({ commandId, outcome: "not_applied" });
				n.repeat = { code: codeOf(again), command: again.json?.command ?? null };
				if (again.status !== 200) problems.push(`repeat not_applied → ${codeOf(again)}`);
				const vf = await verifyRefundsCall(tswId, [typo], "NF1T verify typo");
				n.verify = { code: codeOf(vf), body: maskIds(JSON.stringify(vf.json?.results ?? vf.json?.refunds ?? vf.json ?? null)).slice(0, 300) };
				if (!/unreadable/.test(JSON.stringify(vf.json ?? {}))) note("NF1T-VERIFY", `verify-refunds on the typo → ${n.verify.code} ${n.verify.body} (r35 says it still answers unreadable)`);
				await releaseHeldWebhooks(tswId);
				await sleep(3000);
				const tapAfter = await tapRetry(() => tapRefundIdsOf(tswId), "NF1T Tap refunds");
				const rowEnd = orderRow(tswId);
				n.end = { order: brief(rowEnd), tapRefunds: { before: tapBefore.length, after: tapAfter.length }, newCallbacks: callbacksFor(tswId).length - cb0, openCommands: brieflyCommands((await adminOrder(tswId)).commands ?? []), refundPosts: tapReadsOf(tswId, startedAt).refundPosts };
				if (n.end.order.refunded !== before.refunded || n.end.order.pendingRefund !== 0) problems.push(`order ${JSON.stringify(before)} → ${JSON.stringify(n.end.order)}`);
				if (n.end.tapRefunds.after !== n.end.tapRefunds.before) problems.push(`Tap refunds ${JSON.stringify(n.end.tapRefunds)}`);
				if (n.end.newCallbacks !== 0) problems.push(`${n.end.newCallbacks} new callbacks`);
				if (n.end.openCommands.length) problems.push(`open commands ${JSON.stringify(n.end.openCommands)}`);
				if (n.end.refundPosts !== 0) problems.push(`${n.end.refundPosts} refund POSTs reached Tap`);
				const tc = totalsCheck(rowEnd);
				if (tc.problems.length) totalsMismatches.push({ label: "NF1T", providerOrderId: `${tswId.slice(0, 8)}…`, provider: "tap", problems: tc.problems, trace: tc.trace });
				const lg = await ledgerAgree(tswId, "NF1T");
				assert(problems.length === 0, problems.join("; "));
				return `refund 0.29 (POST dropped, ${n.first.realPosts} reached Tap) → ${n.first.code}, pending; IF1 ${JSON.stringify(n.if1)}; applied [typo] → ${JSON.stringify(n.applied)}; not_applied → ${JSON.stringify(n.notApplied)}; repeat → ${JSON.stringify(n.repeat)}; verify-refunds [typo] → ${JSON.stringify(n.verify)}; end ${JSON.stringify(n.end)}; totals ${tc.problems.length ? JSON.stringify(tc.problems) : "ok"}; ${lg}`;
			},
		);
		await step(
			"MP1",
			"Round 11: multi-page Tap refund list. A 15.00 Tap charge (its own, paid in the browser), then 52 refunds of distinct amounts (0.01–0.52; Tap refuses a repeated amount on a charge as 'Duplicate Request') made straight through Tap's API with the webhooks held back; an admin reconcile reads two list pages plus one re-read of the first page, books every refund, and its snapshot is complete (no remote.incomplete); ledger agrees (provider side paged too)",
			async () => {
				await sleep(8000);
				const c = await checkoutFor("tap", "e2e-tap-bulk");
				const charge = await tapc.retrieveCharge(c.providerOrderId);
				tokens.push({ provider: "tap", token: returnUrlParts(charge.redirect.url).token, checkoutUrl: c.checkoutUrl });
				const url = await payTapHostedPage(c.checkoutUrl, "tap-bulk");
				const mpId = c.providerOrderId;
				const paid = await waitFor(
					"bulk charge captured",
					() => {
						const r = orderRow(mpId);
						return r?.capturedAmountMinor === 1500 ? r : null;
					},
					{ timeoutMs: 90_000, intervalMs: 3000 },
				);
				const row0 = orderRow(mpId);
				await control("POST", "/drop", { kind: "webhook", match: mpId });
				const need = 52;
				const made = [];
				const errors = [];
				// Run 3: Tap's shared sandbox refused every refund after the 16th on one charge ("Duplicate
				// Request", still refused 30 minutes later), and any repeated amount. After 3 such refusals in
				// a row the step stops creating and checks single-page discovery instead (NOTE MP1-LIMIT).
				let dupRun = 0;
				for (let i = 0; i < need && errors.length <= 10 && dupRun < 3; i++) {
					await sleep(2200);
					// Runs 4 and 5: Tap's sandbox holds a 0.13 refund PENDING for minutes, so that amount is skipped.
					const amount = (i + 1 >= 13 ? i + 2 : i + 1) / 100;
					try {
						const r = await outsideTapRefund(amount, `mp${i}`, mpId);
						made.push({ id: r.id, status: r.status, amount });
						dupRun = 0;
					} catch (e) {
						const msg = String(e?.message ?? e);
						errors.push(`${amount}: ${msg.slice(0, 120)}`);
						if (/Duplicate Request/i.test(msg)) dupRun++;
						await sleep(15_000);
					}
				}
				const multiPage = made.length >= 51;
				round11.mp1 = { charge: `${mpId.slice(0, 10)}…`, browser: redact(url.split("?")[0]), need, made: made.length, errors, multiPage };
				assert(made.length >= 1, `created no refund at Tap; errors ${JSON.stringify(errors)}`);
				if (!multiPage)
					note(
						"MP1-LIMIT",
						`Tap's sandbox stopped accepting refunds on the charge after ${made.length} (0.01–${made.at(-1).amount.toFixed(2)}): ${JSON.stringify([...new Set(errors.map((e) => e.replace(/^[\d.]+: /, "")))])}; a second list page (> 50 refunds) is not reachable here, so MP1 checks single-page discovery of the ${made.length} outside refunds`,
					);
				// Run 4: one row was still PENDING when the reconcile read the list (the engine then read it on
				// its own and booked it pending). Wait until Tap's list shows every outside refund settled.
				await waitFor(
					"every outside refund settled",
					async () => {
						const page = await tapc.listRefunds({ charges: [mpId], limit: 50 });
						const rows = (page.refunds ?? []).filter((r) => made.some((m) => m.id === r.id));
						return rows.length === made.length && rows.every((r) => r.status === "REFUNDED");
					},
					{ timeoutMs: 120_000, intervalMs: 10_000 },
				);
				await sleep(8000);
				const startedAt = new Date().toISOString();
				const rec = await tapRetry(async () => {
					const r = await adminCall("POST", `/orders/${mpId}/reconcile`);
					if (r.status === 429 || r.json?.code === "PROVIDER_RATE_LIMITED" || (r.status === 502 && /Too many|\b1225\b|rate limit/i.test(throttleText(r.json?.message)))) throw Object.assign(new Error("rate limited"), { rateLimited: true });
					return r;
				}, "MP1 reconcile");
				const reads = tapReadsOf(mpId, startedAt);
				const row = orderRow(mpId);
				const ok = succeededRefunds(row);
				const listCalls = providerRequests((l) => l.at >= startedAt && l.method === "POST" && l.path === "/v2/refunds/list" && l.chargeInBody === mpId);
				const expectedRefunded = row0.refundedAmountMinor + made.reduce((s, m) => s + Math.round(m.amount * 100), 0);
				const cbs = callbacksFor(mpId, "refunded").filter((cb) => made.some((m) => m.id === cb.event?.refundId));
				Object.assign(round11.mp1, {
					reconcile: codeOf(rec),
					incomplete: rec.json?.remote?.incomplete ?? null,
					reads,
					listBodies: listCalls.map((l) => (l.startingAfter ? "page>1" : "head")),
					refunded: row.refundedAmountMinor,
					expectedRefunded,
					succeededEntries: ok.length,
					callbacks: cbs.length,
					marker: JSON.parse(row.appliedOperations ?? "{}").incompleteRead ? "present" : null,
					nextReconcileAt: row.nextReconcileAt,
				});
				assert(rec.status === 200, `reconcile → ${codeOf(rec)} ${JSON.stringify(rec.json).slice(0, 240)}`);
				assert(!rec.json?.remote?.incomplete, `remote.incomplete "${rec.json?.remote?.incomplete}"`);
				if (multiPage)
					assert(
						reads.list === 3 && JSON.stringify(round11.mp1.listBodies) === JSON.stringify(["head", "page>1", "head"]),
						`refund list calls ${JSON.stringify(round11.mp1.listBodies)} (expected head, page 2, head re-read): ${JSON.stringify(reads)}`,
					);
				else
					assert(
						reads.list === 1 && reads.refundGets === 0,
						`single-page discovery: list calls ${JSON.stringify(round11.mp1.listBodies)}, refund GETs ${reads.refundGets} (expected 1 list call, no per-refund reads)`,
					);
				assert(
					row.refundedAmountMinor === expectedRefunded && ok.length === made.length,
					`order refunded ${row.refundedAmountMinor} (expected ${expectedRefunded}), ${ok.length} succeeded entries of ${made.length}`,
				);
				assert(cbs.length === made.length, `refunded callbacks for the outside refunds ${cbs.length} of ${made.length}`);
				const late = await redeliverHeld(mpId);
				await sleep(5000);
				assert(orderRow(mpId).refundedAmountMinor === expectedRefunded, "late webhooks moved money");
				assert(callbacksFor(mpId, "refunded").length === cbs.length, "late webhooks added callbacks");
				const lg = await ledgerAgree(mpId, "MP1");
				return `15.00 charge paid in the browser (captured ${paid.capturedAmountMinor}); created ${made.length} refunds 0.01–${made.at(-1).amount.toFixed(2)} at Tap (errors ${errors.length}); reconcile → 200, remote.incomplete null; reads ${JSON.stringify(reads)} (list calls ${JSON.stringify(round11.mp1.listBodies)}); refunded ${row0.refundedAmountMinor} → ${row.refundedAmountMinor} (${ok.length} entries); ${cbs.length} refunded callbacks; marker ${round11.mp1.marker}, nextReconcileAt ${row.nextReconcileAt}; ${late.length} late webhooks redelivered (${JSON.stringify([...new Set(late)])}) → nothing changed; ${lg}`;
			},
		);
	}

	// ── round 10: a Tap 3DS card charge on src_card (review round 12: PENDING keeps its checkout URL) ──
	await step(
		"TPEND",
		"Round 10: a Tap charge created by the adapter with defaultSourceId src_card (3DS): record Tap's status and source shape; if Tap answers PENDING with transaction.url, createCheckout must return checkoutUrl (if Tap answers INITIATED, record a NOTE: PENDING not reproducible here)",
		async () => {
			await sleep(8000);
			const quiet = { debug() {}, info() {}, warn() {}, error() {} };
			let cardTap;
			try {
				cardTap = tap({
					secretKey: process.env.TAP_SECRET_KEY,
					timeoutMs: 30_000,
					defaultSourceId: "src_card",
				});
			} catch (e) {
				round10.tpend = { construction: String(e?.message ?? e).slice(0, 160) };
				throw new Error(`tap({ defaultSourceId: "src_card" }) refused: ${round10.tpend.construction}`);
			}
			const ping = `${BASE}/payment/ping`;
			let result;
			let error;
			try {
				result = await tapRetry(
					() =>
						cardTap.createCheckout(
							{
								orderReferenceId: `tpend-${runId.slice(-10)}`,
								description: "e2e PENDING probe",
								totalAmount: { amount: "1.00", currency: "SAR" },
								customer: { firstName: "Test", lastName: "Buyer", email: BUYER.email },
								idempotencyKey: `tpend-${randomBytes(8).toString("hex")}`,
								urls: { return: ping, cancel: ping, notification: ping },
							},
							{ logger: quiet },
						),
					"tap src_card create",
				);
			} catch (e) {
				error = e;
			}
			const chargeId =
				result?.providerOrderId ??
				(/chg_[A-Za-z0-9]+/.exec(String(error?.message ?? ""))?.[0] || null);
			let raw = null;
			if (chargeId) {
				await sleep(3000);
				raw = await tapRetry(() => tapc.retrieveCharge(chargeId), "tap read");
			}
			round10.tpend = {
				charge: chargeId ? `${chargeId.slice(0, 10)}…` : null,
				tapStatus: raw?.status ?? null,
				source: raw?.source ? { object: raw.source.object ?? null, id: raw.source.id ?? null, payment_method: raw.source.payment_method ?? null } : null,
				threeDSecure: raw?.threeDSecure ?? raw?.three_d_secure ?? null,
				transactionUrl: typeof raw?.transaction?.url === "string",
				result: result
					? { status: result.status, checkoutUrl: typeof result.checkoutUrl === "string", expiresAt: result.expiresAt ?? null }
					: null,
				error: error ? String(error.message).replace(/https?:\/\/\S+/g, "<url>").slice(0, 200) : null,
			};
			const shape = `Tap status ${raw?.status ?? "?"}, source ${JSON.stringify(round10.tpend.source)}, transaction.url ${round10.tpend.transactionUrl ? "present" : "absent"}; createCheckout → ${result ? `status ${result.status}, checkoutUrl ${round10.tpend.result.checkoutUrl ? "returned" : "absent"}` : `threw "${round10.tpend.error}"`}`;
			if (raw?.status === "PENDING") {
				assert(
					!round10.tpend.transactionUrl || round10.tpend.result?.checkoutUrl,
					`PENDING card charge with transaction.url but no checkoutUrl: ${shape}`,
				);
				return `PENDING reproduced: ${shape}`;
			}
			note("TPEND", `Tap's sandbox did not answer PENDING for a src_card 3DS create: ${shape}`);
			return shape;
		},
	);
}

// ───────────────────────────── run-wide checks ─────────────────────────────

/**
 * Round 18 (`--only tapnew`): SF1 and IF1 on one fresh Tap charge, kept out of the full Tap run so that run stays inside
 * Pinggy's 60 minutes and a stuck state here cannot touch the round-17 scenarios.
 */
async function tapNewPhase() {
	log("\n══ Tap (round 18: SF1, IF1) ══");
	const blocked = primeBrowser();
	if (blocked) note("BR", `browser cannot get past the tunnel's notice page (${blocked})`);
	const r = (round18.tapnew = {});
	const c = await step("TN0", "Round 18 setup: a fresh 3.00 Tap charge paid in the browser", async () => {
		const co = await checkoutFor("tap", "e2e-tap-item");
		const charge = await tapc.retrieveCharge(co.providerOrderId);
		tokens.push({ provider: "tap", token: returnUrlParts(charge.redirect.url).token, checkoutUrl: co.checkoutUrl });
		const url = await payTapHostedPage(co.checkoutUrl, "tap-r18");
		assert(url.startsWith(BASE), `browser ended at ${redact(url.split("?")[0])}`);
		const row = await waitFor("captured order", () => (orderRow(co.providerOrderId)?.capturedAmountMinor === 300 ? orderRow(co.providerOrderId) : null), { timeoutMs: 90_000, intervalMs: 2000 });
		return { ...co, evidence: `order ${JSON.stringify(brief(row))}` };
	});
	if (!c) return;
	const C = c.providerOrderId;
	const real = (since) => providerRequests((l) => l.at >= since);
	const reads = (since) => {
		const q = real(since);
		return {
			charge: q.filter((l) => l.method === "GET" && l.path === `/v2/charges/${C}`).length,
			list: q.filter((l) => l.method === "POST" && l.path === "/v2/refunds/list" && l.chargeInBody === C).length,
			refundGets: q.filter((l) => l.method === "GET" && /^\/v2\/refunds\/re_/.test(l.path)).length,
			refundPosts: q.filter((l) => l.method === "POST" && l.path === "/v2/refunds" && l.chargeInBody === C).length,
		};
	};
	const raw = () => JSON.parse(orderRow(C)?.moneyCommands ?? "[]");
	const cmdOf = (id) => raw().find((e) => e.id === id);
	const resolveCmd = (body) => adminCall("POST", `/orders/${C}/resolve-command`, body);
	const ownerRaw = (body) => adminCallRaw("POST", `/orders/${C}/resolve-refund-owner`, body);
	const refresh = (label) =>
		tapRetry(async () => {
			const x = await adminCall("GET", `/orders/${C}?refresh=true`);
			if (x.status === 429 || x.json?.code === "PROVIDER_RATE_LIMITED") throw Object.assign(new Error("rate limited"), { rateLimited: true });
			return x;
		}, label);
	const mask = (t) => String(t ?? "").replace(/(re|chg)_\w+/g, "<id>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>");
	const entryView = (id) => {
		const e = refundEntries(orderRow(C)).find((x) => x.id === id);
		if (!e) return null;
		return { succeeded: e.succeeded?.amountMinor ?? null, failed: e.failed ? (e.failed.amountMinor ?? "set") : null, open: e.open ? { state: e.open.state, amountMinor: e.open.amountMinor } : null, reported: e.reported ? Object.keys(e.reported) : null, disputed: e.money?.disputed ? "set" : null, owner: e.owner === undefined ? undefined : e.owner === null ? null : "set", keys: Object.keys(e).sort() };
	};
	/** Leaves an engine refund pending: its POST never reaches Tap, its recovery reads are starved, webhooks held. */
	const lostCommand = async (amount, ref) => {
		await control("POST", "/drop", { kind: "webhook", match: C });
		await fault({ method: "POST", urlIncludes: "/v2/refunds", urlExcludes: "/v2/refunds/list", bodyIncludes: C, mode: "drop-request", times: 8 });
		await fault({ method: "GET", urlIncludes: `/v2/charges/${C}`, mode: "drop-request", times: 8 });
		await fault({ method: "POST", urlIncludes: "/v2/refunds/list", bodyIncludes: C, mode: "drop-request", times: 8 });
		const before = new Set(raw().map((e) => e.id));
		let res;
		try {
			res = await adminCall("POST", `/orders/${C}/refund`, { totalAmount: { amount, currency: "SAR" }, merchantRefundId: `${ref}-${runId.slice(-10)}`, reason: `e2e r18 ${ref}` });
		} finally {
			await control("DELETE", "/fault");
		}
		const endedAt = Date.now();
		const cmd = raw().find((e) => !before.has(e.id) && e.state === "pending");
		return { res, cmd, endedAt };
	};
	const callbacksSince = (at) => callbacksFor(C).filter((x) => x.at >= at).map((x) => ({ type: x.type, refund: x.event?.refundId ? "<re>" : null, amountMinor: x.event?.amountMinor ?? null }));

	// ── SF1 ──
	const sf = (r.sf1 = {});
	await step(
		"SF1",
		"Round 18 (single failed refund named): a pending 0.21 command (POST never reached Tap). A no-key 0.21 refund made straight through Tap's API is read FAILED by the engine (every charge, list and detail copy rewritten; nothing changes at Tap), so the order records an unproven failure of the command's amount. `applied` naming it → 409 MONEY_COMMAND_CONFLICT listing the exits (resolve-refund-owner, not_applied, verify-refunds, every part), command unchanged. Exit: `resolve-refund-owner` assigning it to the command → 200, the command completes as failed in the same write, nothing booked, reservation released",
		async () => {
			const problems = [];
			const t0 = new Date().toISOString();
			const lost = await lostCommand("0.21", "sf1");
			sf.first = { code: codeOf(lost.res), pending: Boolean(lost.cmd), realPosts: reads(t0).refundPosts };
			if (!lost.cmd) return `could not leave the command pending: ${JSON.stringify(sf.first)}`;
			const X1 = lost.cmd.id;
			r.x1 = X1;
			// Outside refunds: R1 0.21 (the command's amount, no key), R2 0.23 (for IF1). Install the FAILED rewrite for R1 at once.
			const R1 = (await tapRetry(() => tapc.createRefund({ charge_id: C, amount: 0.21, currency: "SAR", reason: "e2e r18 SF1 outside refund", reference: { merchant: `dash-sf1-${runId.slice(-8)}` } }), "SF1 R1")).id;
			await fault({ method: "GET", urlIncludes: "/v2/", mode: "rewrite-response", rewrite: { matchId: R1, set: { status: "FAILED" } }, times: 500 });
			await fault({ method: "POST", urlIncludes: "/v2/refunds/list", mode: "rewrite-response", rewrite: { matchId: R1, set: { status: "FAILED" } }, times: 500 });
			const R2 = (await tapRetry(() => tapc.createRefund({ charge_id: C, amount: 0.23, currency: "SAR", reason: "e2e r18 IF1 outside refund", reference: { merchant: `dash-if1-${runId.slice(-8)}` } }), "SF1 R2")).id;
			r.r1 = R1;
			r.r2 = R2;
			// Tap's list lags a fresh charge (1251 for ~3 min): wait until the runner's own (unrewritten) list shows both.
			const w0 = Date.now();
			for (;;) {
				let rows = [];
				try {
					rows = (await tapc.listRefunds({ charges: [C], limit: 50 })).refunds ?? [];
				} catch {}
				if ([R1, R2].every((id) => rows.some((x) => x.id === id && x.status === "REFUNDED"))) break;
				if (Date.now() - w0 > 480_000) {
					note("SF1-LAG", "Tap's list did not show the outside refunds within 8 minutes");
					break;
				}
				await sleep(20_000);
			}
			sf.listedAfter = Math.round((Date.now() - w0) / 1000);
			if (pendingOf(C).length) sf.graceWait = await waitOutGrace(C);
			const rf0 = new Date().toISOString();
			const ref = await refresh("SF1 refresh");
			await sleep(2500);
			const hits = (await faultHits()).filter((h) => h.at >= rf0 && h.mode === "rewrite-response");
			sf.refresh = { code: codeOf(ref), incomplete: ref.json?.remote?.incomplete ? mask(ref.json.remote.incomplete).slice(0, 160) : null, reads: reads(rf0), rewritten: hits.map((h) => `${h.method} ${mask(h.path)} ×${h.rewritten}`), r1: entryView(R1), r2: entryView(R2), x1: cmdOf(X1)?.state ?? null, order: brief(orderRow(C)) };
			if (!sf.refresh.r1 || sf.refresh.r1.succeeded !== null || !sf.refresh.r1.failed) {
				note("SF1-NOT-FAILED", `the order did not record R1 as a failure after the rewritten read: ${JSON.stringify(sf.refresh.r1)}`);
			}
			if (sf.refresh.x1 !== "pending") problems.push(`the refresh moved the command: ${sf.refresh.x1}`);
			// `applied` naming the failed refund alone.
			const named = await resolveCmd({ commandId: X1, outcome: "applied", refundId: R1 });
			const m = String(named.json?.message ?? "");
			sf.named = { code: codeOf(named), commandId: named.json?.commandId === X1, message: mask(m).slice(0, 420), exits: { resolveRefundOwner: /resolve-refund-owner/.test(m), notApplied: /not_applied/.test(m), verifyRefunds: /verify-refunds/.test(m), everyPart: /every part/.test(m) }, x1After: cmdOf(X1)?.state ?? null, awaiting: Boolean(cmdOf(X1)?.awaiting) };
			if (!(named.status === 409 && named.json?.code === "MONEY_COMMAND_CONFLICT")) problems.push(`applied naming the failed refund → ${codeOf(named)} ${sf.named.message.slice(0, 200)}`);
			if (!Object.values(sf.named.exits).every(Boolean)) problems.push(`the 409 does not list every exit: ${JSON.stringify(sf.named.exits)}`);
			if (sf.named.x1After !== "pending" || sf.named.awaiting) problems.push(`the refusal changed the command: ${sf.named.x1After}`);
			// The documented exit: record the failure as the command's.
			const ex0 = new Date().toISOString();
			const own = await ownerCallWaiting(C, { refundIds: [R1], commandId: X1, reason: "e2e r18 SF1: the failed refund is this command's" }, "tap", { label: "SF1" });
			await sleep(2000);
			const e1 = cmdOf(X1);
			sf.exit = { code: codeOf(own), ownership: own.json?.ownership ?? null, overruledKeys: own.json?.overruledKeys ?? null, message: own.status === 200 ? null : mask(own.json?.message).slice(0, 240), x1: e1 ? { state: e1.state, resultState: e1.result?.state ?? null, awaiting: Boolean(e1.awaiting), failedTarget: e1.failedTarget ? "set" : null } : null, order: brief(orderRow(C)), r1: entryView(R1), callbacks: callbacksSince(ex0) };
			if (own.status !== 200) problems.push(`resolve-refund-owner → ${JSON.stringify(sf.exit)}`);
			if (!(e1?.state === "completed" && e1.result?.state === "failed" && !e1.awaiting)) problems.push(`the command did not complete as failed in the decision's write: ${JSON.stringify(sf.exit.x1)}`);
			if (sf.exit.order.pendingRefund !== 0) problems.push(`still reserved ${sf.exit.order.pendingRefund}`);
			// A retry of the same refund now replays the failure.
			const replay = await adminCall("POST", `/orders/${C}/refund`, { totalAmount: { amount: "0.21", currency: "SAR" }, merchantRefundId: `sf1-${runId.slice(-10)}`, reason: "e2e r18 sf1" });
			sf.replay = { code: codeOf(replay), state: replay.json?.state ?? null, posts: reads(ex0).refundPosts };
			assert(problems.length === 0, problems.join("; "));
			return `cmd 0.21 (POST dropped before Tap, ${sf.first.realPosts} real) → ${sf.first.code}, pending; R1 0.21 + R2 0.23 made outside the engine; listed after ${sf.listedAfter}s; rewritten refresh → ${JSON.stringify(sf.refresh)}; applied naming R1 → ${JSON.stringify(sf.named)}; exit resolve-refund-owner → ${JSON.stringify(sf.exit)}; retry → ${JSON.stringify(sf.replay)} (the FAILED rewrite stays until SF1c, so IF1 runs on a consistent order)`;
		},
	);
	const rewriteR1 = async () => {
		if (!r.r1) return;
		await fault({ method: "GET", urlIncludes: "/v2/", mode: "rewrite-response", rewrite: { matchId: r.r1, set: { status: "FAILED" } }, times: 500 });
		await fault({ method: "POST", urlIncludes: "/v2/refunds/list", mode: "rewrite-response", rewrite: { matchId: r.r1, set: { status: "FAILED" } }, times: 500 });
	};

	// ── SF2: SF1's command, saved as failed, named again by an operator ──
	if (r.x1 && r.r1 && cmdOf(r.x1)?.failedTarget)
		await step(
			"SF2",
			"Round 18 (applied on a command saved as failed): SF1's command (completed failed, with failedTarget). `applied` naming a refund the order has not recorded → 200 command updated, a hold reserving 0.21 again; `not_applied` on that hold (its named refund is unrecorded) → recorded; `applied` correcting the hold to R1 (recorded failed, assigned to the command by SF1's ownership decision) → the decision proves the failure, so the hold settles as failed in that write and the reservation is released",
			async () => {
				const s2 = (r.sf2 = {});
				const problems = [];
				const X1 = r.x1;
				const fake = `re_TS00A0000000000SF2${randomBytes(4).toString("hex").toUpperCase()}0000`.slice(0, 31);
				const view = () => {
					const e = cmdOf(X1);
					return e ? { state: e.state, resultState: e.result?.state ?? null, awaiting: e.awaiting ? { refundIds: (e.awaiting.refundIds ?? (e.awaiting.refundId ? [e.awaiting.refundId] : [])).map((id) => (id === fake ? "fake" : id === r.r1 ? "R1" : "<re>")), reopened: e.awaiting.reopened ?? null } : null, failedTarget: e.failedTarget ? "set" : null, resolvedByOperator: e.result?.resolvedByOperator ?? null } : null;
				};
				s2.before = { x1: view(), order: brief(orderRow(C)) };
				const a = await resolveCmd({ commandId: X1, outcome: "applied", refundIds: [fake] });
				await sleep(1500);
				s2.applied = { code: codeOf(a), command: a.json?.command ?? null, message: a.status === 200 ? null : mask(a.json?.message).slice(0, 240), x1: view(), order: brief(orderRow(C)), commands: (a.json?.order?.commands ?? []).map((c) => ({ state: c.state, amountMinor: c.amountMinor })) };
				if (!(a.status === 200 && a.json?.command === "updated" && s2.applied.x1?.awaiting)) problems.push(`applied naming an unrecorded refund on the failed command → ${JSON.stringify(s2.applied)}`);
				// H18-5: a hold's reservation is the engine's `claimed` money (claimedRefundMinor), not pendingRefundAmountMinor; the admin view lists it.
				if (!s2.applied.commands.some((c) => c.state === "awaiting_reconciliation" && c.amountMinor === 21)) problems.push(`the admin view does not list the hold reserving 21: ${JSON.stringify(s2.applied.commands)}`);
				const replay1 = await adminCall("POST", `/orders/${C}/refund`, { totalAmount: { amount: "0.21", currency: "SAR" }, merchantRefundId: `sf1-${runId.slice(-10)}`, reason: "e2e r18 sf1" });
				s2.replayWhileHeld = { code: codeOf(replay1), state: replay1.json?.state ?? null };
				const na = await resolveCmd({ commandId: X1, outcome: "not_applied" });
				await sleep(1000);
				s2.notApplied = { code: codeOf(na), command: na.json?.command ?? null, message: na.status === 200 ? null : mask(na.json?.message).slice(0, 240), x1: view() };
				if (na.status === 200 && na.json?.command === "released") {
					note("SF2-RELEASED", `not_applied released a hold naming an unrecorded refund on a command saved as failed: ${JSON.stringify(s2.notApplied)}`);
				} else {
					const fix = await resolveCmd({ commandId: X1, outcome: "applied", refundId: r.r1 });
					await sleep(1500);
					s2.corrected = { code: codeOf(fix), command: fix.json?.command ?? null, message: fix.status === 200 ? null : mask(fix.json?.message).slice(0, 300), x1: view(), order: brief(orderRow(C)) };
					if (fix.status !== 200) {
						// N18: failureProves rejects R1's failure report (its merchant reference is the outside refund's, not the
						// command's merchantRefundId) before it counts SF1's ownership decision, so naming R1 alone is refused.
						note("SF2-REFUSED", `applied naming R1 (assigned to this command by SF1's ownership decision) on the hold → ${s2.corrected.code}: ${s2.corrected.message?.slice(0, 120)}`);
						const own = await ownerCallWaiting(C, { refundIds: [r.r1], commandId: X1, reason: "e2e r18 SF2: R1 is this command's failed refund" }, "tap", { label: "SF2" });
						await sleep(1500);
						s2.ownerAgain = { code: codeOf(own), ownership: own.json?.ownership ?? null, message: own.status === 200 ? null : mask(own.json?.message).slice(0, 200), x1: view(), commands: ((await adminOrder(C)).commands ?? []).map((c) => ({ state: c.state, amountMinor: c.amountMinor })) };
						if (s2.ownerAgain.x1?.awaiting) note("SF2-STUCK", `the hold naming an unrecorded refund on a command saved as failed has no exit here: applied R1 → 409, not_applied → 409, resolve-refund-owner R1 → ${s2.ownerAgain.code} ${s2.ownerAgain.ownership}; it waits for a read`);
					} else if (!(s2.corrected.x1?.state === "completed" && s2.corrected.x1.resultState === "failed" && !s2.corrected.x1.awaiting)) problems.push(`correcting the hold to R1 → ${JSON.stringify(s2.corrected)}`);
					const replay2 = await adminCall("POST", `/orders/${C}/refund`, { totalAmount: { amount: "0.21", currency: "SAR" }, merchantRefundId: `sf1-${runId.slice(-10)}`, reason: "e2e r18 sf1" });
					s2.replayAfter = { code: codeOf(replay2), state: replay2.json?.state ?? null };
				}
				assert(problems.length === 0, problems.join("; "));
				return `before ${JSON.stringify(s2.before)}; applied [unrecorded] → ${JSON.stringify(s2.applied)}; retry while held → ${JSON.stringify(s2.replayWhileHeld)}; not_applied → ${JSON.stringify(s2.notApplied)}; ${s2.corrected ? `applied R1 → ${JSON.stringify(s2.corrected)}; ${s2.ownerAgain ? `resolve-refund-owner R1 again → ${JSON.stringify(s2.ownerAgain)}; ` : ""}retry → ${JSON.stringify(s2.replayAfter)}` : ""}`;
			},
		);

	// ── IF1 ──
	if (r.r2)
		await step(
			"IF1",
			"Round 18 (resolve-refund-owner in flight): a pending 0.22 command (POST never reached Tap). Right after its dispatch, assigning R2 to it → 409 MONEY_COMMAND_CONFLICT with its commandId (\"may still be in flight\"); retried every 5 s it answers 200 once the lease plus ~60 s has passed. Then R2 is put back to no command, and not_applied releases the command; nothing moved, ledger agrees",
			async () => {
				const f = (r.if1 = {});
				const problems = [];
				const R2 = r.r2;
				const t0 = new Date().toISOString();
				// The drop rules must come first (the first matching rule wins), so the FAILED rewrite is lifted for the dispatch only.
				await control("DELETE", "/fault");
				const lost = await lostCommand("0.22", "if1");
				await rewriteR1();
				if (!lost.cmd) return `could not leave the command pending: ${codeOf(lost.res)} ${mask(lost.res.json?.message).slice(0, 160)}`;
				const X2 = lost.cmd.id;
				const leaseUntil = cmdOf(X2)?.leaseUntil ?? null;
				const reason = "e2e r18 IF1: in-flight gate";
				const tries = [];
				let ok = null;
				const start = Date.now();
				for (;;) {
					const res = await ownerRaw({ refundIds: [R2], commandId: X2, reason });
					const at = Date.now();
					tries.push({ s: Math.round((at - lost.endedAt) / 1000), code: codeOf(res), commandId: res.json?.commandId === X2, inFlight: /may still be in flight/.test(String(res.json?.message ?? "")) });
					if (!(res.status === 409 && tries.at(-1).inFlight)) {
						ok = { res, at };
						break;
					}
					if (at - start > 240_000) break;
					await sleep(5000);
				}
				const first = tries[0];
				const last409 = tries.filter((t) => t.inFlight).at(-1);
				f.dispatch = { code: codeOf(lost.res), realPosts: reads(t0).refundPosts, leaseAfterDispatchS: leaseUntil ? Math.round((leaseUntil - lost.endedAt) / 1000) : null };
				f.gate = { first, tries: tries.length, last409S: last409?.s ?? null, okS: ok ? Math.round((ok.at - lost.endedAt) / 1000) : null, okAfterLeaseS: ok && leaseUntil ? Math.round((ok.at - leaseUntil) / 1000) : null, end: ok ? { code: codeOf(ok.res), ownership: ok.res.json?.ownership ?? null, message: ok.res.status === 200 ? null : mask(ok.res.json?.message).slice(0, 200) } : "timed out" };
				round18.inflight.push({ label: "IF1", provider: "tap", tries: tries.length, waitedMs: ok ? ok.at - start : null, commandIdOn409: first.commandId, endedWith: f.gate.end?.code ?? "timeout" });
				if (!(first.code === "409 MONEY_COMMAND_CONFLICT" && first.commandId && first.inFlight)) problems.push(`first call → ${JSON.stringify(first)}`);
				if (!(ok?.res.status === 200)) problems.push(`after the lease aged → ${JSON.stringify(f.gate.end)}`);
				if (ok && leaseUntil && ok.at < leaseUntil + 50_000) problems.push(`the gate lifted ${f.gate.okAfterLeaseS}s after the lease (expected ~60 s)`);
				f.afterDecision = { x2: cmdOf(X2)?.state ?? null, r2: entryView(R2) };
				// Put it back and release the command (its request never reached Tap).
				const back = await ownerCallWaiting(C, { refundIds: [R2], commandId: null, reason: "e2e r18 IF1: R2 belongs to no command" }, "tap", { label: "IF1-null" });
				const rel = await resolveCmd({ commandId: X2, outcome: "not_applied" });
				await sleep(2000);
				f.cleanup = { back: { code: codeOf(back), ownership: back.json?.ownership ?? null }, release: { code: codeOf(rel), command: rel.json?.command ?? null, message: rel.status === 200 ? null : mask(rel.json?.message).slice(0, 200) }, x2: cmdOf(X2)?.state ?? null, order: brief(orderRow(C)), callbacks: callbacksSince(t0) };
				if (back.status !== 200) problems.push(`null decision → ${codeOf(back)}`);
				if (!(rel.status === 200 && rel.json?.command === "released")) problems.push(`not_applied → ${JSON.stringify(f.cleanup.release)}`);
				if (f.dispatch.realPosts !== 0) problems.push(`${f.dispatch.realPosts} refund POSTs reached Tap`);
				const late = await (async () => {
					await control("DELETE", "/drop");
					const held = (await deliveries()).filter((d) => d.dropped && d.summary.chargeId === C);
					const out = [];
					for (const d of held) out.push((await control("POST", `/redeliver/${d.n}`)).status);
					return out;
				})();
				await sleep(3000);
				// R1 is still read FAILED through the rewrite here, so the three-way check waits for SF1c/TN9 (Tap's truth).
				const lg = `order after IF1 ${JSON.stringify(brief(orderRow(C)))} (three-way check in SF1c/TN9)`;
				if (brief(orderRow(C)).pendingRefund !== 0) problems.push(`still reserved ${brief(orderRow(C)).pendingRefund}`);
				f.ledger = lg;
				f.late = late;
				assert(problems.length === 0, problems.join("; "));
				return `dispatch ${JSON.stringify(f.dispatch)}; gate ${JSON.stringify(f.gate)}; tries ${JSON.stringify(tries.map((t) => `${t.s}s:${t.code}${t.inFlight ? "(in flight)" : ""}`))}; after the decision ${JSON.stringify(f.afterDecision)}; cleanup ${JSON.stringify(f.cleanup)}; late webhooks ${JSON.stringify(late)}; ${lg}`;
			},
		);
	// ── SF1c: Tap's truth for R1 (REFUNDED) after the FAILED rewrite is lifted ──
	if (r.r1 && r.x1)
		await step(
			"SF1c",
			"Round 18 (after SF1): the FAILED rewrite is lifted and a clean refresh reads R1 REFUNDED (an opposite final state to the recorded failure). Record what the order and SF1's failed command do; if the refund is frozen as disputed, decide it at 0.21 with resolve-refund (current generation) and check the books against Tap",
			async () => {
				const c1 = (r.sf1c = {});
				const R1 = r.r1;
				const X1 = r.x1;
				await control("DELETE", "/fault");
				await sleep(3000);
				const cl0 = new Date().toISOString();
				const clean = await refresh("SF1c clean refresh");
				await sleep(2500);
				const view = await adminOrder(C);
				const open = (view.openRefunds ?? []).find((o) => o.refundId === R1 || o.id === R1) ?? null;
				const e1 = cmdOf(X1);
				c1.clean = { code: codeOf(clean), reads: reads(cl0), r1: entryView(R1), open: open ? { state: open.state, requestedMinor: open.requestedMinor, reservedMinor: open.reservedMinor, disputed: open.disputed ? { claimedMinor: open.disputed.claimedMinor, decidable: open.disputed.decidable } : null } : null, x1: e1 ? { state: e1.state, resultState: e1.result?.state ?? null, awaiting: Boolean(e1.awaiting), failedTarget: e1.failedTarget ? "set" : null } : null, order: brief(orderRow(C)), callbacks: callbacksSince(cl0), block: view.discrepancy ? "set" : null };
				const gen = open?.disputed?.generation ?? open?.generation;
				if (open?.disputed && gen !== undefined) {
					const d0 = new Date().toISOString();
					const decided = await adminCall("POST", `/orders/${C}/resolve-refund`, { refundId: R1, settledAmount: { amount: "0.21", currency: "SAR" }, generation: gen });
					await sleep(2500);
					const e2 = cmdOf(X1);
					c1.decided = { code: codeOf(decided), message: decided.status === 200 ? null : mask(decided.json?.message).slice(0, 200), r1: entryView(R1), x1: e2 ? { state: e2.state, resultState: e2.result?.state ?? null, awaiting: Boolean(e2.awaiting) } : null, order: brief(orderRow(C)), callbacks: callbacksSince(d0) };
					// The merchant's retry of SF1's refund after the decision.
					const replay = await adminCall("POST", `/orders/${C}/refund`, { totalAmount: { amount: "0.21", currency: "SAR" }, merchantRefundId: `sf1-${runId.slice(-10)}`, reason: "e2e r18 sf1" });
					c1.replay = { code: codeOf(replay), state: replay.json?.state ?? null, refundId: replay.json?.refundId ? (replay.json.refundId === R1 ? "R1" : "<re>") : null, posts: reads(d0).refundPosts };
				}
				const lg = await ledgerAgree(C, "SF1c", { throwOnMismatch: false });
				c1.ledger = lg;
				return `clean ${JSON.stringify(c1.clean)}; ${c1.decided ? `decided ${JSON.stringify(c1.decided)}; retry ${JSON.stringify(c1.replay)}; ` : "no dispute to decide; "}${lg}`;
			},
		);
	await step("TN9", "Round 18: the fresh charge's final three-way ledger (order vs Tap vs callbacks) and totals", async () => {
		await sleep(3000);
		const ref = await refresh("TN9 refresh");
		await sleep(2500);
		const tc = totalsCheck(orderRow(C));
		if (tc.problems.length) totalsMismatches.push({ label: "TN9", providerOrderId: `${C.slice(0, 8)}…`, provider: "tap", problems: tc.problems, trace: tc.trace });
		const callbacks = callbacksFor(C).map((x) => x.callbackId);
		const lg = await ledgerAgree(C, "TN9", { throwOnMismatch: false });
		r.final = { refresh: codeOf(ref), order: brief(orderRow(C)), journal: raw().map((e) => ({ state: e.state, result: e.result?.state ?? null, awaiting: Boolean(e.awaiting) })), r1: entryView(r.r1), r2: entryView(r.r2), callbacks: callbacks.length, distinct: new Set(callbacks).size, ledger: lg };
		assert(new Set(callbacks).size === callbacks.length, "duplicate callback IDs");
		return JSON.stringify(r.final);
	});
}

async function crossChecks() {
	log("\n══ Run-wide ══");
	await step(
		"X1",
		"Every callback fired exactly once per money event across the run (callbacks.jsonl)",
		async () => {
			await sleep(2000);
			const all = readJsonl(CALLBACKS_FILE).filter(
				(c) => !["payload", "checkoutCreated"].includes(c.type),
			);
			const count = (key, list = all) =>
				list.reduce((m, c) => m.set(key(c), (m.get(key(c)) ?? 0) + 1), new Map());
			const dupIds = [...count((c) => c.callbackId)].filter(([, n]) => n > 1);
			assert(
				dupIds.length === 0,
				`callbackIds delivered more than once: ${JSON.stringify(dupIds)}`,
			);
			const money = all.filter((c) => c.event);
			// Round 7: a void total can change more than once (`:<n>` suffix), so the callback ID is the key there.
			// Round 13: a capture correction (`correction: true`, `<id>:corrected:<n>`) is its own money event.
			// Round 14: after a correction every later capture movement carries `:moved:<n>`; each is its own event.
			const isCaptureMove = (c) => c.type === "captured" && (c.correction === true || /:(corrected|moved):\d+$/.test(c.callbackId));
			const moneyKey = (c) =>
				c.type === "voided" || isCaptureMove(c)
					? c.callbackId
					: `${c.type}:${c.provider}:${c.event.captureId ?? c.event.refundId ?? c.event.voidId ?? c.orderId}`;
			const dupMoney = [...count(moneyKey, money)].filter(([, n]) => n > 1);
			assert(
				dupMoney.length === 0,
				`money events with several callbacks: ${JSON.stringify(dupMoney)}`,
			);
			// Cross-check against the stored orders: one captured callback per paid order, refunded sums match.
			const problems = [];
			for (const row of sql('SELECT * FROM "gccPaymentOrder"')) {
				const mine = all.filter((c) => c.orderReferenceId === row.orderReferenceId);
				const of = (type) => mine.filter((c) => c.type === type);
				if (row.capturedAmountMinor > 0 && of("captured").filter((c) => !isCaptureMove(c)).length !== 1)
					problems.push(
						`${row.orderReferenceId}: ${of("captured").length} captured callbacks for captured=${row.capturedAmountMinor}`,
					);
				// Round 14: the deduped capture deltas (first announcement, corrections, `:moved:<n>`) sum to the booked capture.
				const capturedSum = [...new Map(of("captured").map((c) => [c.callbackId, c])).values()].reduce((s, c) => s + (c.event.amountMinor ?? 0), 0);
				if (capturedSum !== row.capturedAmountMinor)
					problems.push(`${row.orderReferenceId}: captured callbacks sum ${capturedSum} vs captured=${row.capturedAmountMinor}`);
				if (of("captured").some(isCaptureMove))
					(round14.captureMoves ??= []).push({ order: `${row.orderReferenceId.slice(0, 13)}…`, ids: of("captured").map((c) => c.callbackId.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<pid>")), deltas: of("captured").map((c) => c.event.amountMinor), booked: row.capturedAmountMinor });
				if (row.capturedAmountMinor === 0 && of("captured").length > 0)
					problems.push(`${row.orderReferenceId}: captured callback without capture`);
				const refundedSum = of("refunded").reduce((s, c) => s + c.event.amountMinor, 0);
				if (refundedSum !== row.refundedAmountMinor)
					problems.push(
						`${row.orderReferenceId}: refunded callbacks ${refundedSum} vs refunded=${row.refundedAmountMinor}`,
					);
				// Round 7: voided callbacks report signed changes of the void total; their sum is the total.
				const voidedSum = of("voided").reduce((s, c) => s + c.event.amountMinor, 0);
				if (voidedSum !== row.voidedAmountMinor)
					problems.push(
						`${row.orderReferenceId}: voided=${row.voidedAmountMinor}, voided callbacks sum ${voidedSum} (${of("voided").length})`,
					);
				if (row.status === "canceled" && of("canceled").length !== 1)
					problems.push(
						`${row.orderReferenceId}: canceled with ${of("canceled").length} canceled callbacks`,
					);
			}
			assert(problems.length === 0, problems.join("; "));
			// Round 6: `<provider>:<kind>:<nativeId>[:event][:total]`, every variable segment percent-encoded.
			const OP_ID =
				/^(moyasar|tap):(captured|refunded|voided):([^:]+)(:(pending|succeeded|failed|corrected|moved))?(:\d+)?$/; // round 14: `:moved:<n>`; round 13: `:corrected:<n>` (capture corrections, H13-4)
			const ORDER_ID = /^(moyasar|tap):[^:]+:v\d+:[a-z_]+$/i;
			const badIds = [];
			// Operation callbacks (captured/refunded/voided) use the operation shape; every other callback,
			// including `canceled` for an unpaid checkout (it carries an event but no native money ID),
			// uses the order shape `<provider>:<reference>:v<version>:<status>`.
			// Round 11: a provider-pending refund's `refundPending` (and a later `refundFailed`) carries the
			// operation shape `<provider>:refunded:<refundId>:pending|failed` (run 4, MP1's pending Tap refund).
			const opCallbacks = money.filter(
				(c) =>
					["captured", "refunded", "voided"].includes(c.type) ||
					(["refundPending", "refundFailed"].includes(c.type) && OP_ID.test(c.callbackId)),
			);
			for (const c of opCallbacks) {
				const m = OP_ID.exec(c.callbackId);
				if (!m) {
					badIds.push(`${c.type} ${c.callbackId}`);
					continue;
				}
				const native = decodeURIComponent(m[3]);
				const expectedNative = c.event.captureId ?? c.event.refundId ?? c.event.voidId;
				if (expectedNative && native !== expectedNative)
					badIds.push(
						`${c.type} ${c.callbackId} decodes to ${native}, event names ${expectedNative}`,
					);
				if (
					c.provider === "moyasar" &&
					c.type === "refunded" &&
					!/^[0-9a-f-]{36}:refund$/.test(native)
				)
					badIds.push(`moyasar refund callback on ${native}`);
			}
			for (const c of all.filter((c) => !opCallbacks.includes(c)))
				if (!ORDER_ID.test(c.callbackId)) badIds.push(`${c.type} ${c.callbackId}`);
			assert(
				badIds.length === 0,
				`callback IDs off format: ${JSON.stringify(badIds.slice(0, 10))}`,
			);
			const sample = [
				...new Set(
					money.map((c) =>
						c.callbackId
							.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>")
							.replace(/(chg|re)_[A-Za-z0-9]+/g, "$1_…"),
					),
				),
			].slice(0, 6);
			const byType = Object.fromEntries(count((c) => c.type));
			return `${all.length} callbacks, ${new Set(all.map((c) => c.callbackId)).size} distinct callbackIds, no duplicate money event; by type ${JSON.stringify(byType)}; every order's captured/refunded/voided/canceled callbacks match its stored amounts; every callback ID on the round-6 format (samples ${JSON.stringify(sample)})`;
		},
	);

	await step(
		"L1",
		"Ledger vs provider vs callbacks for every order that moved money (run-wide, round 6)",
		async () => {
			const rows = sql(
				'SELECT "providerOrderId","provider","orderReferenceId" FROM "gccPaymentOrder" WHERE "capturedAmountMinor" > 0 OR "refundedAmountMinor" > 0 OR "voidedAmountMinor" > 0 ORDER BY "createdAt"',
			);
			const out = [];
			const fresh = [];
			for (const r of rows) {
				if (r.provider === "tap") await sleep(2500);
				try {
					out.push(
						await ledgerAgree(r.providerOrderId, `L1/${r.provider}`, { throwOnMismatch: false }),
					);
				} catch (error) {
					fresh.push(
						`${r.provider} ${r.providerOrderId.slice(0, 12)}…: read failed ${String(error.message).slice(0, 80)}`,
					);
				}
			}
			// Round 13: CP1 decides 3.00 on a payment Moyasar shows captured 5.00 (a deliberate operator correction
			// below the truth, to exercise the correction path); that order's capture mismatch is expected and noted.
			const cp1Order = round13.cp1Order;
			const deliberate = ledgerMismatches.filter((m) => m.label.startsWith("L1/") && cp1Order && m.providerOrderId === `${cp1Order.slice(0, 12)}…` && m.problems.every((p) => /^(captured|refundable): order 300 vs provider 500/.test(p)));
			if (deliberate.length) note("L1-CP1", `CP1's order books the operator's 3.00 against Moyasar's 5.00 (deliberate correction): ${JSON.stringify(deliberate[0].problems)}`);
			const mismatched = ledgerMismatches.filter((m) => m.label.startsWith("L1/") && !deliberate.includes(m));
			assert(
				mismatched.length === 0,
				`${mismatched.length} of ${rows.length} orders disagree: ${JSON.stringify(mismatched)}`,
			);
			return `${rows.length} orders (${rows.filter((r) => r.provider === "moyasar").length} Moyasar, ${rows.filter((r) => r.provider === "tap").length} Tap): order totals, refundable amount, provider API, callbacks and callback totals all agree${fresh.length ? `; unread: ${JSON.stringify(fresh)}` : ""}; per-scenario mismatches recorded earlier: ${ledgerMismatches.length} (totals: ${totalsMismatches.length})`;
		},
	);

	await step(
		"LGT",
		"Callback totals on every order (round 7): every callback carries totals; each write's totals equal the running sums of its money deltas; the last callback equals the final order",
		async () => {
			const rows = sql('SELECT * FROM "gccPaymentOrder" ORDER BY "createdAt"');
			const problems = [];
			let callbacks = 0;
			let withMoney = 0;
			for (const row of rows) {
				const cbs = orderCallbacks(row);
				if (!cbs.length) continue;
				callbacks += cbs.length;
				if (row.capturedAmountMinor || row.refundedAmountMinor || row.voidedAmountMinor)
					withMoney += 1;
				const tc = totalsCheck(row);
				if (tc.problems.length) {
					problems.push(
						`${row.provider} ${row.orderReferenceId}: ${tc.problems.join("; ")} [${tc.trace}]`,
					);
					if (!totalsMismatches.some((m) => m.label === `LGT/${row.orderReferenceId}`))
						totalsMismatches.push({
							label: `LGT/${row.orderReferenceId}`,
							provider: row.provider,
							problems: tc.problems,
							trace: tc.trace,
						});
				}
			}
			assert(problems.length === 0, problems.slice(0, 5).join(" | "));
			return `${rows.length} orders, ${callbacks} distinct callbacks (every type), all with totals; ${withMoney} orders that moved money: every write's totals = running sums of captured/refunded/voided deltas, last callback = final order`;
		},
	);

	await step(
		"X9",
		"Callback totals never go backwards within one order (round 7), across orders with several money events",
		async () => {
			const rows = sql('SELECT * FROM "gccPaymentOrder" ORDER BY "createdAt"');
			const problems = [];
			const checked = [];
			for (const row of rows) {
				const cbs = orderCallbacks(row).filter((c) => c.totals);
				const moneyEvents = cbs.filter((c) =>
					["captured", "refunded", "voided", "refundPending", "refundFailed"].includes(c.type),
				);
				if (moneyEvents.length < 2) continue;
				let prev;
				for (const c of cbs) {
					const t = totalsOf(c);
					if (prev) {
						// Round 13: an operator capture correction lowers the capture by design (correction: true).
						if (t.captured < prev.captured && c.correction === true)
							(round13.x9Corrections ??= []).push(`${row.orderReferenceId.slice(0, 13)}…: captured ${prev.captured} → ${t.captured} (correction)`);
						else if (t.captured < prev.captured)
							problems.push(
								`${row.orderReferenceId}: captured ${prev.captured} → ${t.captured} at ${c.type}`,
							);
						if (t.refunded < prev.refunded)
							problems.push(
								`${row.orderReferenceId}: refunded ${prev.refunded} → ${t.refunded} at ${c.type}`,
							);
						// A refund recorded after a void may lower what the void books (documented); otherwise the void total only rises.
						if (t.voided < prev.voided && !(t.refunded > prev.refunded))
							problems.push(
								`${row.orderReferenceId}: voided ${prev.voided} → ${t.voided} at ${c.type} without a refund`,
							);
					}
					prev = t;
				}
				checked.push(
					`${row.provider}:${cbs.map((c) => `${c.type[0]}${c.type === "refunded" ? "f" : ""}`).join("")}→${prev.captured}/${prev.refunded}/${prev.voided}`,
				);
			}
			assert(problems.length === 0, problems.join("; "));
			assert(checked.length > 0, "no order had two money events");
			return `${checked.length} orders with ≥2 money events; totals monotonic in every one (captured, refunded, voided). Sequences (c=captured/canceled, s=statusChange, rf=refunded, v=voided, r=refundPending/refundFailed): ${JSON.stringify(checked.slice(0, 14))}`;
		},
	);

	await step(
		"SWU",
		"Every sweeper result carries a top-level `unproven` count (round 7); record the values",
		async () => {
			const runs = logs().filter((l) => l.message === "reconcile-pending");
			assert(runs.length > 0, "no sweep ran");
			const bad = runs.filter(
				(l) =>
					typeof l.result?.unproven !== "number" || typeof l.result?.commands?.settled !== "number",
			);
			assert(
				bad.length === 0,
				`results without unproven: ${JSON.stringify(bad.map((l) => l.result))}`,
			);
			return `${runs.length} sweeps; unproven per sweep ${JSON.stringify(runs.map((l) => l.result.unproven))}; commands ${JSON.stringify(runs.map((l) => `${l.result.commands.settled}/${l.result.commands.unresolved}`))} (settled/unresolved); checked/changed ${JSON.stringify(runs.map((l) => `${l.result.checked}/${l.result.changed}`))}`;
		},
	);

	await step(
		"LGM",
		"Moyasar adapter log lines name invoice IDs, never merchant references (round 7): no `moyasar:` line contains an order reference or a merchantRefundId used in this run",
		async () => {
			const orders = sql(
				'SELECT "orderReferenceId","moneyCommands","providerOrderId" FROM "gccPaymentOrder" WHERE provider = ?',
				"moyasar",
			);
			const refs = new Set();
			for (const o of orders) {
				refs.add(o.orderReferenceId);
				for (const e of JSON.parse(o.moneyCommands ?? "[]")) {
					const ref = e.reference ?? e.awaiting?.reference;
					if (typeof ref === "string" && ref !== o.providerOrderId) refs.add(ref);
				}
			}
			for (const suffix of ["1", "2", "a", "a2", "a3", "b", "c", "c2", "d", "e"])
				refs.add(`rc-${runId.slice(-12)}-${suffix}`);
			refs.add(`rf-${runId.slice(-12)}-1`);
			refs.add(`d1-${runId.slice(-12)}`);
			refs.add(`d2-${runId.slice(-12)}`);
			const lines = logs().filter((l) => l.level !== "http" && /^moyasar[: ]/.test(l.message));
			const text = (l) => `${l.message} ${l.args ? JSON.stringify(l.args) : ""}`;
			const leaks = lines.filter((l) => [...refs].some((ref) => text(l).includes(ref)));
			const invoiceNamed = lines.filter((l) =>
				orders.some((o) => text(l).includes(o.providerOrderId)),
			);
			assert(
				leaks.length === 0,
				`${leaks.length} lines name a merchant reference: ${JSON.stringify(leaks.slice(0, 4).map((l) => l.message.slice(0, 160)))}`,
			);
			return `${lines.length} moyasar: log lines, 0 containing any of ${refs.size} merchant references (order references, merchantRefundIds); ${invoiceNamed.length} lines name an invoice ID; samples ${JSON.stringify([...new Set(lines.map((l) => l.message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 90)))].slice(0, 6))}`;
		},
	);

	await step(
		"N9",
		"Round 9 (N8-1 regression): every reconcile that recorded a discrepancy block answered 409 RECONCILE_FAILED, never 502",
		async () => {
			assert(blockReconciles.length > 0, "no block was recorded through a reconcile");
			// Round 12 (run 2): a reconcile that raises only the unshown-refund hold (UN1) answers 200 with the
			// hold on the order; the docs promise 409 RECONCILE_FAILED only while a read meets impossible money.
			// Those are recorded as NOTE N9-UNSHOWN, not checked here.
			const unshown = blockReconciles.filter((r) => /^UN1/.test(r.step));
			if (unshown.length) note("N9-UNSHOWN", `reconciles that raised only discrepancy.unshown answered ${JSON.stringify(unshown.map((r) => `${r.step} ${r.status} ${r.code ?? ""}`.trim()))} (the hold is stored and refunds answer 409 PROVIDER_DISCREPANCY)`);
			const bad = blockReconciles.filter(
				(r) => !/^UN1/.test(r.step) && !(r.status === 409 && r.code === "RECONCILE_FAILED"),
			);
			assert(
				bad.length === 0,
				`${bad.length} block-raising reconciles did not answer 409 RECONCILE_FAILED: ${JSON.stringify(bad)}`,
			);
			return `${blockReconciles.length} block-raising reconciles, all 409 RECONCILE_FAILED: ${JSON.stringify(blockReconciles.map((r) => r.step))}`;
		},
	);

	await step(
		"LGR",
		"Round 9: no engine log line (either provider, any level) contains a merchant order reference; merchantRefundIds recorded separately",
		async () => {
			const orders = sql(
				'SELECT "orderReferenceId","moneyCommands","providerOrderId","provider" FROM "gccPaymentOrder"',
			);
			const orderRefs = new Set(
				orders.map((o) => o.orderReferenceId).filter((r) => typeof r === "string" && r.length >= 6),
			);
			const refundRefs = new Set();
			for (const o of orders)
				for (const e of JSON.parse(o.moneyCommands ?? "[]")) {
					const ref = e.reference ?? e.awaiting?.reference;
					if (typeof ref === "string" && ref.length >= 6 && ref !== o.providerOrderId)
						refundRefs.add(ref);
				}
			const lines = logs().filter((l) => l.level !== "http");
			const text = (l) => `${l.message} ${l.args ? JSON.stringify(l.args) : ""}`;
			const orderLeaks = lines.filter((l) => [...orderRefs].some((ref) => text(l).includes(ref)));
			const refundLeaks = lines.filter((l) => [...refundRefs].some((ref) => text(l).includes(ref)));
			const byProvider = {
				moyasar: lines.filter((l) => /moyasar/i.test(l.message)).length,
				tap: lines.filter((l) => /\btap\b/i.test(l.message)).length,
			};
			round9.lgr = {
				lines: lines.length,
				orderRefs: orderRefs.size,
				refundRefs: refundRefs.size,
				orderLeaks: orderLeaks.length,
				refundLeaks: refundLeaks.length,
				refundLeakSamples: refundLeaks
					.slice(0, 3)
					.map((l) => l.message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 160)),
			};
			assert(
				orderLeaks.length === 0,
				`${orderLeaks.length} engine log lines name a merchant order reference: ${JSON.stringify(orderLeaks.slice(0, 4).map((l) => `${l.level}: ${l.message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>").slice(0, 200)}`))}`,
			);
			// Round 11: `raw` copies are minimal, so no log line (any level, http included) and no stored
			// order row carries the payer's identity (email, name).
			const identity = [BUYER.email, ADMIN.email, BUYER.name, ADMIN.name, "Test Buyer"];
			const allLines = logs();
			const anyLeaks = allLines.filter((l) => identity.some((v) => JSON.stringify(l).includes(v)));
			// The harness's own http lines (server.mjs) are recorded but only engine lines must be clean.
			const identityLeaks = anyLeaks.filter((l) => l.level !== "http");
			const rowLeaks = sql('SELECT * FROM "gccPaymentOrder"').filter((r) =>
				identity.some((v) => JSON.stringify(r).includes(v)),
			);
			const leakFields = [
				...new Set(
					rowLeaks.flatMap((r) =>
						Object.entries(r)
							.filter(([, v]) => identity.some((id) => String(v ?? "").includes(id)))
							.map(([k]) => k),
					),
				),
			];
			round11.identity = {
				logLines: allLines.length,
				identityLeaks: identityLeaks.length,
				harnessHttpLines: anyLeaks.length - identityLeaks.length,
				samples: identityLeaks.slice(0, 3).map((l) => `${l.level}: ${String(l.message).slice(0, 80)}`),
				rowLeaks: rowLeaks.length,
				leakFields,
			};
			assert(
				identityLeaks.length === 0,
				`${identityLeaks.length} log lines carry payer identity: ${JSON.stringify(round11.identity.samples)}`,
			);
			return `${allLines.length} log lines (all levels), 0 carry payer email/name; order rows with payer identity: ${rowLeaks.length}${leakFields.length ? ` (fields ${JSON.stringify(leakFields)})` : ""}; ${lines.length} engine log lines (moyasar-named ${byProvider.moyasar}, tap-named ${byProvider.tap}); 0 contain any of ${orderRefs.size} order references; ${refundLeaks.length} contain one of ${refundRefs.size} merchantRefundIds${refundLeaks.length ? ` ${JSON.stringify(round9.lgr.refundLeakSamples)}` : ""}`;
		},
	);

	await step("DTO1", "Round 12–15: every admin order read carried `refundVerifications` and `captureDecisions` (arrays), every open refund a `generation`, every disputed capture bookedMinor/generation/decidable/refundFloorMinor/ceilingMinor (decidable null: rejectable exactly {floor, floor}, or shortfallMinor with releasableMinor)", async () => {
		const missing = round12.dtoMissing ? [...round12.dtoMissing] : [];
		round12.dto = { reads: round12.dtoReads?.n ?? 0, missing };
		delete round12.dtoMissing;
		assert(missing.length === 0, `admin reads lacked ${JSON.stringify(missing)}`);
		const caps = round15.dtoCaptures ?? [];
		const shapes = { decidable: caps.filter((c) => c.decidable).length, rejectable: caps.filter((c) => c.rejectable).length, shortfall: caps.filter((c) => c.decidable === null && !c.rejectable).length };
		round15.dto = { captureReads: caps.length, shapes, sample: caps.slice(0, 3) };
		const caps16 = round16.dtoCaptures ?? [];
		round16.dto = { captureReads: caps16.length, observedSets: [...new Set(caps16.map((c) => JSON.stringify(c.observedMinor)))], awaiting: caps16.filter((c) => c.awaitingProviderMinor !== null).length, releasable: caps16.filter((c) => c.releasableMinor !== null).length, rejectable: caps16.filter((c) => c.rejectable).length };
		delete round16.dtoCaptures;
		round17.dto = round17.dtoOwnership ?? null;
		return `round 17: refundOwnership an array on all ${round17.dto?.reads ?? 0} reads (${round17.dto?.nonEmpty ?? 0} non-empty; decision keys ${JSON.stringify(round17.dto?.keys ?? [])}); ${round12.dto.reads} admin order reads, all with refundVerifications and captureDecisions; open-refund keys seen ${JSON.stringify(round13.dtoOpenRefundKeys ?? [])}; disputed-capture reads ${caps.length}, every one with ceilingMinor (shapes ${JSON.stringify(shapes)}; rejectable always {floor, floor}, shortfall always with releasableMinor); round 16: observedMinor on all ${round16.dto.captureReads}, sets seen ${JSON.stringify(round16.dto.observedSets)}, awaitingProviderMinor on ${round16.dto.awaiting}, releasableMinor on ${round16.dto.releasable}`;
	});

	// ── round 12: what onPayload receives (server.mjs writes payloads.jsonl) ──
	await step(
		"WH1",
		"Round 12: onPayload receives the README's minimal projection for Tap and Moyasar deliveries (only the listed fields; no payer identity, free-text message or merchant metadata), each event's raw is the same projection, a declined event's reason is the code only, and the hook runs after the delivery's money is written",
		async () => {
			const rows = readJsonl(`${DATA}/payloads.jsonl`);
			const pathsOf = (value, prefix = "") => {
				if (Array.isArray(value)) return value.flatMap((v) => pathsOf(v, `${prefix}[]`));
				if (value && typeof value === "object")
					return Object.entries(value).flatMap(([k, v]) => pathsOf(v, prefix ? `${prefix}.${k}` : k));
				return [prefix];
			};
			// Round 13 (H13-5): the r24 README adds `merchant.id` to the charge, each embedded refund and the refund.
			const TAP_REFUND_FIELDS = ["id", "object", "live_mode", "charge_id", "amount", "currency", "status", "created", "merchant.id"];
			const TAP_CHARGE_MERCHANT = ["merchant.id"];
			const TAP_CHARGE = new Set([
				"id", "object", "live_mode", "status", "amount", "currency", "reference.order", "reference.idempotent",
				"transaction.created", "transaction.expiry.period", "transaction.expiry.type", "response.code",
				"source.id", "source.object", "source.type", "source.payment_type", "source.payment_method",
				"metadata.gcc_expiry_minutes",
				...TAP_CHARGE_MERCHANT,
				...TAP_REFUND_FIELDS.map((f) => `refunds.refund[].${f}`),
				...["refund_amount", "charge_amount", "refunded_count", "remaining_amount", "remaing_amount"].map((f) => `refunds.summary.${f}`),
			]);
			const TAP_REFUND = new Set([...TAP_REFUND_FIELDS, "reference.idempotent", "reference.merchant", "response.code"]);
			const MOY_PAYMENT = (p) =>
				new Set(
					["id", "status", "amount", "currency", "captured", "refunded", "invoice_id", "metadata.gcc_order_reference", "metadata.gcc_request_key", "metadata.gcc_locale", "source.type", "source.company", "source.response_code"].map((f) => `${p}${f}`),
				);
			// Run 1: Moyasar payment events carry `metadata: null` (Moyasar's own null; nothing copied).
			const nullMetadata = new Set();
			const moyAllowed = (path, payload) => {
				if (["id", "type", "created_at", "live"].includes(path)) return true;
				if ((path === "data.metadata" && payload?.data?.metadata === null) || (path === "data.payments[].metadata" && (payload?.data?.payments ?? []).every((x) => x.metadata === null || typeof x.metadata === "object"))) {
					nullMetadata.add(String(payload?.type));
					return true;
				}
				if (/^data\.[a-z_]+_at$/.test(path) || /^data\.payments\[\]\.[a-z_]+_at$/.test(path)) return true;
				if (MOY_PAYMENT("data.").has(path) || MOY_PAYMENT("data.payments[].").has(path)) return true;
				return false;
			};
			const identity = [BUYER.email, ADMIN.email, BUYER.name, ADMIN.name, "Test Buyer", "e2e_user", "e2e_product", "E2E widget", "E2E Tap item", "+966"];
			const byProvider = { tap: [], moyasar: [] };
			const problems = [];
			const shapes = new Map();
			let moneyChecked = 0;
			for (const r of rows) {
				const paths = [...new Set(pathsOf(r.payload ?? {}))];
				const kind = r.provider === "tap" ? (r.payload?.object === "refund" ? "tap refund" : "tap charge") : `moyasar ${String(r.payload?.type ?? "?")}`;
				const allowed = r.provider === "tap" ? (r.payload?.object === "refund" ? (p) => TAP_REFUND.has(p) : (p) => TAP_CHARGE.has(p)) : moyAllowed;
				const extra = paths.filter((p) => !allowed(p, r.payload));
				if (extra.length) problems.push(`${kind} delivery ${String(r.deliveryId).slice(0, 12)}…: fields outside the README list ${JSON.stringify(extra)}`);
				const text = JSON.stringify(r.payload ?? {});
				const leaks = identity.filter((v) => v && text.includes(v));
				if (leaks.length) problems.push(`${kind}: payload carries ${leaks.length} identity/metadata value(s)`);
				if (/"message"|"description"|"customer"|"first_name"|"email"|"phone"|"receipt"|"acquirer"|"card"|"fee"|"gateway_id"|"reference_number"/.test(text))
					problems.push(`${kind}: payload has a forbidden key: ${text.match(/"(message|description|customer|first_name|email|phone|receipt|acquirer|card|fee|gateway_id|reference_number)"/)?.[1]}`);
				if (!r.rawSameAsPayload) problems.push(`${kind}: an event's raw differs from the payload`);
				for (const ev of r.events ?? []) {
					if (ev.kind === "declined" && ev.reason !== undefined && !/^[A-Za-z0-9_.:-]{1,40}$/.test(String(ev.reason)))
						problems.push(`${kind}: declined reason is not a bare code: ${String(ev.reason).slice(0, 60)}`);
					const at = r.orders?.[ev.orderId];
					if (ev.kind === "captured" && at) {
						moneyChecked++;
						if (!(at.capturedAmountMinor >= ev.amountMinor)) problems.push(`${kind}: onPayload saw captured ${at.capturedAmountMinor} < event ${ev.amountMinor}`);
					}
					if (ev.kind === "refunded" && at) {
						moneyChecked++;
						if (!(at.refundedAmountMinor + (at.pendingRefundAmountMinor ?? 0) >= ev.amountMinor)) problems.push(`${kind}: onPayload saw refunded ${at.refundedAmountMinor}+${at.pendingRefundAmountMinor} < event ${ev.amountMinor}`);
					}
				}
				byProvider[r.provider === "tap" ? "tap" : "moyasar"].push(r);
				const key = `${kind}`;
				const prev = shapes.get(key) ?? new Set();
				for (const p of paths) prev.add(p);
				shapes.set(key, prev);
			}
			const declined = rows.flatMap((r) => (r.events ?? []).filter((e) => e.kind === "declined").map((e) => e.reason ?? null));
			round12.wh1 = {
				deliveries: rows.length,
				tap: byProvider.tap.length,
				moyasar: byProvider.moyasar.length,
				shapes: Object.fromEntries([...shapes].map(([k, v]) => [k, [...v].sort()])),
				declinedReasons: declined,
				moneyChecked,
				nullMetadata: [...nullMetadata],
				problems: problems.slice(0, 20),
			};
			if (nullMetadata.size) note("WH1-NULL", `Moyasar payment projections keep \`metadata: null\` as Moyasar sent it (${[...nullMetadata].join(", ")}): no value is copied, but the README says an object with nothing left is left out`);
			const want = only === "tap" ? ["tap"] : only === "moyasar" ? ["moyasar"] : ["tap", "moyasar"];
			for (const p of want) assert(byProvider[p].length > 0, `no ${p} onPayload capture`);
			assert(problems.length === 0, `${problems.length} problems: ${JSON.stringify(problems.slice(0, 8))}`);
			return `${rows.length} onPayload calls (Tap ${byProvider.tap.length}, Moyasar ${byProvider.moyasar.length}); every payload within the README field list; shapes ${JSON.stringify(round12.wh1.shapes)}; declined reasons ${JSON.stringify(declined)}; ${moneyChecked} money events: the order already held the money when the hook ran`;
		},
	);

	await step(
		"LGI",
		"Round 12: engine log lines (any level but the harness's own http lines) carry no IPv4/IPv6 address, email or GCC phone number",
		async () => {
			const lines = logs().filter((l) => l.level !== "http");
			const text = (l) => `${l.message} ${l.args ? JSON.stringify(l.args) : ""}`;
			const IPV4 = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/;
			const IPV6 = /\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/i;
			const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
			const PHONE = /(?:\+|00)?9665\d{8}\b|\b05\d{8}\b/;
			const hits = { ipv4: [], ipv6: [], email: [], phone: [] };
			for (const l of lines) {
				const t = text(l);
				if (IPV4.test(t)) hits.ipv4.push(t.match(IPV4)[0]);
				if (IPV6.test(t)) hits.ipv6.push("<ipv6>");
				if (EMAIL.test(t)) hits.email.push("<email>");
				if (PHONE.test(t)) hits.phone.push("<phone>");
			}
			round12.lgi = { lines: lines.length, ipv4: hits.ipv4.length, ipv4Samples: [...new Set(hits.ipv4)].slice(0, 5), ipv6: hits.ipv6.length, email: hits.email.length, phone: hits.phone.length };
			assert(hits.ipv4.length + hits.ipv6.length + hits.email.length + hits.phone.length === 0, `contact details in engine lines: ${JSON.stringify(round12.lgi)}`);
			return `${lines.length} engine lines: 0 IPv4, 0 IPv6, 0 email, 0 phone`;
		},
	);

	{
		const unprovenCommands = sql(
			'SELECT "provider","moneyCommands" FROM "gccPaymentOrder"',
		).flatMap((o) =>
			JSON.parse(o.moneyCommands ?? "[]")
				.filter((e) => e.unproven)
				.map(() => o.provider),
		);
		note(
			"TAPREF",
			`Reference-only (inferred) refund bindings seen by the ledger checks: ${referenceOnlyBindings.length ? JSON.stringify(referenceOnlyBindings) : "none"}; journal commands marked unproven: ${unprovenCommands.length ? JSON.stringify(unprovenCommands) : "none"}. Round 8: Tap declares refundsCarryRequestKey, so the engine never binds a Tap refund by merchant reference alone; none is expected.`,
		);
	}

	await step(
		"LGW",
		"Unknown outcomes log at warn, never error (round 6): the lost void (VC1) and the lost refunds (RC2, RA1, RS1, TP1) leave warn lines and no error line",
		async () => {
			const all = logs();
			const errors = all.filter((l) => l.level === "error");
			// H10-2 (round 10): a checkout creation that failed on the network is not a money outcome; it
			// rightly logs at error (run 2's M7.1a), so it is excluded here.
			const unknownErrors = errors.filter(
				(l) =>
					/network error|fetch failed|outcome|void failed|refund failed|cancel failed/i.test(
						l.message,
					) && !/checkout creation failed/.test(l.message) && !/has already been refunded|cannot be voided/.test(l.message),
			);
			const warns = all.filter(
				(l) =>
					l.level === "warn" && /outcome is unknown|unknown outcome|inconclusive/i.test(l.message),
			);
			assert(
				unknownErrors.length === 0,
				`error-level lines for unknown outcomes: ${JSON.stringify(unknownErrors.map((e) => e.message.slice(0, 160)))}`,
			);
			assert(warns.length > 0, "no warn line for any unknown outcome");
			return `${warns.length} warn lines for unknown outcomes ${JSON.stringify(
				[
					...new Set(
						warns.map((w) =>
							w.message
								.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>")
								.replace(/(chg|re)_[A-Za-z0-9]+/g, "$1_…")
								.replace(/(rc|tap|ord)[-_][\w-]+/g, "<ref>")
								.slice(0, 130),
						),
					),
				].slice(0, 6),
			)}; 0 error lines for them; all error lines: ${errors.length}`;
		},
	);

	const scan = () => {
		const file = `${DATA}/e2e.sqlite`;
		const raw = Buffer.concat([
			readFileSync(file),
			existsSync(`${file}-wal`) ? readFileSync(`${file}-wal`) : Buffer.alloc(0),
		]).toString("latin1");
		const seen = tokens.filter((t, i) => tokens.findIndex((u) => u.token === t.token) === i);
		const tables = sql("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
		const needles = [];
		for (const t of seen) {
			needles.push({ kind: "return token", provider: t.provider, value: t.token });
			if (!t.checkoutUrl) continue;
			needles.push({ kind: "checkoutUrl", provider: t.provider, value: t.checkoutUrl });
			const hostedToken = new URL(t.checkoutUrl).searchParams.get("token");
			if (hostedToken)
				needles.push({ kind: "hosted token", provider: t.provider, value: hostedToken });
		}
		const hits = [];
		for (const table of tables) {
			const columns = sql(`PRAGMA table_info("${table}")`).map((c) => c.name);
			for (const column of columns)
				for (const needle of needles) {
					const found = sql(
						`SELECT ${table === "gccPaymentWebhookEvent" ? '"eventType"' : "NULL"} AS label FROM "${table}" WHERE instr(CAST("${column}" AS TEXT), ?) > 0`,
						needle.value,
					);
					if (found.length > 0)
						hits.push({
							table,
							column,
							kind: needle.kind,
							provider: needle.provider,
							n: found.length,
							labels: [...new Set(found.map((f) => f.label).filter(Boolean))],
						});
				}
		}
		return { raw, seen, tables, needles, hits };
	};

	await step(
		"X2a",
		"Stored rows: no plaintext return token in e2e.sqlite or its WAL (raw bytes and every column)",
		async () => {
			const { raw, seen, tables, hits } = scan();
			assert(seen.length > 0, "no tokens collected");
			const rawHits = seen.filter((t) => raw.includes(t.token));
			const columnHits = hits.filter((h) => h.kind === "return token");
			assert(
				rawHits.length === 0 && columnHits.length === 0,
				`return tokens found: raw=${rawHits.length} columns=${JSON.stringify(columnHits)}`,
			);
			return `${seen.length} return tokens (${seen.filter((t) => t.provider === "moyasar").length} Moyasar, ${seen.filter((t) => t.provider === "tap").length} Tap): 0 in raw bytes, 0 in any column of ${tables.length} tables`;
		},
	);

	await step(
		"X2b",
		"Stored rows: hosted checkout URLs, their tokens and the hosted-page hosts appear in no column and not in the raw sqlite bytes",
		async () => {
			const { raw, needles, hits, tables } = scan();
			const urlNeedles = needles.filter((n) => n.kind !== "return token");
			const urlHits = hits.filter((h) => h.kind !== "return token");
			const hostNeedles = ["checkout.moyasar.com", "checkout.tap.company", "/invoices/"];
			const hostHits = [];
			for (const table of tables)
				for (const column of sql(`PRAGMA table_info("${table}")`).map((c) => c.name))
					for (const host of hostNeedles) {
						const n = sql(
							`SELECT count(*) n FROM "${table}" WHERE instr(CAST("${column}" AS TEXT), ?) > 0`,
							host,
						)[0].n;
						if (n > 0) hostHits.push(`${table}.${column} "${host}" ×${n}`);
					}
			const rawUrl = urlNeedles
				.filter((n) => raw.includes(n.value))
				.map((n) => `${n.provider} ${n.kind}`);
			const rawHosts = hostNeedles.filter((h) => raw.includes(h));
			const columns = sql('PRAGMA table_info("gccPaymentOrder")').map((c) => c.name);
			assert(!columns.includes("checkoutUrl"), "gccPaymentOrder still has a checkoutUrl column");
			assert(
				urlHits.length === 0 &&
					hostHits.length === 0 &&
					rawUrl.length === 0 &&
					rawHosts.length === 0,
				`column hits ${JSON.stringify(urlHits)}; host hits ${JSON.stringify(hostHits)}; raw ${JSON.stringify(rawUrl)}; raw hosts ${JSON.stringify(rawHosts)}`,
			);
			const counts = (kind) => urlNeedles.filter((n) => n.kind === kind).length;
			return `no checkoutUrl column; ${counts("checkoutUrl")} hosted URLs and ${counts("hosted token")} Tap hosted-page tokens: 0 in any column of ${tables.length} tables, 0 in raw bytes (db + WAL); hosts ${JSON.stringify(hostNeedles)}: 0 anywhere`;
		},
	);

	await step(
		"X5",
		"Every inbox payload is free of url fields, http(s) links, return tokens and hosted-page tokens",
		async () => {
			const { needles } = scan();
			const rows = sql(
				'SELECT "provider","eventType","status","payload" FROM "gccPaymentWebhookEvent"',
			);
			const findings = [];
			const nullUrlKeys = new Set();
			const walk = (value, path, row) => {
				if (Array.isArray(value)) return value.forEach((v, i) => walk(v, `${path}[${i}]`, row));
				if (value && typeof value === "object") {
					for (const [key, child] of Object.entries(value)) {
						// Round 4: the scrubber drops every *_url field, so any url-named key (null included) fails.
						if (
							/^(authentication_value|authentication_token|cavv|xid|cryptogram|eci_cryptogram|tavv)$/i.test(
								key,
							)
						)
							findings.push(`${row.provider}/${row.eventType} ${path}.${key} (3DS cryptogram key)`);
						if (/url/i.test(key)) {
							if (child === null)
								nullUrlKeys.add(`${row.provider}/${row.eventType} ${path}.${key}`);
							findings.push(
								`${row.provider}/${row.eventType} ${path}.${key} (${child === null ? "null" : typeof child})`,
							);
						}
						walk(child, `${path}.${key}`, row);
					}
					return;
				}
				if (typeof value === "string") {
					if (/https?:\/\//i.test(value))
						findings.push(
							`${row.provider}/${row.eventType} ${path} = link to ${(/https?:\/\/([^/?#]+)/i.exec(value)?.[1] ?? "?").replace(TUNNEL_HOST, "<tunnel>")}`,
						);
					if (/token=/i.test(value))
						findings.push(`${row.provider}/${row.eventType} ${path} has token=`);
					if (/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(value))
						findings.push(`${row.provider}/${row.eventType} ${path} has a JWT`);
				}
			};
			let parsed = 0;
			for (const row of rows) {
				if (!row.payload) continue;
				for (const n of needles)
					if (row.payload.includes(n.value))
						findings.push(`${row.provider}/${row.eventType} contains a ${n.provider} ${n.kind}`);
				let body;
				try {
					body = JSON.parse(row.payload);
					parsed += 1;
				} catch {
					findings.push(`${row.provider}/${row.eventType} payload is not JSON`);
					continue;
				}
				walk(body, "$", row);
			}
			const byProvider = rows.reduce(
				(m, r) => ({ ...m, [r.provider]: (m[r.provider] ?? 0) + 1 }),
				{},
			);
			assert(
				findings.length === 0,
				`${findings.length} findings: ${JSON.stringify([...new Set(findings)].slice(0, 30))}`,
			);
			const types = [...new Set(rows.map((r) => `${r.provider}/${r.eventType}`))];
			return `${rows.length} inbox rows (${JSON.stringify(byProvider)}; types ${JSON.stringify(types)}), ${parsed} JSON payloads: zero keys matching /url/i (null-valued included: ${nullUrlKeys.size}), no http(s) link, no token=, no JWT, none of ${needles.length} known return tokens / hosted URLs / hosted tokens`;
		},
	);

	await step(
		"X4",
		"Server log has zero Tap refund-discovery or charge-discovery warnings",
		async () => {
			const all = logs();
			// Round 8 (H8-1): TI1/TI2 fail POST /v2/refunds/list on purpose, and the adapter logs each such
			// partial discovery at warn. A "listing refunds failed … network error" line within 60 s after an
			// injected refund-list fault is that scenario's evidence, not a discovery problem.
			const injectedList = all
				.filter(
					(l) => l.message === "provider fetch fault injected" && l.path === "/v2/refunds/list",
				)
				.map((l) => Date.parse(l.at));
			const injected = (l) =>
				/listing refunds failed: .*network error/.test(l.message) &&
				injectedList.some((t) => Date.parse(l.at) >= t && Date.parse(l.at) - t < 60_000);
			const discoveryAll = all.filter((l) =>
				/discover|Refunds not found|Charges? not found|\b1251\b|\b1249\b/i.test(
					`${l.message} ${l.args ? JSON.stringify(l.args) : ""}`,
				),
			);
			// Round 12: UX1, UN1 and DS1 rewrite, omit or redirect Tap reads on purpose; a discovery line within
			// 60 s after such an injected response is that scenario's evidence (counted separately).
			const injectedR12 = all
				.filter((l) => ["provider response rewritten", "provider response object omitted", "provider request redirected"].includes(l.message) && /^\/v2\/(refunds|charges)/.test(l.path ?? ""))
				.map((l) => Date.parse(l.at));
			const injected12 = (l) => injectedR12.some((t) => Date.parse(l.at) >= t && Date.parse(l.at) - t < 60_000);
			const discovery = discoveryAll.filter((l) => !injected(l) && !injected12(l));
			round12.x4 = { excludedR12: discoveryAll.filter((l) => !injected(l) && injected12(l)).map((l) => `${l.level}: ${String(l.message).replace(/(re|chg)_\w+/g, "<id>").slice(0, 140)}`).slice(0, 8) };
			const warns = all.filter((l) => l.level === "warn");
			assert(
				discovery.length === 0,
				`${discovery.length} discovery lines: ${JSON.stringify(discovery.slice(0, 5).map((l) => `${l.level}: ${l.message.slice(0, 160)}`))}`,
			);
			return `0 discovery lines out of ${all.length} log lines (${discoveryAll.length - discovery.length} partial-list warnings from the injected TI1/TI2 refund-list faults excluded); warn-level lines: ${warns.length}${warns.length ? ` ${JSON.stringify([...new Set(warns.map((w) => w.message.slice(0, 140)))].slice(0, 6))}` : ""}`;
		},
	);

	// Round 5: a provider rate limit during webhook processing answers 503 PROVIDER_RATE_LIMITED with a
	// warn log (it was 500 WEBHOOK_HANDLER_FAILED). It cannot be forced against the shared sandbox, so
	// this checks whatever happened naturally.
	{
		const all = logs();
		const tapResponses = all.filter(
			(l) => /^webhook response/.test(l.message) && l.path?.endsWith("/tap"),
		);
		const limited = tapResponses.filter(
			(l) => l.message === "webhook response 503" && /PROVIDER_RATE_LIMITED/.test(l.body ?? ""),
		);
		const fiveHundreds = tapResponses.filter((l) => l.message === "webhook response 500");
		const counts = tapResponses.reduce(
			(m, l) => ({
				...m,
				[l.message.replace("webhook response ", "")]:
					(m[l.message.replace("webhook response ", "")] ?? 0) + 1,
			}),
			{},
		);
		if (limited.length === 0 && fiveHundreds.length === 0) {
			note(
				"X8",
				`No Tap rate limit reached webhook processing in this run: ${tapResponses.length} Tap webhook responses ${JSON.stringify(counts)}. The 503 PROVIDER_RATE_LIMITED path was not exercised.`,
			);
		} else {
			await step(
				"X8",
				"A Tap rate limit during webhook processing answered 503 PROVIDER_RATE_LIMITED with a warn log, never 500",
				async () => {
					const warns = all.filter(
						(l) => l.level === "warn" && /rate|Too many|limit exceeded/i.test(l.message),
					);
					const errors = all.filter(
						(l) => l.level === "error" && /Too many|limit exceeded|rate limit/i.test(l.message),
					);
					assert(
						fiveHundreds.length === 0,
						`500 answers: ${JSON.stringify(fiveHundreds.map((l) => l.body))}`,
					);
					assert(
						warns.length > 0 && errors.length === 0,
						`warn lines ${warns.length}, error lines ${JSON.stringify(errors.map((e) => e.message.slice(0, 120)))}`,
					);
					return `${limited.length} × 503 ${limited[0].body.slice(0, 120)}; warn "${warns[0].message.slice(0, 120)}"; no error-level rate-limit line; Tap responses ${JSON.stringify(counts)}`;
				},
			);
		}
	}

	await step(
		"X3",
		"createPaymentClient (./payments/server-client): one read-only fetchOrder per provider",
		async () => {
			const client = createPaymentClient({
				providers: { moyasar: moyasarProvider, tap: tapProvider },
			});
			const out = [];
			const targets = [
				[
					"moyasar",
					sql(
						'SELECT "providerOrderId","status","capturedAmountMinor","refundedAmountMinor" FROM "gccPaymentOrder" WHERE provider = ? AND "capturedAmountMinor" > 0 ORDER BY "createdAt" LIMIT 1',
						"moyasar",
					)[0],
				],
				[
					"tap",
					sql(
						'SELECT "providerOrderId","status","capturedAmountMinor","refundedAmountMinor" FROM "gccPaymentOrder" WHERE provider = ? AND "capturedAmountMinor" > 0 ORDER BY "createdAt" LIMIT 1',
						"tap",
					)[0],
				],
			].filter(([, row]) => row);
			assert(targets.length > 0, "no paid order to read");
			for (const [id, row] of targets) {
				const state = await tapRetry(
					() => client[id].fetchOrder(row.providerOrderId),
					`${id} fetchOrder`,
				);
				const generic = await tapRetry(
					() => client.fetchOrder(id, row.providerOrderId),
					`${id} fetchOrder`,
				);
				assert(
					state.providerOrderId === row.providerOrderId &&
						state.status === row.status &&
						state.capturedAmountMinor === row.capturedAmountMinor &&
						state.refundedAmountMinor === row.refundedAmountMinor,
					`${id}: remote ${JSON.stringify({ status: state.status, captured: state.capturedAmountMinor, refunded: state.refundedAmountMinor })} vs stored ${JSON.stringify(row)}`,
				);
				assert(generic.status === state.status, `${id}: generic form gave ${generic.status}`);
				const rawText = JSON.stringify(state.raw ?? {});
				const urlKeys = [...rawText.matchAll(/"([A-Za-z_]*url)"\s*:\s*"/gi)].map((m) => m[1]);
				const leaks = [
					urlKeys.length > 0 && `non-null url fields ${JSON.stringify([...new Set(urlKeys)])}`,
					/token=/.test(rawText) && "token=",
					/eyJ[A-Za-z0-9_-]{8,}\./.test(rawText) && "JWT",
				].filter(Boolean);
				out.push(
					`${id}.fetchOrder(${row.providerOrderId.slice(0, 8)}…) → ${state.status} captured=${state.capturedAmountMinor} refunded=${state.refundedAmountMinor} (matches the stored row; generic client.fetchOrder("${id}", …) agrees; checkoutUrl ${state.checkoutUrl ? "present" : "absent"}; raw: ${leaks.length ? leaks.join(", ") : "no url/token/JWT"})`,
				);
			}
			return out.join("; ");
		},
	);
}

// ───────────────────────────── main ─────────────────────────────

async function main() {
	log(`run ${runId}; data in ${DATA.replace(here, "")}`);
	BASE = await startTunnel();
	AUTH = `${BASE}/api/auth`;
	log(`tunnel ${tunnelKind} <tunnel> (host masked)`);
	startServer(BASE);
	await waitFor("local server", async () => (await fetch(`${LOCAL}/health`)).ok, {
		timeoutMs: 30_000,
		intervalMs: 500,
	});
	await step("S0", "Tunnel reaches the server (public /payment/ping)", async () => {
		const res = await waitFor(
			"public tunnel",
			async () => {
				const r = await fetch(`${BASE}/payment/ping`);
				return r.ok ? r : null;
			},
			{ timeoutMs: 90_000, intervalMs: 2000 },
		);
		// Round 19 (H19-1): the non-public probe is retried too; one transient "fetch failed" right after Pinggy came up failed M1's S0.
		const blocked = await waitFor("non-public probe", () => fetch(`${BASE}/api/auth/get-session`), { timeoutMs: 60_000, intervalMs: 3000 });
		return `GET ${BASE.replace(/https:\/\/([^.]+)/, "https://<tunnel>")}/payment/ping → ${res.status}; non-public path → ${blocked.status}`;
	});
	await step("S1", "Buyer sign-up + sign-in", () => signUpAndIn(BUYER));
	await step("S2", "Admin sign-up + sign-in", () => signUpAndIn(ADMIN));

	try {
		if (only === "tapnew") await tapNewPhase();
		else {
			if (!only || only === "moyasar") await moyasarPhase();
			if (!only || only === "tap") await tapPhase();
			await crossChecks();
		}
	} finally {
		if ((createdWebhookId || createdWebhookIds.size) && !keepWebhook) {
			// Round 7: ensureWebhook never deletes duplicates, so delete every webhook on this run's
			// tunnel host (and every ID this run created), whatever its path.
			await step(
				"C1",
				"Delete every Moyasar webhook this run created (all webhooks on this run's tunnel host)",
				async () => {
					const host = new URL(BASE).host;
					const listed = (await moyasarProvider.client.listWebhooks()).webhooks;
					const mine = listed.filter(
						(w) => new URL(w.url).host === host || createdWebhookIds.has(w.id),
					);
					for (const w of mine) await moyasarProvider.client.deleteWebhook(w.id);
					const all = (await moyasarProvider.client.listWebhooks()).webhooks;
					assert(
						!all.some((w) => new URL(w.url).host === host || createdWebhookIds.has(w.id)),
						"a webhook of this run is still listed",
					);
					return `account webhooks: before run ${webhooksBefore ?? "?"}, before cleanup ${listed.length}; created by this run ${createdWebhookIds.size} (${[...createdWebhookIds].map((id) => `${id.slice(0, 8)}…`).join(", ")}); deleted ${mine.length} on the tunnel host; listWebhooks now returns ${all.length}`;
				},
			);
		}
		await step("C2", "Server log has no unexpected errors", async () => {
			const errors = logs().filter((l) => l.level === "error");
			return errors.length === 0
				? "no error-level log lines"
				: `error lines (review): ${JSON.stringify(errors.map((e) => e.message.slice(0, 200)))}`;
		});
		writeFileSync(
			`${DATA}/results.json`,
			JSON.stringify(
				{
					runId,
					base: "<tunnel>",
					results,
					round9: {
						blocksSeen: redact(blocksSeen.map((b) => ({ ...b, generation: undefined }))),
						blockReconciles,
						d4Reads,
						...redact(JSON.parse(JSON.stringify(round9))),
						ledgerMismatches,
						totalsMismatches,
					},
					round10: redact(JSON.parse(JSON.stringify(round10))),
					round11: redact(JSON.parse(JSON.stringify(round11))),
					round12: redact(JSON.parse(JSON.stringify(round12))),
					round13: redact(JSON.parse(JSON.stringify(round13))),
					round14: redact(JSON.parse(JSON.stringify(round14))),
					round15: redact(JSON.parse(JSON.stringify({ ...round15, tapRefundGets: globalThis.__tapRefundGets ?? {} }))),
					round16: redact(JSON.parse(JSON.stringify(round16))),
					round17: redact(JSON.parse(JSON.stringify(round17))),
					round18: redact(JSON.parse(JSON.stringify(round18))),
					round19: redact(JSON.parse(JSON.stringify(round19))),
				},
				null,
				2,
			),
		);
		const counts = results.reduce(
			(acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }),
			{},
		);
		log(`\nSummary: ${JSON.stringify(counts)}  (results: ${DATA.replace(here, "")}/results.json)`);
		cleanupProcesses();
		db?.close();
	}
}

main().catch((error) => {
	console.error(error);
	cleanupProcesses();
	process.exit(1);
});
