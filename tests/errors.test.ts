import { describe, expect, it, vi } from "vitest";

const { MockAPIError } = vi.hoisted(() => {
	class MockAPIError extends Error {
		public readonly code: string;
		public readonly data: { message?: string; code?: string } | undefined;
		public readonly errorCode: string | undefined;
		constructor(code: string, data?: { message?: string; code?: string }) {
			super(data?.message ?? code);
			this.name = "APIError";
			this.code = code;
			this.data = data;
			this.errorCode = data?.code;
		}
	}
	return { MockAPIError };
});

vi.mock("better-auth/api", () => ({
	APIError: MockAPIError,
	sessionMiddleware: vi.fn(),
	getSessionFromCtx: vi.fn(),
	createAuthEndpoint: vi.fn(),
}));

import { toAPIError } from "../src/utils/errors";
import { createMockLogger, mockApiError } from "./utils/helpers";

describe("toAPIError", () => {
	it("propagates the upstream status (409 → CONFLICT) and attaches the plugin-level error code", () => {
		const logger = createMockLogger();
		const err = mockApiError(
			409,
			{ error: { code: "DUPLICATE_CONSUMER", message: "dup" } },
			"POST",
			"/api/v2/consumers",
		);

		expect(() =>
			toAPIError({ logPrefix: "log:", userMessage: "Something failed." }, err, logger),
		).toThrow(
			expect.objectContaining({
				code: "CONFLICT",
				errorCode: "CONSUMER_DUPLICATE",
			}),
		);
	});

	it("propagates 404 → NOT_FOUND when no raw StreamPay code is present", () => {
		const logger = createMockLogger();
		const err = mockApiError(404, {}, "GET", "/api/v2/consumers/x");

		expect(() => toAPIError("lookup failed:", err, logger)).toThrow(
			expect.objectContaining({ code: "NOT_FOUND", errorCode: "NOT_FOUND" }),
		);
	});

	it("falls back to INTERNAL_SERVER_ERROR for network errors / undefined status", () => {
		const logger = createMockLogger();
		expect(() => toAPIError("net:", new Error("ECONNRESET"), logger)).toThrow(
			expect.objectContaining({ code: "INTERNAL_SERVER_ERROR" }),
		);
	});

	it("omits provider body content and validation messages from logs", () => {
		const logger = createMockLogger();
		const err = mockApiError(422, {
			detail: [{ loc: ["body", "secret"], msg: "echoed-value", input: "private" }],
		});
		expect(() => toAPIError("validation failed:", err, logger)).toThrow();
		expect(logger.error).toHaveBeenCalledExactlyOnceWith(
			"validation failed: StreamPay request failed [status=422]",
		);
	});
});
