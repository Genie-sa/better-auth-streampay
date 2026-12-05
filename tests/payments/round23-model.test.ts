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
	// Round 23 fixer: `t` and `post` are also returned, for the write-path families below.
	return { t, post, reads, observation, reconcile, decide, scope, freeze, books, webhook, initial };
}

for (let seed = 1; seed <= 16; seed++) {
	it(`HTTP movements, competing decisions and stale reads, seed ${seed}`, async () => {
		const m = await model(seed);
		const hi = m.initial + 200,
			wide = hi + seed;
		await m.freeze(0, hi);
		m.books(m.initial);
		const old = m.scope()?.generation;
		m.reads.mockResolvedValue(m.observation(wide));
		expect((await m.webhook()).status).toBe(200);
		m.books(m.initial);
		expect(m.scope()?.claimedMinor).toBe(wide);
		const gen = m.scope()?.generation;
		expect((await m.decide(0, old)).status).toBe(409);
		m.books(m.initial);
		const started = deferred(),
			release = deferred();
		m.reads.mockImplementationOnce(async () => {
			started.resolve();
			await release.promise;
			return m.observation(wide + 1000);
		});
		const delayed = m.reconcile();
		await started.promise;
		const amounts = seed % 2 ? [0, seed] : [seed, 0];
		const race = await Promise.all(amounts.map((a) => m.decide(a, gen)));
		release.resolve();
		await delayed;
		expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
		const winner = amounts[race.findIndex((r) => r.status === 200)];
		if (winner === undefined) throw new Error("no winning decision");
		expect(m.scope()).toBeUndefined();
		m.books(winner);
		expect((await m.decide(winner, gen)).body.capture).toBe("unchanged");
		m.books(winner);
		m.reads.mockResolvedValue(m.observation(wide + 1));
		expect((await m.reconcile()).status).toBe(200);
		m.books(winner);
		expect(m.scope()?.claimedMinor).toBe(wide + 1);
		expect((await m.decide(m.initial, m.scope()?.generation)).status).toBe(200);
		m.books(m.initial);
	});

	it(`a webhook widening fences an older two-source confirmation, seed ${seed}`, async () => {
		const m = await model(seed);
		const hi = m.initial + seed;
		await m.freeze(m.initial, hi);
		m.books(m.initial);
		const started = deferred(),
			finish = deferred();
		m.reads.mockImplementationOnce(async () => {
			started.resolve();
			await finish.promise;
			return m.observation(m.initial, true);
		});
		const delayed = m.reconcile();
		await started.promise;
		m.reads.mockResolvedValue(m.observation(hi + 1));
		expect((await m.webhook()).status).toBe(200);
		expect(m.scope()?.claimedMinor).toBe(hi + 1);
		const latest = m.scope()?.generation;
		m.books(m.initial);
		finish.resolve();
		await delayed;
		m.books(m.initial);
		expect(m.scope()?.generation).toBe(latest);
	});
}

for (let seed = 1; seed <= 16; seed++) {
	it(`four cycles of capture corrections and increases, seed ${seed}`, async () => {
		const m = await model(seed);
		let randomState = seed;
		const next = (limit: number) => {
			randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
			return Math.floor((randomState / 2 ** 32) * limit);
		};
		let high = m.initial;
		let booked = m.initial;
		for (let cycle = 0; cycle < 4; cycle++) {
			high += next(80) + 1;
			await m.freeze(0, high);
			m.books(booked);
			let token = m.scope()?.generation;
			// Changed in round 27 (engine blockers 2 and 4): the dispute keeps every distinct value it has
			// seen, and a value it has not seen changes the generation even inside the range, so a
			// decision prepared without it is stale. A value it has seen keeps the generation.
			const seen = new Set([0, high]);
			for (let i = 0; i < 2; i++) {
				const reported = next(2) ? high + 1 + next(50) : next(high + 1);
				m.reads.mockResolvedValue(m.observation(reported));
				expect((await (next(2) ? m.webhook() : m.reconcile())).status).toBe(200);
				m.books(booked);
				if (reported > high) high = reported;
				if (seen.has(reported)) expect(m.scope()?.generation).toBe(token);
				else {
					expect(m.scope()?.generation).not.toBe(token);
					token = m.scope()?.generation;
				}
				seen.add(reported);
				expect(m.scope()?.observedMinor).toEqual([...seen].sort((a, b) => a - b));
				expect(m.scope()?.claimedMinor).toBe(high);
			}
			booked = cycle === 0 ? 0 : cycle === 2 ? m.initial : next(high + 1);
			expect((await m.decide(booked, token)).status).toBe(200);
			m.books(booked);
			expect((await m.decide(booked, token)).body.capture).toBe("unchanged");
			m.books(booked);
		}
	});
}

// ---------------------------------------------------------------------------------------------------
// Round 23 fixer (residual v5): endpoint families for every write path that consumes provider
// evidence, through the one guarded commit. Each schedule starts a provider call, lets an operator
// decision (odd seeds) or a two-source confirmation (even seeds) settle the disputed capture while the
// call is in flight, then lets the call finish with evidence read under the earlier plan: a larger
// capture, or a typed conflict outside the reviewed range. That stale evidence must neither reopen,
// widen nor book capture money. At every checkpoint the committed capture, the last capture callback
// total and the deduplicated capture deltas agree (`books`).

const sar = (minor: number) => ({ currency: "SAR" as const, amount: (minor / 100).toFixed(2) });

/** The refund every family's reads report: small, so any decision above it fits. */
const REFUND_MINOR = 10;

type Model = Awaited<ReturnType<typeof model>>;

/** The capture amount the race leaves booked: the decision's, or the confirmed proven amount. */
async function race(m: Model, seed: number): Promise<number> {
	if (seed % 2 === 1) {
		const winner = m.initial - seed;
		const generation = m.scope()?.generation;
		expect((await m.decide(winner, generation)).status).toBe(200);
		expect(m.scope()).toBeUndefined();
		m.books(winner);
		return winner;
	}
	m.reads.mockResolvedValueOnce(m.observation(m.initial, true));
	expect((await m.reconcile()).status).toBe(200);
	expect(m.scope()).toBeUndefined();
	m.books(m.initial);
	return m.initial;
}

/** The disputed range a family freezes: a decision may go below the booking, a confirmation not. */
async function freezeFor(m: Model, seed: number): Promise<{ hi: number }> {
	const hi = m.initial + 100 + seed;
	await m.freeze(seed % 2 === 1 ? 0 : m.initial, hi);
	m.books(m.initial);
	return { hi };
}

/** An order a provider call attached, read before the race: a larger capture beside the refund. */
function staleOrder(m: Model, capturedMinor: number, refundId: string) {
	const seen = m.observation(capturedMinor);
	return {
		...seen,
		refundedAmountMinor: REFUND_MINOR,
		operations: [
			...(seen.operations ?? []),
			{
				kind: "refunded" as const,
				id: refundId,
				currency: "SAR" as const,
				amountMinor: REFUND_MINOR,
				state: "succeeded" as const,
			},
		],
	};
}

/** A typed conflict read before the race, outside any range the race reviewed. */
function staleConflict(m: Model, hi: number) {
	const captureId = m.observation(0).operations?.[0]?.id ?? "";
	return new PaymentProviderError("fake", "older capture copies", {
		scope: "order",
		captures: [
			{
				id: captureId,
				currency: "SAR",
				observations: [
					{ source: "list", status: "paid", capturedMinor: hi + 40 },
					{ source: "detail", status: "captured", capturedMinor: 1 },
				],
			},
		],
	});
}

function providerOf(m: Model) {
	const provider = m.t.providers.fake;
	if (!provider?.fetchRefund) throw new Error("missing fixture provider");
	return provider;
}

for (let seed = 1; seed <= 16; seed++) {
	const races = seed % 2 === 1 ? "a decision" : "a confirmation";

	it(`attachment writer: a failed refund reply's stale order loses to ${races}, seed ${seed}`, async () => {
		const m = await model(seed);
		const provider = providerOf(m);
		const started = deferred(),
			finish = deferred();
		let attached: ReturnType<typeof staleOrder> | undefined;
		vi.spyOn(provider, "refund").mockImplementation(async () => {
			started.resolve();
			await finish.promise;
			throw new PaymentProviderError("fake", "follow-up read failed", { order: attached });
		});
		const refund = m.post("refund", { totalAmount: sar(REFUND_MINOR), merchantRefundId: "fam-a" });
		await started.promise;
		const { hi } = await freezeFor(m, seed);
		attached = staleOrder(m, hi + 50, "fam-a-refund");
		const booked = await race(m, seed);
		finish.resolve();
		await refund;
		expect(m.scope()).toBeUndefined();
		m.books(booked);
	});

	it(`verification: a named refund read's stale order loses to ${races}, seed ${seed}`, async () => {
		const m = await model(seed);
		const provider = providerOf(m);
		const { hi } = await freezeFor(m, seed);
		const started = deferred(),
			finish = deferred();
		vi.spyOn(provider, "fetchRefund").mockImplementation(async (_order, id) => {
			started.resolve();
			await finish.promise;
			return {
				kind: "refunded",
				id,
				currency: "SAR",
				amountMinor: REFUND_MINOR,
				state: "succeeded",
				order: staleOrder(m, hi + 50, id),
			};
		});
		const verify = m.post("verify-refunds", { refundIds: ["fam-b-refund"] });
		await started.promise;
		const booked = await race(m, seed);
		finish.resolve();
		expect((await verify).status).toBe(200);
		expect(m.scope()).toBeUndefined();
		expect(m.t.orderRow().refundedAmountMinor).toBe(REFUND_MINOR);
		m.books(booked);
	});

	it(`command reply: a refund success carrying a stale order loses to ${races}, seed ${seed}`, async () => {
		const m = await model(seed);
		const provider = providerOf(m);
		const started = deferred(),
			finish = deferred();
		let attached: ReturnType<typeof staleOrder> | undefined;
		vi.spyOn(provider, "refund").mockImplementation(async (id, args) => {
			started.resolve();
			await finish.promise;
			return {
				providerOrderId: id,
				refundId: "fam-c-refund",
				state: "succeeded",
				amountMinor: REFUND_MINOR,
				raw: {},
				operations: [
					{
						kind: "refunded",
						id: "fam-c-refund",
						currency: "SAR",
						amountMinor: REFUND_MINOR,
						state: "succeeded",
						requestKey: args.idempotencyKey,
					},
				],
				...(attached ? { order: attached } : {}),
			};
		});
		const refund = m.post("refund", { totalAmount: sar(REFUND_MINOR), merchantRefundId: "fam-c" });
		await started.promise;
		const { hi } = await freezeFor(m, seed);
		attached = staleOrder(m, hi + 50, "fam-c-refund");
		const booked = await race(m, seed);
		finish.resolve();
		expect((await refund).status).toBe(200);
		expect(m.scope()).toBeUndefined();
		expect(m.t.orderRow().refundedAmountMinor).toBe(REFUND_MINOR);
		m.books(booked);
	});

	it(`failed-read attachment: a reconcile's stale attached order loses to ${races}, seed ${seed}`, async () => {
		const m = await model(seed);
		const { hi } = await freezeFor(m, seed);
		const started = deferred(),
			finish = deferred();
		m.reads.mockImplementationOnce(async () => {
			started.resolve();
			await finish.promise;
			throw new PaymentProviderError("fake", "secondary lookup failed", {
				order: m.observation(hi + 50),
			});
		});
		const delayed = m.reconcile();
		await started.promise;
		const booked = await race(m, seed);
		finish.resolve();
		await delayed;
		expect(m.scope()).toBeUndefined();
		m.books(booked);
	});

	it(`typed block: a stale typed conflict from a reconcile and a refund read loses to ${races}, seed ${seed}`, async () => {
		const m = await model(seed);
		const provider = providerOf(m);
		const { hi } = await freezeFor(m, seed);
		const started = deferred(),
			finish = deferred(),
			detailStarted = deferred();
		m.reads.mockImplementationOnce(async () => {
			started.resolve();
			await finish.promise;
			throw staleConflict(m, hi);
		});
		vi.spyOn(provider, "fetchRefund").mockImplementation(async () => {
			detailStarted.resolve();
			await finish.promise;
			throw staleConflict(m, hi);
		});
		const delayed = m.reconcile();
		const verify = m.post("verify-refunds", { refundIds: ["fam-e-refund"] });
		await Promise.all([started.promise, detailStarted.promise]);
		const booked = await race(m, seed);
		finish.resolve();
		await Promise.all([delayed, verify]);
		expect(m.scope()).toBeUndefined();
		m.books(booked);
	});
}
