import { expect, it, vi } from "vitest";
import type { PaymentProviderError } from "../../src/payments/core/errors";
import { moyasar } from "../../src/payments/providers/moyasar";
import {
	captureCopy,
	conflictingCopies,
	provenCopy,
	supportedBy,
} from "../../src/payments/providers/moyasar/copies";
import type { MoyasarPayment } from "../../src/payments/providers/moyasar/types";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapRefund } from "../../src/payments/providers/tap/types";
import { makeInstance } from "./_harness";
import { tapApi } from "./_tap-api";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = m.silentContext();
const charge = t.chargeFixture("charge-captured-sar");
const row = { ...t.refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
const key = row.reference?.idempotent;
if (!key) throw new Error("fixture lacks a refund reference");
const request = { idempotencyKey: key, amountMinor: 100, currency: "SAR" as const };
const sibling = { ...row, id: "re_sibling" };
const independent = { ...sibling, reference: { idempotent: "separate" } };

function tap(rows: TapRefund[], entries: TapRefund[] = rows) {
	const provider = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([]).fetch,
	});
	const chargeGet = vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: entries },
	});
	const list = vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: rows,
		has_more: false,
	});
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockImplementation(async (id) => (id === row.id ? row : independent));
	return { provider, chargeGet, list, detail };
}

it("reads two ordinary partial refunds without detail GETs", async () => {
	const { provider, chargeGet, list, detail } = tap([row, independent]);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.refundedAmountMinor).toBe(200);
	expect(order.incompleteKind).toBeUndefined();
	expect(chargeGet).toHaveBeenCalledTimes(1);
	expect(list).toHaveBeenCalledTimes(1);
	expect(detail).not.toHaveBeenCalled();
});

it("reads an unread list-only suspect once on ordinary refresh and withholds its key", async () => {
	const { provider, detail } = tap([row, { ...sibling, currency: "KWD" }], [row]);
	detail.mockRejectedValue(new Error("temporarily unavailable"));
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.refundedAmountMinor).toBe(100);
	expect(order.incompleteKind).toBe("gap");
	expect(order.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
	expect(detail.mock.calls).toEqual([[sibling.id]]);
});

it("spends at most one detail attempt on the same unlisted suspect during a lookup", async () => {
	const { provider, detail } = tap([row], [row, { ...sibling, currency: "KWD" }]);
	detail.mockRejectedValue(new Error("temporarily unavailable"));
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(result.status).toBe("inconclusive");
	expect(result.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
	expect(detail.mock.calls).toEqual([[sibling.id]]);
});

it("withholds the key when the sibling first states it on its own wrong-currency detail", async () => {
	const { provider, detail } = tap([row, independent], [row]);
	detail.mockImplementation(async (id) => (id === row.id ? row : { ...sibling, currency: "KWD" }));
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(detail).toHaveBeenCalledWith(sibling.id);
	expect(result.order?.refundedAmountMinor).toBe(100);
	expect.soft(result.status).toBe("inconclusive");
	expect(result.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

it("declines a refund match after the charge changes currency on reread", async () => {
	const { provider, chargeGet } = tap([row], []);
	chargeGet
		.mockResolvedValueOnce({ ...charge, status: "INITIATED", refunds: { refund: [] } })
		.mockResolvedValue({ ...charge, currency: "KWD", refunds: { refund: [] } });
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(chargeGet).toHaveBeenCalledTimes(2);
	if (result.status === "found")
		expect.soft(result.order?.totalAmount.currency).toBe(result.operation.currency);
	expect(result.status).toBe("inconclusive");
});

it("excludes an explicitly foreign list row from ordinary bookings and exposes the search gap", async () => {
	const { provider } = tap([row, { ...sibling, charge_id: "chg_elsewhere" }], [row]);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.refundedAmountMinor).toBe(100);
	expect(order.operations?.filter((op) => op.kind === "refunded").map((op) => op.id)).toEqual([
		row.id,
	]);
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(result).toMatchObject({
		status: "inconclusive",
		reason: expect.stringContaining("another charge"),
	});
	expect(result.order?.refundedAmountMinor).toBe(100);
});

const invoice = m.invoiceFixture("invoice-paid");
const payment = invoice.payments?.[0];
if (!payment) throw new Error("fixture lacks a payment");
const invPath = `/v1/invoices/${invoice.id}`;
const payPath = `/v1/payments/${payment.id}`;

function moy(routes: Parameters<typeof m.fakeFetch>[0]) {
	const http = m.fakeFetch(routes);
	return {
		provider: moyasar({
			secretKey: m.TEST_SECRET_KEY,
			webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
			fetch: http.fetch,
		}),
		calls: http.calls,
	};
}

it("reads an ordinary Moyasar invoice once", async () => {
	const { provider, calls } = moy([{ method: "GET", path: invPath, body: invoice }]);
	expect((await provider.fetchOrder(invoice.id, ctx)).capturedAmountMinor).toBe(payment.amount);
	expect(calls).toHaveLength(1);
});

it("joins a whole purchase and its zero-raw void at the amount both observations support", async () => {
	const { provider } = moy([
		{ method: "GET", path: invPath, body: invoice },
		{ method: "GET", path: payPath, body: { ...payment, status: "voided", captured: 0 } },
	]);
	const order = await provider.fetchOrder(invoice.id, {
		...ctx,
		disputedCaptures: new Set([payment.id]),
	});
	expect(order).toMatchObject({
		capturedAmountMinor: payment.amount,
		voidedAmountMinor: payment.amount,
	});
	expect(order.corroboratedCaptures ?? []).toEqual([]);
});

it("keeps a preflight-derived void out of a later conflict between explicit captures", async () => {
	const before = {
		...invoice,
		status: "initiated",
		payments: [{ ...payment, status: "captured", captured: 500 }],
	};
	const { provider } = moy([
		{ method: "GET", path: invPath, body: before },
		{ method: "POST", path: `${payPath}/void`, error: m.timeoutError() },
		{ method: "GET", path: payPath, body: { ...payment, status: "voided", captured: 0 } },
		{
			method: "GET",
			path: invPath,
			body: { ...before, payments: [{ ...payment, status: "captured", captured: 800 }] },
		},
	]);
	if (!provider.voidPayment) throw new Error("void method missing");
	await expect(
		provider.voidPayment(invoice.id, { idempotencyKey: "round26" }, ctx),
	).rejects.toMatchObject({
		discrepancy: true,
		order: { incompleteKind: "gap", capturedAmountMinor: 500, voidedAmountMinor: 0 },
	});
});

async function lostAdminRefund(failure: "foreign row" | "different detail currency") {
	const api = tapApi();
	const app = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Adapter review",
				customer: { name: "Test buyer", email: "test@example.com" },
			}),
		},
	});
	const created = await app.http("POST", "/gcc-payments/checkout", {
		headers: app.user,
		body: { provider: "tap", orderReferenceId: "round26" },
	});
	expect(created.status).toBe(200);
	api.show("charge-captured-sar");
	const id = api.lastId();
	const refreshed = await app.http("GET", `/gcc-payments/orders/${id}?refresh=true`, {
		headers: app.user,
	});
	expect(refreshed.status).toBe(200);
	api.onRefund = (body) => {
		// A separate refund landed. The requested refund did not.
		api.refundOnProvider(1, { idempotent: "independent-command" });
		const list = api.provider.client.listRefunds.bind(api.provider.client);
		vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (args) => {
			const page = await list(args);
			const rows = page.refunds.map((r) => ({
				...r,
				reference: body.reference as TapRefund["reference"],
			}));
			const first = rows[0];
			if (failure === "foreign row" && first)
				rows.push({ ...first, id: "re_foreign", charge_id: "chg_elsewhere" });
			return { ...page, refunds: rows };
		});
		if (failure === "different detail currency") {
			const get = api.provider.client.retrieveRefund.bind(api.provider.client);
			vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (refundId) => ({
				...(await get(refundId)),
				currency: "KWD",
				amount: 0.1,
			}));
		}
		throw new Error("lost refund response");
	};
	return app.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
		headers: app.adminHeaders,
		body: { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: "round26" },
	});
}

it("keeps the admin command unresolved when the filtered list gives its key to another charge too", async () => {
	const response = await lostAdminRefund("foreign row");
	expect(response.body).not.toMatchObject({ state: "succeeded" });
});

it("keeps the admin command unresolved when its selected detail contradicts both the currency and the key", async () => {
	const response = await lostAdminRefund("different detail currency");
	expect(response.body).not.toMatchObject({ state: "succeeded" });
});

// -------------------------------------------------------------------------------------------------
// Round-26 fix: properties of the one key decision (Tap) and of immutable copies (Moyasar).
// -------------------------------------------------------------------------------------------------

/** A small seeded generator (mulberry32), so every failing scenario can be replayed by its seed. */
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
	/** `clean` with probability `p`, otherwise one of `others`. */
	const mostly = <T>(clean: T, p: number, others: readonly T[]): T =>
		next() < p ? clean : pick(others);
	return { next, pick, mostly };
}

type ListVariant = "absent" | "clean" | "kwd" | "foreign" | "swap-key";
type EntryVariant = "absent" | "clean" | "kwd" | "keyed";
type DetailVariant = "clean" | "fails" | "kwd" | "other-key" | "foreign";

interface RefundSpec {
	id: string;
	key: string | undefined;
	amount: number;
	list: ListVariant;
	/** The key a `"swap-key"` list row states instead of the refund's own. */
	listKey: string | undefined;
	entry: EntryVariant;
	/** The key a `"keyed"` entry states. */
	entryKey: string;
	detail: DetailVariant;
	/** The key an `"other-key"` detail states. */
	detailKey: string;
	/**
	 * Round 29 (adapter blocker 1 and the reviewer's oracle note): the status each source shows, so copies
	 * of one refund can show opposite final states within a pass, across charge reads included. Every
	 * source says `REFUNDED` unless the scenario varies the states.
	 */
	states: { list: TapStatus; entry: TapStatus; detail: TapStatus };
}

/** The refund statuses the generator draws, and the state the oracle reads each as (its own table). */
type TapStatus = "REFUNDED" | "FAILED" | "PENDING";
const ORACLE_STATE: Record<TapStatus, "succeeded" | "failed" | "pending"> = {
	REFUNDED: "succeeded",
	FAILED: "failed",
	PENDING: "pending",
};

interface Scenario {
	seed: number;
	refunds: RefundSpec[];
	/** A row of another charge, under another refund ID, stating a key. */
	foreign?: { id: string; key: string };
	/**
	 * Extended in round 27 (adapter blocker 3): the charge as its first read in a pass shows it, when
	 * that differs from every later read (an uncaptured charge, or another set of summaries, one of
	 * them stating a key for one of the refunds). Later reads show the scenario's own entries.
	 */
	firstCharge?: {
		status: "INITIATED" | "CAPTURED";
		claimant: { id: string; key: string };
		/** Round 29: the status the first read's summary of the claimant shows. */
		claimantStatus: TapStatus;
		/**
		 * Round 31 (adapter nit 2): the amount the first read's summary of the claimant shows, when it
		 * differs from every other source's (the `largerFirstRead` family); otherwise the refund's own.
		 */
		claimantAmount?: number;
	};
	/**
	 * Extended in round 27 (adapter important 1): refunds whose first detail read fails and whose later
	 * reads succeed (a discovery failure that a later pass may get past).
	 */
	flaky: string[];
	/**
	 * Round 30 (adapter blocker 1): the refund of the `entryOnlyAcrossReads` family, only on the charge,
	 * with a doubtful own read and opposite final states across the two charge reads.
	 */
	entryOnly?: string;
	/**
	 * Round 30: unlisted entries the first charge read shows after the claimant, so the search's reads
	 * of them (newest first) use the whole budget and the claimant's own read is denied.
	 */
	crowd?: number;
	/**
	 * Round 31 (adapter nit 2): the refund of the `largerFirstRead` family, which the first (uncaptured)
	 * charge read shows succeeded at a larger amount than any other source.
	 */
	largerFirst?: string;
}

const KEY = request.idempotencyKey;
const KEYS = [KEY, "other-a", "other-b", undefined] as const;

function scenario(seed: number): Scenario {
	const r = seeded(seed);
	const count = 1 + Math.floor(r.next() * 3);
	const refunds = Array.from({ length: count }, (_, index): RefundSpec => {
		const key = index === 0 ? r.mostly<string | undefined>(KEY, 0.7, KEYS) : r.pick(KEYS);
		return {
			id: `re_prop${index}`,
			key,
			amount: r.mostly(1, 0.8, [0.5]),
			list: r.mostly<ListVariant>("clean", 0.65, ["absent", "kwd", "foreign", "swap-key"]),
			listKey: r.pick(KEYS.filter((k) => k !== key)),
			entry: r.mostly<EntryVariant>("clean", 0.6, ["absent", "kwd", "keyed"]),
			entryKey: r.pick(["other-a", KEY]),
			detail: r.mostly<DetailVariant>("clean", 0.65, ["fails", "kwd", "other-key", "foreign"]),
			detailKey: r.pick(["other-a", "other-b"].filter((k) => k !== key)),
			states: { list: "REFUNDED", entry: "REFUNDED", detail: "REFUNDED" },
		};
	});
	const foreign =
		r.next() < 0.2 ? { id: "re_propforeign", key: r.pick([KEY, "other-a"]) } : undefined;
	// Round 27: drawn after every earlier field, so the round-26 scenario of each seed is unchanged.
	const firstCharge =
		r.next() < 0.3
			? {
					status: r.pick(["INITIATED", "CAPTURED"] as const),
					claimant: { id: r.pick(refunds).id, key: r.pick([KEY, "other-a", "other-b"]) },
				}
			: undefined;
	const flaky = refunds
		.filter((spec) => spec.detail === "clean" && r.next() < 0.25)
		.map((spec) => spec.id);
	// Round 29 (adapter blocker 1): drawn after every earlier field, so each seed's round-27 scenario is
	// unchanged apart from the states. In about two scenarios of five every source's status is drawn on
	// its own, so one read of the charge, the list and the refund's own read can show opposite final
	// states; the first charge read's summary of the claimant gets its own status too.
	const varied = r.next() < 0.4;
	const status = (): TapStatus =>
		varied ? r.mostly<TapStatus>("REFUNDED", 0.5, ["FAILED", "PENDING"]) : "REFUNDED";
	for (const spec of refunds) spec.states = { list: status(), entry: status(), detail: status() };
	const claimantStatus = status();
	const s: Scenario = {
		seed,
		refunds,
		...(foreign ? { foreign } : {}),
		...(firstCharge ? { firstCharge: { ...firstCharge, claimantStatus } } : {}),
		flaky,
	};
	if (seed >= LARGER_FIRST_FROM) return largerFirstRead(s, r);
	return seed >= ENTRY_ONLY_FROM ? entryOnlyAcrossReads(s, r) : s;
}

/**
 * Seeds from here on are reshaped into the round-31 adapter important 1 family (`largerFirstRead`);
 * every earlier seed draws exactly the scenario it drew in round 30.
 */
const LARGER_FIRST_FROM = 521;

/**
 * Round 31 (adapter important 1 and the reviewer's nit 2): the first (uncaptured) charge read shows one
 * refund succeeded at SAR 3.00, while its list row, the later charge reads' entries and its own read
 * show it at its own amount, mostly in opposite final states, and its own read is mostly doubtful. A
 * branch that books it opposed (or holds it) from the list and the charge read last computes the
 * smaller claim; the pass-wide guard must raise it to the largest success any copy claimed. A sibling
 * the list shows makes the lookup read the charge again. Drawn after the base scenario.
 */
function largerFirstRead(s: Scenario, r: ReturnType<typeof seeded>): Scenario {
	const target = r.pick(s.refunds);
	const [list, entry] = r.mostly<readonly [TapStatus, TapStatus]>(["REFUNDED", "FAILED"], 0.4, [
		["FAILED", "REFUNDED"],
		["FAILED", "FAILED"],
		["REFUNDED", "REFUNDED"],
	]);
	target.list = r.mostly<ListVariant>("clean", 0.8, ["absent"]);
	target.entry = r.mostly<EntryVariant>("clean", 0.7, ["keyed", "absent"]);
	target.detail = r.mostly<DetailVariant>("fails", 0.6, ["foreign", "kwd", "clean"]);
	target.states = { list, entry, detail: r.pick(["REFUNDED", "FAILED", "PENDING"] as const) };
	let sibling = s.refunds.find((spec) => spec !== target);
	if (sibling === undefined) {
		sibling = {
			...target,
			id: `re_prop${s.refunds.length}`,
			key: r.pick(KEYS),
			list: "clean",
			entry: "clean",
			detail: "clean",
			states: { list: "REFUNDED", entry: "REFUNDED", detail: "REFUNDED" },
		};
		s.refunds.push(sibling);
	}
	sibling.list = "clean";
	return {
		...s,
		firstCharge: {
			status: "INITIATED",
			claimant: { id: target.id, key: r.pick([KEY, "other-a", "other-b"]) },
			claimantStatus: "REFUNDED",
			claimantAmount: 3,
		},
		largerFirst: target.id,
	};
}

/**
 * Seeds from here on are reshaped into the round-30 blocker's family (`entryOnlyAcrossReads`); every
 * earlier seed draws exactly the scenario it drew in round 29.
 */
const ENTRY_ONLY_FROM = 401;

/**
 * Round 30 (adapter blocker 1 and the reviewer's nit 1): the family the random draws above reach about
 * once in 10,000 seeds. One refund only the charge shows (no list row) has an own read that cannot
 * vouch for it: the read fails, answers for another charge, answers in another currency, or the read
 * budget denies it (25 unlisted entries ahead of it on the first charge read use every read). The first
 * charge read is not yet captured and shows that refund in one final state; a sibling the list shows
 * makes the lookup read the charge again, and that read shows the opposite final state. Drawn after the
 * base scenario, from the same generator.
 */
function entryOnlyAcrossReads(s: Scenario, r: ReturnType<typeof seeded>): Scenario {
	const target = r.pick(s.refunds);
	const doubt = r.pick(["fails", "foreign", "kwd", "denied"] as const);
	const [before, after] = r.pick([
		["REFUNDED", "FAILED"],
		["FAILED", "REFUNDED"],
	] as const);
	target.list = "absent";
	target.entry = r.pick<EntryVariant>(["clean", "keyed"]);
	target.detail = doubt === "denied" ? "clean" : doubt;
	target.states = { ...target.states, entry: after };
	let sibling = s.refunds.find((spec) => spec !== target);
	if (sibling === undefined) {
		sibling = {
			...target,
			id: `re_prop${s.refunds.length}`,
			key: r.pick(KEYS),
			entry: "clean",
			detail: "clean",
			states: { list: "REFUNDED", entry: "REFUNDED", detail: "REFUNDED" },
		};
		s.refunds.push(sibling);
	}
	sibling.list = "clean";
	return {
		...s,
		firstCharge: {
			status: "INITIATED",
			claimant: { id: target.id, key: r.pick([KEY, "other-a", "other-b"]) },
			claimantStatus: before,
		},
		entryOnly: target.id,
		...(doubt === "denied" ? { crowd: MAX_REFUND_READS } : {}),
	};
}

/** The provider's read budget per pass (`MAX_REFUND_READS` in the Tap provider). */
const MAX_REFUND_READS = 25;

/** The `crowd` entries the first charge read shows ahead of the claimant's read. */
function crowdEntries(s: Scenario): TapRefund[] {
	return Array.from(
		{ length: s.crowd ?? 0 },
		(_, index) =>
			({
				id: `re_propcrowd${String(index).padStart(2, "0")}`,
				object: "refund",
				amount: 0.5,
				currency: "SAR",
				// Round 31 (adapter nit 1): pending, not succeeded. A success only an earlier charge read
				// shows is now held as unexplained money, and 25 of them (SAR 12.50) exceed the capture, so
				// every lookup of the family would stop at a discrepancy. The crowd only spends the read
				// budget; a pending entry does that the same way.
				status: "PENDING",
			}) as unknown as TapRefund,
	);
}

function withKey<T extends object>(copy: T, key: string | undefined): T {
	const { reference: _dropped, ...rest } = copy as T & { reference?: unknown };
	return (key === undefined ? rest : { ...rest, reference: { idempotent: key } }) as T;
}

function baseRow(spec: RefundSpec, status: TapStatus = spec.states.list): TapRefund {
	return withKey({ ...row, id: spec.id, amount: spec.amount, currency: "SAR", status }, spec.key);
}

function listRows(s: Scenario): TapRefund[] {
	const rows: TapRefund[] = [];
	for (const spec of s.refunds) {
		const base = baseRow(spec);
		if (spec.list === "clean") rows.push(base);
		else if (spec.list === "kwd") rows.push({ ...base, currency: "KWD" });
		else if (spec.list === "foreign") rows.push({ ...base, charge_id: "chg_elsewhere" });
		else if (spec.list === "swap-key") rows.push(withKey(base, spec.listKey));
	}
	if (s.foreign)
		rows.push(withKey({ ...row, id: s.foreign.id, charge_id: "chg_elsewhere" }, s.foreign.key));
	return rows;
}

function entries(s: Scenario): TapRefund[] {
	const out: TapRefund[] = [];
	for (const spec of s.refunds) {
		if (spec.entry === "absent") continue;
		const summary = {
			id: spec.id,
			object: "refund",
			amount: spec.amount,
			currency: spec.entry === "kwd" ? "KWD" : "SAR",
			status: spec.states.entry,
		} as unknown as TapRefund;
		out.push(spec.entry === "keyed" ? withKey(summary, spec.entryKey) : summary);
	}
	return out;
}

function detailOf(s: Scenario, id: string): TapRefund {
	const spec = s.refunds.find((candidate) => candidate.id === id);
	if (!spec) throw new Error("no such refund");
	const base = baseRow(spec, spec.states.detail);
	switch (spec.detail) {
		case "clean":
			return base;
		case "fails":
			throw new Error("detail temporarily unavailable");
		case "kwd":
			return { ...base, currency: "KWD", amount: 0.15 };
		case "other-key":
			return withKey(base, spec.detailKey);
		case "foreign":
			return { ...base, charge_id: "chg_elsewhere" };
	}
}

/** One copy the oracle sees: which refund, the key it states, and whether it is clean. */
interface SeenCopy {
	id: string;
	key: string | undefined;
	clean: boolean;
	minor?: number;
	detail?: "ok" | "failed";
	/**
	 * Round 29: the state the copy shows (the oracle's own table), for a copy that is credible as this
	 * charge's refund (in SAR, naming this charge). Absent for a failed read and for a copy of another
	 * currency or charge.
	 */
	state?: "succeeded" | "failed" | "pending";
}

/**
 * Round 29 (adapter blocker 1 and the reviewer's oracle note): whether the credible copies of `id` a
 * call was actually served (list rows, the entries of every charge read it was served, its own reads)
 * show opposite final states, computed here from the copies and never from the adapter's `disputed`.
 */
function oppositeFinal(copies: readonly SeenCopy[], id: string): boolean {
	const states = new Set(copies.filter((copy) => copy.id === id).map((copy) => copy.state));
	return states.has("succeeded") && states.has("failed");
}

/** The largest success the credible copies of `id` a call was served claimed (round 31), or 0. */
function largestServed(copies: readonly SeenCopy[], id: string): number {
	return Math.max(
		0,
		...copies
			.filter((copy) => copy.id === id && copy.state === "succeeded")
			.map((copy) => copy.minor ?? 0),
	);
}

/** What a call read: each detail attempt's outcome by refund, and which charge copies it was served. */
interface Reads {
	details: ReadonlyMap<string, ReadonlyArray<"ok" | "failed">>;
	charges: ReadonlyArray<"first" | "later">;
}

/**
 * Every copy a call could have seen: the list, the entries of every charge read it was served (round
 * 27: the first read's claimant too), and the details it actually read, failed or not.
 */
function seenCopies(s: Scenario, reads: Reads): SeenCopy[] {
	const copies: SeenCopy[] = [];
	const read = new Set(reads.details.keys());
	if (s.firstCharge && reads.charges.includes("first")) {
		const spec = s.refunds.find((candidate) => candidate.id === s.firstCharge?.claimant.id);
		copies.push({
			id: s.firstCharge.claimant.id,
			key: s.firstCharge.claimant.key,
			clean: true,
			...(spec ? { minor: Math.round((s.firstCharge.claimantAmount ?? spec.amount) * 100) } : {}),
			state: ORACLE_STATE[s.firstCharge.claimantStatus],
		});
	}
	for (const spec of s.refunds) {
		const minor = Math.round(spec.amount * 100);
		if (spec.list !== "absent") {
			const clean = spec.list === "clean" || spec.list === "swap-key";
			copies.push({
				id: spec.id,
				key: spec.list === "swap-key" ? spec.listKey : spec.key,
				clean,
				minor,
				...(clean ? { state: ORACLE_STATE[spec.states.list] } : {}),
			});
		}
		// The scenario's own entries reach a call only through a charge read served after the first.
		if (spec.entry !== "absent" && reads.charges.includes("later"))
			copies.push({
				id: spec.id,
				key: spec.entry === "keyed" ? spec.entryKey : undefined,
				clean: spec.entry !== "kwd",
				minor,
				...(spec.entry !== "kwd" ? { state: ORACLE_STATE[spec.states.entry] } : {}),
			});
		if (read.has(spec.id)) {
			const outcomes = reads.details.get(spec.id) ?? [];
			if (spec.detail === "fails" || outcomes.includes("failed"))
				copies.push({ id: spec.id, key: undefined, clean: true, detail: "failed" });
			if (spec.detail !== "fails" && outcomes.includes("ok")) {
				const clean = spec.detail === "clean" || spec.detail === "other-key";
				copies.push({
					id: spec.id,
					key: spec.detail === "other-key" ? spec.detailKey : spec.key,
					clean,
					minor,
					detail: "ok",
					...(clean ? { state: ORACLE_STATE[spec.states.detail] } : {}),
				});
			}
		}
	}
	if (s.foreign) copies.push({ id: s.foreign.id, key: s.foreign.key, clean: false });
	return copies;
}

/**
 * The refund that may carry `key` on a booking, by the oracle's own simple reading of the copies a
 * call saw, or undefined: exactly one refund states it anywhere, every copy of that refund is clean
 * and states no other key, a detail it read states the key, and its copies agree on the amount.
 */
function mayCarry(copies: readonly SeenCopy[], key: string): string | undefined {
	const ids = new Set(copies.filter((copy) => copy.key === key).map((copy) => copy.id));
	if (ids.size !== 1) return undefined;
	const [id] = ids;
	const own = copies.filter((copy) => copy.id === id);
	if (own.some((copy) => !copy.clean || (copy.key !== undefined && copy.key !== key)))
		return undefined;
	const detail = own.find((copy) => copy.detail === "ok");
	if (detail !== undefined && detail.key !== key) return undefined;
	if (new Set(own.flatMap((copy) => (copy.minor === undefined ? [] : [copy.minor]))).size > 1)
		return undefined;
	return id;
}

/** Positive identity for the request: `mayCarry`, plus its own read made, clean, at the request's amount. */
function positive(copies: readonly SeenCopy[]): string | undefined {
	const id = mayCarry(copies, KEY);
	if (id === undefined) return undefined;
	const detail = copies.find((copy) => copy.id === id && copy.detail !== undefined);
	if (detail?.detail !== "ok" || detail.key !== KEY || detail.minor !== request.amountMinor)
		return undefined;
	return id;
}

function propertyTap(s: Scenario) {
	const provider = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([]).fetch,
	});
	const charges: Array<"first" | "later"> = [];
	vi.spyOn(provider.client, "retrieveCharge").mockImplementation(async () => {
		const first = s.firstCharge !== undefined && charges.length === 0;
		charges.push(first ? "first" : "later");
		if (first && s.firstCharge) {
			const { claimant, status, claimantStatus, claimantAmount } = s.firstCharge;
			const spec = s.refunds.find((candidate) => candidate.id === claimant.id);
			const summary = withKey(
				{
					id: claimant.id,
					object: "refund",
					amount: claimantAmount ?? spec?.amount ?? 1,
					currency: "SAR",
					status: claimantStatus,
				} as unknown as TapRefund,
				claimant.key,
			);
			return { ...charge, status, refunds: { refund: [summary, ...crowdEntries(s)] } };
		}
		return { ...charge, refunds: { refund: entries(s) } };
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: listRows(s),
		has_more: false,
	});
	const details = new Map<string, Array<"ok" | "failed">>();
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		const outcomes = details.get(id) ?? [];
		details.set(id, outcomes);
		if (s.flaky.includes(id) && outcomes.length === 0) {
			outcomes.push("failed");
			throw new Error("detail temporarily unavailable");
		}
		try {
			const body = detailOf(s, id);
			outcomes.push("ok");
			return body;
		} catch (error) {
			outcomes.push("failed");
			throw error;
		}
	});
	vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost refund response"));
	const read = (): Reads => ({ details, charges });
	return { provider, read };
}

type Booked = {
	id: string;
	kind: string;
	currency: string;
	amountMinor: number;
	state?: string;
	requestKey?: string;
	requestKeyAttribution?: "confirmed" | "observed";
	disputed?: boolean;
};

/**
 * Round 27 (adapter blockers 1 to 3): the refund a confirmed key may sit on, by the oracle's reading:
 * `mayCarry`, and its own detail read in the call succeeded and states the key. Every other key the
 * adapter reports must be marked observed.
 */
function confirmable(copies: readonly SeenCopy[], key: string): string | undefined {
	const id = mayCarry(copies, key);
	if (id === undefined) return undefined;
	// Round 28 (adapter important 1 and the reviewer's oracle note): a required detail read that failed,
	// the candidate's own or a sibling's, leaves the call unable to vouch for every refund it saw, so no
	// key it carries is confirmed.
	if (copies.some((copy) => copy.detail === "failed")) return undefined;
	const own = copies.find((copy) => copy.id === id && copy.detail === "ok");
	return own?.key === key ? id : undefined;
}

/** The money invariants on one order, and the key invariant against `oracle` for every key. */
function checkOrder(
	s: Scenario,
	order: { totalAmount: { currency: string }; operations?: Booked[] } | undefined,
	copies: readonly SeenCopy[],
	requestOwner: string | undefined,
	where: string,
) {
	if (order === undefined) return;
	const label = `seed ${s.seed} (${where})`;
	const refunds = (order.operations ?? []).filter((op) => op.kind === "refunded");
	const local = new Set([
		...s.refunds
			.filter(
				(spec) => (spec.list !== "absent" && spec.list !== "foreign") || spec.entry !== "absent",
			)
			.map((spec) => spec.id),
		// Round 30: the first charge read's crowd is this charge's too (an uncaptured read maps it).
		...crowdEntries(s).map((entry) => entry.id),
		// Round 31: so is the first charge read's claimant, which its own read can book on its own.
		...(s.firstCharge ? [s.firstCharge.claimant.id] : []),
	]);
	// Money is never booked twice, in another currency, from another charge, or at a foreign amount.
	expect(new Set(refunds.map((op) => op.id)).size, label).toBe(refunds.length);
	for (const op of refunds) {
		expect(op.currency, label).toBe(order.totalAmount.currency);
		expect(local.has(op.id), `${label}: ${op.id} is booked`).toBe(true);
		const claimant =
			s.firstCharge?.claimantAmount !== undefined && op.id === s.firstCharge.claimant.id
				? [Math.round(s.firstCharge.claimantAmount * 100)]
				: [];
		expect([50, 100, ...claimant], label).toContain(op.amountMinor);
		// Round 29 (adapter blocker 1): opposite final states among the credible copies the call was
		// served, computed by the oracle (`oppositeFinal`), are booked pending and disputed, whichever
		// read of the charge showed which state. Round 31 (adapter important 1, the reviewer's nit 2):
		// at no less than the largest success any credible copy the call was served claimed.
		if (oppositeFinal(copies, op.id)) {
			expect(
				{ state: op.state, disputed: op.disputed },
				`${label}: ${op.id} shows opposite final states`,
			).toEqual({ state: "pending", disputed: true });
			expect(
				op.amountMinor,
				`${label}: ${op.id} is reserved at the largest success served`,
			).toBeGreaterThanOrEqual(largestServed(copies, op.id));
		}
	}
	// A key travels on a booking only where the oracle allows it; the request's key only under
	// positive identity, on the refund that has it.
	for (const op of refunds) {
		if (op.requestKey === undefined) continue;
		if (requestOwner !== null && op.requestKey === KEY) {
			// Rewritten in round 29 (adapter blocker 1): states now vary, so a refund positive identity names
			// can show opposite final states. Its booking then keeps the request key observed on a disputed
			// booking while the answer stays inconclusive (the round-28 design: the key stays until the
			// conflict resolves, and the engine completes nothing from an observed key). Otherwise the key
			// sits only on the refund the answer completed.
			if (requestOwner === undefined && op.disputed === true)
				expect(
					{ owner: positive(copies), attribution: op.requestKeyAttribution },
					`${label}: request key kept on disputed ${op.id}`,
				).toEqual({ owner: op.id, attribution: "observed" });
			else expect(op.id, `${label}: request key on ${op.id}`).toBe(requestOwner);
		} else expect(mayCarry(copies, op.requestKey), `${label}: key on ${op.id}`).toBe(op.id);
		// Round 27: a key the adapter does not mark observed is confirmed, and only positive identity
		// confirms it. A plain refresh reads no detail when the indexes agree, so its keys stay observed.
		if (op.requestKeyAttribution !== "observed") {
			expect(
				confirmable(copies, op.requestKey),
				`${label}: confirmed key ${op.requestKey} on ${op.id}`,
			).toBe(op.id);
			// Round 28 (adapter blocker 1): a disputed booking never carries a confirmed key.
			expect(op.disputed, `${label}: confirmed key on disputed ${op.id}`).not.toBe(true);
		}
	}
}

// Extended in round 27 (adapter blockers 1 to 3, important 1): the generator also rereads a charge that
// changed within the pass, fails a detail once during discovery, and reads each refund on its own
// (`fetchRefund`, a named reconcile) and while routing a webhook (`resolveWebhookTarget`). The oracle
// adds structural attribution: a key the adapter does not mark observed is confirmed, and only
// positive identity confirms one (`confirmable`); a standalone or routing read always marks it
// observed. The engine side of the same rule (a pending command completes only from a confirmed key,
// on every path) is round27-attribution.test.ts.
it("completes a Tap command only under positive identity, and books each refund once in the charge's currency, on every path", async () => {
	let found = 0;
	let carried = 0;
	let observed = 0;
	let standalone = 0;
	let reread = 0;
	let opposedSeen = 0;
	let entryOnlyBooked = 0;
	let largerFirstRaised = 0;
	for (let seed = 1; seed < LARGER_FIRST_FROM + 120; seed++) {
		const s = scenario(seed);
		const label = `seed ${seed}`;
		// Ordinary refresh: keys follow the decision; no command is answered.
		{
			const { provider, read } = propertyTap(s);
			try {
				const order = await provider.fetchOrder(charge.id, ctx);
				const copies = seenCopies(s, read());
				checkOrder(s, order as never, copies, null as never, "refresh");
				if (order.operations?.some((op) => op.requestKey !== undefined)) carried += 1;
				if (order.operations?.some((op) => op.requestKeyAttribution === "observed")) observed += 1;
			} catch (error) {
				// Only a typed discrepancy may stop a read; its evidence obeys the same key rule.
				expect((error as { discrepancy?: boolean }).discrepancy, `${label}: ${String(error)}`).toBe(
					true,
				);
				const copies = seenCopies(s, read());
				for (const evidence of (error as { evidence?: { operation: Booked }[] }).evidence ?? []) {
					const op = evidence.operation;
					if (op.requestKey !== undefined)
						expect(mayCarry(copies, op.requestKey), `${label}: evidence key`).toBe(op.id);
				}
				checkOrder(s, (error as { order?: never }).order, copies, null as never, "refresh error");
			}
		}
		// Lookup: `found` only under positive identity; its order never carries the key otherwise.
		{
			const { provider, read } = propertyTap(s);
			const result = await provider.findRefund(charge.id, request, ctx).catch((error: unknown) => {
				expect((error as { discrepancy?: boolean }).discrepancy, label).toBe(true);
				return undefined;
			});
			const copies = seenCopies(s, read());
			if (read().charges.length > 1 && s.firstCharge) reread += 1;
			const owner = positive(copies);
			if (result?.status === "found") {
				found += 1;
				expect(owner, `${label}: lookup found ${result.operation.id}`).toBe(result.operation.id);
				// Round 29: a refund whose served copies show opposite final states is never an outcome.
				expect(oppositeFinal(copies, result.operation.id), `${label}: found opposed`).toBe(false);
			}
			if (s.refunds.some((spec) => oppositeFinal(copies, spec.id))) opposedSeen += 1;
			// Round 30: the blocker's family reached the attached order with its refund booked.
			if (
				s.entryOnly !== undefined &&
				oppositeFinal(copies, s.entryOnly) &&
				result?.order?.operations?.some((op) => op.id === s.entryOnly)
			)
				entryOnlyBooked += 1;
			// Round 31: the important-1 family reached an opposed booking whose larger claim only the first
			// charge read showed.
			const raised = result?.order?.operations?.find((op) => op.id === s.largerFirst);
			if (
				s.largerFirst !== undefined &&
				oppositeFinal(copies, s.largerFirst) &&
				raised?.disputed === true &&
				largestServed(copies, s.largerFirst) === 300
			)
				largerFirstRaised += 1;
			checkOrder(
				s,
				result?.order as never,
				copies,
				result?.status === "found" ? result.operation.id : undefined,
				"lookup",
			);
		}
		// A lost create's recovery, and the order its error carries.
		{
			const { provider, read } = propertyTap(s);
			const outcome = await provider
				.refund(
					charge.id,
					{ idempotencyKey: KEY, totalAmount: { amount: "1.00", currency: "SAR" } },
					ctx,
				)
				.then(
					(value) => ({ value }),
					(error: unknown) => ({ error }),
				);
			const copies = seenCopies(s, read());
			const owner = positive(copies);
			if ("value" in outcome) {
				expect(owner, `${label}: recovery completed ${outcome.value.refundId}`).toBe(
					outcome.value.refundId,
				);
				expect(oppositeFinal(copies, outcome.value.refundId), `${label}: completed opposed`).toBe(
					false,
				);
				checkOrder(s, outcome.value.order as never, copies, outcome.value.refundId, "recovery");
			} else {
				checkOrder(
					s,
					(outcome.error as { order?: never }).order,
					copies,
					undefined,
					"recovery error",
				);
			}
		}
		// Round 27 (adapter blocker 2): a refund read on its own, or while routing a webhook, sees none of
		// the charge's other copies, so any key it carries is observed.
		{
			const { provider } = propertyTap(s);
			for (const spec of s.refunds) {
				const named = await provider.fetchRefund?.(charge.id, spec.id, ctx).catch(() => undefined);
				if (named?.requestKey !== undefined) {
					standalone += 1;
					expect(named.requestKeyAttribution, `${label}: named read of ${spec.id}`).toBe(
						"observed",
					);
				}
				const routed = await provider
					.resolveWebhookTarget?.({ id: spec.id, object: "refund" }, ctx)
					.catch(() => null);
				if (routed?.refund?.requestKey !== undefined)
					expect(routed.refund.requestKeyAttribution, `${label}: routing read of ${spec.id}`).toBe(
						"observed",
					);
			}
		}
	}
	// The generator reaches every outcome, so no invariant holds vacuously.
	expect(found).toBeGreaterThan(10);
	expect(carried).toBeGreaterThan(10);
	expect(observed).toBeGreaterThan(10);
	expect(standalone).toBeGreaterThan(10);
	expect(reread).toBeGreaterThan(10);
	expect(opposedSeen).toBeGreaterThan(10);
	expect(entryOnlyBooked).toBeGreaterThan(100);
	expect(largerFirstRaised).toBeGreaterThan(20);
}, 120_000);

// Moyasar (round 26, adapter blocker 4): a copy is what its source sent, before and after the
// conflict builder, and the attached order takes each operation's status and amount from one copy.

it("leaves every copy unchanged through the conflict builder and attaches only what one copy supports", () => {
	const r = seeded(26);
	const statuses = ["paid", "captured", "voided", "refunded", "authorized"] as const;
	for (let round = 0; round < 500; round++) {
		const count = 2 + Math.floor(r.next() * 2);
		const payments = Array.from({ length: count }, () => ({
			...payment,
			status: r.pick(statuses),
			captured: r.pick([0, 500, 800, payment.amount]),
			refunded: r.pick([0, 100, 600]),
		}));
		const origins = ["detail", "invoice", "preflight-invoice"] as const;
		// Extended in round 27 (adapter blocker 4): a caller may pass an invoice status for the payment's
		// own record too; the copy must ignore it (`detail` is read without any invoice).
		const passed = payments.map(() => r.pick([undefined, "paid", "initiated"] as const));
		// Round 28 (the reviewer's note): the oracle's inputs are captured before the helper runs.
		const snapshot = inputsBefore(payments);
		// Round 29 (adapter blocker 2): a caller names the invoice read a copy came from, never a bare
		// status. The invoice passed here contains the copy itself, so its status applies exactly as the
		// bare status did before; `detail` still ignores it.
		const copies = payments.map((p, index) => {
			const status = passed[index];
			return captureCopy(p, origins[index % origins.length] ?? "invoice", {
				invoice: status === undefined ? undefined : { status, payments: [p] },
			});
		});
		// Each copy's capture is what its own payment supports under its own invoice's status, computed
		// here from the caller's input before freezing, never from another copy (round 27).
		copies.forEach((copy, index) => {
			const origin = origins[index % origins.length];
			const own = origin === "detail" ? undefined : passed[index];
			expect(copy.invoiceStatus).toBe(own);
			expect(copy.capture).toBe(supportOracle(snapshot[index], own));
			expect(copy.capture).toBe(supportedBy(copy));
		});
		const before = structuredClone(copies);
		const proven = provenCopy(copies);
		const error = conflictingCopies("property", copies);
		// Nothing changed: not the frozen copies, not the caller's objects (compared with the inputs as
		// they were before any helper ran).
		expect(copies).toEqual(before);
		expect(payments).toEqual(snapshot);
		for (const copy of copies) expect(Object.isFrozen(copy.payment)).toBe(true);
		expect(Object.isFrozen(payments[0])).toBe(false);
		// The attachment: the smallest supported capture, a void only from a copy that supports it.
		const supported = copies.flatMap((copy) => (copy.capture === undefined ? [] : [copy.capture]));
		if (supported.length === 0) expect(proven).toBeUndefined();
		else {
			const smallest = Math.min(...supported);
			expect(proven).toBeDefined();
			if (proven?.status === "voided")
				expect(
					copies.some((copy) => copy.payment.status === "voided" && copy.capture === smallest),
				).toBe(true);
			if (proven?.status === "refunded") {
				expect(proven.refunded).toBeLessThanOrEqual(smallest);
				expect(copies.map((copy) => copy.payment.refunded)).toContain(proven.refunded);
			}
		}
		// The evidence reports each copy as it is: every void and refund it carries is one copy's own.
		for (const { operation } of error.evidence ?? []) {
			if (operation.kind === "refunded")
				expect(payments.map((p) => p.refunded)).toContain(operation.amountMinor);
			if (operation.kind === "voided")
				expect(
					payments
						.filter((p) => p.status === "voided")
						.map((p) => (p.captured > 0 ? p.captured : p.amount)),
				).toContain(operation.amountMinor);
		}
	}
});

/**
 * The gross capture a payment record supports on its own source (the property oracle, round 27;
 * round 28: an independent table, never the production mapper). By status: `paid` supports its
 * amount; `captured` its positive `captured`; `refunded` its positive `captured`, or its amount for a
 * purchase; `voided` its positive `captured`, or its amount only when the invoice that showed it records
 * a purchase (paid, refunded or voided), and nothing for a zero-raw void read on its own; `authorized`
 * zero. A record whose figures contradict its status (a capture or refund it cannot have, more than its
 * amount, a refund above its capture) supports nothing.
 */
function supportOracle(
	record: MoyasarPayment | undefined,
	invoiceStatus: string | undefined,
): number | undefined {
	if (record === undefined) return undefined;
	const { status, amount, captured, refunded } = record;
	if (captured > amount || refunded > amount) return undefined;
	if (status !== "refunded" && refunded > 0) return undefined;
	const purchase = ["paid", "refunded", "voided"].includes(invoiceStatus ?? "");
	let gross: number | undefined;
	if (status === "paid") gross = amount;
	else if (status === "captured") gross = captured > 0 ? captured : undefined;
	else if (status === "refunded")
		gross = refunded > 0 ? (captured > 0 ? captured : amount) : undefined;
	else if (status === "voided") gross = captured > 0 ? captured : purchase ? amount : undefined;
	else if (status === "authorized") gross = captured > 0 ? undefined : 0;
	if (gross !== undefined && refunded > gross) return undefined;
	return gross;
}

/**
 * Round 30 (the reviewer's nit 2): whether a record, on its own source, books no capture at all: an
 * uncaptured authorization (`supportOracle` zero), or a zero-raw void outside a purchase, which is a
 * released authorization (nothing was captured, the whole amount is released). Only such a delivered
 * copy lets an order book a zero capture; otherwise the order must book a positive capture one copy
 * supports, never drop it.
 */
function supportsNoCapture(record: MoyasarPayment, invoiceStatus: string | undefined): boolean {
	if (supportOracle(record, invoiceStatus) === 0) return true;
	const purchase = ["paid", "refunded", "voided"].includes(invoiceStatus ?? "");
	return (
		record.status === "voided" &&
		record.captured === 0 &&
		record.refunded === 0 &&
		record.amount > 0 &&
		!purchase
	);
}

/** A deep copy of the caller's payments, so the oracle never reads a frozen or shared object. */
function inputsBefore(payments: readonly MoyasarPayment[]): MoyasarPayment[] {
	return structuredClone(payments) as MoyasarPayment[];
}

/** A copy a void recovery was actually served: which read delivered it, and the invoice status beside it. */
interface Delivered {
	source: "preflight" | "reply" | "detail" | "reread";
	payment: MoyasarPayment;
	/** The status of the invoice that showed the copy; undefined for the payment's own record. */
	invoiceStatus: string | undefined;
}

/**
 * A scripted transport for one void (round 29, the reviewer's property note): each request takes the
 * next outcome scripted for its method and path (a body, or a timeout), and every body actually
 * delivered is recorded with the read it answered. An unscripted request times out, so no body the
 * call did not receive can reach it, however the GET retries consume the script.
 */
function scriptedMoyasar(script: Record<string, Array<{ body: unknown } | "timeout">>) {
	const delivered: Array<{ route: string; body: unknown }> = [];
	const queues = new Map(Object.entries(script).map(([route, steps]) => [route, [...steps]]));
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const route = `${init?.method ?? "GET"} ${url.pathname}`;
		const step = queues.get(route)?.shift() ?? "timeout";
		if (step === "timeout") throw m.timeoutError();
		delivered.push({ route, body: structuredClone(step.body) });
		return new Response(JSON.stringify(step.body), {
			status: 200,
			headers: { "content-type": "application/json; charset=utf-8" },
		});
	}) as typeof globalThis.fetch;
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch,
	});
	return { provider, delivered };
}

// Round 27 (adapter blocker 4), at the public boundary: a void recovery's capture conflict reports each
// copy's capture from that copy's own source alone. The payment GET (`detail`) is read without any
// invoice; an invoice copy (`list`) under the status of the invoice that showed it.
// Round 28 (adapter blocker 2 and the reviewer's note): the invoice reread may also time out (the
// recovery's fallback), the preflight may show a paid invoice beside an authorization, and every
// outcome is checked: a returned order, an order attached to an error, and a typed conflict's copies.
// Rewritten in round 29 (adapter blocker 2 and the reviewer's property note): the expectations come
// only from the responses the call was actually served (`scriptedMoyasar`), never from a body a timed-out
// read might have returned; each conflict observation must match one delivered copy by source, status
// and supported capture; and the generator also serves stale authorized copies (on the payment's own
// record and in the reread invoice), paid invoices that still show an authorization, rereads that no
// longer list the payment, direct replies, and timeouts at every step (the preflight, the void, the
// payment GET and the invoice reread, each either failing every retry or answering on a retry).
it("books only what the responses a void recovery actually received support", async () => {
	const r = seeded(29);
	const counts = {
		conflicts: 0,
		returned: 0,
		fellBack: 0,
		releases: 0,
		paidAuthorized: 0,
		detailFailed: 0,
		replies: 0,
		missing: 0,
	};
	// No backoff between GET retries: the transport's script, not the clock, decides each outcome.
	const random = vi.spyOn(Math, "random").mockReturnValue(0);
	try {
		for (let round = 0; round < 400; round++) {
			const pick = <T>(values: readonly T[]): T => r.pick(values);
			const release = r.next() < 0.3;
			const priorStatus = release
				? "authorized"
				: pick(["captured", "paid", "authorized"] as const);
			const before = {
				...invoice,
				status: pick(["paid", "initiated"]),
				payments: [
					{
						...payment,
						status: priorStatus,
						captured: priorStatus === "captured" ? pick([500, 800, payment.amount]) : 0,
					},
				],
			};
			const ownStatus = release
				? pick(["voided", "voided", "authorized"] as const)
				: pick(["voided", "captured", "paid", "authorized"] as const);
			const detail = {
				...payment,
				status: ownStatus,
				captured:
					ownStatus === "authorized"
						? 0
						: ownStatus === "voided"
							? pick([0, 0, 500, 800, payment.amount])
							: pick([0, 500, 800, payment.amount]),
			};
			// A release's reread often lags in the payment while its invoice already says paid (round 29,
			// adapter blocker 2): a stale authorized copy in a paid invoice.
			const staleRelease = release && r.next() < 0.4;
			const laterStatus = staleRelease
				? "authorized"
				: pick(["captured", "voided", "paid", "authorized"] as const);
			const after = {
				...before,
				status: staleRelease ? "paid" : pick(["paid", "initiated", "voided"]),
				// A reread that no longer lists the payment (the missing-copy join), more often beside a
				// release; a stale authorized copy now and then reports a capture it cannot have (money no
				// read can map, the conflict attachment's path).
				payments:
					r.next() < (release ? 0.3 : 0.1)
						? []
						: [
								{
									...payment,
									status: laterStatus,
									captured:
										laterStatus === "authorized"
											? r.next() < 0.25
												? pick([500, 800])
												: 0
											: pick([0, 500, 800]),
								},
							],
			};
			/** A GET that fails every retry, answers on a retry, or answers at once. */
			const get = (body: unknown, failAll: number, failOnce: number) => {
				const roll = r.next();
				if (roll < failAll) return ["timeout", "timeout", "timeout"] as const;
				if (roll < failAll + failOnce) return ["timeout", { body }] as const;
				return [{ body }] as const;
			};
			const reply = r.next() < 0.12 ? { ...detail, status: "voided" } : undefined;
			const script: Record<string, Array<{ body: unknown } | "timeout">> = {
				[`GET ${invPath}`]: [...get(before, 0.04, 0.04), ...get(after, 0.2, 0.1)],
				[`POST ${payPath}/void`]: [reply === undefined ? "timeout" : { body: reply }],
				[`GET ${payPath}`]: [...get(detail, 0.15, 0.1)],
			};
			const sent = structuredClone([before, detail, after]);
			const { provider, delivered } = scriptedMoyasar(script);
			if (!provider.voidPayment) throw new Error("void method missing");
			const outcome = await provider
				.voidPayment(invoice.id, { idempotencyKey: `round29-${round}` }, ctx)
				.then(
					(result) => ({ result }),
					(caught: unknown) => ({ error: caught as PaymentProviderError }),
				);
			expect([before, detail, after]).toEqual(sent);
			// Every copy the call received, in the order it received them, each with its own context.
			const seen: Delivered[] = [];
			let invoiceReads = 0;
			for (const { route, body } of delivered) {
				if (route === `GET ${invPath}`) {
					const read = body as typeof before;
					const source = invoiceReads === 0 ? "preflight" : "reread";
					invoiceReads += 1;
					for (const copy of read.payments)
						seen.push({ source, payment: copy as MoyasarPayment, invoiceStatus: read.status });
				} else
					seen.push({
						source: route.startsWith("POST") ? "reply" : "detail",
						payment: body as MoyasarPayment,
						invoiceStatus: undefined,
					});
			}
			const rereadDelivered = seen.some((copy) => copy.source === "reread") || invoiceReads > 1;
			if (reply) counts.replies += 1;
			if (!seen.some((copy) => copy.source === "detail") && !reply) counts.detailFailed += 1;
			if (invoiceReads > 1 && after.payments.length === 0) counts.missing += 1;
			if (rereadDelivered && after.status === "paid" && after.payments[0]?.status === "authorized")
				counts.paidAuthorized += 1;
			if (release && before.status === "paid") counts.releases += 1;
			// The gross captures the delivered copies support, each under its own source's context only.
			// Zero only when a delivered copy books no capture (round 30, the reviewer's nit 2): an order
			// that drops a capture every delivered copy supports fails.
			const supported = [
				...(seen.some((copy) => supportsNoCapture(copy.payment, copy.invoiceStatus)) ? [0] : []),
				...seen.flatMap((copy) => {
					const value = supportOracle(copy.payment, copy.invoiceStatus);
					return value === undefined ? [] : [value];
				}),
			];
			const order = "result" in outcome ? outcome.result.order : outcome.error.order;
			const label = `round ${round}: ${JSON.stringify({ seen, outcome: "result" in outcome ? "returned" : outcome.error.message, order: order && { captured: order.capturedAmountMinor, voided: order.voidedAmountMinor, status: order.status } })}`;
			if (order) {
				expect(supported, label).toContain(order.capturedAmountMinor);
				// A reversal is the void of what was captured, or the whole amount of a released
				// authorization, and only a delivered copy that shows the payment voided books one.
				const voided = order.voidedAmountMinor ?? 0;
				const captured = order.capturedAmountMinor ?? 0;
				if (voided > 0) {
					expect(
						seen.some((copy) => copy.payment.status === "voided"),
						label,
					).toBe(true);
					expect(voided, label).toBe(captured > 0 ? captured : payment.amount);
				}
				if ("result" in outcome) counts.returned += 1;
				if (invoiceReads <= 1) counts.fellBack += 1;
			}
			// A void the call reports as done rests on a delivered copy that shows it voided (the preflight
			// never shows one here).
			if ("result" in outcome)
				expect(
					seen.some((copy) => copy.source !== "preflight" && copy.payment.status === "voided"),
					label,
				).toBe(true);
			const observations =
				"error" in outcome ? outcome.error.captures?.[0]?.observations : undefined;
			if (!observations) continue;
			counts.conflicts += 1;
			// Each observation is one delivered copy, matched by source, status and the capture that copy
			// supports on its own context; no copy stands for two observations.
			const unused = [...seen];
			for (const observation of observations) {
				const at = unused.findIndex(
					(copy) =>
						(observation.source === "detail"
							? copy.source === "detail" || copy.source === "reply"
							: copy.source === "preflight" || copy.source === "reread") &&
						copy.payment.status === observation.status &&
						supportOracle(copy.payment, copy.invoiceStatus) === observation.capturedMinor,
				);
				expect(at, `${label}: observation ${JSON.stringify(observation)}`).toBeGreaterThanOrEqual(
					0,
				);
				unused.splice(at, 1);
			}
		}
	} finally {
		random.mockRestore();
	}
	expect(counts.conflicts).toBeGreaterThan(10);
	expect(counts.returned).toBeGreaterThan(10);
	expect(counts.fellBack).toBeGreaterThan(10);
	expect(counts.releases).toBeGreaterThan(10);
	expect(counts.paidAuthorized).toBeGreaterThan(10);
	expect(counts.detailFailed).toBeGreaterThan(10);
	expect(counts.replies).toBeGreaterThan(10);
	expect(counts.missing).toBeGreaterThan(5);
}, 120_000);

// Round 29 (adapter blocker 2): the disputed-capture refresh joins the invoice's copy and the payment's
// own record too. Its order books a gross capture one delivered copy supports on its own context (the
// invoice's copy under that invoice's status, the record alone), or none, whether it returns or travels
// on a typed conflict; a paid invoice still showing an authorization lends nothing to a zero-capture void.
it("books only what each copy a disputed-capture refresh read supports on its own", async () => {
	const r = seeded(2929);
	let joined = 0;
	let paidAuthorized = 0;
	for (let round = 0; round < 400; round++) {
		const pick = <T>(values: readonly T[]): T => r.pick(values);
		// A fifth of the rounds are the stale release: a paid invoice still showing the authorization
		// beside the payment's own zero-capture void.
		const stale = r.next() < 0.2;
		const listedStatus = stale
			? "authorized"
			: pick(["authorized", "captured", "paid", "voided", "refunded"] as const);
		const listed = {
			...payment,
			status: listedStatus,
			captured: ["authorized", "paid"].includes(listedStatus)
				? 0
				: pick([0, 500, 800, payment.amount]),
			refunded: listedStatus === "refunded" ? pick([100, 600]) : 0,
		};
		const status = stale ? "paid" : pick(["paid", "initiated", "voided", "refunded"]);
		const shown = { ...invoice, status, payments: [listed] };
		const ownStatus = stale
			? "voided"
			: pick(["voided", "voided", "captured", "paid", "authorized", "refunded"] as const);
		const detail = {
			...payment,
			status: ownStatus,
			captured:
				stale || ["authorized", "paid"].includes(ownStatus)
					? 0
					: pick([0, 0, 500, 800, payment.amount]),
			refunded: ownStatus === "refunded" ? pick([100, 600]) : 0,
		};
		if (status === "paid" && listedStatus === "authorized" && ownStatus === "voided")
			paidAuthorized += 1;
		const { provider } = moy([
			{ method: "GET", path: invPath, body: shown },
			{ method: "GET", path: payPath, body: detail },
		]);
		const outcome = await provider
			.fetchOrder(invoice.id, { ...ctx, disputedCaptures: new Set([payment.id]) })
			.then(
				(order) => ({ order }),
				(caught: unknown) => ({ error: caught as PaymentProviderError }),
			);
		const order = "order" in outcome ? outcome.order : outcome.error.order;
		if (order === undefined) continue;
		if (order.incompleteKind === "gap") joined += 1;
		// Zero only when one of the two copies books no capture (round 30, the reviewer's nit 2).
		const supported = [
			...(supportsNoCapture(listed, status) || supportsNoCapture(detail, undefined) ? [0] : []),
			...[supportOracle(listed, status), supportOracle(detail, undefined)].filter(
				(value): value is number => value !== undefined,
			),
		];
		expect(
			supported,
			`round ${round}: ${JSON.stringify({ status, listed, detail, captured: order.capturedAmountMinor })}`,
		).toContain(order.capturedAmountMinor);
	}
	expect(joined).toBeGreaterThan(10);
	expect(paidAuthorized).toBeGreaterThan(10);
});

it("passes the raw payment detail and both invoice copies to the recovery's conflict builder", async () => {
	const before = {
		...invoice,
		status: "initiated",
		payments: [{ ...payment, status: "captured", captured: 500 }],
	};
	const detail = { ...payment, status: "voided", captured: 0 };
	const after = { ...before, payments: [{ ...payment, status: "captured", captured: 800 }] };
	const sent = structuredClone([before, detail, after]);
	const { provider } = moy([
		{ method: "GET", path: invPath, body: before },
		{ method: "POST", path: `${payPath}/void`, error: m.timeoutError() },
		{ method: "GET", path: payPath, body: detail },
		{ method: "GET", path: invPath, body: after },
	]);
	if (!provider.voidPayment) throw new Error("void method missing");
	const error = await provider.voidPayment(invoice.id, { idempotencyKey: "round26-raw" }, ctx).then(
		() => {
			throw new Error("the void recovery should raise a typed conflict");
		},
		(caught: unknown) => caught as PaymentProviderError,
	);
	expect([before, detail, after]).toEqual(sent);
	expect(error).toMatchObject({ discrepancy: true });
	// The capture range comes from the two invoice copies; the zero-raw void supports none.
	expect(error.captures?.[0]?.observations).toEqual([
		{ source: "list", status: "captured", capturedMinor: 800 },
		{ source: "list", status: "captured", capturedMinor: 500 },
	]);
	// The record's own reversal stays in evidence for the operator, as the record reports it.
	expect(error.evidence).toContainEqual(
		expect.objectContaining({
			operation: expect.objectContaining({ kind: "voided", amountMinor: payment.amount }),
		}),
	);
	expect(error.order).toMatchObject({ capturedAmountMinor: 500, voidedAmountMinor: 0 });
});
