import { describe, expect, it } from "vitest";
import {
	isDefinitiveRejection,
	PaymentProviderError,
	rejectedBeforeDispatch,
} from "../../src/payments/core/errors";

describe("rejectedBeforeDispatch", () => {
	it("keeps a throttled preparatory read's status, code and rate-limit flag", () => {
		const read = new PaymentProviderError("moyasar", "slow down", {
			status: 429,
			providerCode: "rate_limit_error",
			rateLimited: true,
		});
		const error = rejectedBeforeDispatch("moyasar", read);
		expect(error).toMatchObject({
			status: 429,
			providerCode: "rate_limit_error",
			rateLimited: true,
			rejected: true,
			cause: read,
		});
		expect(isDefinitiveRejection(error)).toBe(true);
	});

	it("marks a plain local failure rejected and not throttled", () => {
		const error = rejectedBeforeDispatch("tap", new TypeError("bad input"));
		expect(error).toMatchObject({ message: "bad input", rejected: true, rateLimited: false });
		expect(error.status).toBeUndefined();
	});
});
