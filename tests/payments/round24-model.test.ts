import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, makeInstance } from "./_harness";

async function model(seed: number) {
	const t = await makeInstance();
	const order = await t.startCheckout({ orderReferenceId: `model-${seed}` });
	const id = String(order.body.providerOrderId);
	const captureId = `pay_${id}`;
	const initial = 300 + 13 * seed;
	t.gateway.pay(id, initial);
	const base = t.gateway.snapshot(id);
	const observation = (amountMinor: number, confirm = false) => ({
		...base,
		capturedAmountMinor: amountMinor,
		operations: [
			{ kind: "captured" as const, id: captureId, currency: "SAR" as const, amountMinor },
		],
		...(confirm ? { corroboratedCaptures: [captureId] } : {}),
	});
	const provider = t.providers.fake;
	if (!provider) throw new Error("missing fixture");
	const reads = vi.spyOn(provider, "fetchOrder").mockResolvedValue(observation(initial));
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	const reconcile = () => post("reconcile");
	const decide = (minor: number, generation?: string) =>
		post("resolve-capture", {
			captureId,
			generation,
			capturedAmount: { currency: "SAR" as const, amount: (minor / 100).toFixed(2) },
		});
	const scope = () =>
		readLedger(String(t.orderRow().appliedOperations)).discrepancy?.captures?.[captureId];
	const freeze = async (low: number, high: number) => {
		reads.mockRejectedValueOnce(
			new PaymentProviderError("fake", "two capture copies", {
				captures: [
					{
						id: captureId,
						currency: "SAR",
						observations: [
							{ source: "list", status: "paid", capturedMinor: high },
							{ source: "detail", status: "captured", capturedMinor: low },
						],
					},
				],
			}),
		);
		await reconcile();
		expect([scope()?.provenMinor, scope()?.claimedMinor]).toEqual([low, high]);
	};
	const books = (amount: number) => {
		expect(t.orderRow().capturedAmountMinor).toBe(amount);
		const events = t.callbacksOf("onCaptured").map(
			(c) =>
				c.ctx as {
					callbackId: string;
					event: { amountMinor: number };
					totals: { capturedAmountMinor: number };
				},
		);
		const deltas = new Map(events.map((c) => [c.callbackId, c.event.amountMinor]));
		expect(deltas.size).toBe(events.length);
		expect([...deltas.values()].reduce((sum, d) => sum + d, 0)).toBe(amount);
		expect(events.at(-1)?.totals.capturedAmountMinor).toBe(amount);
	};
	const webhook = () => t.webhook({ type: "paid", orderId: id });
	expect((await reconcile()).status).toBe(200);
	books(initial);

	return {
		provider,
		id,
		captureId,
		t,
		post,
		reads,
		observation,
		reconcile,
		decide,
		scope,
		freeze,
		books,
		webhook,
		initial,
	};
}

for (let seed = 1; seed <= 12; seed++) {
	it(`a replan reads the replacement block, then races a second writer, seed ${seed}`, async () => {
		const m = await model(seed);
		const start = deferred(),
			resume = deferred(),
			second = deferred(),
			finish = deferred();
		m.reads.mockImplementationOnce(async () => {
			start.resolve();
			await resume.promise;
			return m.observation(m.initial);
		});
		const pending = seed % 2 ? m.reconcile() : m.webhook();
		await start.promise;
		const hi = m.initial + seed;
		await m.freeze(m.initial, hi);
		const token = m.scope()?.generation;
		m.reads.mockImplementationOnce(async () => {
			second.resolve();
			await finish.promise;
			return m.observation(m.initial, true);
		});
		resume.resolve();
		await second.promise;
		let expected = m.initial;
		try {
			if (seed % 3 === 0) {
				m.reads.mockResolvedValueOnce(m.observation(hi + 3));
				await m.webhook();
				expect(m.scope()?.claimedMinor).toBe(hi + 3);
			} else {
				expected += seed;
				expect((await m.decide(expected, token)).status).toBe(200);
				expect((await m.decide(expected, token)).body.capture).toBe("unchanged");
			}
		} finally {
			finish.resolve();
		}
		expect((await pending).status).toBe(200);
		m.books(expected);
		expect(m.scope()?.claimedMinor).toBe(seed % 3 === 0 ? hi + 3 : undefined);
	});

	it(`verified refund facts survive a losing guarded update once, seed ${seed}`, async () => {
		const m = await model(seed);
		await m.freeze(0, m.initial + seed);
		const gen = m.scope()?.generation;
		const winner = m.initial - seed;
		const rollback = seed % 2 === 0;
		const provider = m.provider;
		vi.spyOn(provider, "fetchRefund").mockResolvedValue({
			kind: "refunded",
			currency: "SAR",
			id: "native",
			state: "succeeded",
			amountMinor: seed,
			order: m.observation(m.initial + 1000),
		});
		const adapter = (await m.t.context()).context.adapter;
		const increment = adapter.incrementOne.bind(adapter);
		const computed = deferred(),
			release = deferred();
		let missed = false;
		const guard = vi.spyOn(adapter, "incrementOne").mockImplementationOnce(async (args) => {
			computed.resolve();
			await release.promise;
			const result = await increment(args);
			missed = !result;
			return result;
		});
		const verification = m.post("verify-refunds", { refundIds: ["native"] });
		await computed.promise;
		try {
			if (rollback) {
				expect((await m.decide(winner, gen)).status).toBe(200);
				expect((await m.decide(winner, gen)).body.capture).toBe("unchanged");
			} else {
				m.reads.mockResolvedValueOnce(m.observation(m.initial + seed + 2));
				expect((await m.webhook()).status).toBe(200);
			}
		} finally {
			release.resolve();
		}
		expect((await verification).status).toBe(200);
		guard.mockRestore();
		expect(missed).toBe(true);
		m.books(rollback ? winner : m.initial);
		expect(m.scope()?.claimedMinor).toBe(rollback ? undefined : m.initial + seed + 2);
		expect(m.t.orderRow().refundedAmountMinor).toBe(seed);
		expect(m.t.callbacksOf("onRefunded")).toHaveLength(1);
	});
}

for (let seed = 1; seed <= 8; seed++) {
	it(`a refund reply and retry cross the replanned webhook read, seed ${seed}`, async () => {
		const m = await model(seed),
			provider = m.provider;
		const dispatched = deferred(),
			reply = deferred(),
			first = deferred(),
			resume = deferred(),
			second = deferred(),
			finish = deferred();
		const send = vi.spyOn(provider, "refund").mockImplementation(async (id, args) => {
			dispatched.resolve();
			await reply.promise;
			return {
				providerOrderId: id,
				refundId: "r",
				raw: {},
				state: "succeeded",
				amountMinor: seed,
				order: m.observation(m.initial + 800),
				operations: [
					{
						kind: "refunded",
						state: "succeeded",
						id: "r",
						amountMinor: seed,
						currency: "SAR",
						requestKey: args.idempotencyKey,
					},
				],
			};
		});
		const body = {
			merchantRefundId: "race",
			totalAmount: { currency: "SAR", amount: (seed / 100).toFixed(2) },
		};
		const payment = m.post("refund", body);
		await dispatched.promise;
		m.reads.mockImplementationOnce(async () => {
			first.resolve();
			await resume.promise;
			return m.observation(m.initial);
		});
		const hook = m.webhook();
		await first.promise;
		await m.freeze(m.initial, m.initial + 100);
		const gen = m.scope()?.generation;
		m.reads.mockImplementationOnce(async () => {
			second.resolve();
			await finish.promise;
			return m.observation(m.initial, true);
		});
		resume.resolve();
		await second.promise;
		const decided = seed % 2 ? m.initial + seed : m.initial;
		try {
			if (seed % 2) {
				expect((await m.decide(decided, gen)).status).toBe(200);
				expect((await m.decide(decided, gen)).body.capture).toBe("unchanged");
			}
			reply.resolve();
			expect((await payment).status).toBe(200);
			expect((await m.post("refund", body)).status).toBe(200);
		} finally {
			reply.resolve();
			finish.resolve();
		}
		expect((await hook).status).toBe(200);
		expect(send).toHaveBeenCalledTimes(1);
		expect(m.scope()).toBeUndefined();
		m.books(decided);
		expect(m.t.orderRow().refundedAmountMinor).toBe(seed);
		expect(m.t.callbacksOf("onRefunded")).toHaveLength(1);
	});
}

for (let seed = 1; seed <= 8; seed++) {
	it(`a verified void retries its guarded write after the capture is settled, seed ${seed}`, async () => {
		const m = await model(seed),
			p = m.provider;
		vi.spyOn(p, "voidPayment").mockResolvedValue({
			providerOrderId: m.id,
			status: "voided",
			raw: {},
		});
		const read = deferred(),
			resume = deferred();
		m.reads.mockImplementationOnce(async () => {
			read.resolve();
			await resume.promise;
			const seen = m.observation(m.initial + 700);
			return {
				...seen,
				status: "voided",
				voidedAmountMinor: seed,
				operations: [
					...seen.operations,
					{ kind: "voided", id: "v", amountMinor: seed, currency: "SAR" },
				],
			};
		});
		const command = m.post("void");
		await read.promise;
		const computed = deferred(),
			release = deferred();
		const adapter = (await m.t.context()).context.adapter;
		const increment = adapter.incrementOne.bind(adapter);
		let missed = false;
		const guard = vi.spyOn(adapter, "incrementOne").mockImplementationOnce(async (args) => {
			computed.resolve();
			await release.promise;
			const result = await increment(args);
			missed = !result;
			return result;
		});
		resume.resolve();
		await computed.promise;
		let winner = m.initial;
		try {
			await m.freeze(seed % 2 ? 0 : m.initial, m.initial + seed);
			if (seed % 2) {
				const gen = m.scope()?.generation;
				winner -= seed;
				expect((await m.decide(winner, gen)).status).toBe(200);
				expect((await m.decide(winner, gen)).body.capture).toBe("unchanged");
			} else {
				m.reads.mockResolvedValueOnce(m.observation(m.initial, true));
				expect((await m.webhook()).status).toBe(200);
			}
			expect(m.scope()).toBeUndefined();
			m.books(winner);
		} finally {
			release.resolve();
		}
		expect((await command).status).toBe(200);
		guard.mockRestore();
		expect(missed).toBe(true);
		expect(m.t.orderRow().voidedAmountMinor).toBe(seed);
		expect([m.t.orderRow().capturedAmountMinor, m.scope()?.claimedMinor]).toEqual([
			winner,
			undefined,
		]);
		m.books(winner);
	});
}
