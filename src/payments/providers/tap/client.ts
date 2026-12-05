import type { z } from "zod";
import { PaymentProviderError } from "../../core/errors";
import type { ProviderFetch } from "../../core/provider";
import {
	DEFAULT_PROVIDER_TIMEOUT_MS,
	extractProviderErrorCodes,
	type ProviderErrorClass,
	type ProviderHttpMethod,
	requestProviderJson,
	type SleepFn,
} from "../http";
import {
	tapAuthorizeListSchema,
	tapCaptureChargeRequestSchema,
	tapChargeListSchema,
	tapChargeSchema,
	tapCreateAuthorizeRequestSchema,
	tapCreateChargeRequestSchema,
	tapCreateRefundRequestSchema,
	tapListRequestSchema,
	tapRefundListSchema,
	tapRefundSchema,
} from "./schemas";
import type {
	TapAuthorize,
	TapAuthorizeList,
	TapCaptureChargeRequest,
	TapCharge,
	TapChargeList,
	TapCreateAuthorizeRequest,
	TapCreateChargeRequest,
	TapCreateRefundRequest,
	TapListRequest,
	TapRefund,
	TapRefundList,
} from "./types";
import { errors, sanitizeTapPayload, tapKeyLiveMode } from "./webhook";

/** One host serves test and live mode; the secret key picks the mode. */
export const TAP_DEFAULT_BASE_URL = "https://api.tap.company";

export type TapLanguage = "en" | "ar";

export interface TapClientConfig {
	/** `sk_test_…` or `sk_live_…`; Tap refuses publishable keys (2106). */
	secretKey: string;
	baseUrl?: string | undefined;
	fetch?: ProviderFetch | undefined;
	timeoutMs?: number | undefined;
	/** Test hook for the retry backoff. */
	sleep?: SleepFn | undefined;
}

export interface TapRequestOptions {
	/** Sets the hosted page language through Tap's `lang_code` header. */
	language?: TapLanguage | undefined;
}

// Tap sends most errors as HTTP 400. These codes say Tap or its gateway failed, so the request may
// have applied; 1225 and 1202 are sandbox-verified and missing from Tap's published list.

/** Tap's rate-limit code, sent with HTTP 400 (sandbox-verified). */
export const TAP_RATE_LIMIT_CODE = "1225";
/** Tap's "Duplicate Request": a transient conflict, not a refusal (sandbox-verified). */
export const TAP_DUPLICATE_REQUEST_CODE = "1202";
/** Tap's "Internal server error", sent with HTTP 400: the request may have applied. */
export const TAP_INTERNAL_ERROR_CODE = "9999";
const TAP_GATEWAY_TIMEOUT_CODE = "1151";
const TAP_SERVER_UNAVAILABLE_CODE = "2101";
/** Tap answers an empty list as HTTP 400 with 1251, 1249 or 1250 (sandbox-verified). */
export const TAP_NO_REFUNDS_CODE = "1251";
export const TAP_NO_CHARGES_CODE = "1249";
export const TAP_NO_AUTHORIZES_CODE = "1250";
export const TAP_UNCERTAIN_ERROR_CODES: ReadonlySet<string> = new Set([
	TAP_RATE_LIMIT_CODE,
	TAP_DUPLICATE_REQUEST_CODE,
	TAP_INTERNAL_ERROR_CODE,
	TAP_GATEWAY_TIMEOUT_CODE,
	TAP_SERVER_UNAVAILABLE_CODE,
]);
const RATE_LIMIT_READ_RETRIES = 2;
const RATE_LIMIT_BACKOFF_MS = 500;
// A key without the `sk_test_` or `sk_live_` prefix would skip the `live_mode` check.
const SECRET_KEY_PATTERN = /^sk_(test|live)_[A-Za-z0-9_-]+$/;

const TAP_RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function assertTapResourceId(id: string, what: string): string {
	if (typeof id !== "string" || !TAP_RESOURCE_ID.test(id) || id === "." || id === "..") {
		throw errors.rejected("INVALID_RESOURCE_ID", `${what} ID is not a valid Tap object ID`);
	}
	return encodeURIComponent(id);
}

// An uncertain code anywhere in `errors` decides and is reported; 1225 anywhere is a rate limit.
function tapErrorClass(body: unknown): ProviderErrorClass | undefined {
	const codes = extractProviderErrorCodes(body);
	const [first] = codes;
	if (first === undefined) return undefined;
	const uncertain = codes.find((code) => TAP_UNCERTAIN_ERROR_CODES.has(code));
	return {
		uncertain: uncertain !== undefined,
		rateLimited: codes.includes(TAP_RATE_LIMIT_CODE),
		providerCode: uncertain ?? first,
	};
}

/** Low-level typed Tap v2 client; it refuses an amount finer than Tap accepts, never rounds it. */
export class TapClient {
	readonly baseUrl: string;
	private readonly secretKey: string;
	private readonly fetchImpl: ProviderFetch;
	private readonly timeoutMs: number | undefined;
	private readonly sleep: SleepFn | undefined;

	constructor(config: TapClientConfig) {
		const secretKey = typeof config.secretKey === "string" ? config.secretKey.trim() : "";
		if (secretKey === "") {
			throw errors.notConfigured("`secretKey` is required");
		}
		if (secretKey.startsWith("pk_")) {
			throw errors.notConfigured(
				"`secretKey` is a publishable key (pk_…); use the secret key (sk_…)",
			);
		}
		if (!SECRET_KEY_PATTERN.test(secretKey)) {
			throw errors.notConfigured("`secretKey` must be a Tap secret key (sk_test_… or sk_live_…)");
		}
		this.secretKey = secretKey;
		this.baseUrl = tapBaseUrl(config.baseUrl);
		this.fetchImpl = config.fetch ?? globalThis.fetch;
		this.timeoutMs = config.timeoutMs;
		this.sleep = config.sleep;
	}

	/** True for `sk_live_…` keys. */
	get liveMode(): boolean {
		return tapKeyLiveMode(this.secretKey) === true;
	}

	get mode(): "test" | "live" {
		return this.liveMode ? "live" : "test";
	}

	private request<
		TResponseSchema extends z.ZodTypeAny,
		TBodySchema extends z.ZodTypeAny | undefined = undefined,
	>(args: {
		method: ProviderHttpMethod;
		path: string;
		schema: TResponseSchema;
		label: string;
		body?: TBodySchema extends z.ZodTypeAny ? z.input<TBodySchema> : unknown;
		bodySchema?: TBodySchema;
		options?: TapRequestOptions | undefined;
		/** A read sent as POST (Tap's list endpoints): safe to repeat after a rate limit. */
		read?: boolean;
	}): Promise<z.infer<TResponseSchema>> {
		const headers: Record<string, string> = {
			Authorization: `Bearer ${this.secretKey}`,
			Accept: "application/json",
		};
		if (args.body !== undefined) headers["Content-Type"] = "application/json";
		if (args.options?.language) headers.lang_code = args.options.language;
		const send = (timeoutMs: number | undefined) =>
			requestProviderJson({
				provider: "tap",
				providerName: "Tap",
				baseUrl: this.baseUrl,
				fetchImpl: this.fetchImpl,
				method: args.method,
				path: args.path,
				headers,
				...(args.body === undefined ? {} : { body: args.body }),
				...(args.bodySchema === undefined ? {} : { bodySchema: args.bodySchema }),
				schema: args.schema,
				label: args.label,
				sanitizeBody: sanitizeTapPayload,
				classifyError: tapErrorClass,
				...(timeoutMs === undefined ? {} : { timeoutMs }),
				...(this.sleep === undefined ? {} : { sleep: this.sleep }),
			});
		const checked = async (timeoutMs: number | undefined) =>
			this.assertLiveMode(await send(timeoutMs));
		const isRead = args.method === "GET" || args.read === true;
		return isRead ? this.retryRateLimitedRead(checked, args.method) : checked(this.timeoutMs);
	}

	// A `live_mode` mismatch is not a rejection: a mutation may have applied elsewhere.
	private assertLiveMode<T>(response: T): T {
		const expected = tapKeyLiveMode(this.secretKey);
		if (expected === undefined) return response;
		const record = response as Record<string, unknown> | null;
		const rows = [record, ...LIST_ROW_KEYS.flatMap((key) => listRows(record?.[key]))];
		const contradicting = rows.find(
			(row) => typeof row?.live_mode === "boolean" && row.live_mode !== expected,
		);
		if (contradicting) {
			throw errors.plain(
				`response has \`live_mode: ${String(contradicting.live_mode)}\`, which does not match the secret key`,
				{ body: errors.diagnostic(response) },
			);
		}
		return response;
	}

	// Tap rate-limits with HTTP 400 and 1225, which the shared helper does not retry, so reads get
	// two short retries within `timeoutMs`. A GET's 429 was already retried there.
	private async retryRateLimitedRead<T>(
		send: (timeoutMs: number | undefined) => Promise<T>,
		method: ProviderHttpMethod,
	): Promise<T> {
		const sleep = this.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
		const deadline = Date.now() + (this.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS);
		let timeoutMs = this.timeoutMs;
		for (let attempt = 0; ; attempt++) {
			try {
				return await send(timeoutMs);
			} catch (error) {
				const retriedByHelper =
					error instanceof PaymentProviderError && error.status === 429 && method === "GET";
				const retry =
					error instanceof PaymentProviderError && error.rateLimited && !retriedByHelper;
				if (!retry || attempt >= RATE_LIMIT_READ_RETRIES) throw error;
				const delay = RATE_LIMIT_BACKOFF_MS * 2 ** attempt;
				if (delay >= deadline - Date.now()) throw error;
				await sleep(delay);
				const remainingMs = Math.floor(deadline - Date.now());
				if (remainingMs <= 0) throw error;
				timeoutMs = remainingMs;
			}
		}
	}

	/** `POST /v2/charges`. A reused key replays the charge for 24 hours without comparing bodies. */
	async createCharge(
		body: TapCreateChargeRequest,
		options?: TapRequestOptions,
	): Promise<TapCharge> {
		return this.request({
			method: "POST",
			path: "/v2/charges",
			body,
			bodySchema: tapCreateChargeRequestSchema,
			schema: tapChargeSchema,
			label: "createCharge",
			options,
		});
	}

	/** `GET /v2/charges/:id`, the authoritative charge state; the list lags. */
	async retrieveCharge(chargeId: string): Promise<TapCharge> {
		return this.request({
			method: "GET",
			path: `/v2/charges/${assertTapResourceId(chargeId, "charge")}`,
			schema: tapChargeSchema,
			label: "retrieveCharge",
		});
	}

	/** `POST /v2/charges/list`. New charges take 10+ seconds to appear: use it to find IDs only. */
	async listCharges(body: TapListRequest): Promise<TapChargeList> {
		const page = () =>
			this.request({
				method: "POST",
				path: "/v2/charges/list",
				body,
				bodySchema: tapListRequestSchema,
				schema: tapChargeListSchema,
				label: "listCharges",
				read: true,
			});
		return orEmptyList(TAP_NO_CHARGES_CODE, { charges: [], has_more: false }, page);
	}

	/** `POST /v2/refunds`. A replayed `reference.idempotent` returns the original refund. */
	async createRefund(body: TapCreateRefundRequest): Promise<TapRefund> {
		return this.request({
			method: "POST",
			path: "/v2/refunds",
			body,
			bodySchema: tapCreateRefundRequestSchema,
			schema: tapRefundSchema,
			label: "createRefund",
		});
	}

	/** `GET /v2/refunds/:id`. Unlike `charge.refunds.refund[]`, it includes `reference.merchant`. */
	async retrieveRefund(refundId: string): Promise<TapRefund> {
		return this.request({
			method: "GET",
			path: `/v2/refunds/${assertTapResourceId(refundId, "refund")}`,
			schema: tapRefundSchema,
			label: "retrieveRefund",
		});
	}

	/** `POST /v2/refunds/list`, newest first; filtered by `charges` it needs no `period`. */
	async listRefunds(
		body: TapListRequest & { charges?: string[]; refunds?: string[] },
	): Promise<TapRefundList> {
		const page = () =>
			this.request({
				method: "POST",
				path: "/v2/refunds/list",
				body,
				bodySchema: tapListRequestSchema,
				schema: tapRefundListSchema,
				label: "listRefunds",
				read: true,
			});
		return orEmptyList(TAP_NO_REFUNDS_CODE, { refunds: [], has_more: false }, page);
	}

	async createAuthorize(
		body: TapCreateAuthorizeRequest,
		options?: TapRequestOptions,
	): Promise<TapAuthorize> {
		return this.request({
			method: "POST",
			path: "/v2/authorize",
			body,
			bodySchema: tapCreateAuthorizeRequestSchema,
			schema: tapChargeSchema,
			label: "createAuthorize",
			options,
		});
	}

	async retrieveAuthorize(authorizeId: string): Promise<TapAuthorize> {
		return this.request({
			method: "GET",
			path: `/v2/authorize/${assertTapResourceId(authorizeId, "authorize")}`,
			schema: tapChargeSchema,
			label: "retrieveAuthorize",
		});
	}

	async listAuthorizes(body: TapListRequest): Promise<TapAuthorizeList> {
		const page = () =>
			this.request({
				method: "POST",
				path: "/v2/authorize/list",
				body,
				bodySchema: tapListRequestSchema,
				schema: tapAuthorizeListSchema,
				label: "listAuthorizes",
				read: true,
			});
		return orEmptyList(TAP_NO_AUTHORIZES_CODE, { authorizes: [], has_more: false }, page);
	}

	async voidAuthorize(authorizeId: string): Promise<TapAuthorize> {
		return this.request({
			method: "POST",
			path: `/v2/authorize/${assertTapResourceId(authorizeId, "authorize")}/void`,
			schema: tapChargeSchema,
			label: "voidAuthorize",
		});
	}

	/** Captures an authorization as a new `chg_…` charge, which refunds then target. */
	async captureAuthorize(authorizeId: string, body: TapCaptureChargeRequest): Promise<TapCharge> {
		assertTapResourceId(authorizeId, "authorize");
		return this.request({
			method: "POST",
			path: "/v2/charges",
			body: { ...body, source: { id: authorizeId } },
			bodySchema: tapCaptureChargeRequestSchema,
			schema: tapChargeSchema,
			label: "captureAuthorize",
		});
	}
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** True for `localhost`, `127.0.0.1` and `[::1]`, which Tap can never reach. */
export function isLoopbackUrl(url: string): boolean {
	try {
		return LOOPBACK_HOSTS.has(new URL(url).hostname);
	} catch {
		return false;
	}
}

function tapBaseUrl(configured: string | undefined): string {
	const baseUrl = (configured?.trim() || TAP_DEFAULT_BASE_URL).replace(/\/+$/, "");
	let parsed: URL | undefined;
	try {
		parsed = new URL(baseUrl);
	} catch {
		parsed = undefined;
	}
	const allowed =
		parsed?.protocol === "https:" || (parsed?.protocol === "http:" && isLoopbackUrl(baseUrl));
	if (!allowed) {
		throw errors.notConfigured("`baseUrl` must be an absolute https URL (http only for localhost)");
	}
	return baseUrl;
}

const LIST_ROW_KEYS = ["charges", "refunds", "authorizes"] as const;

function listRows(value: unknown): Array<Record<string, unknown> | null> {
	return Array.isArray(value) ? (value as Array<Record<string, unknown> | null>) : [];
}

// Raw entries: one without a readable code may be a failed read, never "no rows".
function isEmptyListEnvelope(body: unknown, code: string): boolean {
	if (typeof body !== "object" || body === null) return false;
	const entries = (body as { errors?: unknown }).errors;
	if (!Array.isArray(entries) || entries.length === 0) return false;
	return entries.every((entry: unknown) => {
		if (typeof entry !== "object" || entry === null) return false;
		const value = (entry as { code?: unknown }).code;
		return (typeof value === "string" || typeof value === "number") && String(value) === code;
	});
}

// Any other code next to the empty-list code means the list was not read.
async function orEmptyList<T>(code: string, empty: T, list: () => Promise<T>): Promise<T> {
	try {
		return await list();
	} catch (error) {
		if (
			error instanceof PaymentProviderError &&
			error.rejected &&
			error.providerCode === code &&
			isEmptyListEnvelope(error.body, code)
		) {
			return empty;
		}
		throw error;
	}
}
