import { describe, expect, it } from "vitest";
import { formatStreamPayError, summarizeStreamPayError } from "../src/utils/format-error";
import { mockApiError } from "./utils/helpers";

describe("summarizeStreamPayError", () => {
	it("keeps only structured identifiers from a provider error", () => {
		const err = mockApiError(422, {
			error: { code: "INVALID_PHONE", message: "Phone +966500000000 is invalid" },
		});
		Object.defineProperty(err, "requestId", { value: "req_1", enumerable: true });
		const summary = summarizeStreamPayError(err);
		expect(summary).toBe(
			"StreamPay request failed [status=422 code=INVALID_PHONE request_id=req_1]",
		);
		expect(summary).not.toContain("+966500000000");
	});

	it("does not print a thrown non-Error value", () => {
		expect(summarizeStreamPayError({ token: "secret" })).toBe("Non-Error value thrown (object)");
	});
});

describe("formatStreamPayError", () => {
	describe("fallbacks", () => {
		it("does not throw when body has a circular reference", () => {
			const body: Record<string, unknown> = { circular: null };
			body.circular = body;
			const err = mockApiError(500, body);

			expect(() => formatStreamPayError(err)).not.toThrow();
			expect(formatStreamPayError(err)).toContain("HTTP 500");
		});
	});
});
