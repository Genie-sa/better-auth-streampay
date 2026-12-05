/**
 * Fixer additions for round 16: the edges of the round-16 changes that the reviewers' ported tests
 * (`round16-engine.test.ts`, `adapters-r16.test.ts`) do not reach.
 */
import { describe, expect, it } from "vitest";
import {
	isPaymentPluginError,
	observedOrderOf,
	PaymentPluginError,
	PaymentProviderError,
	recognisedErrorName,
	withObservedOrder,
} from "../../src/payments/core/errors";
import type { PaymentOrderState } from "../../src/payments/core/types";
import { scrubDiagnosticDeep } from "../../src/payments/providers/http";

const order = { providerOrderId: "chg_x" } as PaymentOrderState;
const other = { providerOrderId: "chg_y" } as PaymentOrderState;

// ---------------------------------------------------------------------------------------------
// Neon 2: `withObservedOrder` on a `PaymentPluginError`, and never replacing an attached order
// ---------------------------------------------------------------------------------------------

describe("withObservedOrder", () => {
	it("keeps a plugin error's code, message and rejected flag, with the order on its cause", () => {
		const error = new PaymentPluginError("INVALID_AMOUNT", "the amount is not valid", undefined, {
			rejected: true,
		});
		const wrapped = withObservedOrder("tap", error, order);
		if (!isPaymentPluginError(wrapped)) throw new Error("expected a plugin error");
		expect([wrapped.code, wrapped.message, wrapped.rejected]).toEqual([
			"INVALID_AMOUNT",
			"the amount is not valid",
			true,
		]);
		expect(wrapped.cause).toBeInstanceOf(PaymentProviderError);
		expect(observedOrderOf(wrapped)).toBe(order);
	});

	it("attaches the order to a plugin error's provider cause, keeping that cause's fields", () => {
		const cause = new PaymentProviderError("tap", "tap: refused", {
			status: 400,
			rejected: true,
			providerCode: "1202",
		});
		const error = new PaymentPluginError("REFUND_FAILED", "the provider refused", cause);
		const wrapped = withObservedOrder("tap", error, order) as PaymentPluginError;
		const provider = wrapped.cause as PaymentProviderError;
		expect([provider.status, provider.rejected, provider.providerCode, provider.order]).toEqual([
			400,
			true,
			"1202",
			order,
		]);
	});

	it("never replaces an order already attached, on the error or down its cause chain", () => {
		const direct = new PaymentProviderError("tap", "tap: x", { order });
		expect(withObservedOrder("tap", direct, other)).toBe(direct);
		const nested = new PaymentPluginError("REFUND_FAILED", "x", direct);
		expect(withObservedOrder("tap", nested, other)).toBe(nested);
		expect(observedOrderOf(withObservedOrder("tap", nested, other))).toBe(order);
	});

	it("leaves the error as it is when there is no order to attach", () => {
		const error = new PaymentPluginError("REFUND_FAILED", "x");
		expect(withObservedOrder("tap", error, undefined)).toBe(error);
	});
});

describe("recognisedErrorName", () => {
	it.each([
		[new TypeError("x"), "TypeError"],
		[Object.assign(new Error("x"), { name: "AbortError" }), "AbortError"],
		[Object.assign(new Error("x"), { name: "TimeoutError" }), "TimeoutError"],
		[Object.assign(new Error("x"), { name: "AxiosError" }), "Error"],
		[Object.assign(new Error("x"), { name: "merchant-ref-42" }), "Error"],
		[new PaymentProviderError("tap", "x"), "PaymentProviderError"],
		[new PaymentPluginError("REFUND_FAILED"), "PaymentPluginError"],
		["a thrown string", "Error"],
	])("names %s only from the allowlist", (error, name) => {
		expect(recognisedErrorName(error)).toBe(name);
	});
});

// ---------------------------------------------------------------------------------------------
// Adapter I6: GCC mobile numbers without `+`, in values and keys, and what must survive
// ---------------------------------------------------------------------------------------------

const scrub = (text: string) => scrubDiagnosticDeep(text) as string;

describe("GCC mobile scrubbing", () => {
	it.each([
		["Saudi local", "call 0551234567 now"],
		["Saudi with country code", "msisdn 966551234567"],
		["Saudi with 00", "dial 00966551234567"],
		["Emirati with country code", "971501234567 is busy"],
		["Kuwaiti", "phone: 96555123456"],
		["Qatari", "phone=97433123456"],
		["Bahraini", "(97336123456)"],
		["Omani", "96891234567."],
	])("redacts a %s number", (_, text) => {
		expect(scrub(text)).toContain("[redacted phone]");
		expect(scrub(text)).not.toMatch(/\d{9,}/);
	});

	it("redacts a number used as a field name", () => {
		expect(scrubDiagnosticDeep({ "0551234567": "invalid", "966551234567": "taken" })).toEqual({
			"[redacted phone]": "taken",
		});
	});

	it.each([
		["a decimal amount", "amount 0551234567.50 exceeds the limit"],
		["a longer run of digits", "minor 96655123456789"],
		["an identifier", "re_966551234567 failed"],
		["a hyphenated identifier", "ord-0551234567"],
		["a UUID segment", "123e4567-e89b-12d3-a456-966551234567"],
		["an epoch in milliseconds", "at 1764806400000"],
		["an epoch in seconds", "at 1764806400"],
		["an amount in minor units", "refunded 100000 of 250000"],
		["a Tap charge ID", "chg_TS05A1620261941Fi990212576"],
	])("keeps %s", (_, text) => {
		expect(scrub(text)).toBe(text);
	});
});
