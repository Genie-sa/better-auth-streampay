import { describe, expect, it } from "vitest";
import type { PaymentOrderState } from "../../../src/payments/core/types";
import {
	commandInputHash,
	createReturnToken,
	deriveIdempotencyKey,
	hashReturnToken,
	RETURN_TOKEN_PATTERN,
	returnTokenFor,
} from "../../../src/payments/plugins/command-input";
import { readCallbacks, readCommands } from "../../../src/payments/plugins/journals";
import { type Ledger, readLedger, writeLedger } from "../../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundAllowanceUsed,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { snapshotFacts } from "../../../src/payments/plugins/reconcile";
import { statusVoidId } from "../../../src/payments/plugins/snapshot";
import { makeInstance, paidOrder, sar } from "../_harness";

const provider = { id: "fake" };
const options = {
	owes: () => true,
	logger: { warn: () => undefined },
	now: new Date("2026-01-01T00:00:00Z"),
};

function order(overrides: Partial<OrderRecord> = {}): OrderRecord {
	return {
		id: "o1",
		provider: "fake",
		orderReferenceId: "ref",
		providerOrderId: "ord",
		status: "new",
		amountMinor: 10000,
		currency: "SAR",
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		pendingRefundAmountMinor: 0,
		voidedAmountMinor: 0,
		canceledAmountMinor: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	};
}

/** Applies facts the way the store does: patch onto the row. */
function apply(row: OrderRecord, facts: OrderFact[]): OrderRecord {
	const { patch } = reduceFacts(row, provider, facts, options);
	return patch ? ({ ...row, ...patch, version: (row.version ?? 0) + 1 } as OrderRecord) : row;
}

const capture: OrderFact = { kind: "captured", id: "pay_1", amountMinor: 10000, currency: "SAR" };
const paid = () => apply(order(), [capture]);

function refundFact(amountMinor: number, id = "re_1"): OrderFact {
	return { kind: "refund", id, amountMinor, currency: "SAR", state: "succeeded" };
}

function owed(row: OrderRecord) {
	return readCallbacks(row.callbacks).owed;
}

function owedTypes(row: OrderRecord): string[] {
	return owed(row).map((c) => c.type);
}

function voidAnnouncements(row: OrderRecord): unknown[] {
	return owed(row)
		.filter((c) => c.type === "voided")
		.map((c) => ("amountMinor" in c ? c.amountMinor : undefined));
}

describe("reduceFacts", () => {
	it("records a capture once however often it is applied", () => {
		const once = paid();
		expect(once).toMatchObject({ status: "fully_captured", capturedAmountMinor: 10000 });
		expect(reduceFacts(once, provider, [capture], options).patch).toBeNull();
	});

	it("ignores a status regression", () => {
		expect(
			reduceFacts(paid(), provider, [{ kind: "status", status: "expired" }], options).patch,
		).toBeNull();
	});

	it("reserves a pending refund, then settles it into refunded money", () => {
		const pending = apply(paid(), [
			{ kind: "refund", id: "re_1", amountMinor: 4000, currency: "SAR", state: "pending" },
		]);
		expect(pending).toMatchObject({ pendingRefundAmountMinor: 4000, refundedAmountMinor: 0 });
		expect(refundableMinor(pending)).toBe(6000);
		const settled = apply(pending, [refundFact(4000)]);
		expect(settled).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 4000,
			status: "partially_refunded",
		});
		expect(refundableMinor(settled)).toBe(6000);
	});

	it("releases the reserved amount when a refund fails with amount 0", () => {
		const pending = apply(paid(), [
			{ kind: "refund", id: "re_1", amountMinor: 4000, currency: "SAR", state: "unknown" },
		]);
		const failed = apply(pending, [
			{ kind: "refund", id: "re_1", amountMinor: 0, currency: "SAR", state: "failed" },
		]);
		expect(failed).toMatchObject({ pendingRefundAmountMinor: 0, refundedAmountMinor: 0 });
		expect(refundableMinor(failed)).toBe(10000);
		expect(refundAllowanceUsed(failed)).toBe(false);
		expect(owed(failed).at(-1)).toMatchObject({ type: "refundFailed", amountMinor: 4000 });
	});

	it("never moves settled refund money back on a later failure report", () => {
		const after = apply(apply(paid(), [refundFact(4000)]), [
			{ kind: "refund", id: "re_1", amountMinor: 0, currency: "SAR", state: "failed" },
		]);
		expect(after.refundedAmountMinor).toBe(4000);
	});

	it("counts a partial refund against a single-refund allowance", () => {
		expect(refundAllowanceUsed(apply(paid(), [refundFact(100, "pay_1:refund")]))).toBe(true);
	});

	it("refuses a refund that would exceed the captured balance", () => {
		expect(() => reduceFacts(paid(), provider, [refundFact(10001)], options)).toThrow(/exceed/);
	});

	it("records a void after capture without erasing the capture", () => {
		const voided = apply(order(), [
			capture,
			{ kind: "voided", id: "pay_1:void", amountMinor: 10000 },
		]);
		expect(voided).toMatchObject({
			status: "voided",
			capturedAmountMinor: 10000,
			voidedAmountMinor: 10000,
		});
		expect(refundableMinor(voided)).toBe(0);
		expect(
			reduceFacts(voided, provider, [capture, { kind: "voided", id: "pay_1:void" }], options).patch,
		).toBeNull();
	});

	it("releases an uncaptured authorisation on void", () => {
		const authorised = apply(order(), [{ kind: "status", status: "authorised" }]);
		expect(apply(authorised, [{ kind: "voided", id: "auth_1" }])).toMatchObject({
			status: "voided",
			canceledAmountMinor: 10000,
			voidedAmountMinor: 0,
		});
	});

	it("rejects money in another currency", () => {
		expect(() =>
			reduceFacts(order(), provider, [{ ...capture, currency: "USD" }], options),
		).toThrow(/USD/);
	});

	it("retains previously recorded capture columns without an attempt balance journal", async () => {
		const { t, id } = await paidOrder({ ref: "existing-money" });
		await t.webhook({ type: "updated", orderId: id });
		expect(t.orderRow("existing-money").capturedAmountMinor).toBe(10000);
	});

	it("owes callbacks with stable IDs", () => {
		expect(owed(paid())).toEqual([
			expect.objectContaining({ id: "fake:captured:pay_1", type: "captured" }),
			expect.objectContaining({ id: "fake:ref:v1:status", type: "statusChange" }),
		]);
	});
});

describe("reduceFacts validation", () => {
	it("refuses a 9000 refund against a 1000 partial capture", () => {
		const partial = apply(order(), [{ ...capture, amountMinor: 1000 }]);
		expect(partial.status).toBe("partially_captured");
		expect(() => reduceFacts(partial, provider, [refundFact(9000)], options)).toThrow(/exceed/);
	});

	it("counts a refund reported after a full void first; the void books what remains", () => {
		const voided = apply(order(), [
			capture,
			{ kind: "voided", id: "pay_1:void", amountMinor: 10000 },
		]);
		const after = apply(voided, [refundFact(1000)]);
		expect(after).toMatchObject({
			status: "voided",
			refundedAmountMinor: 1000,
			voidedAmountMinor: 9000,
		});
		expect(refundableMinor(after)).toBe(0);
	});

	it("accepts a capture and its refund in either order within one batch", () => {
		for (const facts of [
			[capture, refundFact(4000)],
			[refundFact(4000), capture],
		]) {
			expect(apply(order(), facts)).toMatchObject({
				status: "partially_refunded",
				capturedAmountMinor: 10000,
				refundedAmountMinor: 4000,
			});
		}
	});

	it("never lets a stale terminal status hide money captured in the same batch", () => {
		const row = apply(order(), [
			{ kind: "status", status: "canceled" },
			{ ...capture, amountMinor: 2500 },
		]);
		expect(row).toMatchObject({ status: "partially_captured", capturedAmountMinor: 2500 });
		expect(owedTypes(row)).not.toContain("canceled");
	});

	it("derives the final status from the balances, not from the last status fact", () => {
		const row = apply(paid(), [refundFact(10000), { kind: "status", status: "authorised" }]);
		expect(row).toMatchObject({ status: "fully_refunded", refundedAmountMinor: 10000 });
	});

	it("holds one total per order: captures beyond the order amount are refused", () => {
		const second: OrderFact = {
			kind: "captured",
			id: "pay_2",
			amountMinor: 10000,
			currency: "SAR",
		};
		expect(() => reduceFacts(paid(), provider, [second], options)).toThrow(/exceed/);
	});
});

describe("Moyasar voids (void-only operations)", () => {
	it("records a void with no capture as voided with zero money and no capture callback", () => {
		const row = apply(order(), [{ kind: "voided", id: "pay_1:void", amountMinor: 10000 }]);
		expect(row).toMatchObject({
			status: "voided",
			capturedAmountMinor: 0,
			voidedAmountMinor: 0,
			refundedAmountMinor: 0,
		});
		expect(owedTypes(row)).not.toContain("captured");
		expect(refundableMinor(row)).toBe(0);
	});

	it("clamps a void-only operation to the money actually captured", () => {
		const partial = apply(order(), [{ ...capture, amountMinor: 4000 }]);
		// Moyasar reports the void at the payment's amount, not at what was captured.
		const voided = apply(partial, [{ kind: "voided", id: "pay_1:void", amountMinor: 10000 }]);
		expect(voided).toMatchObject({
			status: "voided",
			capturedAmountMinor: 4000,
			voidedAmountMinor: 4000,
			canceledAmountMinor: 6000,
		});
		expect(refundableMinor(voided)).toBe(0);
	});

	it("books a void reported after a refund on what the payment still holds, keeping both", () => {
		const refunded = apply(paid(), [refundFact(3000)]);
		const after = apply(refunded, [{ kind: "voided", id: "pay_1:void", amountMinor: 10000 }]);
		expect(after).toMatchObject({
			status: "voided",
			refundedAmountMinor: 3000,
			voidedAmountMinor: 7000,
		});
		expect(refundableMinor(after)).toBe(0);
	});

	it("names a status-only void apart from the capture that shares the payment ID", () => {
		const remote: PaymentOrderState = {
			raw: {},
			providerOrderId: "payment",
			status: "voided",
			totalAmount: { currency: "SAR", amount: "100.00" },
			capturedAmountMinor: 10000,
			refundedAmountMinor: 0,
			operations: [{ id: "payment", kind: "captured", currency: "SAR", amountMinor: 10000 }],
		};
		const row = order({
			providerOrderId: "payment",
			status: "fully_captured",
			capturedAmountMinor: 10000,
		});
		const voids = snapshotFacts(row, remote).filter((fact) => fact.kind === "voided");
		expect(voids).toEqual([{ kind: "voided", id: statusVoidId("payment") }]);
		expect(statusVoidId("payment")).not.toBe("payment");
	});
});

describe("callbacks carry totals; voids are one order total", () => {
	it("announces exactly the final void when a sparse void is later quantified under another ID", () => {
		const first = apply(paid(), [{ kind: "voided", id: "payment" }]);
		const final = apply(first, [{ kind: "voided", id: "reversal", amountMinor: 10000 }]);
		expect(final.voidedAmountMinor).toBe(10000);
		expect(voidAnnouncements(final)).toEqual([10000]);
	});

	it("announces a reversal later overlapped by a refund as a negative change", () => {
		const voided = apply(paid(), [{ kind: "voided", id: "payment" }]);
		const overlapped = apply(voided, [refundFact(3000, "dashboard")]);
		expect([overlapped.voidedAmountMinor, overlapped.refundedAmountMinor]).toEqual([7000, 3000]);
		expect(voidAnnouncements(overlapped)).toEqual([10000, -3000]);
		const callbacks = owed(overlapped);
		expect(new Set(callbacks.map((c) => c.id)).size).toBe(callbacks.length);
		expect(callbacks.at(-1)?.totals).toEqual({
			capturedAmountMinor: 10000,
			refundedAmountMinor: 3000,
			voidedAmountMinor: 7000,
		});
	});

	it("hands every merchant callback the order's booked totals after its write", async () => {
		const { t, admin } = await paidOrder({ ref: "totals" });
		expect(t.callbacksOf("onCaptured")[0]?.ctx.totals).toEqual({
			capturedAmountMinor: 10000,
			refundedAmountMinor: 0,
			voidedAmountMinor: 0,
		});
		await admin("refund", { merchantRefundId: "ours", totalAmount: sar(3000) });
		expect(t.callbacksOf("onRefunded")[0]?.ctx.totals).toEqual({
			capturedAmountMinor: 10000,
			refundedAmountMinor: 3000,
			voidedAmountMinor: 0,
		});
	});

	it("delivers one delta per booking across independent failures and repeated webhook reads", async () => {
		const { t, gateway, id } = await paidOrder({ ref: "three-deltas" });
		gateway
			.order(id)
			.operations.push(
				{ id: "a", kind: "refunded", currency: "SAR", state: "pending", amountMinor: 1000 },
				{ id: "b", kind: "refunded", currency: "SAR", state: "pending", amountMinor: 2000 },
			);
		gateway.voidPayment(id);
		async function readTwice() {
			for (let pass = 0; pass < 2; pass++) {
				expect((await t.webhook({ type: "updated", orderId: id })).status).toBe(200);
			}
		}
		await readTwice();
		gateway.settleRefund(id, "a", "failed");
		await readTwice();
		gateway.settleRefund(id, "b", "failed");
		await readTwice();
		const callbacks = t.callbacksOf("onVoided");
		expect(callbacks.map((c) => c.ctx.event)).toEqual(
			[7000, 1000, 2000].map((amountMinor) => expect.objectContaining({ amountMinor })),
		);
		expect(new Set(callbacks.map((c) => c.ctx.callbackId)).size).toBe(3);
		expect(t.orderRow("three-deltas").voidedAmountMinor).toBe(10000);
	});
});

describe("status is a pure function of the facts", () => {
	it("gives closed precedence over refunds and captures, and voided precedence over closed", () => {
		const close: OrderFact = { kind: "status", status: "closed" };
		for (const money of [[], [refundFact(3000)], [refundFact(10000)]]) {
			expect(apply(apply(paid(), money), [close]).status).toBe("closed");
			expect(apply(apply(paid(), [close]), money).status).toBe("closed");
		}
		const reversal: OrderFact = { kind: "voided", id: "payment" };
		expect(apply(apply(paid(), [close]), [reversal]).status).toBe("voided");
		expect(apply(apply(paid(), [reversal]), [close]).status).toBe("voided");
	});

	it("lets verified money outrank an earlier expiry", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "lc-exp" });
		const providerOrderId = String(res.body.providerOrderId);
		t.gateway.setStatus(providerOrderId, "expired");
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("lc-exp").status).toBe("expired");
		t.gateway.pay(providerOrderId);
		await t.webhook({ type: "paid", orderId: providerOrderId });
		expect(t.orderRow("lc-exp").status).toBe("fully_captured");
	});
});

describe("stored format", () => {
	it("refuses the retired array ledger and pre-ID command formats", () => {
		expect(() => readLedger(JSON.stringify(["fake:voided:native"]))).toThrow();
		const withoutId = {
			key: JSON.stringify(["refund", "old"]),
			hash: "hash-old",
			state: "pending",
			operation: "refund",
			providerOrderId: "payment",
			amountMinor: 3000,
			currency: "SAR",
			reference: "old",
			requestKey: "old",
			reservedAt: 1,
		};
		expect(() => readCommands(JSON.stringify([withoutId]))).toThrow();
		// Rows from a pre-release build stop money from moving instead of reading as empty.
		const ledger = {
			entries: {
				"test:refunded:r": { kind: "refunded", id: "r", failed: { amounts: [0], requestKey: "k" } },
			},
		};
		const outbox = {
			owed: [
				{
					id: "test:captured:c",
					type: "captured",
					currency: "SAR",
					operationId: "c",
					amountMinor: 10000,
				},
			],
		};
		expect(() => readLedger(JSON.stringify(ledger))).toThrow(/pre-release build/);
		expect(() => readCallbacks(JSON.stringify(outbox))).toThrow(/pre-release build/);
	});

	it("stores retained refund evidence and the incomplete-discovery marker canonically and strictly", () => {
		const succeeded = (amountMinor: number) => ({ state: "succeeded" as const, amountMinor });
		const pending = (amountMinor: number) => ({ state: "pending" as const, amountMinor });
		const ledger: Ledger = {
			entries: {},
			discrepancy: {
				reason: "refunds would exceed",
				observedAt: "2026-12-01T00:00:00.000Z",
				generation: "g-1",
				refundIds: ["b", "a"],
				refundEvidence: {
					b: { list: succeeded(900), detail: succeeded(900) },
					a: { list: pending(3000) },
				},
				unexplained: {
					refunds: {
						requiredMinor: 9000,
						unexplainedMinor: 9000,
						raisedAt: "2026-12-01T00:00:00.000Z",
					},
				},
			},
			incompleteRead: {
				generation: "i-1",
				observedAt: "2026-12-01T00:00:00.000Z",
				confirmedAt: "2026-12-01T00:01:00.000Z",
			},
		};
		const written = String(writeLedger(ledger));
		expect(writeLedger(readLedger(written))).toBe(written);
		expect(readLedger(written)).toMatchObject({
			discrepancy: {
				refundIds: ["a", "b"],
				refundEvidence: ledger.discrepancy?.refundEvidence,
				unexplained: ledger.discrepancy?.unexplained,
			},
			incompleteRead: ledger.incompleteRead,
		});
		type Stored = Record<string, Record<string, unknown>>;
		const corrupt = (mutate: (parsed: Stored) => void) => {
			const parsed = JSON.parse(written) as Stored;
			mutate(parsed);
			return () => readLedger(JSON.stringify(parsed));
		};
		const evidence = (p: Stored) =>
			(p.discrepancy as { refundEvidence: Record<string, unknown> }).refundEvidence;
		const hold = (p: Stored) =>
			(p.discrepancy?.unexplained as { refunds: Record<string, unknown> }).refunds;
		for (const mutate of [
			(p: Stored) => {
				evidence(p).c = { list: succeeded(1) };
			},
			(p: Stored) => {
				evidence(p).a = { list: pending(0) };
			},
			(p: Stored) => {
				evidence(p).a = { list: { state: "failed", amountMinor: 5 } };
			},
			(p: Stored) => {
				delete p.incompleteRead?.generation;
			},
			// Pre-release spending amounts and bounds are refused: dropping them would release money.
			(p: Stored) => {
				(p.incompleteRead as Record<string, unknown>).unexplainedRefundedMinor = 9000;
			},
			(p: Stored) => {
				delete hold(p).raisedAt;
			},
			(p: Stored) => {
				hold(p).requiredMinor = 100;
			},
			(p: Stored) => {
				p.spendingBound = {
					observedAt: "2026-12-01T00:00:00.000Z",
					unexplainedRefundedMinor: 9000,
					reportedRefundedMinor: 9000,
				};
			},
		])
			expect(corrupt(mutate)).toThrow(/invalid money ledger/);
	});

	it("stores operator resolutions canonically and refuses malformed ones", () => {
		const resolution = {
			id: "call-1",
			generation: "g1",
			blockReason: "refunds would exceed the money captured",
			reason: "confirmed",
			actor: "admin-user",
			resolvedAt: "2026-12-03T00:00:00.000Z",
			refunds: [
				{
					id: "x",
					retained: { list: { state: "succeeded" as const, amountMinor: 1200 } },
					read: { state: "unknown" as const, amountMinor: 0 },
				},
			],
		};
		const json = writeLedger({ entries: {}, discrepancyResolutions: [resolution] });
		expect(readLedger(json).discrepancyResolutions).toEqual([resolution]);
		for (const broken of [
			{ ...resolution, reason: "" },
			{ ...resolution, generation: undefined },
			{
				...resolution,
				refunds: [{ ...resolution.refunds[0], read: { state: "lost", amountMinor: 0 } }],
			},
			{ ...resolution, voids: [{ id: "v", retainedMinor: -1, readMinor: 0 }] },
			{ ...resolution, actor: undefined },
			{ ...resolution, id: "" },
			{ ...resolution, covered: false },
			{ ...resolution, unexplained: { refunds: { requiredMinor: 100 } } },
		])
			expect(() =>
				readLedger(JSON.stringify({ entries: {}, discrepancyResolutions: [broken] })),
			).toThrow(/invalid money ledger/);
		expect(() => readLedger(JSON.stringify({ entries: {}, discrepancyResolutions: [] }))).toThrow(
			/invalid money ledger/,
		);
	});
});

describe("command keys and return tokens", () => {
	it("derives stable idempotency keys that change with scope and input", () => {
		const hash = commandInputHash({ b: 2, a: 1, skip: undefined });
		expect(hash).toBe(commandInputHash({ a: 1, b: 2 }));
		const key = deriveIdempotencyKey("checkout", "ref", hash);
		expect(key).toMatch(/^gccp-[0-9a-f]{48}$/);
		expect(deriveIdempotencyKey("checkout", "ref", hash)).toBe(key);
		expect(deriveIdempotencyKey("checkout", "other", hash)).not.toBe(key);
		expect(deriveIdempotencyKey("refund", "ref", hash)).not.toBe(key);
		expect(deriveIdempotencyKey("checkout", "ref", commandInputHash({ a: 2 }))).not.toBe(key);
	});

	it("issues 128-bit return tokens and stores only their hash and seed", () => {
		const { token, hash, nonce } = createReturnToken("server-secret");
		expect(token).toMatch(RETURN_TOKEN_PATTERN);
		expect(Buffer.from(token, "base64url")).toHaveLength(16);
		expect(hash).toBe(hashReturnToken(token));
		expect(hash).not.toContain(token);
		expect(nonce).not.toContain(token);
		expect(createReturnToken("server-secret").token).not.toBe(token);
		expect(returnTokenFor("server-secret", nonce).token).toBe(token);
		expect(returnTokenFor("another-secret", nonce).token).not.toBe(token);
	});
});
