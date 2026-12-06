import { describe, expect, it, vi } from "vitest";
import { isIdentityRefusal, PaymentProviderError } from "../../../../src/payments/core/errors";
import type { ProviderContext } from "../../../../src/payments/core/provider";
import type { PaymentRefundLookupRequest } from "../../../../src/payments/core/types";
import { assertSnapshotTotals, snapshotMoney } from "../../../../src/payments/plugins/snapshot";
import {
	fromTapCharge,
	toTapCanonicalEvents,
} from "../../../../src/payments/providers/tap/adapter";
import type { TapOptions } from "../../../../src/payments/providers/tap/provider";
import type { TapEmbeddedRefund, TapRefund } from "../../../../src/payments/providers/tap/types";
import {
	CHARGE_GET,
	chargeFixture,
	checkoutInput,
	fixtureClock,
	logs,
	REFUND_GET,
	REFUND_LIST,
	type RecordedCall,
	refundFixture,
	rejection,
	requestedId,
	routedTap,
	type TapReply,
	type TapRoutes,
	tapAdapter,
	tapError,
	webhookPayload,
	withOwnKey,
	withStatus,
} from "./helpers";

const CHARGE_ID = "chg_TS03A4120261937Bm420212603";
const ctx = logs().ctx;
// A failing GET is tried three times, so one failed refund read is three hits.
const offline = new Error("offline");
const unavailable = withStatus(503, {});
const notFound = withStatus(400, { errors: [{ code: "9997" }] });

const captured = () => chargeFixture("charge-captured-sar");
const refund = () => refundFixture("refund-get-sar");
const page = (refunds: unknown[], has_more = false) => ({ refunds, has_more });
const after = (call: RecordedCall) => (call.body as { starting_after?: string }).starting_after;
const summaryOf = (row: TapRefund, status = row.status) => ({
	id: row.id,
	amount: row.amount,
	currency: row.currency,
	status,
});

function bare() {
	const charge = captured();
	delete charge.refunds;
	return charge;
}

/** A Tap provider over `tapRoutes(spec)` that reads and searches the captured SAR charge. */
function charged(spec: TapRoutes = {}, options: Partial<TapOptions> = {}) {
	const tap = routedTap(spec, options, { now: fixtureClock });
	return {
		...tap,
		read: (context: ProviderContext = ctx) => tap.provider.fetchOrder(CHARGE_ID, context),
		find: (request: PaymentRefundLookupRequest, context: ProviderContext = ctx) =>
			tap.provider.findRefund(CHARGE_ID, request, context),
	};
}

/** The INITIATED charge read showing `first`, then the captured one showing `later`. */
const chargeReads = (first: TapEmbeddedRefund[], later: TapEmbeddedRefund[]) => [
	{ ...captured(), status: "INITIATED", refunds: { refund: first } },
	{ ...captured(), refunds: { refund: later } },
];

function thrown(run: () => unknown): PaymentProviderError {
	try {
		run();
	} catch (error) {
		if (error instanceof PaymentProviderError) return error;
		throw error;
	}
	throw new Error("expected a provider error");
}

async function providerRejection(run: Promise<unknown>): Promise<PaymentProviderError> {
	const error = await rejection(run);
	if (!(error instanceof PaymentProviderError)) throw new Error("expected a provider error");
	return error;
}

describe("fetchOrder", () => {
	it("gives embedded refunds the references and request keys of their listed full objects", async () => {
		const partial = chargeFixture("charge-partially-refunded-sar");
		const [first, second] = partial.refunds?.refund ?? [];
		const tap = charged({
			charge: partial,
			list: page([
				{ ...refund(), id: first?.id ?? "", status: "PENDING" },
				withOwnKey({ ...refund(), id: "re_other", charge_id: "chg_other" }),
			]),
		});
		const state = await tap.read();
		const operation = (id: string | undefined) => state.operations?.find((op) => op.id === id);
		expect(operation(first?.id)).toMatchObject({
			state: "succeeded",
			reference: "gccpay-fx-1-rf-a",
			requestKey: "gccpay-fx-1-rf-a-idem",
		});
		expect(operation(second?.id)).not.toHaveProperty("requestKey");
		expect(operation("re_other")).toBeUndefined();
		expect(state.operations?.find((op) => op.kind === "captured")).toMatchObject({
			id: CHARGE_ID,
			requestKey: "gccpay-fx-1-idem-a",
		});
		expect(state.incomplete).toBeUndefined();
		// Only the refund whose copies disagree on the state is read again; that read fails.
		expect(new Set(tap.calls.slice(2).map((call) => call.path))).toEqual(
			new Set([`/v2/refunds/${first?.id}`]),
		);
	});

	it("reads new list-only refunds on their own, and reads another currency once", async () => {
		const pending = { ...refund(), status: "PENDING" };
		const foreign = { ...pending, id: "re_foreign", charge_id: "chg_other" };
		const log = logs();
		const tap = charged({
			list: page([
				{ ...pending, id: "re_unreadable" },
				{ ...foreign, charge_id: CHARGE_ID },
				{ ...pending, id: "re_kwd", currency: "KWD" },
			]),
			details: { re_unreadable: new TypeError("socket hang up"), re_foreign: foreign },
		});
		const state = await tap.read(log.ctx);
		expect(state.status).toBe("fully_captured");
		expect(state.operations?.filter((operation) => operation.kind === "refunded")).toEqual([]);
		expect(state.incomplete).not.toContain("kept as listed");
		expect(state.incomplete).toContain("re_kwd was left out: currency mismatch");
		expect(state.incomplete).toContain("not confirmed by its own read");
		expect(state.incompleteKind).toBe("gap");
		expect(new Set(tap.ids(REFUND_GET))).toEqual(
			new Set(["re_kwd", "re_unreadable", "re_foreign"]),
		);
		expect(log.warn.length).toBeGreaterThan(0);
	});

	it("pages through every refund list page, so a charge with 26+ unembedded refunds is counted", async () => {
		const rows = (from: number, count: number, more: boolean) =>
			page(
				Array.from({ length: count }, (_, index) =>
					withOwnKey({ ...refund(), id: `re_${from + index}`, amount: 0.1 }),
				),
				more,
			);
		const summarized = captured();
		summarized.refunds = {
			refund: Array.from({ length: 80 }, (_, index) => ({
				id: `re_${index}`,
				amount: 0.1,
				status: "REFUNDED",
				currency: "SAR",
			})),
			summary: { refund_amount: 8, charge_amount: 10.5 },
		};
		const log = logs();
		const state = await charged({
			charge: summarized,
			list: [rows(0, 50, true), rows(50, 30, false), rows(0, 50, true)],
		}).read(log.ctx);
		expect(state.operations?.filter((operation) => operation.kind === "refunded")).toHaveLength(80);
		expect(state.refundedAmountMinor).toBe(800);
		expect(log.warn).toHaveLength(0);
	});
});

describe("Tap object identity", () => {
	it("skips a listed refund with contradictory identity in discovery, and counts it as a gap in a search", async () => {
		const relabelled = {
			...refund(),
			id: "re_relabelled",
			object: "charge",
			reference: { idempotent: "fixture-key" },
		};
		const spec = { list: page([relabelled]) };
		const log = logs();
		const state = await charged(spec).read(log.ctx);
		expect(state.operations?.map((operation) => operation.id)).toEqual([CHARGE_ID]);
		expect(log.warn.join("\n")).toContain("contradicts its ID");
		const lookup = await charged(spec).find({
			amountMinor: 200,
			currency: "SAR",
			idempotencyKey: "fixture-key",
		});
		expect(lookup.status).toBe("inconclusive");
	});
});

describe("refunds need positive identity and mode", () => {
	const keyed = () => ({ ...refund(), reference: { idempotent: "review", merchant: "merchant" } });

	it("requires a refund identity before counting an embedded refund", () => {
		const charge = captured();
		charge.refunds = {
			refund: [{ id: charge.id, amount: 2, currency: "SAR", status: "REFUNDED" }],
		};
		expect(() => fromTapCharge(charge)).toThrow();
	});

	it("withholds an embedded refund whose object contradicts its refund ID", () => {
		const charge = captured();
		charge.refunds = {
			refund: [
				{ id: "re_fixture", object: "charge", amount: 2, currency: "SAR", status: "REFUNDED" },
			],
		};
		const state = fromTapCharge(charge);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.operations?.some((op) => op.id === "re_fixture")).toBe(false);
		expect(state.incomplete).toContain("re_fixture");
	});

	it("does not add a listed refund whose mode contradicts the charge", async () => {
		const state = await charged({
			list: { live_mode: false, refunds: [{ ...keyed(), live_mode: true }] },
		}).read();
		expect(state.refundedAmountMinor).toBe(0);
	});

	it("books a settled listed refund that states the key's mode without another read", async () => {
		const tap = charged({ entries: [summaryOf(keyed())], list: { refunds: [keyed()] } });
		expect((await tap.read()).refundedAmountMinor).toBe(200);
		expect(tap.calls).toHaveLength(2);
	});
});

describe("contradicting embedded entries", () => {
	const embedded = (overrides: Record<string, unknown> = {}) => ({
		...summaryOf(refund()),
		...overrides,
	});

	it.each([
		{ charge_id: "chg_other" },
		{ live_mode: true },
	])("skips or refuses an embedded refund with contradictory identity %o", async (conflict) => {
		const state = await charged({ entries: [{ ...refund(), ...conflict }] })
			.read()
			.catch(() => undefined);
		expect(state?.refundedAmountMinor ?? 0).toBe(0);
	});

	it("does not combine one refund's embedded amount with a contradicting full refund's request key", () => {
		const charge = captured();
		const full = refund();
		charge.refunds = { refund: [{ id: full.id, amount: 3, currency: "SAR", status: "REFUNDED" }] };
		let operations: ReturnType<typeof fromTapCharge>["operations"];
		try {
			operations = fromTapCharge(charge, [full]).operations;
		} catch {
			return;
		}
		expect(operations).not.toContainEqual(
			expect.objectContaining({
				id: full.id,
				amountMinor: 300,
				requestKey: full.reference?.idempotent,
			}),
		);
	});

	describe("an embedded refund is booked only with a consistent parent, mode and amount", () => {
		it("books a contradicting entry once the refund's own read shows it on this charge", async () => {
			const full = refund();
			const state = await charged({
				entries: [embedded({ charge_id: "chg_other" })],
				details: { [full.id]: full },
			}).read();
			expect(state.refundedAmountMinor).toBe(200);
			expect(state.operations).toContainEqual(
				expect.objectContaining({ id: full.id, amountMinor: 200 }),
			);
			expect(state.operations?.find((op) => op.id === full.id)?.requestKey).toBeUndefined();
			expect(state.incompleteKind).toBe("gap");
		});

		it("withholds an entry whose listed copy has another amount until a refund read settles it", async () => {
			const full = refund();
			const read = (answer: TapReply) =>
				charged({
					entries: [embedded({ amount: 3 })],
					list: { refunds: [full] },
					details: { [full.id]: answer },
				}).read();
			const refused = await read(withStatus(400, tapError("9997", "Provided id is invalid")));
			expect(refused.refundedAmountMinor).toBe(0);
			expect(refused.operations?.some((row) => row.id === full.id)).toBe(false);
			const settled = await read(full);
			expect(settled.refundedAmountMinor).toBe(200);
			expect(settled.operations).toContainEqual(
				expect.objectContaining({ id: full.id, amountMinor: 200 }),
			);
			expect(settled.operations?.find((op) => op.id === full.id)?.requestKey).toBeUndefined();
			expect(settled.incompleteKind).toBe("gap");
		});

		it("still lends an agreeing listed copy's keys to the entry", () => {
			const charge = captured();
			const full = refund();
			charge.refunds = { refund: [embedded()] };
			expect(fromTapCharge(charge, [full]).operations).toContainEqual(
				expect.objectContaining({
					id: full.id,
					amountMinor: 200,
					requestKey: full.reference?.idempotent,
				}),
			);
		});

		it("withholds a contradicting entry from a webhook snapshot", () => {
			const payload = {
				...webhookPayload("charge-captured-sar"),
				refunds: { refund: [embedded({ live_mode: true })] },
			};
			expect(toTapCanonicalEvents(payload).map((event) => event.kind)).toEqual(["captured"]);
		});
	});
});

const contradictions = [{ charge_id: "chg_different" }, { currency: "KWD" }];

it.each(
	contradictions,
)("withholds an embedded refund if the list contradicts ownership or currency and its detail is unavailable (%o)", async (contradiction) => {
	const full = refund();
	const state = await charged({
		entries: [summaryOf(full)],
		list: { refunds: [{ ...full, ...contradiction }] },
		details: { [full.id]: notFound },
	})
		.read()
		.catch(() => undefined);
	expect(state?.refundedAmountMinor ?? 0).toBe(0);
});

describe("Tap keeps a refund's verified body and its conflicts by ID", () => {
	it("uses the individual body whichever page shows the stale copy first", async () => {
		const full = refund();
		const stale = { ...full, amount: 3, reference: { idempotent: "stale-list-key" } };
		const cursor = withOwnKey({ ...full, id: "re_cursor", amount: 1 });
		const state = await charged({
			entries: [summaryOf(full)],
			list: [page([stale, cursor], true), page([full])],
			details: { [full.id]: full },
		}).read();
		const booked = state.operations?.filter((row) => row.id === full.id);
		expect(booked).toEqual([expect.objectContaining({ amountMinor: 200 })]);
		expect(booked?.[0]?.requestKey).toBeUndefined();
	});

	it("withholds the entry when the listed copies disagree and the read fails", async () => {
		const full = refund();
		const state = await charged({
			entries: [summaryOf(full)],
			list: { refunds: [full, { ...full, reference: { idempotent: "another" } }] },
			details: { [full.id]: notFound },
		}).read();
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.operations?.some((row) => row.id === full.id)).toBe(false);
	});

	it.each(
		contradictions,
	)("books the entry from a consistent individual read despite the listed %o", async (contradiction) => {
		const full = refund();
		const state = await charged({
			entries: [summaryOf(full)],
			list: { refunds: [{ ...full, ...contradiction }] },
			details: { [full.id]: full },
		}).read();
		expect(state.refundedAmountMinor).toBe(200);
		expect(state.operations?.find((row) => row.id === full.id)?.requestKey).toBeUndefined();
		expect(state.incompleteKind).toBe("gap");
	});
});

it("resolves two conflicting unembedded Tap copies through their available individual GET", async () => {
	const full = refund();
	const state = await charged({
		charge: bare(),
		list: page([full, { ...full, currency: "KWD" }]),
		details: { [full.id]: full },
	}).read();
	expect(state.refundedAmountMinor).toBe(200);
});

describe("a partial Tap refund discovery is reported, not hidden", () => {
	it("marks a snapshot that withholds an embedded refund it could not verify", async () => {
		const full = refund();
		const state = await charged({
			entries: [{ ...full, charge_id: "chg_somewhere_else" }],
			detail: unavailable,
		}).read();
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.incomplete).toContain(`refund ${full.id} withheld`);
	});

	it("marks a snapshot from `fromTapCharge` that names withheld refunds", () => {
		const charge = captured();
		const full = refund();
		charge.refunds = { refund: [full] };
		const state = fromTapCharge(charge, [], { withheldRefundIds: new Set([full.id]) });
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.incomplete).toMatch(/withheld until a consistent read/);
		expect(fromTapCharge(charge).incomplete).toBeUndefined();
	});
});

describe("one contradictory Tap copy never hides a plausible one", () => {
	it("leaves a mixed group out, and says so, when its individual read fails", async () => {
		const full = refund();
		const tap = charged({
			charge: bare(),
			list: page([full, { ...full, object: "charge" }]),
			detail: unavailable,
		});
		const state = await tap.read();
		expect(tap.ids(REFUND_GET)).toContain(full.id);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.incomplete).toContain(`refund ${full.id} was left out`);
	});

	it("reads a lone copy in another currency once, and reports the gap when the read fails", async () => {
		const full = refund();
		const tap = charged({ charge: bare(), list: page([{ ...full, currency: "KWD" }]) });
		const state = await tap.read();
		expect(tap.ids(REFUND_GET)).toEqual([full.id, full.id, full.id]);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.incomplete).toMatch(/currency mismatch/);
	});
});

describe("a foreign embedded refund is an identity problem, not money", () => {
	it("withholds the foreign entry on an uncaptured charge and reports the snapshot incomplete", () => {
		const charge = chargeFixture("charge-initiated-sar");
		const full = refund();
		charge.refunds = { refund: [{ ...full, charge_id: "chg_other" }] };
		const state = fromTapCharge(charge);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.operations?.some((op) => op.kind === "refunded")).toBe(false);
		expect(state.incomplete).toContain(full.id);
	});

	it("still marks an owned refund on an uncaptured charge as a discrepancy", () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.refunds = { refund: [refund()] };
		expect(() => fromTapCharge(charge)).toThrowError(
			expect.objectContaining({ discrepancy: true }),
		);
	});

	it("treats an entry stating the other mode like a foreign one", () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.refunds = { refund: [{ ...refund(), live_mode: true }] };
		expect(fromTapCharge(charge, [], { liveMode: false }).refundedAmountMinor).toBe(0);
	});
});

it("does not raise a money discrepancy for two copies explicitly belonging to another charge", () => {
	const charge = captured();
	const row = { ...refund(), charge_id: "chg_elsewhere" };
	charge.refunds = { refund: [row, row] };
	try {
		expect(fromTapCharge(charge).incomplete).toBeTruthy();
	} catch (error) {
		expect(error).toMatchObject({ discrepancy: false });
	}
});

it("books the confirmed refund despite the embedded copy's wrong currency", async () => {
	const row = refund();
	const state = await charged({
		entries: [{ ...row, currency: "KWD", amount: 1 }],
		rows: [row],
	}).read();
	expect(state.refundedAmountMinor).toBe(200);
	expect(state.incompleteKind).toBe("gap");
	expect(state.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

it("uses available detail to repair a single wrong-currency list row", async () => {
	const row = refund();
	const state = await charged({
		charge: bare(),
		list: page([{ ...row, currency: "KWD" }]),
		details: { [row.id]: row },
	}).read();
	expect([state.refundedAmountMinor, state.incompleteKind]).toEqual([200, "gap"]);
	expect(state.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

describe("refund states compared across reads", () => {
	it("books the final state when the copies disagree only as pending and settled and the read fails", async () => {
		const row = refund();
		const state = await charged({
			entries: [summaryOf(row, "PENDING")],
			rows: [row],
			detail: unavailable,
		}).read();
		expect(state.operations?.find((op) => op.id === row.id)?.state).toBe("succeeded");
		expect(state.refundedAmountMinor).toBeGreaterThan(0);
		expect(state.incomplete).toBeUndefined();
	});

	it("keeps an embedded refund reserved, as a gap, when the copies show opposite final states and the read fails", async () => {
		const row = refund();
		const state = await charged({
			entries: [summaryOf(row, "FAILED")],
			rows: [row],
			detail: unavailable,
		}).read();
		expect(state.operations?.find((op) => op.id === row.id)?.state).toBe("pending");
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.incompleteKind).toBe("gap");
		expect(state.incomplete).toContain("opposite final states");
	});

	it("a copy that says succeeded still counts toward refunds beyond the capture", () => {
		const charge = captured();
		const row = { ...refund(), amount: 11 };
		charge.refunds = { refund: [{ id: row.id, amount: 11, currency: "SAR", status: "PENDING" }] };
		expect(() => fromTapCharge(charge, [row])).toThrow(
			expect.objectContaining({ discrepancy: true, refundIds: [row.id] }),
		);
	});
});

describe("ownership before duplicates", () => {
	it("withholds one foreign copy beside an owned one instead of booking either", () => {
		const charge = captured();
		const row = refund();
		charge.refunds = { refund: [{ ...row }, { ...row, charge_id: "chg_elsewhere" }] };
		const state = fromTapCharge(charge);
		expect(state.operations?.some((op) => op.id === row.id)).toBe(false);
		expect(state.incomplete).toContain(row.id);
	});
});

describe("copies of the same refunds and marked exits", () => {
	const money = (error: PaymentProviderError) =>
		error.evidence.map(({ operation, source }) => ({
			id: operation.id,
			kind: operation.kind,
			amountMinor: operation.amountMinor,
			state: operation.state,
			source,
		}));
	const owned = refund();
	const foreign = { ...owned, charge_id: "chg_foreign" };
	const contested = (order: string) =>
		order === "foreign first" ? [foreign, owned] : [owned, foreign];

	it("an embedded entry missing status fails charge validation before discovery", async () => {
		const { status: _status, ...summary } = refund();
		const tap = charged({
			entries: [summary as unknown as TapEmbeddedRefund],
			list: page([refund()]),
		});
		await expect(tap.read()).rejects.toMatchObject({
			cause: { name: "ProviderValidationError" },
			discrepancy: false,
		});
		expect(tap.calls).toHaveLength(1);
	});

	it("keeps a succeeded listed refund beside an embedded duplicate", async () => {
		const first = refund();
		const other = { ...refund(), id: "re_independent", amount: 11 };
		await expect(
			charged({ entries: [first, first], list: page([first, other]) }).read(),
		).rejects.toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining([first.id, other.id]),
		});
	});

	it.each([
		"foreign first",
		"owned first",
	])("mixed ownership with consistent available detail gives the same complete refund (%s)", async (order) => {
		const tap = charged({ entries: contested(order), rows: [owned] });
		const state = await tap.read();
		expect(state.refundedAmountMinor).toBe(200);
		expect(state.incompleteKind).toBe("gap");
		expect(state.operations?.filter((operation) => operation.kind === "refunded")).toHaveLength(1);
		expect(state.operations?.find((op) => op.id === owned.id)?.requestKey).toBeUndefined();
		expect(tap.hits(`/v2/refunds/${owned.id}`)).toBe(1);
	});

	it("a contested embedded ID without a consistent read stays withheld whichever copy comes first", async () => {
		for (const order of ["foreign first", "owned first"]) {
			const state = await charged({ entries: contested(order), list: page([owned]) }).read();
			expect([state.refundedAmountMinor, state.incomplete]).toEqual([0, expect.any(String)]);
		}
	});

	it("a list-only pair the charge's refund summary covers is still read row by row", async () => {
		const charge = captured();
		charge.refunds = { summary: { refund_amount: 5, charge_amount: 10.5, refunded_count: 2 } };
		const tap = charged({
			charge,
			rows: [refund(), withOwnKey({ ...refund(), id: "re_second", amount: 3 })],
		});
		const state = await tap.read();
		expect([state.refundedAmountMinor, state.incomplete, tap.calls.length]).toEqual([
			500,
			undefined,
			4,
		]);
	});

	it("Tap's excess exit carries the sibling pending refund's money and the listed success", async () => {
		const excess = { ...refund(), id: "re_excess", amount: 11 };
		const pending = { ...refund(), id: "re_pending", amount: 4, status: "PENDING" };
		const error = await providerRejection(
			charged({ charge: bare(), rows: [excess, pending] }).read(),
		);
		expect(error.discrepancy).toBe(true);
		expect([...error.refundIds].sort()).toEqual(["re_excess", "re_pending"]);
		expect(money(error).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
			{
				id: "re_excess",
				kind: "refunded",
				amountMinor: 1100,
				state: "succeeded",
				source: "detail",
			},
			{ id: "re_pending", kind: "refunded", amountMinor: 400, state: "pending", source: "detail" },
		]);
	});

	it("Tap's duplicate exit carries both copies' money and the independent listed success", async () => {
		const first = refund();
		const other = { ...refund(), id: "re_independent", amount: 11 };
		const error = await providerRejection(
			charged({
				entries: [first, first],
				list: page([first, other]),
				details: { [other.id]: other },
			}).read(),
		);
		expect(money(error)).toEqual(
			expect.arrayContaining([
				{ id: first.id, kind: "refunded", amountMinor: 200, state: "succeeded", source: "list" },
				{ id: other.id, kind: "refunded", amountMinor: 1100, state: "succeeded", source: "detail" },
			]),
		);
	});

	it("Tap's uncaptured exit carries an owned embedded success's money, not only its ID", () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.refunds = { refund: [{ ...refund(), id: "re_owned", amount: 9 }] };
		const error = thrown(() => fromTapCharge(charge));
		expect(error.refundIds).toEqual(["re_owned"]);
		expect(money(error)).toEqual([
			{ id: "re_owned", kind: "refunded", amountMinor: 900, state: "succeeded", source: "list" },
		]);
	});
});

describe("Tap: a settled listed row is booked without its own read only when corroborated", () => {
	it("never takes the charge's refund summary as corroboration of a listed row", async () => {
		const covered = captured();
		covered.refunds = { summary: { refund_amount: 0.3, charge_amount: 10.5 } };
		const rows = [
			{ ...refund(), id: "re_TS05A1620261941Fi990212576", amount: 0.1 },
			withOwnKey({ ...refund(), id: "re_TS01A1820261941n2BP0212243", amount: 0.2 }),
		];
		const confirmed = charged({ charge: covered, rows });
		const complete = await confirmed.read();
		expect([complete.refundedAmountMinor, complete.incomplete, confirmed.hits(REFUND_GET)]).toEqual(
			[30, undefined, 2],
		);
		// With the refund reads unavailable, the same summary books nothing: the rows stay a gap.
		const gap = await charged({ charge: covered, rows, detail: unavailable }).read();
		expect([gap.refundedAmountMinor, gap.incompleteKind]).toEqual([0, "gap"]);
		expect(gap.incomplete).toContain(rows[0]?.id);
	});
});

it.each([
	"PENDING",
	"ACCEPTED",
	"FAILED",
	"REJECTED",
	"UNKNOWN",
])("Tap excludes a sibling %s refund from the succeeded total", (status) => {
	const charge = captured();
	const first = refund();
	const sibling = { ...first, id: "re_second", amount: 3, status };
	charge.refunds = { refund: [first, sibling] };
	const state = fromTapCharge(charge, [first, sibling]);
	expect(state.operations?.filter((op) => op.kind === "refunded")).toHaveLength(2);
	expect(state.incomplete).toBeUndefined();
	assertSnapshotTotals({ currency: "SAR" }, state);
	const money = snapshotMoney(state);
	expect([
		state.capturedAmountMinor,
		state.refundedAmountMinor,
		money.listedRefundedMinor,
		money.listedVoidedMinor,
		money.unexplainedRefundedMinor,
		money.unexplainedVoidedMinor,
	]).toEqual([1050, 200, 200, 0, 0, 0]);
	expect(state.voidedAmountMinor ?? 0).toBe(0);
	expect(new Set(state.operations?.map((op) => op.id)).size).toBe(state.operations?.length);
});

it.each([
	"currency",
	"object",
])("an embedded-only refund with a contradictory %s is repairable from its own record", async (field) => {
	const full = refund();
	const tap = charged({
		entries: [{ ...full, [field]: field === "object" ? "charge" : "KWD" }],
		details: { [full.id]: full },
	});
	const result = await tap.read().catch((error: Error) => error);
	expect([tap.hits(`/v2/refunds/${full.id}`), result]).toEqual([
		1,
		expect.objectContaining({ refundedAmountMinor: 200 }),
	]);
});

it("names an owned withheld sibling on every marked exit, but never a foreign-only one", () => {
	const owned = { ...refund(), id: "re_owned_pending", amount: 4, status: "PENDING" };
	const foreign = { ...owned, id: "re_foreign_only", charge_id: "chg_someone_else" };
	const excess = { ...refund(), id: "re_excess", amount: 11 };
	const failed = { ...excess, id: "re_failed_sibling", amount: 3, status: "FAILED" };
	const once = { ...excess, amount: 1 };
	const exits = {
		excess: [captured(), excess],
		duplicate: [captured(), once, once],
		uncaptured: [chargeFixture("charge-initiated-sar"), once],
	} as const;
	for (const [exit, [charge, ...marked]] of Object.entries(exits)) {
		charge.refunds = { refund: [...marked, owned, foreign, failed] };
		const error = thrown(() =>
			fromTapCharge(charge, [], { withheldRefundIds: new Set([owned.id, foreign.id]) }),
		);
		expect(error.discrepancy, exit).toBe(true);
		expect([...error.refundIds].sort(), exit).toEqual([excess.id, failed.id, owned.id].sort());
		// The withheld amount is disputed: named, but it carries no money.
		expect(
			error.evidence.map((entry) => entry.operation.id),
			exit,
		).not.toContain(owned.id);
	}
});

it("keeps a contradictory embedded summary as a named gap when its own read fails", async () => {
	const good = { ...refund(), id: "re_good" };
	const odd = { ...refund(), id: "re_odd_summary", currency: "KWD" };
	const state = await charged({
		entries: [good, odd],
		details: { [odd.id]: withStatus(404, {}) },
	}).read();
	expect(state.refundedAmountMinor).toBe(200);
	expect(state.operations?.map((op) => op.id)).toEqual([CHARGE_ID, good.id]);
	expect(state.incomplete).toContain(odd.id);
});

it("reads a refund whose embedded summary contradicts its listed copy's object, then books it", async () => {
	const full = refund();
	const state = await charged({ entries: [{ ...full, object: "charge" }], rows: [full] }).read();
	expect([state.refundedAmountMinor, state.incompleteKind]).toEqual([200, "gap"]);
	expect(state.operations?.find((op) => op.id === full.id)?.requestKey).toBeUndefined();
});

describe("listed siblings, malformed copies and marked excess", () => {
	const row = (id: string, amount = 2, status = "REFUNDED"): TapRefund => ({
		...refund(),
		id,
		amount,
		status,
	});

	it.each(["duplicate", "excess"])("a listed-only sibling is named on a marked %s", async (why) => {
		const trigger = row("re_trigger", why === "excess" ? 11 : 1);
		const contested = row("re_list_only", 2, "PENDING");
		const error = await providerRejection(
			charged({
				entries: why === "excess" ? [trigger] : [trigger, trigger],
				rows: [contested, { ...contested, amount: 4 }],
				detail: offline,
			}).read(),
		);
		expect(error.discrepancy).toBe(true);
		expect(error.evidence.map((e) => e.operation.id)).not.toContain(contested.id);
		expect(error.refundIds).toContain(contested.id);
	});

	it("an identifiable listed row establishes ownership even if the embedded copy names another parent", async () => {
		const contested = row("re_pending_local", 2, "PENDING");
		const trigger = row("re_excess", 11);
		await expect(
			charged({
				entries: [trigger, { ...contested, charge_id: "chg_elsewhere" }],
				rows: [contested],
				detail: offline,
			}).read(),
		).rejects.toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining([trigger.id, contested.id]),
		});
	});

	it("a duplicate summary with the wrong object does not establish refund money", async () => {
		const real = row("re_twice", 1);
		const error = await providerRejection(
			charged({ entries: [real, { ...real, amount: 9, object: "charge" }], detail: real }).read(),
		);
		expect(error.refundIds).toContain(real.id);
		expect(error.evidence).toContainEqual(
			expect.objectContaining({
				source: "detail",
				operation: expect.objectContaining({ amountMinor: 100 }),
			}),
		);
		expect(error.evidence.map((e) => e.operation.amountMinor)).not.toContain(900);
	});

	it("a second copy with another amount than the listed copy marks the snapshot incomplete", async () => {
		const listed = row("re_resized", 2, "PENDING");
		let heads = 0;
		const tap = charged({
			list: (call: RecordedCall) =>
				after(call)
					? page([row("re_older", 1, "FAILED")])
					: page([heads++ === 0 ? listed : { ...listed, amount: 3 }], true),
			detail: { ...listed, amount: 3 },
		});
		const state = await tap.read();
		expect(tap.hits(REFUND_GET)).toBe(2);
		expect(state.incomplete).toMatch(/re_resized changed between reads/);
		expect(state.incompleteKind).toBe("gap");
		expect(state.operations).toContainEqual(
			expect.objectContaining({ id: listed.id, amountMinor: 300 }),
		);
	});

	it("names a listed-only sibling whose own read failed on a marked excess, with its listed money", async () => {
		const trigger = row("re_excess_only", 11);
		const silent = { ...row("re_mode_unstated", 2, "PENDING"), live_mode: undefined };
		const error = await providerRejection(
			charged({ entries: [trigger], rows: [silent], detail: offline }).read(),
		);
		expect(error.refundIds).toEqual(expect.arrayContaining([trigger.id, silent.id]));
		expect(error.evidence.map((e) => e.operation.id)).not.toContain(silent.id);
	});

	it("never names an ID only another charge's copies claim", async () => {
		const trigger = row("re_excess_foreign", 11);
		const foreign = { ...row("re_other_charge", 2), charge_id: "chg_elsewhere" };
		const error = await providerRejection(
			charged({ entries: [trigger, foreign], rows: [foreign], detail: offline }).read(),
		);
		expect(error.discrepancy).toBe(true);
		expect(error.refundIds).toContain(trigger.id);
		expect(error.refundIds).not.toContain(foreign.id);
	});

	it("conflicting malformed listed copies still raise an excess", async () => {
		await expect(
			charged({ list: page([row("re_bad/id", 2), row("re_bad/id", 11)]) }).read(),
		).rejects.toMatchObject({ discrepancy: true, refundIds: [] });
	});

	it("a malformed ID the charge itself embeds is counted once, from the entry", async () => {
		const bad = row("re_bad/id", 2);
		const state = await charged({ entries: [bad], list: page([bad]) }).read();
		expect(state.refundedAmountMinor).toBe(200);
		expect(state.incomplete).toMatch(/1 embedded refund withheld/);
		expect(state.incomplete).not.toMatch(/listed refund/);
	});

	it("a marked Tap exit on an uncaptured charge carries what an unreadable embedded entry claims", () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.refunds = {
			refund: [{ id: "re_bad/id", amount: 2, currency: "SAR", status: "REFUNDED" }],
		};
		const error = thrown(() => fromTapCharge(charge));
		expect(error).toMatchObject({ discrepancy: true, unexplained: { refundMinor: 200 } });
		// Never also as evidence or a name: the money is counted once.
		expect(error.evidence).toEqual([]);
		expect(error.refundIds).toEqual([]);
	});
});

describe("unnamed and malformed successes", () => {
	const row = (id: string, amount = 2, status = "REFUNDED"): TapRefund => ({
		...refund(),
		id,
		amount,
		status,
		reference: { idempotent: id },
	});

	it.each([
		false,
		true,
	])("marks the snapshot incomplete when the charge refund summary exceeds identified operations (list down: %s)", async (down) => {
		const charge = captured();
		charge.refunds = {
			summary: {
				charge_amount: 10.5,
				refund_amount: 4,
				refunded_count: 2,
				remaing_amount: 6.5,
				remaing_percentage: 61.9,
			},
		};
		let listDown = down;
		const tap = charged({
			charge,
			list: () => (listDown ? offline : page([row("re_one")])),
			detail: row("re_one"),
		});
		const state = await tap.read();
		expect(snapshotMoney(state)).toMatchObject({
			complete: false,
			refundedMinor: down ? 0 : 200,
			listedRefundedMinor: down ? 0 : 200,
			unexplainedRefundedMinor: 0,
		});
		expect(state.incomplete).toMatch(/refund summary reports more refunded/);
		// A summary the identified refunds already reach changes nothing.
		charge.refunds = {
			summary: { charge_amount: 10.5, refund_amount: 2, refunded_count: 1, remaing_amount: 8.5 },
		};
		listDown = false;
		expect((await tap.read()).incomplete).toBeUndefined();
	});

	it.each([
		"failed first",
		"small first",
	])("Tap keeps the largest valid unnamed embedded success (%s)", async (scenario) => {
		const id = "re_invalid/id";
		await expect(
			charged({
				entries: [row(id, 1, scenario === "failed first" ? "FAILED" : "REFUNDED"), row(id, 4)],
			}).read(),
		).rejects.toMatchObject({
			discrepancy: true,
			refundIds: [],
			evidence: [],
			unexplained: { refundMinor: 400 },
		});
	});

	it("malformed embedded and listed copies keep a single attributable successful claim", async () => {
		const id = "re_unreadable/id";
		const state = await charged({
			entries: [row(id, 2, "PENDING")],
			list: page([row(id, 2)]),
		}).read();
		expect(snapshotMoney(state)).toMatchObject({
			complete: false,
			listedRefundedMinor: 0,
			unexplainedRefundedMinor: 200,
		});
	});
});

describe("two-page orders and head rechecks", () => {
	const { id, status, amount, currency } = captured();
	const charge = { id, object: "charge", status, amount, currency, live_mode: false };
	const row = (i: number, state = "REFUNDED") => ({
		object: "refund",
		currency: "SAR",
		live_mode: false,
		id: `re_fixture_${i}`,
		amount: 1,
		status: state,
		charge_id: CHARGE_ID,
		created: String(1796244026000 - i * 1000),
		reference: { idempotent: `rk_${i}` },
	});

	/** `ctx` with the failed rows booked by the engine. */
	function knownFailures(rows: ReadonlyArray<{ id: string; status: string; amount: number }>) {
		return {
			...ctx,
			knownRefunds: new Map(
				rows
					.filter((refund) => refund.status === "FAILED")
					.map((refund) => [
						refund.id,
						{ state: "failed" as const, amountMinor: refund.amount * 100 },
					]),
			),
		};
	}

	it("a stable two-page Tap order completes after a partial key lookup", async () => {
		const rows = Array.from({ length: 51 }, (_, i) =>
			row(i, i === 1 || i === 50 ? "REFUNDED" : "FAILED"),
		);
		const tap = charged({
			charge,
			list: (call: RecordedCall) =>
				after(call) ? page(rows.slice(50)) : page(rows.slice(0, 50), true),
			detail: (call: RecordedCall) => row(Number(requestedId(call).replace("re_fixture_", ""))),
		});
		const known = knownFailures(rows);
		const lookup = await tap.find(
			{ idempotencyKey: "rk_1", amountMinor: 100, currency: "SAR" },
			known,
		);
		expect(lookup).toMatchObject({
			status: "found",
			order: { providerOrderId: CHARGE_ID, refundedAmountMinor: 200 },
		});
		expect(lookup.order?.incomplete).toBeTruthy();
		for (let i = 0; i < 2; i++) {
			const state = await tap.read(known);
			expect(snapshotMoney(state)).toMatchObject({
				complete: true,
				refundedMinor: 200,
				unexplainedRefundedMinor: 0,
				unexplainedVoidedMinor: 0,
			});
			expect(new Set(state.operations?.map((op) => op.id)).size).toBe(52);
		}
		expect(tap.hits(REFUND_LIST)).toBe(9);
	});

	it("books a settled sibling first visible on the head recheck", async () => {
		const rows = Array.from({ length: 51 }, (_, i) => row(i, i === 50 ? "REFUNDED" : "FAILED"));
		const fresh = { ...row(51), created: String(Number(rows[0]?.created) + 1) };
		const seen = await charged({
			charge,
			list: [
				page(rows.slice(0, 50), true),
				page(rows.slice(50)),
				page([fresh, ...rows.slice(0, 49)], true),
			],
			details: { re_fixture_50: row(50), re_fixture_51: fresh },
		}).read(knownFailures(rows));
		expect(seen.incomplete).toBeTruthy();
		expect(seen.refundedAmountMinor).toBe(200);
		expect(seen.operations?.some((op) => op.id === fresh.id)).toBe(true);
	});
});

describe("opposite terminal copies when detail fails", () => {
	const row = (i: number, status = "FAILED", created?: string) => ({
		id: `re_audit_${i}`,
		object: "refund",
		status,
		amount: 1,
		currency: "SAR",
		charge_id: CHARGE_ID,
		...(created === undefined ? {} : { created }),
	});

	it("drops a disputed creation time even when the refund also moves forward", async () => {
		const created = (i: number) => String(1796244026000 - i * 1000);
		const first = Array.from({ length: 50 }, (_, i) =>
			row(i, i === 0 ? "ACCEPTED" : "FAILED", created(i)),
		);
		const moved = row(0, "REFUNDED", String(Number(created(0)) + 1));
		const order = await charged({
			entries: [],
			list: [
				page(first, true),
				page([row(50, "FAILED", created(50))]),
				page([moved, ...first.slice(1)], true),
			],
			detail: moved,
		}).read();
		expect(order.operations?.find((op) => op.id === moved.id)).not.toHaveProperty("createdAt");
	});

	it("reserves a same-amount list-only refund with opposing terminal copies when detail fails", async () => {
		const first = Array.from({ length: 50 }, (_, i) => row(i));
		const order = await charged({
			entries: [],
			list: [
				page(first, true),
				page([row(50)]),
				page([row(0, "REFUNDED"), ...first.slice(1)], true),
			],
			detail: offline,
		}).read();
		expect(order.operations?.some((op) => op.id === row(0).id)).toBe(false);
		expect(order.refundedAmountMinor).toBe(100);
		expect(order.incompleteKind).toBe("gap");
	});

	it("reserves an opposite final detail even when the same ID was previously read as a success", async () => {
		const listed = row(1, "REFUNDED");
		const order = await charged({
			entries: [{ ...listed, status: "PENDING" }],
			rows: [listed],
			detail: { ...listed, status: "FAILED" },
		}).read();
		expect(order.incompleteKind).toBe("gap");
		expect(order.operations).toContainEqual(
			expect.objectContaining({ id: listed.id, state: "pending", amountMinor: 100 }),
		);
	});

	it("reserves an embedded refund whose listed copies show opposite final states", async () => {
		const order = await charged({
			entries: [row(1, "PENDING")],
			list: page([row(1, "REFUNDED"), row(1, "FAILED")]),
			detail: offline,
		}).read();
		expect(order.operations).toContainEqual(
			expect.objectContaining({ id: row(1).id, state: "pending", amountMinor: 100 }),
		);
		expect(order.refundedAmountMinor).toBe(0);
		expect(order.incompleteKind).toBe("gap");
	});
});

const store = { ...captured(), merchant: { id: "review-store" }, refunds: { refund: [] } };
const own = { ...refund(), merchant: { id: "review-store" }, charge_id: store.id, amount: 1 };
const foreignOwn = { ...own, merchant: { id: "other-store" } };
const storeTap = (spec: TapRoutes = {}) =>
	charged({ charge: store, ...spec }, { merchantId: "review-store" });
/** A review-store provider that can read only `own`'s refund, answered with `body`. */
const refundRead = (body: unknown, merchantId?: string) =>
	tapAdapter(
		[{ method: "GET", path: `/v2/refunds/${own.id}`, body }],
		merchantId === undefined ? {} : { merchantId },
	).provider;

it.each([
	["review-store", store.id, true],
	["review-store", "chg_other", false],
	["other-store", store.id, false],
] as const)("checks refund owner %s and charge %s", async (merchant, parent, accepted) => {
	const body = { ...own, charge_id: parent, merchant: { id: merchant } };
	const read = refundRead(body, "review-store").fetchRefund(store.id, own.id, ctx);
	if (accepted) await expect(read).resolves.toMatchObject({ id: own.id, amountMinor: 100 });
	else await expect(read).rejects.toThrow();
});

it("rechecks a known refund when its only listed copy belongs to another charge", async () => {
	const knownRefunds = new Map([[own.id, { amountMinor: 100, state: "succeeded" as const }]]);
	const order = await storeTap({
		list: page([{ ...own, charge_id: "chg_other" }]),
		details: { [own.id]: own },
	}).read({ ...ctx, knownRefunds });
	expect(order.incompleteKind === "gap" || order.refundedAmountMinor === 100).toBe(true);
});

it.each([
	1, 2,
])("preserves an opposed list-only success of SAR %i when its detail is unavailable", async (amount) => {
	const order = await storeTap({
		list: page([
			{ ...own, status: "FAILED" },
			{ ...own, amount, status: "REFUNDED" },
		]),
		detail: offline,
	}).read();
	expect(order.incompleteKind).toBe("gap");
	expect(order.operations?.some((op) => op.id === own.id)).toBe(false);
	expect(order.refundedAmountMinor).toBe(100 * amount);
});

it("blocks duplicate embedded finals and carries the successful copy as evidence", async () => {
	await expect(
		storeTap({
			entries: [
				{ ...own, status: "FAILED" },
				{ ...own, status: "REFUNDED" },
			],
			detail: offline,
		}).read(),
	).rejects.toMatchObject({
		discrepancy: true,
		refundIds: expect.arrayContaining([own.id]),
		evidence: expect.arrayContaining([
			expect.objectContaining({
				operation: expect.objectContaining({ id: own.id, amountMinor: 100, state: "succeeded" }),
			}),
		]),
	});
});

describe("Tap merchant ownership", () => {
	const { merchant: _merchant, ...unstated } = own;
	const unstatedRead = (charge: unknown) =>
		tapAdapter(
			[
				{ method: "GET", path: `/v2/refunds/${own.id}`, body: unstated },
				charge instanceof Error
					? { method: "GET", path: `/v2/charges/${store.id}`, error: charge }
					: { method: "GET", path: `/v2/charges/${store.id}`, body: charge },
			],
			{ merchantId: "review-store" },
		).provider.fetchRefund(store.id, own.id, ctx);

	it("refuses another merchant's refund as an identity refusal (foreign)", async () => {
		const error = await refundRead(foreignOwn, "review-store")
			.fetchRefund(store.id, own.id, ctx)
			.catch((e: unknown) => e);
		expect(isIdentityRefusal(error)).toBe(true);
	});

	it("accepts another merchant's refund when no merchant is configured", async () => {
		await expect(refundRead(foreignOwn).fetchRefund(store.id, own.id, ctx)).resolves.toMatchObject({
			id: own.id,
			amountMinor: 100,
		});
	});

	it("proves a refund that states no merchant through its verified charge", async () => {
		await expect(unstatedRead(store)).resolves.toMatchObject({ id: own.id });
	});

	it("refuses an unstated refund whose charge belongs to another merchant (foreign)", async () => {
		const error = await unstatedRead({ ...store, merchant: { id: "other-store" } }).catch(
			(e: unknown) => e,
		);
		expect(isIdentityRefusal(error)).toBe(true);
	});

	it("reports an unstated refund unreadable when its charge cannot be read", async () => {
		const error = await unstatedRead(offline).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
		expect(isIdentityRefusal(error)).toBe(false);
	});

	it("refuses an order read of another merchant's charge", async () => {
		const error = await storeTap({ charge: { ...store, merchant: { id: "other-store" } } })
			.read()
			.catch((e: unknown) => e);
		expect(isIdentityRefusal(error)).toBe(true);
	});

	it("ignores a listed row of this charge that reports another merchant, with a gap", async () => {
		const order = await storeTap({ rows: [foreignOwn] }).read();
		expect(order.refundedAmountMinor).toBe(0);
		expect(order.operations?.some((op) => op.id === own.id)).toBe(false);
		expect(order.incompleteKind).toBe("gap");
	});

	it("keeps a recovery search inconclusive on a keyed row of another merchant", async () => {
		const lookup = await storeTap({ rows: [foreignOwn] }).find({
			idempotencyKey: String(own.reference?.idempotent),
			amountMinor: 100,
			currency: "SAR",
		});
		expect(lookup.status).toBe("inconclusive");
	});
});

describe("Tap opposite finals", () => {
	it("reserves the claim without keys when the copies disagree on them", async () => {
		const knownRefunds = new Map([[own.id, { state: "pending" as const, amountMinor: 100 }]]);
		const order = await storeTap({
			list: page([
				{ ...own, status: "FAILED" },
				{ ...own, amount: 2, status: "REFUNDED", reference: { idempotent: "another-key" } },
			]),
			detail: offline,
		}).read({ ...ctx, knownRefunds });
		const [booked] = order.operations?.filter((op) => op.id === own.id) ?? [];
		expect(booked).toMatchObject({ amountMinor: 200, state: "pending", disputed: true });
		expect(booked?.requestKey).toBeUndefined();
		expect(order.incompleteKind).toBe("gap");
	});
});

describe("ownership and opposed refunds across pages", () => {
	const row = { ...refund(), charge_id: CHARGE_ID, merchant: { id: "store-A" }, amount: 1 };
	const parent = { ...captured(), merchant: { id: "store-A" } };
	const tap = (spec: TapRoutes) => charged({ charge: parent, ...spec }, { merchantId: "store-A" });

	it.each([
		"store-A",
		"store-B",
	])("applies embedded refund ownership during checkout replay for %s", async (store) => {
		const replay = chargeFixture("charge-idempotent-replay-captured");
		const entries = replay.refunds?.refund ?? [];
		expect(entries.length).toBeGreaterThan(0);
		const body = {
			...replay,
			merchant: parent.merchant,
			refunds: {
				...replay.refunds,
				refund: entries.map((e) => ({ ...e, merchant: { id: store } })),
			},
		};
		const { provider } = tapAdapter([{ method: "POST", path: "/v2/charges", body }], {
			merchantId: "store-A",
		});
		const result = await provider.createCheckout(checkoutInput(), ctx);
		expect(result.order?.operations?.some((op) => op.kind === "refunded")).toBe(
			store === "store-A",
		);
	});

	it.each([
		1, 2,
	])("reserves an embedded failure opposed by a listed SAR %i success after an unavailable detail", async (amount) => {
		const result = await tap({
			entries: [summaryOf(row, "FAILED")],
			list: page([{ ...row, amount }]),
			details: { [row.id]: withStatus(400, tapError("1160", "Refund id not found")) },
		}).read();
		expect(result.incompleteKind).toBe("gap");
		expect(result.operations?.filter((op) => op.id === row.id)).toMatchObject([
			{ amountMinor: amount * 100, state: "pending", disputed: true },
		]);
	});

	it("checks ownership changes on the repeated first list page", async () => {
		const reads = tap({
			entries: [summaryOf(row)],
			list: [page([row], true), page([]), page([{ ...row, merchant: { id: "store-B" } }], true)],
			detail: offline,
		});
		const result = await reads.read();
		expect([result.incompleteKind, reads.hits(REFUND_GET)]).toEqual(["gap", 3]);
	});

	it("removes conflicting request keys from an opposed refund confirmed under a different key", async () => {
		const read = await tap({
			list: page([
				{ ...row, amount: 2, reference: { idempotent: "key-a" } },
				{ ...row, status: "FAILED", reference: { idempotent: "key-b" } },
			]),
			detail: { ...row, status: "FAILED", reference: { idempotent: "key-b" } },
		}).read();
		const booked = read.operations?.find((op) => op.id === row.id);
		expect(booked).toMatchObject({ state: "pending", amountMinor: 200, disputed: true });
		expect(booked?.requestKey).toBeUndefined();
	});
});

/** Reads by a provider for `store` whose refund GETs fail unless `spec.detail` says otherwise. */
const storeReads = (merchant: string, spec: TapRoutes) =>
	charged(
		{ charge: { ...captured(), merchant: { id: merchant } }, detail: offline, ...spec },
		{ merchantId: merchant },
	);

describe("foreign merchants and contradictory listed IDs", () => {
	const receipt = {
		...refund(),
		amount: 1,
		charge_id: CHARGE_ID,
		merchant: { id: "our-store" },
	};
	const tap = (spec: TapRoutes) => storeReads("our-store", spec);

	it.each([
		"REFUNDED",
		"PENDING",
		"FAILED",
	])("withholds an ordinary new %s ID without detail", async (status) => {
		const reads = tap({ rows: [{ ...receipt, status }] });
		const order = await reads.read();
		expect(order.incompleteKind).toBe("gap");
		expect(order.operations?.some((op) => op.id === receipt.id)).toBe(false);
		expect(reads.hits(REFUND_GET)).toBe(3);
	});

	it("rotates listed IDs whose contradictory copies require detail", async () => {
		const rows = Array.from({ length: 26 }, (_, i) => ({
			...receipt,
			id: `re_conflict_${String(i).padStart(2, "0")}`,
			amount: 0.01,
		}));
		const last = rows[25];
		const pages = [
			page(rows, true),
			page([]),
			page(
				rows.map((row) => ({ ...row, amount: 0.02 })),
				true,
			),
		];
		let listed = 0;
		const reads = tap({
			list: () => pages[listed++ % 3],
			detail: (call: RecordedCall) => (requestedId(call) === last?.id ? last : offline),
		});
		for (let pass = 0; pass < 2; pass++) await reads.read();
		expect(reads.ids(REFUND_GET)).toContain(last?.id);
	});

	it("excludes another merchant's malformed listed ID from the refunded total", async () => {
		const order = await tap({
			rows: [{ ...receipt, id: "re_bad id", merchant: { id: "other-store" } }],
		}).read();
		expect(order.refundedAmountMinor).toBe(0);
	});

	it("does not attach the detail's key to a success reported only under another key", async () => {
		const order = await tap({
			rows: [{ ...receipt, reference: { idempotent: "first-request" } }],
			detail: { ...receipt, status: "PENDING", reference: { idempotent: "second-request" } },
		}).read();
		const operation = order.operations?.find((op) => op.id === receipt.id);
		expect(operation?.state === "succeeded" && operation.requestKey === "second-request").toBe(
			false,
		);
	});

	it("retains an embedded ID's disputed amount when the list includes an unrelated merchant copy", async () => {
		const order = await tap({
			entries: [{ ...receipt, status: "FAILED" }],
			rows: [receipt, { ...receipt, merchant: { id: "other-store" }, amount: 3 }],
		}).read();
		expect(order.incompleteKind).toBe("gap");
		expect(order.operations?.filter((op) => op.id === receipt.id)).toMatchObject([
			{ disputed: true, state: "pending", amountMinor: 100 },
		]);
	});

	it.each([
		["REFUNDED", "succeeded"],
		["PENDING", "pending"],
		["FAILED", "failed"],
	] as const)("skips an exact booked %s list-only entry but checks a changed amount", async (status, state) => {
		const reads = tap({ rows: [{ ...receipt, status }] });
		const knownRefunds = new Map([[receipt.id, { state, amountMinor: 100 }]]);
		const known = await reads.read({ ...ctx, knownRefunds });
		expect(reads.hits(REFUND_GET)).toBe(0);
		expect(known.operations?.find((op) => op.id === receipt.id)).toMatchObject({
			state,
			amountMinor: 100,
		});
		knownRefunds.set(receipt.id, { state, amountMinor: 50 });
		const changed = await reads.read({ ...ctx, knownRefunds });
		expect(reads.hits(REFUND_GET)).toBe(3);
		expect(changed.incompleteKind).toBe("gap");
	});

	it("treats numeric and padded decimal merchant IDs as the same owner on the repeated head", async () => {
		const listed = { ...receipt, merchant: { id: 42 } };
		const reads = charged(
			{
				charge: { ...captured(), merchant: { id: "42" }, refunds: { refund: [listed] } },
				list: [
					page([listed], true),
					page([]),
					page([{ ...listed, merchant: { id: " 42 " } }], true),
				],
			},
			{ merchantId: " 42 " },
		);
		const order = await reads.read();
		expect(order.refundedAmountMinor).toBe(100);
		expect(order.incompleteKind).toBeUndefined();
		expect(reads.hits(REFUND_GET)).toBe(0);
	});
});

describe("foreign and currency-contradicting copies", () => {
	const row = { ...refund(), charge_id: CHARGE_ID, merchant: { id: "store" }, amount: 1 };
	const failed = { ...row, status: "FAILED" };
	const tap = (spec: TapRoutes) => storeReads("store", spec);

	it("keeps an opposed claim unexplained when the only embedded copy is foreign", async () => {
		const order = await tap({
			entries: [{ ...failed, merchant: { id: "foreign" } }],
			rows: [row, failed],
		}).read();
		expect(order.operations?.filter((op) => op.kind === "refunded")).toEqual([]);
		expect(snapshotMoney(order).unexplainedRefundedMinor).toBe(100);
	});

	it("keeps a currency-contradicting embedded entry from identifying an opposed claim", async () => {
		const order = await tap({
			entries: [{ ...row, currency: "KWD" }],
			rows: [row, failed],
		}).read();
		expect(order.operations?.filter((op) => op.kind === "refunded")).toEqual([]);
		expect(snapshotMoney(order).unexplainedRefundedMinor).toBe(100);
	});

	it("rotates contested IDs even when the first copy matches the booked amount and state", async () => {
		const rows = Array.from({ length: 26 }, (_, i) => ({
			...row,
			amount: 0.01,
			id: `re_${i.toString().padStart(2, "0")}`,
		}));
		const last = rows[25];
		const pages = [
			page(rows, true),
			page([]),
			page(
				rows.map((r) => ({ ...r, status: "PENDING" })),
				true,
			),
		];
		let listed = 0;
		const reads = tap({
			list: () => pages[listed++ % 3],
			detail: (call: RecordedCall) => (requestedId(call) === last?.id ? last : offline),
		});
		const knownRefunds = new Map(
			rows.map((r) => [r.id, { state: "succeeded" as const, amountMinor: 1 }]),
		);
		for (let pass = 0; pass < 2; pass++) await reads.read({ ...ctx, knownRefunds });
		expect(reads.ids(REFUND_GET)).toContain(last?.id);
	});

	it("withholds a request key when a terminal embedded copy alone supplies the final state", async () => {
		const embedded = { ...summaryOf(row), reference: { idempotent: "original-request" } };
		const pending = { ...row, status: "PENDING", reference: { idempotent: "new-request" } };
		const lookup = await tap({ entries: [embedded], rows: [pending], detail: pending }).find({
			idempotencyKey: "new-request",
			currency: "SAR",
			amountMinor: 100,
		});
		expect(lookup.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
		expect(lookup.status).toBe("inconclusive");
	});
});

describe("keys withheld from final-state disputes", () => {
	const row = {
		...refund(),
		amount: 1,
		charge_id: CHARGE_ID,
		merchant: { id: "store" },
		reference: { idempotent: "listed-request" },
	};
	const summary = { ...summaryOf(row), reference: { idempotent: "embedded-request" } };
	const tap = (spec: TapRoutes) => storeReads("store", spec);

	it("withholds the listed key when only the embedded state is final and the detail read fails", async () => {
		const order = await tap({ entries: [summary], rows: [{ ...row, status: "PENDING" }] }).read();
		const refund = order.operations?.find((op) => op.id === row.id);
		expect(refund?.state).toBe("succeeded");
		expect(refund?.requestKey).toBeUndefined();
	});

	it("withholds the disputed key when the only embedded success opposes the full failure", async () => {
		const failed = { ...row, status: "FAILED" };
		const order = await tap({ entries: [summary], rows: [failed], detail: failed }).read();
		const refund = order.operations?.find((op) => op.id === row.id);
		expect(refund?.disputed).toBe(true);
		expect(refund?.requestKey).toBeUndefined();
	});

	it("checks a repeated page for a keyed row that changed its parent", async () => {
		const second = { ...row, id: "re_second", reference: { idempotent: "other" } };
		const moved = { ...second, charge_id: "chg_other", reference: row.reference };
		const result = await tap({
			list: [page([row, second], true), page([]), page([row, moved], true)],
			detail: (call: RecordedCall) => (requestedId(call) === row.id ? row : offline),
		}).find({ idempotencyKey: row.reference.idempotent, amountMinor: 100, currency: "SAR" });
		expect(result.status).toBe("inconclusive");
	});

	it("rotates known listed IDs whose embedded state disagrees", async () => {
		const rows = Array.from({ length: 26 }, (_, i) => ({
			...row,
			id: `re_${String(i).padStart(2, "0")}`,
			amount: 0.01,
			status: "REFUNDED",
		}));
		const last = rows[25];
		const reads = tap({
			entries: rows.map((r) => ({ ...r, status: "PENDING" })),
			rows,
			detail: (call: RecordedCall) =>
				requestedId(call) === last?.id ? { ...last, status: "FAILED" } : offline,
		});
		const knownRefunds = new Map(
			rows.map((r) => [r.id, { amountMinor: 1, state: "succeeded" as const }]),
		);
		for (let i = 0; i < 3; i++) await reads.read({ ...ctx, knownRefunds });
		expect(reads.ids(REFUND_GET)).toContain(last?.id);
	});

	it("rotates embedded-only contested IDs across passes", async () => {
		const entries = Array.from({ length: 26 }, (_, i) => ({
			...summary,
			id: `re_${String(i).padStart(2, "0")}`,
			amount: 0.01,
			currency: "KWD",
		}));
		const last = entries[25]?.id;
		const reads = tap({
			entries,
			detail: (call: RecordedCall) =>
				requestedId(call) === last ? { ...row, id: last, amount: 0.01 } : offline,
		});
		for (let i = 0; i < 3; i++) await reads.read();
		expect(reads.ids(REFUND_GET)).toContain(last);
	});
});

describe("contested IDs across warm passes", () => {
	const row = {
		...refund(),
		amount: 1,
		charge_id: CHARGE_ID,
		merchant: { id: "store" },
		reference: { idempotent: "request-a" },
	};
	const summary = summaryOf(row);

	it("gives listed, embedded-contested, and omitted-known IDs a read within two warm passes", async () => {
		const all = Array.from({ length: 42 }, (_, i) => `re_review${String(i).padStart(2, "0")}`);
		const reads = storeReads("store", {
			rows: all.filter((_, i) => i % 3 === 0).map((id) => ({ ...row, id, amount: 0.01 })),
			entries: all
				.filter((_, i) => i % 3 === 1)
				.reverse()
				.map((id) => ({ ...summary, id, amount: 0.01, currency: "KWD" })),
		});
		const knownRefunds = new Map(
			all
				.filter((_, i) => i % 3 === 2)
				.map((id) => [id, { amountMinor: 1, state: "pending" as const }]),
		);
		for (let i = 0; i < 2; i++) {
			const before = reads.hits(REFUND_GET);
			await reads.read({ ...ctx, knownRefunds });
			expect(reads.hits(REFUND_GET) - before).toBe(25 * 3);
		}
		expect(new Set(reads.ids(REFUND_GET))).toEqual(new Set(all));
	});

	it("treats a keyless charge summary as neutral when it includes its actual charge_id", async () => {
		const pending = { ...row, status: "PENDING" };
		for (const parent of [{}, { charge_id: CHARGE_ID }]) {
			const result = await storeReads("store", {
				entries: [{ ...summary, ...parent }],
				rows: [pending],
				detail: pending,
			}).find({ idempotencyKey: row.reference.idempotent, currency: "SAR", amountMinor: 100 });
			expect(result).toMatchObject({
				status: "found",
				operation: { state: "succeeded", amountMinor: 100 },
			});
		}
	});
});

describe("native claimants and shared request keys", () => {
	const row = { ...refund(), charge_id: CHARGE_ID, amount: 1 };
	const request = {
		currency: "SAR" as const,
		amountMinor: 100,
		idempotencyKey: String(row.reference?.idempotent),
	};
	const second = { ...row, id: "re_second" };
	const other = { ...second, reference: { idempotent: "other-command" } };

	it("names both native claimants even when the warning after the second detail aborts discovery", async () => {
		const warn = vi.fn().mockImplementationOnce(() => {
			throw new Error("logger offline");
		});
		const result = await charged({
			entries: [row, { ...other, status: "PENDING" }],
			rows: [row, other],
			detail: (call: RecordedCall) => (requestedId(call) === row.id ? row : second),
		}).find(request, { ...ctx, logger: { ...ctx.logger, warn } });
		expect(result.status).toBe("inconclusive");
		if (result.status === "inconclusive") {
			expect(result.reason).toContain(row.id);
			expect(result.reason).toContain(second.id);
		}
	});

	it("strips the shared request key from evidence when excess refunds make mapping throw", async () => {
		const rows = [row, second].map((refund) => ({ ...refund, amount: 7 }));
		const error = await providerRejection(charged({ entries: rows, rows, detail: row }).read());
		expect(error.discrepancy).toBe(true);
		const refunds = error.evidence.map((e) => e.operation);
		expect(refunds.map((op) => op.id).sort()).toEqual([row.id, second.id].sort());
		for (const refund of refunds) expect(refund.requestKey).toBeUndefined();
	});

	it("withholds a key on an ordinary refresh until the unverified sibling that states it is read", async () => {
		let secondRead: TapReply = offline;
		const tap = charged({
			entries: [row],
			rows: [row, { ...second, currency: "KWD" }],
			detail: (call: RecordedCall) => (requestedId(call) === second.id ? secondRead : row),
		});
		const doubted = await tap.read();
		expect(doubted).toMatchObject({ incompleteKind: "gap", refundedAmountMinor: 100 });
		expect(doubted.incomplete).toContain(row.id);
		const kept = doubted.operations?.filter((op) => op.kind === "refunded");
		expect(kept).toEqual([expect.objectContaining({ id: row.id, amountMinor: 100 })]);
		expect(kept?.[0]?.requestKey).toBeUndefined();

		secondRead = other;
		const settled = await tap.read();
		const refunds = settled.operations?.filter((op) => op.kind === "refunded");
		expect(settled.incompleteKind).toBe("gap");
		expect(refunds?.map((op) => op.id).sort()).toEqual([row.id, second.id].sort());
		for (const op of refunds ?? []) expect(op.requestKey).toBeUndefined();
	});
});

describe("unread suspects and foreign rows", () => {
	const row = { ...refund(), charge_id: CHARGE_ID, amount: 1 };
	const sibling = { ...row, id: "re_sibling" };

	it("reads an unread list-only suspect once on ordinary refresh and withholds its key", async () => {
		const tap = charged({
			entries: [row],
			rows: [row, { ...sibling, currency: "KWD" }],
			detail: offline,
		});
		const order = await tap.read();
		expect(order.refundedAmountMinor).toBe(100);
		expect(order.incompleteKind).toBe("gap");
		expect(order.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
		expect(tap.ids(REFUND_GET)).toEqual([sibling.id, sibling.id, sibling.id]);
	});

	it("excludes an explicitly foreign list row from ordinary bookings and exposes the search gap", async () => {
		const tap = charged({
			entries: [row],
			rows: [row, { ...sibling, charge_id: "chg_elsewhere" }],
			detail: (call: RecordedCall) =>
				requestedId(call) === row.id ? row : { ...sibling, reference: { idempotent: "separate" } },
		});
		const order = await tap.read();
		expect(order.refundedAmountMinor).toBe(100);
		expect(order.operations?.filter((op) => op.kind === "refunded").map((op) => op.id)).toEqual([
			row.id,
		]);
		const result = await tap.find({
			idempotencyKey: String(row.reference?.idempotent),
			amountMinor: 100,
			currency: "SAR",
		});
		expect(result).toMatchObject({
			status: "inconclusive",
			reason: expect.stringContaining("another charge"),
		});
		expect(result.order?.refundedAmountMinor).toBe(100);
	});
});

describe("charge entries and repeated pages", () => {
	const row = { ...refund(), charge_id: CHARGE_ID, amount: 1 };
	const request = {
		idempotencyKey: String(row.reference?.idempotent),
		amountMinor: 100,
		currency: "SAR" as const,
	};
	const other = { ...row, id: "re_second", reference: { idempotent: "independent" } };
	const byId = (call: RecordedCall) => (requestedId(call) === row.id ? row : other);

	it("retains a conflicting first charge entry when the charge is read again", async () => {
		const tap = charged({
			charge: chargeReads([{ ...other, reference: row.reference }], []),
			rows: [row, other],
			detail: byId,
		});
		const answer = await tap.find(request);
		expect(tap.hits(CHARGE_GET)).toBe(2);
		expect(answer.status).toBe("inconclusive");
		expect(answer.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
	});

	it("withholds attribution on repeated pages across parent and currency summary shapes", async () => {
		const { charge_id: _parent, ...summary } = other;
		for (const parent of [undefined, CHARGE_ID, "chg_foreign"]) {
			for (const currency of ["KWD", "SAR"]) {
				for (const fails of [false, true]) {
					const entry = {
						...summary,
						...(parent ? { charge_id: parent } : {}),
						currency,
						amount: currency === "KWD" ? 0.1 : 1,
					};
					const answer = await charged({
						entries: [row, entry],
						list: [
							page([row], true),
							page([row, { ...other, charge_id: "chg_foreign", reference: row.reference }]),
						],
						detail: fails ? offline : byId,
					}).find(request);
					expect(answer.status).toBe("inconclusive");
					expect(
						answer.order?.operations?.find((op) => op.id === row.id)?.requestKey,
					).toBeUndefined();
					const ops = answer.order?.operations?.filter((op) => op.kind === "refunded") ?? [];
					expect(new Set(ops.map((op) => op.id)).size).toBe(ops.length);
					expect(ops.every((op) => op.currency === "SAR")).toBe(true);
				}
			}
		}
	});
});

describe("failed sibling reads and typed discrepancies", () => {
	const owner = { ...refund(), charge_id: CHARGE_ID, amount: 1 };

	it("treats a failed sibling read as a scan gap even when the sibling stays booked", async () => {
		const dashboard = { ...owner, id: "re_review_sibling", reference: {} };
		const tap = charged({
			entries: [owner, { ...dashboard, status: "PENDING" }],
			rows: [owner, dashboard],
			detail: (call: RecordedCall) => (requestedId(call) === owner.id ? owner : offline),
		});
		const result = await tap.find({
			idempotencyKey: String(owner.reference?.idempotent),
			currency: "SAR",
			amountMinor: 100,
		});
		expect(tap.ids(REFUND_GET)).toContain(dashboard.id);
		expect(result.order?.operations?.find((op) => op.id === dashboard.id)?.amountMinor).toBe(100);
		expect(result.status).toBe("inconclusive");
	});

	it("keeps native money and drops all key evidence on a typed money discrepancy", async () => {
		const tooLarge = { ...owner, amount: 20.5 };
		const error = await providerRejection(
			charged({ entries: [tooLarge], rows: [tooLarge] }).read(),
		);
		expect(error.discrepancy).toBe(true);
		expect(error.evidence.map((e) => [e.operation.id, e.operation.requestKey])).toEqual([
			[owner.id, undefined],
		]);
	});
});

describe("charge-only refunds disputed across charge reads", () => {
	const owner: TapRefund = {
		...refund(),
		charge_id: CHARGE_ID,
		amount: 1,
		reference: { idempotent: "review30-owner" },
	};
	const sibling = { ...owner, id: "re_review30_sibling", reference: { idempotent: "sibling" } };
	const request = { idempotencyKey: "review30-owner", currency: "SAR" as const, amountMinor: 100 };
	// Unlisted entries placed after `owner`: the search reads them first, newest first.
	const crowd = Array.from({ length: 25 }, (_, index) => ({
		...owner,
		id: `re_TS05A1620261941Fi99022${String(index).padStart(4, "0")}`,
		amount: 0.01,
		reference: { idempotent: `crowd-${index}` },
	}));
	const ownReads: Record<string, TapReply> = {
		fails: offline,
		"answers for another charge": { ...owner, charge_id: "chg_TS03A4120261937Bm420219999" },
		"answers for another refund": sibling,
		"answers in another currency": { ...owner, currency: "KWD" },
		"is denied by the read budget": undefined,
	};
	const orBy = (ownRead: TapReply) => (call: RecordedCall) =>
		requestedId(call) === owner.id ? ownRead : sibling;

	it("books the same copies disputed when their own GET succeeds", async () => {
		const failed = { ...owner, status: "FAILED" };
		const answer = await charged({
			charge: chargeReads([owner, sibling], [failed, sibling]),
			rows: [sibling],
			detail: orBy(failed),
		}).find(request);
		const booked = answer.order?.operations?.find((op) => op.id === owner.id);
		expect(answer.status).toBe("inconclusive");
		expect({
			state: booked?.state,
			disputed: booked?.disputed,
			attribution: booked?.requestKeyAttribution,
		}).toEqual({ state: "pending", disputed: true, attribution: "observed" });
	});

	it.each(
		Object.keys(ownReads).flatMap((doubt) => [
			[doubt, "REFUNDED", "FAILED"],
			[doubt, "FAILED", "REFUNDED"],
		]),
	)("books a charge-only refund disputed across charge reads when its own read %s (%s, then %s)", async (doubt, first, later) => {
		const read = ownReads[doubt];
		const others = read === undefined ? crowd : [];
		const tap = charged({
			charge: chargeReads(
				[{ ...owner, status: first }, sibling, ...others],
				[{ ...owner, status: later }, sibling, ...others],
			),
			rows: [sibling],
			detail: (call: RecordedCall) => {
				const id = requestedId(call);
				if (id === owner.id && read !== undefined) return read;
				return [...crowd, sibling].find((refund) => refund.id === id) ?? owner;
			},
		});
		const answer = await tap.find(request);
		const booked = answer.order?.operations?.find((op) => op.id === owner.id);
		expect(tap.hits(CHARGE_GET)).toBe(2);
		expect(tap.ids(REFUND_GET).includes(owner.id)).toBe(read !== undefined);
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

	it("books a charge-only refund whose two charge reads agree as they show, undisputed", async () => {
		const failed = { ...owner, status: "FAILED" };
		const answer = await charged({
			charge: chargeReads([failed, sibling], [failed, sibling]),
			rows: [sibling],
			detail: orBy(offline),
		}).find(request);
		const booked = answer.order?.operations?.find((op) => op.id === owner.id);
		expect(answer.status).toBe("inconclusive");
		expect({ state: booked?.state, disputed: booked?.disputed ?? false }).toEqual({
			state: "failed",
			disputed: false,
		});
	});

	it("keeps a listed, detail-read refund that one charge read showed settled disputed and inconclusive", async () => {
		const failed = { ...owner, status: "FAILED" };
		const tap = charged({ charge: chargeReads([owner], [failed]), rows: [failed], detail: failed });
		const answer = await tap.find(request);
		const booked = answer.order?.operations?.find((op) => op.id === owner.id);
		expect(tap.hits(CHARGE_GET)).toBe(2);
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
});

describe("opposed refunds and state changes across reads", () => {
	const owner: TapRefund = {
		...refund(),
		charge_id: CHARGE_ID,
		amount: 1,
		reference: { idempotent: "review31-owner" },
	};
	const sibling: TapRefund = {
		...owner,
		id: "re_review31_sibling",
		reference: { idempotent: "review31-sibling" },
	};
	const request = { idempotencyKey: "review31-owner", currency: "SAR" as const, amountMinor: 100 };

	/** A search across two charge reads; `owner`'s own GET answers `ownRead`. */
	async function twoReads(
		first: TapRefund[],
		later: TapRefund[],
		rows: TapRefund[],
		ownRead: TapReply = offline,
	) {
		const tap = charged({
			charge: chargeReads(first, later),
			rows,
			detail: (call: RecordedCall) => {
				const id = requestedId(call);
				if (id === owner.id) return ownRead;
				return [...rows, ...later, ...first].find((refund) => refund.id === id) ?? offline;
			},
		});
		const answer = await tap.find(request);
		expect(tap.hits(CHARGE_GET)).toBe(2);
		return { answer, booked: answer.order?.operations?.find((op) => op.id === owner.id) };
	}

	it.each([
		["fails", offline],
		["answers FAILED", { ...owner, status: "FAILED" }],
	])("reserves a refund another branch marked opposed at the largest success any charge read showed when its own read %s", async (_, ownRead) => {
		const { answer, booked } = await twoReads(
			[{ ...owner, amount: 3 }],
			[{ ...owner, status: "FAILED" }],
			[owner],
			ownRead,
		);
		expect(answer.status).toBe("inconclusive");
		expect({
			state: booked?.state,
			disputed: booked?.disputed,
			amountMinor: booked?.amountMinor,
		}).toEqual({ state: "pending", disputed: true, amountMinor: 300 });
	});

	it("ignores a first-read copy that is not credible (another currency) when raising the claim", async () => {
		const { booked } = await twoReads(
			[{ ...owner, amount: 9, currency: "KWD" }, sibling],
			[{ ...owner, status: "FAILED" }, sibling],
			[owner, sibling],
		);
		expect({ amount: booked?.amountMinor, disputed: booked?.disputed }).toEqual({
			amount: 100,
			disputed: true,
		});
	});

	it.each([
		["PENDING", "REFUNDED", "succeeded"],
		["PENDING", "FAILED", "failed"],
		["IN_PROGRESS", "REFUNDED", "succeeded"],
		["ACCEPTED", "DECLINED", "failed"],
	] as const)("a charge-only refund that moved %s -> %s across charge reads books %s, undisputed", async (before, after, state) => {
		const { booked, answer } = await twoReads(
			[{ ...owner, status: before }, sibling],
			[{ ...owner, status: after }, sibling],
			[sibling],
		);
		expect({ state: booked?.state, disputed: booked?.disputed ?? false }).toEqual({
			state,
			disputed: false,
		});
		expect(answer.order?.incomplete ?? "").not.toContain("opposite final states");
	});

	it("a listed refund that moved PENDING -> REFUNDED within one lookup is found, settled and undisputed", async () => {
		const { booked, answer } = await twoReads(
			[{ ...owner, status: "PENDING" }],
			[owner],
			[owner],
			owner,
		);
		expect(answer.status).toBe("found");
		expect({ state: booked?.state, disputed: booked?.disputed ?? false }).toEqual({
			state: "succeeded",
			disputed: false,
		});
	});

	it("an ordinary refresh whose charge lags the list (PENDING entry, REFUNDED row) holds nothing", async () => {
		const tap = charged({
			entries: [{ ...owner, status: "PENDING" }, sibling],
			rows: [owner, sibling],
			detail: owner,
		});
		const order = await tap.read();
		const booked = order.operations?.find((op) => op.id === owner.id);
		expect(tap.ids(REFUND_GET)).toEqual([owner.id]);
		expect({ state: booked?.state, disputed: booked?.disputed ?? false }).toEqual({
			state: "succeeded",
			disputed: false,
		});
		expect(order.refundedAmountMinor).toBe(200);
		expect(order.incomplete).toBeUndefined();
	});

	it("the pass that holds an unshown opposed claim is a gap; a later clean read books the refund once", async () => {
		const held = await twoReads(
			[owner, sibling],
			[sibling],
			[{ ...owner, status: "FAILED" }, sibling],
		);
		expect(held.answer.order?.incompleteKind).toBe("gap");
		expect(held.answer.order?.incomplete).toContain("the charge read last does not show it");
		expect(held.answer.order?.refundedAmountMinor).toBe(200);
		const clean = charged({ entries: [owner, sibling], rows: [owner, sibling] });
		const order = await clean.read();
		expect(clean.hits(REFUND_GET)).toBe(0);
		expect(order.incomplete).toBeUndefined();
		expect(order.refundedAmountMinor).toBe(200);
		expect(order.operations?.filter((op) => op.id === owner.id)).toHaveLength(1);
	});

	it("a Tap refresh, a refund read and a disputed booking never carry a confirmed key", async () => {
		const tap = charged({ entries: [owner, sibling], rows: [owner, sibling], detail: owner });
		const order = await tap.read();
		expect(order.operations?.find((op) => op.id === owner.id)?.requestKeyAttribution).toBe(
			"observed",
		);
		expect((await tap.provider.fetchRefund(CHARGE_ID, owner.id, ctx)).requestKeyAttribution).toBe(
			"observed",
		);
		const { booked } = await twoReads([owner], [{ ...owner, status: "FAILED" }], [owner]);
		expect(booked?.disputed).toBe(true);
		expect(booked?.requestKeyAttribution).not.toBe("confirmed");
	});

	it("an ordinary refresh with three distinct-key partial refunds (one pending) makes no refund GET", async () => {
		const copies = [
			owner,
			{ ...sibling, id: "re_review31_second", reference: { idempotent: "second" } },
			{
				...sibling,
				id: "re_review31_pending",
				status: "PENDING",
				reference: { idempotent: "third" },
			},
		];
		const tap = charged({ entries: copies, rows: copies });
		const order = await tap.read();
		expect([tap.hits(CHARGE_GET), tap.hits(REFUND_LIST), tap.hits(REFUND_GET)]).toEqual([1, 1, 0]);
		expect(order.refundedAmountMinor).toBe(200);
		expect(order.incomplete).toBeUndefined();
		expect(
			order.operations
				?.filter((op) => op.kind === "refunded")
				.map((op) => op.requestKeyAttribution),
		).toEqual(["observed", "observed", "observed"]);
	});
});
