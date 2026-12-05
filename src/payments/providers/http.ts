import type { z } from "zod";
import {
	PaymentProviderError,
	ProviderValidationError,
	type ProviderValidationIssue,
	recognisedErrorName,
} from "../core/errors";
import { isRecord } from "../core/guards";
import { PaymentMoneyParseError, type PaymentMoneyParseErrorCode } from "../core/money";
import type { ProviderFetch } from "../core/provider";
export type ProviderHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export const DEFAULT_PROVIDER_TIMEOUT_MS = 15000;
const MAX_GET_RETRIES = 2;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const BASE_BACKOFF_MS = 250;
const UNCERTAIN_CLIENT_ERROR_STATUSES: ReadonlySet<number> = new Set([408, 409, 425, 429, 499]);
export type SleepFn = (ms: number) => Promise<void>;
/**
 * Removes credentials, tokens and bearer URLs from a body before an error carries it. Errors reach
 * logs, `cause` chains and merchant code, so each client scrubs them where they are first built.
 */
export type ProviderBodySanitizer = (body: unknown) => unknown;
const keepBody: ProviderBodySanitizer = (body) => body;

/** A URL with a scheme (`https://…`), wherever it sits in a piece of text. */
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const WHOLE_URL = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
export const REDACTED_URL = "[redacted-url]";

/**
 * Replaces every URL in free text. Provider messages can quote a URL from the request (a callback
 * or return URL whose path carries a bearer token), and a message travels further than the field it
 * came from: logs, `error.message`, wrapped errors and persisted failure reasons.
 */
export function redactUrls(text: string): string {
	return text.replace(URL_IN_TEXT, REDACTED_URL);
}

/** True when the whole string, trimmed, is a URL. */
export function isUrlValued(text: string): boolean {
	return WHOLE_URL.test(text.trim());
}

export { ProviderValidationError, type ProviderValidationIssue };

/**
 * A path segment kept verbatim: a short plain field name (that the credential scrubber leaves as it
 * is, `sanitizedSegment`) or an array index.
 */
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9_-]{1,40}$/;
export const REDACTED_PATH_SEGMENT = "[redacted]";
/** At most this many issues are kept; the rest are counted. */
const MAX_VALIDATION_ISSUES = 10;

/**
 * A path segment as a validation cause keeps it: verbatim when it is a short plain field name that
 * the credential scrubber leaves unchanged, otherwise `REDACTED_PATH_SEGMENT`. A merchant metadata
 * key can be short and plain and still be a credential (`sk_test_…`), so the allowlist alone is not
 * enough (review round 11, important 3).
 */
function sanitizedSegment(segment: string): string {
	return SAFE_PATH_SEGMENT.test(segment) && scrubDiagnosticText(segment) === segment
		? segment
		: REDACTED_PATH_SEGMENT;
}

/**
 * The `cause` a schema failure carries instead of the raw `ZodError` (`ProviderValidationError`). A
 * ZodError keeps every issue's path, and a path names the merchant's own keys verbatim (a metadata
 * key can be a private URL or a credential), both in `issues` and in its serialized message; some
 * issue messages (and fields such as `unrecognized_keys`' `keys`) also quote the keys or the value
 * that failed. This keeps each issue's code and its path, with every segment that is not a short
 * plain field name the credential scrubber leaves as it is, or an index, redacted
 * (`sanitizedSegment`), and drops everything else, messages included (review rounds 10 and 11,
 * important 3). The cause's own message is built from that sanitized summary alone.
 */
export function validationCause(error: unknown): ProviderValidationError {
	const raw = isRecord(error) && Array.isArray(error.issues) ? (error.issues as unknown[]) : [];
	const issues = raw.slice(0, MAX_VALIDATION_ISSUES).map((issue): ProviderValidationIssue => {
		const code = isRecord(issue) && typeof issue.code === "string" ? issue.code : "invalid";
		const path = isRecord(issue) && Array.isArray(issue.path) ? (issue.path as unknown[]) : [];
		return {
			code: sanitizedSegment(code),
			path: path.map((segment) =>
				typeof segment === "number"
					? segment
					: typeof segment === "string"
						? sanitizedSegment(segment)
						: REDACTED_PATH_SEGMENT,
			),
		};
	});
	return new ProviderValidationError(issues, Math.max(0, raw.length - MAX_VALIDATION_ISSUES));
}

/** Static wording for each money-parse code: what a refused request amount may say about itself. */
const AMOUNT_PARSE_MESSAGES: Readonly<Record<PaymentMoneyParseErrorCode, string>> = {
	INVALID_FORMAT: "it is not a non-negative decimal string",
	UNKNOWN_CURRENCY: "its currency is not supported",
	TOO_MANY_DECIMALS: "it has more decimals than its currency allows",
	AMOUNT_TOO_LARGE: "it is too large",
};

/**
 * Why a request amount was refused, without the amount: a static sentence for the parse code. The
 * money parser quotes the value it refused, and a merchant can pass anything there by mistake (a
 * private URL, a token), so neither its message nor its value reaches a provider error (review
 * round 12, important 1).
 */
export function amountParseReason(error: unknown): string {
	return error instanceof PaymentMoneyParseError
		? AMOUNT_PARSE_MESSAGES[error.code]
		: "it cannot be read as an amount";
}

/**
 * A request currency as an error message may name it: the code itself when it looks like one (three
 * capital letters), otherwise a placeholder. Refusals of an unknown currency run before the money
 * parser, on the same merchant input.
 */
export function requestCurrencyLabel(currency: unknown): string {
	return typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? currency : "(unreadable)";
}

/**
 * The `cause` a refused request amount carries instead of the parser's own error: the same class and
 * parse code, the static sentence of `amountParseReason`, and no `input`. Undefined for anything that
 * is not a money-parse error, which callers rethrow or describe without a cause.
 */
export function amountParseCause(error: unknown): PaymentMoneyParseError | undefined {
	if (!(error instanceof PaymentMoneyParseError)) return undefined;
	return new PaymentMoneyParseError(
		error.code,
		`amount refused: ${amountParseReason(error)}`,
		undefined,
	);
}

/**
 * `scrubDiagnosticText` on every string of a JSON value, keys included. Applied to every body a
 * provider error carries, after the provider's own sanitizer: that sanitizer drops fields by name,
 * and this catches what free text still quotes (a URL, a bearer value, a key). A field-error map
 * names request fields by key, and a gateway can quote a URL as one, so keys are scrubbed too; the
 * code, class and conflict checks read the raw body, never this copy. Adapters apply it to the
 * copy an exception of their own carries too, after their sanitizer, since that sanitizer keeps
 * routing identifiers (a merchant's order reference can be a URL) verbatim.
 */
export function scrubDiagnosticDeep(value: unknown): unknown {
	if (typeof value === "string") return scrubDiagnosticText(value);
	if (Array.isArray(value)) return value.map(scrubDiagnosticDeep);
	if (!isRecord(value)) return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value)) {
		// The payer's identity never reaches a diagnostic copy (round 15, adapter important 3), whether
		// a field's name says it holds one or the name is itself an identity (an email used as a
		// field-error key, round 16).
		if (isPayerIdentityField(key)) continue;
		out[scrubDiagnosticText(key)] = scrubDiagnosticDeep(child);
	}
	return out;
}

/**
 * Field names that hold the payer's identity in any provider body: the customer object, names
 * (a cardholder's included), email addresses, phone numbers, postal addresses and IP addresses.
 * Compared folded like credential fields (`credentialFieldKey`). Dropped from every diagnostic copy
 * (`scrubDiagnosticDeep`: error bodies and the copies adapters attach to their own errors), so an
 * error that reaches logs and merchant code never carries them (round 15, adapter important 3).
 */
const PAYER_IDENTITY_FIELD_KEYS: ReadonlySet<string> = new Set([
	"customer",
	"customers",
	"name",
	"firstname",
	"middlename",
	"lastname",
	"fullname",
	"cardholder",
	"cardholdername",
	"holdername",
	"nameoncard",
	"email",
	"emailaddress",
	"receiptemail",
	"phone",
	"phones",
	"phonenumber",
	"mobile",
	"mobilenumber",
	"address",
	"billingaddress",
	"shippingaddress",
	"ip",
	"ipaddress",
	"clientip",
	"customerip",
	"remoteip",
]);

/** Whether a field name holds the payer's identity (`PAYER_IDENTITY_FIELD_KEYS`). */
export function isPayerIdentityField(key: string): boolean {
	return PAYER_IDENTITY_FIELD_KEYS.has(credentialFieldKey(key));
}

/**
 * GCC mobile numbers written without the `+` (round 16): a Saudi or Emirati local number with its
 * trunk `0` (`05XXXXXXXX`), and a number with its country code and no prefix (`9665XXXXXXXX`,
 * `9715XXXXXXXX`, `9655XXXXXXX`, `9743XXXXXXX`, `9733XXXXXXX`, `9689XXXXXXX`), or with `00` in
 * place of the `+`. Matched only as a whole run of digits, not inside a longer one, an identifier
 * (`re_9665…`, a UUID segment) or a decimal amount: an ID or amount that merely contains such
 * digits stays.
 */
const GCC_MOBILE_PATTERN =
	/(?<![\w.-])(?:00)?(?:05\d{8}|9665\d{8}|9715\d{8}|965[569]\d{7}|974[3567]\d{7}|973[36]\d{7}|968[79]\d{7})(?![\w-]|\.\d)/g;

/**
 * GCC mobile numbers written in groups (round 17, adapter important 6): the national number split by
 * single spaces or dashes the way people write it (`055 123 4567`, `+966 55 123 4567`,
 * `00971-50-123-4567`, `+965 5123 4567`), with or without the country code's `+` or `00`. The same
 * prefixes as `GCC_MOBILE_PATTERN`, and the same boundaries: never inside an identifier, a UUID
 * segment, a longer run of digits or a decimal amount, so IDs, amounts, epochs, ISO timestamps, BINs
 * and authorization codes stay.
 */
const GCC_GROUPED_MOBILE_PATTERN =
	/(?<![\w.+-])(?:(?:\+|00)?(?:966|971)[ -]?5\d|05\d)[ -]?\d{3}[ -]?\d{4}(?![\w-]|\.\d)|(?<![\w.+-])(?:\+|00)?(?:965[ -]?[569]|974[ -]?[3567]|973[ -]?[36]|968[ -]?[79])\d{3}[ -]?\d{4}(?![\w-]|\.\d)/g;

/**
 * IPv4 addresses in free text (round 18, adapter important 3): four dotted groups of one to three
 * digits, not inside a longer dotted or alphanumeric run, so versions such as `v1.2.3.4` and decimal
 * amounts stay. A value explicitly labeled a version (`version=1.2.3.4`, `ver: 1.2.3.4`) stays too
 * (round 19, adapter nit), but only when the whole field name is `version` or `ver` (round 20,
 * adapter important 6): the name must start at a boundary, so `server=192.0.2.17` or
 * `driver=10.0.0.7`, whose names merely end in "ver", are redacted like any other address.
 */
const IPV4_PATTERN =
	/(?<![\w.])(?<!(?<![\w.-])(?:[Vv]ersion|VERSION|[Vv]er|VER)\s?[=:]\s?)(?:\d{1,3}\.){3}\d{1,3}(?![\w]|\.\d)/g;

/** The longest textual IPv6 address without an embedded IPv4 tail: eight groups of four and seven colons. */
const IPV6_MAX_LENGTH = 39;
const IPV6_GROUP = /^[0-9A-Fa-f]{1,4}$/;
const HEX_LABEL_CHAR = /^[0-9A-Fa-f:]$/;
/**
 * The longest run before a closing colon whose all-hex label still makes a candidate address
 * ambiguous enough to redact the whole run (round 21): a label as long as an address, then the
 * address. A longer run of hex groups is a token, not an address with a label.
 */
const IPV6_AMBIGUOUS_RUN = 2 * IPV6_MAX_LENGTH + 1;

/**
 * Whether `text` is one IPv6 address: eight hex groups, or at most seven around a single `::` (with
 * at least one group, so a bare `::` or a namespace separator is not an address).
 */
function isIpv6Address(text: string): boolean {
	if (text.length < 3 || text.length > IPV6_MAX_LENGTH) return false;
	const halves = text.split("::");
	if (halves.length > 2) return false;
	const groups = halves.flatMap((half) => (half === "" ? [] : half.split(":")));
	if (!groups.every((group) => IPV6_GROUP.test(group))) return false;
	return halves.length === 1 ? groups.length === 8 : groups.length >= 1 && groups.length <= 7;
}

/**
 * IPv6 addresses in free text (rounds 18 to 20): the full eight-group form, or a compressed form
 * with `::` (`fe80::1`, `2001:db8::8a2e:370:7334`, `::1`). Each maximal run of word characters and
 * colons is one candidate, so a clock time (`10:00:00`), a MAC address and an ID stay. An address
 * ends where its run ends, and starts either where the run starts or right after a colon: a field
 * label before it (`payer_ip:2001:db8::1`, round 19, adapter important 5) is kept and only the
 * address is redacted. When the text before that colon is itself all hex groups (`fe:2001:db8:…`,
 * round 20, adapter important 7), it cannot be told apart from part of the address, so the whole
 * ambiguous run is redacted instead. An address may also end before the colons that close its run
 * (round 21, adapter important 5): in `peer 2001:db8::1: connection closed` the diagnostic colon is
 * punctuation, so it is kept after the redaction. Such an end is tried only for an unambiguous
 * address (it starts the run, or follows a label that is not all hex), or for a short ambiguous run
 * (`IPV6_AMBIGUOUS_RUN`), so a long run of hex groups and colons (`f:f:f:…:`) stays as it was. Only a
 * few end points are tried (the run's end, and up to two colons after the last group, which covers
 * an address ending in `::`), and only start points within `IPV6_MAX_LENGTH` characters of each, so
 * the work per run stays bounded however long the run is.
 */
function scrubIpv6Text(text: string): string {
	return text.replace(/[\w:]+/g, (run) => {
		if (!run.includes(":")) return run;
		let core = run.length;
		while (core > 0 && run[core - 1] === ":") core--;
		// The last character before which the run is not all hex groups and colons: a label that ends
		// at or before it is not all hex (one scan, so every start point is judged in constant time).
		let lastNonHex = -1;
		for (let i = 0; i < run.length; i++) if (!HEX_LABEL_CHAR.test(run[i] ?? "")) lastNonHex = i;
		const allHexLabel = (start: number) => start > 0 && lastNonHex < start - 1;
		const ends = [run.length, core + 2, core + 1, core].filter(
			(end, i, all) => end > 0 && end <= run.length && all.indexOf(end) === i,
		);
		for (const end of ends) {
			const trailing = end < run.length;
			for (let start = Math.max(0, end - IPV6_MAX_LENGTH); start < end; start++) {
				if (start > 0 && run[start - 1] !== ":") continue;
				if (!isIpv6Address(run.slice(start, end))) continue;
				const tail = run.slice(end);
				const ambiguous = allHexLabel(start);
				if (trailing && ambiguous && end > IPV6_AMBIGUOUS_RUN) continue;
				if (start === 0 || ambiguous) return `[redacted ip]${tail}`;
				return `${run.slice(0, start)}[redacted ip]${tail}`;
			}
		}
		return run;
	});
}

/**
 * Email addresses, E.164 phone numbers, GCC mobile numbers written without the `+`
 * (`GCC_MOBILE_PATTERN`) or in groups (`GCC_GROUPED_MOBILE_PATTERN`), and IPv4 and IPv6 addresses,
 * quoted in free text or used as a field name: the payer's contact details and network identity.
 * Redacted from every outward diagnostic string (`scrubDiagnosticText`, rounds 17 and 18), transport
 * exception messages included: a free-text message cannot say whose address it quotes, so no address
 * is kept. A destination address, if ever needed, belongs in a separately sourced field.
 */
const CONTACT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	// Starts only where a local part starts, so each run of address characters is scanned once: the
	// pattern stays linear on long text with no `@` (every outward string passes through it).
	[/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted email]"],
	[GCC_GROUPED_MOBILE_PATTERN, "[redacted phone]"],
	[/\+\d{7,15}\b/g, "[redacted phone]"],
	[GCC_MOBILE_PATTERN, "[redacted phone]"],
	[IPV4_PATTERN, "[redacted ip]"],
];

/** Free text with the payer's contact details and IP addresses (`CONTACT_PATTERNS`) redacted. */
function scrubContactText(text: string): string {
	let scrubbed = text;
	for (const [pattern, replacement] of CONTACT_PATTERNS)
		scrubbed = scrubbed.replace(pattern, replacement);
	return scrubIpv6Text(scrubbed);
}

/**
 * What a provider's error envelope says beyond its HTTP status. The shared rules read a 4xx answer
 * to a mutation as a definitive refusal; a provider whose envelope can say otherwise (Tap's 1151
 * gateway timeout under HTTP 400) reports it here.
 */
export interface ProviderErrorClass {
	/** The envelope does not prove the request was refused: the mutation may have applied. */
	uncertain?: boolean;
	/** The provider throttled the request, whatever the HTTP status. */
	rateLimited?: boolean;
	/** The code to report, when the envelope carries several. */
	providerCode?: string;
}

/**
 * Error types that explicitly report a connection failure or throttling (`api_connection_error`,
 * `rate_limit_error`: Moyasar's names, shared with other Stripe-style APIs). Either overrides an
 * ordinary 4xx: the provider says it did not get to decide, so a mutation may still have applied.
 */
const UNCERTAIN_ERROR_TYPES: ReadonlySet<string> = new Set([
	"api_connection_error",
	"rate_limit_error",
]);
const RATE_LIMIT_ERROR_TYPE = "rate_limit_error";

/** The default `classifyError`: an explicit connection or throttling `type` in the body. */
function conventionalErrorClass(body: unknown): ProviderErrorClass | undefined {
	if (!isRecord(body) || typeof body.type !== "string") return undefined;
	if (!UNCERTAIN_ERROR_TYPES.has(body.type)) return undefined;
	return { uncertain: true, rateLimited: body.type === RATE_LIMIT_ERROR_TYPE };
}
const realSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
type ProviderBody<TSchema extends z.ZodTypeAny | undefined> = TSchema extends z.ZodTypeAny
	? z.input<TSchema>
	: unknown;
interface ProviderRequest<TBodySchema extends z.ZodTypeAny | undefined = undefined> {
	provider: string;
	providerName: string;
	baseUrl: string;
	fetchImpl: ProviderFetch;
	method: ProviderHttpMethod;
	path: string;
	headers: Record<string, string>;
	body?: ProviderBody<TBodySchema>;
	bodySchema?: TBodySchema;
	label?: string;
	timeoutMs?: number;
	sleep?: SleepFn;
	/** Provider-documented 409 bodies that prove a mutation was refused rather than conflicting with an in-flight one. */
	isRejectedConflict?: (body: unknown) => boolean;
	/** Applied to every body a thrown `PaymentProviderError` carries: request, response or error. */
	sanitizeBody?: ProviderBodySanitizer;
	/**
	 * Reads the raw error body for evidence the HTTP status does not carry. Defaults to the
	 * conventional `type` check (`api_connection_error`, `rate_limit_error`).
	 */
	classifyError?: (body: unknown, status: number) => ProviderErrorClass | undefined;
}
interface ProviderJsonRequest<
	TResponseSchema extends z.ZodTypeAny,
	TBodySchema extends z.ZodTypeAny | undefined = undefined,
> extends ProviderRequest<TBodySchema> {
	schema: TResponseSchema;
	label: string;
}
function isRetryableMethod(method: ProviderHttpMethod): boolean {
	return method === "GET";
}
function isRejectedMutationResponse(
	request: Pick<ProviderRequest, "method" | "isRejectedConflict">,
	status: number,
	body: unknown,
): boolean {
	if (isRetryableMethod(request.method) || status < 400 || status >= 500) return false;
	if (status === 409) return request.isRejectedConflict?.(body) === true;
	return !UNCERTAIN_CLIENT_ERROR_STATUSES.has(status);
}
function isTimeoutError(err: unknown): boolean {
	return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}
function backoffDelayMs(attempt: number): number {
	const ceiling = BASE_BACKOFF_MS * 2 ** attempt;
	return Math.floor(Math.random() * ceiling);
}
function retryAfterDelayMs(value: string | null): number | null {
	if (value === null) return null;
	const normalized = value.trim();
	if (/^\d+$/.test(normalized)) return Number(normalized) * 1000;
	if (!/^[A-Za-z]/.test(normalized)) return null;
	const date = Date.parse(normalized);
	return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}
async function requestProviderRaw<TBodySchema extends z.ZodTypeAny | undefined = undefined>(
	request: ProviderRequest<TBodySchema>,
): Promise<unknown> {
	const {
		provider,
		providerName,
		baseUrl,
		fetchImpl,
		method,
		path,
		headers,
		body,
		bodySchema,
		label,
	} = request;
	const timeoutMs = request.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
		throw new PaymentProviderError(
			provider,
			"provider timeout must be a positive integer within the timer range",
			{ rejected: true },
		);
	}
	const deadline = Date.now() + timeoutMs;
	const sleep = request.sleep ?? realSleep;
	const sanitize = request.sanitizeBody ?? keepBody;
	const serializedBody = serializeProviderRequestBody({
		provider,
		providerName,
		method,
		path,
		body,
		bodySchema,
		label,
		sanitize,
	});
	const maxAttempts = isRetryableMethod(method) ? MAX_GET_RETRIES + 1 : 1;
	const url = `${baseUrl}${path}`;
	const what = label ?? `${method} ${path}`;
	let lastError: PaymentProviderError | undefined;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			throw (
				lastError ??
				new PaymentProviderError(provider, `${providerName} ${what} timed out after ${timeoutMs}ms`)
			);
		}
		const signal = AbortSignal.timeout(remainingMs);
		try {
			const res = await fetchImpl(url, {
				method,
				headers,
				...(serializedBody === undefined ? {} : { body: serializedBody }),
				signal,
				redirect: isRetryableMethod(method) ? "follow" : "manual",
			});
			const text = await res.text();
			const parsed = text ? safeJsonParse(text) : null;
			if (!res.ok) {
				const errorBody = parsed ?? text;
				// The provider's sanitizer drops fields by name; free text (`message`, Tap's
				// `description`, an HTML error page) can still quote a URL or a credential, so every
				// string is scrubbed. Error bodies are diagnostics only: the code, class and conflict
				// checks read the raw body.
				const body = scrubDiagnosticDeep(sanitize(errorBody));
				// The message is read from the scrubbed body and scrubbed again once built: it
				// travels further than the body (logs, wrapped errors), and a field-error map's field
				// names are joined into it.
				const extracted = extractProviderErrorMessage(body);
				const message =
					extracted !== null
						? scrubDiagnosticText(extracted)
						: res.statusText
							? scrubDiagnosticText(res.statusText)
							: `${providerName} ${what} failed`;
				const errorClass = (request.classifyError ?? conventionalErrorClass)(errorBody, res.status);
				const error = new PaymentProviderError(provider, message, {
					status: res.status,
					body,
					rejected:
						errorClass?.uncertain !== true &&
						isRejectedMutationResponse(request, res.status, errorBody),
					// Classified on the raw code above; the error exposes only a code that is safe to
					// show (review round 12, nit 2).
					providerCode: exposedProviderCode(
						errorClass?.providerCode ?? extractProviderErrorCode(errorBody),
					),
					rateLimited: res.status === 429 || errorClass?.rateLimited === true,
				});
				if (attempt + 1 < maxAttempts && RETRYABLE_STATUS.has(res.status)) {
					const delay =
						retryAfterDelayMs(res.headers.get("Retry-After")) ?? backoffDelayMs(attempt);
					if (delay >= deadline - Date.now()) throw error;
					lastError = error;
					await sleep(delay);
					continue;
				}
				throw error;
			}
			return parsed;
		} catch (err) {
			if (err instanceof PaymentProviderError) throw err;
			const timedOut = signal.aborted || isTimeoutError(err);
			// A fixed message: a fetch implementation may print the request URL, body or headers in
			// its own message, and this error reaches logs and API responses.
			const message = timedOut
				? `${providerName} ${what} timed out after ${timeoutMs}ms`
				: `${providerName} ${what} request failed: network error`;
			const error = new PaymentProviderError(provider, message, {
				cause: transportErrorCause(err, timedOut),
			});
			if (attempt + 1 < maxAttempts) {
				const delay = backoffDelayMs(attempt);
				if (delay >= deadline - Date.now()) throw error;
				lastError = error;
				await sleep(delay);
				continue;
			}
			throw error;
		}
	}
	throw (
		lastError ?? new PaymentProviderError(provider, `${providerName} ${what} exhausted retries`)
	);
}
export async function requestProviderJson<
	TResponseSchema extends z.ZodTypeAny,
	TBodySchema extends z.ZodTypeAny | undefined = undefined,
>(request: ProviderJsonRequest<TResponseSchema, TBodySchema>): Promise<z.infer<TResponseSchema>> {
	const raw = await requestProviderRaw(request);
	const result = request.schema.safeParse(raw);
	if (!result.success) {
		// The cause is the sanitized summary, never the ZodError: its paths name response keys
		// verbatim, and a response echoes merchant keys (metadata) that can be private URLs.
		throw new PaymentProviderError(
			request.provider,
			`${request.providerName} ${request.label} returned unexpected shape`,
			{
				// A 2xx body that failed its schema is free text as much as an error body is.
				body: scrubDiagnosticDeep((request.sanitizeBody ?? keepBody)(raw)),
				cause: validationCause(result.error),
			},
		);
	}
	return result.data;
}
export async function requestProviderVoid(request: ProviderRequest): Promise<void> {
	const raw = await requestProviderRaw(request);
	if (raw !== null) {
		throw new PaymentProviderError(
			request.provider,
			`${request.providerName} ${request.method} ${request.path} returned unexpected shape`,
			{
				body: scrubDiagnosticDeep((request.sanitizeBody ?? keepBody)(raw)),
			},
		);
	}
}
interface SerializeProviderRequestBodyInput {
	provider: string;
	providerName: string;
	method: ProviderHttpMethod;
	path: string;
	body: unknown;
	bodySchema?: z.ZodTypeAny | undefined;
	label?: string | undefined;
	sanitize: ProviderBodySanitizer;
}
function serializeProviderRequestBody({
	provider,
	providerName,
	method,
	path,
	body,
	bodySchema,
	label,
	sanitize,
}: SerializeProviderRequestBodyInput): BodyInit | undefined {
	if (bodySchema === undefined && body === undefined) return undefined;
	if (bodySchema === undefined) return JSON.stringify(body);
	const result = bodySchema.safeParse(body);
	if (!result.success) {
		throw new PaymentProviderError(
			provider,
			`${providerName} ${label ?? `${method} ${path}`} request body failed validation`,
			{
				body: scrubDiagnosticDeep(sanitize(body)),
				// Sanitized: the request's own keys (metadata) are merchant data (`validationCause`).
				cause: validationCause(result.error),
				rejected: true,
			},
		);
	}
	return JSON.stringify(result.data);
}
/**
 * What a transport failure's error carries about the thrown value: only allowlisted diagnostics,
 * never free text. `name` is the error class (`TypeError`, `TimeoutError`), `code` a system or
 * library code such as `ECONNRESET` or `UND_ERR_CONNECT_TIMEOUT`, read from the error or its
 * `cause` (Node's fetch nests it there).
 */
export interface TransportErrorCause {
	name: string;
	code?: string;
	timedOut: boolean;
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

function errorCode(value: unknown): string | undefined {
	if (!isRecord(value) && !(value instanceof Error)) return undefined;
	const code = (value as { code?: unknown }).code;
	return typeof code === "string" && ERROR_CODE.test(code) && scrubDiagnosticText(code) === code
		? code
		: undefined;
}

/** Reduces a thrown transport error to `TransportErrorCause`. */
export function transportErrorCause(err: unknown, timedOut: boolean): TransportErrorCause {
	// A recognised platform name only (round 16): a thrown value's `name` is free text.
	const name = recognisedErrorName(err);
	const code = errorCode(err) ?? (err instanceof Error ? errorCode(err.cause) : undefined);
	return { name, ...(code === undefined ? {} : { code }), timedOut };
}

/** What an error may carry about a thrown value: its name and a scrubbed, bounded message. */
export interface BoundedError {
	name: string;
	message: string;
}

const MAX_ERROR_MESSAGE_LENGTH = 300;
/**
 * A compact JWT (`eyJ…​.…​.…`): a bearer credential whatever field or text carries it. Tap's payload
 * sanitizer drops it from bodies; the shared scrubber drops it from every text and code an error
 * exposes, so `providerCode` gets the same check as the body (review round 13, nit 3).
 */
export const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g;
/** Credentials a fetch implementation may print in its error message, with their replacements. */
const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b(Bearer|Basic)\s+[^\s"',;}]+/gi, "$1 [redacted]"],
	[/\b(?:sk|pk)_(?:test|live)_[A-Za-z0-9_-]+/g, "[redacted]"],
	[JWT_PATTERN, "[redacted]"],
];

/**
 * Field names whose value is a credential or card data in any API body: ordinary password, secret,
 * token and key fields, authorization headers, and card numbers and security codes. Compared after
 * `credentialFieldKey` folds case and drops separators, so `Password`, `api_key`, `apiKey` and
 * `API-KEY` all match. Each provider's sanitizer drops these on top of its own list, in every copy an
 * error, a log or `raw` carries (review round 12, important 4). A plain `number` is not one: Tap
 * splits phones into `{ country_code, number }`.
 *
 * It also holds the providers' own authentication fields (3DS tokens and cryptograms, Moyasar's
 * webhook verification code, Tap's card BIN), so free text quoting one of them by name is scrubbed
 * with the same vocabulary structured bodies use (review round 14, adapter important 3).
 */
const CREDENTIAL_FIELD_KEYS: ReadonlySet<string> = new Set([
	"password",
	"passwd",
	"pass",
	"pwd",
	"passphrase",
	"secret",
	"clientsecret",
	"sharedsecret",
	"secrettoken",
	"secretkey",
	"privatekey",
	"apisecret",
	"apikey",
	"xapikey",
	"accesskey",
	"token",
	"accesstoken",
	"refreshtoken",
	"idtoken",
	"authtoken",
	"bearertoken",
	"sessiontoken",
	"authorization",
	"proxyauthorization",
	"cookie",
	"setcookie",
	"credentials",
	"cardnumber",
	"cardno",
	"pan",
	"cvc",
	"cvc2",
	"cvv",
	"cvv2",
	"cvn",
	"securitycode",
	"cardsecuritycode",
	"pin",
	"authenticationtoken",
	"authenticationvalue",
	"cavv",
	"xid",
	"cryptogram",
	"verificationcode",
	"firsteight",
]);

/** A field name folded for `CREDENTIAL_FIELD_KEYS`: lower case, without `_`, `-`, `.` or spaces. */
function credentialFieldKey(key: string): string {
	return key.toLowerCase().replace(/[\s_.-]+/g, "");
}

/** Whether `key` names a credential or card-data field (`CREDENTIAL_FIELD_KEYS`), in any spelling. */
export function isCredentialFieldName(key: string): boolean {
	return CREDENTIAL_FIELD_KEYS.has(credentialFieldKey(key));
}

/**
 * The names of `CREDENTIAL_FIELD_KEYS` distinctive enough to match as the end of a longer label in
 * free text (`client_secret`, `db_password`, `x_auth_token`), as the earlier free-text pattern did
 * for `secret`, `token` and `password`. The short ones (`pin`, `pan`, `cvv`, `pwd`) match only as the
 * whole label: as a suffix they would hit ordinary words.
 */
const CREDENTIAL_LABEL_SUFFIXES: readonly string[] = [...CREDENTIAL_FIELD_KEYS].filter(
	(key) => key.length >= 5,
);

/** Whether a label in free text names a credential: the shared field list, folded the same way. */
function isCredentialLabel(label: string): boolean {
	const folded = credentialFieldKey(label);
	return (
		CREDENTIAL_FIELD_KEYS.has(folded) ||
		CREDENTIAL_LABEL_SUFFIXES.some((suffix) => folded.endsWith(suffix))
	);
}

/** Characters a label in free text is made of; it starts with a letter. */
const LABEL_CHAR = /[A-Za-z0-9_.-]/;
const LABEL_START = /[A-Za-z]/;
/** The longest label word, and the widest gap between the two words of a label (`card number`). */
const MAX_LABEL_WORD = 64;
const MAX_LABEL_GAP = 8;
/** At most this much whitespace between a label and its separator, or a separator and its value. */
const MAX_SEPARATOR_SPACE = 16;
/** Opening quotes and the quote that closes each: a quoted value runs to its closing quote. */
const VALUE_QUOTES: Readonly<Record<string, string>> = {
	'"': '"',
	"'": "'",
	"`": "`",
	"\u201c": "\u201d",
	"\u2018": "\u2019",
	"\u00ab": "\u00bb",
};
/** Where an unquoted credential value ends: the end of its clause (it can contain spaces). */
const CLAUSE_END = /[,;}\])\n\r]/;
const SPACE = /[ \t]/;
const WHITESPACE = /\s/;

/** The start of the label word ending at `end` (inclusive), or undefined when there is none. */
function labelWordStart(text: string, end: number): number | undefined {
	let start = end;
	while (start >= 0 && end - start < MAX_LABEL_WORD && LABEL_CHAR.test(text.charAt(start))) start--;
	start += 1;
	if (start > end) return undefined;
	// A word longer than the bound, or one glued to what precedes it, is not a label.
	if (start > 0 && LABEL_CHAR.test(text.charAt(start - 1))) return undefined;
	return LABEL_START.test(text.charAt(start)) ? start : undefined;
}

/**
 * The label before the separator at `separator`: one word or two (`card number`), optionally in
 * matching straight quotes (`"pin": …`), with at most `MAX_SEPARATOR_SPACE` spaces before the
 * separator. Every step is bounded, so each separator costs constant work.
 */
function labelBefore(text: string, separator: number): { label: string; last: string } | undefined {
	let end = separator - 1;
	for (let spaces = 0; end >= 0 && spaces < MAX_SEPARATOR_SPACE; spaces++) {
		if (!WHITESPACE.test(text.charAt(end))) break;
		end--;
	}
	const closing = text.charAt(end);
	const quote = closing === '"' || closing === "'" ? closing : "";
	if (quote) end--;
	const lastStart = labelWordStart(text, end);
	if (lastStart === undefined) return undefined;
	const last = text.slice(lastStart, end + 1);
	let start = lastStart;
	let gap = lastStart - 1;
	while (gap >= 0 && lastStart - 1 - gap < MAX_LABEL_GAP && SPACE.test(text.charAt(gap))) gap--;
	if (gap < lastStart - 1) {
		const firstStart = labelWordStart(text, gap);
		if (firstStart !== undefined && (!quote || text.charAt(firstStart - 1) === quote))
			start = firstStart;
	}
	if (quote && text.charAt(start - 1) !== quote) {
		// A closing quote without its opening one: the last word alone, if it is quoted.
		if (start === lastStart || text.charAt(lastStart - 1) !== quote) return undefined;
		start = lastStart;
	}
	return { label: text.slice(start, end + 1), last };
}

/** Whether the character at `at` follows an odd run of backslashes (an escaped character). */
function escaped(text: string, at: number): boolean {
	let slashes = 0;
	for (let i = at - 1; i >= 0 && text.charAt(i) === "\\"; i--) slashes++;
	return slashes % 2 === 1;
}

/**
 * Where the value after the separator at `separator` ends (exclusive), and where it starts, or
 * undefined when there is no value. A quoted value (straight, typographic or backtick quotes) runs to
 * its closing quote that is not escaped with a backslash, or to the end of the text when it is never
 * closed; an unquoted one runs to the
 * end of its clause (`CLAUSE_END`), so a multiword value is never cut at its first space.
 */
function valueAfter(text: string, separator: number): { start: number; end: number } | undefined {
	let start = separator + 1;
	for (let spaces = 0; start < text.length && spaces < MAX_SEPARATOR_SPACE; spaces++) {
		if (!WHITESPACE.test(text.charAt(start))) break;
		start++;
	}
	if (start >= text.length) return undefined;
	const close = VALUE_QUOTES[text.charAt(start)];
	if (close !== undefined) {
		// A quote escaped with a backslash (`"a\"b"`) is part of the value, not its end (round 15).
		let at = text.indexOf(close, start + 1);
		while (at >= 0 && escaped(text, at)) at = text.indexOf(close, at + 1);
		return { start, end: at < 0 ? text.length : at + 1 };
	}
	let end = start;
	while (end < text.length && !CLAUSE_END.test(text.charAt(end))) end++;
	return end > start ? { start, end } : undefined;
}

/**
 * Replaces the value of every labelled assignment (`label=value`, `label: value`, `"label": "value"`)
 * whose label is a credential field (`isCredentialLabel`, the vocabulary structured bodies use:
 * `passphrase=…`, `PIN: …`, `"cvv2": …`, `authentication_value: …`; review rounds 13 and 14,
 * important 3). A two-word label counts when either the pair or its last word is one (`card number`,
 * `the pin`).
 *
 * One pass, left to right, with no recursion: each `:` or `=` is examined once, looking back a
 * bounded distance for its label (`labelBefore`). Another label's value is not skipped: the scan
 * continues inside it, so `note=pin=1234` loses the PIN too. A credential's value is replaced whole
 * (`valueAfter`) and the scan resumes after it, so the total work is linear in the text's length.
 */
function scrubLabelledValues(text: string): string {
	let out = "";
	let copied = 0;
	for (let at = 0; at < text.length; at++) {
		const char = text.charAt(at);
		if (char !== ":" && char !== "=") continue;
		const labelled = labelBefore(text, at);
		if (labelled === undefined) continue;
		if (!isCredentialLabel(labelled.label) && !isCredentialLabel(labelled.last)) continue;
		const value = valueAfter(text, at);
		if (value === undefined) continue;
		// The whole value is replaced, its quotes included.
		out += `${text.slice(copied, value.start)}[redacted]`;
		copied = value.end;
		at = value.end - 1;
	}
	return copied === 0 ? text : out + text.slice(copied);
}

/**
 * Free text with every URL redacted, every credential pattern (`Bearer …`, `sk_test_…`, a JWT,
 * `password=…`) replaced, and the payer's contact details (an email, a phone number, round 17) and
 * any IPv4 or IPv6 address (round 18) redacted. Used on every outward string: error messages (a transport exception's included), bodies,
 * status text and log lines. Routing fields a sanitizer keeps verbatim never pass through it.
 */
export function scrubDiagnosticText(text: string): string {
	let scrubbed = redactUrls(text);
	for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
		scrubbed = scrubbed.replace(pattern, replacement);
	}
	return scrubContactText(scrubLabelledValues(scrubbed));
}

function scrubErrorMessage(message: string): string {
	const scrubbed = scrubDiagnosticText(message);
	return scrubbed.length > MAX_ERROR_MESSAGE_LENGTH
		? `${scrubbed.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`
		: scrubbed;
}

/**
 * Reduces a thrown value to `{ name, message }`. An injected fetch (axios-style adapters, test
 * doubles) may throw errors that carry the request config, headers included, or put them in the
 * message, so neither the original error nor its full message is ever attached to a provider error.
 */
export function boundedError(err: unknown): BoundedError {
	if (!(err instanceof Error)) {
		return {
			name: "Error",
			message: typeof err === "string" ? scrubErrorMessage(err) : "non-error thrown",
		};
	}
	return { name: recognisedErrorName(err), message: scrubErrorMessage(String(err.message)) };
}

function safeJsonParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}
/**
 * Reads the human message from the error shapes our providers use: `{ message }` (Moyasar, with a
 * field map in `errors`), `{ errors: [{ code, description }] }` (Tap), and `{ errors: [{ message }] }`.
 */
export function extractProviderErrorMessage(body: unknown): string | null {
	if (!isRecord(body)) return null;
	const errors = body.errors;
	const fieldMessages =
		isRecord(errors) && !Array.isArray(errors)
			? Object.entries(errors).flatMap(([field, messages]) =>
					Array.isArray(messages)
						? messages.filter((m): m is string => typeof m === "string").map((m) => `${field} ${m}`)
						: [],
				)
			: [];
	if (typeof body.message === "string") {
		return fieldMessages.length > 0 ? `${body.message}: ${fieldMessages.join("; ")}` : body.message;
	}
	if (typeof body.error === "string") return body.error;
	if (Array.isArray(errors) && errors.length > 0 && isRecord(errors[0])) {
		const first = errors[0];
		const text = typeof first.message === "string" ? first.message : first.description;
		if (typeof text === "string") return text;
	}
	return fieldMessages.length > 0 ? fieldMessages.join("; ") : null;
}

/** A provider error code as an error may expose it: short, plain, and nothing the scrubber changes. */
const SAFE_PROVIDER_CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** What `PaymentProviderError.providerCode` holds for a code that is not safe to show. */
export const REDACTED_PROVIDER_CODE = "[redacted]";

/**
 * `code` when it is safe to show verbatim (`SAFE_PROVIDER_CODE`, and the credential scrubber leaves
 * it as it is), else undefined. Real codes pass (Tap's `1251`, Moyasar's `record_not_found`); a
 * gateway or a malformed response can put anything in the code field (a key, a URL), and the code is
 * copied into an enumerable property and into failure reasons (review round 12, nit 2). The scrubber
 * check covers a JWT-shaped code too (`JWT_PATTERN`), the value Tap's body sanitizer drops (review
 * round 13, nit 3).
 */
export function safeProviderCode(code: unknown): string | undefined {
	if (typeof code === "number" && Number.isSafeInteger(code)) return String(code);
	if (typeof code !== "string" || !SAFE_PROVIDER_CODE.test(code)) return undefined;
	return scrubDiagnosticText(code) === code ? code : undefined;
}

/**
 * The `providerCode` an error exposes: the code itself when it is safe to show, the
 * `REDACTED_PROVIDER_CODE` placeholder when the provider sent one that is not, so a caller still
 * sees that a code (none of the known ones) was given. Classification reads the raw code first.
 */
function exposedProviderCode(code: string | undefined): string | undefined {
	if (code === undefined) return undefined;
	return safeProviderCode(code) ?? REDACTED_PROVIDER_CODE;
}

/** The provider's own error code, matched structurally instead of by message text. */
export function extractProviderErrorCode(body: unknown): string | undefined {
	if (!isRecord(body)) return undefined;
	const [first] = extractProviderErrorCodes(body);
	if (first !== undefined) return first;
	return typeof body.type === "string" ? body.type : undefined;
}

/** Every code of an `errors: [{ code }]` envelope (Tap's), in order. */
export function extractProviderErrorCodes(body: unknown): string[] {
	if (!isRecord(body) || !Array.isArray(body.errors)) return [];
	return body.errors.flatMap((entry) => {
		if (!isRecord(entry)) return [];
		const code = entry.code;
		return typeof code === "string" || typeof code === "number" ? [String(code)] : [];
	});
}
