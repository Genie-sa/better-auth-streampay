import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import type { ProviderContext } from "../../../../src/payments/core/provider";
import type { PaymentCheckoutInput } from "../../../../src/payments/core/types";
import type {
	TapCharge,
	TapEmbeddedRefund,
	TapOptions,
	TapRefund,
} from "../../../../src/payments/providers/tap";
import { createTapProvider } from "../../../../src/payments/providers/tap/provider";

const FIXTURES = fileURLToPath(new URL("../../../fixtures/tap", import.meta.url));

/** A placeholder key. The recorded deliveries were re-signed with it, so they verify. */
export const TAP_FIXTURE_SECRET_KEY = "sk_test_fixture-only-not-a-real-key";
export const BASE_URL = "https://api.tap.test";

/** A deep copy of a recorded API body, so tests can modify it freely. */
export function fixture<T = Record<string, unknown>>(name: string): T {
	return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as T;
}

export function chargeFixture(name: string): TapCharge {
	return fixture<TapCharge>(name);
}

export function refundFixture(name: string): TapRefund {
	return fixture<TapRefund>(name);
}

/**
 * `row` with a request key of its own. Refunds copied from one recording share its key, and two
 * refunds stating one key contest it, so the read withholds the key from both.
 */
export function withOwnKey<T extends { id: string; reference?: TapRefund["reference"] }>(
	row: T,
): T {
	const idempotent = row.reference?.idempotent;
	if (typeof idempotent !== "string" || idempotent === "") return row;
	return { ...row, reference: { ...row.reference, idempotent: `${idempotent}:${row.id}` } };
}

export interface WebhookFixture {
	headers: Record<string, string>;
	rawBody: string;
}

export function webhookFixture(name: string): WebhookFixture {
	return fixture<WebhookFixture>(`webhooks/${name}`);
}

export function webhookPayload(name: string): Record<string, unknown> {
	return JSON.parse(webhookFixture(name).rawBody) as Record<string, unknown>;
}

export const WEBHOOK_FIXTURES = [
	"charge-captured-sar",
	"charge-captured-kwd",
	"charge-failed",
	"charge-abandoned-legacy-notifier",
	"charge-abandoned-merchant-notifier",
	"charge-cancelled",
	"refund-sar",
	"refund-kwd",
] as const;

export function webhookRequest(
	source: WebhookFixture,
	overrides: { headers?: Record<string, string | null>; rawBody?: string } = {},
): { url: string; headers: Headers; rawBody: string } {
	const headers = new Headers();
	for (const [key, value] of Object.entries({ ...source.headers, ...overrides.headers })) {
		if (value !== null && value !== undefined) headers.set(key, value);
	}
	return {
		url: "https://merchant.example/api/auth/gcc-payments/webhooks/tap",
		headers,
		rawBody: overrides.rawBody ?? source.rawBody,
	};
}

export interface FakeRoute {
	method: string;
	path: string | RegExp;
	status?: number;
	body?: unknown;
	/** Thrown by fetch instead of answering, e.g. a network failure. */
	error?: Error;
	/** Answer only this many times; later calls fall through to the next matching route. */
	times?: number;
}

export interface RecordedCall {
	method: string;
	path: string;
	url: string;
	headers: Headers;
	body: unknown;
}

/** A fetch double that answers from routes in order and records every call. */
export function fakeFetch(routes: FakeRoute[]): {
	fetch: typeof globalThis.fetch;
	calls: RecordedCall[];
} {
	const calls: RecordedCall[] = [];
	const used = new Map<FakeRoute, number>();
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(typeof input === "string" ? input : input.toString());
		const method = (init?.method ?? "GET").toUpperCase();
		const rawBody = typeof init?.body === "string" ? init.body : undefined;
		calls.push({
			method,
			path: url.pathname,
			url: url.toString(),
			headers: new Headers(init?.headers),
			body: rawBody === undefined ? undefined : JSON.parse(rawBody),
		});
		const route = routes.find((candidate) => {
			if (candidate.method !== method) return false;
			const matches =
				typeof candidate.path === "string"
					? candidate.path === url.pathname
					: candidate.path.test(url.pathname);
			if (!matches) return false;
			return candidate.times === undefined || (used.get(candidate) ?? 0) < candidate.times;
		});
		if (!route) throw new Error(`unexpected ${method} ${url.pathname}`);
		used.set(route, (used.get(route) ?? 0) + 1);
		if (route.error) throw route.error;
		const status = route.status ?? 200;
		return new Response(route.body === undefined ? "" : JSON.stringify(route.body), {
			status,
			headers: { "content-type": "application/json" },
		});
	}) as typeof globalThis.fetch;
	return { fetch, calls };
}

export function tapError(
	code: string,
	description: string,
): { errors: Array<{ code: string; description: string }> } {
	return { errors: [{ code, description }] };
}

export interface CapturedLogs {
	ctx: ProviderContext;
	info: string[];
	warn: string[];
	error: string[];
}

export function logs(): CapturedLogs {
	const captured: CapturedLogs = {
		info: [],
		warn: [],
		error: [],
		ctx: {
			logger: {
				info: (message) => captured.info.push(message),
				warn: (message) => captured.warn.push(message),
				error: (message) => captured.error.push(message),
			},
		},
	};
	return captured;
}

export const noSleep = async (): Promise<void> => {};

/** One minute after the recorded charges were created, while their hosted pages are payable. */
export const FIXTURE_NOW = new Date(1796240261603 + 60_000);
export const fixtureClock = (): Date => FIXTURE_NOW;

export function checkoutInput(overrides: Partial<PaymentCheckoutInput> = {}): PaymentCheckoutInput {
	return {
		orderReferenceId: "gccpay-fx-1",
		description: "gcc-payments tap fixture 1",
		totalAmount: { amount: "10.50", currency: "SAR" },
		customer: {
			firstName: "Test",
			lastName: "User",
			email: "test@example.com",
			phone: "+966500000001",
		},
		idempotencyKey: "gccpay-fx-1-idem-a",
		metadata: { orderReferenceId: "gccpay-fx-1" },
		urls: {
			return: "https://merchant.example/api/auth/gcc-payments/return/tap?token=opaque",
			cancel: "https://merchant.example/api/auth/gcc-payments/return/tap?token=opaque",
			notification: "https://merchant.example/api/auth/gcc-payments/webhooks/tap",
		},
		...overrides,
	};
}

/** `createTapProvider` with the fixture key over `fakeFetch(routes)`; retries do not sleep. */
export function tapAdapter(
	routes: FakeRoute[] = [],
	options: Partial<TapOptions> = {},
	seams: Parameters<typeof createTapProvider>[1] = {},
) {
	const http = fakeFetch(routes);
	const provider = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: http.fetch, ...options },
		{ sleep: noSleep, ...seams },
	);
	return { provider, http };
}

export interface TapReadsOptions {
	/** What every charge GET answers; default the captured SAR charge. */
	charge?: TapCharge;
	/** Replaces the charge's embedded refunds. */
	entries?: TapEmbeddedRefund[];
	/** The refund list, as one page. */
	rows?: TapRefund[];
	/** Rejects every refund GET; by default a GET answers the listed row with that ID. */
	detailError?: Error;
	merchantId?: string;
}

/** A Tap provider whose charge, list and refund reads are spies over the given copies. */
export function tapReads(options: TapReadsOptions = {}) {
	const {
		charge = chargeFixture("charge-captured-sar"),
		entries,
		rows = [],
		detailError,
	} = options;
	const { provider } = tapAdapter(
		[],
		options.merchantId === undefined ? {} : { merchantId: options.merchantId },
	);
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValue(entries ? { ...charge, refunds: { refund: entries } } : charge);
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockResolvedValue({ refunds: rows, has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund");
	if (detailError) detail.mockRejectedValue(detailError);
	else
		detail.mockImplementation(async (id) => {
			const row = rows.find((refund) => refund.id === id);
			if (!row) throw new Error("missing detail");
			return row;
		});
	return { provider, get, list, detail };
}
