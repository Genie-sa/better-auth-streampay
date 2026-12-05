/**
 * Round 32 adapter review (Moyasar and Tap) of the gcc-r34 snapshot. Tests named after a finding
 * (`I1`, `N1`, ...) reproduce a defect in `review-r32-adapters.md` and fail by design; tests named
 * `control:` pass and pin behaviour the review checked. Offline only: fixtures, spies and the fake
 * provider APIs in `_tap-api.ts` and `_moyasar-api.ts`. Amounts are minor units.
 */
import { expect, it, vi } from "vitest";
import { isRefundNotFound, PaymentProviderError } from "../../src/payments/core/errors";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { moyasar } from "../../src/payments/providers/moyasar";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapRefund } from "../../src/payments/providers/tap/types";
import { makeInstance } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = m.silentContext();
const charge = t.chargeFixture("charge-captured-sar");
const owner = {
	...t.refundFixture("refund-get-sar"),
	charge_id: charge.id,
	amount: 1,
	reference: { idempotent: "review32-owner" },
} as TapRefund;
const sibling = {
	...owner,
	id: "re_review32_sibling",
	reference: { idempotent: "review32-sibling" },
} as TapRefund;
const request = { idempotencyKey: "review32-owner", currency: "SAR" as const, amountMinor: 100 };

function tapProvider() {
	return createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([]).fetch,
	});
}

// ---------------------------------------------------------------------------------------------------
// Engine fixtures: a refund command whose reply is lost, aged past its dispatch grace, so an operator
// can resolve it. `name` resolves it `applied` naming refund IDs (an operator hold); `notApplied`
// releases it (round 31, engine important 4: a hold naming unrecorded IDs is released when each one's
// own read, made now, answers 404, is refused as foreign, or shows 0 and not succeeded).
// ---------------------------------------------------------------------------------------------------

type Post = (
	action: string,
	body?: Record<string, unknown>,
) => Promise<{
	status: number;
	body: Record<string, unknown>;
}>;

async function lostTapRefund() {
	const api = tapApi();
	const app = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Review order",
				customer: { name: "Buyer", email: "buyer@example.com" },
			}),
		},
	});
	expect((await app.startCheckout({ provider: "tap", orderReferenceId: "r32-tap" })).status).toBe(
		200,
	);
	api.show("charge-captured-sar");
	const id = api.lastId();
	const post: Post = async (action, body = {}) =>
		(await app.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, {
			headers: app.adminHeaders,
			body,
		})) as never;
	expect((await post("reconcile")).status).toBe(200);
	api.onRefund = () => {
		throw new TypeError("fetch failed");
	};
	await post("refund", {
		totalAmount: { amount: "4.00", currency: "SAR" },
		merchantRefundId: "r32",
	});
	api.onRefund = null;
	const journal = () => readCommands(String(app.orderRow().moneyCommands));
	const command = journal()[0];
	if (command?.state !== "pending" || command.operation !== "refund")
		throw new Error("no pending refund command");
	app.ageCommands();
	const resolve = (body: Record<string, unknown>) =>
		post("resolve-command", { commandId: command.id, ...body });
	return {
		api,
		app,
		id,
		post,
		journal,
		name: (refundIds: string[]) => resolve({ outcome: "applied", refundIds }),
		notApplied: () => resolve({ outcome: "not_applied" }),
	};
}

async function lostMoyasarRefund() {
	const api = moyasarApi();
	const app = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.00", currency: "SAR" },
				description: "Review order",
			}),
		},
	});
	expect(
		(await app.startCheckout({ provider: "moyasar", orderReferenceId: "r32-moyasar" })).status,
	).toBe(200);
	const id = api.lastId();
	api.show("invoice-paid");
	const paymentId = String((api.render(id).payments as Array<{ id: string }>)[0]?.id);
	const post: Post = async (action, body = {}) =>
		(await app.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, {
			headers: app.adminHeaders,
			body,
		})) as never;
	expect((await post("reconcile")).status).toBe(200);
	api.onRefund = () => {
		throw new TypeError("fetch failed");
	};
	await post("refund", {
		totalAmount: { amount: "4.00", currency: "SAR" },
		merchantRefundId: "r32",
	});
	api.onRefund = null;
	const journal = () => readCommands(String(app.orderRow().moneyCommands));
	const command = journal()[0];
	if (command?.state !== "pending" || command.operation !== "refund")
		throw new Error("no pending refund command");
	app.ageCommands();
	const resolve = (body: Record<string, unknown>) =>
		post("resolve-command", { commandId: command.id, ...body });
	return {
		api,
		app,
		id,
		paymentId,
		post,
		journal,
		name: (refundIds: string[]) => resolve({ outcome: "applied", refundIds }),
		notApplied: () => resolve({ outcome: "not_applied" }),
	};
}

// ---------------------------------------------------------------------------------------------------
// I1 (Tap, A with an operator's typo): Tap's `fetchRefund` turns "not found" into a
// `PaymentPluginError("ORDER_NOT_FOUND")`, never a `PaymentProviderError` with status 404, so the
// engine's resolution-time read never classes a refund ID Tap never issued as unshown. The round-31
// engine important 4 exit (`not_applied` on a hold naming a typo) does not exist on Tap.
// ---------------------------------------------------------------------------------------------------

it("I1: a Tap hold naming a refund ID Tap never issued is released by not_applied", async () => {
	const x = await lostTapRefund();
	const typo = "re_TS_REVIEW32_TYPO";
	expect((await x.name([typo])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ state: "completed", awaiting: { refundId: typo } });
	// Tap answers that no such refund exists.
	await expect(x.api.provider.fetchRefund?.(x.id, typo, ctx)).rejects.toMatchObject({
		code: "ORDER_NOT_FOUND",
	});
	// Reconciliation reads the named ID every pass and changes nothing.
	expect((await x.post("reconcile")).status).toBe(200);
	const released = await x.notApplied();
	// Today: 409 "cannot be released while a refund its hold names ... is unrecorded and its own read
	// shows money or could not be made"; the 400 stays reserved, and no other endpoint releases it.
	expect(JSON.stringify(released.body)).toContain(
		released.status === 409 ? "its own read shows money or could not be made" : "",
	);
	expect({ status: released.status, state: x.journal()[0]?.state }).toEqual({
		status: 200,
		state: "released",
	});
});

it("I1 (root cause): Tap's not-found answer carries the typed signal the engine's resolution read looks for", async () => {
	const x = await lostTapRefund();
	const error = await x.api.provider
		.fetchRefund?.(x.id, "re_TS_REVIEW32_TYPO", ctx)
		.catch((caught: unknown) => caught);
	// Rewritten in round 32 (fix of adapter important 1): the reviewer expected a 404
	// `PaymentProviderError`. The fix gives "no such refund" one typed signal instead (`refundNotFound`,
	// read by `isRefundNotFound`), because a bare 404 can be about the order the adapter read (Moyasar's
	// invoice, adapter nit 1). Tap keeps ORDER_NOT_FOUND as the code for direct callers and carries the
	// signal as the cause.
	expect(isRefundNotFound(error)).toBe(true);
	expect(error).toMatchObject({ code: "ORDER_NOT_FOUND" });
});

it("control: a Tap hold naming another charge's refund is released (refused as foreign)", async () => {
	const x = await lostTapRefund();
	const foreign = "re_TS_REVIEW32_FOREIGN";
	expect((await x.name([foreign])).status).toBe(200);
	const real = x.api.provider.client.retrieveRefund.bind(x.api.provider.client);
	vi.spyOn(x.api.provider.client, "retrieveRefund").mockImplementation(async (refundId) =>
		refundId === foreign
			? ({ ...owner, id: foreign, charge_id: "chg_TS_ANOTHER_CHARGE", amount: 4 } as TapRefund)
			: real(refundId),
	);
	const released = await x.notApplied();
	expect({ status: released.status, state: x.journal()[0]?.state }).toEqual({
		status: 200,
		state: "released",
	});
});

it("control: a Tap hold naming this charge's pending refund, unrecorded, is not released", async () => {
	const x = await lostTapRefund();
	const late = x.api.refundOnProvider(4, {});
	late.status = "PENDING";
	const lateId = String(late.id);
	// The charge and the list do not show it yet; only its own GET does.
	const realCharge = x.api.provider.client.retrieveCharge.bind(x.api.provider.client);
	vi.spyOn(x.api.provider.client, "retrieveCharge").mockImplementation(async (chargeId) => {
		const body = await realCharge(chargeId);
		return {
			...body,
			refunds: { refund: (body.refunds?.refund ?? []).filter((item) => item.id !== lateId) },
		};
	});
	const realList = x.api.provider.client.listRefunds.bind(x.api.provider.client);
	vi.spyOn(x.api.provider.client, "listRefunds").mockImplementation(async (body) => {
		const page = await realList(body);
		return { ...page, refunds: page.refunds.filter((row) => row.id !== lateId) };
	});
	const realRefund = x.api.provider.client.retrieveRefund.bind(x.api.provider.client);
	let hide = true;
	vi.spyOn(x.api.provider.client, "retrieveRefund").mockImplementation(async (refundId) => {
		if (refundId === lateId && hide)
			throw new PaymentProviderError("tap", "not found", { status: 404 });
		return realRefund(refundId);
	});
	expect((await x.name([lateId])).status).toBe(200);
	hide = false;
	const refused = await x.notApplied();
	expect(refused.status).toBe(409);
	expect(x.journal()[0]?.state).toBe("completed");
});

it("control: a Moyasar hold naming <paymentId>:refund of a paid, never-refunded payment is released", async () => {
	const x = await lostMoyasarRefund();
	const named = `${x.paymentId}:refund`;
	expect((await x.name([named])).status).toBe(200);
	// `fetchRefund` answers `unknown` with 0 for a paid payment with nothing refunded.
	const detail = await x.api.provider.fetchRefund?.(x.id, named, ctx);
	expect({ amount: detail?.amountMinor, state: detail?.state }).toEqual({
		amount: 0,
		state: "unknown",
	});
	const released = await x.notApplied();
	expect({ status: released.status, state: x.journal()[0]?.state }).toEqual({
		status: 200,
		state: "released",
	});
	expect(x.app.orderRow().refundedAmountMinor ?? 0).toBe(0);
});

it("control: a Moyasar hold naming a payment that is not on the invoice is released (foreign)", async () => {
	const x = await lostMoyasarRefund();
	const named = "44444444-4444-4444-8444-444444444444:refund";
	expect((await x.name([named])).status).toBe(200);
	const released = await x.notApplied();
	expect({ status: released.status, state: x.journal()[0]?.state }).toEqual({
		status: 200,
		state: "released",
	});
});

it("control: a Moyasar hold whose <paymentId>:refund later landed is never released", async () => {
	const x = await lostMoyasarRefund();
	const named = `${x.paymentId}:refund`;
	expect((await x.name([named])).status).toBe(200);
	// The lost request lands after all; the next read records it and binds the hold.
	x.api.refundOnProvider(400);
	await x.post("reconcile");
	const refused = await x.notApplied();
	expect(refused.status).toBe(409);
	expect(x.app.orderRow().refundedAmountMinor).toBe(400);
});

it("control: an attempt ID can never be named, so it never reaches the resolution read", async () => {
	const x = await lostMoyasarRefund();
	const attempt = `${x.paymentId}:refund-attempt:anything`;
	expect((await x.name([attempt])).status).toBe(400);
});

// ---------------------------------------------------------------------------------------------------
// N1 (Moyasar, B: configuration): Moyasar has no refund resource, so a 404 from `fetchRefund` is always
// the invoice read. An invoice that answers 404 (keys of another account or mode) proves nothing about
// a refund, but the engine classes every named ID unshown and releases the hold, even when the refund
// landed.
// ---------------------------------------------------------------------------------------------------

it("N1: a Moyasar invoice read that answers 404 does not release a hold whose refund landed", async () => {
	const x = await lostMoyasarRefund();
	const named = `${x.paymentId}:refund`;
	expect((await x.name([named])).status).toBe(200);
	// The refund lands, but the deployment now reads with keys that cannot see the invoice.
	x.api.refundOnProvider(400);
	vi.spyOn(x.api.provider.client, "getInvoice").mockRejectedValue(
		new PaymentProviderError("moyasar", "moyasar: not found", {
			status: 404,
			providerCode: "record_not_found",
			rejected: true,
		}),
	);
	const refused = await x.notApplied();
	// Today: 200, released; the refund that moved 400 is booked later with no command behind it.
	expect(refused.status).toBe(409);
});

// ---------------------------------------------------------------------------------------------------
// Tap pass-wide guard (round 31): the raise and the `UNSHOWN_SUCCESS` hold.
// ---------------------------------------------------------------------------------------------------

/**
 * A lookup pass over a charge read twice (the first read not yet captured, so the lookup reads it
 * again), with the given entries on each read and the given list rows. `owner`'s own GET fails, or
 * answers `ownRead` when given; every other own GET answers its listed or embedded copy.
 */
async function twoReads(
	first: TapRefund[],
	later: TapRefund[],
	rows: TapRefund[],
	ownRead?: TapRefund | Error,
	known?: ReadonlyMap<string, { state: "succeeded" | "pending" | "failed"; amountMinor: number }>,
) {
	const provider = tapProvider();
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({ ...charge, status: "INITIATED", refunds: { refund: first } })
		.mockResolvedValue({ ...charge, refunds: { refund: later } });
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		if (id === owner.id) {
			if (ownRead === undefined) throw new Error("detail temporarily unavailable");
			if (ownRead instanceof Error) throw ownRead;
			return ownRead;
		}
		const copy = [...rows, ...later, ...first].find((refund) => refund.id === id);
		if (!copy) throw new Error("missing detail");
		return copy;
	});
	const answer = await provider.findRefund(
		charge.id,
		request,
		known ? { ...ctx, knownRefunds: known as never } : ctx,
	);
	expect(get).toHaveBeenCalledTimes(2);
	return {
		answer,
		detail,
		booked: answer.order?.operations?.find((op) => op.id === owner.id),
	};
}

it("control: the raise ignores a first-read copy that is not credible (another currency)", async () => {
	const { booked } = await twoReads(
		[{ ...owner, amount: 9, currency: "KWD" } as TapRefund, sibling],
		[{ ...owner, status: "FAILED" }, sibling],
		[owner, sibling],
	);
	expect({ amount: booked?.amountMinor, disputed: booked?.disputed }).toEqual({
		amount: 100,
		disputed: true,
	});
});

it("control: the raise never takes another refund's larger success", async () => {
	const big = { ...sibling, id: "re_review32_big", amount: 3, reference: { idempotent: "big" } };
	const { booked, answer } = await twoReads(
		[owner, big, sibling],
		[{ ...owner, status: "FAILED" }, big, sibling],
		[owner, big, sibling],
	);
	expect({ amount: booked?.amountMinor, disputed: booked?.disputed }).toEqual({
		amount: 100,
		disputed: true,
	});
	// The other refund is booked once at its own amount.
	expect(
		answer.order?.operations?.filter((op) => op.id === big.id).map((op) => op.amountMinor),
	).toEqual([300]);
});

it("control: an opposed refund another branch decided is raised to, never above, the largest success", async () => {
	const { booked } = await twoReads(
		[{ ...owner, amount: 3 }, sibling],
		[{ ...owner, status: "FAILED" }, sibling],
		[owner, sibling],
	);
	expect(booked?.amountMinor).toBe(300);
});

it.each([
	["PENDING", "REFUNDED"],
	["REFUNDED", "REFUNDED"],
	["IN_PROGRESS", "FAILED"],
] as const)("control: UNSHOWN_SUCCESS stays quiet when the charge read last shows the refund (%s -> %s), list lagging", async (before, after) => {
	const { answer } = await twoReads(
		[{ ...owner, status: before }, sibling],
		[{ ...owner, status: after }, sibling],
		[sibling],
	);
	expect(answer.order?.incomplete ?? "").not.toContain("an earlier read of the charge showed it");
	expect(answer.order?.operations?.filter((op) => op.id === owner.id)).toHaveLength(1);
});

it("control: UNSHOWN_SUCCESS stays quiet when the refund's own read books it", async () => {
	const { answer, booked } = await twoReads([owner, sibling], [sibling], [sibling], owner);
	expect(answer.order?.incomplete ?? "").not.toContain("an earlier read of the charge showed it");
	expect(booked?.state).toBe("succeeded");
	expect(answer.order?.refundedAmountMinor).toBe(200);
});

it("control: UNSHOWN_SUCCESS never fires on an ordinary refresh whose list lags the charge", async () => {
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [owner, sibling] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [sibling],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("unavailable"));
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.incomplete ?? "").not.toContain("an earlier read of the charge showed it");
});

it("control: UNSHOWN_SUCCESS holds the earlier success once; a later clean read books it with no hold", async () => {
	const held = await twoReads([{ ...owner, amount: 3 }, sibling], [sibling], [sibling]);
	expect(held.answer.order?.incompleteKind).toBe("gap");
	expect(held.answer.order?.incomplete).toContain("an earlier read of the charge showed it");
	expect(held.answer.order?.refundedAmountMinor).toBe(400);
	expect(held.answer.status).toBe("inconclusive");
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [owner, sibling] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [owner, sibling],
		has_more: false,
	});
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.incomplete).toBeUndefined();
	expect(order.refundedAmountMinor).toBe(200);
});

// ---------------------------------------------------------------------------------------------------
// N2 (Tap, B): copies of one refund in the same final state but at different amounts across charge
// reads. Only the charge read last and the list decide its amount; an earlier read's larger success is
// dropped, and the lookup's order stays a routine "scope" read, although its copies contradict each
// other (`incompleteKind` "gap": "copies that contradict each other").
// ---------------------------------------------------------------------------------------------------

it("N2: a larger success only an earlier charge read showed, same state, is reserved or makes the order a gap", async () => {
	// `other` states no key (a dashboard refund); its list row and the charge read last agree (SAR 1.00), so
	// it is never read on its own. Only the first (uncaptured) charge read shows it at SAR 3.00.
	const other = { ...sibling, id: "re_review32_other", reference: {} } as TapRefund;
	const { answer } = await twoReads(
		[owner, { ...other, amount: 3 }],
		[owner, other],
		[owner, other],
		owner,
	);
	const booked = answer.order?.operations?.find((op) => op.id === other.id);
	expect({ amount: booked?.amountMinor, state: booked?.state }).toEqual({
		amount: 100,
		state: "succeeded",
	});
	// Today: refunded 200 (owner 100 + other 100) and incompleteKind "scope": the order says it saw
	// nothing suggesting money it does not list.
	expect({
		reserved: (answer.order?.refundedAmountMinor ?? 0) >= 400,
		kind: answer.order?.incompleteKind,
	}).toSatisfy(
		(seen: { reserved: boolean; kind?: string }) => seen.reserved || seen.kind === "gap",
	);
});

// ---------------------------------------------------------------------------------------------------
// UNSHOWN_SUCCESS at the engine: a known dashboard refund (reserved SAR 3.00, PENDING) that only the
// lookup's first (uncaptured) charge read shows REFUNDED; the reread and the list omit it and its own
// GET fails. Lifecycle: the hold is raised, a clean pass leaves it, an operator lifts it.
// ---------------------------------------------------------------------------------------------------

it("control: an UNSHOWN_SUCCESS hold stands through a clean pass until an operator lifts it", async () => {
	const api = tapApi();
	const app = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Review order",
				customer: { name: "Buyer", email: "buyer@example.com" },
			}),
		},
	});
	expect((await app.startCheckout({ provider: "tap", orderReferenceId: "r32-us" })).status).toBe(
		200,
	);
	api.show("charge-captured-sar");
	const id = api.lastId();
	const refresh = () =>
		app.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: app.user });
	type AdminOrder = {
		openRefunds: Array<{ refundId: string; reservedMinor: number }>;
		discrepancy?: { generation: string; unexplained?: unknown } | null;
	};
	const adminOrder = async () =>
		(
			await app.http<AdminOrder>("GET", `/gcc-payments/admin/orders/${id}`, {
				headers: app.adminHeaders,
			})
		).body;
	await refresh();
	const dashboard = api.refundOnProvider(3, {});
	dashboard.status = "PENDING";
	const dashboardId = String(dashboard.id);
	await refresh();
	const reservedOf = async () =>
		(await adminOrder()).openRefunds.find((open) => open.refundId === dashboardId)?.reservedMinor ??
		0;
	expect(await reservedOf()).toBe(300);
	// A refund command whose reply is lost, so the next refresh runs the lookup inline.
	let ref: Record<string, unknown> = {};
	api.onRefund = (body) => {
		ref = body.reference as Record<string, unknown>;
		throw new Error("lost reply");
	};
	await app.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
		headers: app.adminHeaders,
		body: { totalAmount: { amount: "2.00", currency: "SAR" }, merchantRefundId: "r32-us" },
	});
	api.onRefund = null;
	api.refundOnProvider(2, ref);
	const realList = api.provider.client.listRefunds.bind(api.provider.client);
	const list = vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (body) => {
		const page = await realList(body);
		return { ...page, refunds: page.refunds.filter((row) => row.id !== dashboardId) };
	});
	const realCharge = api.provider.client.retrieveCharge.bind(api.provider.client);
	let reads = 0;
	const charges = vi
		.spyOn(api.provider.client, "retrieveCharge")
		.mockImplementation(async (chargeId) => {
			const body = await realCharge(chargeId);
			reads += 1;
			if (reads === 1) return body;
			const entries = (body.refunds?.refund ?? []).flatMap((item) =>
				item.id === dashboardId ? (reads === 2 ? [{ ...item, status: "REFUNDED" }] : []) : [item],
			);
			return {
				...body,
				...(reads === 2 ? { status: "INITIATED" } : {}),
				refunds: { refund: entries },
			};
		});
	const realRefund = api.provider.client.retrieveRefund.bind(api.provider.client);
	const refunds = vi
		.spyOn(api.provider.client, "retrieveRefund")
		.mockImplementation(async (refundId) => {
			if (refundId === dashboardId) throw new Error("detail temporarily unavailable");
			return realRefund(refundId);
		});
	const lookup = vi.spyOn(api.provider, "findRefund");
	expect((await refresh()).status).toBe(200);
	const answer = await lookup.mock.results[0]?.value;
	expect(answer?.order?.incomplete).toContain("an earlier read of the charge showed it succeeded");
	expect(await reservedOf()).toBe(300);
	const held = await adminOrder();
	expect(held.discrepancy?.unexplained).toMatchObject({ refunds: { unexplainedMinor: 300 } });
	// A clean pass: Tap shows the refund settled everywhere. The hold is the operator's to lift.
	charges.mockRestore();
	refunds.mockRestore();
	list.mockRestore();
	dashboard.status = "REFUNDED";
	await refresh();
	const clean = await adminOrder();
	expect(clean.discrepancy?.generation).toBe(held.discrepancy?.generation);
	const lifted = await app.http("POST", `/gcc-payments/admin/orders/${id}/resolve-discrepancy`, {
		headers: app.adminHeaders,
		body: { generation: clean.discrepancy?.generation, reason: "refund confirmed settled" },
	});
	expect(lifted.status).toBe(200);
	expect((await adminOrder()).discrepancy ?? undefined).toBeUndefined();
});

// ---------------------------------------------------------------------------------------------------
// Read costs.
// ---------------------------------------------------------------------------------------------------

it("cost: an ordinary Tap refresh with three distinct-key partial refunds (one pending) makes no detail GET", async () => {
	const second = { ...sibling, id: "re_review32_second", reference: { idempotent: "r32-2" } };
	const pending = {
		...sibling,
		id: "re_review32_pending",
		status: "PENDING",
		reference: { idempotent: "r32-3" },
	};
	const provider = tapProvider();
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValue({ ...charge, refunds: { refund: [owner, second, pending] } });
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockResolvedValue({ refunds: [owner, second, pending], has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund");
	const order = await provider.fetchOrder(charge.id, ctx);
	expect([get, list, detail].map((spy) => spy.mock.calls.length)).toEqual([1, 1, 0]);
	expect(order.refundedAmountMinor).toBe(200);
	expect(order.incomplete).toBeUndefined();
});

it("cost: a found Tap lookup makes one charge GET, one list call and one owner detail GET", async () => {
	const provider = tapProvider();
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValue({ ...charge, refunds: { refund: [owner, sibling] } });
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockResolvedValue({ refunds: [owner, sibling], has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(owner);
	const answer = await provider.findRefund(charge.id, request, ctx);
	expect(answer.status).toBe("found");
	if (answer.status === "found") expect(answer.operation.requestKeyAttribution).toBe("confirmed");
	expect([get, list].map((spy) => spy.mock.calls.length)).toEqual([1, 1]);
	expect(detail.mock.calls).toEqual([[owner.id]]);
});

it("cost: an ordinary Moyasar read is one invoice GET", async () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const http = m.fakeFetch([{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice }]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	const order = await provider.fetchOrder(invoice.id, ctx);
	expect(order.capturedAmountMinor).toBe(invoice.amount);
	expect(http.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
		`GET /v1/invoices/${invoice.id}`,
	]);
});

it("cost: a not_applied on a Tap hold naming one unrecorded refund reads it once", async () => {
	const x = await lostTapRefund();
	const foreign = "re_TS_REVIEW32_FOREIGN";
	expect((await x.name([foreign])).status).toBe(200);
	const real = x.api.provider.client.retrieveRefund.bind(x.api.provider.client);
	const detail = vi
		.spyOn(x.api.provider.client, "retrieveRefund")
		.mockImplementation(async (refundId) =>
			refundId === foreign
				? ({ ...owner, id: foreign, charge_id: "chg_TS_ANOTHER_CHARGE", amount: 4 } as TapRefund)
				: real(refundId),
		);
	expect((await x.notApplied()).status).toBe(200);
	// One resolution read of the named ID; the follow-up order read reads no refund on its own.
	expect(detail.mock.calls.filter(([refundId]) => refundId === foreign)).toHaveLength(1);
});

// ---------------------------------------------------------------------------------------------------
// Ledger sanity for the Moyasar release: nothing is booked from the resolution read itself.
// ---------------------------------------------------------------------------------------------------

it("control: a Moyasar release books nothing from the read made for the decision", async () => {
	const x = await lostMoyasarRefund();
	expect((await x.name([`${x.paymentId}:refund`])).status).toBe(200);
	expect((await x.notApplied()).status).toBe(200);
	const refunds = Object.values(
		readLedger(String(x.app.orderRow().appliedOperations)).entries,
	).filter((entry) => entry.kind === "refunded");
	expect(refunds).toEqual([]);
});
