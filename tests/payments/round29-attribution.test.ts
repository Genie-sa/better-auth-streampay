/**
 * Round 29 (engine review, property tests): one operator-ownership model, checked over three families
 * of histories that follow a lost refund reply.
 *
 * - keys: successive reads report the native refund under the command's key or one of two foreign keys
 *   (one sorting before every idempotency key, one after), each confirmed or only observed. One ID
 *   collects several observed keys, several confirmed keys, or a mix. Lookups find the refund, stay
 *   inconclusive, or stay inconclusive while attaching an order whose copy states the command's key
 *   confirmed (the engine treats that key as observed).
 * - split: the provider splits the request into 2 to 4 native parts, or more than 51, and some of them
 *   fail. The parts carry the key confirmed, carry it only observed, or carry no identity at all.
 * - reissue: the operator disowns an observed dashboard refund and releases the command. A same-key
 *   reissue's reply is lost. Later reads confirm the key on the disowned refund, on a new receipt, or on
 *   neither.
 *
 * The oracle checks each step:
 * - Safety: a command settles automatically only on evidence the model accepts: a confirmed key that no
 *   other confirmed key competes with, a found lookup or a direct reply. An observed key, an attachment,
 *   a disowned refund or a split that does not add up never settles it.
 * - Liveness: sufficient evidence settles the command in the same step.
 * - Money: each live native refund is booked once, with one callback.
 *
 * At the end, every stuck state has a disposition the endpoints can express. The operator knows which
 * native refunds answered the request and reaches a terminal state through `resolve-command` and
 * `resolve-refund-owner`, within the endpoints' limits. The model's refusals happen too: a confirmed
 * carrier is never disowned and a split that leaves out a part is never accepted.
 */
import { expect, it, vi } from "vitest";
import type { PaymentWebhookTarget, ProviderCapabilities } from "../../src/payments/core/provider";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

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
/** Reads that fetch the whole order, so every native refund the provider holds is booked after them. */
const FULL: ReadonlySet<Read> = new Set(["refresh", "admin reconcile"]);

async function instance(seed: number, family: string, capabilities: Partial<ProviderCapabilities>) {
	const gateway = new FakeGateway();
	const fake = fakeProvider("fake", gateway, { capabilities });
	const t = await makeInstance({ gateway, providers: { fake } });
	const id = String(
		(await t.startCheckout({ orderReferenceId: `r29-${family}-${seed}` })).body.providerOrderId,
	);
	gateway.pay(id, 900);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	expect((await post("reconcile")).status).toBe(200);
	const journal = () => readCommands(String(t.orderRow().moneyCommands));
	const refunded = () => Number(t.orderRow().refundedAmountMinor);
	const callbacks = () => t.callbacksOf("onRefunded").length;
	const decisions = () =>
		readLedger(String(t.orderRow().appliedOperations)).refundOwnership?.length ?? 0;
	const owner = (refundIds: string[], commandId: string | null) =>
		post("resolve-refund-owner", {
			refundIds,
			commandId,
			reason: "Verified on the provider dashboard",
		});
	return { gateway, fake, t, id, post, journal, refunded, callbacks, decisions, owner };
}
type Instance = Awaited<ReturnType<typeof instance>>;

async function read(
	x: Instance,
	path: Read,
	refund: { body: Record<string, unknown>; ids: readonly string[]; amountMinor: number },
): Promise<number> {
	switch (path) {
		case "refresh":
			return (
				await x.t.http("GET", `/gcc-payments/orders/${x.id}?refresh=true`, { headers: x.t.user })
			).status;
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
			return (await x.post("reconcile")).status;
		case "verify-refunds":
			return (await x.post("verify-refunds", { refundIds: refund.ids.slice(0, 50) })).status;
		case "sweep":
			x.t.ageCommands();
			await x.t.sweep();
			return 200;
		case "recovery":
			x.t.ageCommands();
			return (await x.post("refund", refund.body)).status;
	}
}

/** The confirmed keys an ownership decision overruled, as a response reports them. */
function overruledOf(response: { body?: unknown }): string[] {
	const keys = (response.body as { overruledKeys?: unknown } | undefined)?.overruledKeys;
	return Array.isArray(keys) ? keys.map(String) : [];
}

/** Whether a command is terminal: released, or completed with nothing left to wait for. */
function terminal(command: ReturnType<Instance["journal"]>[number] | undefined): boolean {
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

it("settles competing keys, split refunds and same-key reissues only on accepted evidence, and every stuck state has a disposition", async () => {
	const seen = {
		keysAuto: 0,
		twoObservedHeld: 0,
		attachedHeld: 0,
		contestedDecided: 0,
		disownRefused: 0,
		disowned: 0,
		splitLarge: 0,
		splitFailed: 0,
		splitLargeFailed: 0,
		splitAllFailed: 0,
		splitReleased: 0,
		splitAuto: 0,
		reissueConfirmedDisowned: 0,
		reissueNewReceipt: 0,
		reissueAdjudicated: 0,
		staggeredZeroFirst: 0,
		staggeredReopened: 0,
		staggeredSettled: 0,
	};
	for (let seed = 1; seed <= 90 + STAGGERED_SEEDS; seed++) {
		const r = seeded(seed);
		// Round 30: seeds after 90 are the staggered split family; every earlier seed replays exactly the
		// history it drew in round 29.
		const family =
			seed > 90 ? "staggered" : seed % 6 < 3 ? "keys" : seed % 6 < 5 ? "split" : "reissue";
		if (family === "keys") await keysHistory(seed, r, seen);
		else if (family === "split") await splitHistory(seed, r, seen);
		else if (family === "staggered") await splitHistory(seed, r, seen, true);
		else await reissueHistory(seed, r, seen);
	}
	// Every family reaches its interesting states, so the oracle holds non-vacuously.
	expect(seen.keysAuto, JSON.stringify(seen)).toBeGreaterThan(3);
	expect(seen.twoObservedHeld, JSON.stringify(seen)).toBeGreaterThan(3);
	expect(seen.attachedHeld, JSON.stringify(seen)).toBeGreaterThan(3);
	expect(seen.contestedDecided, JSON.stringify(seen)).toBeGreaterThan(1);
	expect(seen.disownRefused, JSON.stringify(seen)).toBeGreaterThan(1);
	expect(seen.disowned, JSON.stringify(seen)).toBeGreaterThan(1);
	expect(seen.splitLarge, JSON.stringify(seen)).toBeGreaterThan(2);
	expect(seen.splitFailed, JSON.stringify(seen)).toBeGreaterThan(2);
	expect(seen.splitLargeFailed, JSON.stringify(seen)).toBeGreaterThan(0);
	expect(seen.splitReleased, JSON.stringify(seen)).toBeGreaterThan(0);
	expect(seen.splitAuto, JSON.stringify(seen)).toBeGreaterThan(0);
	expect(seen.reissueConfirmedDisowned, JSON.stringify(seen)).toBeGreaterThan(1);
	expect(seen.reissueNewReceipt, JSON.stringify(seen)).toBeGreaterThan(0);
	expect(seen.reissueAdjudicated, JSON.stringify(seen)).toBeGreaterThan(1);
	// Round 30: the staggered family reaches a failure saved before a paid part, the reopened hold, and
	// a result checked against the books once every part arrived.
	expect(seen.staggeredZeroFirst, JSON.stringify(seen)).toBeGreaterThan(5);
	expect(seen.staggeredReopened, JSON.stringify(seen)).toBeGreaterThan(3);
	expect(seen.staggeredSettled, JSON.stringify(seen)).toBeGreaterThan(20);
}, 300_000);

/**
 * Round 30 (engine important 2 and the reviewer's property note): split histories whose parts reach
 * the provider in separate reads. Each part arrives at dispatch or before a later step, and a failed
 * part sometimes first shows pending at its amount and later fails reporting 0 (an accepted failure
 * shape), so a failure under the confirmed key can be read before the paid parts exist.
 */
const STAGGERED_SEEDS = 60;

type Seen = Record<string, number>;

/** Several keys, of either strength, reported on one native refund of a lost 400 request. */
async function keysHistory(seed: number, r: ReturnType<typeof seeded>, seen: Seen) {
	const x = await instance(seed, "keys", {
		refundsCarryRequestKey: true,
		replayableRefundWindowMs: 86_400_000,
	});
	x.gateway.refundMode = "lost";
	const body = { merchantRefundId: `keys-${seed}`, totalAmount: sar(400) };
	expect((await x.post("refund", body)).status).toBe(409);
	const key = (x.gateway.callsOf("refund")[0]?.args[1] as { idempotencyKey: string } | undefined)
		?.idempotencyKey;
	const op = x.gateway.order(x.id).operations.find((o) => o.kind === "refunded");
	if (!key || !op) throw new Error("the lost refund left nothing on the provider");
	const commandId = x.journal()[0]?.id;
	if (!commandId) throw new Error("missing command");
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
	const fetchOrder = x.fake.fetchOrder.bind(x.fake);
	vi.spyOn(x.fake, "fetchOrder").mockImplementation(async (...args) => {
		const order = await fetchOrder(...args);
		return {
			...order,
			operations: (order.operations ?? []).map((o) => (o.id === op.id ? stated() : o)),
		};
	});
	vi.spyOn(x.fake, "fetchRefund").mockImplementation(async () => stated());
	x.fake.resolveWebhookTarget = async (payload): Promise<PaymentWebhookTarget | null> => {
		if (payload.type !== "refund") return { providerOrderId: x.id };
		return { providerOrderId: x.id, refund: stated() };
	};
	vi.spyOn(x.fake, "findRefund").mockImplementation(async () => {
		if (lookup === "found") {
			ownConfirmed = true;
			served = true;
			booked = true;
			return { status: "found", operation: { ...base(), requestKey: key } };
		}
		if (lookup === "attached") {
			// The search could not single the refund out, but the order it read shows it with the key
			// stated as confirmed: the engine books the money and treats that key as observed.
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
	// A re-send inside the replay window answers with the same refund: a direct reply.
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
		const wasPending = x.journal()[0]?.state === "pending";
		const contestedBefore = foreignConfirmed.size > 0;
		served = false;
		attachedNow = false;
		const status = await read(x, path, { body, ids: [op.id], amountMinor: 400 });
		expect(status, where).toBeLessThan(500);
		const state = x.journal()[0]?.state;
		if (wasPending && state !== "pending") {
			// Settled automatically: only on confirmation that no other confirmed key competes with.
			expect(state, where).toBe("completed");
			expect(ownConfirmed, `${where}: completed without confirmation`).toBe(true);
			expect(contestedBefore, `${where}: completed a receipt two confirmed keys claim`).toBe(false);
			seen.keysAuto = (seen.keysAuto ?? 0) + 1;
		}
		// Liveness: a confirmation no other confirmed key competes with settles the command at once.
		if (served && foreignConfirmed.size === 0)
			expect(state, `${where}: sufficient evidence left it ${state}`).toBe("completed");
		if (state === "pending" && !ownConfirmed) {
			if (ownObserved && foreignObserved.size > 0) twoObservedHeld = true;
			if (attachedNow) attachedHeld = true;
		}
		// The refund's money is booked once whichever key or source carried it.
		if (booked) expect(x.refunded(), where).toBe(400);
		else expect(x.refunded(), where).toBe(0);
		expect(x.callbacks(), where).toBeLessThanOrEqual(1);
	}
	if (twoObservedHeld) seen.twoObservedHeld = (seen.twoObservedHeld ?? 0) + 1;
	if (attachedHeld) seen.attachedHeld = (seen.attachedHeld ?? 0) + 1;

	// The operator's view: the receipt is recorded with every report so far.
	const where = `keys seed ${seed} after ${trace.join(" → ")}`;
	if (!booked) {
		report = { key: "none" };
		await x.post("reconcile");
	}
	x.t.ageCommands();
	const command = () => x.journal()[0];
	if (!terminal(command())) {
		expect(command()?.state, where).toBe("pending");
		const resolve = (fields: Record<string, unknown>) =>
			x.post("resolve-command", { commandId, ...fields });
		const ours = r.next() < 0.5;
		if (ours) {
			const before = x.decisions();
			let named = await resolve({ outcome: "applied", refundId: op.id });
			const overruled = new Set<string>(overruledOf(named));
			if (named.status === 409) {
				// The provider recorded the refund for another request: an explicit ownership decision.
				named = await x.owner([op.id], commandId);
				for (const k of overruledOf(named)) overruled.add(k);
			}
			expect(named.status, `${where}: ${JSON.stringify(named.body)}`).toBe(200);
			if (!terminal(command())) {
				// A named refund whose records never state this key binds only on an ownership decision.
				const decided = await x.owner([op.id], commandId);
				expect(decided.status, `${where}: ${JSON.stringify(decided.body)}`).toBe(200);
				for (const k of overruledOf(decided)) overruled.add(k);
			}
			expect(terminal(command()), `${where}: still ${JSON.stringify(command())}`).toBe(true);
			expect(command()?.state, where).toBe("completed");
			// Every competing confirmed key was overruled by an audited decision.
			expect([...overruled].sort(), where).toEqual([...foreignConfirmed].sort());
			if (foreignConfirmed.size > 0) {
				expect(x.decisions(), where).toBeGreaterThan(before);
				seen.contestedDecided = (seen.contestedDecided ?? 0) + 1;
			}
		} else if (ownConfirmed) {
			// A confirmed carrier is never disowned: only an explicit ownership decision overrules it.
			const disown = await resolve({ outcome: "not_applied", disownRefundIds: [op.id] });
			expect(disown.status, where).toBe(409);
			seen.disownRefused = (seen.disownRefused ?? 0) + 1;
			expect((await x.owner([op.id], null)).status, where).toBe(200);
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
	// Whatever the disposition, the native refund stays booked once with one callback.
	expect(x.refunded(), where).toBe(400);
	expect(x.callbacks(), where).toBe(1);
}

/** A 400-like request the provider split into native parts, some failed, after a lost reply. */
async function splitHistory(
	seed: number,
	r: ReturnType<typeof seeded>,
	seen: Seen,
	staggered = false,
) {
	const mode = r.pick(["confirmed", "observed", "none"] as const);
	const x = await instance(seed, "split", {
		refundsCarryRequestKey: mode !== "none",
		multipleRefunds: true,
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
	// Round 30: the staggered family's draws come after every round-29 draw of the history's setup, and
	// only in that family, so each earlier seed replays unchanged. The plan may turn parts failed or
	// paid so that the history mixes both.
	const plan = staggered ? staggerPlan(r, parts, steps) : undefined;
	const total = parts.reduce((sum, part) => sum + part.amountMinor, 0);
	const live = parts.filter((part) => part.state === "succeeded");
	const liveSum = live.reduce((sum, part) => sum + part.amountMinor, 0);
	const failed = parts.length - live.length;
	let requestKey = "";
	/** The provider's copy of each part that has arrived, in the state it shows now. */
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
	/**
	 * What the provider shows once batch `batch` arrived (0 at dispatch; `steps + 1` at the end).
	 * Answers whether a part that will fail reporting 0 arrived pending in this batch.
	 */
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
	/**
	 * A part that fails reporting 0 is read while it is still pending at its amount (the reviewer's
	 * history: the failure is accepted because an earlier report says what the part asked to move).
	 */
	const recordPending = async (arrived: boolean) => {
		if (arrived) expect((await x.post("reconcile")).status).toBeLessThan(500);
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
	const sent = await x.post("refund", body);
	expect(sent.status).toBe(409);
	const commandId = sent.body.commandId as string;
	const ids = parts.map((part) => part.id);
	const command = () => x.journal()[0];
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
			await read(x, path, {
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
			// Round 30: a staggered split may also settle as failed while every part the order books has
			// failed under the confirmed key (an ordinary failure needs no operator); the books then show
			// no money moved (checked below). It may settle by its key while every part is still live (a
			// part that fails reporting 0 later is pending at its amount until then), at the request's
			// amount.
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
		if (fullRead && !staggered) expect(x.refunded(), where).toBe(liveSum);
		else expect(x.refunded(), where).toBeLessThanOrEqual(liveSum);
		expect(x.callbacks(), where).toBeLessThanOrEqual(live.length);
	}
	if (plan) await recordPending(deliver(steps + 1));
	const where = `split seed ${seed} after ${trace.join(" → ")}`;
	await x.post("reconcile");
	await x.post("reconcile");
	x.t.ageCommands();
	resultAgreesWithBooks(x, command(), `${where} → every part arrived`);
	if (!terminal(command())) {
		// Pending, or (round 30) a failure saved before a paid part, reopened as a hold.
		const open = command();
		expect(
			open?.state === "pending" || (open?.state === "completed" && open.awaiting?.reopened),
			`${where}: ${JSON.stringify(open)}`,
		).toBe(true);
		const resolve = (fields: Record<string, unknown>) =>
			x.post("resolve-command", { commandId, ...fields });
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
				// Round 30 (engine blocker 1): a lone failure reporting 0 that nothing proves would open a
				// hold no proof can clear, so naming it alone is refused, with the exits.
				expect(short.status, `${where}: only ${lone?.id}`).toBe(409);
				expect(terminal(command()), where).toBe(false);
			} else if (zeroLone && liveSum === 0) {
				// The confirmed key proves this lone failure and no part moved money: it settles as failed.
				expect(short.status, `${where}: only ${lone?.id}`).toBe(200);
			} else if (lone?.state === "failed") {
				// One failed ID may be the request's own failure, so it is accepted as a hold. Its failure
				// reports another amount, or a live part carries the confirmed key (round 30), so it never
				// settles the hold, and the command keeps waiting.
				expect(short.status, `${where}: only ${lone.id}`).toBe(200);
				expect(terminal(command()), where).toBe(false);
			} else {
				expect(short.status, `${where}: without ${dropped}`).toBe(409);
				// Still open: pending, or (round 30) the reopened hold it was.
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
			// Round 30: the saved result follows the books: the parts that settled, or a failure.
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
			if (failed === count) seen.splitAllFailed = (seen.splitAllFailed ?? 0) + 1;
		} else {
			const liveIds = live.map((part) => part.id);
			if (liveIds.length === 0 || mode === "none")
				expect((await resolve({ outcome: "not_applied" })).status, where).toBe(200);
			else if (mode === "confirmed") {
				const disown = await resolve({ outcome: "not_applied", disownRefundIds: liveIds });
				expect(disown.status, where).toBe(409);
				seen.disownRefused = (seen.disownRefused ?? 0) + 1;
				expect((await x.owner(ids, null)).status, where).toBe(200);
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
	// The order keeps exactly the parts that settled, each with one callback, and nothing was re-sent.
	expect(x.refunded(), where).toBe(liveSum);
	expect(x.callbacks(), where).toBe(live.length);
	expect(send, where).toHaveBeenCalledTimes(1);
}

/** When each part of a staggered split reaches the provider (round 30). */
interface PartTiming {
	/** The batch it arrives in: 0 at dispatch, k before step k, `steps + 1` at the end. */
	arrives: number;
	/** A failed part that first shows pending at its amount, then fails reporting 0 in batch `fails`. */
	zero: boolean;
	fails: number;
}

/**
 * Round 30: when each part arrives. Every history mixes failed and paid parts. In about three of five
 * (`trap`) every failed part fails reporting 0 and does so before any paid part arrives: the
 * reviewer's counterexample, where the confirmed key proves a failure that is only part of the
 * request. Otherwise failed parts come first in about half, and fail reporting 0 in two of three.
 */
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
		// A part that fails reporting 0 arrives pending at least one batch before it fails.
		const arrives = zero ? Math.min(drawn, last - 1) : drawn;
		const fails = zero ? Math.min(last, arrives + 1 + Math.floor(r.next() * 2)) : arrives;
		return { arrives, zero, fails };
	});
	// Something reaches the provider at dispatch.
	const [first] = plan;
	if (first && !plan.some((timing) => timing.arrives === 0)) {
		first.arrives = 0;
		if (first.zero) first.fails = Math.max(first.fails, 1);
	}
	return plan;
}

/**
 * Round 30 (the reviewer's property note): a completed command's saved result agrees with the books.
 * The order holds only this request's parts, so a result that says the request failed books no live
 * part, and one that says it succeeded names exactly the money the order booked for the parts.
 */
function resultAgreesWithBooks(
	x: Instance,
	command: ReturnType<Instance["journal"]>[number] | undefined,
	where: string,
) {
	if (command?.state !== "completed" || command.awaiting) return;
	const state = command.result.state;
	if (state === "failed") expect(x.refunded(), `${where}: saved failed while money moved`).toBe(0);
	else if (state === "succeeded")
		expect(command.result.amountMinor, `${where}: saved ${JSON.stringify(command.result)}`).toBe(
			x.refunded(),
		);
}

/** A disowned dashboard refund, then a same-key reissue whose reply is lost. */
async function reissueHistory(seed: number, r: ReturnType<typeof seeded>, seen: Seen) {
	const x = await instance(seed, "reissue", { refundsCarryRequestKey: true });
	x.gateway.refundMode = "dropped";
	vi.spyOn(x.fake, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "the search could not single the refund out",
	});
	const body = { merchantRefundId: `reissue-${seed}`, totalAmount: sar(400) };
	const first = await x.post("refund", body);
	expect(first.status).toBe(409);
	const key = (x.gateway.callsOf("refund")[0]?.args[1] as { idempotencyKey: string } | undefined)
		?.idempotencyKey;
	if (!key) throw new Error("missing request key");
	const dashboard: PaymentMoneyOperation = {
		id: "dashboard",
		kind: "refunded",
		state: "succeeded",
		currency: "SAR",
		amountMinor: 400,
		requestKey: key,
		requestKeyAttribution: "observed",
	};
	x.gateway.order(x.id).operations.push(dashboard);
	await x.post("reconcile");
	x.t.ageCommands();
	const released = await x.post("resolve-command", {
		commandId: first.body.commandId,
		outcome: "not_applied",
		disownRefundIds: [dashboard.id],
	});
	expect(released.status).toBe(200);
	const second = await x.post("refund", body);
	expect(second.status).toBe(409);
	const reissued = x.gateway.callsOf("refund")[1]?.args[1] as { idempotencyKey: string };
	expect(reissued.idempotencyKey).toBe(key);
	const commandId = second.body.commandId as string;
	const command = () => x.journal().find((entry) => entry.id === commandId);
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
			x.gateway.order(x.id).operations.push({
				id: "new-receipt",
				kind: "refunded",
				state: "succeeded",
				currency: "SAR",
				amountMinor: 400,
				requestKey: key,
				requestKeyAttribution: "confirmed",
			});
		}
		const path = r.pick(READS.filter((p) => p !== "refund webhook"));
		trace.push(`${event}/${path}`);
		const where = `reissue seed ${seed} after ${trace.join(" → ")}`;
		const ids = newReceipt ? ["new-receipt", dashboard.id] : [dashboard.id];
		const wasPending = command()?.state === "pending";
		expect(await read(x, path, { body, ids, amountMinor: 400 }), where).toBeLessThan(500);
		if (newReceipt && (FULL.has(path) || path === "verify-refunds")) newRead = true;
		const state = command()?.state;
		// The disowned refund was known before the reissue as another refund: it never settles it.
		if (wasPending && state !== "pending") {
			expect(newReceipt, `${where}: settled on the disowned refund`).toBe(true);
			expect(command()?.state, where).toBe("completed");
			seen.reissueNewReceipt = (seen.reissueNewReceipt ?? 0) + 1;
		}
		if (newRead) expect(state, `${where}: the new receipt left it ${state}`).toBe("completed");
		// Both receipts are booked once each: the disowned one from the start, the new one once read.
		if (newRead) expect(x.refunded(), where).toBe(800);
		else if (!newReceipt) expect(x.refunded(), where).toBe(400);
		else expect([400, 800], where).toContain(x.refunded());
		expect(x.callbacks(), where).toBe(x.refunded() / 400);
	}
	const where = `reissue seed ${seed} after ${trace.join(" → ")}`;
	await x.post("reconcile");
	x.t.ageCommands();
	if (!terminal(command())) {
		expect(newReceipt, where).toBe(false);
		const resolve = (fields: Record<string, unknown>) =>
			x.post("resolve-command", { commandId, ...fields });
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
			expect((await x.owner([dashboard.id], null)).status, where).toBe(200);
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
	expect(x.journal()[0], where).toMatchObject({
		state: "released",
		disownedRefundIds: [dashboard.id],
	});
	expect(x.refunded(), where).toBe(newReceipt ? 800 : 400);
	expect(x.callbacks(), where).toBe(newReceipt ? 2 : 1);
}
