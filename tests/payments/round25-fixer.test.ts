import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { commitEvidence, evidencePlan } from "../../src/payments/plugins/commit";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import type { OrderRecord } from "../../src/payments/plugins/order";
import { scheduleFields } from "../../src/payments/plugins/schedule";
import { FakeGateway, fakeProvider, makeInstance, settledCheckout } from "./_harness";

async function fixture(options?: Parameters<typeof makeInstance>[0]) {
	const t = await makeInstance(options);
	const id = String((await t.startCheckout({ orderReferenceId: "fixer25" })).body.providerOrderId);
	const provider = t.providers.fake;
	if (!provider) throw new Error("fixture provider missing");
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const capture = `pay_${id}`;
	const split = (low: number, high: number) =>
		new PaymentProviderError("fake", "capture copies disagree", {
			scope: "order",
			captures: [
				{
					id: capture,
					currency: "SAR",
					observations: [
						{ source: "detail", status: "captured", capturedMinor: low },
						{ source: "list", status: "paid", capturedMinor: high },
					],
				},
			],
		});
	const view = async () =>
		(await t.http("GET", `/gcc-payments/admin/orders/${id}`, { headers: t.adminHeaders })).body as {
			discrepancy?: {
				captures?: Record<
					string,
					{
						generation: string;
						decidable: { fromMinor: number; toMinor: number } | null;
						rejectable?: { fromMinor: number; toMinor: number };
						ceilingMinor: number;
						refundFloorMinor: number;
					}
				>;
			} | null;
		};
	const decide = (minor: number, generation?: string) =>
		post("resolve-capture", {
			captureId: capture,
			generation,
			capturedAmount: { currency: "SAR", amount: (minor / 100).toFixed(2) },
		});
	return { t, provider, id, capture, post, ledger, split, view, decide };
}

// Round 25, engine blocker 1 (general rule): dropped evidence always has a way back. A captured fact
// read under an older capture revision is dropped at commit; when it says something other than what
// the row books, the same write raises the incomplete-discovery marker, which keeps a read due.
it("keeps a read due when the commit drops stale capture evidence that differs from the booking", async () => {
	const m = await fixture();
	m.t.gateway.pay(m.id, 500);
	expect((await m.post("reconcile")).status).toBe(200);
	const before = evidencePlan(m.t.orderRow() as unknown as OrderRecord);
	// A dispute and its confirmation move the capture's revision on; the booking stays 500.
	vi.spyOn(m.provider, "fetchOrder")
		.mockRejectedValueOnce(m.split(500, 550))
		.mockResolvedValueOnce({
			...m.t.gateway.snapshot(m.id),
			corroboratedCaptures: [m.capture],
		});
	await m.post("reconcile");
	expect((await m.post("reconcile")).status).toBe(200);
	const row = m.t.orderRow() as unknown as OrderRecord;
	expect(m.ledger().discrepancy).toBeUndefined();
	expect(m.ledger().incompleteRead).toBeUndefined();
	const warn = vi.fn();
	const commit = (amountMinor: number) =>
		commitEvidence(
			row,
			{ id: "fake" },
			{
				facts: [{ kind: "captured", id: m.capture, amountMinor, currency: "SAR" }],
				plan: before,
			},
			{ owes: () => false, logger: { warn } },
		);
	// The same amount the row books: nothing is lost, nothing is due.
	expect(commit(500).reduced.patch).toBeNull();
	// A larger capture read under the old revision: dropped, and a read stays due.
	const dropped = commit(600);
	const written = dropped.reduced.patch?.appliedOperations;
	expect(typeof written).toBe("string");
	expect(readLedger(String(written)).incompleteRead).toBeDefined();
	expect(readLedger(String(written)).entries).toEqual(m.ledger().entries);
	const due = scheduleFields(
		{ ...row, nextReconcileAt: null },
		dropped.reduced.patch ?? {},
		new Date(),
	);
	expect(due.nextReconcileAt).toBeInstanceOf(Date);
	expect(warn.mock.calls.flat().join("\n")).toContain("keeps a provider read due");
});

// Round 25, Neon review I1: a refund recovery whose lookup freezes a refund (the order's discrepancy
// stays null) answers 409 PROVIDER_DISCREPANCY naming that refund and its generation.
it("names a refund the recovery lookup froze on its 409, with no discrepancy block", async () => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { replayableRefundWindowMs: 86400000 },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const { providerOrderId: id } = await settledCheckout(t);
	const refund = () =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
			headers: t.adminHeaders,
			body: { merchantRefundId: "frozen", totalAmount: { currency: "SAR", amount: "1.25" } },
		});
	// The first dispatch never reaches the provider, so the command's outcome stays unknown.
	gateway.refundMode = "dropped";
	expect((await refund()).status).toBe(409);
	t.ageCommands();
	const base = gateway.snapshot(id);
	const frozen = {
		kind: "refunded" as const,
		id: "re_other_frozen",
		state: "pending" as const,
		amountMinor: 5,
		currency: "SAR" as const,
		disputed: true as const,
	};
	vi.spyOn(provider, "findRefund").mockResolvedValueOnce({
		status: "inconclusive",
		reason: "the search could not single the refund out",
		order: { ...base, operations: [...(base.operations ?? []), frozen] },
	});
	const retry = await refund();
	const ledger = readLedger(String(t.orderRow().appliedOperations));
	const entry = Object.values(ledger.entries).find(
		(e) => e.kind === "refunded" && e.id === "re_other_frozen",
	);
	const generation = entry?.kind === "refunded" ? entry.money?.generation : undefined;
	expect(generation).toBeTruthy();
	expect(ledger.discrepancy).toBeUndefined();
	expect([retry.status, retry.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
	expect(retry.body.disputedRefunds).toEqual([{ refundId: "re_other_frozen", generation }]);
	expect(retry.body.commandId).toBe(readCommands(String(t.orderRow().moneyCommands))[0]?.id);
});

// Round 25, engine blocker 3: every block keeps at least one valid operator action. For each way a
// typed capture conflict's proof can fail to book (the standalone block), and for a range that only
// part of fits the order, the admin view advertises an amount that a decision then books, and the
// capture leaves the block.
it.each([
	[
		"every copy claims more than the order",
		(gross: number): [number, number] => [gross + 1, gross + 2],
		true,
	],
	[
		"the claim straddles the order amount",
		(gross: number): [number, number] => [gross - 100, gross + 100],
		false,
	],
	[
		"one copy claims far more than the order",
		(gross: number): [number, number] => [gross + 1, gross * 3],
		true,
	],
] as const)("keeps a valid capture decision when %s", async (_, range, standalone) => {
	const m = await fixture();
	const gross = Number(m.t.orderRow().amountMinor);
	const [low, high] = range(gross);
	vi.spyOn(m.provider, "fetchOrder").mockRejectedValueOnce(m.split(low, high));
	await m.post("reconcile");
	const block = m.ledger().discrepancy;
	expect(block?.captures?.[m.capture]).toBeDefined();
	if (standalone) {
		// Rewritten in round 26 (engine blocker 4): a proof larger than the order can capture is isolated
		// before the commit instead of failing it, so the block is the capture conflict itself, with the
		// provider's reason, rather than a standalone "could not be booked" block. Nothing is booked.
		expect(block?.reason).toBe("capture copies disagree");
		expect(m.t.orderRow().capturedAmountMinor).toBe(0);
	}
	const advertised = (await m.view()).discrepancy?.captures?.[m.capture];
	if (!advertised) throw new Error("the view shows no disputed capture");
	expect(advertised.ceilingMinor).toBe(gross);
	const amounts = advertised.decidable
		? [advertised.decidable.fromMinor, advertised.decidable.toMinor]
		: advertised.rejectable
			? [advertised.rejectable.fromMinor, advertised.rejectable.toMinor]
			: [];
	expect(amounts.length).toBeGreaterThan(0);
	for (const amount of amounts) expect(amount).toBeLessThanOrEqual(gross);
	// Rewritten in round 26 (engine important 5, design direction for y3): a rejection books only the
	// refund floor (0 here), never an amount up to the ceiling; a positive gross capture from a verified
	// statement is a reasoned amend-capture once the rejection stands.
	if (standalone)
		expect(advertised).toMatchObject({ decidable: null, rejectable: { fromMinor: 0, toMinor: 0 } });
	const chosen = amounts.at(-1) ?? 0;
	const answer = await m.decide(chosen, advertised.generation);
	expect(answer.status).toBe(200);
	expect(m.ledger().discrepancy?.captures?.[m.capture]).toBeUndefined();
	expect(m.t.orderRow().capturedAmountMinor).toBe(chosen);
	const decision = m.ledger().captureDecisions?.at(-1);
	expect(decision).toMatchObject({ provenMinor: low, claimedMinor: high });
	if (standalone)
		expect(decision).toMatchObject({
			rejectedEvidence: true,
			ceilingMinor: gross,
			refundFloorMinor: 0,
		});
	// The rejected evidence, read again, is inside the range the decision reviewed: final.
	vi.spyOn(m.provider, "fetchOrder").mockRejectedValueOnce(m.split(low, high));
	await m.post("reconcile");
	expect(m.ledger().discrepancy?.captures?.[m.capture]).toBeUndefined();
	expect(m.t.orderRow().capturedAmountMinor).toBe(chosen);
});

// Extended in round 26 (engine blocker 3): refunds can put the floor above every copy's claim. When
// settled refunds alone need more than any claim, nothing an operator releases changes that: the view
// advertises the floor-preserving rejection, and that decision books the floor and ends the block.
// When the excess is a reservation that can still be released (a refund dispatched but not settled),
// the view names the releasable amount instead, the decision is refused with it, and releasing the
// reservation (the refund fails) brings a decidable range back.
// Changed in round 27 (engine blocker 6): a refund the provider itself still shows pending is not a
// reservation an operator can release (resolving it leaves the hold until the provider settles it), so
// it too leaves the floor-preserving rejection, never a 409 that asks for a release. The provider then
// failing the refund releases it and brings a decidable range back.
it.each([
	["settled", "succeeded"],
	["provider-held", "pending"],
] as const)("keeps a valid capture decision when a %s refund floor is above every claim", async (_, mode) => {
	const m = await fixture();
	const gross = Number(m.t.orderRow().amountMinor);
	m.t.gateway.pay(m.id, 600);
	expect((await m.post("reconcile")).status).toBe(200);
	m.t.gateway.refundMode = mode;
	const refund = await m.post("refund", {
		merchantRefundId: "floor-26",
		totalAmount: { currency: "SAR", amount: "5.00" },
	});
	expect(refund.status).toBe(200);
	vi.spyOn(m.provider, "fetchOrder").mockRejectedValueOnce(m.split(100, 300));
	await m.post("reconcile");
	const advertised = (await m.view()).discrepancy?.captures?.[m.capture] as
		| (NonNullable<
				NonNullable<Awaited<ReturnType<typeof m.view>>["discrepancy"]>["captures"]
		  >[string] & { shortfallMinor?: number; releasableMinor?: number })
		| undefined;
	if (!advertised) throw new Error("the view shows no disputed capture");
	expect(advertised).toMatchObject({ decidable: null, refundFloorMinor: 500, ceilingMinor: gross });
	if (mode === "succeeded") {
		expect(advertised.rejectable).toEqual({ fromMinor: 500, toMinor: 500 });
		expect(advertised.shortfallMinor).toBeUndefined();
		const answer = await m.decide(500, advertised.generation);
		expect(answer.status).toBe(200);
		expect(m.ledger().discrepancy?.captures?.[m.capture]).toBeUndefined();
		expect(m.t.orderRow().capturedAmountMinor).toBe(500);
		expect(m.t.orderRow().refundedAmountMinor).toBe(500);
		expect(m.ledger().captureDecisions?.at(-1)).toMatchObject({
			rejectedEvidence: true,
			refundFloorMinor: 500,
			provenMinor: 100,
			claimedMinor: 300,
		});
		// The rejected evidence, read again, stays reviewed.
		vi.spyOn(m.provider, "fetchOrder").mockRejectedValueOnce(m.split(100, 300));
		await m.post("reconcile");
		expect(m.ledger().discrepancy?.captures?.[m.capture]).toBeUndefined();
		expect(m.t.orderRow().capturedAmountMinor).toBe(500);
		return;
	}
	expect(advertised.rejectable).toEqual({ fromMinor: 500, toMinor: 500 });
	expect(advertised.shortfallMinor).toBeUndefined();
	expect(advertised.releasableMinor).toBeUndefined();
	const refused = await m.decide(300, advertised.generation);
	expect([refused.status, refused.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	expect(String(refused.body.message)).toContain("still open at the provider");
	// The provider releases the reservation: it reports the refund failed.
	const refundId = m.t.gateway.snapshot(m.id).operations?.find((op) => op.kind === "refunded")?.id;
	if (!refundId) throw new Error("the gateway holds no refund");
	m.t.gateway.settleRefund(m.id, refundId, "failed");
	expect((await m.post("reconcile")).status).toBe(200);
	expect(m.t.orderRow().refundedAmountMinor).toBe(0);
	const after = (await m.view()).discrepancy?.captures?.[m.capture];
	if (after) {
		expect(after.decidable).not.toBeNull();
		const chosen = after.decidable?.toMinor ?? 0;
		expect((await m.decide(chosen, after.generation)).status).toBe(200);
		expect(m.t.orderRow().capturedAmountMinor).toBe(chosen);
	}
	expect(m.ledger().discrepancy?.captures?.[m.capture]).toBeUndefined();
});

it("refuses an amount outside the advertised rejection range", async () => {
	const m = await fixture();
	const gross = Number(m.t.orderRow().amountMinor);
	vi.spyOn(m.provider, "fetchOrder").mockRejectedValueOnce(m.split(gross + 1, gross + 2));
	await m.post("reconcile");
	const generation = m.ledger().discrepancy?.captures?.[m.capture]?.generation;
	const above = await m.decide(gross + 1, generation);
	expect([above.status, above.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	expect(m.ledger().discrepancy?.captures?.[m.capture]).toBeDefined();
});

/** Every TypeScript file under `dir`. */
function sources(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const file = join(dir, name);
		if (statSync(file).isDirectory()) return sources(file);
		return file.endsWith(".ts") ? [file] : [];
	});
}

/** `text` without comments, so a name a comment mentions is not a use. */
function code(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * The local names `text` binds to `symbol` exported by a module whose path ends in `module`: named
 * imports (aliased or not) and re-exports, plus every `namespace.symbol` use of a namespace import.
 */
function bindings(text: string, module: string, symbol: string): string[] {
	const found: string[] = [];
	const from = (spec: string) => spec.endsWith(`/${module}`) || spec.endsWith(`/${module}.ts`);
	for (const match of text.matchAll(
		/(?:import|export)\s+(type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g,
	)) {
		if (!from(match[3] ?? "")) continue;
		for (const part of (match[2] ?? "").split(",")) {
			const [name, alias] = part
				.trim()
				.replace(/^type\s+/, "")
				.split(/\s+as\s+/);
			if (name === symbol) found.push(alias ?? name);
		}
	}
	for (const match of text.matchAll(/import\s+\*\s+as\s+(\w+)\s+from\s*["']([^"']+)["']/g))
		if (from(match[2] ?? "") && new RegExp(`\\b${match[1]}\\.${symbol}\\b`).test(text))
			found.push(`${match[1]}.${symbol}`);
	for (const match of text.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g))
		if (from(match[1] ?? "") && new RegExp(`\\b${symbol}\\b`).test(text)) found.push(symbol);
	return found;
}

// Round 25, engine review nit: the one-writer guard checks imported symbols, so an aliased import
// (`import { reduceFacts as r }`), a namespace import or a re-export cannot get around it.
it("keeps the reducer and the block writers behind the commit, by imported symbol", () => {
	const root = join(__dirname, "../../src/payments");
	const importers = (module: string, symbol: string) =>
		sources(root)
			.filter((file) => bindings(code(readFileSync(file, "utf8")), module, symbol).length > 0)
			.map((file) => relative(root, file))
			.sort();
	expect(importers("order", "reduceFacts")).toEqual(["plugins/commit.ts"]);
	expect(importers("discrepancy", "blockPatch")).toEqual(["plugins/commit.ts"]);
	expect(importers("discrepancy", "raiseDiscrepancy")).toEqual([]);
	// The guard itself: an alias and a namespace import are both caught.
	expect(bindings(`import { reduceFacts as r } from "./order";`, "order", "reduceFacts")).toEqual([
		"r",
	]);
	expect(
		bindings(`import * as o from "./order"; o.reduceFacts(x);`, "order", "reduceFacts"),
	).toEqual(["o.reduceFacts"]);
});

// Round 25, Neon review I1 and engine important 7: every 409 PROVIDER_DISCREPANCY is built by one
// helper from the freshest row (`providerDiscrepancy`), so it always names the disputed refunds.
it("constructs PROVIDER_DISCREPANCY in one helper only", () => {
	const root = join(__dirname, "../../src/payments");
	const files = sources(root).map((file) => ({
		file: relative(root, file),
		text: code(readFileSync(file, "utf8")),
	}));
	// The quoted code appears only in the helper's module (its construction and its recognizer).
	expect(
		files.filter(({ text }) => /["'`]PROVIDER_DISCREPANCY["'`]/.test(text)).map((f) => f.file),
	).toEqual(["plugins/discrepancy.ts"]);
	const discrepancy = files.find(({ file }) => file === "plugins/discrepancy.ts")?.text ?? "";
	expect(discrepancy.match(/code:\s*["']PROVIDER_DISCREPANCY["']/g)).toHaveLength(1);
	const helper = discrepancy.slice(discrepancy.indexOf("export function providerDiscrepancy("));
	expect(helper.slice(0, helper.indexOf("\n}\n"))).toMatch(/code:\s*["']PROVIDER_DISCREPANCY["']/);
	// No module spells the code through the catalogue to build its own error.
	expect(
		files
			.filter(({ text }) =>
				/PAYMENT_ERROR_CODES\.PROVIDER_DISCREPANCY|codes\.PROVIDER_DISCREPANCY/.test(text),
			)
			.map((f) => f.file),
	).toEqual(["plugins/discrepancy.ts"]);
	// The removed engine builder stays removed (the adapters' own typed-error helpers share its name).
	expect(
		files
			.filter(({ file, text }) => file.startsWith("plugins/") && /\bdiscrepancyError\b/.test(text))
			.map((f) => f.file),
	).toEqual([]);
});
