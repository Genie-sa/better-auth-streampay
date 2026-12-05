import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, FakeGateway, fakeProvider, makeInstance, settledCheckout } from "./_harness";

async function fixture(options?: Parameters<typeof makeInstance>[0]) {
	const t = await makeInstance(options);
	const id = String((await t.startCheckout({ orderReferenceId: "review25" })).body.providerOrderId);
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

it.each([
	false,
	true,
])("books independent proof when the refused refund is repeated in an attachment = %s", async (attached) => {
	const m = await fixture();
	m.t.gateway.pay(m.id, 1000);
	const base = m.t.gateway.snapshot(m.id);
	const refund = {
		kind: "refunded" as const,
		state: "succeeded" as const,
		id: "r",
		currency: "SAR" as const,
		amountMinor: 900,
	};
	vi.spyOn(m.provider, "fetchRefund").mockImplementation(async (_order, id) => {
		if (id === "split") throw m.split(500, 1000);
		return {
			...refund,
			...(attached
				? {
						order: {
							...base,
							refundedAmountMinor: 900,
							operations: [...(base.operations ?? []), refund],
						},
					}
				: {}),
		};
	});
	for (let retry = 0; retry < 2; retry++) {
		const result = await m.post("verify-refunds", { refundIds: ["split", "r"] });
		expect(result.status).toBe(409);
		expect(m.ledger().discrepancy?.captures?.[m.capture]?.provenMinor).toBe(500);
		expect(m.t.orderRow().refundedAmountMinor).toBe(0);
		expect([m.t.orderRow().capturedAmountMinor, m.t.callbacksOf("onCaptured").length]).toEqual([
			500, 1,
		]);
	}
	expect([m.t.orderRow().capturedAmountMinor, m.t.callbacksOf("onCaptured").length]).toEqual([
		500, 1,
	]);
});

it.each([
	false,
	true,
])("a discrepancy 409 returns the active refund token on batch rejection = %s", async (batch) => {
	const m = await fixture();
	m.t.gateway.pay(m.id, 500);
	const base = m.t.gateway.snapshot(m.id);
	const frozen = {
		kind: "refunded" as const,
		id: "r",
		state: "pending" as const,
		amountMinor: 5,
		currency: "SAR" as const,
		disputed: true as const,
	};
	vi.spyOn(m.provider, "fetchOrder").mockResolvedValue({
		...base,
		operations: [...(base.operations ?? []), frozen],
	});
	expect((await m.post("reconcile")).status).toBe(200);
	const generation = Object.values(m.ledger().entries).flatMap((e) =>
		e.kind === "refunded" && e.money?.disputed ? [e.money.generation] : [],
	)[0];
	expect(generation).toBeTruthy();
	vi.spyOn(m.provider, "fetchRefund").mockResolvedValue({
		kind: "refunded",
		currency: "SAR",
		state: "succeeded",
		id: "oversize",
		amountMinor: 901,
	});
	const result = batch
		? await m.post("verify-refunds", { refundIds: ["oversize"] })
		: await m.post("refund", {
				merchantRefundId: "refused",
				totalAmount: { currency: "SAR", amount: "1.00" },
			});
	expect([result.status, result.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
	expect(result.body.disputedRefunds).toEqual([{ refundId: "r", generation }]);
});

it("the advertised decision range contains an amount the order can book", async () => {
	const m = await fixture();
	const gross = Number(m.t.orderRow().amountMinor);
	vi.spyOn(m.provider, "fetchOrder").mockRejectedValueOnce(m.split(gross + 1, gross + 2));
	await m.post("reconcile");
	const block = m.ledger().discrepancy;
	const range = block?.captures?.[m.capture];
	if (!range) {
		expect(m.t.orderRow().capturedAmountMinor).toBe(0);
		return;
	}
	const get = await m.t.http("GET", `/gcc-payments/admin/orders/${m.id}`, {
		headers: m.t.adminHeaders,
	});
	const view = (
		get.body.discrepancy as {
			captures: Record<
				string,
				{
					decidable: { fromMinor: number; toMinor: number } | null;
					rejectable?: { fromMinor: number; toMinor: number };
				}
			>;
		}
	).captures[m.capture];
	const attempts = [];
	// Rewritten in round 26 (engine important 5, design direction for y3): an impossible report is
	// advertised as a rejection at the refund floor, not as a decidable range, so the amounts tried
	// include the rejection's. Deciding the gross amount itself is now refused (400 INVALID_AMOUNT): a
	// positive capture from a verified statement is a reasoned amend-capture.
	for (const amount of new Set([
		view?.decidable?.fromMinor,
		view?.decidable?.toMinor,
		view?.rejectable?.fromMinor,
		view?.rejectable?.toMinor,
		gross,
	])) {
		if (amount === undefined) continue;
		const answer = await m.decide(amount, range.generation);
		attempts.push([amount, answer.status, answer.body.code]);
		if (answer.status === 200 && !m.ledger().discrepancy?.captures?.[m.capture]) {
			expect(m.t.orderRow().capturedAmountMinor).toBeLessThanOrEqual(gross);
			return;
		}
	}
	const lifted = await m.post("resolve-discrepancy", {
		generation: block?.generation,
		reason: "checked order and gross amount",
	});
	expect(
		m.ledger().discrepancy?.captures?.[m.capture],
		JSON.stringify({ attempts, lift: lifted.status }),
	).toBeUndefined();
});

it("an operator can reconcile a mistaken low decision against the final statement", async () => {
	const m = await fixture();
	m.t.gateway.pay(m.id, 500);
	vi.spyOn(m.provider, "fetchOrder").mockRejectedValueOnce(m.split(300, 500));
	await m.post("reconcile");
	const generation = m.ledger().discrepancy?.captures?.[m.capture]?.generation;
	expect((await m.decide(300, generation)).status).toBe(200);
	expect((await m.decide(300, generation)).body.capture).toBe("unchanged");
	expect((await m.post("reconcile")).status).toBe(200);
	expect(m.t.orderRow().capturedAmountMinor).toBe(300);
	// A fresh instruction after reviewing the statement, distinct from retrying the old generation.
	// Rewritten by the round-25 fix (engine important 6): the orchestrator chose a separate, audited
	// `amend-capture` call (latest decision ID, actor, reason) over `resolve-capture` accepting a
	// decision ID as its generation. The expected booking, audit length and idempotency are unchanged.
	const latest = m.ledger().captureDecisions?.at(-1)?.id;
	const amend = (decisionId: string | undefined, minor: number) =>
		m.post("amend-capture", {
			captureId: m.capture,
			decisionId,
			capturedAmount: { currency: "SAR", amount: (minor / 100).toFixed(2) },
			reason: "the provider's final statement shows 500",
		});
	const amendment = await amend(latest, 500);
	expect([
		amendment.status,
		m.t.orderRow().capturedAmountMinor,
		m.ledger().captureDecisions?.length,
	]).toEqual([200, 500, 2]);
	expect(m.ledger().captureDecisions?.at(-1)).toMatchObject({
		amends: latest,
		reason: "the provider's final statement shows 500",
		capturedMinor: 500,
		previousBookedMinor: 300,
	});
	// The signed difference is owed once: 300 first, then +200.
	const deltas = m.t
		.callbacksOf("onCaptured")
		.map((c) => (c.ctx as { event?: { amountMinor?: number } }).event?.amountMinor);
	expect(deltas).toEqual([300, 200]);
	expect(new Set(m.t.callbacksOf("onCaptured").map((c) => c.ctx.callbackId)).size).toBe(2);
	// The old generation stays idempotent and never reverts the amendment; the same amendment too.
	expect((await m.decide(300, generation)).body.capture).toBe("unchanged");
	expect((await amend(latest, 500)).body.capture).toBe("unchanged");
	expect(m.t.orderRow().capturedAmountMinor).toBe(500);
	// A decision ID that is no longer the latest is stale.
	const stale = await amend(latest, 400);
	expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
	expect((await m.post("reconcile")).status).toBe(200);
	expect([m.t.orderRow().capturedAmountMinor, m.t.callbacksOf("onCaptured").length]).toEqual([
		500, 2,
	]);
});

it.each([
	false,
	true,
])("balance verification returns its completed refund when the read throws = %s", async (throws) => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { replayableRefundWindowMs: 86400000 },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const { providerOrderId: id } = await settledCheckout(t);
	const refund = () =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
			headers: t.adminHeaders,
			body: { merchantRefundId: "lost", totalAmount: { currency: "SAR", amount: "1.25" } },
		});
	gateway.refundMode = "lost";
	expect((await refund()).status).toBe(409);
	t.ageCommands();
	const pending = readCommands(String(t.orderRow().moneyCommands))[0];
	if (pending?.state !== "pending" || !pending.requestKey)
		throw new Error("missing pending command");
	const requestKey = pending.requestKey;
	const base = gateway.snapshot(id);
	const attachment = {
		...base,
		operations:
			base.operations?.map((op) => (op.kind === "refunded" ? { ...op, requestKey } : op)) ?? [],
	};
	vi.spyOn(provider, "findRefund").mockResolvedValueOnce({ status: "absent" });
	const read = vi.spyOn(provider, "fetchOrder");
	if (throws)
		read.mockRejectedValueOnce(
			new PaymentProviderError("fake", "follow-up timed out", { order: attachment }),
		);
	else read.mockResolvedValueOnce(attachment);
	const result = await refund();
	expect(read).toHaveBeenCalled();
	expect(readCommands(String(t.orderRow().moneyCommands))[0]?.state).toBe("completed");
	const replay = await refund();
	expect([
		result.status,
		result.body.refundId,
		t.orderRow().refundedAmountMinor,
		t.callbacksOf("onRefunded").length,
		gateway.callsOf("refund").length,
	]).toEqual([200, replay.body.refundId, 125, 1, 1]);
});

it("a refund decided above every provider success preserves the absence of a success report", async () => {
	const m = await fixture();
	m.t.gateway.pay(m.id, 500);
	const base = m.t.gateway.snapshot(m.id);
	const pending = {
		kind: "refunded" as const,
		id: "r",
		amountMinor: 125,
		state: "pending" as const,
		disputed: true as const,
		currency: "SAR" as const,
	};
	vi.spyOn(m.provider, "fetchOrder").mockResolvedValueOnce({
		...base,
		operations: [...(base.operations ?? []), pending],
	});
	expect((await m.post("reconcile")).status).toBe(200);
	const key = Object.keys(m.ledger().entries).find((k) => k.endsWith(":refunded:r"));
	if (!key) throw new Error("missing refund ledger key");
	const entry = m.ledger().entries[key];
	if (entry?.kind !== "refunded") throw new Error("missing refund");
	expect(
		(
			await m.post("resolve-refund", {
				refundId: "r",
				generation: entry.money?.generation,
				settledAmount: { currency: "SAR", amount: "0.50" },
			})
		).status,
	).toBe(200);
	const stored = JSON.parse(String(m.t.orderRow().appliedOperations)).entries[key];
	expect(stored).toMatchObject({ succeeded: { amountMinor: 50 }, reported: {} });
	const restored = m.ledger().entries[key];
	expect(restored?.kind === "refunded" && restored.succeeded).toBeUndefined();
	expect(m.t.orderRow().refundedAmountMinor).toBe(50);
});

it.each([
	false,
	true,
])("re-send books its fresh snapshot after a capture revision during lookup = %s", async (change) => {
	const gateway = new FakeGateway();
	const fake = fakeProvider("fake", gateway, {
		capabilities: { replayableRefundWindowMs: 86400000 },
	});
	const m = await fixture({ gateway, providers: { fake } });
	gateway.pay(m.id, 500);
	expect((await m.post("reconcile")).status).toBe(200);
	const request = () =>
		m.post("refund", {
			merchantRefundId: "resend",
			totalAmount: { currency: "SAR", amount: "1.25" },
		});
	gateway.refundMode = "dropped";
	expect((await request()).status).toBe(409);
	m.t.ageCommands();
	const start = deferred(),
		resume = deferred();
	const base = gateway.snapshot(m.id);
	vi.spyOn(fake, "findRefund").mockImplementationOnce(async () => {
		start.resolve();
		await resume.promise;
		return { status: "absent", order: base };
	});
	gateway.refundMode = "succeeded";
	const send = fake.refund.bind(fake);
	vi.spyOn(fake, "refund").mockImplementationOnce(async (...args) => {
		const response = await send(...args);
		const capture = gateway.order(m.id).operations.find((op) => op.kind === "captured");
		if (!capture) throw new Error("fixture capture missing");
		capture.amountMinor = 600;
		return { ...response, order: gateway.snapshot(m.id) };
	});
	const retry = request();
	await start.promise;
	try {
		if (change) {
			vi.spyOn(fake, "fetchOrder")
				.mockRejectedValueOnce(m.split(500, 550))
				.mockResolvedValueOnce({ ...base, corroboratedCaptures: [m.capture] });
			await m.post("reconcile");
			expect((await m.post("reconcile")).status).toBe(200);
			expect(m.ledger().discrepancy).toBeUndefined();
		}
	} finally {
		resume.resolve();
	}
	expect((await retry).status).toBe(200);
	expect(m.t.orderRow().refundedAmountMinor).toBe(125);
	expect(gateway.callsOf("refund")).toHaveLength(2);
	expect({
		booked: m.t.orderRow().capturedAmountMinor,
		nextReadDue: m.t.orderRow().nextReconcileAt != null,
		events: m.t.callbacksOf("onCaptured").length,
	}).toEqual({ booked: 600, events: 2, nextReadDue: false });
});

it.each([
	"refund",
	"updated",
])("a routing receipt from before a block cannot cover its failed detail read on a %s event", async (type) => {
	const m = await fixture();
	m.t.gateway.pay(m.id, 500);
	expect((await m.post("reconcile")).status).toBe(200);
	const received = deferred(),
		resume = deferred();
	const receipt = {
		kind: "refunded" as const,
		state: "succeeded" as const,
		id: "r",
		currency: "SAR" as const,
		amountMinor: 125,
	};
	m.provider.resolveWebhookTarget = async () => {
		received.resolve();
		await resume.promise;
		return { providerOrderId: m.id, refund: receipt };
	};
	const hook = m.t.webhook({
		type,
		orderId: m.id,
		...(type === "refund" ? { refundId: "r" } : {}),
	});
	await received.promise;
	let generation: string | undefined;
	try {
		vi.spyOn(m.provider, "fetchOrder").mockRejectedValueOnce(
			new PaymentProviderError("fake", "rejected listing", {
				discrepancy: true,
				evidence: [{ source: "list", operation: { ...receipt, state: "pending" } }],
			}),
		);
		await m.post("reconcile");
		generation = m.ledger().discrepancy?.generation;
		expect(generation).toBeTruthy();
		vi.spyOn(m.provider, "fetchRefund").mockRejectedValueOnce(
			new PaymentProviderError("fake", "detail unavailable", { status: 503 }),
		);
	} finally {
		resume.resolve();
	}
	await hook;
	expect(m.provider.fetchRefund).toHaveBeenCalledWith(m.id, "r", expect.anything());
	expect(m.t.orderRow().refundedAmountMinor).toBe(125);
	expect(m.ledger().discrepancy?.generation).toBe(generation);
});
