import { describe, expect, it } from "vitest";
import { parseStreamPayError } from "../src/utils/parse-error";
import { mockApiError } from "./utils/helpers";

describe("parseStreamPayError", () => {
	it("extracts code, message, and additional_info from the StreamPay envelope", () => {
		const err = mockApiError(
			409,
			{
				error: {
					code: "DUPLICATE_CONSUMER",
					message: "Consumer already exists.",
					additional_info: "consumer id 42",
				},
			},
			"POST",
			"/api/v2/consumers",
		);
		const parsed = parseStreamPayError(err);
		expect(parsed.status).toBe(409);
		expect(parsed.code).toBe("DUPLICATE_CONSUMER");
		expect(parsed.message).toBe("Consumer already exists.");
		expect(parsed.additionalInfo).toBe("consumer id 42");
		expect(parsed.validationErrors).toEqual([]);
	});

	it("parses 422 HTTPValidationError detail[] into structured issues", () => {
		const err = mockApiError(
			422,
			{
				detail: [
					{ loc: ["body", "email"], msg: "field required", type: "value_error.missing" },
					{ loc: ["body", "phone_number", 0], msg: "invalid phone", type: "value_error" },
				],
			},
			"POST",
			"/api/v2/consumers",
		);

		const parsed = parseStreamPayError(err);
		expect(parsed.status).toBe(422);
		expect(parsed.code).toBeUndefined();
		expect(parsed.validationErrors).toEqual([
			{ loc: ["body", "email"], message: "field required", type: "value_error.missing" },
			{ loc: ["body", "phone_number", 0], message: "invalid phone", type: "value_error" },
		]);
	});
});
