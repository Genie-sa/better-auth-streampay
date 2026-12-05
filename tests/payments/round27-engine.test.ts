import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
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

import { readCommands } from "../../src/payments/plugins/journals";
import type { TapRefund } from "../../src/payments/providers/tap/types";
import { tapApi } from "./_tap-api";

const sar = (n: number) => ({ currency: "SAR" as const, amount: (n / 100).toFixed(2) });
const conflict = (id: string, ...values: number[]) => ({
	id,
	currency: "SAR",
	observations: values.map((capturedMinor, i) => ({
		source: i ? ("list" as const) : ("detail" as const),
		status: "paid",
		capturedMinor,
	})),
});

for (const legacy of [false, true]) {
	it(`fresh 500 after a stored rejection, legacy = ${legacy}`, async () => {
		const x = await fixture();
		vi.spyOn(x.provider, "fetchOrder").mockRejectedValueOnce(x.split(10001, 10002));
		await x.post("reconcile");
		expect(
			(await x.decide(0, x.ledger().discrepancy?.captures?.[x.capture]?.generation)).status,
		).toBe(200);
		if (legacy) {
			const l = x.ledger();
			const e = l.entries[`fake:captured:${x.capture}`];
			if (e?.kind !== "captured" || !e.decision) throw Error("missing decision");
			delete e.decision.rejectedMinor;
			e.decision.coveredMinor = 10002;
			e.decision.reviewedMinor = 0;
			x.t.orderRow().appliedOperations = writeLedger(l);
		}
		x.t.gateway.pay(x.id, 500);
		expect((await x.post("reconcile")).status).toBe(200);
		expect(
			x.t.orderRow().capturedAmountMinor === 500 ||
				x.ledger().discrepancy?.captures?.[x.capture]?.claimedMinor === 500,
		).toBe(true);
	});
}

it("a repeated interior copy of a three-copy rejection stays decided", async () => {
	const x = await fixture();
	const fetch = vi.spyOn(x.provider, "fetchOrder");
	fetch.mockRejectedValueOnce(
		new PaymentProviderError("fake", "three copies", {
			captures: [conflict(x.capture, 10001, 10002, 10003)],
		}),
	);
	await x.post("reconcile");
	expect(
		(await x.decide(0, x.ledger().discrepancy?.captures?.[x.capture]?.generation)).status,
	).toBe(200);
	fetch.mockRejectedValueOnce(x.split(10001, 10002));
	await x.post("reconcile");
	expect(x.ledger().discrepancy?.captures?.[x.capture]).toBeUndefined();
});

it("an amendment down from a manual amount cannot swallow a new report after rejection", async () => {
	const x = await fixture();
	vi.spyOn(x.provider, "fetchOrder").mockRejectedValueOnce(x.split(10001, 10002));
	await x.post("reconcile");
	await x.decide(0, x.ledger().discrepancy?.captures?.[x.capture]?.generation);
	for (const amount of [800, 100])
		expect(
			(
				await x.post("amend-capture", {
					captureId: x.capture,
					decisionId: x.ledger().captureDecisions?.at(-1)?.id,
					capturedAmount: sar(amount),
					reason: "Bank statement correction",
				})
			).status,
		).toBe(200);
	x.t.gateway.pay(x.id, 500);
	await x.post("reconcile");
	expect(
		x.t.orderRow().capturedAmountMinor === 500 ||
			x.ledger().discrepancy?.captures?.[x.capture]?.claimedMinor === 500,
	).toBe(true);
});

it("a proof already covered by a decision does not consume room for a different proof", async () => {
	const x = await fixture();
	const read = vi.spyOn(x.provider, "fetchOrder");
	const raise = async (...captures: ReturnType<typeof conflict>[]) => {
		read.mockRejectedValueOnce(new PaymentProviderError("fake", "copy disagreement", { captures }));
		await x.post("reconcile");
	};
	await raise(conflict(x.capture, 5000, 7000));
	await x.decide(5000, x.ledger().discrepancy?.captures?.[x.capture]?.generation);
	expect(
		(
			await x.post("amend-capture", {
				captureId: x.capture,
				decisionId: x.ledger().captureDecisions?.at(-1)?.id,
				capturedAmount: sar(1000),
				reason: "Matched the statement",
			})
		).status,
	).toBe(200);
	for (let i = 0; i < 2; i++)
		await raise(conflict(x.capture, 5000, 7000), conflict("second", 6000, 6100));
	expect(x.ledger().discrepancy?.captures?.[x.capture]).toBeUndefined();
	expect(x.ledger().discrepancy?.captures?.second?.provenMinor).toBe(6000);
	expect(x.t.orderRow().capturedAmountMinor).toBe(7000);
});

it("a pending receipt cannot require an operator to release money still in flight", async () => {
	const x = await fixture();
	x.t.gateway.pay(x.id, 500);
	await x.post("reconcile");
	x.t.gateway.refundMode = "pending";
	const answer = await x.post("refund", { merchantRefundId: "open", totalAmount: sar(400) });
	expect(answer.status).toBe(200);
	// Changed in round 27: the provider keeps showing the disagreeing copies (`mockRejectedValue`, not
	// `Once`). With a single rejection, resolve-refund's own order read reports the real 500 capture,
	// which is new evidence: it changes the dispute's generation (engine blocker 2), so the token read
	// here would rightly be stale, and the 500 claim would make 400 decidable without any rejection.
	vi.spyOn(x.provider, "fetchOrder").mockRejectedValue(x.split(100, 300));
	await x.post("reconcile");
	const gen = x.ledger().discrepancy?.captures?.[x.capture]?.generation;
	expect(
		(await x.post("resolve-refund", { refundId: answer.body.refundId, settledAmount: sar(0) }))
			.status,
	).toBe(400);
	expect(
		(await x.post("resolve-refund", { refundId: answer.body.refundId, settledAmount: sar(200) }))
			.status,
	).toBe(200);
	expect(x.t.orderRow().pendingRefundAmountMinor).toBe(400);
	expect((await x.decide(400, gen)).status).toBe(200);
	expect(x.t.orderRow().pendingRefundAmountMinor).toBe(400);
});

for (const matching of [false, true]) {
	it(`Tap refresh with list key and matching owner detail = ${matching}`, async () => {
		const api = tapApi();
		const t = await makeInstance({
			providers: { tap: api.provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: sar(1050),
					description: "Account review",
					customer: { name: "Test buyer", email: "test@example.com" },
				}),
			},
		});
		expect((await t.startCheckout({ provider: "tap", orderReferenceId: "r27" })).status).toBe(200);
		api.show("charge-captured-sar");
		const id = api.lastId();
		const refresh = () =>
			t.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: t.user });
		expect((await refresh()).status).toBe(200);
		let stated: TapRefund["reference"];
		api.onRefund = (body) => {
			stated = body.reference as TapRefund["reference"];
			throw Error("lost reply");
		};
		const apply = () =>
			t.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
				headers: t.adminHeaders,
				body: { merchantRefundId: "r27-refund", totalAmount: sar(100) },
			});
		await apply();
		const journal = () => readCommands(String(t.orderRow().moneyCommands));
		expect(journal()[0]?.state).toBe("pending");
		api.refundOnProvider(1, matching ? { ...stated } : { idempotent: "dashboard" });
		const list = api.provider.client.listRefunds.bind(api.provider.client);
		vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (args) => {
			const page = await list(args);
			return { ...page, refunds: page.refunds.map((r) => ({ ...r, reference: stated })) };
		});
		const lookup = await api.provider.findRefund(
			id,
			{ idempotencyKey: String(stated?.idempotent), currency: "SAR", amountMinor: 100 },
			{ logger: { warn() {}, error() {}, info() {}, debug() {} } },
		);
		expect(lookup.status).toBe(matching ? "found" : "inconclusive");
		expect((await refresh()).status).toBe(200);
		expect(t.orderRow().refundedAmountMinor).toBe(100);
		expect(journal()[0]?.state).toBe(matching ? "completed" : "pending");
	});
}

it("a new feasible capture before rejection invalidates the rejection token", async () => {
	const x = await fixture();
	vi.spyOn(x.provider, "fetchOrder").mockRejectedValueOnce(x.split(10001, 10002));
	await x.post("reconcile");
	const old = x.ledger().discrepancy?.captures?.[x.capture]?.generation;
	x.t.gateway.pay(x.id, 500);
	expect((await x.post("reconcile")).status).toBe(200);
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
	const answer = await x.decide(0, old);
	expect(answer.body.code).toBe("DECISION_STALE");
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
});

it("a new middle observation can fit after capacity becomes available", async () => {
	const x = await fixture();
	const read = vi.spyOn(x.provider, "fetchOrder");
	const raise = async (id: string, ...amounts: number[]) => {
		read.mockRejectedValueOnce(
			new PaymentProviderError("fake", "copies", { captures: [conflict(id, ...amounts)] }),
		);
		await x.post("reconcile");
	};
	await raise(x.capture, 5000, 5100);
	expect(
		(await x.decide(5000, x.ledger().discrepancy?.captures?.[x.capture]?.generation)).status,
	).toBe(200);
	const firstDecision = x.ledger().captureDecisions?.at(-1)?.id;
	await raise("other", 6000, 8000);
	expect(
		(
			await x.post("resolve-capture", {
				captureId: "other",
				generation: x.ledger().discrepancy?.captures?.other?.generation,
				capturedAmount: sar(0),
			})
		).status,
	).toBe(200);
	expect(
		(
			await x.post("amend-capture", {
				captureId: x.capture,
				decisionId: firstDecision,
				capturedAmount: sar(1000),
				reason: "Statement verified",
			})
		).status,
	).toBe(200);
	await raise("other", 6000, 7000, 8000);
	expect(x.ledger().discrepancy?.captures?.other).toBeDefined();
});

it("returns the saved refund when the sweep wins a failed inline lookup", async () => {
	const x = await fixture();
	x.t.gateway.pay(x.id, 500);
	await x.post("reconcile");
	const native = {
		id: "native",
		kind: "refunded" as const,
		state: "succeeded" as const,
		currency: "SAR" as const,
		amountMinor: 100,
	};
	const send = vi.spyOn(x.provider, "refund").mockImplementationOnce(async () => {
		x.t.gateway.order(x.id).operations.push(native);
		throw new PaymentProviderError("fake", "capture copies", {
			order: x.t.gateway.snapshot(x.id),
			captures: x.split(300, 500).captures,
		});
	});
	const entered = deferred(),
		resume = deferred();
	vi.spyOn(x.provider, "findRefund")
		.mockImplementationOnce(async () => {
			entered.resolve();
			await resume.promise;
			throw new PaymentProviderError("fake", "inconsistent lookup", { discrepancy: true });
		})
		.mockImplementation(async (_id, request) => ({
			status: "found",
			operation: { ...native, requestKey: request.idempotencyKey },
		}));
	const call = x.post("refund", { merchantRefundId: "racing", totalAmount: sar(100) });
	await entered.promise;
	try {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 86400000);
		expect((await x.t.sweep()).commands.settled).toBe(1);
	} finally {
		vi.useRealTimers();
		resume.resolve();
	}
	const answer = await call;
	expect(send).toHaveBeenCalledTimes(1);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]?.state).toBe("completed");
	expect([answer.status, answer.body.refundId]).toEqual([200, "native"]);
});
