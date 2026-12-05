import { describe, expect, it } from "vitest";
import {
	commandInputHash,
	createReturnToken,
	deriveIdempotencyKey,
	hashReturnToken,
	RETURN_TOKEN_PATTERN,
	returnTokenFor,
} from "../../src/payments/plugins/command-input";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundAllowanceUsed,
	refundableMinor,
} from "../../src/payments/plugins/order";

const provider = { id: "fake" };
const warnings: string[] = [];
const options = {
	owes: () => true,
	logger: { warn: (msg: string) => void warnings.push(msg) },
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
		version: 0,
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

describe("reduceFacts", () => {
	it("records a capture once however often it is applied", () => {
		const once = apply(order(), [capture]);
		expect(once).toMatchObject({ status: "fully_captured", capturedAmountMinor: 10000 });
		expect(reduceFacts(once, provider, [capture], options).patch).toBeNull();
	});

	it("ignores a status regression", () => {
		const paid = apply(order(), [capture]);
		expect(
			reduceFacts(paid, provider, [{ kind: "status", status: "expired" }], options).patch,
		).toBeNull();
	});

	it("reserves a pending refund, then settles it into refunded money", () => {
		const paid = apply(order(), [capture]);
		const pending = apply(paid, [
			{ kind: "refund", id: "re_1", amountMinor: 4000, currency: "SAR", state: "pending" },
		]);
		expect(pending).toMatchObject({ pendingRefundAmountMinor: 4000, refundedAmountMinor: 0 });
		expect(refundableMinor(pending)).toBe(6000);
		const settled = apply(pending, [
			{ kind: "refund", id: "re_1", amountMinor: 4000, currency: "SAR", state: "succeeded" },
		]);
		expect(settled).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 4000,
			status: "partially_refunded",
		});
		expect(refundableMinor(settled)).toBe(6000);
	});

	it("releases the reserved amount when a refund fails with amount 0", () => {
		const paid = apply(order(), [capture]);
		const pending = apply(paid, [
			{ kind: "refund", id: "re_1", amountMinor: 4000, currency: "SAR", state: "unknown" },
		]);
		const failed = apply(pending, [
			{ kind: "refund", id: "re_1", amountMinor: 0, currency: "SAR", state: "failed" },
		]);
		expect(failed).toMatchObject({ pendingRefundAmountMinor: 0, refundedAmountMinor: 0 });
		expect(refundableMinor(failed)).toBe(10000);
		expect(refundAllowanceUsed(failed)).toBe(false);
		const owed = JSON.parse(String(failed.callbacks)).owed;
		expect(owed.at(-1)).toMatchObject({ type: "refundFailed", amountMinor: 4000 });
	});

	it("never moves settled refund money back on a later failure report", () => {
		const refunded = apply(apply(order(), [capture]), [
			{ kind: "refund", id: "re_1", amountMinor: 4000, currency: "SAR", state: "succeeded" },
		]);
		const after = apply(refunded, [
			{ kind: "refund", id: "re_1", amountMinor: 0, currency: "SAR", state: "failed" },
		]);
		expect(after.refundedAmountMinor).toBe(4000);
	});

	it("counts a partial refund against a single-refund allowance", () => {
		const refunded = apply(apply(order(), [capture]), [
			{ kind: "refund", id: "pay_1:refund", amountMinor: 100, currency: "SAR", state: "succeeded" },
		]);
		expect(refundAllowanceUsed(refunded)).toBe(true);
	});

	it("refuses a refund that would exceed the captured balance", () => {
		const paid = apply(order(), [capture]);
		expect(() =>
			reduceFacts(
				paid,
				provider,
				[{ kind: "refund", id: "re_1", amountMinor: 10001, currency: "SAR", state: "succeeded" }],
				options,
			),
		).toThrow(/exceed/);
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
		const voided = apply(authorised, [{ kind: "voided", id: "auth_1" }]);
		expect(voided).toMatchObject({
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

	it("owes callbacks with stable IDs", () => {
		const paid = apply(order(), [capture]);
		const owed = JSON.parse(String(paid.callbacks)).owed as Array<{ id: string; type: string }>;
		expect(owed).toEqual([
			expect.objectContaining({ id: "fake:captured:pay_1", type: "captured" }),
			expect.objectContaining({ id: "fake:ref:v1:status", type: "statusChange" }),
		]);
	});
});

function owedTypes(row: OrderRecord): string[] {
	if (!row.callbacks) return [];
	return (JSON.parse(String(row.callbacks)).owed as Array<{ type: string }>).map((c) => c.type);
}

describe("reduceFacts validation (finding 10)", () => {
	const refundFact = (amountMinor: number, id = "re_1"): OrderFact => ({
		kind: "refund",
		id,
		amountMinor,
		currency: "SAR",
		state: "succeeded",
	});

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
			const row = apply(order(), facts);
			expect(row).toMatchObject({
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
		const paid = apply(order(), [capture]);
		const row = apply(paid, [refundFact(10000), { kind: "status", status: "authorised" }]);
		expect(row).toMatchObject({ status: "fully_refunded", refundedAmountMinor: 10000 });
	});

	it("holds one total per order: captures beyond the order amount are refused", () => {
		const second: OrderFact = {
			kind: "captured",
			id: "pay_2",
			amountMinor: 10000,
			currency: "SAR",
		};
		const paid = apply(order(), [capture]);
		// One order reference has one provider checkout, so there is no second total to absorb it.
		expect(() => reduceFacts(paid, provider, [second], options)).toThrow(/exceed/);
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
		const refunded = apply(apply(order(), [capture]), [refundFact()]);
		const after = apply(refunded, [{ kind: "voided", id: "pay_1:void", amountMinor: 10000 }]);
		expect(after).toMatchObject({
			status: "voided",
			refundedAmountMinor: 3000,
			voidedAmountMinor: 7000,
		});
		expect(refundableMinor(after)).toBe(0);
	});

	function refundFact(): OrderFact {
		return { kind: "refund", id: "re_1", amountMinor: 3000, currency: "SAR", state: "succeeded" };
	}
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
		// The same seed re-derives the same token only with the server secret.
		expect(returnTokenFor("server-secret", nonce).token).toBe(token);
		expect(returnTokenFor("another-secret", nonce).token).not.toBe(token);
	});
});
