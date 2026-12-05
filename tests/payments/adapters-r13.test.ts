/**
 * Review round 13 adapter regressions (ported from the reviewer's round13-adapter-review suite).
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentOrderState } from "../../src/payments/core/types";
import {
	countedMoney,
	passVerdict,
	verdictCovers,
	verdictHoldsUnexplained,
} from "../../src/payments/plugins/discrepancy";
import { readLedger } from "../../src/payments/plugins/ledger";
import { assertSnapshotTotals } from "../../src/payments/plugins/snapshot";
import { scrubDiagnosticText } from "../../src/payments/providers/http";
import {
	fromMoyasarInvoice,
	moyasarOperationCreatedAt,
} from "../../src/payments/providers/moyasar/adapter";
import {
	fromTapCharge,
	fromTapRefund,
	tapCreatedAt,
} from "../../src/payments/providers/tap/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapRefund } from "../../src/payments/providers/tap/types";
import { makeInstance } from "./_harness";
import { tapApi } from "./_tap-api";
import { invoiceFixture } from "./providers/moyasar/helpers";
import {
	chargeFixture,
	checkoutInput,
	fakeFetch,
	fixtureClock,
	logs,
	noSleep,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
} from "./providers/tap/helpers";

/** The value, or a thrown error naming what was missing from a fixture. */
function must<T>(value: T | null | undefined, what: string): T {
	if (value === null || value === undefined) throw new Error(`missing ${what}`);
	return value;
}
const charge = () => chargeFixture("charge-captured-sar");
function row(id: string, amount = 2, status = "REFUNDED"): TapRefund {
	return { ...refundFixture("refund-get-sar"), id, amount, status };
}
function tap() {
	return createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: fakeFetch([]).fetch });
}
/**
 * Whether a read clears a block's hold of `heldMinor` refunded money, raised at `raisedAt` by an
 * earlier read that reported it without listing it: the engine's rule (`unexplainedShortfall`,
 * round 13, finding C), applied only to a complete read, as the clearing pass does.
 */
function clearsHold(state: PaymentOrderState, heldMinor: number, raisedAt: string): boolean {
	if (state.incomplete !== undefined) return false;
	const held = { refunds: { requiredMinor: heldMinor, unexplainedMinor: heldMinor, raisedAt } };
	const verdict = passVerdict(
		{ reason: "held", observedAt: raisedAt, generation: "g", unexplained: held },
		{ details: new Map(), snapshot: state, readsRefunds: true },
	);
	// Round 14 (decision 2): a hold is never covered by a read, only lifted by an operator.
	return verdictCovers(verdict) && !verdictHoldsUnexplained(verdict);
}

/**
 * Review round 13, blocker 1 (b): one read that shows a younger refund while an older one is still
 * invisible cannot be detected from that read alone. Round 14 (decision 2) decides it for the engine:
 * no read clears an unexplained-money hold on its own, so the younger refund never explains the
 * older one; the operator lifts the hold after checking the provider. The adapter still reports each
 * refund's creation time (`createdAt`, informational) and does not mark every snapshot incomplete.
 */
it.each([
	"embedded",
	"list",
	"both",
])("a younger refund visible in %s cannot explain an older invisible SAR 2", async (where) => {
	const provider = tap();
	const c = charge();
	const [first, second] = must(
		chargeFixture("charge-partially-refunded-sar").refunds?.refund,
		"embedded refunds",
	);
	const older = must(first, "older refund");
	const younger = must(second, "younger refund");
	expect(Number(older.created)).toBeLessThan(Number(younger.created));
	const later = { ...row(younger.id), ...younger, currency: c.currency };
	c.refunds = { refund: where === "list" ? [] : [later] };
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: where === "embedded" ? [] : [later],
		has_more: false,
	});
	// Changed in the F11-1 fix (live round 11): a settled row only the list shows is booked from its
	// own read.
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({ ...later });
	const state = await provider.fetchOrder(c.id, logs().ctx);
	expect(state.operations?.map((o) => o.id)).toContain(later.id);
	expect(state.operations?.map((o) => o.id)).not.toContain(older.id);
	assertSnapshotTotals({ currency: "SAR" }, state);
	// The hold rose when the older refund was reported, before the younger one existed.
	const raisedAt = new Date(
		Math.floor((Number(older.created) + Number(younger.created)) / 2),
	).toISOString();
	expect(state.operations?.find((o) => o.id === later.id)?.createdAt).toBe(
		new Date(Number(younger.created)).toISOString(),
	);
	// Round 14 (decision 2): the read's count is recorded for the operator (the younger refund's 200),
	// and no read clears the hold on its own, whenever it rose.
	expect(countedMoney(state.operations ?? [], "refunds")).toBe(200);
	expect(clearsHold(state, 200, raisedAt)).toBe(false);
	const afterBoth = new Date(Number(younger.created) + 1).toISOString();
	expect(clearsHold(state, 200, afterBoth)).toBe(false);
});

it("an insertion ahead of an exclusive cursor alone preserves the earlier prefix", async () => {
	const provider = tap();
	const c = charge();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	const refunds = [row("re_previous_head"), row("re_oldest")];
	const list = vi.spyOn(provider.client, "listRefunds").mockImplementation(async (args) => {
		if (!args.starting_after) {
			const first = must(refunds[0], "first refund");
			refunds.unshift(row("re_new_head"));
			return { refunds: [first], has_more: true };
		}
		return {
			refunds: refunds.slice(refunds.findIndex((r) => r.id === args.starting_after) + 1),
			has_more: false,
		};
	});
	// Changed in the F11-1 fix (live round 11): settled rows the charge does not embed are booked from
	// their own reads.
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => row(String(id)));
	const state = await provider.fetchOrder(c.id, logs().ctx);
	// Rewritten in round 15 (engine finding 5): after a list read over several pages, the first page
	// is read once more and the refund it shows above the earlier head is kept (it is real money,
	// never discarded); the list changed while it was read, so the snapshot is still a gap.
	expect(list).toHaveBeenCalledTimes(3);
	expect(
		state.operations
			?.filter((o) => o.kind === "refunded")
			.map((o) => o.id)
			.sort(),
	).toEqual(["re_new_head", "re_oldest", "re_previous_head"]);
	expect(state.incomplete).toMatch(/changed while its pages were read/);
	expect(state.incompleteKind).toBe("gap");
	assertSnapshotTotals({ currency: "SAR" }, state);
});

it("a later detail settlement cannot clear spending for a refund created after page one", async () => {
	const c = charge();
	const provider = tap();
	const pending = row("re_in_flight", 2, "PENDING");
	const old = row("re_old_failed", 1, "FAILED");
	const newRefund = row("re_created_between_pages");
	const filler = Array.from({ length: 49 }, (_, i) => row(`re_failed_${i}`, 1, "FAILED"));
	const history = [pending, ...filler, old];
	c.refunds = { refund: [...filler, old] };
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockImplementation(async (args) => {
		if (!args.starting_after)
			return { refunds: history.slice(0, 50).map((r) => ({ ...r })), has_more: true };
		expect(args.starting_after).toBe(filler.at(-1)?.id);
		history.unshift(newRefund);
		pending.status = "REFUNDED";
		return {
			refunds: history.slice(history.findIndex((r) => r.id === args.starting_after) + 1),
			has_more: false,
		};
	});
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockImplementation(async (id) => (id === pending.id ? { ...pending } : { ...newRefund }));
	const state = await provider.fetchOrder(c.id, logs().ctx);
	// Rewritten in round 15 (engine findings 5 and 8): the pending row is not read on its own; the
	// first page's second read shows it settled (a forward state change, a fresher copy) and shows
	// the refund created between the pages above the earlier head, which is kept. The list changed
	// while it was read, so the snapshot is a gap and clears nothing.
	// Changed in the F11-1 fix (live round 11): both settled rows are absent from the charge, so each
	// is now booked from its own read (two detail reads); the outcome is the same.
	expect(detail).toHaveBeenCalledTimes(2);
	expect(state.operations).toContainEqual(
		expect.objectContaining({ id: pending.id, state: "succeeded" }),
	);
	expect(state.operations).toContainEqual(
		expect.objectContaining({ id: newRefund.id, state: "succeeded", amountMinor: 200 }),
	);
	expect(state.incomplete).toMatch(/changed while its pages were read/);
	expect(state.incompleteKind).toBe("gap");
	expect(clearsHold(state, 200, new Date(0).toISOString())).toBe(false);
});

it.each(["duplicate", "excess"])("a listed-only sibling is named on a marked %s", async (why) => {
	const c = charge();
	const trigger = row("re_trigger", why === "excess" ? 11 : 1);
	c.refunds = { refund: why === "excess" ? [trigger] : [trigger, trigger] };
	const contested = row("re_list_only", 2, "PENDING");
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [contested, { ...contested, amount: 4 }],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("unavailable"));
	const error = await provider.fetchOrder(c.id, logs().ctx).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	const marked = error as PaymentProviderError;
	expect(marked.discrepancy).toBe(true);
	expect(marked.evidence.map((e) => e.operation.id)).not.toContain(contested.id);
	expect(marked.refundIds).toContain(contested.id);
});

it("an identifiable listed row establishes ownership even if the embedded copy names another parent", async () => {
	const c = charge();
	const contested = row("re_pending_local", 2, "PENDING");
	const trigger = row("re_excess", 11);
	c.refunds = { refund: [trigger, { ...contested, charge_id: "chg_elsewhere" }] };
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [contested],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("unavailable"));
	await expect(provider.fetchOrder(c.id, logs().ctx)).rejects.toMatchObject({
		discrepancy: true,
		refundIds: expect.arrayContaining([trigger.id, contested.id]),
	});
});

it.each([2, 11])("a listed-only malformed refund still accounts for SAR %i", async (amount) => {
	const c = charge();
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [row("re_invalid/value", amount)],
		has_more: false,
	});
	const result = provider.fetchOrder(c.id, logs().ctx);
	if (amount > Number(c.amount)) {
		await expect(result).rejects.toMatchObject({ discrepancy: true, refundIds: [] });
	} else {
		const state = await result;
		expect(state.incomplete).toBeTruthy();
		expect(state.refundedAmountMinor).toBe(200);
	}
});

it("a paid purchase followed by its recorded void cannot omit its capture on a complete snapshot", () => {
	const invoice = invoiceFixture("invoice-voided");
	const payment = must(invoice.payments?.[0], "payment");
	const before = fromMoyasarInvoice({
		...invoice,
		status: "paid",
		payments: [{ ...payment, status: "paid", voided_at: null }],
	});
	const after = fromMoyasarInvoice(invoice);
	expect(before.operations).toContainEqual(
		expect.objectContaining({ kind: "captured", id: payment.id, amountMinor: 1500 }),
	);
	expect(after.operations).toContainEqual(
		expect.objectContaining({ kind: "voided", id: `${payment.id}:void` }),
	);
	expect(
		Boolean(after.incomplete) ||
			after.operations?.some((o) => o.kind === "captured" && o.id === payment.id),
	).toBe(true);
});

it("a PENDING mada card token has the documented 3DS payment page", () => {
	const c = chargeFixture("charge-initiated-sar");
	c.status = "PENDING";
	c.source = { object: "token", id: "tok_sample", payment_method: "MADA" };
	expect(fromTapCharge(c, [], { now: fixtureClock }).checkoutUrl).toBe(c.transaction?.url);
});

it("a successful Tap refund reply needs a usable native operation ID", async () => {
	const c = charge();
	const r = row("re_invalid/value");
	const network = fakeFetch([{ method: "POST", path: "/v2/refunds", body: r }]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: network.fetch,
	});
	const result = provider.refund(
		c.id,
		{
			idempotencyKey: must(r.reference?.idempotent, "idempotency key"),
			totalAmount: { currency: "SAR", amount: "2.00" },
		},
		logs().ctx,
	);
	await expect(result).rejects.toBeInstanceOf(Error);
});

it.each([
	"passphrase",
	"pin",
	"cvv2",
])("a free-text diagnostic redacts the same %s field as structured data", (label) => {
	const c = chargeFixture("charge-failed");
	c.response = { code: "401", message: `${label}=fixtureMarker` };
	expect(fromTapCharge(c).failureReason).not.toContain("fixtureMarker");
});

it("admin reconcile retains the block or reserves the listed-only pending sibling", async () => {
	const api = tapApi();
	const app = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Order",
				customer: { email: "order@example.test", name: "Buyer" },
			}),
		},
	});
	expect(
		(
			await app.http("POST", "/gcc-payments/checkout", {
				headers: app.user,
				body: { provider: "tap", orderReferenceId: "r13-sibling" },
			})
		).status,
	).toBe(200);
	const reconcile = () =>
		app.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/reconcile`, {
			headers: app.adminHeaders,
			body: {},
		});
	const ledger = () => readLedger(String(app.orderRow().appliedOperations));
	api.show("charge-captured-sar");
	expect((await reconcile()).status).toBe(200);
	const trigger = api.refundOnProvider(11);
	const pending = api.refundOnProvider(4);
	pending.status = "PENDING";
	const id = String(pending.id);
	api.patch((body) => {
		const summaries = body.refunds as { refund: Array<{ id: string }> };
		summaries.refund = summaries.refund.filter((r) => r.id !== id);
	});
	const list = vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({
		has_more: false,
		refunds: [row(id, 3, "PENDING"), row(id, 4, "PENDING")],
	});
	const detail = vi
		.spyOn(api.provider.client, "retrieveRefund")
		.mockRejectedValue(new Error("unavailable"));
	expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
	expect(ledger().discrepancy?.refundIds).toContain(trigger.id);
	detail.mockRestore();
	trigger.status = "FAILED";
	api.show("charge-captured-sar");
	api.patch((body) => {
		delete body.refunds;
	});
	list.mockResolvedValue({ refunds: [], has_more: false });
	expect((await reconcile()).status).toBe(200);
	expect(await api.provider.fetchRefund(api.lastId(), id, logs().ctx)).toMatchObject({
		state: "pending",
		amountMinor: 400,
	});
	const after = ledger();
	const entry = after.entries[`tap:refunded:${id}`];
	expect(
		Boolean(after.discrepancy) || (entry?.kind === "refunded" && entry.open?.amountMinor === 400),
	).toBe(true);
});

it("the public provider code uses the same JWT scrubbing as its body", async () => {
	const code = "eyJmaXh0dXJlIjoxfQ.eyJmaXh0dXJlIjoyfQ.fixture";
	const network = fakeFetch([
		{
			method: "GET",
			path: "/v2/charges/chg_sample",
			status: 400,
			body: { errors: [{ code, description: "Invalid" }] },
		},
	]);
	const client = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: network.fetch,
	}).client;
	const error = await client.retrieveCharge("chg_sample").catch((e: unknown) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect(JSON.stringify((error as PaymentProviderError).body)).not.toContain(code);
	expect((error as PaymentProviderError).providerCode).not.toBe(code);
});

const fixtures = "tests/fixtures/tap";
const files = readdirSync(fixtures, { recursive: true, encoding: "utf8" }).filter((name) =>
	name.endsWith(".json"),
);
const deliveries = files
	.map((name) => ({ name, envelope: JSON.parse(readFileSync(join(fixtures, name), "utf8")) }))
	.filter(
		({ envelope }) => envelope.rawBody !== undefined || envelope.headers?.hashstring !== undefined,
	);
it("counts every Tap API and delivery fixture", () =>
	expect([files.length, deliveries.length]).toEqual([30, 8]));
it.each(deliveries)("independently signs $name", ({ envelope }) => {
	const body = JSON.parse(envelope.rawBody);
	const precision = new Intl.NumberFormat("en", {
		style: "currency",
		currency: body.currency,
	}).resolvedOptions().maximumFractionDigits;
	const signed = [
		["id", body.id],
		["amount", Number(body.amount).toFixed(precision)],
		["currency", body.currency],
		["gateway_reference", body.reference?.gateway ?? ""],
		["payment_reference", body.reference?.payment ?? ""],
		["status", body.status],
		["created", body.object === "refund" ? body.created : body.transaction.created],
	]
		.map(([key, value]) => `x_${key}${value}`)
		.join("");
	expect(createHmac("sha256", TAP_FIXTURE_SECRET_KEY).update(signed).digest("hex")).toBe(
		envelope.headers.hashstring,
	);
});

it("an unreadable refund ID is neither sent as a cursor nor named on a repeated page", async () => {
	const c = charge();
	const provider = tap();
	const marker = "re_private/fixture";
	const bad = row(marker);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockResolvedValue({ refunds: [bad], has_more: true });
	const log = logs();
	const state = await provider.fetchOrder(c.id, log.ctx);
	expect(state.incomplete).toBeTruthy();
	expect.soft(JSON.stringify(log.warn)).not.toContain(marker);
	expect.soft(state.incomplete).not.toContain(marker);
	expect(list.mock.calls.some(([request]) => request.starting_after === marker)).toBe(false);
});

it("a duplicate summary with the wrong object does not establish refund money", async () => {
	const c = charge();
	const real = row("re_twice", 1);
	c.refunds = { refund: [real, { ...real, amount: 9, object: "charge" }] };
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(real);
	const error = await provider.fetchOrder(c.id, logs().ctx).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	const marked = error as PaymentProviderError;
	expect(marked.refundIds).toContain(real.id);
	expect(marked.evidence).toContainEqual(
		expect.objectContaining({
			source: "detail",
			operation: expect.objectContaining({ amountMinor: 100 }),
		}),
	);
	expect(marked.evidence.map((e) => e.operation.amountMinor)).not.toContain(900);
});

it("Tap's lookup stays within its 25 single-refund read budget, including confirmation", async () => {
	const provider = tap();
	const c = charge();
	const key = "r13_lookup";
	const refunds = Array.from({ length: 25 }, (_, i) => ({
		...row(`re_${i}`, 0.1),
		reference: { idempotent: i === 0 ? key : `other_${i}` },
	}));
	c.refunds = { refund: refunds };
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
		must(
			refunds.find((r) => r.id === id),
			id,
		),
	);
	const found = await provider.findRefund(
		c.id,
		{ idempotencyKey: key, currency: "SAR", amountMinor: 10 },
		logs().ctx,
	);
	expect(found.status).toBe("found");
	expect(detail.mock.calls.length).toBeLessThanOrEqual(25);
});

// ---------------------------------------------------------------------------------------------
// Fixer additions: controls and edges around the round-13 changes
// ---------------------------------------------------------------------------------------------

// Rewritten in round 15 (engine finding 8), and again in round 19 (adapter important 3, residual r3):
// a new list-only pending row reserves nothing on the list's word. It is read on its own once, and
// booked pending from that read; the snapshot is complete.
it("a new list-only pending row is booked from its own read, and the snapshot is complete", async () => {
	const c = charge();
	const provider = tap();
	const pending = row("re_still_pending", 2, "PENDING");
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [pending],
		has_more: false,
	});
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({ ...pending });
	const state = await provider.fetchOrder(c.id, logs().ctx);
	expect(detail).toHaveBeenCalledTimes(1);
	expect(state.incomplete).toBeUndefined();
	expect(state.operations).toContainEqual(
		expect.objectContaining({ id: pending.id, state: "pending", amountMinor: 200 }),
	);
});

// Rewritten in round 15 (engine findings 5 and 8): pending rows are no longer read on their own, so
// the other amount now comes from the first page's second read. Another amount is not a forward state
// change: the copies are contested, the refund's own read settles them, and the snapshot is a gap.
it("a second copy with another amount than the listed copy marks the snapshot incomplete", async () => {
	const c = charge();
	const provider = tap();
	const listed = row("re_resized", 2, "PENDING");
	const older = row("re_older", 1, "FAILED");
	let firstPages = 0;
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockImplementation(async (args) => {
		if (args.starting_after) return { refunds: [older], has_more: false };
		firstPages += 1;
		return { refunds: [firstPages === 1 ? listed : { ...listed, amount: 3 }], has_more: true };
	});
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockResolvedValue({ ...listed, amount: 3 });
	const state = await provider.fetchOrder(c.id, logs().ctx);
	// Round 19 (residual r3): the older list-only failure is read on its own too (the mocked detail
	// answers for another refund, so it is left out); the contested pending row gets its one read.
	expect(detail).toHaveBeenCalledTimes(2);
	expect(state.incomplete).toMatch(/re_resized changed between reads/);
	expect(state.incompleteKind).toBe("gap");
	expect(state.operations).toContainEqual(
		expect.objectContaining({ id: listed.id, amountMinor: 300 }),
	);
});

// Round 14 (decision 3): a listed row naming this charge is the charge's refund whatever mode it
// states, so it is named on the marked exit. Round 19 (adapter important 3): a new list-only pending
// row whose own read failed is no longer kept as listed, so its unconfirmed money is not evidence; it
// is still named, so the block needs it read again.
it("names a listed-only sibling whose own read failed on a marked excess, with its listed money", async () => {
	const c = charge();
	const trigger = row("re_excess_only", 11);
	c.refunds = { refund: [trigger] };
	const provider = tap();
	const silent = { ...row("re_mode_unstated", 2, "PENDING"), live_mode: undefined };
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [silent],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("unavailable"));
	const error = (await provider.fetchOrder(c.id, logs().ctx).catch((e: unknown) => e)) as
		| PaymentProviderError
		| undefined;
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect(error?.refundIds).toEqual(expect.arrayContaining([trigger.id, silent.id]));
	expect(error?.evidence.map((e) => e.operation.id)).not.toContain(silent.id);
});

it("never names an ID only another charge's copies claim", async () => {
	const c = charge();
	const trigger = row("re_excess_foreign", 11);
	const foreign = { ...row("re_other_charge", 2), charge_id: "chg_elsewhere" };
	c.refunds = { refund: [trigger, foreign] };
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [foreign],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("unavailable"));
	const error = (await provider.fetchOrder(c.id, logs().ctx).catch((e: unknown) => e)) as
		| PaymentProviderError
		| undefined;
	expect(error?.discrepancy).toBe(true);
	expect(error?.refundIds).toContain(trigger.id);
	expect(error?.refundIds).not.toContain(foreign.id);
});

it.each([
	["identical copies count once", [2, 2], 200],
	["conflicting copies keep the larger claim", [2, 3], 300],
])("a malformed listed ID: %s", async (_name, amounts, expected) => {
	const c = charge();
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: amounts.map((amount) => row("re_bad/id", amount)),
		has_more: false,
	});
	const state = await provider.fetchOrder(c.id, logs().ctx);
	expect(state.incomplete).toMatch(/1 listed refund not named/);
	expect(state.refundedAmountMinor).toBe(expected);
	expect(JSON.stringify(state.operations)).not.toContain("re_bad/id");
});

it("conflicting malformed listed copies still raise an excess", async () => {
	const c = charge();
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [row("re_bad/id", 2), row("re_bad/id", 11)],
		has_more: false,
	});
	await expect(provider.fetchOrder(c.id, logs().ctx)).rejects.toMatchObject({
		discrepancy: true,
		refundIds: [],
	});
});

it.each([
	["another currency", { currency: "KWD" }],
	["another parent", { charge_id: "chg_elsewhere" }],
	["another object", { object: "charge" }],
	["a pending state", { status: "PENDING" }],
])("a malformed listed row in %s claims no money", async (_name, change) => {
	const c = charge();
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [{ ...row("re_bad/id", 2), ...change }],
		has_more: false,
	});
	const state = await provider.fetchOrder(c.id, logs().ctx);
	expect(state.refundedAmountMinor).toBe(0);
});

it("a malformed ID the charge itself embeds is counted once, from the entry", async () => {
	const c = charge();
	const bad = row("re_bad/id", 2);
	c.refunds = { refund: [bad] };
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [bad], has_more: false });
	const state = await provider.fetchOrder(c.id, logs().ctx);
	expect(state.refundedAmountMinor).toBe(200);
	expect(state.incomplete).toMatch(/1 embedded refund withheld/);
	expect(state.incomplete).not.toMatch(/listed refund/);
});

it("a refund reply with an invalid ID leaves the outcome uncertain, never rejected", async () => {
	const c = charge();
	const r = row("re_invalid/value");
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: fakeFetch([{ method: "POST", path: "/v2/refunds", body: r }]).fetch,
	});
	const error = await provider
		.refund(
			c.id,
			{
				idempotencyKey: must(r.reference?.idempotent, "idempotency key"),
				totalAmount: { currency: "SAR", amount: "2.00" },
			},
			logs().ctx,
		)
		.catch((e: unknown) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect((error as PaymentProviderError).rejected).toBe(false);
	expect(String(error)).not.toContain("re_invalid/value");
});

it("a refund webhook with an invalid ID is not mapped to an operation", () => {
	const payload = { ...row("re_invalid/value") } as unknown as Record<string, unknown>;
	expect(() =>
		createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY }).toCanonicalEvents(payload),
	).toThrow(/not a Tap refund ID/);
});

it("a mada token page answers a mada or unrestricted request and refuses a card-only one", async () => {
	const c = chargeFixture("charge-initiated-sar");
	c.status = "PENDING";
	c.source = { object: "token", id: "tok_sample", payment_method: "MADA" };
	const create = (allowedMethods?: Array<"mada" | "card">) =>
		createTapProvider(
			{
				secretKey: TAP_FIXTURE_SECRET_KEY,
				fetch: fakeFetch([{ method: "POST", path: "/v2/charges", body: c }]).fetch,
			},
			{ sleep: noSleep, now: fixtureClock },
		)
			.createCheckout(checkoutInput(allowedMethods ? { allowedMethods } : {}), logs().ctx)
			.catch((e: unknown) => e);
	expect(await create(["mada"])).toMatchObject({ checkoutUrl: c.transaction?.url });
	expect(await create()).toMatchObject({ checkoutUrl: c.transaction?.url });
	const card = await create(["card"]);
	expect(card).toBeInstanceOf(Error);
	expect(String(card)).toMatch(/authenticates a mada card/);
});

it.each([
	["note=pin=1234", "1234"],
	["card number: 4111111111111111", "4111111111111111"],
	['{"cvv2": "987"}', "987"],
	["client_secret=abc123", "abc123"],
	["PassPhrase: open-sesame", "open-sesame"],
	["jwt eyJmaXh0dXJlIjoxfQ.eyJmaXh0dXJlIjoyfQ.sig", "eyJmaXh0dXJlIjoxfQ"],
])("free-text scrubbing removes the value in %s", (text, secret) => {
	expect(scrubDiagnosticText(text)).not.toContain(secret);
});

it("free-text scrubbing keeps ordinary labelled values and stays linear on long text", () => {
	expect(scrubDiagnosticText("amount=10.00 status: FAILED (408)")).toBe(
		"amount=10.00 status: FAILED (408)",
	);
	const long = "a".repeat(200_000);
	const started = Date.now();
	expect(scrubDiagnosticText(long)).toBe(long);
	expect(Date.now() - started).toBeLessThan(1_000);
});

it("Tap's lookup does not spend a 26th read confirming a listed match after 25 reads", async () => {
	const provider = tap();
	const c = charge();
	const key = "r13_lookup_listed";
	const unlisted = Array.from({ length: 25 }, (_, i) => ({
		...row(`re_u${i}`, 0.1),
		reference: { idempotent: `other_${i}` },
	}));
	c.refunds = { refund: unlisted };
	const keyed = { ...row("re_listed_keyed", 0.1), reference: { idempotent: key } };
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [keyed], has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
		must(
			[...unlisted, keyed].find((r) => r.id === id),
			id,
		),
	);
	const found = await provider.findRefund(
		c.id,
		{ idempotencyKey: key, currency: "SAR", amountMinor: 10 },
		logs().ctx,
	);
	expect(found.status).toBe("inconclusive");
	expect(detail.mock.calls.length).toBeLessThanOrEqual(25);
});

// ---------------------------------------------------------------------------------------------
// Round 13 engine design, provider side: money without an identifiable operation is carried as
// `PaymentProviderError.unexplained`, and each refund or void reports its creation time.

/** What `run` threw, or a failure when it did not throw. */
function thrown(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("expected a throw");
}

it.each([
	["invoice-refunded-partial", "refunded", { refundMinor: 300 }],
	["invoice-voided", "voided", { voidMinor: 1500 }],
] as const)("a Moyasar settled payment with an unreadable ID in %s carries its money as unexplained", (name, status, unexplained) => {
	const invoice = invoiceFixture(name);
	const payment = must(
		invoice.payments?.find((p) => p.status === status),
		`${status} payment`,
	);
	payment.id = "pay-private-marker";
	const error = thrown(() => fromMoyasarInvoice(invoice));
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect(error).toMatchObject({ discrepancy: true, refundIds: [], voidIds: [], unexplained });
	expect((error as PaymentProviderError).evidence).toEqual([]);
	expect(String(error)).not.toContain("private-marker");
});

it("a marked Tap exit carries what unreadable listed IDs claim, each ID once", async () => {
	const c = charge();
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [row("re_bad/id", 2), row("re_bad/id", 11), row("re_bad/other", 1)],
		has_more: false,
	});
	await expect(provider.fetchOrder(c.id, logs().ctx)).rejects.toMatchObject({
		discrepancy: true,
		refundIds: [],
		unexplained: { refundMinor: 1100 + 100 },
	});
});

it("a marked Tap exit on an uncaptured charge carries what an unreadable embedded entry claims", () => {
	const c = chargeFixture("charge-initiated-sar");
	c.refunds = {
		refund: [{ id: "re_bad/id", amount: 2, currency: "SAR", status: "REFUNDED" }],
	};
	const error = thrown(() => fromTapCharge(c));
	expect(error).toMatchObject({ discrepancy: true, unexplained: { refundMinor: 200 } });
	// Never also as evidence or a name: the money is counted once.
	expect((error as PaymentProviderError).evidence).toEqual([]);
	expect((error as PaymentProviderError).refundIds).toEqual([]);
});

it("reads a Tap creation time only from a sane epoch in milliseconds", () => {
	const ms = 1796240476670;
	expect([tapCreatedAt(String(ms)), tapCreatedAt(ms)]).toEqual([
		new Date(ms).toISOString(),
		new Date(ms).toISOString(),
	]);
	// Seconds read as 1970; a far-future value or a non-integer is not a Tap timestamp.
	for (const value of ["1796240476", "99999999999999", 1.5, null, undefined])
		expect(tapCreatedAt(value as never)).toBeUndefined();
	expect(
		fromTapRefund({ ...refundFixture("refund-get-sar"), created: "1796240476" }),
	).not.toHaveProperty("createdAt");
	expect(moyasarOperationCreatedAt("not a date")).toBeUndefined();
	expect(moyasarOperationCreatedAt("2026-12-02T19:35:24.834Z")).toBe("2026-12-02T19:35:24.834Z");
});

it.each([
	["agree", 1796240476670, new Date(1796240476670).toISOString()],
	["disagree", 1796240476999, undefined],
])("a Tap refund's creation time is kept only where its copies %s", async (_name, listedCreated, expected) => {
	const c = charge();
	const listed = refundFixture("refund-get-sar");
	c.refunds = {
		refund: [
			{ id: listed.id, amount: 2, currency: "SAR", status: "REFUNDED", created: 1796240476670 },
		],
	};
	const provider = tap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [{ ...listed, amount: 2, created: String(listedCreated) }],
		has_more: false,
	});
	const state = await provider.fetchOrder(c.id, logs().ctx);
	const operation = must(
		state.operations?.find((o) => o.id === listed.id),
		"the refund operation",
	);
	expect(operation.createdAt).toBe(expected);
});
