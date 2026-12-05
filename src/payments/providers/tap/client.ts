import type { z } from "zod";
import { PaymentPluginError, PaymentProviderError } from "../../core/errors";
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
import { sanitizeTapPayload, tapDiagnosticPayload, tapKeyLiveMode } from "./webhook";

/** One host serves test and live mode; the secret key picks the mode. */
export const TAP_DEFAULT_BASE_URL = "https://api.tap.company";

export type TapLanguage = "en" | "ar";

export interface TapClientConfig {
	/** `sk_test_…` or `sk_live_…`. Publishable keys (`pk_…`) are refused by Tap's server API (2106). */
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

/*
 * Tap sends most errors with HTTP 400, which the shared helper reads as a definitive refusal of a
 * mutation. The codes below override that: each says Tap or a gateway behind it failed or pushed
 * back, so the request may or may not have applied, and the caller must recover with the same key.
 *
 * | Code | Meaning                          | Source                                             |
 * |------|----------------------------------|----------------------------------------------------|
 * | 1225 | API request limit exceeded       | sandbox-verified (not in Tap's published list)     |
 * | 1202 | Duplicate request, try later     | sandbox-verified (not in Tap's published list)     |
 * | 9999 | Internal server error            | documented, and sandbox-verified                   |
 * | 1151 | Gateway timed out                | documented; uncertain class inferred from meaning  |
 * | 2101 | Server unavailable (overloaded)  | documented; uncertain class inferred from meaning  |
 *
 * Tap's published list (developers.tap.company/reference/charge-response-codes) has no other
 * infrastructure or timeout code among its API errors. The charge and refund response codes for
 * timed-out and unknown outcomes (801/901, 701/801) describe an object's status, not a failed
 * request, and are handled by the status mapping.
 *
 * `errors` is an array, and every entry counts: a validation code next to 1151 still reports a
 * gateway timeout, so one uncertain code anywhere makes the whole answer uncertain.
 */

/** Tap's rate-limit code, sent with HTTP 400 (sandbox-verified). */
export const TAP_RATE_LIMIT_CODE = "1225";
/** "Duplicate Request. Please try again later.": a transient conflict, not a refusal (sandbox). */
export const TAP_DUPLICATE_REQUEST_CODE = "1202";
/** "Internal server error", sent with HTTP 400: Tap failed, so the request may or may not have applied. */
export const TAP_INTERNAL_ERROR_CODE = "9999";
/** "Gateway timed out" (documented): the gateway may have applied the request after Tap gave up. */
export const TAP_GATEWAY_TIMEOUT_CODE = "1151";
/** "The server is currently unavailable (overloaded or down)" (documented). */
export const TAP_SERVER_UNAVAILABLE_CODE = "2101";
/**
 * Tap answers a list with no matches as an error, not as `[]`: HTTP 400 with `http_code: "404"`
 * and 1251 "Refunds not found", 1249 "Charges not found" or 1250 "Authorizes not found"
 * (sandbox-verified).
 */
export const TAP_NO_REFUNDS_CODE = "1251";
export const TAP_NO_CHARGES_CODE = "1249";
export const TAP_NO_AUTHORIZES_CODE = "1250";
/** Codes Tap sends with HTTP 400 that do not prove the request was refused (see the table above). */
export const TAP_UNCERTAIN_ERROR_CODES: ReadonlySet<string> = new Set([
	TAP_RATE_LIMIT_CODE,
	TAP_DUPLICATE_REQUEST_CODE,
	TAP_INTERNAL_ERROR_CODE,
	TAP_GATEWAY_TIMEOUT_CODE,
	TAP_SERVER_UNAVAILABLE_CODE,
]);
const RATE_LIMIT_READ_RETRIES = 2;
const RATE_LIMIT_BACKOFF_MS = 500;
/**
 * Tap documents only the prefix; the body is matched loosely. A key that is neither `sk_test_` nor
 * `sk_live_` would silently skip the `live_mode` check, so it is refused at startup.
 */
const SECRET_KEY_PATTERN = /^sk_(test|live)_[A-Za-z0-9_-]+$/;

/** Tap object IDs look like `chg_TS03A4120261937Bm420212603`; anything else never reaches a URL path. */
const TAP_RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function assertTapResourceId(id: string, what: string): string {
	if (typeof id !== "string" || !TAP_RESOURCE_ID.test(id) || id === "." || id === "..") {
		throw new PaymentPluginError(
			"INVALID_RESOURCE_ID",
			`tap: ${what} ID is not a valid Tap object ID`,
			undefined,
			{ rejected: true },
		);
	}
	return encodeURIComponent(id);
}

/**
 * How a Tap error envelope qualifies its HTTP status. Any uncertain code among the `errors` entries
 * makes the answer uncertain (see the table above) and becomes the reported `providerCode`, so a
 * caller matching codes (1202, an empty-list code) sees the one that decides; otherwise the first
 * entry's code is reported. 1225 anywhere is a rate limit.
 */
export function tapErrorClass(body: unknown): ProviderErrorClass | undefined {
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

/**
 * Low-level, typed Tap Payments v2 client. It validates request bodies before dispatch and
 * response shapes after, and inherits the shared HTTP rules: GETs retry on 429/5xx, mutations never
 * retry, and a 4xx answer to a mutation is a definitive rejection (`rejected: true`) unless an
 * entry of Tap's `errors` array says otherwise (`tapErrorClass`). Tap error codes surface as
 * `PaymentProviderError.providerCode`.
 *
 * Amount precision: `createCharge`, `createAuthorize`, `captureAuthorize` and `createRefund` refuse
 * an `amount` with more decimal places than Tap accepts, before anything is sent, and never round
 * it. The call fails with a `PaymentProviderError` (`rejected: true`) whose cause is a
 * `ProviderValidationError`. Charges, authorizations and captures take the currency's ISO 4217
 * decimals (`tapChargeRequestDecimals`). Refunds take three decimals for BHD, KWD and OMR and at
 * most two for every other currency, JOD included (`tapRefundRequestDecimals`).
 */
export class TapClient {
	readonly baseUrl: string;
	private readonly secretKey: string;
	private readonly fetchImpl: ProviderFetch;
	private readonly timeoutMs: number | undefined;
	private readonly sleep: SleepFn | undefined;

	constructor(config: TapClientConfig) {
		const secretKey = typeof config.secretKey === "string" ? config.secretKey.trim() : "";
		if (secretKey === "") {
			throw new PaymentPluginError("PROVIDER_NOT_CONFIGURED", "tap: `secretKey` is required");
		}
		if (secretKey.startsWith("pk_")) {
			throw new PaymentPluginError(
				"PROVIDER_NOT_CONFIGURED",
				"tap: `secretKey` is a publishable key (pk_…); use the secret key (sk_…)",
			);
		}
		if (!SECRET_KEY_PATTERN.test(secretKey)) {
			throw new PaymentPluginError(
				"PROVIDER_NOT_CONFIGURED",
				"tap: `secretKey` must be a Tap secret key (sk_test_… or sk_live_…)",
			);
		}
		this.secretKey = secretKey;
		this.baseUrl = tapBaseUrl(config.baseUrl);
		this.fetchImpl = config.fetch ?? globalThis.fetch;
		this.timeoutMs = config.timeoutMs;
		this.sleep = config.sleep;
	}

	/** True for `sk_live_…` keys. Test keys produce objects with `live_mode: false`. */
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

	/**
	 * Refuses a response whose `live_mode` contradicts the key, e.g. a proxy or `baseUrl` pointing
	 * at the other environment. Not a rejection: a mutation may have been applied there. A list is
	 * checked row by row as well as on its envelope: a row from the other environment means the
	 * list cannot be trusted at all.
	 */
	private assertLiveMode<T>(response: T): T {
		const expected = tapKeyLiveMode(this.secretKey);
		if (expected === undefined) return response;
		const record = response as Record<string, unknown> | null;
		const rows = [record, ...LIST_ROW_KEYS.flatMap((key) => listRows(record?.[key]))];
		const contradicting = rows.find(
			(row) => typeof row?.live_mode === "boolean" && row.live_mode !== expected,
		);
		if (contradicting) {
			throw new PaymentProviderError(
				"tap",
				`tap: response has \`live_mode: ${String(contradicting.live_mode)}\`, which does not match the secret key`,
				{ body: tapDiagnosticPayload(response) },
			);
		}
		return response;
	}

	/**
	 * Tap answers rate limiting with HTTP 400 and code 1225 ("API Request limit exceeded"), which
	 * the shared helper does not retry. Reads are safe to repeat, so they get two short retries.
	 * An HTTP 429 on a GET was already retried by the shared helper and is not multiplied here; a
	 * 429 on a list (a POST) was not, so it is. Mutations are never retried.
	 *
	 * `timeoutMs` bounds the whole read, attempts and sleeps together: each retry gets only the
	 * time left, and a sleep that would outlast it ends the read with the last error instead.
	 */
	private async retryRateLimitedRead<T>(
		send: (timeoutMs: number | undefined) => Promise<T>,
		method: ProviderHttpMethod,
	): Promise<T> {
		const sleep = this.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
		// The first attempt passes the configured value through, so the shared helper still
		// validates it; the deadline matters only once that attempt has run.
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

	// Charges ----------------------------------------------------------------------------------

	/**
	 * `POST /v2/charges`. Tap's `reference.idempotent` replays the existing charge for 24 hours
	 * **without comparing bodies**, and a replay returns the charge's current state, so a reused key
	 * can return a captured charge with a different amount. Callers must check the response.
	 */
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

	/** `GET /v2/charges/:id`, the authoritative charge state. Prefer it over the lagging list. */
	async retrieveCharge(chargeId: string): Promise<TapCharge> {
		return this.request({
			method: "GET",
			path: `/v2/charges/${assertTapResourceId(chargeId, "charge")}`,
			schema: tapChargeSchema,
			label: "retrieveCharge",
		});
	}

	/**
	 * `POST /v2/charges/list`. Dates are Unix milliseconds and at most 31 days apart. New charges
	 * can take more than 10 seconds to appear and listed statuses can be stale, so use it only to
	 * discover IDs, then read each charge with `retrieveCharge`. No match (1249) is an empty list.
	 */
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

	// Refunds ----------------------------------------------------------------------------------

	/**
	 * `POST /v2/refunds`. A replayed `reference.idempotent` returns the original refund unchanged. An
	 * amount finer than `tapRefundRequestDecimals(currency)` is refused before dispatch (see the class).
	 */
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

	/**
	 * `POST /v2/refunds/list`, newest first, as full refund objects. Filtered by `charges` it needs
	 * no `period`. A charge with no refunds (1251) is an empty list.
	 */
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

	// Authorize, capture and void (manual capture; not used by the v1 provider) ---------------------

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

	/** `POST /v2/authorize/list`. No match (1250) is an empty list. */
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

	/** `POST /v2/authorize/:id/void`. Returns the authorization with `status: VOID`. */
	async voidAuthorize(authorizeId: string): Promise<TapAuthorize> {
		return this.request({
			method: "POST",
			path: `/v2/authorize/${assertTapResourceId(authorizeId, "authorize")}/void`,
			schema: tapChargeSchema,
			label: "voidAuthorize",
		});
	}

	/**
	 * Captures an authorization by creating a new charge whose `source.id` is the `auth_…` ID. The
	 * capture is a new `chg_…` object, and refunds target that charge, not the authorization.
	 */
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

/** The API origin: absolute HTTPS, or plain HTTP to a loopback host for local test doubles. */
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
		throw new PaymentPluginError(
			"PROVIDER_NOT_CONFIGURED",
			"tap: `baseUrl` must be an absolute https URL (http only for localhost)",
		);
	}
	return baseUrl;
}

/** The row arrays of Tap's list envelopes. */
const LIST_ROW_KEYS = ["charges", "refunds", "authorizes"] as const;

function listRows(value: unknown): Array<Record<string, unknown> | null> {
	return Array.isArray(value) ? (value as Array<Record<string, unknown> | null>) : [];
}

/**
 * Whether `body` is an unambiguous empty-list envelope: a non-empty `errors` array in which every
 * original entry is an object whose readable `code` is `code`. The entries are checked as Tap sent
 * them, not through `extractProviderErrorCodes`, which skips an entry without a code: an entry
 * with no readable code may describe a failed read, so it never counts as "no rows".
 */
function isEmptyListEnvelope(body: unknown, code: string): boolean {
	if (typeof body !== "object" || body === null) return false;
	const errors = (body as { errors?: unknown }).errors;
	if (!Array.isArray(errors) || errors.length === 0) return false;
	return errors.every((entry: unknown) => {
		if (typeof entry !== "object" || entry === null) return false;
		const value = (entry as { code?: unknown }).code;
		return (typeof value === "string" || typeof value === "number") && String(value) === code;
	});
}

/**
 * The empty list Tap reports as error `code`, or the error itself. Only an unambiguous empty-list
 * envelope counts (`isEmptyListEnvelope`): a definitive refusal in which every `errors` entry
 * carries `code`. One that also carries any other code (an uncertain one, or a refusal such as 2107
 * "authorization required"), or an entry without a readable code, says the list was not read, so
 * it is never "no rows", even when the empty-list code comes first.
 */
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
