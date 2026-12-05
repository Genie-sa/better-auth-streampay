import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, FakeGateway, fakeProvider, makeInstance, settledCheckout } from "./_harness";

function split(id: string, low = 500, high = 1000) {
	return new PaymentProviderError("fake", "capture copies differ", {
		scope: "order",
		captures: [
			{
				id,
				currency: "SAR",
				observations: [
					{ source: "list", status: "paid", capturedMinor: high },
					{ source: "detail", status: "captured", capturedMinor: low },
				],
			},
		],
	});
}

type Instance = Awaited<ReturnType<typeof makeInstance>>;
function providerOf(t: Instance) {
	const p = t.providers.fake;
	if (!p) throw new Error("missing fixture provider");
	return p;
}
function post(t: Instance, id: string, action: string, body: Record<string, unknown> = {}) {
	return t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, {
		headers: t.adminHeaders,
		body,
	});
}

it("a create reply after adoption and confirmation keeps the confirmed capture", async () => {
	const t = await makeInstance();
	const p = providerOf(t);
	const create = p.createCheckout.bind(p);
	const started = deferred(),
		finish = deferred();
	vi.spyOn(p, "createCheckout").mockImplementation(async (...args) => {
		const result = await create(...args);
		const id = result.providerOrderId;
		t.gateway.pay(id, 500);
		const fresh = t.gateway.snapshot(id);
		const stale = {
			...fresh,
			capturedAmountMinor: 1000,
			operations: fresh.operations?.map((op) => ({ ...op, amountMinor: 1000 })) ?? [],
		};
		started.resolve();
		await finish.promise;
		return { ...result, order: stale };
	});
	const checkout = t.startCheckout({ orderReferenceId: "early-confirm" });
	await started.promise;
	const id = t.gateway.last().providerOrderId,
		capture = `pay_${id}`;
	try {
		expect(
			(await t.webhook({ type: "paid", orderId: id, orderReferenceId: "early-confirm" })).status,
		).toBe(200);
		vi.spyOn(p, "fetchOrder")
			.mockRejectedValueOnce(split(capture))
			.mockResolvedValue({ ...t.gateway.snapshot(id), corroboratedCaptures: [capture] });
		await post(t, id, "reconcile");
		expect(
			readLedger(String(t.orderRow().appliedOperations)).discrepancy?.captures?.[capture],
		).toBeDefined();
		expect((await post(t, id, "reconcile")).status).toBe(200);
		expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toBeUndefined();
	} finally {
		finish.resolve();
	}
	expect((await checkout).status).toBe(200);
	expect([t.orderRow().capturedAmountMinor, t.callbacksOf("onCaptured").length]).toEqual([500, 1]);
});

it.each([
	false,
	true,
])("a typed block books its independent proven capture when another item is rejected = %s", async (rejected) => {
	const t = await makeInstance();
	const created = await t.startCheckout({ orderReferenceId: "batch" });
	const id = String(created.body.providerOrderId),
		capture = `pay_${id}`;
	vi.spyOn(providerOf(t), "fetchRefund").mockImplementation(async (_order, refund) => {
		if (refund === "split") throw split(capture);
		return { kind: "refunded", id: refund, currency: "SAR", state: "succeeded", amountMinor: 900 };
	});
	const verify = () =>
		post(t, id, "verify-refunds", { refundIds: rejected ? ["split", "too-large"] : ["split"] });
	await verify();
	await verify();
	expect(
		readLedger(String(t.orderRow().appliedOperations)).discrepancy?.captures?.[capture]
			?.provenMinor,
	).toBe(500);
	expect(t.orderRow().refundedAmountMinor).toBe(0);
	expect([t.orderRow().capturedAmountMinor, t.callbacksOf("onCaptured").length]).toEqual([500, 1]);
});

it("a thrown void attachment that completes the journal answers the saved result", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	vi.spyOn(providerOf(t), "voidPayment").mockImplementation(async () => {
		t.gateway.voidPayment(id);
		throw new PaymentProviderError("fake", "follow-up failed", { order: t.gateway.snapshot(id) });
	});
	const first = await post(t, id, "void");
	const journal = readCommands(String(t.orderRow().moneyCommands));
	expect(journal[0]?.state).toBe("completed");
	const retry = await post(t, id, "void");
	expect([first.status, first.body.voidId, t.callbacksOf("onVoided").length]).toEqual([
		200,
		retry.body.voidId,
		1,
	]);
});

it.each([
	false,
	true,
])("a thrown keyed refund attachment answers the saved result on resend = %s", async (resend) => {
	const gateway = new FakeGateway();
	const fake = fakeProvider("fake", gateway, { capabilities: { multipleRefunds: false } });
	const t = await makeInstance({ gateway, providers: { fake } });
	const { providerOrderId: id } = await settledCheckout(t);
	const send = fake.refund.bind(fake);
	const refund = vi.spyOn(fake, "refund");
	if (resend) refund.mockRejectedValueOnce(new Error("timeout"));
	refund.mockImplementation(async (...args) => {
		const result = await send(...args);
		const seen = gateway.snapshot(id);
		throw new PaymentProviderError("fake", "later lookup failed", {
			order: {
				...seen,
				operations:
					seen.operations?.map((op) =>
						op.id === result.refundId ? { ...op, requestKey: args[1].idempotencyKey } : op,
					) ?? [],
			},
		});
	});
	const request = () =>
		post(t, id, "refund", {
			merchantRefundId: "attached",
			totalAmount: { currency: "SAR", amount: "1.25" },
		});
	if (resend) {
		expect((await request()).status).toBe(409);
		t.ageCommands();
	}
	const answer = await request();
	expect(readCommands(String(t.orderRow().moneyCommands))[0]?.state).toBe("completed");
	const retry = await request();
	expect([
		answer.status,
		answer.body.refundId,
		t.orderRow().refundedAmountMinor,
		t.callbacksOf("onRefunded").length,
	]).toEqual([200, retry.body.refundId, 125, 1]);
});

it.each([
	"void",
	"cancel",
])("a successful %s verification read cannot restore an old capture", async (action) => {
	const t = await makeInstance();
	const created = await t.startCheckout({ orderReferenceId: "verify-command" });
	const id = String(created.body.providerOrderId),
		cap = `pay_${id}`;
	const p = providerOf(t);
	if (action === "void") {
		t.gateway.pay(id, 500);
		await post(t, id, "reconcile");
		vi.spyOn(p, "voidPayment").mockResolvedValue({
			providerOrderId: id,
			status: "voided",
			raw: {},
		});
	} else {
		vi.spyOn(p, "cancelCheckout").mockResolvedValue({
			providerOrderId: id,
			status: "canceled",
			raw: {},
		});
		t.gateway.pay(id, 500);
	}
	const current = t.gateway.snapshot(id),
		start = deferred(),
		finish = deferred();
	const fetch = vi.spyOn(p, "fetchOrder").mockImplementationOnce(async () => {
		start.resolve();
		await finish.promise;
		const operations = [
			{ kind: "captured" as const, id: cap, amountMinor: 1000, currency: "SAR" as const },
		];
		if (action === "cancel") return { ...current, capturedAmountMinor: 1000, operations };
		return {
			...current,
			status: "voided",
			capturedAmountMinor: 1000,
			voidedAmountMinor: 500,
			operations: [
				...operations,
				{ kind: "voided", id: "reversal", amountMinor: 500, currency: "SAR" },
			],
		};
	});
	const command = post(t, id, action);
	await start.promise;
	try {
		fetch
			.mockRejectedValueOnce(split(cap))
			.mockResolvedValue({ ...current, corroboratedCaptures: [cap] });
		await post(t, id, "reconcile");
		expect((await post(t, id, "reconcile")).status).toBe(200);
		expect(t.orderRow().capturedAmountMinor).toBe(500);
		expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toBeUndefined();
	} finally {
		finish.resolve();
	}
	expect((await command).status).toBe(200);
	expect([t.orderRow().capturedAmountMinor, t.callbacksOf("onCaptured").length]).toEqual([500, 1]);
});

it("a sibling-only zero cannot lower a range when the primary omitted that capture", async () => {
	const t = await makeInstance(),
		p = providerOf(t);
	const created = await t.startCheckout({ orderReferenceId: "sibling" });
	const id = String(created.body.providerOrderId),
		cap = `pay_${id}`;
	t.gateway.pay(id, 500);
	const base = t.gateway.snapshot(id);
	const pending = {
		kind: "refunded" as const,
		id: "r",
		amountMinor: 50,
		currency: "SAR" as const,
		state: "pending" as const,
	};
	const fetch = vi
		.spyOn(p, "fetchOrder")
		.mockResolvedValue({ ...base, operations: [...(base.operations ?? []), pending] });
	await post(t, id, "reconcile");
	fetch.mockRejectedValueOnce(split(cap));
	await post(t, id, "reconcile");
	fetch.mockResolvedValue({
		...base,
		status: "new",
		capturedAmountMinor: 0,
		corroboratedCaptures: [cap],
		operations: [pending],
	});
	vi.spyOn(p, "fetchRefund").mockResolvedValue({
		...pending,
		order: {
			...base,
			capturedAmountMinor: 0,
			operations: [{ kind: "captured", id: cap, amountMinor: 0, currency: "SAR" }, pending],
		},
	});
	expect((await post(t, id, "reconcile")).status).toBe(200);
	expect(
		readLedger(String(t.orderRow().appliedOperations)).discrepancy?.captures?.[cap]?.provenMinor,
	).toBe(500);
});

it("a cancel that throws after observing cancellation answers the completed journal", async () => {
	const t = await makeInstance(),
		p = providerOf(t);
	const id = String(
		(await t.startCheckout({ orderReferenceId: "cancel-throw" })).body.providerOrderId,
	);
	vi.spyOn(p, "cancelCheckout").mockImplementation(async () => {
		t.gateway.setStatus(id, "canceled");
		throw new PaymentProviderError("fake", "later read failed", { order: t.gateway.snapshot(id) });
	});
	const first = await post(t, id, "cancel");
	expect(readCommands(String(t.orderRow().moneyCommands))[0]?.state).toBe("completed");
	const retry = await post(t, id, "cancel");
	expect([first.status, first.body.status, t.callbacksOf("onCanceled").length]).toEqual([
		200,
		retry.body.status,
		1,
	]);
});

it("retained-only growth rotates the partial extension token and exact retries save no new decision", async () => {
	const t = await makeInstance(),
		p = providerOf(t);
	const { providerOrderId: id } = await settledCheckout(t);
	const base = t.gateway.snapshot(id);
	const operation = (state: "succeeded" | "pending", amountMinor: number) => ({
		id: "r",
		kind: "refunded" as const,
		currency: "SAR" as const,
		state,
		amountMinor,
	});
	vi.spyOn(p, "fetchRefund").mockResolvedValue({
		...operation("succeeded", 25),
		order: { ...base, operations: [...(base.operations ?? []), operation("pending", 125)] },
	});
	const resolve = (generation?: string) =>
		post(t, id, "resolve-refund", {
			refundId: "r",
			settledAmount: { amount: "0.25", currency: "SAR" },
			generation,
		});
	const raise = async (amount: number) => {
		vi.spyOn(p, "fetchOrder").mockRejectedValueOnce(
			new PaymentProviderError("fake", "rejected", {
				discrepancy: true,
				evidence: [{ operation: operation("pending", amount), source: "list" }],
			}),
		);
		await post(t, id, "reconcile");
	};
	expect((await post(t, id, "verify-refunds", { refundIds: ["r"] })).status).toBe(200);
	expect((await resolve()).status).toBe(200);
	await raise(250);
	const scope = (await resolve("old")).body.scope as { generation: string };
	expect(scope.generation).toMatch(/@250$/);
	expect((await resolve(scope.generation)).body.refund).toBe("updated");
	expect((await resolve(scope.generation)).body.refund).toBe("unchanged");
	await raise(400);
	const stale = await resolve(scope.generation);
	expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
	expect(stale.body.scope).toMatchObject({
		claimedMinor: 400,
		generation: expect.stringMatching(/@400$/),
	});
	expect(readLedger(String(t.orderRow().appliedOperations)).refundDecisions).toHaveLength(2);
});

it("an operator can extend a block-held partial after its native receipt first books", async () => {
	const t = await makeInstance(),
		p = providerOf(t);
	const id = String(
		(await t.startCheckout({ orderReferenceId: "mixed-scope" })).body.providerOrderId,
	);
	t.gateway.pay(id, 200);
	expect((await post(t, id, "reconcile")).status).toBe(200);
	const raise = async (amountMinor: number) => {
		vi.spyOn(p, "fetchOrder").mockRejectedValueOnce(
			new PaymentProviderError("fake", "rejected sibling", {
				discrepancy: true,
				evidence: [
					{
						operation: {
							kind: "refunded",
							id: "r",
							currency: "SAR",
							amountMinor,
							state: "pending",
						},
						source: "list",
					},
				],
			}),
		);
		await post(t, id, "reconcile");
	};
	const resolve = (generation?: string) =>
		post(t, id, "resolve-refund", {
			refundId: "r",
			settledAmount: { currency: "SAR", amount: "0.25" },
			generation,
		});
	await raise(125);
	expect((await resolve()).status).toBe(200);
	vi.spyOn(p, "fetchRefund").mockResolvedValue({
		kind: "refunded",
		id: "r",
		currency: "SAR",
		amountMinor: 25,
		state: "succeeded",
	});
	expect((await post(t, id, "verify-refunds", { refundIds: ["r"] })).status).toBe(200);
	expect(t.orderRow().refundedAmountMinor).toBe(25);
	await raise(400);
	const base = t.gateway.snapshot(id);
	const receipt = {
		kind: "refunded" as const,
		id: "r",
		currency: "SAR" as const,
		amountMinor: 25,
		state: "succeeded" as const,
	};
	vi.spyOn(p, "fetchOrder").mockResolvedValue({
		...base,
		refundedAmountMinor: 25,
		operations: [...(base.operations ?? []), receipt],
	});
	const refresh = await post(t, id, "reconcile");
	const generation = readLedger(String(t.orderRow().appliedOperations)).discrepancy?.generation;
	const lift = await post(t, id, "resolve-discrepancy", {
		generation,
		reason: "reviewed both copies",
	});
	const stale = await resolve("previous");
	expect(stale.body.code).toBe("DECISION_STALE");
	const scope = stale.body.scope as { generation: string; claimedMinor: number };
	expect(scope.claimedMinor).toBe(400);
	const decision = await resolve(scope.generation);
	expect(
		[scope.generation.length > 0, decision.status, decision.body.refund],
		JSON.stringify({ refresh: refresh.status, lift: lift.status }),
	).toEqual([true, 200, "updated"]);
});

it("an unusable authoritative refund routing read disqualifies capture confirmation", async () => {
	const t = await makeInstance(),
		p = providerOf(t);
	const id = String(
			(await t.startCheckout({ orderReferenceId: "route-proof" })).body.providerOrderId,
		),
		cap = `pay_${id}`;
	t.gateway.pay(id, 500);
	expect((await post(t, id, "reconcile")).status).toBe(200);
	vi.spyOn(p, "fetchOrder")
		.mockRejectedValueOnce(split(cap))
		.mockResolvedValue({ ...t.gateway.snapshot(id), corroboratedCaptures: [cap] });
	await post(t, id, "reconcile");
	const range = () =>
		readLedger(String(t.orderRow().appliedOperations)).discrepancy?.captures?.[cap];
	const before = range();
	expect(before).toBeDefined();
	p.resolveWebhookTarget = async () => ({
		providerOrderId: id,
		refund: { kind: "refunded", state: "succeeded", amountMinor: 50, currency: "AED", id: "r" },
	});
	vi.spyOn(p, "fetchRefund").mockResolvedValue({
		kind: "refunded",
		state: "succeeded",
		amountMinor: 50,
		currency: "SAR",
		id: "r",
	});
	await t.webhook({ type: "refund", orderId: id, refundId: "r" });
	expect(t.orderRow().refundedAmountMinor).toBe(50);
	expect(range()?.generation).toBe(before?.generation);
});

it("a refund recovery defers dispatch when a scheduled balance-verification read fails", async () => {
	const gateway = new FakeGateway();
	const fake = fakeProvider("fake", gateway, {
		capabilities: { replayableRefundWindowMs: 86_400_000 },
	});
	const t = await makeInstance({ gateway, providers: { fake } });
	const { providerOrderId: id } = await settledCheckout(t);
	const pending = {
		kind: "refunded" as const,
		id: "dashboard",
		currency: "SAR" as const,
		amountMinor: 100,
		state: "pending" as const,
	};
	gateway.order(id).operations.push(pending);
	expect((await post(t, id, "reconcile")).status).toBe(200);
	const request = () =>
		post(t, id, "refund", {
			merchantRefundId: "lost",
			totalAmount: { currency: "SAR", amount: "90.00" },
		});
	gateway.refundMode = "dropped";
	expect((await request()).status).toBe(409);
	t.ageCommands();
	gateway.refundMode = "succeeded";
	const detail = vi
		.spyOn(fake, "fetchRefund")
		.mockRejectedValueOnce(new PaymentProviderError("fake", "detail unavailable", { status: 503 }));
	const retry = await request();
	expect(detail).toHaveBeenCalledWith(id, "dashboard", expect.anything());
	expect([gateway.callsOf("refund").length, retry.status]).toEqual([1, 409]);
});

it("a successful bound checkout recovery keeps the plan from before the provider read", async () => {
	const t = await makeInstance(),
		p = providerOf(t);
	t.gateway.createFailure = "lost";
	t.gateway.onCreated = async (order) => {
		t.gateway.pay(order.providerOrderId, 500);
		await t.webhook({
			type: "paid",
			orderId: order.providerOrderId,
			orderReferenceId: order.orderReferenceId,
		});
	};
	const request = () => t.startCheckout({ orderReferenceId: "bound-recovery" });
	await request();
	const id = String(t.orderRow().providerOrderId),
		cap = `pay_${id}`;
	expect(t.orderRow().capturedAmountMinor).toBe(500);
	t.gateway.createFailure = null;
	t.lapseClaim();
	const start = deferred(),
		finish = deferred(),
		base = t.gateway.snapshot(id);
	const fetch = vi.spyOn(p, "fetchOrder").mockImplementationOnce(async () => {
		start.resolve();
		await finish.promise;
		return {
			...base,
			capturedAmountMinor: 1000,
			operations: [{ kind: "captured", currency: "SAR", amountMinor: 1000, id: cap }],
		};
	});
	const recovery = request();
	await start.promise;
	try {
		fetch
			.mockRejectedValueOnce(split(cap))
			.mockResolvedValue({ ...base, corroboratedCaptures: [cap] });
		await post(t, id, "reconcile");
		expect((await post(t, id, "reconcile")).status).toBe(200);
		expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toBeUndefined();
	} finally {
		finish.resolve();
	}
	expect((await recovery).status).toBe(200);
	expect([t.orderRow().capturedAmountMinor, t.callbacksOf("onCaptured").length]).toEqual([500, 1]);
});
