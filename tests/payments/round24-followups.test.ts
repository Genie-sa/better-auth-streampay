/**
 * Round 24 follow-ups beyond the reviewers' ports: the partial-extension token across decision owners
 * (engine blocker 3 and w5), the stored settled figure of a frozen refund (live run N13-4), the
 * disputed refunds a 409 names (N13-3), when a decided capture reopens (N13-1), and the single
 * writer of evidence (engine review, structural root cause).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentOrderOpenRefund } from "../../src/payments/core/types";
import { readLedger } from "../../src/payments/plugins/ledger";
import { makeInstance } from "./_harness";

type Instance = Awaited<ReturnType<typeof makeInstance>>;
function providerOf(t: Instance) {
	const p = t.providers.fake;
	if (!p) throw new Error("missing fixture provider");
	return p;
}
function post(t: Instance, id: string, action: string, body: Record<string, unknown> = {}) {
	return t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, {
		headers: t.adminHeaders,
		body,
	});
}
async function openRefund(t: Instance, id: string, refundId: string) {
	const read = await t.http("GET", `/gcc-payments/admin/orders/${id}`, {
		headers: t.adminHeaders,
	});
	const refunds = (read.body as { openRefunds?: PaymentOrderOpenRefund[] }).openRefunds ?? [];
	return refunds.find((refund) => refund.refundId === refundId);
}
/** The order's stored ledger JSON, as tools that read the column see it. */
function storedEntries(t: Instance): Record<string, Record<string, unknown>> {
	const parsed = JSON.parse(String(t.orderRow().appliedOperations)) as {
		entries: Record<string, Record<string, unknown>>;
	};
	return parsed.entries;
}

it("lists a block-held partial decision the ledger books settled, and its token extends it", async () => {
	// Engine blocker 3 and w5: the decision lives on the block while the ledger books the native
	// success. The order view names the effective claim, what the order actually reserves, and the
	// token of the decision's owner; that token works on the next POST, and the clearing write fits.
	const t = await makeInstance(),
		p = providerOf(t);
	const id = String(
		(await t.startCheckout({ orderReferenceId: "owner-token" })).body.providerOrderId,
	);
	t.gateway.pay(id, 200);
	expect((await post(t, id, "reconcile")).status).toBe(200);
	const raise = async (amountMinor: number) => {
		vi.spyOn(p, "fetchOrder").mockRejectedValueOnce(
			new PaymentProviderError("fake", "rejected sibling", {
				discrepancy: true,
				evidence: [
					{
						operation: {
							kind: "refunded",
							id: "r",
							currency: "SAR",
							amountMinor,
							state: "pending",
						},
						source: "list",
					},
				],
			}),
		);
		await post(t, id, "reconcile");
	};
	const resolve = (generation?: string) =>
		post(t, id, "resolve-refund", {
			refundId: "r",
			settledAmount: { currency: "SAR", amount: "0.25" },
			generation,
		});
	await raise(125);
	expect((await resolve()).status).toBe(200);
	vi.spyOn(p, "fetchRefund").mockResolvedValue({
		kind: "refunded",
		id: "r",
		currency: "SAR",
		amountMinor: 25,
		state: "succeeded",
	});
	expect((await post(t, id, "verify-refunds", { refundIds: ["r"] })).status).toBe(200);
	await raise(400);
	const listed = await openRefund(t, id, "r");
	expect(listed).toMatchObject({
		requestedMinor: 400,
		settledMinor: 25,
		reservedMinor: 0,
		coveredMinor: 125,
		uncoveredMinor: 0,
	});
	const token = listed?.generation;
	expect(token).toMatch(/@400$/);
	const extended = await resolve(token);
	expect([extended.status, extended.body.refund]).toEqual([200, "updated"]);
	// An exact retry on the same token changes nothing.
	expect((await resolve(token)).body.refund).toBe("unchanged");
	expect(await openRefund(t, id, "r")).toBeUndefined();
	// The clearing write books the held decision over the claim it now covers.
	const base = t.gateway.snapshot(id);
	vi.spyOn(p, "fetchOrder").mockResolvedValue({
		...base,
		refundedAmountMinor: 25,
		operations: [
			...(base.operations ?? []),
			{ kind: "refunded", id: "r", currency: "SAR", amountMinor: 25, state: "succeeded" },
		],
	});
	expect((await post(t, id, "reconcile")).status).toBe(200);
	const row = t.orderRow();
	expect([row.refundedAmountMinor, row.pendingRefundAmountMinor]).toEqual([25, 0]);
	expect(readLedger(String(row.appliedOperations)).discrepancy).toBeUndefined();
});

it("stores a frozen refund's settled figure as its floor, beside the provider's own report", async () => {
	// Live run N13-4: the stored entry's `succeeded` is what the order books settled, so a tool that
	// sums the stored entries agrees with the order. The provider's report stays under `reported`,
	// and reading the ledger restores it, so every rule sees the same evidence as before.
	const t = await makeInstance(),
		p = providerOf(t);
	const id = String(
		(await t.startCheckout({ orderReferenceId: "frozen-floor" })).body.providerOrderId,
	);
	t.gateway.pay(id, 500);
	expect((await post(t, id, "reconcile")).status).toBe(200);
	const base = t.gateway.snapshot(id);
	vi.spyOn(p, "fetchOrder").mockResolvedValue({
		...base,
		refundedAmountMinor: 5,
		operations: [
			...(base.operations ?? []),
			{
				kind: "refunded",
				id: "r",
				currency: "SAR",
				amountMinor: 5,
				state: "succeeded",
				disputed: true,
			},
		],
	});
	expect((await post(t, id, "reconcile")).status).toBe(200);
	const key = Object.keys(storedEntries(t)).find((k) => k.endsWith(":refunded:r")) ?? "";
	const sumStored = () =>
		Object.values(storedEntries(t)).reduce(
			(sum, entry) =>
				sum + ((entry.succeeded as { amountMinor?: number } | undefined)?.amountMinor ?? 0),
			0,
		);
	expect(t.orderRow().refundedAmountMinor).toBe(0);
	expect(t.orderRow().pendingRefundAmountMinor).toBe(5);
	expect(storedEntries(t)[key]?.succeeded).toBeUndefined();
	expect(storedEntries(t)[key]?.reported).toEqual({ succeeded: { amountMinor: 5 } });
	expect(sumStored()).toBe(0);
	// Read through the ledger, the provider's report is the entry's evidence again.
	const entry = readLedger(String(t.orderRow().appliedOperations)).entries[key];
	expect(entry?.kind === "refunded" ? entry.succeeded?.amountMinor : undefined).toBe(5);
	// The operator confirms the 5 settled: the floor is 5, and the stored figure follows it.
	const generation = (await openRefund(t, id, "r"))?.generation;
	const decided = await post(t, id, "resolve-refund", {
		refundId: "r",
		settledAmount: { currency: "SAR", amount: "0.05" },
		generation,
	});
	expect(decided.status).toBe(200);
	expect(t.orderRow().refundedAmountMinor).toBe(5);
	expect(storedEntries(t)[key]?.succeeded).toEqual({ amountMinor: 5 });
	expect(storedEntries(t)[key]?.reported).toBeUndefined();
	expect(sumStored()).toBe(5);
});

it("names every disputed refund and its generation on the 409 a dispute raises", async () => {
	// Live run N13-3: a dispute alone blocks new refunds while the order's `discrepancy` is null; the
	// 409 names the refund and the generation `resolve-refund` needs.
	const t = await makeInstance(),
		p = providerOf(t);
	const id = String(
		(await t.startCheckout({ orderReferenceId: "named-dispute" })).body.providerOrderId,
	);
	t.gateway.pay(id, 500);
	expect((await post(t, id, "reconcile")).status).toBe(200);
	const base = t.gateway.snapshot(id);
	vi.spyOn(p, "fetchOrder").mockResolvedValue({
		...base,
		operations: [
			...(base.operations ?? []),
			{
				kind: "refunded",
				id: "r",
				currency: "SAR",
				amountMinor: 5,
				state: "pending",
				disputed: true,
			},
		],
	});
	expect((await post(t, id, "reconcile")).status).toBe(200);
	const view = await t.http("GET", `/gcc-payments/admin/orders/${id}`, { headers: t.adminHeaders });
	expect(view.body.discrepancy).toBeNull();
	const generation = (await openRefund(t, id, "r"))?.disputed?.generation;
	expect(generation).toBeTruthy();
	const refused = await post(t, id, "refund", {
		merchantRefundId: "blocked",
		totalAmount: { currency: "SAR", amount: "1.00" },
	});
	expect(refused.status).toBe(409);
	expect(refused.body.code).toBe("PROVIDER_DISCREPANCY");
	expect(refused.body.disputedRefunds).toEqual([{ refundId: "r", generation }]);
});

it("reopens a decided capture only for a read above the claim the operator reviewed", async () => {
	// Live run N13-1: a decision below the provider's later reads stays final while those reads show
	// the claim the operator reviewed (`captureDecisions[].claimedMinor`); a larger claim reopens it.
	const t = await makeInstance(),
		p = providerOf(t);
	const id = String(
		(await t.startCheckout({ orderReferenceId: "reviewed-claim" })).body.providerOrderId,
	);
	const captureId = `pay_${id}`;
	t.gateway.pay(id, 300);
	expect((await post(t, id, "reconcile")).status).toBe(200);
	const base = t.gateway.snapshot(id);
	const read = (amountMinor: number) => ({
		...base,
		capturedAmountMinor: amountMinor,
		operations: [
			{ kind: "captured" as const, id: captureId, currency: "SAR" as const, amountMinor },
		],
	});
	const range = () =>
		readLedger(String(t.orderRow().appliedOperations)).discrepancy?.captures?.[captureId];
	const reads = vi.spyOn(p, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "two capture copies", {
			captures: [
				{
					id: captureId,
					currency: "SAR",
					observations: [
						{ source: "list", status: "paid", capturedMinor: 500 },
						{ source: "detail", status: "captured", capturedMinor: 300 },
					],
				},
			],
		}),
	);
	await post(t, id, "reconcile");
	expect([range()?.provenMinor, range()?.claimedMinor]).toEqual([300, 500]);
	const decided = await post(t, id, "resolve-capture", {
		captureId,
		generation: range()?.generation,
		capturedAmount: { currency: "SAR", amount: "3.00" },
	});
	expect(decided.status).toBe(200);
	expect(range()).toBeUndefined();
	// The claim the operator reviewed, read again: final.
	reads.mockResolvedValue(read(500));
	expect((await post(t, id, "reconcile")).status).toBe(200);
	expect(range()).toBeUndefined();
	expect(t.orderRow().capturedAmountMinor).toBe(300);
	// A claim above it reopens the decision, from the decided amount to the new claim.
	reads.mockResolvedValue(read(600));
	await post(t, id, "reconcile");
	expect([range()?.provenMinor, range()?.claimedMinor]).toEqual([300, 600]);
	expect(t.orderRow().capturedAmountMinor).toBe(300);
});

/** Every TypeScript file under `dir`, relative to the package root. */
function sources(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const file = join(dir, name);
		if (statSync(file).isDirectory()) return sources(file);
		return file.endsWith(".ts") ? [file] : [];
	});
}

it("keeps one writer of provider evidence: reducers and block writers run only through the commit", () => {
	// Engine review, structural root cause: every evidence-consuming write goes through
	// `commitEvidence` (or `commitBlock`) in `plugins/commit.ts`, with a plan taken before the read's
	// I/O. A new direct caller of the reducer or of a block writer fails this test.
	const root = join(__dirname, "../../src/payments");
	const callers = (pattern: RegExp) =>
		sources(root)
			.filter((file) => pattern.test(readFileSync(file, "utf8")))
			.map((file) => relative(root, file))
			.sort();
	// The reducer: defined in order.ts, called only by the commit.
	expect(callers(/\breduceFacts\(/)).toEqual(["plugins/commit.ts", "plugins/order.ts"]);
	// The block writers: defined in discrepancy.ts, called only by the commit.
	expect(callers(/\b(raiseDiscrepancy|blockPatch)\(/)).toEqual([
		"plugins/commit.ts",
		"plugins/discrepancy.ts",
	]);
	// The pure block join is shared with the model tests, never with another writer.
	expect(callers(/\bwithDiscrepancy\(/)).toEqual(["plugins/discrepancy.ts"]);
	// The removed direct writer stays removed.
	expect(callers(/\brecordDiscrepancy\b/)).toEqual([]);
	// The plan is required wherever the commit is entered.
	const commit = readFileSync(join(root, "plugins/commit.ts"), "utf8");
	expect(commit).toMatch(/plan: EvidencePlan;/);
	expect(commit).not.toMatch(/plan\?: EvidencePlan/);
});
