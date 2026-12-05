import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { passVerdict, verdictHoldsUnexplained } from "../../src/payments/plugins/discrepancy";
import { snapshotMoney } from "../../src/payments/plugins/snapshot";
import { isCredentialFieldName, scrubDiagnosticText } from "../../src/payments/providers/http";
import { moyasar } from "../../src/payments/providers/moyasar";
import {
	fromMoyasarInvoice,
	moyasarOperationCreatedAt,
} from "../../src/payments/providers/moyasar/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapRefund } from "../../src/payments/providers/tap/types";
import { sanitizeTapPayload } from "../../src/payments/providers/tap/webhook";
import {
	invoiceFixture,
	fakeFetch as moyFetch,
	silentContext,
	TEST_SECRET_KEY,
} from "./providers/moyasar/helpers";
import {
	chargeFixture,
	fakeFetch,
	logs,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
} from "./providers/tap/helpers";

function row(id: string, amount = 2, status = "REFUNDED"): TapRefund {
	return { ...refundFixture("refund-get-sar"), id, amount, status, reference: { idempotent: id } };
}
function setup() {
	const charge = chargeFixture("charge-captured-sar");
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: fakeFetch([]).fetch,
	});
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
	return { charge, provider };
}
/** The value, or a thrown error naming what was missing from a fixture. */
function must<T>(value: T | null | undefined, what: string): T {
	if (value === null || value === undefined) throw new Error(`missing ${what}`);
	return value;
}
const request = { idempotencyKey: "re_engine", amountMinor: 200, currency: "SAR" as const };
const ctx = logs().ctx;

it.each([
	"found",
	"inconclusive",
])("books an uncontested listed sibling in the %s recovery read", async (outcome) => {
	const { charge, provider } = setup();
	const other = row("re_dashboard", 4);
	const matched = row("re_engine");
	const rows = outcome === "found" ? [matched, other] : [other];
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
	// Changed in the F11-1 fix (live round 11): the sibling is a settled row the charge does not
	// embed, so it is booked from its own read; each read answers for the ID asked.
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
		id === other.id ? other : matched,
	);
	const lookup = await provider.findRefund?.(charge.id, request, ctx);
	const full = await provider.fetchOrder(charge.id, ctx);
	expect(lookup.status).toBe(outcome);
	expect(lookup.order?.providerOrderId).toBe(charge.id);
	expect(lookup.order?.incomplete).toBeTruthy();
	expect(full.refundedAmountMinor).toBe(outcome === "found" ? 600 : 400);
	expect(lookup.order?.refundedAmountMinor).toBe(full.refundedAmountMinor);
});

it("retains an attributable detail read even when it disproves the requested amount", async () => {
	const { charge, provider } = setup();
	const result = row("re_engine", 4);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [result],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(result);
	const lookup = await provider.findRefund?.(charge.id, request, ctx);
	expect(lookup.status).toBe("inconclusive");
	expect(lookup.order?.refundedAmountMinor).toBe(400);
});

it("propagates a marked observation during refund lookup", async () => {
	const { charge, provider } = setup();
	const reversed = row("re_one", 6);
	charge.refunds = { refund: [reversed, row("re_two", 6)] };
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: charge.refunds.refund as TapRefund[],
		has_more: false,
	});
	await expect(provider.fetchOrder(charge.id, ctx)).rejects.toMatchObject({ discrepancy: true });
	await expect(provider.findRefund?.(charge.id, request, ctx)).rejects.toMatchObject({
		discrepancy: true,
		refundIds: expect.arrayContaining(["re_one", "re_two"]),
	});
});

it("a terminal row read only on page two cannot date the whole refund list", async () => {
	const { charge, provider } = setup();
	const oldest = row("re_oldest", 2, "PENDING");
	const fillers = Array.from({ length: 50 }, (_, i) => row(`re_failed_${i}`, 1, "FAILED"));
	const later = row("re_later", 2);
	const base = Number(oldest.created);
	fillers.forEach((refund, i) => {
		refund.created = base + 50 - i;
	});
	later.created = base + 51;
	// The charge read predates these refunds. Each page is a current, newest-first read.
	const history = [...fillers, oldest];
	vi.spyOn(provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		if (!starting_after) return { refunds: history.slice(0, 50), has_more: true };
		expect(starting_after).toBe(fillers.at(-1)?.id);
		history.unshift(later);
		oldest.status = "REFUNDED";
		return {
			refunds: history.slice(history.findIndex((r) => r.id === starting_after) + 1),
			has_more: false,
		};
	});
	// Changed in the F11-1 fix (live round 11): the settled rows are absent from the charge, so each
	// is booked from its own read.
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
		id === later.id ? { ...later } : { ...oldest },
	);
	// Round 19 (adapter important 3, residual r3): a list-only row is booked without its own read only
	// when the engine already books it in that state and amount. The engine knows the 50 older
	// failures, so the reads go to the refunds this test is about.
	const knownRefunds = new Map(
		fillers.map((refund) => [refund.id, { state: "failed" as const, amountMinor: 100 }] as const),
	);
	const state = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
	// Rewritten in round 15 (engine finding 5): the first page's second read shows the later refund
	// above the earlier head, and it is kept (real money, never discarded). At every instant the old
	// refund was successful, the later one already existed, so the snapshot is a gap.
	expect(state.refundedAmountMinor).toBe(400);
	expect(state.operations?.some((r) => r.id === later.id)).toBe(true);
	expect(state.incomplete).toMatch(/changed while its pages were read/);
	expect(state.incompleteKind).toBe("gap");
});

// Rewritten for round 14 (adapter important 1, as directed): the charge's refund summary is an
// aggregate with no operation behind it. It never becomes unexplained money (it would count again the
// refunds it sums once they are identified); when it reports more than the read identifies, the
// snapshot is incomplete with that reason, so the engine keeps discovery due and reads again.
it.each([
	false,
	true,
])("marks the snapshot incomplete when the charge refund summary exceeds identified operations (list down: %s)", async (down) => {
	const { charge, provider } = setup();
	charge.refunds = {
		summary: {
			charge_amount: 10.5,
			refund_amount: 4,
			refunded_count: 2,
			remaing_amount: 6.5,
			remaing_percentage: 61.9,
		},
	};
	const list = vi.spyOn(provider.client, "listRefunds");
	if (down) list.mockRejectedValue(new Error("temporarily unavailable"));
	else list.mockResolvedValue({ refunds: [row("re_one")], has_more: false });
	// Round 19 (adapter blocker 1): the summary never corroborates a list-only row, so re_one is
	// booked from its own read; the summary only detects the refunds still to read.
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(row("re_one"));
	const state = await provider.fetchOrder(charge.id, ctx);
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
	list.mockResolvedValue({ refunds: [row("re_one")], has_more: false });
	expect((await provider.fetchOrder(charge.id, ctx)).incomplete).toBeUndefined();
});

// Rewritten in round 15 (engine finding 8): a listed pending row is no longer read on its own, so the
// second variant reaches the refund's own read through the first page's second read, which shows
// another creation time (the copies are contested, and the read settles them).
it.each([
	"two listed copies",
	"the first page, its second read and the authoritative read",
])("omits createdAt when %s disagree on creation time", async (variant) => {
	const { charge, provider } = setup();
	const original = row("re_created", 2, variant === "two listed copies" ? "REFUNDED" : "PENDING");
	const changed = { ...original, created: String(Number(original.created) + 60000) };
	const older = row("re_older", 1, "FAILED");
	let firstPages = 0;
	vi.spyOn(provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		if (variant === "two listed copies") return { refunds: [original, changed], has_more: false };
		if (starting_after) return { refunds: [older], has_more: false };
		firstPages += 1;
		return { refunds: [firstPages === 1 ? original : changed], has_more: true };
	});
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(changed);
	const state = await provider.fetchOrder(charge.id, ctx);
	expect(state.operations?.find((o) => o.id === original.id)).not.toHaveProperty("createdAt");
});

it.each([
	"foreign currency",
	"repeated copy",
])("Moyasar widens an unnamed amount only within its invoice currency and once per claim (%s)", (scenario) => {
	const invoice = invoiceFixture("invoice-refunded-partial");
	const payment = must(invoice.payments?.[0], "payment");
	payment.id = "unreadable";
	if (scenario === "foreign currency") payment.currency = "KWD";
	else invoice.payments?.push({ ...payment });
	let error: unknown;
	try {
		fromMoyasarInvoice(invoice);
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeInstanceOf(Error);
	expect(error).toMatchObject({
		unexplained:
			scenario === "foreign currency"
				? expect.not.objectContaining({ refundMinor: expect.anything() })
				: { refundMinor: 300 },
	});
});

it.each([
	"failed first",
	"small first",
])("Tap keeps the largest valid unnamed embedded success (%s)", async (scenario) => {
	const { charge, provider } = setup();
	const id = "re_invalid/id";
	charge.refunds = {
		refund: [row(id, 1, scenario === "failed first" ? "FAILED" : "REFUNDED"), row(id, 4)],
	};
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	await expect(provider.fetchOrder(charge.id, ctx)).rejects.toMatchObject({
		discrepancy: true,
		refundIds: [],
		evidence: [],
		unexplained: { refundMinor: 400 },
	});
});

it("retains Moyasar's refund timestamp on the individual operation", async () => {
	const invoice = invoiceFixture("invoice-refunded-partial");
	const p = must(invoice.payments?.[0], "payment");
	const network = moyFetch([{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice }]);
	const provider = moyasar({
		secretKey: TEST_SECRET_KEY,
		webhookSecret: "fixture-only",
		fetch: network.fetch,
	});
	const result = await provider.fetchRefund?.(invoice.id, `${p.id}:refund`, silentContext());
	expect(result).toMatchObject({ kind: "refunded", state: "succeeded", createdAt: p.refunded_at });
});

it("does not interpret a bare day number as a Moyasar timestamp", () => {
	expect(moyasarOperationCreatedAt("1")).toBeUndefined();
});

it.each([
	"FAILED",
	"REFUNDED",
	"ACCEPTED",
])("repeated reads of a steady %s refund have no unexplained money", async (status) => {
	const { charge, provider } = setup();
	const refund = row("re_steady", 2, status);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [refund],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(refund);
	for (let i = 0; i < 2; i++) {
		const state = await provider.fetchOrder(charge.id, ctx);
		expect(snapshotMoney(state)).toMatchObject({
			complete: true,
			unexplainedRefundedMinor: 0,
			unexplainedVoidedMinor: 0,
			refundedMinor: status === "REFUNDED" ? 200 : 0,
		});
	}
});

it("verifies each recorded Tap delivery without using adapter signing or conversion code", () => {
	const root = "tests/fixtures/tap";
	const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) =>
		f.endsWith(".json"),
	);
	let signed = 0;
	for (const file of files) {
		const envelope = JSON.parse(readFileSync(join(root, file), "utf8"));
		if (!file.startsWith("webhooks/")) {
			expect(envelope.headers?.hashstring).toBeUndefined();
			continue;
		}
		const p = JSON.parse(envelope.rawBody);
		const scale = new Intl.NumberFormat("en", {
			style: "currency",
			currency: p.currency,
		}).resolvedOptions().maximumFractionDigits;
		const amount = Number(p.amount).toFixed(scale);
		const time = p.object === "refund" ? p.created : p.transaction.created;
		const material =
			"x_id" +
			p.id +
			"x_amount" +
			amount +
			"x_currency" +
			p.currency +
			"x_gateway_reference" +
			(p.reference?.gateway ?? "") +
			"x_payment_reference" +
			(p.reference?.payment ?? "") +
			"x_status" +
			p.status +
			"x_created" +
			time;
		expect(createHmac("sha256", TAP_FIXTURE_SECRET_KEY).update(material).digest("hex"), file).toBe(
			envelope.headers.hashstring,
		);
		signed++;
	}
	expect([files.length, signed]).toEqual([30, 8]);
});

// Rewritten for round 14 (decision 2): no read clears an unexplained-money hold on its own, whatever
// creation times it shows; only the operator lifts it. The adapter still never books the older refund
// under the younger one's ID.
it("a dated younger operation alone cannot discharge the older refund when both predate the hold", async () => {
	const { charge, provider } = setup();
	const summaries = must(chargeFixture("charge-partially-refunded-sar").refunds?.refund, "refunds");
	const [older, younger] = [must(summaries[0], "older"), must(summaries[1], "younger")];
	expect(Number(older.created)).toBeLessThan(Number(younger.created));
	const raisedAt = new Date(Number(younger.created) + 500).toISOString();
	const list = vi.spyOn(provider.client, "listRefunds");
	charge.refunds = { refund: [{ ...older, id: "re_invalid/id" }] };
	list.mockResolvedValue({ refunds: [], has_more: false });
	const initial = await provider.fetchOrder(charge.id, ctx);
	const missing = snapshotMoney(initial).unexplainedRefundedMinor;
	expect(missing).toBe(200);
	const held = { refunds: { requiredMinor: missing, unexplainedMinor: missing, raisedAt } };
	charge.refunds = { refund: [younger] };
	list.mockResolvedValue({
		refunds: [{ ...row(younger.id), ...younger, currency: "SAR" }],
		has_more: false,
	});
	const observed = await provider.fetchOrder(charge.id, ctx);
	expect(observed.operations?.some((op) => op.id === older.id)).toBe(false);
	const verdict = passVerdict(
		{ reason: "held", observedAt: raisedAt, generation: "g", unexplained: held },
		{ details: new Map(), snapshot: observed, readsRefunds: true },
	);
	expect(verdictHoldsUnexplained(verdict)).toBe(true);
});

it("malformed embedded and listed copies keep a single attributable successful claim", async () => {
	const { charge, provider } = setup();
	const id = "re_unreadable/id";
	charge.refunds = { refund: [row(id, 2, "PENDING")] };
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [row(id, 2)],
		has_more: false,
	});
	const observed = await provider.fetchOrder(charge.id, ctx);
	expect(snapshotMoney(observed)).toMatchObject({
		complete: false,
		listedRefundedMinor: 0,
		unexplainedRefundedMinor: 200,
	});
});

it.each([
	["invoice-paid", 200, "absent"],
	["invoice-refunded-partial", 300, "found"],
	["invoice-refunded-partial", 400, "inconclusive"],
] as const)("Moyasar %s for %i minor returns the complete invoice on %s", async (fixture, amountMinor, expected) => {
	const invoice = invoiceFixture(fixture);
	const network = moyFetch([{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice }]);
	const provider = moyasar({
		secretKey: TEST_SECRET_KEY,
		webhookSecret: "fixture-only",
		fetch: network.fetch,
	});
	const lookup = await provider.findRefund?.(
		invoice.id,
		{ ...request, amountMinor },
		silentContext(),
	);
	expect(lookup.status).toBe(expected);
	expect(lookup.order?.providerOrderId).toBe(invoice.id);
	expect(snapshotMoney(must(lookup.order, "order"))).toMatchObject({
		complete: true,
		unexplainedRefundedMinor: 0,
		unexplainedVoidedMinor: 0,
	});
});

it("a Tap refund lookup omits payer contact details from its diagnostic copy", async () => {
	const { charge, provider } = setup();
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	const lookup = await provider.findRefund?.(charge.id, request, ctx);
	expect(lookup.order?.raw).not.toHaveProperty("customer.email");
});

it("a Moyasar refund lookup omits the cardholder name from its diagnostic copy", async () => {
	const invoice = invoiceFixture("invoice-refunded-partial");
	const network = moyFetch([{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice }]);
	const provider = moyasar({
		secretKey: TEST_SECRET_KEY,
		webhookSecret: "fixture-only",
		fetch: network.fetch,
	});
	const lookup = await provider.findRefund?.(
		invoice.id,
		{ ...request, amountMinor: 300 },
		silentContext(),
	);
	expect(lookup.order?.raw).not.toHaveProperty("payments.0.source.name");
});

// ---------------------------------------------------------------------------------------------
// Round 14, adapter important 3: free-text scrubbing uses the structured vocabulary, keeps
// multiword values whole, and is one bounded pass.

it("scrubs a multiword or typographically quoted credential value whole", () => {
	expect(scrubDiagnosticText("passphrase=correct horse battery staple, then retry")).toBe(
		"passphrase=[redacted], then retry",
	);
	expect(scrubDiagnosticText("the PIN: “12 34” was refused")).toBe(
		"the PIN: [redacted] was refused",
	);
	expect(scrubDiagnosticText('{"card number": "4111 1111 1111 1111"}')).toBe(
		'{"card number": [redacted]}',
	);
	expect(scrubDiagnosticText("note=pin=1234")).toBe("note=pin=[redacted]");
	expect(scrubDiagnosticText("status: failed; amount=10.00")).toBe("status: failed; amount=10.00");
});

it("scrubs the providers' own authentication fields in free text, as structured bodies drop them", () => {
	for (const name of [
		"authentication_token",
		"authentication_value",
		"cavv",
		"xid",
		"cryptogram",
		"verification_code",
		"first_eight",
		"shared_secret",
		"secret_token",
		"api_key",
	]) {
		expect(isCredentialFieldName(name), name).toBe(true);
		expect(scrubDiagnosticText(`declined: ${name}=AAABBBCCC`), name).toBe(
			`declined: ${name}=[redacted]`,
		);
	}
	const payload = sanitizeTapPayload({ response: { message: "cavv: AAAB12 rejected" } });
	expect(JSON.stringify(payload)).not.toContain("AAAB12");
});

it("scrubs in linear time without recursion", () => {
	const nested = `${"note=".repeat(100_000)}pin=1234`;
	const started = performance.now();
	expect(scrubDiagnosticText(nested).endsWith("pin=[redacted]")).toBe(true);
	expect(scrubDiagnosticText(`${"a".repeat(1_000_000)}=x`)).toHaveLength(1_000_002);
	expect(scrubDiagnosticText(`${"x ".repeat(200_000)}:`)).toHaveLength(400_001);
	expect(performance.now() - started).toBeLessThan(2_000);
});
