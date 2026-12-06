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

/** `row` with a request key of its own: copies of one recording share its key, which contests it. */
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
	/** Builds the body from the request instead of `body`; an `Error` it returns, fetch throws. */
	reply?: (call: RecordedCall) => unknown;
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
		const call: RecordedCall = {
			method,
			path: url.pathname,
			url: url.toString(),
			headers: new Headers(init?.headers),
			body: rawBody === undefined ? undefined : JSON.parse(rawBody),
		};
		calls.push(call);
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
		const body = route.reply ? route.reply(call) : route.body;
		if (body instanceof Error) throw body;
		return new Response(body === undefined ? "" : JSON.stringify(body), {
			status: route.status ?? 200,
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

/** What `promise` rejected with; it fails when the promise resolves. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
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

/** A body, an `Error` that fetch throws, `withStatus(...)`, or a function of the request. */
export type TapReply = unknown;

const statusReplies = new WeakSet<object>();

/** A reply with an HTTP status other than 200, such as a Tap error envelope. */
export function withStatus(status: number, body?: unknown): TapReply {
	const reply = { status, body };
	statusReplies.add(reply);
	return reply;
}

function isStatusReply(answer: unknown): answer is { status: number; body: unknown } {
	return typeof answer === "object" && answer !== null && statusReplies.has(answer);
}

/** The HTTP helper tries a failing GET three times. */
function attempts(method: string, answer: TapReply): number {
	if (method !== "GET") return 1;
	if (answer instanceof Error) return 3;
	return isStatusReply(answer) && [429, 500, 502, 503, 504].includes(answer.status) ? 3 : 1;
}

/** Routes answering one client call per answer, in turn; the last answer repeats. */
export function replies(
	method: string,
	path: string | RegExp,
	answers: TapReply | readonly TapReply[],
): FakeRoute[] {
	const list: readonly TapReply[] = Array.isArray(answers) ? answers : [answers];
	return list.map((answer, index) => {
		const route: FakeRoute =
			answer instanceof Error
				? { method, path, error: answer }
				: isStatusReply(answer)
					? { method, path, status: answer.status, body: answer.body }
					: typeof answer === "function"
						? { method, path, reply: answer as (call: RecordedCall) => unknown }
						: { method, path, body: answer };
		if (index < list.length - 1) route.times = attempts(method, answer);
		return route;
	});
}

export const CHARGE_GET = /^\/v2\/charges\/(?!list$)[^/]+$/;
export const REFUND_GET = /^\/v2\/refunds\/(?!list$)[^/]+$/;
export const REFUND_LIST = "/v2/refunds/list";

export interface TapRoutes {
	/** What a charge GET answers, in turn when a list; default the captured SAR charge. */
	charge?: TapReply | readonly TapReply[];
	/** Replaces the embedded refunds of every charge answer that is a body. */
	entries?: TapEmbeddedRefund[];
	/** One refund list page; each row also answers its own GET. */
	rows?: TapRefund[];
	/** What the refund list answers, in turn when a list; replaces the `rows` page. */
	list?: TapReply | readonly TapReply[];
	/** Refund GET answers by ID, ahead of the rows. */
	details?: Record<string, TapReply | readonly TapReply[]>;
	/** Answers every refund GET that `details` does not name, instead of the rows. */
	detail?: TapReply | readonly TapReply[];
	/** Extra routes, ahead of all the others. */
	routes?: FakeRoute[];
}

/** A route table for Tap's charge, refund list and refund reads, over `fakeFetch`. */
export function tapRoutes(spec: TapRoutes = {}): FakeRoute[] {
	const { entries, rows = [] } = spec;
	const charges: TapReply[] = [spec.charge ?? chargeFixture("charge-captured-sar")].flat();
	const answered = entries
		? charges.map((charge) =>
				charge instanceof Error || isStatusReply(charge) || typeof charge === "function"
					? charge
					: { ...(charge as TapCharge), refunds: { refund: entries } },
			)
		: charges;
	return [
		...(spec.routes ?? []),
		...replies("GET", CHARGE_GET, answered),
		...replies("POST", REFUND_LIST, spec.list ?? { refunds: rows, has_more: false }),
		...Object.entries(spec.details ?? {}).flatMap(([id, answers]) =>
			replies("GET", `/v2/refunds/${id}`, answers),
		),
		...(spec.detail === undefined
			? rows.map((row) => ({ method: "GET", path: `/v2/refunds/${row.id}`, body: row }))
			: replies("GET", REFUND_GET, spec.detail)),
	];
}

export function requestedId(call: RecordedCall): string {
	return decodeURIComponent(call.path.split("/").at(-1) ?? "");
}

/** A Tap provider over `tapRoutes(spec)`, with the requests it sent. */
export function routedTap(
	spec: TapRoutes = {},
	options: Partial<TapOptions> = {},
	seams: Parameters<typeof createTapProvider>[1] = {},
) {
	const { provider, http } = tapAdapter(tapRoutes(spec), options, seams);
	const calls = http.calls;
	const to = (path: string | RegExp) =>
		calls.filter((call) => (typeof path === "string" ? call.path === path : path.test(call.path)));
	/** A failing GET counts once per attempt. */
	const hits = (path: string | RegExp) => to(path).length;
	const ids = (path: string | RegExp) => to(path).map(requestedId);
	return { provider, calls, hits, ids };
}
