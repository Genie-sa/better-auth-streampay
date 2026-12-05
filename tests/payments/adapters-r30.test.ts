/**
 * Round 30 adapter review (Moyasar and Tap). Failing tests are defects; every other test is a control
 * for a round-29 fix or a read-cost / precision property the review checked. Offline only: fixtures,
 * spies and fake transports.
 */
import { expect, it, vi } from "vitest";
import type { PaymentProviderError } from "../../src/payments/core/errors";
import { moyasar } from "../../src/payments/providers/moyasar";
import { TapClient, toTapChargeRequest } from "../../src/payments/providers/tap";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import {
	tapCaptureChargeRequestSchema,
	tapCreateAuthorizeRequestSchema,
	tapCreateChargeRequestSchema,
	tapCreateRefundRequestSchema,
} from "../../src/payments/providers/tap/schemas";
import type { TapRefund } from "../../src/payments/providers/tap/types";
import { makeInstance } from "./_harness";
import { tapApi } from "./_tap-api";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = m.silentContext();
const charge = t.chargeFixture("charge-captured-sar");
const owner = {
	...t.refundFixture("refund-get-sar"),
	charge_id: charge.id,
	amount: 1,
	reference: { idempotent: "review30-owner" },
};
const sibling = {
	...owner,
	id: "re_review30_sibling",
	reference: { idempotent: "review30-sibling" },
};
const request = {
	idempotencyKey: owner.reference.idempotent,
	currency: "SAR" as const,
	amountMinor: 100,
};

function tapProvider() {
	return createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([]).fetch,
	});
}

/** A provider whose charge, list and detail reads are spies over the given copies. */
function tapPass(entries: TapRefund[], rows: TapRefund[]) {
	const provider = tapProvider();
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValue({ ...charge, refunds: { refund: entries } });
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockResolvedValue({ refunds: rows, has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		const row = rows.find((refund) => refund.id === id);
		if (!row) throw new Error("missing detail");
		return row;
	});
	return { provider, get, list, detail };
}

// ---------------------------------------------------------------------------------------------------
// Finding 1 (Tap, B): opposite final states across charge reads escape the pass-wide guard when the
// refund is on the charge only (not listed) and its own GET does not succeed.
// ---------------------------------------------------------------------------------------------------

/**
 * A lookup pass in which the first charge read (not yet captured) shows `owner` REFUNDED, the list
 * shows only a sibling (so the charge is read again), `owner`'s own GET fails, and the second charge
 * read shows `owner` FAILED.
 */
async function entryOnlyAcrossReads(first: string, later: string) {
	const provider = tapProvider();
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({
			...charge,
			status: "INITIATED",
			refunds: { refund: [{ ...owner, status: first }, sibling] },
		})
		.mockResolvedValue({ ...charge, refunds: { refund: [{ ...owner, status: later }, sibling] } });
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [sibling],
		has_more: false,
	});
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		if (id === owner.id) throw new Error("detail temporarily unavailable");
		return sibling;
	});
	const answer = await provider.findRefund(charge.id, request, ctx);
	expect(get).toHaveBeenCalledTimes(2);
	expect(detail).toHaveBeenCalledWith(owner.id);
	return { answer, booked: answer.order?.operations?.find((op) => op.id === owner.id) };
}

it("F1: books a charge-only refund disputed when one charge read showed it settled and the reread failed, though its own GET failed", async () => {
	const { answer, booked } = await entryOnlyAcrossReads("REFUNDED", "FAILED");
	expect(answer.status).toBe("inconclusive");
	expect({ state: booked?.state, disputed: booked?.disputed, amount: booked?.amountMinor }).toEqual(
		{ state: "pending", disputed: true, amount: 100 },
	);
});

it("F1 (reverse order): books it disputed when the first charge read showed it failed and the reread settled", async () => {
	const { booked } = await entryOnlyAcrossReads("FAILED", "REFUNDED");
	expect({ state: booked?.state, disputed: booked?.disputed }).toEqual({
		state: "pending",
		disputed: true,
	});
});

it("F1 control: the same copies with a successful own GET are booked disputed (the round-29 guard)", async () => {
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({
			...charge,
			status: "INITIATED",
			refunds: { refund: [owner, sibling] },
		})
		.mockResolvedValue({
			...charge,
			refunds: { refund: [{ ...owner, status: "FAILED" }, sibling] },
		});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [sibling],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
		id === owner.id ? { ...owner, status: "FAILED" } : sibling,
	);
	const answer = await provider.findRefund(charge.id, request, ctx);
	const booked = answer.order?.operations?.find((op) => op.id === owner.id);
	expect(answer.status).toBe("inconclusive");
	expect({
		state: booked?.state,
		disputed: booked?.disputed,
		attribution: booked?.requestKeyAttribution,
	}).toEqual({ state: "pending", disputed: true, attribution: "observed" });
});

/**
 * The engine-level run of F1: a dashboard refund the charge shows but the list omits is booked pending
 * and reserved; then a refresh whose inline lookup reads the charge twice (first not yet captured,
 * showing the refund REFUNDED; then FAILED) while the refund's own GET fails (`ownRead: "fails"`) or
 * answers FAILED (`"failed"`, the guard's control).
 */
async function engineAcrossReads(ownRead: "fails" | "failed") {
	const api = tapApi();
	const app = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Test order",
				customer: { name: "Buyer", email: "buyer@example.com" },
			}),
		},
	});
	expect(
		(await app.startCheckout({ provider: "tap", orderReferenceId: "gccpay-fx-1" })).status,
	).toBe(200);
	api.show("charge-captured-sar");
	const id = api.lastId();
	const refresh = () =>
		app.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: app.user });
	const adminOrder = async () =>
		(
			await app.http<{
				openRefunds: Array<{ refundId: string; state: string; reservedMinor: number }>;
			}>("GET", `/gcc-payments/admin/orders/${id}`, { headers: app.adminHeaders })
		).body;
	await refresh();
	// A dashboard refund the charge shows but the list does not show yet: booked pending and reserved.
	const dashboard = api.refundOnProvider(3, {});
	dashboard.status = "PENDING";
	const dashboardId = String(dashboard.id);
	const realList = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (body) => {
		const page = await realList(body);
		return { ...page, refunds: page.refunds.filter((row) => row.id !== dashboardId) };
	});
	await refresh();
	const reserved = (await adminOrder()).openRefunds.find((open) => open.refundId === dashboardId);
	expect(reserved?.reservedMinor).toBe(300);
	// A refund command whose reply is lost; its own refund exists and is listed.
	let ref: Record<string, unknown> = {};
	api.onRefund = (body) => {
		ref = body.reference as Record<string, unknown>;
		throw new Error("lost reply");
	};
	await app.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
		headers: app.adminHeaders,
		body: { totalAmount: { amount: "2.00", currency: "SAR" }, merchantRefundId: "round30" },
	});
	api.refundOnProvider(2, ref);
	// The next refresh: the order read sees the dashboard refund pending; the inline lookup's first
	// charge read (not yet captured) shows it REFUNDED, its own GET fails, and the reread shows FAILED.
	const realCharge = api.provider.client.retrieveCharge.bind(api.provider.client);
	let reads = 0;
	vi.spyOn(api.provider.client, "retrieveCharge").mockImplementation(async (chargeId) => {
		const body = await realCharge(chargeId);
		reads += 1;
		const status = reads === 1 ? "PENDING" : reads === 2 ? "REFUNDED" : "FAILED";
		const entries = (body.refunds?.refund ?? []).map((entry) =>
			entry.id === dashboardId ? { ...entry, status } : entry,
		);
		return {
			...body,
			...(reads === 2 ? { status: "INITIATED" } : {}),
			refunds: { refund: entries },
		};
	});
	const realRefund = api.provider.client.retrieveRefund.bind(api.provider.client);
	vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (refundId) => {
		if (refundId === dashboardId) {
			if (ownRead === "fails") throw new Error("detail temporarily unavailable");
			return { ...(await realRefund(refundId)), status: "FAILED" };
		}
		return realRefund(refundId);
	});
	const reservedBefore =
		(await adminOrder()).openRefunds.find((open) => open.refundId === dashboardId)?.reservedMinor ??
		0;
	const lookup = vi.spyOn(api.provider, "findRefund");
	expect((await refresh()).status).toBe(200);
	expect(lookup).toHaveBeenCalledTimes(1);
	expect(reads).toBeGreaterThanOrEqual(3);
	const answer = await lookup.mock.results[0]?.value;
	const after = (await adminOrder()).openRefunds.find((open) => open.refundId === dashboardId);
	return {
		answer: answer?.status as string | undefined,
		booked: answer?.order?.operations?.find((op: { id: string }) => op.id === dashboardId) as
			| { state?: string; disputed?: boolean }
			| undefined,
		reservedBefore,
		reservedMinor: after?.reservedMinor ?? 0,
	};
}

it("F1 at the engine: a reserved charge-only refund is released by a pass that also saw it settled", async () => {
	const run = await engineAcrossReads("fails");
	// One charge read in this pass showed SAR 3.00 leave: the reservation must stand until the conflict
	// is resolved. Today the lookup's attached order books the refund failed and the engine releases it.
	expect({
		answer: run.answer,
		reservedBefore: run.reservedBefore,
		reservedMinor: run.reservedMinor,
	}).toEqual({ answer: "inconclusive", reservedBefore: 300, reservedMinor: 300 });
});

it("F1 engine control: the same pass with a successful own GET keeps the reservation (round-29 guard)", async () => {
	const run = await engineAcrossReads("failed");
	// The command's own refund is consistent everywhere, so its lookup is found; the dashboard refund
	// is booked pending and disputed and stays reserved.
	expect({
		answer: run.answer,
		state: run.booked?.state,
		disputed: run.booked?.disputed,
		reservedBefore: run.reservedBefore,
		reservedMinor: run.reservedMinor,
	}).toEqual({
		answer: "found",
		state: "pending",
		disputed: true,
		reservedBefore: 300,
		reservedMinor: 300,
	});
});

// ---------------------------------------------------------------------------------------------------
// Round-30 fix (Tap): the pass-wide guard runs over every refund ID the pass saw, so a refund only the
// charge shows is compared across charge reads whatever happened to its own read.
// ---------------------------------------------------------------------------------------------------

/** Unlisted entries placed after `owner` on the charge: the search reads them first (newest first). */
const crowd = Array.from({ length: 25 }, (_, index) => ({
	...owner,
	id: `re_TS05A1620261941Fi99022${String(index).padStart(4, "0")}`,
	amount: 0.01,
	reference: { idempotent: `review30-crowd-${index}` },
}));

const ownReads = {
	fails: async (): Promise<TapRefund> => {
		throw new Error("detail temporarily unavailable");
	},
	"answers for another charge": async () => ({
		...owner,
		charge_id: "chg_TS03A4120261937Bm420219999",
	}),
	"answers for another refund": async () => sibling,
	"answers in another currency": async () => ({ ...owner, currency: "KWD" }),
	"is denied by the read budget": undefined,
} as const;

it.each(
	(Object.keys(ownReads) as Array<keyof typeof ownReads>).flatMap((doubt) => [
		[doubt, "REFUNDED", "FAILED"] as const,
		[doubt, "FAILED", "REFUNDED"] as const,
	]),
)("books a charge-only refund disputed across charge reads when its own read %s (%s, then %s)", async (doubt, first, later) => {
	const denied = doubt === "is denied by the read budget";
	const others = denied ? crowd : [];
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({
			...charge,
			status: "INITIATED",
			refunds: { refund: [{ ...owner, status: first }, sibling, ...others] },
		})
		.mockResolvedValue({
			...charge,
			refunds: { refund: [{ ...owner, status: later }, sibling, ...others] },
		});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [sibling],
		has_more: false,
	});
	const read = ownReads[doubt];
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		if (id === owner.id && read !== undefined) return read();
		return [...crowd, sibling].find((refund) => refund.id === id) ?? owner;
	});
	const answer = await provider.findRefund(charge.id, request, ctx);
	const booked = answer.order?.operations?.find((op) => op.id === owner.id);
	expect(detail.mock.calls.some(([id]) => id === owner.id)).toBe(!denied);
	expect(answer.status).toBe("inconclusive");
	expect({
		state: booked?.state,
		disputed: booked?.disputed,
		amount: booked?.amountMinor,
		attribution: booked?.requestKeyAttribution ?? "none",
	}).toEqual({ state: "pending", disputed: true, amount: 100, attribution: "none" });
	// The disputed success stays out of the settled total and counts against the capture.
	expect(answer.order?.refundedAmountMinor).toBe(100 + others.length);
	expect(answer.order?.incompleteKind).toBe("gap");
});

it("holds the claimed success as unexplained money when the charge read last omits a refund one read showed settled", async () => {
	// The first (uncaptured) charge read shows `owner` REFUNDED; the list shows it FAILED; the reread
	// omits it, and its own read fails. No read books it, so nothing is booked under its ID, and the
	// success the first read showed is held as unexplained money, never dropped.
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({
			...charge,
			status: "INITIATED",
			refunds: { refund: [owner, sibling] },
		})
		.mockResolvedValue({ ...charge, refunds: { refund: [sibling] } });
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [{ ...owner, status: "FAILED" }, sibling],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		if (id === owner.id) throw new Error("detail temporarily unavailable");
		return sibling;
	});
	const answer = await provider.findRefund(charge.id, request, ctx);
	expect(answer.status).toBe("inconclusive");
	expect(answer.order?.operations?.some((op) => op.id === owner.id)).toBe(false);
	expect(answer.order?.refundedAmountMinor).toBe(200);
	expect(answer.order?.incomplete).toContain("opposite final states");
	expect(answer.order?.incompleteKind).toBe("gap");
});

it("control: a charge-only refund whose two charge reads agree is booked as they show, undisputed", async () => {
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({
			...charge,
			status: "INITIATED",
			refunds: { refund: [{ ...owner, status: "FAILED" }, sibling] },
		})
		.mockResolvedValue({
			...charge,
			refunds: { refund: [{ ...owner, status: "FAILED" }, sibling] },
		});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [sibling],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		if (id === owner.id) throw new Error("detail temporarily unavailable");
		return sibling;
	});
	const answer = await provider.findRefund(charge.id, request, ctx);
	const booked = answer.order?.operations?.find((op) => op.id === owner.id);
	expect(answer.status).toBe("inconclusive");
	expect({ state: booked?.state, disputed: booked?.disputed ?? false }).toEqual({
		state: "failed",
		disputed: false,
	});
});

// ---------------------------------------------------------------------------------------------------
// Round-29 controls (Tap): the original blocker, important and nit reproductions.
// ---------------------------------------------------------------------------------------------------

it("R29-B1 control: a listed, detail-read refund that one charge read showed settled is disputed and inconclusive", async () => {
	const provider = tapProvider();
	const failed = { ...owner, status: "FAILED" };
	vi.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({ ...charge, status: "INITIATED", refunds: { refund: [owner] } })
		.mockResolvedValue({ ...charge, refunds: { refund: [failed] } });
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [failed],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(failed);
	const answer = await provider.findRefund(charge.id, request, ctx);
	const booked = answer.order?.operations?.find((op) => op.id === owner.id);
	expect({
		status: answer.status,
		state: booked?.state,
		disputed: booked?.disputed,
		attribution: booked?.requestKeyAttribution,
	}).toEqual({
		status: "inconclusive",
		state: "pending",
		disputed: true,
		attribution: "observed",
	});
});

it("R29-B1 control: a listed sibling with no own read keeps a key observed while disputed across charge reads", async () => {
	// Sibling listed FAILED and the reread shows FAILED; the first read showed it REFUNDED.
	const failedSibling = { ...sibling, status: "FAILED" };
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({
			...charge,
			status: "INITIATED",
			refunds: { refund: [owner, sibling] },
		})
		.mockResolvedValue({ ...charge, refunds: { refund: [owner, failedSibling] } });
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [owner, failedSibling],
		has_more: false,
	});
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockImplementation(async (id) => (id === owner.id ? owner : failedSibling));
	const answer = await provider.findRefund(charge.id, request, ctx);
	const booked = answer.order?.operations?.find((op) => op.id === sibling.id);
	expect(detail.mock.calls.map((call) => call[0])).not.toContain(sibling.id);
	expect({
		state: booked?.state,
		disputed: booked?.disputed,
		attribution: booked?.requestKeyAttribution ?? "none",
	}).toEqual({ state: "pending", disputed: true, attribution: "observed" });
	// The owner itself is consistent everywhere, so the lookup still finds it.
	expect(answer.status).toBe("found");
});

it.each([
	["failed", async () => Promise.reject(new Error("owner read failed"))],
	["foreign", async () => ({ ...owner, charge_id: "chg_TS03A4120261937Bm420219999" })],
	["other currency", async () => ({ ...owner, currency: "KWD" })],
] as const)("R29-I1 control: an owner GET that is %s leaves the sibling's key observed", async (_label, ownRead) => {
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [owner, { ...sibling, status: "PENDING" }] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [owner, sibling],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
		id === owner.id ? ownRead() : sibling,
	);
	const answer = await provider.findRefund(charge.id, request, ctx);
	expect(answer.status).toBe("inconclusive");
	const booked = answer.order?.operations?.find((op) => op.id === sibling.id);
	expect(booked?.amountMinor).toBe(100);
	expect(booked?.requestKeyAttribution).toBe("observed");
});

it("R29-I1 control: a budget-denied nominated read is a scan gap, never a found answer", async () => {
	// 26 unlisted charge entries exceed the read cap of 25 before the owner is read.
	const many = Array.from({ length: 26 }, (_, index) => ({
		...owner,
		id: `re_TS05A1620261941Fi99021${String(index).padStart(4, "0")}`,
		reference: { idempotent: `review30-many-${index}` },
	}));
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		amount: 100,
		refunds: { refund: [owner, ...many] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [owner], has_more: false });
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockImplementation(async (id) => many.find((row) => row.id === id) ?? owner);
	const answer = await provider
		.findRefund(charge.id, request, ctx)
		.catch((error: unknown) => ({ status: "threw", error }));
	expect(answer.status).not.toBe("found");
	expect(detail.mock.calls.length).toBeLessThanOrEqual(25);
});

// ---------------------------------------------------------------------------------------------------
// Precision (Tap I2 control): the exported client's four money request schemas, all 11 currencies.
// ---------------------------------------------------------------------------------------------------

const CURRENCIES = [
	["SAR", 2, 2],
	["AED", 2, 2],
	["QAR", 2, 2],
	["EGP", 2, 2],
	["USD", 2, 2],
	["EUR", 2, 2],
	["GBP", 2, 2],
	["KWD", 3, 3],
	["BHD", 3, 3],
	["OMR", 3, 3],
	["JOD", 3, 2],
] as const;

const validCharge = toTapChargeRequest(
	t.checkoutInput({ totalAmount: { amount: "1.234", currency: "KWD" } }),
);
const schemas = {
	charge: (amount: number, currency: string) =>
		tapCreateChargeRequestSchema.safeParse({ ...validCharge, amount, currency }),
	authorize: (amount: number, currency: string) =>
		tapCreateAuthorizeRequestSchema.safeParse({ ...validCharge, amount, currency }),
	capture: (amount: number, currency: string) =>
		tapCaptureChargeRequestSchema.safeParse({ ...validCharge, amount, currency }),
	refund: (amount: number, currency: string) =>
		tapCreateRefundRequestSchema.safeParse({
			charge_id: charge.id,
			amount,
			currency,
			reason: "requested_by_customer",
		}),
};

/** Decimal texts with exactly `places` decimals (last digit non-zero), from small to large. */
function amountsAt(places: number): string[] {
	const out: string[] = [];
	const wholes = ["0", "1", "7", "10", "99", "1000", "12345", "999999"];
	for (const whole of wholes)
		for (let fraction = 1; fraction < 10 ** places; fraction += places === 3 ? 7 : 1) {
			const text = String(fraction).padStart(places, "0");
			if (places > 0 && text.endsWith("0")) continue;
			if (whole === "0" && places === 0) continue;
			out.push(places === 0 ? whole : `${whole}.${text}`);
		}
	if (places === 0) out.push(...wholes.filter((whole) => whole !== "0"));
	return out;
}

it.each(
	CURRENCIES,
)("accepts every amount up to Tap's precision and refuses one more decimal, unrounded, for %s", (currency, chargePlaces, refundPlaces) => {
	const limits = {
		charge: chargePlaces,
		authorize: chargePlaces,
		capture: chargePlaces,
		refund: refundPlaces,
	};
	const wrong: string[] = [];
	for (const [kind, parse] of Object.entries(schemas) as Array<
		[keyof typeof schemas, (typeof schemas)[keyof typeof schemas]]
	>) {
		const limit = limits[kind];
		for (let places = 0; places <= limit; places++)
			for (const text of amountsAt(places)) {
				const result = parse(Number(text), currency);
				if (!result.success) wrong.push(`${kind} ${currency} ${text} refused`);
				else if (result.data.amount !== Number(text))
					wrong.push(`${kind} ${currency} ${text} became ${result.data.amount}`);
			}
		for (const text of amountsAt(limit + 1).slice(0, 400))
			if (parse(Number(text), currency).success) wrong.push(`${kind} ${currency} ${text} accepted`);
	}
	expect(wrong.slice(0, 10)).toEqual([]);
});

it("refuses excess precision on all four client requests before transport, and sends valid ones exactly", async () => {
	const http = t.fakeFetch([
		{ method: "POST", path: "/v2/charges", body: charge },
		{ method: "POST", path: "/v2/authorize", body: charge },
		{ method: "POST", path: "/v2/charges", body: charge },
		{ method: "POST", path: "/v2/refunds", body: owner },
	]);
	const client = new TapClient({ secretKey: t.TAP_FIXTURE_SECRET_KEY, fetch: http.fetch });
	const refund = (amount: number) =>
		client.createRefund({
			charge_id: charge.id,
			amount,
			currency: "OMR",
			reason: "requested_by_customer",
		});
	const outcomes = await Promise.allSettled([
		client.createCharge({ ...validCharge, amount: 1.2345, currency: "BHD" }),
		client.createAuthorize({ ...validCharge, amount: 1.2345, currency: "BHD" }),
		client.captureAuthorize("auth_TS01A0120261234Ab120000001", {
			...validCharge,
			amount: 1.2345,
			currency: "BHD",
		}),
		refund(1.2345),
	]);
	expect(outcomes.map((outcome) => outcome.status)).toEqual([
		"rejected",
		"rejected",
		"rejected",
		"rejected",
	]);
	for (const outcome of outcomes)
		if (outcome.status === "rejected") expect(outcome.reason).toMatchObject({ rejected: true });
	expect(http.calls).toEqual([]);
	await Promise.allSettled([
		client.createCharge({ ...validCharge, amount: 1.234, currency: "BHD" }),
		client.createAuthorize({ ...validCharge, amount: 1.234, currency: "BHD" }),
		client.captureAuthorize("auth_TS01A0120261234Ab120000001", {
			...validCharge,
			amount: 1.234,
			currency: "BHD",
		}),
		refund(1.234),
	]);
	expect(http.calls.map((call) => (call.body as { amount?: number }).amount)).toEqual([
		1.234, 1.234, 1.234, 1.234,
	]);
});

// ---------------------------------------------------------------------------------------------------
// Read cost controls.
// ---------------------------------------------------------------------------------------------------

it("cost: an ordinary Tap refresh with two distinct-key partial refunds makes no detail GET", async () => {
	const second = { ...sibling, id: "re_review30_second", reference: { idempotent: "review30-2" } };
	const { provider, get, list, detail } = tapPass([owner, second], [owner, second]);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.refundedAmountMinor).toBe(200);
	expect([get, list, detail].map((spy) => spy.mock.calls.length)).toEqual([1, 1, 0]);
	expect(
		order.operations?.filter((op) => op.kind === "refunded").map((op) => op.requestKeyAttribution),
	).toEqual(["observed", "observed"]);
});

it("cost: a found Tap lookup reads the owner's detail once and nothing else", async () => {
	const { provider, get, list, detail } = tapPass([owner, sibling], [owner, sibling]);
	const answer = await provider.findRefund(charge.id, request, ctx);
	expect(answer.status).toBe("found");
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

// ---------------------------------------------------------------------------------------------------
// Moyasar controls: round-29 blocker 2 variants and the two "equivalent" mutations.
// ---------------------------------------------------------------------------------------------------

function voidRecovery(
	fresh: unknown,
	detail: unknown,
	before = m.invoiceFixture("invoice-authorized"),
) {
	const payment = before.payments?.[0];
	if (!payment) throw new Error("fixture lacks a payment");
	const inv = `/v1/invoices/${before.id}`;
	const pay = `/v1/payments/${payment.id}`;
	const http = m.fakeFetch([
		{ method: "GET", path: inv, body: before },
		{ method: "POST", path: `${pay}/void`, error: m.timeoutError() },
		{ method: "GET", path: pay, body: detail },
		{ method: "GET", path: inv, body: fresh },
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	if (!provider.voidPayment) throw new Error("void unavailable");
	return {
		http,
		payment,
		run: () =>
			provider.voidPayment?.(before.id, { idempotencyKey: "review30-void" }, ctx) as Promise<{
				amountMinor: number;
				order?: { capturedAmountMinor: number; voidedAmountMinor?: number };
			}>,
	};
}

it.each([
	"paid",
	"refunded",
	"voided",
])("M-B2 control: a %s invoice still showing the authorization lends no capture to a zero-capture release", async (status) => {
	const before = m.invoiceFixture("invoice-authorized");
	const payment = before.payments?.[0];
	if (!payment) throw new Error("fixture lacks a payment");
	const { run, http } = voidRecovery(
		{ ...before, status },
		{ ...payment, status: "voided", captured: 0 },
	);
	const result = await run().catch((error: unknown) => ({
		amountMinor: -1,
		order: (error as PaymentProviderError).order,
	}));
	expect(http.pending()).toEqual([]);
	expect(result.order?.capturedAmountMinor ?? 0).toBe(0);
});

it("M-B2 control: a voided purchase keeps its capture when the fresh invoice contains the voided copy", async () => {
	const before = m.invoiceFixture("invoice-paid");
	const payment = before.payments?.[0];
	if (!payment) throw new Error("fixture lacks a payment");
	const voided = {
		...payment,
		status: "voided",
		captured: 0,
		voided_at: "2026-12-02T19:43:04.672Z",
	};
	const { run } = voidRecovery({ ...before, status: "voided", payments: [voided] }, voided, before);
	const result = await run();
	expect({
		captured: result.order?.capturedAmountMinor,
		voided: result.order?.voidedAmountMinor,
		amount: result.amountMinor,
	}).toEqual({ captured: payment.amount, voided: payment.amount, amount: payment.amount });
});

it("M2d equivalence: a fresh invoice that drops the payment cannot carry a purchase status into the missing-copy join", async () => {
	const before = m.invoiceFixture("invoice-authorized");
	const payment = before.payments?.[0];
	if (!payment) throw new Error("fixture lacks a payment");
	const release = { ...payment, status: "voided", captured: 0 };
	// A paid fresh invoice with no settled payment fails its own mapping (readInvoice) first: a typed
	// discrepancy carrying the fallback order, which maps the release on its own record.
	const empty = voidRecovery({ ...before, status: "paid", payments: [] }, release);
	const fellBack = await empty.run().then(
		() => undefined,
		(caught: unknown) => caught as PaymentProviderError,
	);
	expect(fellBack?.discrepancy).toBe(true);
	expect(fellBack?.order?.capturedAmountMinor ?? 0).toBe(0);
	// With another settled payment the join holds two settled payments: a typed discrepancy.
	const other = { ...payment, id: "0b1d3c55-9a7e-4f43-8a52-5f6b1d2c3e4f", status: "paid" };
	const two = voidRecovery({ ...before, status: "paid", payments: [other] }, release);
	const error = await two.run().then(
		() => undefined,
		(caught: unknown) => caught,
	);
	expect((error as PaymentProviderError | undefined)?.discrepancy).toBe(true);
});
