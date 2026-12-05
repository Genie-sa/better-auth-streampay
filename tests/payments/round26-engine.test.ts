import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { decidableCapture } from "../../src/payments/plugins/capture-command";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, makeInstance } from "./_harness";

async function fixture(options?: Parameters<typeof makeInstance>[0]) {
	const t = await makeInstance(options);
	const id = String((await t.startCheckout({ orderReferenceId: "review26" })).body.providerOrderId);
	const provider = t.providers.fake;
	if (!provider) throw new Error("fixture provider missing");
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const capture = `pay_${id}`;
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
	const decide = (minor: number, generation?: string) =>
		post("resolve-capture", {
			captureId: capture,
			generation,
			capturedAmount: { currency: "SAR", amount: (minor / 100).toFixed(2) },
		});
	return { t, provider, id, capture, post, decide, ledger, split };
}

it("offers a floor-preserving decision when all settled refunds are final", () => {
	const range = decidableCapture({ provenMinor: 100, claimedMinor: 300 }, 400, 10000);
	expect(range.rejectable).toMatchObject({ fromMinor: 400 });
});

it("rejecting an impossible report without independent evidence adds only the required floor", () => {
	const range = decidableCapture({ provenMinor: 10001, claimedMinor: 10002 }, 125, 10000);
	expect(range.rejectable).toEqual({ fromMinor: 125, toMinor: 125 });
});

it("keeps the evidenced range when it intersects both accounting bounds", () => {
	expect(decidableCapture({ provenMinor: 100, claimedMinor: 800 }, 400, 700)).toEqual({
		decidable: { fromMinor: 400, toMinor: 700 },
	});
});

for (const voided of [true, false]) {
	it(`can restore an earlier decided gross capture after a downward amendment, voided = ${voided}`, async () => {
		const x = await fixture();
		x.t.gateway.pay(x.id, 600);
		expect((await x.post("reconcile")).status).toBe(200);
		vi.spyOn(x.provider, "fetchOrder").mockRejectedValueOnce(x.split(400, 700));
		await x.post("reconcile");
		const generation = x.ledger().discrepancy?.captures?.[x.capture]?.generation;
		expect((await x.decide(600, generation)).status).toBe(200);
		if (voided) {
			x.t.gateway.voidPayment(x.id);
			expect((await x.post("reconcile")).status).toBe(200);
		}
		const amend = (amount: string) =>
			x.post("amend-capture", {
				captureId: x.capture,
				decisionId: x.ledger().captureDecisions?.at(-1)?.id,
				capturedAmount: { currency: "SAR", amount },
				reason: "Matched the gross statement",
			});
		expect((await amend("4.00")).status).toBe(200);
		expect((await amend("6.00")).status).toBe(200);
		expect(x.t.orderRow().capturedAmountMinor).toBe(600);
	});
}

it("surfaces a later feasible capture after the operator rejected both impossible reports", async () => {
	const x = await fixture();
	vi.spyOn(x.provider, "fetchOrder").mockRejectedValueOnce(x.split(10001, 10002));
	await x.post("reconcile");
	const generation = x.ledger().discrepancy?.captures?.[x.capture]?.generation;
	expect((await x.decide(0, generation)).status).toBe(200);
	x.t.gateway.pay(x.id, 500);
	expect((await x.post("reconcile")).status).toBe(200);
	const captured = x.t.orderRow().capturedAmountMinor;
	const reported = x.ledger().discrepancy?.captures?.[x.capture]?.claimedMinor;
	expect(captured === 500 || reported === 500).toBe(true);
});

it("retains an independently feasible proof alongside an individually impossible capture", async () => {
	const x = await fixture();
	const conflict = (id: string, low: number, high: number) => ({
		id,
		currency: "SAR" as const,
		observations: [
			{ source: "detail" as const, status: "captured", capturedMinor: low },
			{ source: "list" as const, status: "paid", capturedMinor: high },
		],
	});
	vi.spyOn(x.provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "copies disagree", {
			scope: "order",
			captures: [conflict(x.capture, 400, 500), conflict("other", 10001, 10002)],
		}),
	);
	await x.post("reconcile");
	expect(x.ledger().discrepancy?.captures?.[x.capture]?.provenMinor).toBe(400);
	expect(x.t.orderRow().capturedAmountMinor).toBe(400);
});

it("returns the current disputed refunds after delivering a verification callback", async () => {
	const arrived = deferred(),
		release = deferred();
	const x = await fixture({
		webhooks: {
			onCaptured: async () => {
				arrived.resolve();
				await release.promise;
			},
		},
	});
	x.t.gateway.pay(x.id, 500);
	vi.spyOn(x.provider, "fetchRefund").mockImplementation(async (_id, refundId) => {
		if (refundId === "split") throw x.split(400, 600);
		return {
			kind: "refunded",
			id: refundId,
			state: "succeeded",
			currency: "SAR",
			amountMinor: 900,
		};
	});
	const verification = x.post("verify-refunds", { refundIds: ["split", "oversize"] });
	await arrived.promise;
	try {
		const base = x.t.gateway.snapshot(x.id);
		vi.spyOn(x.provider, "fetchOrder").mockResolvedValueOnce({
			...base,
			operations: [
				...(base.operations ?? []),
				{
					kind: "refunded",
					id: "frozen",
					state: "pending",
					amountMinor: 5,
					currency: "SAR",
					disputed: true,
				},
			],
		});
		vi.spyOn(x.provider, "fetchRefund").mockRejectedValue(new Error("unavailable"));
		await x.post("reconcile");
		const e = x.ledger().entries["fake:refunded:frozen"];
		expect(e?.kind === "refunded" && e.money?.disputed).toBe(true);
	} finally {
		release.resolve();
	}
	const result = await verification;
	expect(result.body.code).toBe("PROVIDER_DISCREPANCY");
	expect(result.body.disputedRefunds).toEqual(
		expect.arrayContaining([expect.objectContaining({ refundId: "frozen" })]),
	);
});

it("keeps both sources of the refused refund and books its sibling proof once", async () => {
	const x = await fixture();
	x.t.gateway.pay(x.id, 1000);
	const base = x.t.gateway.snapshot(x.id);
	const money = {
		kind: "refunded" as const,
		state: "succeeded" as const,
		id: "r",
		currency: "SAR" as const,
		amountMinor: 900,
	};
	vi.spyOn(x.provider, "fetchRefund").mockImplementation(async (_id, id) => {
		if (id === "split") throw x.split(500, 1000);
		return {
			...money,
			order: { ...base, refundedAmountMinor: 900, operations: [...(base.operations ?? []), money] },
		};
	});
	for (let attempt = 0; attempt < 2; attempt++) {
		expect((await x.post("verify-refunds", { refundIds: ["split", "r"] })).status).toBe(409);
		const observed = { state: "succeeded", amountMinor: 900 };
		expect(x.ledger().discrepancy?.refundEvidence?.r).toMatchObject({
			detail: observed,
			list: observed,
		});
		expect(x.t.orderRow().refundedAmountMinor).toBe(0);
		expect(x.t.orderRow().capturedAmountMinor).toBe(500);
		expect(x.t.callbacksOf("onCaptured")).toHaveLength(1);
	}
});

it("preserves each signed callback through repeated corrections to the same total", async () => {
	const x = await fixture();
	x.t.gateway.pay(x.id, 500);
	vi.spyOn(x.provider, "fetchOrder").mockRejectedValueOnce(x.split(400, 600));
	await x.post("reconcile");
	const generation = x.ledger().discrepancy?.captures?.[x.capture]?.generation;
	expect((await x.decide(500, generation)).status).toBe(200);
	const original = x.ledger().captureDecisions?.at(-1)?.id;
	for (const amount of ["4.00", "5.00", "4.00", "5.00"]) {
		const id = x.ledger().captureDecisions?.at(-1)?.id;
		const set = () =>
			x.post("amend-capture", {
				captureId: x.capture,
				decisionId: id,
				reason: "Reviewed statement",
				capturedAmount: { currency: "SAR", amount },
			});
		expect((await set()).body.capture).toBe("updated");
		expect((await set()).body.capture).toBe("unchanged");
	}
	expect((await x.decide(500, generation)).body.capture).toBe("unchanged");
	const old = await x.post("amend-capture", {
		captureId: x.capture,
		decisionId: original,
		reason: "Reviewed statement",
		capturedAmount: { currency: "SAR", amount: "4.00" },
	});
	expect(old.body.code).toBe("DECISION_STALE");
	const events = x.t.callbacksOf("onCaptured").map(
		(c) =>
			c.ctx as {
				callbackId: string;
				correction?: true;
				event: { amountMinor: number };
			},
	);
	expect(events.map((c) => c.event.amountMinor)).toEqual([400, 100, -100, 100, -100, 100]);
	expect(events.filter((c) => c.correction).map((c) => c.event.amountMinor)).toEqual([-100, -100]);
	expect(new Set(events.map((c) => c.callbackId)).size).toBe(events.length);
	expect(x.ledger().captureDecisions).toHaveLength(5);
});
