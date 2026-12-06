import { describe, expect, it } from "vitest";
import { mapToErrorCode, type StreamPayErrorCode } from "../src/error-codes";

const EXPECTED_MAPPINGS: Array<[string, StreamPayErrorCode]> = [
	["DUPLICATE_PAYMENT", "PAYMENT_DUPLICATE"],
	["PAYMENT_REFUNDED_ALREADY", "PAYMENT_ALREADY_REFUNDED"],
	["PAYMENT_REFUNDED_FAILED", "PAYMENT_REFUND_FAILED"],
	["MOYASAR_PAYMENT_INFO_MISMATCH", "PAYMENT_GATEWAY_DECLINED"],
	["MOYASAR_TIMEOUT", "PAYMENT_GATEWAY_UNAVAILABLE"],
];

describe("mapToErrorCode — raw-code table", () => {
	it.each(EXPECTED_MAPPINGS)("maps %s → %s", (raw, expected) => {
		expect(mapToErrorCode(raw, undefined)).toBe(expected);
	});
});

describe("mapToErrorCode — status fallback", () => {
	it("falls back to VALIDATION_ERROR on 422 with no raw code", () => {
		expect(mapToErrorCode(undefined, 422)).toBe("VALIDATION_ERROR");
	});
	it("falls back to NOT_FOUND on 404 with no raw code", () => {
		expect(mapToErrorCode(undefined, 404)).toBe("NOT_FOUND");
	});
	it("returns UNKNOWN on unmapped status with no raw code", () => {
		expect(mapToErrorCode(undefined, 500)).toBe("UNKNOWN");
		expect(mapToErrorCode(undefined, undefined)).toBe("UNKNOWN");
	});
	it("prefers the raw-code mapping over the status classifier", () => {
		expect(mapToErrorCode("DUPLICATE_CONSUMER", 409)).toBe("CONSUMER_DUPLICATE");
	});
});
