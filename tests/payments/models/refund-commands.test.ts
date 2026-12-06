import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import type { PaymentWebhookTarget } from "../../../src/payments/core/provider";
import type { PaymentMoneyOperation, PaymentRefundResult } from "../../../src/payments/core/types";
import type { JournalEntry } from "../../../src/payments/plugins/journals";
import { isLiveRefund, refundView } from "../../../src/payments/plugins/ledger";
import {
	captureConflict,
	deferred,
	type HttpResult,
	type Instance,
	lostRefundCommand,
	type PaidOrder,
	paidOrder,
	sar,
} from "../_harness";

/** mulberry32, so a failing sequence replays from its seed. */
function seeded(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
	return { next, pick };
}

/** Holds the first guarded update after its reads, lets `second` commit, then lets it retry. */
async function interleave<T>(
	x: { t: Instance },
	first: () => Promise<T>,
	second: () => Promise<void>,
): Promise<T> {
	const adapter = (await x.t.context()).context.adapter;
	const increment = adapter.incrementOne.bind(adapter);
	const entered = deferred();
	const resume = deferred();
	let missed = false;
	const guard = vi.spyOn(adapter, "incrementOne").mockImplementationOnce(async (args) => {
		entered.resolve();
		await resume.promise;
		const updated = await increment(args);
		missed = !updated;
		return updated;
	});
	const active = first();
	try {
		await entered.promise;
		await second();
	} finally {
		resume.resolve();
		guard.mockRestore();
	}
	const result = await active;
	expect(missed).toBe(true);
	return result;
}

/** The live native refunds are booked once, one callback each, and nothing was dispatched twice. */
function booked(
	x: { t: Instance; dispatches?: () => number },
	amountMinor: number,
	callbacks: number,
) {
	expect(x.t.orderRow().refundedAmountMinor).toBe(amountMinor);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(callbacks);
	if (x.dispatches) expect(x.dispatches()).toBe(1);
}

/** A terminal command whose saved result, and a merchant retry, state what the books say. */
async function agrees(x: Split, expected: { state: string; amountMinor: number }) {
	const entry = x.command();
	expect(entry?.state).toBe("completed");
	expect(entry).not.toHaveProperty("awaiting");
	expect(entry).toMatchObject({ result: expected });
	const replay = await x.retry();
	expect(replay.status).toBe(200);
	expect(replay.body).toMatchObject(expected);
}

/** The capture is booked at `amount` through callbacks with distinct IDs whose deltas sum to it. */
function books(t: Instance, amount: number) {
	expect(t.orderRow().capturedAmountMinor).toBe(amount);
	const events = t.callbacksOf("onCaptured").map(
		(c) =>
			c.ctx as {
				callbackId: string;
				event: { amountMinor: number };
				totals: { capturedAmountMinor: number };
			},
	);
	expect(new Set(events.map((event) => event.callbackId)).size).toBe(events.length);
	expect(events.reduce((sum, c) => sum + c.event.amountMinor, 0)).toBe(amount);
	expect(events.at(-1)?.totals.capturedAmountMinor).toBe(amount);
}

const refresh = (x: PaidOrder) =>
	x.t.http("GET", `/gcc-payments/orders/${x.id}?refresh=true`, { headers: x.t.user });
const read = (x: PaidOrder, path: string) =>
	path === "refresh" ? refresh(x) : x.admin("reconcile");
const disputed = (x: PaidOrder) => x.t.ledger().discrepancy?.captures?.[x.capture];
const resolveCapture = (x: PaidOrder, amount: number, generation?: string) =>
	x.admin("resolve-capture", { captureId: x.capture, generation, capturedAmount: sar(amount) });

/** A paid order whose reads answer a fixed copy of its capture until a test changes them. */
async function captureModel(seed: number) {
	const initial = 300 + 13 * seed;
	const x = await paidOrder({ paidMinor: initial });
	const base = x.gateway.snapshot(x.id);
	const observation = (amountMinor: number, confirm = false) => ({
		...base,
		capturedAmountMinor: amountMinor,
		operations: [
			{ kind: "captured" as const, id: x.capture, currency: "SAR" as const, amountMinor },
		],
		...(confirm ? { corroboratedCaptures: [x.capture] } : {}),
	});
	const reads = vi.spyOn(x.fake, "fetchOrder").mockResolvedValue(observation(initial));
	const freeze = async (low: number, high: number) => {
		reads.mockRejectedValueOnce(captureConflict(x.capture, [low, high]));
		await x.admin("reconcile");
		expect([disputed(x)?.provenMinor, disputed(x)?.claimedMinor]).toEqual([low, high]);
	};
	books(x.t, initial);
	return {
		...x,
		initial,
		reads,
		observation,
		freeze,
		webhook: () => x.t.webhook({ type: "paid", orderId: x.id }),
	};
}

for (let seed = 1; seed <= 12; seed++) {
	it(`verified refund facts survive a losing guarded update once, seed ${seed}`, async () => {
		const m = await captureModel(seed);
		await m.freeze(0, m.initial + seed);
		const gen = disputed(m)?.generation;
		const winner = m.initial - seed;
		const rollback = seed % 2 === 0;
		vi.spyOn(m.fake, "fetchRefund").mockResolvedValue({
			kind: "refunded",
			currency: "SAR",
			id: "native",
			state: "succeeded",
			amountMinor: seed,
			order: m.observation(m.initial + 1000),
		});
		const verification = await interleave(
			m,
			() => m.admin("verify-refunds", { refundIds: ["native"] }),
			async () => {
				if (rollback) {
					expect((await resolveCapture(m, winner, gen)).status).toBe(200);
					expect((await resolveCapture(m, winner, gen)).body.capture).toBe("unchanged");
				} else {
					m.reads.mockResolvedValueOnce(m.observation(m.initial + seed + 2));
					expect((await m.webhook()).status).toBe(200);
				}
			},
		);
		expect(verification.status).toBe(200);
		books(m.t, rollback ? winner : m.initial);
		expect(disputed(m)?.claimedMinor).toBe(rollback ? undefined : m.initial + seed + 2);
		expect(m.t.orderRow().refundedAmountMinor).toBe(seed);
		expect(m.t.callbacksOf("onRefunded")).toHaveLength(1);
	});
}

for (let seed = 1; seed <= 8; seed++) {
	it(`a refund reply and retry cross the replanned webhook read, seed ${seed}`, async () => {
		const m = await captureModel(seed);
		const dispatched = deferred(),
			reply = deferred(),
			first = deferred(),
			resume = deferred(),
			second = deferred(),
			finish = deferred();
		const send = vi.spyOn(m.fake, "refund").mockImplementation(async (id, args) => {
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
		const body = { merchantRefundId: "race", totalAmount: sar(seed) };
		const payment = m.admin("refund", body);
		await dispatched.promise;
		m.reads.mockImplementationOnce(async () => {
			first.resolve();
			await resume.promise;
			return m.observation(m.initial);
		});
		const hook = m.webhook();
		await first.promise;
		await m.freeze(m.initial, m.initial + 100);
		const gen = disputed(m)?.generation;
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
				expect((await resolveCapture(m, decided, gen)).status).toBe(200);
				expect((await resolveCapture(m, decided, gen)).body.capture).toBe("unchanged");
			}
			reply.resolve();
			expect((await payment).status).toBe(200);
			expect((await m.admin("refund", body)).status).toBe(200);
		} finally {
			reply.resolve();
			finish.resolve();
		}
		expect((await hook).status).toBe(200);
		expect(send).toHaveBeenCalledTimes(1);
		expect(disputed(m)).toBeUndefined();
		books(m.t, decided);
		expect(m.t.orderRow().refundedAmountMinor).toBe(seed);
		expect(m.t.callbacksOf("onRefunded")).toHaveLength(1);
	});
}

for (let seed = 1; seed <= 8; seed++) {
	it(`a verified void retries its guarded write after the capture is settled, seed ${seed}`, async () => {
		const m = await captureModel(seed);
		vi.spyOn(m.fake, "voidPayment").mockResolvedValue({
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
		const command = m.admin("void");
		await read.promise;
		let winner = m.initial;
		const voided = await interleave(
			m,
			() => {
				resume.resolve();
				return command;
			},
			async () => {
				await m.freeze(seed % 2 ? 0 : m.initial, m.initial + seed);
				if (seed % 2) {
					const gen = disputed(m)?.generation;
					winner -= seed;
					expect((await resolveCapture(m, winner, gen)).status).toBe(200);
					expect((await resolveCapture(m, winner, gen)).body.capture).toBe("unchanged");
				} else {
					m.reads.mockResolvedValueOnce(m.observation(m.initial, true));
					expect((await m.webhook()).status).toBe(200);
				}
				expect(disputed(m)).toBeUndefined();
				books(m.t, winner);
			},
		);
		expect(voided.status).toBe(200);
		expect(m.t.orderRow().voidedAmountMinor).toBe(seed);
		expect([m.t.orderRow().capturedAmountMinor, disputed(m)?.claimedMinor]).toEqual([
			winner,
			undefined,
		]);
		books(m.t, winner);
	});
}

const READS = [
	"refresh",
	"paid webhook",
	"refund webhook",
	"admin reconcile",
	"verify-refunds",
	"sweep",
	"recovery",
] as const;
type Read = (typeof READS)[number];
/** Reads that fetch the whole order, so every native refund is booked after them. */
const FULL: ReadonlySet<Read> = new Set(["refresh", "admin reconcile"]);

async function readVia(
	x: PaidOrder,
	path: Read,
	refund: { body: Record<string, unknown>; ids: readonly string[]; amountMinor: number },
): Promise<number> {
	switch (path) {
		case "refresh":
			return (await refresh(x)).status;
		case "paid webhook":
			return (await x.t.webhook({ type: "paid", orderId: x.id })).status;
		case "refund webhook":
			return (
				await x.t.webhook({
					type: "refund",
					orderId: x.id,
					refundId: refund.ids[0],
					amountMinor: refund.amountMinor,
				})
			).status;
		case "admin reconcile":
			return (await x.admin("reconcile")).status;
		case "verify-refunds":
			return (await x.admin("verify-refunds", { refundIds: refund.ids.slice(0, 50) })).status;
		case "sweep":
			x.t.ageCommands();
			await x.t.sweep();
			return 200;
		case "recovery":
			x.t.ageCommands();
			return (await x.admin("refund", refund.body)).status;
	}
}

/** Order reads, refund reads and refund webhooks show refund `refundId` as `stated()`. */
function answerReads(x: PaidOrder, refundId: string, stated: () => PaymentMoneyOperation) {
	const fetchOrder = x.fake.fetchOrder.bind(x.fake);
	vi.spyOn(x.fake, "fetchOrder").mockImplementation(async (...args) => {
		const order = await fetchOrder(...args);
		return {
			...order,
			operations: (order.operations ?? []).map((o) => (o.id === refundId ? stated() : o)),
		};
	});
	vi.spyOn(x.fake, "fetchRefund").mockImplementation(async () => stated());
	x.fake.resolveWebhookTarget = async (payload): Promise<PaymentWebhookTarget | null> =>
		payload.type === "refund"
			? { providerOrderId: x.id, refund: stated() }
			: { providerOrderId: x.id };
}

type Attribution = "confirmed" | "observed" | "none";

// Refunds carry the request key (as Tap's do): only confirmed evidence or a reply completes it.
it("completes a pending refund command only under confirmed attribution, on every path", async () => {
	let completed = 0;
	let heldOnObserved = 0;
	for (let seed = 1; seed <= 60; seed++) {
		const r = seeded(seed);
		const refundBody = { merchantRefundId: `attr-${seed}`, totalAmount: sar(200) };
		const x = await lostRefundCommand({
			mode: "lost",
			refundMinor: 200,
			merchantRefundId: refundBody.merchantRefundId,
			capabilities: { refundsCarryRequestKey: true, replayableRefundWindowMs: 86_400_000 },
			age: false,
		});
		const { t, id, key } = x;
		const op = t.gateway.order(id).operations.find((o) => o.kind === "refunded");
		if (!op) throw new Error("the lost refund left nothing on the provider");
		const label = `seed ${seed}`;
		const command = () => t.commands()[0];
		const provider = x.fake;
		let confirmedSeen = false;
		let observedSeen = false;
		/** Sufficient evidence the engine was handed during the current step. */
		let served = false;
		/** Any read of the refund happened, so its money must be booked exactly. */
		let read = false;
		let attribution: Attribution = "none";
		let lookup: "found" | "inconclusive" = "inconclusive";
		const stated = (): PaymentMoneyOperation => {
			const { requestKey: _k, requestKeyAttribution: _a, ...base } = { ...op };
			read = true;
			if (attribution === "none") return base;
			if (attribution === "observed") observedSeen = true;
			else {
				confirmedSeen = true;
				served = true;
			}
			return {
				...base,
				requestKey: key,
				...(attribution === "observed" ? { requestKeyAttribution: "observed" as const } : {}),
			};
		};
		answerReads(x, op.id, stated);
		vi.spyOn(provider, "findRefund").mockImplementation(async () => {
			if (lookup === "found") {
				confirmedSeen = true;
				served = true;
				read = true;
				return { status: "found", operation: { ...op, requestKey: key } };
			}
			return { status: "inconclusive", reason: "the search could not single the refund out" };
		});
		// A re-send inside the replay window answers with the same refund: a direct reply.
		vi.spyOn(provider, "refund").mockImplementation(async () => {
			confirmedSeen = true;
			served = true;
			read = true;
			return {
				refundId: op.id,
				providerOrderId: id,
				amountMinor: op.amountMinor,
				state: "succeeded",
				raw: { replayed: true },
			};
		});

		const steps = 2 + Math.floor(r.next() * 3);
		const trace: string[] = [];
		for (let step = 0; step < steps; step++) {
			const path = r.pick(READS);
			attribution = r.pick<Attribution>(["confirmed", "observed", "observed", "none"]);
			lookup = r.next() < 0.3 ? "found" : "inconclusive";
			trace.push(`${path}/${attribution}/${lookup}`);
			const wasPending = command()?.state === "pending";
			const before = confirmedSeen;
			served = false;
			const status = await readVia(x, path, {
				body: refundBody,
				ids: [op.id],
				amountMinor: 200,
			});
			const where = `${label} after ${trace.join(" → ")}`;
			expect(status, where).toBeLessThan(500);
			const state = command()?.state;
			if (wasPending && state !== "pending") {
				expect(confirmedSeen, `${where}: completed without confirmation`).toBe(true);
				expect(state, where).toBe("completed");
			}
			if (!before && !confirmedSeen && observedSeen) expect(state, where).toBe("pending");
			if (served) expect(state, `${where}: sufficient evidence left it ${state}`).toBe("completed");
			const refunded = Number(t.orderRow().refundedAmountMinor);
			if (read) expect(refunded, where).toBe(200);
			else expect(refunded, where).toBeLessThanOrEqual(200);
			if (state === "completed") {
				expect(refunded, where).toBe(200);
				expect(t.callbacksOf("onRefunded"), where).toHaveLength(1);
			}
		}
		if (command()?.state === "completed") completed += 1;
		else if (observedSeen) heldOnObserved += 1;
	}
	// Both outcomes occur, so the oracle holds non-vacuously.
	expect(completed).toBeGreaterThan(5);
	expect(heldOnObserved).toBeGreaterThan(5);
}, 120_000);

const refunded = (x: PaidOrder) => Number(x.t.orderRow().refundedAmountMinor);
const refundCallbacks = (x: PaidOrder) => x.t.callbacksOf("onRefunded").length;
const ownershipDecisions = (x: PaidOrder) => x.t.ledger().refundOwnership?.length ?? 0;
const owner = (x: PaidOrder, refundIds: string[], commandId: string | null) =>
	x.admin("resolve-refund-owner", {
		refundIds,
		commandId,
		reason: "Verified on the provider dashboard",
	});

function overruledOf(response: { body?: unknown }): string[] {
	const keys = (response.body as { overruledKeys?: unknown } | undefined)?.overruledKeys;
	return Array.isArray(keys) ? keys.map(String) : [];
}

function terminal(command: JournalEntry | undefined): boolean {
	if (!command) return false;
	if (command.state === "released") return true;
	return command.state === "completed" && command.awaiting === undefined;
}

type KeyName = "own" | "!foreign" | "~foreign";
type Report = { key: KeyName; strength: "confirmed" | "observed" } | { key: "none" };

function pickReport(r: ReturnType<typeof seeded>): Report {
	const roll = r.next();
	if (roll < 0.3) return { key: "own", strength: "observed" };
	if (roll < 0.58) return { key: r.pick(["!foreign", "~foreign"] as const), strength: "observed" };
	if (roll < 0.7) return { key: "own", strength: "confirmed" };
	if (roll < 0.8) return { key: r.pick(["!foreign", "~foreign"] as const), strength: "confirmed" };
	return { key: "none" };
}

type Seen = Record<string, number>;
const STAGGERED_SEEDS = 60;

// Histories after a lost reply: competing keys, split refunds, same-key reissues after a disown.
it("settles competing keys, split refunds and same-key reissues only on accepted evidence, and every stuck state has a disposition", async () => {
	const seen: Seen = {};
	for (let seed = 1; seed <= 90 + STAGGERED_SEEDS; seed++) {
		const r = seeded(seed);
		const family =
			seed > 90 ? "staggered" : seed % 6 < 3 ? "keys" : seed % 6 < 5 ? "split" : "reissue";
		if (family === "keys") await keysHistory(seed, r, seen);
		else if (family === "split") await splitHistory(seed, r, seen);
		else if (family === "staggered") await splitHistory(seed, r, seen, true);
		else await reissueHistory(seed, r, seen);
	}
	// Every family reaches its interesting states, so the oracle holds non-vacuously.
	const floors: Seen = {
		keysAuto: 3,
		twoObservedHeld: 3,
		attachedHeld: 3,
		contestedDecided: 1,
		disownRefused: 1,
		disowned: 1,
		splitLarge: 2,
		splitFailed: 2,
		splitLargeFailed: 0,
		splitReleased: 0,
		splitAuto: 0,
		reissueConfirmedDisowned: 1,
		reissueNewReceipt: 0,
		reissueAdjudicated: 1,
		staggeredZeroFirst: 5,
		staggeredReopened: 3,
		staggeredSettled: 20,
	};
	for (const [state, floor] of Object.entries(floors))
		expect(seen[state] ?? 0, `${state}: ${JSON.stringify(seen)}`).toBeGreaterThan(floor);
}, 300_000);

/** Several keys, of either strength, reported on one native refund of a lost 400 request. */
async function keysHistory(seed: number, r: ReturnType<typeof seeded>, seen: Seen) {
	const body = { merchantRefundId: `keys-${seed}`, totalAmount: sar(400) };
	const x = await lostRefundCommand({
		mode: "lost",
		paidMinor: 900,
		merchantRefundId: body.merchantRefundId,
		capabilities: { refundsCarryRequestKey: true, replayableRefundWindowMs: 86_400_000 },
		age: false,
	});
	const { key, commandId } = x;
	const op = x.gateway.order(x.id).operations.find((o) => o.kind === "refunded");
	if (!op) throw new Error("the lost refund left nothing on the provider");
	const keyOf = (name: KeyName) => (name === "own" ? key : name);

	let report: Report = { key: "none" };
	let lookup: "found" | "inconclusive" | "attached" = "inconclusive";
	let ownConfirmed = false;
	let ownObserved = false;
	const foreignConfirmed = new Set<string>();
	const foreignObserved = new Set<string>();
	let served = false;
	let booked = false;
	let attachedNow = false;
	const base = (): PaymentMoneyOperation => {
		const { requestKey: _k, requestKeyAttribution: _a, ...rest } = { ...op };
		return rest;
	};
	const stated = (): PaymentMoneyOperation => {
		booked = true;
		if (report.key === "none") return base();
		const value = keyOf(report.key);
		if (report.strength === "confirmed") {
			if (report.key === "own") {
				ownConfirmed = true;
				served = true;
			} else foreignConfirmed.add(value);
		} else if (report.key === "own") ownObserved = true;
		else foreignObserved.add(value);
		return {
			...base(),
			requestKey: value,
			...(report.strength === "observed" ? { requestKeyAttribution: "observed" as const } : {}),
		};
	};
	answerReads(x, op.id, stated);
	vi.spyOn(x.fake, "findRefund").mockImplementation(async () => {
		if (lookup === "found") {
			ownConfirmed = true;
			served = true;
			booked = true;
			return { status: "found", operation: { ...base(), requestKey: key } };
		}
		if (lookup === "attached") {
			// A key the search's attached order states confirmed books the money but counts as observed.
			ownObserved = true;
			booked = true;
			attachedNow = true;
			const order = x.gateway.snapshot(x.id);
			return {
				status: "inconclusive",
				reason: "the search could not single the refund out",
				order: {
					...order,
					operations: (order.operations ?? []).map((o) =>
						o.id === op.id
							? { ...base(), requestKey: key, requestKeyAttribution: "confirmed" as const }
							: o,
					),
				},
			};
		}
		return { status: "inconclusive", reason: "the search could not single the refund out" };
	});
	vi.spyOn(x.fake, "refund").mockImplementation(async () => {
		ownConfirmed = true;
		served = true;
		booked = true;
		return {
			refundId: op.id,
			providerOrderId: x.id,
			amountMinor: op.amountMinor,
			state: "succeeded",
			raw: { replayed: true },
		};
	});

	const trace: string[] = [];
	let twoObservedHeld = false;
	let attachedHeld = false;
	const steps = 2 + Math.floor(r.next() * 4);
	for (let step = 0; step < steps; step++) {
		const path = r.pick(READS);
		report = pickReport(r);
		const roll = r.next();
		lookup = roll < 0.2 ? "found" : roll < 0.6 ? "attached" : "inconclusive";
		trace.push(
			`${path}/${report.key}${report.key === "none" ? "" : `:${report.strength}`}/${lookup}`,
		);
		const where = `keys seed ${seed} after ${trace.join(" → ")}`;
		const wasPending = x.t.commands()[0]?.state === "pending";
		const contestedBefore = foreignConfirmed.size > 0;
		served = false;
		attachedNow = false;
		const status = await readVia(x, path, { body, ids: [op.id], amountMinor: 400 });
		expect(status, where).toBeLessThan(500);
		const state = x.t.commands()[0]?.state;
		if (wasPending && state !== "pending") {
			expect(state, where).toBe("completed");
			expect(ownConfirmed, `${where}: completed without confirmation`).toBe(true);
			expect(contestedBefore, `${where}: completed a receipt two confirmed keys claim`).toBe(false);
			seen.keysAuto = (seen.keysAuto ?? 0) + 1;
		}
		if (served && foreignConfirmed.size === 0)
			expect(state, `${where}: sufficient evidence left it ${state}`).toBe("completed");
		if (state === "pending" && !ownConfirmed) {
			if (ownObserved && foreignObserved.size > 0) twoObservedHeld = true;
			if (attachedNow) attachedHeld = true;
		}
		if (booked) expect(refunded(x), where).toBe(400);
		else expect(refunded(x), where).toBe(0);
		expect(refundCallbacks(x), where).toBeLessThanOrEqual(1);
	}
	if (twoObservedHeld) seen.twoObservedHeld = (seen.twoObservedHeld ?? 0) + 1;
	if (attachedHeld) seen.attachedHeld = (seen.attachedHeld ?? 0) + 1;

	const where = `keys seed ${seed} after ${trace.join(" → ")}`;
	if (!booked) {
		report = { key: "none" };
		await x.admin("reconcile");
	}
	x.t.ageCommands();
	const command = () => x.t.commands()[0];
	if (!terminal(command())) {
		expect(command()?.state, where).toBe("pending");
		const resolve = (fields: Record<string, unknown>) =>
			x.admin("resolve-command", { commandId, ...fields });
		const ours = r.next() < 0.5;
		if (ours) {
			const before = ownershipDecisions(x);
			let named = await resolve({ outcome: "applied", refundId: op.id });
			const overruled = new Set<string>(overruledOf(named));
			if (named.status === 409) {
				// The provider recorded the refund for another request: an explicit ownership decision.
				named = await owner(x, [op.id], commandId);
				for (const k of overruledOf(named)) overruled.add(k);
			}
			expect(named.status, `${where}: ${JSON.stringify(named.body)}`).toBe(200);
			if (!terminal(command())) {
				// A named refund whose records never state this key binds only on an ownership decision.
				const decided = await owner(x, [op.id], commandId);
				expect(decided.status, `${where}: ${JSON.stringify(decided.body)}`).toBe(200);
				for (const k of overruledOf(decided)) overruled.add(k);
			}
			expect(terminal(command()), `${where}: still ${JSON.stringify(command())}`).toBe(true);
			expect(command()?.state, where).toBe("completed");
			expect([...overruled].sort(), where).toEqual([...foreignConfirmed].sort());
			if (foreignConfirmed.size > 0) {
				expect(ownershipDecisions(x), where).toBeGreaterThan(before);
				seen.contestedDecided = (seen.contestedDecided ?? 0) + 1;
			}
		} else if (ownConfirmed) {
			// A confirmed carrier is never disowned: only an explicit ownership decision overrules it.
			const disown = await resolve({ outcome: "not_applied", disownRefundIds: [op.id] });
			expect(disown.status, where).toBe(409);
			seen.disownRefused = (seen.disownRefused ?? 0) + 1;
			expect((await owner(x, [op.id], null)).status, where).toBe(200);
			expect((await resolve({ outcome: "not_applied" })).status, where).toBe(200);
		} else if (ownObserved) {
			expect((await resolve({ outcome: "not_applied" })).status, where).toBe(409);
			const disown = await resolve({ outcome: "not_applied", disownRefundIds: [op.id] });
			expect(disown.status, `${where}: ${JSON.stringify(disown.body)}`).toBe(200);
			expect(disown.body.disownedRefundIds, where).toEqual([op.id]);
			seen.disowned = (seen.disowned ?? 0) + 1;
		} else expect((await resolve({ outcome: "not_applied" })).status, where).toBe(200);
		expect(terminal(command()), `${where}: still ${JSON.stringify(command())}`).toBe(true);
	}
	expect(refunded(x), where).toBe(400);
	expect(refundCallbacks(x), where).toBe(1);
}

/** A 400-like request the provider split into native parts, some failed, after a lost reply. */
async function splitHistory(
	seed: number,
	r: ReturnType<typeof seeded>,
	seen: Seen,
	staggered = false,
) {
	const mode = r.pick(["confirmed", "observed", "none"] as const);
	const x = await paidOrder({
		paidMinor: 900,
		capabilities: { refundsCarryRequestKey: mode !== "none", multipleRefunds: true },
	});
	const count = r.pick([2, 3, 4, 52, 57]);
	const failRate = count > 51 ? 0.1 : 0.3;
	const allFailed = count <= 3 && r.next() < 0.15;
	const parts = Array.from({ length: count }, (_, i) => ({
		id: `part-${seed}-${String(i).padStart(2, "0")}`,
		amountMinor: 1 + Math.floor(r.next() * 12),
		state: allFailed || r.next() < failRate ? ("failed" as const) : ("succeeded" as const),
	}));
	const steps = 1 + Math.floor(r.next() * 3);
	// The staggered plan draws last, so the other seeds replay unchanged.
	const plan = staggered ? staggerPlan(r, parts, steps) : undefined;
	const total = parts.reduce((sum, part) => sum + part.amountMinor, 0);
	const live = parts.filter((part) => part.state === "succeeded");
	const liveSum = live.reduce((sum, part) => sum + part.amountMinor, 0);
	const failed = parts.length - live.length;
	let requestKey = "";
	const shown = new Map<string, PaymentMoneyOperation>();
	const show = (
		part: (typeof parts)[number],
		state: "pending" | "failed" | "succeeded",
		amountMinor: number,
	) => {
		const op: PaymentMoneyOperation = {
			id: part.id,
			kind: "refunded",
			state,
			currency: "SAR",
			amountMinor,
			...(mode === "none"
				? {}
				: { requestKey, requestKeyAttribution: mode as "confirmed" | "observed" }),
		};
		const operations = x.gateway.order(x.id).operations;
		const at = operations.findIndex((candidate) => candidate.id === part.id);
		if (at >= 0) operations[at] = op;
		else operations.push(op);
		shown.set(part.id, op);
	};
	/** Shows batch `batch` (0 at dispatch); true when a part that fails at 0 arrived pending. */
	const deliver = (batch: number): boolean => {
		let pendingZero = false;
		for (const [index, part] of parts.entries()) {
			const timing = plan?.[index];
			if (timing === undefined) {
				if (batch === 0) show(part, part.state, part.amountMinor);
				continue;
			}
			if (timing.zero && timing.fails === batch) show(part, "failed", 0);
			else if (timing.arrives === batch) {
				show(part, timing.zero ? "pending" : part.state, part.amountMinor);
				if (timing.zero) pendingZero = true;
			}
		}
		return pendingZero;
	};
	/** A part that later fails reporting 0 is read while still pending at its amount. */
	const recordPending = async (arrived: boolean) => {
		if (arrived) expect((await x.admin("reconcile")).status).toBeLessThan(500);
	};
	let pendingAtDispatch = false;
	const send = vi.spyOn(x.fake, "refund").mockImplementationOnce(async (_, request) => {
		requestKey = request.idempotencyKey;
		pendingAtDispatch = deliver(0);
		throw new Error("connection lost after the provider processed the request");
	});
	vi.spyOn(x.fake, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "the search could not single the refund out",
	});
	const body = { merchantRefundId: `split-${seed}`, totalAmount: sar(total) };
	const sent = await x.admin("refund", body);
	expect(sent.status).toBe(409);
	const commandId = sent.body.commandId as string;
	const ids = parts.map((part) => part.id);
	const command = () => x.t.commands()[0];
	const trace: string[] = [
		`${count} parts, ${failed} failed, ${mode}${plan ? `, staggered ${JSON.stringify(plan)}` : ""}`,
	];
	let fullRead = false;
	await recordPending(pendingAtDispatch);
	for (let step = 0; step < steps; step++) {
		const wasPending = command()?.state === "pending";
		if (plan) await recordPending(deliver(step + 1));
		const path = r.pick(READS);
		trace.push(path);
		const where = `split seed ${seed} after ${trace.join(" → ")}`;
		// A staggered split's webhooks and refund reads name parts the provider already shows.
		const visible = plan ? ids.filter((partId) => shown.has(partId)) : ids;
		expect(
			await readVia(x, path, {
				body,
				ids: visible,
				amountMinor: shown.get(visible[0] ?? "")?.amountMinor ?? parts[0]?.amountMinor ?? 0,
			}),
			where,
		).toBeLessThan(500);
		if (FULL.has(path)) fullRead = true;
		const state = command()?.state;
		// Only a confirmed key on every part, adding up to the request, settles a split automatically.
		const settles = mode === "confirmed" && failed === 0;
		const current = command();
		if (wasPending && state !== "pending") {
			// A staggered split may also settle failed (all booked parts failed) or at 400 (all live).
			const failedEarly =
				staggered &&
				mode === "confirmed" &&
				current?.state === "completed" &&
				current.result.state === "failed";
			const allLive =
				staggered &&
				mode === "confirmed" &&
				parts.every((part) => (shown.get(part.id)?.state ?? "failed") !== "failed") &&
				current?.state === "completed" &&
				current.result.amountMinor === total;
			expect(
				settles || failedEarly || allLive,
				`${where}: settled ${JSON.stringify(current)}`,
			).toBe(true);
			seen.splitAuto = (seen.splitAuto ?? 0) + 1;
			if (failedEarly) seen.staggeredZeroFirst = (seen.staggeredZeroFirst ?? 0) + 1;
		}
		if (current?.state === "completed" && current.awaiting?.reopened)
			seen.staggeredReopened = (seen.staggeredReopened ?? 0) + 1;
		resultAgreesWithBooks(x, current, where);
		if (fullRead && settles && !staggered) expect(terminal(command()), where).toBe(true);
		if (fullRead && !staggered) expect(refunded(x), where).toBe(liveSum);
		else expect(refunded(x), where).toBeLessThanOrEqual(liveSum);
		expect(refundCallbacks(x), where).toBeLessThanOrEqual(live.length);
	}
	if (plan) await recordPending(deliver(steps + 1));
	const where = `split seed ${seed} after ${trace.join(" → ")}`;
	await x.admin("reconcile");
	await x.admin("reconcile");
	x.t.ageCommands();
	resultAgreesWithBooks(x, command(), `${where} → every part arrived`);
	if (!terminal(command())) {
		const open = command();
		expect(
			open?.state === "pending" || (open?.state === "completed" && open.awaiting?.reopened),
			`${where}: ${JSON.stringify(open)}`,
		).toBe(true);
		const resolve = (fields: Record<string, unknown>) =>
			x.admin("resolve-command", { commandId, ...fields });
		const ours = r.next() < 0.7;
		if (ours) {
			// A set that leaves out a part cannot add up to the request, so it never settles the command.
			const dropped = r.pick(ids);
			const rest = ids.filter((partId) => partId !== dropped);
			const short = await resolve({ outcome: "applied", refundIds: rest });
			const lone = rest.length === 1 ? parts.find((part) => part.id === rest[0]) : undefined;
			const loneIndex = lone ? parts.indexOf(lone) : -1;
			const zeroLone = lone !== undefined && plan?.[loneIndex]?.zero === true;
			if (zeroLone && mode !== "confirmed") {
				// A lone failure reporting 0 that nothing proves would open a hold no proof can clear.
				expect(short.status, `${where}: only ${lone?.id}`).toBe(409);
				expect(terminal(command()), where).toBe(false);
			} else if (zeroLone && liveSum === 0) {
				// The confirmed key proves this lone failure and no part moved money: it settles as failed.
				expect(short.status, `${where}: only ${lone?.id}`).toBe(200);
			} else if (lone?.state === "failed") {
				// One failed ID may be the request's own failure: accepted as a hold that keeps waiting.
				expect(short.status, `${where}: only ${lone.id}`).toBe(200);
				expect(terminal(command()), where).toBe(false);
			} else {
				expect(short.status, `${where}: without ${dropped}`).toBe(409);
				expect(terminal(command()), where).toBe(false);
			}
			// The exhaustive set, failed parts included, in the array alone or split across both fields.
			const scalar = r.next() < 0.5;
			const done = await resolve({
				outcome: "applied",
				...(scalar ? { refundId: ids[0], refundIds: ids.slice(1) } : { refundIds: ids }),
			});
			expect(done.status, `${where}: ${JSON.stringify(done.body)}`).toBe(200);
			expect(command()?.state, where).toBe("completed");
			const settled = command();
			expect(
				settled?.state === "completed" && {
					state: settled.result.state,
					...(liveSum > 0 ? { amountMinor: settled.result.amountMinor } : {}),
				},
				`${where}: ${JSON.stringify(settled)}`,
			).toEqual(liveSum > 0 ? { state: "succeeded", amountMinor: liveSum } : { state: "failed" });
			if (staggered) seen.staggeredSettled = (seen.staggeredSettled ?? 0) + 1;
			if (count > 51) seen.splitLarge = (seen.splitLarge ?? 0) + 1;
			if (failed > 0) seen.splitFailed = (seen.splitFailed ?? 0) + 1;
			if (count > 51 && failed > 0) seen.splitLargeFailed = (seen.splitLargeFailed ?? 0) + 1;
		} else {
			const liveIds = live.map((part) => part.id);
			if (liveIds.length === 0 || mode === "none")
				expect((await resolve({ outcome: "not_applied" })).status, where).toBe(200);
			else if (mode === "confirmed") {
				const disown = await resolve({ outcome: "not_applied", disownRefundIds: liveIds });
				expect(disown.status, where).toBe(409);
				seen.disownRefused = (seen.disownRefused ?? 0) + 1;
				expect((await owner(x, ids, null)).status, where).toBe(200);
				expect((await resolve({ outcome: "not_applied" })).status, where).toBe(200);
			} else {
				expect((await resolve({ outcome: "not_applied" })).status, where).toBe(409);
				const disown = await resolve({ outcome: "not_applied", disownRefundIds: liveIds });
				expect(disown.status, `${where}: ${JSON.stringify(disown.body)}`).toBe(200);
				seen.disowned = (seen.disowned ?? 0) + 1;
			}
			expect(command()?.state, where).toBe("released");
			seen.splitReleased = (seen.splitReleased ?? 0) + 1;
		}
	} else if (staggered) seen.staggeredSettled = (seen.staggeredSettled ?? 0) + 1;
	expect(terminal(command()), `${where}: still ${JSON.stringify(command())}`).toBe(true);
	resultAgreesWithBooks(x, command(), `${where} → terminal`);
	expect(refunded(x), where).toBe(liveSum);
	expect(refundCallbacks(x), where).toBe(live.length);
	expect(send, where).toHaveBeenCalledTimes(1);
}

interface PartTiming {
	/** 0 at dispatch, k before step k, `steps + 1` at the end. */
	arrives: number;
	/** A failed part that first shows pending at its amount, then fails at 0 in batch `fails`. */
	zero: boolean;
	fails: number;
}

/** Mixes failed and paid parts; in about 3 of 5, every failure reports 0 before any payment. */
function staggerPlan(
	r: ReturnType<typeof seeded>,
	parts: Array<{ state: "failed" | "succeeded" }>,
	steps: number,
): PartTiming[] {
	const last = steps + 1;
	const pickIndex = () => Math.floor(r.next() * parts.length);
	if (!parts.some((part) => part.state === "failed")) {
		const index = pickIndex();
		if (parts[index]) parts[index].state = "failed";
	}
	if (!parts.some((part) => part.state === "succeeded")) {
		const index = pickIndex();
		if (parts[index]) parts[index].state = "succeeded";
	}
	if (r.next() < 0.6)
		return parts.map((part) =>
			part.state === "failed"
				? { arrives: 0, zero: true, fails: 1 }
				: { arrives: 2 + Math.floor(r.next() * (last - 1)), zero: false, fails: 0 },
		);
	const failedFirst = r.next() < 0.5;
	const plan = parts.map((part): PartTiming => {
		const zero = part.state === "failed" && r.next() < 0.66;
		const drawn =
			failedFirst && part.state === "failed"
				? 0
				: failedFirst
					? 1 + Math.floor(r.next() * last)
					: Math.floor(r.next() * (last + 1));
		const arrives = zero ? Math.min(drawn, last - 1) : drawn;
		const fails = zero ? Math.min(last, arrives + 1 + Math.floor(r.next() * 2)) : arrives;
		return { arrives, zero, fails };
	});
	const [first] = plan;
	if (first && !plan.some((timing) => timing.arrives === 0)) {
		first.arrives = 0;
		if (first.zero) first.fails = Math.max(first.fails, 1);
	}
	return plan;
}

/** A completed command's saved result agrees with the books (only this request's parts). */
function resultAgreesWithBooks(x: PaidOrder, command: JournalEntry | undefined, where: string) {
	if (command?.state !== "completed" || command.awaiting) return;
	const state = command.result.state;
	if (state === "failed") expect(refunded(x), `${where}: saved failed while money moved`).toBe(0);
	else if (state === "succeeded")
		expect(command.result.amountMinor, `${where}: saved ${JSON.stringify(command.result)}`).toBe(
			refunded(x),
		);
}

/** A disowned dashboard refund, then a same-key reissue whose reply is lost. */
async function reissueHistory(seed: number, r: ReturnType<typeof seeded>, seen: Seen) {
	const body = { merchantRefundId: `reissue-${seed}`, totalAmount: sar(400) };
	const x = await lostRefundCommand({
		paidMinor: 900,
		merchantRefundId: body.merchantRefundId,
		capabilities: { refundsCarryRequestKey: true },
		age: false,
	});
	const { key } = x;
	vi.spyOn(x.fake, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "the search could not single the refund out",
	});
	const dashboard = x.receipt("dashboard", 400, { attribution: "observed" });
	await x.admin("reconcile");
	x.t.ageCommands();
	const released = await x.resolve("not_applied", { disownRefundIds: [dashboard.id] });
	expect(released.status).toBe(200);
	const second = await x.admin("refund", body);
	expect(second.status).toBe(409);
	const reissued = x.gateway.callsOf("refund")[1]?.args[1] as { idempotencyKey: string };
	expect(reissued.idempotencyKey).toBe(key);
	const commandId = second.body.commandId as string;
	const command = () => x.t.commands().find((entry) => entry.id === commandId);
	const trace: string[] = [];
	let newReceipt = false;
	let newRead = false;
	const steps = 2 + Math.floor(r.next() * 3);
	for (let step = 0; step < steps; step++) {
		const roll = r.next();
		const event = roll < 0.45 ? "confirm dashboard" : roll < 0.6 && !newReceipt ? "new" : "none";
		if (event === "confirm dashboard") dashboard.requestKeyAttribution = "confirmed";
		if (event === "new") {
			newReceipt = true;
			x.receipt("new-receipt", 400, { attribution: "confirmed" });
		}
		const path = r.pick(READS.filter((p) => p !== "refund webhook"));
		trace.push(`${event}/${path}`);
		const where = `reissue seed ${seed} after ${trace.join(" → ")}`;
		const ids = newReceipt ? ["new-receipt", dashboard.id] : [dashboard.id];
		const wasPending = command()?.state === "pending";
		expect(await readVia(x, path, { body, ids, amountMinor: 400 }), where).toBeLessThan(500);
		if (newReceipt && (FULL.has(path) || path === "verify-refunds")) newRead = true;
		const state = command()?.state;
		// The disowned refund was known before the reissue as another refund: it never settles it.
		if (wasPending && state !== "pending") {
			expect(newReceipt, `${where}: settled on the disowned refund`).toBe(true);
			expect(command()?.state, where).toBe("completed");
			seen.reissueNewReceipt = (seen.reissueNewReceipt ?? 0) + 1;
		}
		if (newRead) expect(state, `${where}: the new receipt left it ${state}`).toBe("completed");
		if (newRead) expect(refunded(x), where).toBe(800);
		else if (!newReceipt) expect(refunded(x), where).toBe(400);
		else expect([400, 800], where).toContain(refunded(x));
		expect(refundCallbacks(x), where).toBe(refunded(x) / 400);
	}
	const where = `reissue seed ${seed} after ${trace.join(" → ")}`;
	await x.admin("reconcile");
	x.t.ageCommands();
	if (!terminal(command())) {
		expect(newReceipt, where).toBe(false);
		const resolve = (fields: Record<string, unknown>) =>
			x.admin("resolve-command", { commandId, ...fields });
		const confirmed = dashboard.requestKeyAttribution === "confirmed";
		if (confirmed) seen.reissueConfirmedDisowned = (seen.reissueConfirmedDisowned ?? 0) + 1;
		if (r.next() < 0.5) {
			// The provider deduplicated the same-key request onto the old refund: the operator names it.
			const named = await resolve({ outcome: "applied", refundId: dashboard.id });
			expect(named.status, `${where}: ${JSON.stringify(named.body)}`).toBe(200);
			expect(command()?.state, where).toBe("completed");
		} else if (confirmed) {
			expect((await resolve({ outcome: "not_applied" })).status, where).toBe(409);
			const disown = await resolve({ outcome: "not_applied", disownRefundIds: [dashboard.id] });
			expect(disown.status, where).toBe(409);
			seen.disownRefused = (seen.disownRefused ?? 0) + 1;
			expect((await owner(x, [dashboard.id], null)).status, where).toBe(200);
			expect((await resolve({ outcome: "not_applied" })).status, where).toBe(200);
		} else {
			expect((await resolve({ outcome: "not_applied" })).status, where).toBe(409);
			const disown = await resolve({ outcome: "not_applied", disownRefundIds: [dashboard.id] });
			expect(disown.status, `${where}: ${JSON.stringify(disown.body)}`).toBe(200);
			seen.disowned = (seen.disowned ?? 0) + 1;
		}
		seen.reissueAdjudicated = (seen.reissueAdjudicated ?? 0) + 1;
	}
	expect(terminal(command()), `${where}: still ${JSON.stringify(command())}`).toBe(true);
	expect(x.t.commands()[0], where).toMatchObject({
		state: "released",
		disownedRefundIds: [dashboard.id],
	});
	expect(refunded(x), where).toBe(newReceipt ? 800 : 400);
	expect(refundCallbacks(x), where).toBe(newReceipt ? 2 : 1);
}

/** A 900 capture whose 400 refund reply was lost; the provider shows it with the key observed. */
async function observedLoss() {
	const x = await lostRefundCommand({
		mode: "lost",
		paidMinor: 900,
		capabilities: { refundsCarryRequestKey: true },
		age: false,
	});
	const op = x.gateway.order(x.id).operations.find((o) => o.kind === "refunded");
	if (!op) throw Error("refund missing");
	op.requestKey = x.key;
	op.requestKeyAttribution = "observed";
	const lookup = vi
		.spyOn(x.fake, "findRefund")
		.mockResolvedValue({ status: "inconclusive", reason: "scan incomplete" });
	return { ...x, op, lookup, command: () => x.t.commands()[0] };
}

type ObservedLoss = Awaited<ReturnType<typeof observedLoss>>;

const keyedOrder = () =>
	paidOrder({ paidMinor: 900, capabilities: { refundsCarryRequestKey: true } });

for (const path of ["refresh", "reconcile"])
	for (const key of ["same", "foreign"])
		for (const middle of ["absent", "repeat"]) {
			it(`observed ${key} then confirmed after ${middle}, via ${path}`, async () => {
				const x = await observedLoss();
				if (key === "foreign") x.op.requestKey = "foreign";
				await read(x, path);
				expect(x.command()?.state).toBe("pending");
				if (middle === "absent") delete x.op.requestKey;
				await read(x, path);
				expect(x.command()?.state).toBe("pending");
				x.op.requestKey = x.key;
				x.op.requestKeyAttribution = "confirmed";
				await read(x, path);
				expect(x.t.orderRow().refundedAmountMinor).toBe(400);
				expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
				if (key === "same") expect(x.command()?.state).toBe("completed");
				else {
					x.t.ageCommands();
					expect((await x.resolve("not_applied")).status).toBe(409);
				}
			});
		}

for (const path of ["refresh", "reconcile"])
	for (const late of ["inconclusive", "found", "typed"]) {
		it(`sweep settles during ${path}, inline answer ${late}`, async () => {
			const x = await observedLoss(),
				entered = deferred(),
				resume = deferred();
			const operation: PaymentMoneyOperation = { ...x.op, requestKeyAttribution: "confirmed" };
			x.lookup
				.mockImplementationOnce(async () => {
					entered.resolve();
					await resume.promise;
					if (late === "typed")
						throw new PaymentProviderError("fake", "conflict", { discrepancy: true });
					return late === "found"
						? { status: "found", operation }
						: { status: "inconclusive", reason: "timeout" };
				})
				.mockResolvedValue({ status: "found", operation });
			const active = read(x, path);
			await entered.promise;
			try {
				vi.useFakeTimers({ toFake: ["Date"] });
				vi.setSystemTime(Date.now() + 86400000);
				expect((await x.t.sweep()).commands.settled).toBe(1);
			} finally {
				resume.resolve();
				vi.useRealTimers();
			}
			await active;
			expect(x.command()).toMatchObject({ state: "completed", result: { refundId: x.op.id } });
			expect(x.gateway.callsOf("refund")).toHaveLength(1);
			expect(x.lookup).toHaveBeenCalledTimes(2);
			expect(x.t.orderRow().refundedAmountMinor).toBe(400);
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		});
	}

for (const amount of [0, 500, 10001])
	for (const path of ["refresh", "reconcile"]) {
		it(`operator reviews two copies, ${path} brings ${amount}`, async () => {
			const x = await keyedOrder();
			vi.spyOn(x.fake, "fetchOrder").mockRejectedValueOnce(
				captureConflict(x.capture, [10001, 10002]),
			);
			await x.admin("reconcile");
			const token = disputed(x)?.generation;
			expect(token).toBeTruthy();
			const capture = x.gateway.order(x.id).operations[0];
			if (!capture) throw Error("capture missing");
			capture.amountMinor = amount;
			if (amount === 10001)
				vi.spyOn(x.fake, "fetchOrder").mockRejectedValueOnce(
					captureConflict(x.capture, [10001, 10002]),
				);
			await read(x, path);
			if (amount === 10001) {
				expect(disputed(x)?.generation).toBe(token);
				expect((await resolveCapture(x, 0, token)).status).toBe(200);
			} else {
				const stale = await resolveCapture(x, 0, token);
				expect(stale.body.code).toBe("DECISION_STALE");
				expect(disputed(x)?.observedMinor).toContain(amount);
			}
		});
	}

for (const pending of [350, 500])
	for (const ceiling of [200, 300])
		for (const repeat of [false, true]) {
			it(`pending receipt ${pending} above ${ceiling}, replay ${repeat}`, async () => {
				const x = await keyedOrder();
				x.gateway.refundMode = "pending";
				expect(
					(await x.admin("refund", { merchantRefundId: "open", totalAmount: sar(pending) })).status,
				).toBe(200);
				vi.spyOn(x.fake, "fetchOrder").mockRejectedValue(
					captureConflict(x.capture, [100, ceiling]),
				);
				await x.admin("reconcile");
				expect((await resolveCapture(x, pending, disputed(x)?.generation)).status).toBe(200);
				if (repeat) await x.admin("reconcile");
				expect(disputed(x)).toBeUndefined();
				books(x.t, pending);
				expect(x.t.orderRow().pendingRefundAmountMinor).toBe(pending);
			});
		}

for (const path of ["refresh", "reconcile"]) {
	for (const amount of [120, 400]) {
		it(`disown loses a guarded write to confirmation of ${amount} via ${path}`, async () => {
			const x = await observedLoss();
			x.op.amountMinor = amount;
			await read(x, path);
			x.t.ageCommands();
			const release = await interleave(
				x,
				() => x.resolve("not_applied", { disownRefundIds: [x.op.id] }),
				async () => {
					x.op.requestKeyAttribution = "confirmed";
					await read(x, path);
				},
			);
			expect(release.status).toBe(409);
			expect(x.command()?.state).toBe(amount === 400 ? "completed" : "pending");
			expect(x.t.orderRow().refundedAmountMinor).toBe(amount);
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		});
	}
	for (const lookup of [false, true]) {
		it(`two confirmed keys for one native refund, lookup ${lookup} via ${path}`, async () => {
			const x = await observedLoss();
			x.op.requestKey = "foreign";
			x.op.requestKeyAttribution = "confirmed";
			await read(x, path);
			x.op.requestKey = x.key;
			if (lookup) {
				x.lookup.mockResolvedValue({ status: "found", operation: { ...x.op } });
				await x.admin("refund", { merchantRefundId: "lost", totalAmount: sar(400) });
			} else await read(x, path);
			expect(x.t.orderRow().refundedAmountMinor).toBe(400);
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
			expect(x.command()?.state).toBe("pending");
			x.t.ageCommands();
			expect((await x.resolve("applied", { refundId: x.op.id })).status).toBe(200);
			expect(x.command()).not.toHaveProperty("awaiting");
		});
	}
	for (const amount of [350, 500]) {
		it(`verified hold for ${amount} survives capture decision and late receipt via ${path}`, async () => {
			const x = await lostRefundCommand({
				paidMinor: 900,
				capabilities: { refundsCarryRequestKey: true },
				refundMinor: amount,
				merchantRefundId: "hold",
			});
			expect((await x.resolve("applied", { refundId: "receipt" })).status).toBe(200);
			vi.spyOn(x.fake, "fetchOrder").mockRejectedValueOnce(captureConflict(x.capture, [100, 300]));
			await x.admin("reconcile");
			expect((await resolveCapture(x, amount, disputed(x)?.generation)).status).toBe(200);
			expect(x.t.commands()[0]).toHaveProperty("awaiting");
			const native = x.gateway.order(x.id);
			const capture = native.operations.find((op) => op.kind === "captured");
			if (!capture) throw new Error("missing capture");
			capture.amountMinor = amount;
			x.receipt("receipt", amount);
			await read(x, path);
			await read(x, path);
			expect(x.t.commands()[0]).not.toHaveProperty("awaiting");
			expect(x.t.orderRow()).toMatchObject({
				capturedAmountMinor: amount,
				refundedAmountMinor: amount,
			});
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		});
	}
	for (const target of [0, 200]) {
		it(`explicit zero after amendments to 400 and ${target} via ${path}`, async () => {
			const x = await keyedOrder();
			vi.spyOn(x.fake, "fetchOrder").mockRejectedValueOnce(
				captureConflict(x.capture, [10001, 10003]),
			);
			await x.admin("reconcile");
			expect((await resolveCapture(x, 0, disputed(x)?.generation)).status).toBe(200);
			for (const amount of [400, target]) {
				const decision = x.t.ledger().captureDecisions?.at(-1);
				expect(
					(
						await x.admin("amend-capture", {
							captureId: x.capture,
							decisionId: decision?.id,
							capturedAmount: sar(amount),
							reason: "Verified statement",
						})
					).status,
				).toBe(200);
			}
			const capture = x.gateway.order(x.id).operations.find((op) => op.kind === "captured");
			if (!capture) throw new Error("missing capture");
			capture.amountMinor = 0;
			await read(x, path);
			const token = disputed(x)?.generation;
			await read(x, path);
			if (target) expect(disputed(x)?.observedMinor).toEqual([0]);
			else expect(disputed(x)).toBeUndefined();
			expect(disputed(x)?.generation).toBe(token);
			books(x.t, target);
		});
	}
}

const FOREIGN_KEY = "gccp-foreign-request-key-from-another-system";
const PATHS = ["reconcile", "sweep"] as const;
type Path = (typeof PATHS)[number];

/** A reconcile, or the sweep once the command aged. */
async function evidence(x: ObservedLoss, path: Path) {
	if (path === "sweep") {
		x.t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
		x.t.ageCommands();
		await x.t.sweep();
	} else expect((await read(x, path)).status).toBe(200);
}

/** The lost refund, read once and aged, so operator decisions are accepted. */
async function readLoss() {
	const x = await observedLoss();
	await read(x, "reconcile");
	x.t.ageCommands();
	return x;
}

for (const path of PATHS) {
	for (const winner of ["decision", "confirmation"] as const) {
		it(`no-owner decision vs ${path}, ${winner} commits first`, async () => {
			const x = await readLoss();
			const decide = () => x.assign([x.op.id], null);
			x.op.requestKeyAttribution = "confirmed";
			if (winner === "confirmation") {
				const result = await interleave(x, decide, () => evidence(x, path));
				// The confirmed key completed the command first: its result now names the refund.
				expect(result.status).toBe(409);
				expect(x.command()?.state).toBe("completed");
				expect(x.t.ledger().refundOwnership).toBeUndefined();
			} else {
				await interleave(
					x,
					() => evidence(x, path),
					async () => {
						expect((await decide()).status).toBe(200);
					},
				);
				expect(x.command()?.state).toBe("pending");
				expect(x.t.ledger().refundOwnership).toHaveLength(1);
				expect((await x.resolve("not_applied")).status).toBe(200);
			}
			booked(x, 400, 1);
		});
	}
}

for (const path of PATHS) {
	for (const failedAmount of [0, 280]) {
		for (const receipts of ["failed part first", "paid part first"] as const) {
			for (const winner of ["name", "read"] as const) {
				it(`split name vs ${path}, failure of ${failedAmount}, ${receipts}, ${winner} commits first`, async () => {
					const x = await observedLoss();
					x.op.amountMinor = 280;
					x.op.state = "pending";
					x.op.requestKeyAttribution = "confirmed";
					await read(x, "reconcile");
					x.t.ageCommands();
					expect(x.command()?.state).toBe("pending");
					const paid: PaymentMoneyOperation = {
						...x.op,
						id: "late-part",
						state: "succeeded",
						amountMinor: 120,
					};
					const name = () => x.resolve("applied", { refundIds: [x.op.id, paid.id] });
					if (receipts === "paid part first") x.gateway.order(x.id).operations.push(paid);
					x.op.state = "failed";
					x.op.amountMinor = failedAmount;
					let named = 0;
					if (winner === "name")
						await interleave(
							x,
							() => evidence(x, path),
							async () => {
								named = (await name()).status;
							},
						);
					else named = (await interleave(x, name, () => evidence(x, path))).status;
					expect(named).toBeLessThan(500);
					if (receipts === "failed part first") x.gateway.order(x.id).operations.push(paid);
					await read(x, "reconcile");
					await read(x, "reconcile");
					booked(x, 120, 1);
					expect(x.command()).toMatchObject({
						state: "completed",
						result: { state: "succeeded", amountMinor: 120 },
					});
					expect(x.command()).not.toHaveProperty("awaiting");
				});
			}
		}
	}
}

/** Releases the lost command and disowns its observed refund. */
async function disownLoss() {
	const x = await readLoss();
	expect((await x.resolve("not_applied", { disownRefundIds: [x.op.id] })).status).toBe(200);
	return x;
}

for (const path of PATHS) {
	for (const confirmBeforeSend of [false, true]) {
		it(`late confirmation via ${path}, before reissue = ${confirmBeforeSend}`, async () => {
			const x = await disownLoss();
			const confirm = async () => {
				x.op.requestKeyAttribution = "confirmed";
				await evidence(x, path);
			};
			if (confirmBeforeSend) await confirm();
			x.gateway.refundMode = "dropped";
			const next = await x.admin("refund", { merchantRefundId: "lost", totalAmount: sar(400) });
			expect(next.status).toBe(409);
			x.t.ageCommands();
			if (!confirmBeforeSend) await confirm();
			await read(x, "reconcile");
			expect(x.t.commands()[1]?.state).toBe("pending");
			expect((await x.assign([x.op.id], String(next.body.commandId))).status).toBe(200);
			expect(x.t.commands()[1]?.state).toBe("completed");
			booked(x, 400, 1);
		});
	}
}

for (const path of PATHS) {
	for (const via of ["reply", "lookup"] as const) {
		it(`reissue answered through its ${via} with the disowned refund, follow-up via ${path}`, async () => {
			const x = await disownLoss();
			const own = { ...x.op, requestKeyAttribution: "confirmed" as const };
			if (via === "reply")
				vi.spyOn(x.fake, "refund").mockResolvedValueOnce({
					refundId: x.op.id,
					providerOrderId: x.id,
					amountMinor: 400,
					state: "succeeded",
					raw: {},
				});
			else {
				x.gateway.refundMode = "dropped";
				x.lookup.mockResolvedValue({ status: "found", operation: own });
			}
			const body = { merchantRefundId: "lost", totalAmount: sar(400) };
			const next = await x.admin("refund", body);
			expect(next.status).toBe(409);
			x.t.ageCommands();
			if (via === "lookup") expect((await x.admin("refund", body)).status).toBeLessThan(500);
			await evidence(x, path);
			// The disowned refund predates this dispatch: only an operator assigns it.
			expect(x.t.commands()[1]?.state).toBe("pending");
			booked(x, 400, 1);
			expect((await x.assign([x.op.id], x.t.commands()[1]?.id)).status).toBe(200);
			expect(x.t.commands()[1]).toMatchObject({
				state: "completed",
				result: { refundId: x.op.id },
			});
			booked(x, 400, 1);
		});
	}
}

for (const first of ["none", "command"] as const) {
	it(`opposite owner decisions race, ${first} commits first`, async () => {
		const x = await readLoss();
		const decide = (own: boolean) => x.assign([x.op.id], own ? x.command()?.id : null);
		const late = await interleave(
			x,
			() => decide(first === "none"),
			async () => {
				expect((await decide(first === "command")).status).toBe(200);
			},
		);
		// A no-owner decision cannot override the operator's earlier word for the command.
		expect(late.status).toBe(first === "none" ? 200 : 409);
		expect(x.command()?.state).toBe("completed");
		expect(x.t.ledger().refundOwnership).toHaveLength(first === "none" ? 2 : 1);
		booked(x, 400, 1);
	});
}

for (const path of PATHS) {
	for (const winner of ["decision", "confirmation"] as const) {
		it(`owner decision for the command vs ${path}, ${winner} commits first`, async () => {
			const x = await readLoss();
			x.op.requestKeyAttribution = "confirmed";
			if (winner === "confirmation") {
				const result = await interleave(
					x,
					() => x.assign([x.op.id]),
					() => evidence(x, path),
				);
				expect(result.status).toBe(200);
			} else
				await interleave(
					x,
					() => evidence(x, path),
					async () => {
						expect((await x.assign([x.op.id])).status).toBe(200);
					},
				);
			expect(x.command()).toMatchObject({
				state: "completed",
				result: { refundId: x.op.id, amountMinor: 400, state: "succeeded" },
			});
			booked(x, 400, 1);
		});
	}
}

for (const path of PATHS) {
	for (const winner of ["name", "competing read"] as const) {
		it(`naming vs a competing confirmed key via ${path}, ${winner} commits first`, async () => {
			const x = await readLoss();
			const name = () => x.resolve("applied", { refundId: x.op.id });
			x.op.requestKey = FOREIGN_KEY;
			x.op.requestKeyAttribution = "confirmed";
			if (winner === "name")
				await interleave(
					x,
					() => evidence(x, path),
					async () => {
						expect((await name()).status).toBe(200);
					},
				);
			else {
				const named = await interleave(x, name, () => evidence(x, path));
				// The provider now names another request: only an explicit, audited decision assigns it.
				expect(named.status).toBe(409);
				const decided = await x.assign([x.op.id]);
				expect(decided.status).toBe(200);
				expect(decided.body.overruledKeys).toEqual([FOREIGN_KEY]);
				expect(x.t.ledger().refundOwnership).toHaveLength(1);
			}
			expect(x.command()).toMatchObject({ state: "completed", result: { refundId: x.op.id } });
			expect(x.command()).not.toHaveProperty("awaiting");
			booked(x, 400, 1);
		});
	}
}

for (const winner of ["release", "decision"] as const) {
	it(`disown vs owner decision, ${winner} commits first`, async () => {
		const x = await readLoss();
		const release = () => x.resolve("not_applied", { disownRefundIds: [x.op.id] });
		const decide = () => x.assign([x.op.id]);
		if (winner === "release") {
			const late = await interleave(x, decide, async () => {
				expect((await release()).status).toBe(200);
			});
			expect(late.status).toBe(409);
			expect(x.command()?.state).toBe("released");
			expect(x.t.ledger().refundOwnership).toBeUndefined();
		} else {
			const late = await interleave(x, release, async () => {
				expect((await decide()).status).toBe(200);
			});
			expect(late.status).toBe(409);
			expect(x.command()).toMatchObject({ state: "completed", result: { refundId: x.op.id } });
		}
		booked(x, 400, 1);
	});
}

type KeyKind = "confirmed" | "observed" | "none";

/** A 3000 capture and a lost (or, with `hold`, in-flight) 400 refund on a multi-refund provider. */
async function splitOrder(options: { hold?: boolean } = {}) {
	const capabilities = { multipleRefunds: true, refundsCarryRequestKey: false };
	const body = { merchantRefundId: "split", totalAmount: sar(400) };
	const release = deferred();
	let reply: (key: string) => PaymentRefundResult = () => {
		throw new Error("socket hang up");
	};
	let sending: Promise<HttpResult> | undefined;
	let x: PaidOrder & { commandId: string; key: string };
	if (options.hold) {
		const order = await paidOrder({ capabilities, paidMinor: 3000 });
		vi.spyOn(order.fake, "findRefund").mockResolvedValue({
			status: "inconclusive",
			reason: "scan incomplete",
		});
		const entered = deferred();
		vi.spyOn(order.fake, "refund").mockImplementationOnce(async (_providerOrderId, args) => {
			entered.resolve();
			await release.promise;
			return reply(args.idempotencyKey);
		});
		sending = order.admin("refund", body);
		await entered.promise;
		const first = order.t.commands()[0];
		if (first?.state !== "pending" || !first.requestKey) throw new Error("missing command");
		x = { ...order, commandId: first.id, key: first.requestKey };
	} else {
		x = await lostRefundCommand({ capabilities, paidMinor: 3000, merchantRefundId: "split" });
		vi.spyOn(x.fake, "findRefund").mockResolvedValue({
			status: "inconclusive",
			reason: "scan incomplete",
		});
	}
	const { t, gateway, id, commandId, key } = x;
	const receipt = (
		refundId: string,
		amountMinor: number,
		state: NonNullable<PaymentMoneyOperation["state"]>,
		keyed: KeyKind = "confirmed",
	) => {
		const op: PaymentMoneyOperation = {
			id: refundId,
			kind: "refunded",
			currency: "SAR",
			state,
			amountMinor,
			...(keyed !== "none" ? { requestKey: key } : {}),
			...(keyed === "observed" ? { requestKeyAttribution: "observed" as const } : {}),
		};
		gateway.order(id).operations.push(op);
		return op;
	};
	return {
		...x,
		command: () => t.commands()[0],
		receipt,
		name: (refundIds: string[]) =>
			x.admin("resolve-command", { commandId, outcome: "applied", refundIds }),
		assign: (refundIds: string[], owner: string | null = commandId) =>
			x.admin("resolve-refund-owner", {
				commandId: owner,
				reason: "Provider dashboard",
				refundIds,
			}),
		notApplied: () => x.admin("resolve-command", { commandId, outcome: "not_applied" }),
		retry: () => x.admin("refund", body),
		async read(path: Path) {
			if (path === "sweep") {
				t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
				await t.sweep();
			} else expect((await x.admin("reconcile")).status).toBe(200);
		},
		dispatches: () => gateway.callsOf("refund").length + (options.hold ? 1 : 0),
		setReply(next: (key: string) => PaymentRefundResult) {
			reply = next;
		},
		releaseReply() {
			release.resolve();
			if (!sending) throw new Error("no dispatch in flight");
			return sending;
		},
	};
}

type Split = Awaited<ReturnType<typeof splitOrder>>;

/** The failed leg, seen pending at 280, then failing at 0: the command is saved failed. */
async function savedFailed(x: Split, path: Path = "reconcile") {
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.read(path);
	leg.state = "failed";
	leg.amountMinor = 0;
	await x.read(path);
	expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
	return leg;
}

const REOPEN_ACTIONS = [
	"name both",
	"retry",
	"not_applied",
	"assign failed",
	"no-owner paid",
] as const;
for (const path of PATHS) {
	for (const action of REOPEN_ACTIONS) {
		for (const winner of ["read", "action"] as const) {
			it(`reopening ${path} vs ${action}, ${winner} commits first`, async () => {
				const x = await splitOrder();
				await savedFailed(x);
				x.receipt("paid-leg", 120, "succeeded");
				const reopen = () => x.read(path);
				let status = 0;
				let replayed: unknown;
				const act = async () => {
					if (action === "name both") status = (await x.name(["failed-leg", "paid-leg"])).status;
					else if (action === "retry") {
						const answer = await x.retry();
						status = answer.status;
						replayed = answer.body.state;
					} else if (action === "not_applied") status = (await x.notApplied()).status;
					else if (action === "assign failed") status = (await x.assign(["failed-leg"])).status;
					else status = (await x.assign(["paid-leg"], null)).status;
				};
				const writes = action === "name both" || action === "assign failed";
				if (writes && winner === "action") await interleave(x, reopen, act);
				else if (writes) await interleave(x, act, reopen);
				else if (winner === "action") {
					await act();
					await reopen();
				} else {
					await reopen();
					await act();
				}
				await x.read("reconcile");
				booked(x, 120, 1);
				if (action === "name both") {
					expect(status).toBe(200);
					await agrees(x, { state: "succeeded", amountMinor: 120 });
				} else if (action === "retry") {
					// The retry replays what the journal said when it committed, never a re-send.
					expect(status).toBe(200);
					expect(replayed).toBe(winner === "action" ? "failed" : "pending");
					expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
				} else if (action === "not_applied") {
					expect(status).toBe(409);
					expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
				} else if (action === "assign failed") {
					expect(status).toBe(200);
					expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
					expect((await x.assign(["paid-leg"])).status).toBe(200);
					await agrees(x, { state: "succeeded", amountMinor: 120 });
				} else {
					// Before the read the paid part is not recorded, so the decision answers 409 until it is.
					expect(status).toBe(winner === "action" ? 409 : 200);
					if (winner === "action") expect((await x.assign(["paid-leg"], null)).status).toBe(200);
					await agrees(x, { state: "failed", amountMinor: 400 });
				}
				booked(x, 120, 1);
			});
		}
	}
}

const failedLegReply = (x: Split) => (key: string) =>
	({
		providerOrderId: x.id,
		refundId: "failed-leg",
		state: "failed",
		amountMinor: 0,
		operations: [
			{
				id: "failed-leg",
				kind: "refunded",
				currency: "SAR",
				state: "failed",
				amountMinor: 0,
				requestKey: key,
			},
		],
		raw: {},
	}) satisfies PaymentRefundResult;

for (const path of PATHS) {
	for (const when of ["first", "after failure", "after reopen", "after naming"] as const) {
		it(`late reply ${when}, reads via ${path}`, async () => {
			const x = await splitOrder({ hold: true });
			x.setReply(failedLegReply(x));
			const leg = x.receipt("failed-leg", 280, "pending");
			await x.read(path);
			leg.state = "failed";
			leg.amountMinor = 0;
			let answered: unknown;
			if (when === "first") answered = (await x.releaseReply()).body.state;
			await x.read(path);
			expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
			if (when === "after failure") answered = (await x.releaseReply()).body.state;
			x.receipt("paid-leg", 120, "succeeded");
			await x.read(path);
			expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
			if (when === "after reopen") answered = (await x.releaseReply()).body.state;
			if (when === "after naming") {
				// The reopened hold keeps its dispatch fields: naming answers 409 inside the grace.
				expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(409);
				x.t.ageCommands();
				expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
				await x.releaseReply();
				booked(x, 120, 1);
				await agrees(x, { state: "succeeded", amountMinor: 120 });
				return;
			}
			booked(x, 120, 1);
			// A reply that lands after the reopen must not contradict the reopened hold.
			if (when === "after reopen") expect(answered).toBe("pending");
			else expect(answered).toBe("failed");
			expect(x.command()).toMatchObject({
				awaiting: { reopened: true, amountMinor: 400 },
				result: { state: "pending" },
			});
			expect((await x.retry()).body).toMatchObject({ state: "pending" });
		});
	}
}

for (const path of PATHS) {
	for (const carrier of ["confirmed", "observed", "none"] as const) {
		for (const winner of ["release", "read"] as const) {
			it(`all-failed release vs late ${carrier}-key live refund via ${path}, ${winner} commits first`, async () => {
				const x = await splitOrder();
				expect((await x.name(["dash-1"])).status).toBe(200);
				x.receipt("dash-1", 0, "failed", "none");
				await x.read("reconcile");
				expect(x.command()).toHaveProperty("awaiting");
				x.receipt("late", 400, "succeeded", carrier);
				let status = 0;
				const release = async () => {
					status = (await x.notApplied()).status;
				};
				if (winner === "release") await interleave(x, () => x.read(path), release);
				else await interleave(x, release, () => x.read(path));
				await x.read("reconcile");
				booked(x, 400, 1);
				const entry = x.command();
				if (winner === "release" || carrier === "none") {
					expect(status).toBe(200);
					expect(entry?.state).toBe("released");
				} else if (carrier === "confirmed") {
					// The live refund under the confirmed key settled the hold before the release.
					expect(status).toBe(409);
					await agrees(x, { state: "succeeded", amountMinor: 400 });
				} else {
					expect(status).toBe(409);
					expect(entry).toHaveProperty("awaiting");
				}
			});
		}
	}
}

type SplitEvent = "failed pending" | "failed" | "paid";
const SHAPES: Array<{ label: string; failedMinor: number; orders: SplitEvent[][] }> = [
	{
		label: "zero, seen at 280",
		failedMinor: 0,
		orders: [
			["paid", "failed pending", "failed"],
			["failed pending", "paid", "failed"],
			["failed pending", "failed", "paid"],
		],
	},
	{
		label: "zero, never seen at 280",
		failedMinor: 0,
		orders: [
			["paid", "failed"],
			["failed", "paid"],
		],
	},
	{
		label: "own 280, seen pending",
		failedMinor: 280,
		orders: [
			["paid", "failed pending", "failed"],
			["failed pending", "paid", "failed"],
			["failed pending", "failed", "paid"],
		],
	},
	{
		label: "own 280, never pending",
		failedMinor: 280,
		orders: [
			["paid", "failed"],
			["failed", "paid"],
		],
	},
];
const CLOSES = ["name both", "assign both", "assign failed first"] as const;

for (const shape of SHAPES) {
	for (const events of shape.orders) {
		for (const keyed of ["confirmed", "none"] as const) {
			for (const close of CLOSES) {
				for (const path of PATHS) {
					it(`split, failed part ${shape.label}; ${events.join(" → ")}; key ${keyed}; ${close}; via ${path}`, async () => {
						const x = await splitOrder();
						let leg: PaymentMoneyOperation | undefined;
						for (const event of events) {
							if (event === "paid") x.receipt("paid-leg", 120, "succeeded", keyed);
							else if (event === "failed pending")
								leg = x.receipt("failed-leg", 280, "pending", keyed);
							else if (leg) {
								leg.state = "failed";
								leg.amountMinor = shape.failedMinor;
							} else leg = x.receipt("failed-leg", shape.failedMinor, "failed", keyed);
							await x.read(path);
						}
						booked(x, 120, 1);
						const statuses: number[] = [];
						if (close === "name both")
							statuses.push((await x.name(["failed-leg", "paid-leg"])).status);
						else if (close === "assign both")
							statuses.push((await x.assign(["failed-leg", "paid-leg"])).status);
						else {
							statuses.push((await x.assign(["failed-leg"])).status);
							statuses.push((await x.assign(["paid-leg"])).status);
						}
						await x.read("reconcile");
						booked(x, 120, 1);
						expect(statuses.every((status) => status === 200)).toBe(true);
						// Both parts live under a confirmed key settle 400 pending, then refundFailed fires.
						const bothLive =
							keyed === "confirmed" &&
							events.includes("failed pending") &&
							events.indexOf("paid") < events.indexOf("failed");
						await agrees(
							x,
							bothLive
								? { state: "pending", amountMinor: 400 }
								: { state: "succeeded", amountMinor: 120 },
						);
						if (bothLive) expect(x.t.callbacksOf("onRefundFailed")).toHaveLength(1);
						booked(x, 120, 1);
					});
				}
			}
		}
	}
}

function liveById(x: Split): Map<string, number> {
	const live = new Map<string, number>();
	for (const entry of Object.values(x.t.ledger().entries)) {
		if (entry.kind !== "refunded") continue;
		const view = refundView(entry);
		if (isLiveRefund(view)) live.set(entry.id, view.amountMinor + view.remainderMinor);
	}
	return live;
}

function resultIds(result: Record<string, unknown>): string[] {
	const ids = new Set<string>();
	if (typeof result.refundId === "string" && result.refundId) ids.add(result.refundId);
	for (const operation of (result.operations as Array<{ id?: unknown }> | undefined) ?? [])
		if (typeof operation.id === "string") ids.add(operation.id);
	return [...ids];
}

/** A hold says pending; a terminal result states the live money it names, incl. keyed refunds. */
function oracle(x: Split, keyed: readonly string[], snapshot = false) {
	const entry = x.command();
	if (entry?.state !== "completed") return;
	const result = entry.result as { state?: unknown; amountMinor?: unknown };
	if (entry.awaiting) {
		expect({ held: true, state: result.state }).toEqual({ held: true, state: "pending" });
		return;
	}
	const live = liveById(x);
	const named = resultIds(entry.result);
	const sum = named.reduce((total, id) => total + (live.get(id) ?? 0), 0);
	const pendingSnapshot = snapshot && result.state === "pending" && result.amountMinor === 400;
	if (result.state === "failed")
		expect({ failed: true, namedLive: sum }).toEqual({ failed: true, namedLive: 0 });
	else if (!pendingSnapshot)
		expect({ terminal: true, amountMinor: result.amountMinor }).toEqual({
			terminal: true,
			amountMinor: sum,
		});
	for (const id of keyed) if (live.has(id)) expect(named).toContain(id);
}

type LateEvent = "paid" | "failed" | "answer";
const LATE_ORDERS: LateEvent[][] = [
	["paid", "failed", "answer"],
	["paid", "answer", "failed"],
	["failed", "paid", "answer"],
	["failed", "answer", "paid"],
	["answer", "paid", "failed"],
	["answer", "failed", "paid"],
];
const LATE_CLOSES = ["name both", "assign both", "none"] as const;

for (const source of ["reply", "lookup"] as const) {
	for (const seen of [true, false]) {
		for (const events of LATE_ORDERS) {
			for (const close of LATE_CLOSES) {
				for (const path of PATHS) {
					it(`late ${source} answer; failed part ${seen ? "seen at 280" : "never seen"}; ${events.join(" → ")}; ${close}; via ${path}`, async () => {
						const x = await splitOrder({ hold: source === "reply" });
						const find = x.fake.findRefund;
						if (!find) throw new Error("the fake provider looks refunds up");
						const lookup = vi.mocked(find);
						const answer = async () => {
							if (source === "reply") {
								x.setReply(failedLegReply(x));
								return (await x.releaseReply()).body;
							}
							const op = failedLegReply(x)(x.key).operations[0] as PaymentMoneyOperation;
							lookup.mockResolvedValue({ status: "found", operation: { ...op } });
							try {
								return (await x.retry()).body;
							} finally {
								lookup.mockResolvedValue({ status: "inconclusive", reason: "scan incomplete" });
							}
						};
						let answered: Record<string, unknown> = {};
						let paidFirst = false;
						for (const event of events) {
							if (event === "paid") {
								x.receipt("paid-leg", 120, "succeeded");
								await x.read(path);
							} else if (event === "failed") {
								if (seen) {
									const leg = x.receipt("failed-leg", 280, "pending");
									await x.read(path);
									leg.state = "failed";
									leg.amountMinor = 0;
								} else x.receipt("failed-leg", 0, "failed");
								await x.read(path);
							} else {
								paidFirst = events.indexOf("paid") < events.indexOf("answer");
								answered = await answer();
							}
							oracle(x, ["paid-leg"], true);
						}
						booked(x, 120, 1);
						// The answer never says failed once the paid part under the key was booked before it.
						if (paidFirst) expect({ answered: answered.state }).not.toEqual({ answered: "failed" });
						const held = x.command();
						if (held?.state === "completed" && held.awaiting) {
							const replay = await x.retry();
							expect({ replayed: replay.body.state }).toEqual({ replayed: "pending" });
						}
						x.t.ageCommands();
						if (close === "name both")
							expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
						else if (close === "assign both")
							expect((await x.assign(["failed-leg", "paid-leg"])).status).toBe(200);
						await x.read("reconcile");
						booked(x, 120, 1);
						oracle(x, ["paid-leg"], true);
						if (close !== "none") {
							const entry = x.command();
							expect(entry).not.toHaveProperty("awaiting");
							const replay = await x.retry();
							expect(replay.body).toMatchObject({
								state: (entry as unknown as { result: { state: string } }).result.state,
							});
							expect(replay.body.state).not.toBe("failed");
						}
						booked(x, 120, 1);
					});
				}
			}
		}
	}
}

const LANDINGS = ["named", "other confirmed", "other observed", "other keyless"] as const;
const TIMINGS = ["before the read", "between read and write", "after the release"] as const;

for (const landing of LANDINGS) {
	for (const state of ["succeeded", "pending"] as const) {
		for (const timing of TIMINGS) {
			for (const path of PATHS) {
				it(`not_applied while a ${landing} ${state} refund lands ${timing}; reads via ${path}`, async () => {
					const x = await splitOrder();
					expect((await x.name(["ghost"])).status).toBe(200);
					await x.read(path);
					expect(x.command()).toHaveProperty("awaiting");
					const land = () => {
						const id = landing === "named" ? "ghost" : "late";
						const keyed: KeyKind =
							landing === "other confirmed"
								? "confirmed"
								: landing === "other observed"
									? "observed"
									: "none";
						return x.receipt(id, 400, state, landing === "named" ? "none" : keyed);
					};
					let status = 0;
					const release = async () => {
						status = (await x.notApplied()).status;
					};
					if (timing === "before the read") {
						land();
						await release();
					} else if (timing === "between read and write")
						await interleave(x, release, async () => {
							land();
							await x.read(path);
						});
					else {
						await release();
						land();
					}
					await x.read(path);
					await x.read("reconcile");
					const settled = state === "succeeded";
					expect(x.t.orderRow().refundedAmountMinor).toBe(settled ? 400 : 0);
					expect(x.t.callbacksOf("onRefunded")).toHaveLength(settled ? 1 : 0);
					expect(x.dispatches()).toBe(1);
					const entry = x.command();
					// The release fails when its write sees the named refund live or a carrier of the key.
					const recordedAtWrite = timing === "between read and write";
					const blocks =
						(landing === "named" && (timing === "before the read" || recordedAtWrite)) ||
						(recordedAtWrite && (landing === "other confirmed" || landing === "other observed"));
					if (blocks) {
						expect(status).toBe(409);
						expect(entry?.state).toBe("completed");
						if (landing === "named" || landing === "other confirmed")
							oracle(x, landing === "other confirmed" ? ["late"] : []);
					} else {
						expect(status).toBe(200);
						expect(entry?.state).toBe("released");
					}
				});
			}
		}
	}
}

for (const timing of ["recorded zero before the write", "zero at the read, lands after"] as const) {
	for (const path of PATHS) {
		it(`not_applied: the named refund reads 0 pending at the call (${timing}), then settles 400; via ${path}`, async () => {
			const x = await splitOrder();
			expect((await x.name(["ghost"])).status).toBe(200);
			const op = x.receipt("ghost", 0, "pending", "none");
			let status = 0;
			const release = async () => {
				status = (await x.notApplied()).status;
			};
			if (timing === "recorded zero before the write")
				await interleave(x, release, async () => {
					await x.read(path);
				});
			else await release();
			op.amountMinor = 400;
			op.state = "succeeded";
			await x.read(path);
			// The read showed nothing: the hold is released and the late refund books with no command.
			expect(status).toBe(200);
			expect(x.command()?.state).toBe("released");
			expect(x.t.orderRow().refundedAmountMinor).toBe(400);
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
			expect(x.dispatches()).toBe(1);
		});
	}
}

const THIRD_CLOSES = ["name two", "name three", "assign two"] as const;
for (const third of ["confirmed", "observed", "none"] as const) {
	for (const amount of [280, 100]) {
		for (const when of ["before", "after"] as const) {
			for (const close of THIRD_CLOSES) {
				for (const path of PATHS) {
					it(`third part ${amount} key ${third}, recorded ${when} the operator ${close}s; via ${path}`, async () => {
						const x = await splitOrder();
						x.receipt("failed-leg", 0, "failed");
						await x.read(path);
						expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
						x.receipt("paid-leg", 120, "succeeded");
						await x.read(path);
						expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
						const addThird = async () => {
							x.receipt("third", amount, "succeeded", third);
							await x.read(path);
						};
						if (when === "before") await addThird();
						const settledEntry = x.command();
						const autoSettled = settledEntry?.state === "completed" && !settledEntry.awaiting;
						let status = 0;
						if (close === "name two") status = (await x.name(["failed-leg", "paid-leg"])).status;
						else if (close === "name three")
							status = (await x.name(["failed-leg", "paid-leg", "third"])).status;
						else status = (await x.assign(["failed-leg", "paid-leg"])).status;
						if (!autoSettled) {
							// A confirmed carrier left out of the named set refuses it.
							if (close === "name two" && when === "before" && third === "confirmed")
								expect(status).toBe(409);
							else expect(status).toBe(200);
							// A naming that accepts every recorded ID settles in the same write.
							if (status === 200 && close !== "assign two" && when === "before")
								expect(x.command()).not.toHaveProperty("awaiting");
						}
						if (when === "after") await addThird();
						await x.read("reconcile");
						booked(x, 120 + amount, 2);
						oracle(x, third === "confirmed" ? ["paid-leg", "third"] : ["paid-leg"]);
					});
				}
			}
		}
	}
}
