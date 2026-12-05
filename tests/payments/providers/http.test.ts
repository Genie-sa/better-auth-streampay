import { describe, expect, it } from "vitest";
import { z } from "zod";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import { boundedError, requestProviderJson } from "../../../src/payments/providers/http";

const SECRET = "sk_test_SECRETKEY123";

function request(fetchImpl: typeof globalThis.fetch, sanitizeBody?: (body: unknown) => unknown) {
	return requestProviderJson({
		provider: "acme",
		providerName: "Acme",
		baseUrl: "https://api.acme.test",
		fetchImpl,
		method: "POST",
		path: "/v1/things",
		headers: { Authorization: `Bearer ${SECRET}` },
		body: { a: 1 },
		schema: z.object({ ok: z.boolean() }),
		label: "createThing",
		sleep: async () => {},
		...(sanitizeBody ? { sanitizeBody } : {}),
	});
}

async function caught(promise: Promise<unknown>): Promise<PaymentProviderError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof PaymentProviderError) return error;
		throw error;
	}
	throw new Error("expected a rejection");
}

describe("provider errors carry only bounded, scrubbed data", () => {
	it("reads an HTTP error's message from the sanitized body, not the original", async () => {
		const fetchImpl = (async () =>
			new Response(JSON.stringify({ message: "echoed https://merchant.example/return/TOKEN" }), {
				status: 400,
			})) as unknown as typeof globalThis.fetch;
		const error = await caught(
			request(fetchImpl, (body) => ({ ...(body as object), message: "scrubbed" })),
		);
		expect(error.message).toBe("scrubbed");
		expect(error.body).toEqual({ message: "scrubbed" });
		expect(JSON.stringify({ ...error, message: error.message })).not.toContain("TOKEN");
	});

	it("reduces a transport failure to a fixed message and allowlisted diagnostics", async () => {
		const leaky = Object.assign(
			new TypeError(`connect failed, headers: {"Authorization":"Bearer ${SECRET}"}`),
			{ config: { headers: { Authorization: `Bearer ${SECRET}` }, data: '{"a":1}' } },
		);
		const fetchImpl = (async () => {
			throw leaky;
		}) as unknown as typeof globalThis.fetch;
		const error = await caught(request(fetchImpl));
		expect(error.message).toBe("Acme createThing request failed: network error");
		expect(error.cause).toEqual({ name: "TypeError", timedOut: false });
		expect(error.cause).not.toBeInstanceOf(Error);
		expect(error.rejected).toBe(false);
		for (const text of [error.message, JSON.stringify(error.cause), JSON.stringify(error)]) {
			expect(text).not.toContain(SECRET);
			expect(text).not.toContain("SECRETKEY123");
			expect(text).not.toContain("connect failed");
		}
	});

	it("never copies a fetch error's message, so a return-route token in it cannot leak", async () => {
		const fetchImpl = (async () => {
			throw new Error("failed https://shop/api/auth/gcc-payments/return/tap/SECRETTOKEN");
		}) as unknown as typeof globalThis.fetch;
		const error = await caught(request(fetchImpl));
		for (const text of [
			error.message,
			JSON.stringify(error),
			JSON.stringify(error.cause),
			String(error),
			error.stack ?? "",
		]) {
			expect(text).not.toContain("SECRETTOKEN");
			expect(text).not.toContain("gcc-payments/return");
		}
		expect(error.cause).toEqual({ name: "Error", timedOut: false });
	});

	it("keeps a system error code from the error or its cause, and drops free-text codes and names", async () => {
		const nested = new TypeError("fetch failed", {
			cause: Object.assign(new Error("read ECONNRESET at https://shop/return/SECRETTOKEN"), {
				code: "ECONNRESET",
			}),
		});
		const nestedError = await caught(
			request((async () => {
				throw nested;
			}) as unknown as typeof globalThis.fetch),
		);
		expect(nestedError.cause).toEqual({ name: "TypeError", code: "ECONNRESET", timedOut: false });
		const odd = Object.assign(new Error("x"), {
			name: "Error at https://shop/return/SECRETTOKEN",
			code: "see https://shop/return/SECRETTOKEN",
		});
		const oddError = await caught(
			request((async () => {
				throw odd;
			}) as unknown as typeof globalThis.fetch),
		);
		expect(oddError.cause).toEqual({ name: "Error", timedOut: false });
		expect(JSON.stringify(oddError)).not.toContain("SECRETTOKEN");
		const thrownString = await caught(
			request((async () => {
				throw "https://shop/return/SECRETTOKEN";
			}) as unknown as typeof globalThis.fetch),
		);
		expect(thrownString.cause).toEqual({ name: "Error", timedOut: false });
		expect(thrownString.message).not.toContain("SECRETTOKEN");
	});

	it("reduces a timeout to the fixed timeout message and a timeout flag", async () => {
		const fetchImpl = (async () => {
			throw Object.assign(
				new DOMException("signal timed out at https://shop/return/SECRETTOKEN", "TimeoutError"),
				{ request: { headers: { Authorization: `Bearer ${SECRET}` } } },
			);
		}) as unknown as typeof globalThis.fetch;
		const error = await caught(request(fetchImpl));
		expect(error.message).toBe("Acme createThing timed out after 15000ms");
		expect(error.cause).toEqual({ name: "TimeoutError", timedOut: true });
		expect(JSON.stringify(error)).not.toContain("SECRETTOKEN");
	});
});

describe("boundedError", () => {
	it("redacts bearer and basic credentials, API keys and labelled secrets", () => {
		const { message } = boundedError(
			new Error(
				`Authorization: Basic c2s6 then Bearer abc.def, key ${SECRET}, "password":"hunter2" token=xyz`,
			),
		);
		for (const secret of ["c2s6", "abc.def", "SECRETKEY123", "hunter2", "xyz"]) {
			expect(message).not.toContain(secret);
		}
		expect(message).toContain("[redacted]");
	});

	it("bounds the message and never keeps a non-error value", () => {
		expect(boundedError(new Error("x".repeat(1000))).message.length).toBeLessThanOrEqual(301);
		expect(boundedError({ config: { headers: { Authorization: "Bearer t" } } })).toEqual({
			name: "Error",
			message: "non-error thrown",
		});
		expect(boundedError(`plain ${SECRET}`)).toEqual({ name: "Error", message: "plain [redacted]" });
	});
});
