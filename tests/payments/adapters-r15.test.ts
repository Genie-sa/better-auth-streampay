import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { observedOrderOf } from "../../src/payments/core/errors";
import { snapshotMoney } from "../../src/payments/plugins/snapshot";
import { moyasar } from "../../src/payments/providers/moyasar";
import { fromMoyasarInvoice, isoTimestamp } from "../../src/payments/providers/moyasar/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import {
	invoiceFixture,
	fakeFetch as moyFetch,
	silentContext,
	TEST_SECRET_KEY,
	timeoutError,
} from "./providers/moyasar/helpers";
import { chargeFixture, fakeFetch, logs, TAP_FIXTURE_SECRET_KEY } from "./providers/tap/helpers";

const ctx = logs().ctx;

/** The value, or a thrown error naming what was missing from a fixture (lint: no `!`). */
function must<T>(value: T | null | undefined, what: string): T {
	if (value === null || value === undefined) throw new Error(`missing ${what}`);
	return value;
}
const { id, status, amount, currency } = chargeFixture("charge-captured-sar");
const charge = { id, object: "charge", status, amount, currency, live_mode: false };
function row(i: number, status = "REFUNDED") {
	return {
		object: "refund",
		currency: "SAR",
		live_mode: false,
		id: `re_fixture_${i}`,
		amount: 1,
		status,
		charge_id: charge.id,
		created: String(1796244026000 - i * 1000),
		reference: { idempotent: `rk_${i}` },
	};
}
const request = { idempotencyKey: "rk_1", amountMinor: 100, currency: "SAR" as const };
/** `ctx` with the failed rows among `rows` booked by the engine (`ProviderContext.knownRefunds`). */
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
function tap(routes: Parameters<typeof fakeFetch>[0]) {
	const api = fakeFetch(routes);
	return {
		api,
		provider: createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: api.fetch }),
	};
}
function moy(routes: Parameters<typeof moyFetch>[0]) {
	const api = moyFetch(routes);
	return {
		api,
		provider: moyasar({
			secretKey: TEST_SECRET_KEY,
			webhookSecret: "fixture-only",
			fetch: api.fetch,
		}),
	};
}
const chargePath = `/v2/charges/${charge.id}`;
const refundList = "/v2/refunds/list";

it("a stable two-page Tap order completes after a partial key lookup", async () => {
	const rows = Array.from({ length: 51 }, (_, i) =>
		row(i, i === 1 || i === 50 ? "REFUNDED" : "FAILED"),
	);
	const { provider } = tap([]);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockImplementation(async ({ starting_after }) =>
			starting_after
				? { refunds: rows.slice(50), has_more: false }
				: { refunds: rows.slice(0, 50), has_more: true },
		);
	// Changed in the F11-1 fix (live round 11): the charge embeds no refunds, so each settled row is
	// booked from its own read; each read answers for the ID asked.
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
		row(Number(String(id).replace("re_fixture_", ""))),
	);
	// Round 19 (adapter important 3, residual r3): a list-only failure is booked without its own read
	// only when the engine already books it so. The engine knows the 49 failures; the two settled rows
	// are read on their own.
	const known = knownFailures(rows);
	const lookup = await provider.findRefund(charge.id, request, known);
	expect(lookup).toMatchObject({
		status: "found",
		order: { providerOrderId: charge.id, refundedAmountMinor: 200 },
	});
	expect(lookup.order?.incomplete).toBeTruthy();
	for (let i = 0; i < 2; i++) {
		const state = await provider.fetchOrder(charge.id, known);
		expect(snapshotMoney(state)).toMatchObject({
			complete: true,
			refundedMinor: 200,
			unexplainedRefundedMinor: 0,
			unexplainedVoidedMinor: 0,
		});
		expect(new Set(state.operations?.map((op) => op.id)).size).toBe(52);
	}
	expect(list).toHaveBeenCalledTimes(9);
});

it("books a settled sibling first visible on the head recheck", async () => {
	const rows = Array.from({ length: 51 }, (_, i) => row(i, i === 50 ? "REFUNDED" : "FAILED"));
	const fresh = { ...row(51), created: String(Number(rows[0]?.created) + 1) };
	const { provider } = tap([
		{ method: "GET", path: chargePath, body: charge },
		{
			method: "POST",
			path: refundList,
			times: 1,
			body: { refunds: rows.slice(0, 50), has_more: true },
		},
		{
			method: "POST",
			path: refundList,
			times: 1,
			body: { refunds: rows.slice(50), has_more: false },
		},
		{
			method: "POST",
			path: refundList,
			body: { refunds: [fresh, ...rows.slice(0, 49)], has_more: true },
		},
		// Changed in the F11-1 fix (live round 11): settled rows the charge does not embed are booked
		// from their own reads.
		{ method: "GET", path: "/v2/refunds/re_fixture_50", body: row(50) },
		{ method: "GET", path: "/v2/refunds/re_fixture_51", body: fresh },
	]);
	// Round 19 (residual r3): the engine already books the 50 failures (see `knownFailures`).
	const seen = await provider.fetchOrder(charge.id, knownFailures(rows));
	expect(seen.incomplete).toBeTruthy();
	expect(seen.refundedAmountMinor).toBe(200);
	expect(seen.operations?.some((op) => op.id === fresh.id)).toBe(true);
});

it("keeps refund evidence when the charge read precedes capture", async () => {
	const pending = chargeFixture("charge-initiated-sar");
	const { provider } = tap([
		{ method: "GET", path: chargePath, times: 1, body: pending },
		{ method: "GET", path: chargePath, body: charge },
		{ method: "POST", path: refundList, body: { refunds: [row(1), row(2)], has_more: false } },
		{ method: "GET", path: "/v2/refunds/re_fixture_1", body: row(1) },
		// Changed in the F11-1 fix (live round 11): the sibling settled row is booked from its own read.
		{ method: "GET", path: "/v2/refunds/re_fixture_2", body: row(2) },
	]);
	const seen = await provider.findRefund(charge.id, request, ctx).catch((error) => {
		expect(error).toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining([row(1).id, row(2).id]),
		});
		return undefined;
	});
	if (seen) expect(seen.order?.refundedAmountMinor).toBe(200);
});

it("does not lose the reversal that resolved the lost Moyasar refund POST", async () => {
	const invoice = invoiceFixture("invoice-paid");
	const p = must(invoice.payments?.[0], "payment");
	const voided = { ...p, status: "voided", voided_at: p.updated_at };
	const { provider } = moy([
		{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
		{ method: "POST", path: `/v1/payments/${p.id}/refund`, error: timeoutError() },
		{ method: "GET", path: `/v1/payments/${p.id}`, body: voided },
		{
			method: "GET",
			path: `/v1/invoices/${invoice.id}`,
			body: { ...invoice, status: "voided", payments: [voided] },
		},
	]);
	const result = await provider.refund(
		invoice.id,
		{ totalAmount: { amount: "3.00", currency: "SAR" }, idempotencyKey: "rk_test" },
		silentContext(),
	);
	expect(result.state).toBe("failed");
	expect(result.order?.operations).toContainEqual(
		expect.objectContaining({ kind: "voided", amountMinor: p.amount }),
	);
});

it.each([
	"invoice-canceled",
	"invoice-refunded-partial",
])("carries %s from cancellation recovery", async (name) => {
	const invoice = invoiceFixture(name);
	const { provider } = moy([
		{ method: "PUT", path: `/v1/invoices/${invoice.id}/cancel`, error: timeoutError() },
		{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
	]);
	const seen = await must(provider.cancelCheckout, "cancelCheckout")(
		invoice.id,
		silentContext(),
	).then(
		(r) => r.order,
		(e) => observedOrderOf(e),
	);
	expect(seen).toMatchObject({
		providerOrderId: invoice.id,
		refundedAmountMinor: name === "invoice-canceled" ? 0 : 300,
	});
});

it("keeps a date-only Moyasar expiry on the invoice read", () => {
	const invoice = { ...invoiceFixture("invoice-created"), expired_at: "2027-01-12" };
	const now = () => new Date("2027-01-11T23:59:59Z");
	const seen = fromMoyasarInvoice(invoice, { now });
	expect(seen.checkoutUrl).toBeTruthy();
	expect(seen.expiresAt).toBe("2027-01-12T00:00:00.000Z");
});

it("parses every recorded non-null invoice or payment timestamp", () => {
	let checked = 0;
	function visit(data: unknown) {
		if (!data || typeof data !== "object") return;
		for (const [key, value] of Object.entries(data)) {
			if (key === "rawBody") visit(JSON.parse(value));
			else if (
				/^(expired|created|updated|refunded|voided|captured)_at$/.test(key) &&
				typeof value === "string"
			) {
				expect(isoTimestamp(value), value).toBe(new Date(value).toISOString());
				checked++;
			} else visit(value);
		}
	}
	const dir = "tests/fixtures/moyasar";
	for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) =>
		f.endsWith(".json"),
	)) {
		visit(JSON.parse(readFileSync(join(dir, file), "utf8")));
	}
	expect(checked).toBeGreaterThan(100);
});

it("checks every recorded Tap signature with independent field selection and decimal formatting", () => {
	const dir = "tests/fixtures/tap";
	let signed = 0;
	const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) =>
		f.endsWith(".json"),
	);
	for (const file of files) {
		const envelope = JSON.parse(readFileSync(join(dir, file), "utf8"));
		if (!file.startsWith("webhooks/")) {
			expect(envelope.headers?.hashstring).toBeUndefined();
			continue;
		}
		const body = JSON.parse(envelope.rawBody);
		const scale = new Intl.NumberFormat("en", {
			style: "currency",
			currency: body.currency,
		}).resolvedOptions().minimumFractionDigits;
		const fields = {
			id: body.id,
			amount: Number(body.amount).toFixed(scale),
			currency: body.currency,
			gateway_reference: body.reference?.gateway ?? "",
			payment_reference: body.reference?.payment ?? "",
			status: body.status,
			created: body.object === "refund" ? body.created : body.transaction.created,
		};
		const input = Object.entries(fields)
			.map(([k, v]) => `x_${k}${v}`)
			.join("");
		expect(createHmac("sha256", TAP_FIXTURE_SECRET_KEY).update(input).digest("hex"), file).toBe(
			envelope.headers.hashstring,
		);
		signed++;
	}
	expect([signed, files.length]).toEqual([8, 30]);
});

it.each([
	{ mode: true, parent: charge.id, credited: 0, complete: false },
	{ mode: false, parent: "chg_other", credited: 0, complete: true },
	{ mode: undefined, parent: charge.id, credited: 100, complete: true },
])("checks mode and parent through the real HTTP client ($mode, $parent)", async ({
	mode,
	parent,
	credited,
	complete,
}) => {
	const listed = { ...row(1), live_mode: mode, charge_id: parent };
	const { provider, api } = tap([
		{ method: "GET", path: chargePath, body: charge },
		{ method: "POST", path: refundList, body: { refunds: [listed], has_more: false } },
		{ method: "GET", path: "/v2/refunds/re_fixture_1", body: listed },
	]);
	const seen = await provider.fetchOrder(charge.id, ctx);
	expect(snapshotMoney(seen)).toMatchObject({
		refundedMinor: credited,
		complete,
		unexplainedRefundedMinor: 0,
	});
	// Changed in the F11-1 fix (live round 11): the credited row is a settled row the charge does not
	// embed, so it is booked from its own read (a third call). The other two never reach a read.
	expect(api.calls).toHaveLength(credited > 0 ? 3 : 2);
});

it("can finish discovery on a settled order longer than the per-call page cap", async () => {
	const history = Array.from({ length: 1001 }, (_, i) => row(i));
	const large = { ...charge, amount: 1001, refunds: { refund: history } };
	const { provider } = tap([]);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(large);
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockImplementation(async ({ starting_after }) => {
			const start = starting_after
				? history.findIndex((item) => item.id === starting_after) + 1
				: 0;
			return { refunds: history.slice(start, start + 50), has_more: start + 50 < history.length };
		});
	const knownRefunds = new Map(
		history.map((item) => [item.id, { state: "succeeded" as const, amountMinor: 100 }]),
	);
	const first = await provider.fetchOrder(charge.id, ctx);
	const again = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect(first.refundedAmountMinor).toBe(100100);
	expect(again.refundedAmountMinor).toBe(100100);
	expect(list.mock.calls.length).toBeGreaterThanOrEqual(20);
	expect(again.incomplete).toBeUndefined();
}, 60_000); // 1,001-row history: over 10 s on Node 20 under a loaded full run

it("collects the creation times from the repeat page too", async () => {
	const rows = Array.from({ length: 51 }, (_, i) => row(i, i === 1 ? "REFUNDED" : "FAILED"));
	const repeat = rows
		.slice(0, 50)
		.map((r, i) => (i === 1 ? { ...r, created: String(Number(r.created) + 1) } : r));
	const { provider } = tap([
		{ method: "GET", path: chargePath, body: charge },
		{
			method: "POST",
			path: refundList,
			times: 1,
			body: { refunds: rows.slice(0, 50), has_more: true },
		},
		{
			method: "POST",
			path: refundList,
			times: 1,
			body: { refunds: rows.slice(50), has_more: false },
		},
		{ method: "POST", path: refundList, body: { refunds: repeat, has_more: true } },
		// Changed in the F11-1 fix (live round 11): the settled row is booked from its own read; the
		// listed and repeated copies' creation times still disagree.
		{ method: "GET", path: "/v2/refunds/re_fixture_1", body: row(1) },
	]);
	// Round 19 (residual r3): the engine already books the 50 failures (see `knownFailures`).
	const seen = await provider.fetchOrder(charge.id, knownFailures(rows));
	const op = seen.operations?.find((r) => r.id === row(1).id);
	expect(op).toBeDefined();
	expect(op).not.toHaveProperty("createdAt");
});

it.each(["tap", "moyasar"])("validates the order ID before fetchOrder on %s", async (name) => {
	const id = "wrong-resource";
	const { provider, api } =
		name === "tap"
			? tap([{ method: "GET", path: /./, status: 404, body: {} }])
			: moy([{ method: "GET", path: /./, status: 404, body: {} }]);
	await expect(provider.fetchOrder(id, ctx)).rejects.toThrow();
	expect(api.calls).toHaveLength(0);
});

it("marks a same-head mixed history when existing refunds settle between pages", async () => {
	// The charge shows the newer pending refund. The older one is initially visible only in the list.
	const first = Array.from({ length: 50 }, (_, i) => row(i, i === 0 ? "PENDING" : "FAILED"));
	const newer = must(first[0], "newer refund");
	const older = row(50);
	const { provider } = tap([
		{ method: "GET", path: chargePath, body: { ...charge, refunds: { refund: [newer] } } },
		{ method: "POST", path: refundList, times: 1, body: { refunds: first, has_more: true } },
		// Both were pending on page one. The newer one settles first, then the older one.
		{ method: "POST", path: refundList, times: 1, body: { refunds: [older], has_more: false } },
		{
			method: "POST",
			path: refundList,
			body: { refunds: [{ ...newer, status: "REFUNDED" }, ...first.slice(1)], has_more: true },
		},
	]);
	// Round 19 (residual r3): the engine already books the 49 failures (see `knownFailures`).
	const seen = await provider.fetchOrder(charge.id, knownFailures(first));
	const reported = seen.operations
		?.filter((op) => op.kind === "refunded" && op.state === "succeeded")
		.map((op) => op.id);
	// If returning the original mixed rows, keep discovery due. Booking both later successes is also sound.
	if (!reported?.includes(newer.id) && reported?.includes(older.id))
		expect(seen.incomplete).toBeTruthy();
});

it("can finish a stable read of 26 listed pending refunds after the engine supplies their states", async () => {
	const pending = Array.from({ length: 26 }, (_, i) => row(i, "ACCEPTED"));
	const { provider } = tap([]);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({ ...charge, amount: 100 });
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: pending, has_more: false });
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
		must(
			pending.find((item) => item.id === id),
			id,
		),
	);
	const knownRefunds = new Map(
		pending.map((r) => [r.id, { state: "pending" as const, amountMinor: 100 }]),
	);
	await provider.fetchOrder(charge.id, ctx);
	const second = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect(second.operations?.filter((op) => op.state === "pending")).toHaveLength(26);
	expect(second.incomplete).toBeUndefined();
});

it("preserves the competing refund amount read while recovering a timed-out Moyasar refund", async () => {
	const paid = invoiceFixture("invoice-paid");
	const refunded = invoiceFixture("invoice-refunded-partial");
	const p = must(refunded.payments?.[0], "payment");
	const { provider } = moy([
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid },
		{ method: "POST", path: `/v1/payments/${p.id}/refund`, error: timeoutError() },
		{ method: "GET", path: `/v1/payments/${p.id}`, body: p },
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: refunded },
	]);
	const seen = await provider
		.refund(
			paid.id,
			{ totalAmount: { amount: "2.00", currency: "SAR" }, idempotencyKey: "rk_test" },
			silentContext(),
		)
		.then(
			(r) => r.order,
			(e) => observedOrderOf(e),
		);
	expect(seen?.refundedAmountMinor).toBe(300);
});

it("does not attach foreign-currency money to a marked Moyasar invoice error", () => {
	const invoice = invoiceFixture("invoice-refunded-partial");
	const payment = must(invoice.payments?.[0], "payment");
	must(invoice.payments, "payments").push({
		...payment,
		id: "253528a1-6c7a-4efa-b948-299ef062b1b2",
		currency: "KWD",
	});
	let error: unknown;
	try {
		fromMoyasarInvoice(invoice);
	} catch (e) {
		error = e;
	}
	expect(error).toMatchObject({
		discrepancy: true,
		evidence: expect.arrayContaining([
			expect.objectContaining({ operation: expect.objectContaining({ currency: "SAR" }) }),
		]),
	});
	expect(error).not.toMatchObject({
		evidence: expect.arrayContaining([
			expect.objectContaining({ operation: expect.objectContaining({ currency: "KWD" }) }),
		]),
	});
});

it("omits the cardholder name from a successful Moyasar mutation diagnostic", async () => {
	const invoice = invoiceFixture("invoice-paid");
	const payment = must(invoiceFixture("invoice-refunded-partial").payments?.[0], "payment");
	const { provider } = moy([
		{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
		{ method: "POST", path: `/v1/payments/${payment.id}/refund`, body: payment },
	]);
	const result = await provider.refund(
		invoice.id,
		{ totalAmount: { amount: "3.00", currency: "SAR" }, idempotencyKey: "rk_test" },
		silentContext(),
	);
	expect(result.state).toBe("succeeded");
	expect(result.raw).not.toHaveProperty("source.name");
});

it("rejects an impossible refund aggregate even when the remaining balance is absent", async () => {
	const impossible = {
		...charge,
		refunds: { summary: { charge_amount: 10.5, refund_amount: 20, refunded_count: 1 } },
	};
	const { provider } = tap([
		{ method: "GET", path: chargePath, body: impossible },
		{ method: "POST", path: refundList, body: { refunds: [], has_more: false } },
	]);
	const seen = await provider.fetchOrder(charge.id, ctx);
	expect(snapshotMoney(seen).unexplainedRefundedMinor).toBe(0);
	// An invalid aggregate may warrant its own diagnostic. It cannot establish a missing valid refund balance.
	expect(seen.incomplete ?? "").not.toMatch(/summary reports more refunded/);
});
