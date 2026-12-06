import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderContext } from "../../../../src/payments/core/provider";
import type {
	PaymentCheckoutInput,
	PaymentProviderUrls,
} from "../../../../src/payments/core/types";
import {
	type MoyasarInvoice,
	type MoyasarOptions,
	type MoyasarPayment,
	moyasar,
} from "../../../../src/payments/providers/moyasar";

const FIXTURES = fileURLToPath(new URL("../../../fixtures/moyasar", import.meta.url));

/** The shared secret the recorded webhook deliveries carry (see the fixtures README). */
export const FIXTURE_WEBHOOK_SECRET = "whsec_fixture_moyasar_0001";
export const TEST_SECRET_KEY = "sk_test_abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
export const LIVE_SECRET_KEY = "sk_live_fixture-only-not-a-real-key";
export const BASE_URL = "https://api.moyasar.test";

export interface ApiFixture<T = unknown> {
	status: number;
	body: T;
}

export function apiFixture<T = Record<string, unknown>>(name: string): ApiFixture<T> {
	return JSON.parse(readFileSync(join(FIXTURES, "api", `${name}.json`), "utf8")) as ApiFixture<T>;
}

/** A deep copy of a recorded response body, so tests can modify it freely. */
export function apiBody<T = Record<string, unknown>>(name: string): T {
	return apiFixture<T>(name).body;
}

export function invoiceFixture(name: string): MoyasarInvoice {
	return apiBody<MoyasarInvoice>(name);
}

/** The recorded create response, with the `gcc_request_key` metadata Moyasar echoes back. */
export function createdInvoiceBody(requestKey = "ord_fixture_1:4f2a"): MoyasarInvoice {
	const invoice = invoiceFixture("invoice-created");
	return { ...invoice, metadata: { ...invoice.metadata, gcc_request_key: requestKey } };
}

export function paymentFixture(name: string): MoyasarPayment {
	return apiBody<MoyasarPayment>(name);
}

export interface WebhookFixture {
	headers: Record<string, string>;
	rawBody: string;
}

export function webhookFixture(name: string): WebhookFixture {
	return JSON.parse(
		readFileSync(join(FIXTURES, "webhooks", `${name}.json`), "utf8"),
	) as WebhookFixture;
}

export function webhookPayload(name: string): Record<string, unknown> {
	return JSON.parse(webhookFixture(name).rawBody) as Record<string, unknown>;
}

export function webhookRequest(
	fixture: WebhookFixture,
	overrides: { headers?: Record<string, string | null>; rawBody?: string } = {},
): { url: string; headers: Headers; rawBody: string } {
	const headers = new Headers();
	for (const [key, value] of Object.entries({ ...fixture.headers, ...overrides.headers })) {
		if (value !== null && value !== undefined) headers.set(key, value);
	}
	return {
		url: "https://merchant.example/api/auth/gcc-payments/webhooks/moyasar",
		headers,
		rawBody: overrides.rawBody ?? fixture.rawBody,
	};
}

export interface FakeRoute {
	method: string;
	path: string | RegExp;
	status?: number;
	body?: unknown;
	/** Thrown by fetch instead of answering, e.g. a timeout. */
	error?: Error;
	/** Answers every matching request instead of only the first. */
	repeat?: boolean;
}

export interface RecordedCall {
	method: string;
	url: string;
	path: string;
	headers: Record<string, string>;
	body: unknown;
}

/** A scripted `fetch`: each request consumes the first matching route; anything else throws. */
export function fakeFetch(routes: FakeRoute[]): {
	fetch: typeof globalThis.fetch;
	calls: RecordedCall[];
	pending: () => FakeRoute[];
} {
	const queue = [...routes];
	const calls: RecordedCall[] = [];
	const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		const path = `${url.pathname}${url.search}`;
		const headers: Record<string, string> = {};
		new Headers(init?.headers).forEach((value, key) => {
			headers[key] = value;
		});
		const rawBody = typeof init?.body === "string" ? init.body : undefined;
		calls.push({
			method,
			url: url.toString(),
			path,
			headers,
			body: rawBody === undefined ? undefined : JSON.parse(rawBody),
		});
		const index = queue.findIndex(
			(route) =>
				route.method === method &&
				(typeof route.path === "string" ? route.path === path : route.path.test(path)),
		);
		const route =
			index < 0 ? undefined : queue[index]?.repeat ? queue[index] : queue.splice(index, 1)[0];
		if (!route) throw new Error(`unexpected request ${method} ${path}`);
		if (route.error) throw route.error;
		return new Response(route.body === undefined ? "" : JSON.stringify(route.body), {
			status: route.status ?? 200,
			headers: { "content-type": "application/json; charset=utf-8" },
		});
	};
	return { fetch: fetchImpl as typeof globalThis.fetch, calls, pending: () => [...queue] };
}

/** One route; fetch throws an `Error` answer. */
export function route(
	method: string,
	path: string | RegExp,
	answer?: unknown,
	status?: number,
): FakeRoute {
	if (answer instanceof Error) return { method, path, error: answer };
	return status === undefined
		? { method, path, body: answer }
		: { method, path, status, body: answer };
}

/** Routes answering one request each, in turn, the last one repeating. A GET retry takes another. */
export function replies(method: string, path: string | RegExp, answers: unknown[]): FakeRoute[] {
	return answers.map((answer, index) => ({
		...route(method, path, answer),
		repeat: index === answers.length - 1,
	}));
}

type Answers<T> = T | Error | Array<T | Error>;

export interface MoyasarReplies {
	invoice?: Answers<MoyasarInvoice>;
	payment?: Answers<MoyasarPayment>;
	refund?: Answers<MoyasarPayment>;
	void?: Answers<MoyasarPayment>;
	/** Invoice list pages. */
	pages?: unknown[];
}

/** A route table for Moyasar's resource reads and mutations, by any ID; each list answers in turn. */
export function moyasarReplies(spec: MoyasarReplies): FakeRoute[] {
	const list = <T>(answers: Answers<T> | undefined) =>
		answers === undefined ? [] : Array.isArray(answers) ? answers : [answers];
	return [
		...replies("GET", /^\/v1\/invoices\/[^/?]+$/, list(spec.invoice)),
		...replies("GET", /^\/v1\/payments\/[^/]+$/, list(spec.payment)),
		...replies("POST", /^\/v1\/payments\/[^/]+\/refund$/, list(spec.refund)),
		...replies("POST", /^\/v1\/payments\/[^/]+\/void$/, list(spec.void)),
		...replies("GET", /^\/v1\/invoices\?/, spec.pages ?? []),
	];
}

export function timeoutError(): Error {
	const error = new Error("The operation was aborted due to timeout");
	error.name = "TimeoutError";
	return error;
}

export function silentContext(): ProviderContext & {
	messages: { level: string; msg: string }[];
} {
	const messages: { level: string; msg: string }[] = [];
	return {
		messages,
		logger: {
			info: (msg) => messages.push({ level: "info", msg }),
			warn: (msg) => messages.push({ level: "warn", msg }),
			error: (msg) => messages.push({ level: "error", msg }),
		},
	};
}

export const URLS: PaymentProviderUrls = {
	return: "https://merchant.example/api/auth/gcc-payments/return/moyasar?token=abc",
	cancel: "https://merchant.example/api/auth/gcc-payments/return/moyasar?token=abc&cancel=1",
	notification: "https://merchant.example/api/auth/gcc-payments/webhooks/moyasar",
};

export function checkoutInput(overrides: Partial<PaymentCheckoutInput> = {}): PaymentCheckoutInput {
	return {
		orderReferenceId: "ord_fixture_1",
		description: "GCC fixture order",
		totalAmount: { amount: "10.00", currency: "SAR" },
		idempotencyKey: "ord_fixture_1:4f2a",
		urls: URLS,
		...overrides,
	};
}

/** Rebuilds an invoice around one payment, keeping the invoice's identity. */
export function invoiceWith(
	invoice: MoyasarInvoice,
	status: string,
	payments: MoyasarPayment[],
): MoyasarInvoice {
	return {
		...invoice,
		status,
		payments: payments.map((payment) => ({ ...payment, invoice_id: invoice.id })),
	};
}

/** `moyasar()` with the test keys over `fakeFetch(routes)`. */
export function moyasarAdapter(routes: FakeRoute[] = [], options: Partial<MoyasarOptions> = {}) {
	const http = fakeFetch(routes);
	const provider = moyasar({
		secretKey: TEST_SECRET_KEY,
		webhookSecret: FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
		...options,
	});
	return { provider, http };
}
