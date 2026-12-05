/**
 * Round 27, engine blocker 6 and Neon review important 1: the refund floor of a disputed capture,
 * split into what an operator can release and what only the provider moves.
 *
 * - A grid over `decidableCapture` and `captureBelowRefundsMessage`: every state offers at least one
 *   valid operator action (a range, a rejection, or a release no larger than what can be released),
 *   `releasableMinor` is present whenever the 409 asks for a release, and every number the 409 message
 *   states is a field of its scope (or the difference it names).
 * - Through the endpoints: a hold an operator can release (an unresolved refund command) answers 409
 *   with `releasableMinor` and a message built from the same scope, and releasing it brings a decision
 *   back; a refund the provider still shows pending leaves the floor-preserving rejection, and later
 *   amendments stay at or above the floor it preserves.
 */
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type {
	PaymentMoneyOperation,
	PaymentOrderDisputedCapture,
	PaymentOrderState,
} from "../../src/payments/core/types";
import {
	type CaptureDecisionScope,
	captureBelowRefundsMessage,
	decidableCapture,
} from "../../src/payments/plugins/capture-command";
import { readLedger } from "../../src/payments/plugins/ledger";
import { makeInstance } from "./_harness";

const GRID = [0, 100, 200, 300, 400, 500, 600, 700];

it("offers a valid action in every floor state, and the 409 states only its scope's numbers", () => {
	let states = 0;
	for (const proven of GRID)
		for (const claimed of GRID.filter((value) => value >= proven))
			for (const ceiling of GRID)
				for (const floor of GRID)
					for (const fixed of GRID.filter((value) => value <= floor)) {
						states++;
						const disputed = { provenMinor: proven, claimedMinor: claimed };
						const range = decidableCapture(disputed, floor, ceiling, fixed);
						const label = JSON.stringify({ proven, claimed, ceiling, floor, fixed, range });
						const kinds = [
							range.decidable !== null,
							range.rejectable !== undefined,
							range.shortfallMinor !== undefined,
						].filter(Boolean);
						expect(kinds, label).toHaveLength(1);
						if (range.decidable) {
							expect(range.decidable.fromMinor, label).toBe(Math.max(proven, floor));
							expect(range.decidable.toMinor, label).toBe(Math.min(claimed, ceiling));
							expect(range.decidable.fromMinor, label).toBeLessThanOrEqual(range.decidable.toMinor);
							continue;
						}
						if (range.rejectable) {
							// The rejection books exactly the floor, which the order can capture, and only when no
							// copy can be booked whatever is released.
							expect(range.rejectable, label).toEqual({ fromMinor: floor, toMinor: floor });
							expect(floor, label).toBeLessThanOrEqual(ceiling);
							expect(proven > ceiling || fixed > Math.min(claimed, ceiling), label).toBe(true);
							continue;
						}
						// A 409 asks for a release: it always says how much can be released.
						const short = range.shortfallMinor ?? 0;
						expect(short, label).toBeGreaterThan(0);
						expect(range.releasableMinor, label).toBe(floor - fixed);
						const releasable = range.releasableMinor ?? 0;
						const waiting = range.awaitingProviderMinor ?? 0;
						// What a release cannot clear waits for the provider; it is only ever the part of the floor
						// beyond the ceiling that no operator can release.
						expect(short, label).toBe(Math.min(short, releasable) + waiting);
						if (waiting > 0) expect(waiting, label).toBe(fixed - ceiling);
						// Releasing what the 409 asks for leaves a range or a rejection, unless the provider must
						// still move refunds above the ceiling.
						const after = decidableCapture(
							disputed,
							floor - Math.min(short, releasable),
							ceiling,
							fixed,
						);
						if (waiting === 0)
							expect(after.decidable !== null || after.rejectable !== undefined, label).toBe(true);
						else expect(after.awaitingProviderMinor, label).toBe(waiting);
						const scope: CaptureDecisionScope = {
							captureId: "pay-grid",
							generation: "gen",
							provenMinor: proven,
							claimedMinor: claimed,
							observedMinor: [...new Set([proven, claimed])],
							bookedMinor: 0,
							refundFloorMinor: floor,
							ceilingMinor: ceiling,
							...range,
						};
						const message = captureBelowRefundsMessage(scope);
						const allowed = new Set([
							floor,
							short,
							floor - short,
							ceiling,
							proven,
							claimed,
							releasable,
							Math.min(short, releasable),
							waiting,
						]);
						for (const number of message.match(/\d+/g) ?? [])
							expect(allowed.has(Number(number)), `${number} in ${message}`).toBe(true);
						expect(message).toContain(`need ${floor} minor units`);
						expect(message).toContain(`${short} more than the ${floor - short}`);
						expect(message).toContain(`can capture ${ceiling} for it`);
						expect(message).toContain(`claim ${proven} to ${claimed}`);
						if (Math.min(short, releasable) > 0) {
							// Rewritten expectation (fixer, round 28, Neon R27 N1): the message now says "refund
							// reservations an operator can release".
							expect(message).toContain(
								`${releasable} of that floor is held by refund reservations`,
							);
							expect(message).toContain(`release at least ${Math.min(short, releasable)} of them`);
						} else expect(message).toContain("nothing of that floor can be released");
						if (waiting > 0) expect(message).toContain(`the other ${waiting} is held by refunds`);
						else expect(message).not.toContain("the other");
					}
	expect(states).toBeGreaterThan(1000);
});

// Neon review important 1, the reported combination: unbookable evidence (settled refunds above every
// claim) with a releasable hold that lifts the floor above the ceiling. The 409 names the releasable
// hold and the order's ceiling, never "0 releasable" or the claim as the cap.
it("names the releasable hold when unbookable evidence meets a floor above the ceiling", () => {
	const range = decidableCapture({ provenMinor: 2000, claimedMinor: 5000 }, 11000, 10000, 6000);
	expect(range).toEqual({ decidable: null, shortfallMinor: 1000, releasableMinor: 5000 });
	const message = captureBelowRefundsMessage({
		captureId: "pay-neon",
		generation: "gen",
		provenMinor: 2000,
		claimedMinor: 5000,
		observedMinor: [2000, 5000],
		bookedMinor: 10000,
		refundFloorMinor: 11000,
		ceilingMinor: 10000,
		...range,
	});
	expect(message).toContain("need 11000 minor units of capture pay-neon, 1000 more than the 10000");
	// Rewritten expectation (fixer, round 28, Neon R27 N1): "refund reservations an operator can release".
	expect(message).toContain(
		"5000 of that floor is held by refund reservations an operator can release",
	);
	expect(message).toContain("release at least 1000 of them");
	// Released, the floor fits the ceiling and the evidence can be rejected at it.
	expect(
		decidableCapture({ provenMinor: 2000, claimedMinor: 5000 }, 10000, 10000, 6000).rejectable,
	).toEqual({ fromMinor: 10000, toMinor: 10000 });
});

const sar = (minor: number) => ({ currency: "SAR", amount: (minor / 100).toFixed(2) });

async function fixture() {
	const t = await makeInstance();
	const id = String(
		(await t.startCheckout({ orderReferenceId: "floors-27" })).body.providerOrderId,
	);
	const provider = t.providers.fake;
	if (!provider) throw new Error("fixture provider missing");
	const capture = `pay_${id}`;
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const split = (low: number, high: number) =>
		new PaymentProviderError("fake", "capture copies disagree", {
			scope: "order",
			captures: [
				{
					id: capture,
					currency: "SAR",
					observations: [
						{ source: "detail", status: "captured", capturedMinor: low },
						{ source: "list", status: "paid", capturedMinor: high },
					],
				},
			],
		});
	const scope = async () =>
		(
			(await t.http("GET", `/gcc-payments/admin/orders/${id}`, { headers: t.adminHeaders }))
				.body as { discrepancy?: { captures?: Record<string, PaymentOrderDisputedCapture> } | null }
		).discrepancy?.captures?.[capture];
	const decide = (minor: number, generation?: string) =>
		post("resolve-capture", { captureId: capture, generation, capturedAmount: sar(minor) });
	return { t, id, provider, capture, post, ledger, split, scope, decide };
}

it("answers 409 with the releasable hold, and releasing it brings a decision back", async () => {
	const m = await fixture();
	m.t.gateway.pay(m.id, 600);
	expect((await m.post("reconcile")).status).toBe(200);
	// The refund's reply is lost: its command stays unresolved, a hold an operator can release.
	m.t.gateway.refundMode = "dropped";
	const lost = await m.post("refund", { merchantRefundId: "floor-27", totalAmount: sar(500) });
	expect(lost.status).toBe(409);
	vi.spyOn(m.provider, "fetchOrder").mockRejectedValueOnce(m.split(100, 300));
	await m.post("reconcile");
	const advertised = await m.scope();
	if (!advertised) throw new Error("the view shows no disputed capture");
	expect(advertised).toMatchObject({
		decidable: null,
		refundFloorMinor: 500,
		shortfallMinor: 200,
		releasableMinor: 500,
	});
	expect(advertised.rejectable).toBeUndefined();
	const refused = await m.decide(300, advertised.generation);
	expect([refused.status, refused.body.code]).toEqual([409, "CAPTURE_BELOW_REFUNDS"]);
	const body = refused.body.scope as CaptureDecisionScope;
	expect(body).toMatchObject({ shortfallMinor: 200, releasableMinor: 500 });
	expect(refused.body.message).toBe(captureBelowRefundsMessage(body));
	expect(String(refused.body.message)).toContain("release at least 200 of them");
	// The operator releases the hold: the refund was never applied.
	m.t.ageCommands();
	const released = await m.post("resolve-command", {
		commandId: lost.body.commandId,
		outcome: "not_applied",
	});
	expect(released.status).toBe(200);
	// The release reads the order again, and the provider's 600 joins the dispute's observed values.
	const after = await m.scope();
	expect(after?.observedMinor).toEqual([100, 300, 600]);
	expect(after?.decidable).toEqual({ fromMinor: 100, toMinor: 600 });
	expect(after?.shortfallMinor).toBeUndefined();
	expect((await m.decide(300, after?.generation)).status).toBe(200);
	expect(m.t.orderRow().capturedAmountMinor).toBe(300);
	expect(m.ledger().discrepancy?.captures?.[m.capture]).toBeUndefined();
});

it("keeps amendments of a provider-held rejection at or above the floor it preserved", async () => {
	const t = await makeInstance();
	const id = String(
		(await t.startCheckout({ orderReferenceId: "floors-27b" })).body.providerOrderId,
	);
	t.gateway.pay(id, 500);
	const p = t.providers.fake;
	if (!p) throw new Error("missing fixture provider");
	const capId = `pay_${id}`;
	const pending: PaymentMoneyOperation = {
		id: "receipt",
		kind: "refunded",
		state: "pending",
		currency: "SAR",
		amountMinor: 400,
	};
	const statement: PaymentOrderState = {
		...t.gateway.snapshot(id),
		capturedAmountMinor: 500,
		refundedAmountMinor: 0,
		operations: [{ kind: "captured", id: capId, currency: "SAR", amountMinor: 500 }, pending],
	};
	const fetch = vi.spyOn(p, "fetchOrder").mockResolvedValue(statement);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	expect((await post("reconcile")).status).toBe(200);
	fetch.mockRejectedValueOnce(
		new PaymentProviderError("fake", "capture copies disagree", {
			scope: "order",
			captures: [
				{
					id: capId,
					currency: "SAR",
					observations: [
						{ source: "list", status: "paid", capturedMinor: 300 },
						{ source: "detail", status: "captured", capturedMinor: 100 },
					],
				},
			],
		}),
	);
	await post("reconcile");
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const generation = ledger().discrepancy?.captures?.[capId]?.generation;
	const decided = await post("resolve-capture", {
		captureId: capId,
		generation,
		capturedAmount: sar(400),
	});
	expect(decided.status).toBe(200);
	const rejection = ledger().captureDecisions?.at(-1);
	expect(rejection).toMatchObject({ rejectedEvidence: true, refundFloorMinor: 400 });
	const amend = (minor: number) =>
		post("amend-capture", {
			captureId: capId,
			decisionId: ledger().captureDecisions?.at(-1)?.id,
			capturedAmount: sar(minor),
			reason: "Matched the settlement statement",
		});
	const below = await amend(300);
	expect([below.status, below.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	expect(String(below.body.message)).toContain("at least the 400 minor units");
	expect(t.orderRow().capturedAmountMinor).toBe(400);
	expect((await amend(450)).status).toBe(200);
	expect(t.orderRow().capturedAmountMinor).toBe(450);
});
