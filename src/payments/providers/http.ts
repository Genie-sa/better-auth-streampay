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
export type ProviderBodySanitizer = (body: unknown) => unknown;
const keepBody: ProviderBodySanitizer = (body) => body;

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const WHOLE_URL = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
export function isUrlValued(text: string): boolean {
	return WHOLE_URL.test(text.trim());
}

const SAFE_PATH_SEGMENT = /^[A-Za-z0-9_-]{1,40}$/;
const REDACTED_PATH_SEGMENT = "[redacted]";
const MAX_VALIDATION_ISSUES = 10;

/** A short plain key can still be a credential (`sk_test_…`), so the allowlist is not enough. */
function sanitizedSegment(segment: string): string {
	return SAFE_PATH_SEGMENT.test(segment) && scrubDiagnosticText(segment) === segment
		? segment
		: REDACTED_PATH_SEGMENT;
}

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

const AMOUNT_PARSE_MESSAGES: Readonly<Record<PaymentMoneyParseErrorCode, string>> = {
	INVALID_FORMAT: "it is not a non-negative decimal string",
	UNKNOWN_CURRENCY: "its currency is not supported",
	TOO_MANY_DECIMALS: "it has more decimals than its currency allows",
	AMOUNT_TOO_LARGE: "it is too large",
};

export function amountParseReason(error: unknown): string {
	return error instanceof PaymentMoneyParseError
		? AMOUNT_PARSE_MESSAGES[error.code]
		: "it cannot be read as an amount";
}

export function requestCurrencyLabel(currency: unknown): string {
	return typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? currency : "(unreadable)";
}

export function amountParseCause(error: unknown): PaymentMoneyParseError | undefined {
	if (!(error instanceof PaymentMoneyParseError)) return undefined;
	return new PaymentMoneyParseError(
		error.code,
		`amount refused: ${amountParseReason(error)}`,
		undefined,
	);
}

export function scrubDiagnosticDeep(value: unknown): unknown {
	if (typeof value === "string") return scrubDiagnosticText(value);
	if (Array.isArray(value)) return value.map(scrubDiagnosticDeep);
	if (!isRecord(value)) return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value)) {
		if (PAYER_IDENTITY_FIELD_KEYS.has(credentialFieldKey(key))) continue;
		out[scrubDiagnosticText(key)] = scrubDiagnosticDeep(child);
	}
	return out;
}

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

const GCC_MOBILE_PATTERN =
	/(?<![\w.-])(?:00)?(?:05\d{8}|9665\d{8}|9715\d{8}|965[569]\d{7}|974[3567]\d{7}|973[36]\d{7}|968[79]\d{7})(?![\w-]|\.\d)/g;

const GCC_GROUPED_MOBILE_PATTERN =
	/(?<![\w.+-])(?:(?:\+|00)?(?:966|971)[ -]?5\d|05\d)[ -]?\d{3}[ -]?\d{4}(?![\w-]|\.\d)|(?<![\w.+-])(?:\+|00)?(?:965[ -]?[569]|974[ -]?[3567]|973[ -]?[36]|968[ -]?[79])\d{3}[ -]?\d{4}(?![\w-]|\.\d)/g;

const IPV4_PATTERN =
	/(?<![\w.])(?<!(?<![\w.-])(?:[Vv]ersion|VERSION|[Vv]er|VER)\s?[=:]\s?)(?:\d{1,3}\.){3}\d{1,3}(?![\w]|\.\d)/g;

const IPV6_MAX_LENGTH = 39;
const IPV6_GROUP = /^[0-9A-Fa-f]{1,4}$/;
const HEX_LABEL_CHAR = /^[0-9A-Fa-f:]$/;
const IPV6_AMBIGUOUS_RUN = 2 * IPV6_MAX_LENGTH + 1;

function isIpv6Address(text: string): boolean {
	if (text.length < 3 || text.length > IPV6_MAX_LENGTH) return false;
	const halves = text.split("::");
	if (halves.length > 2) return false;
	const groups = halves.flatMap((half) => (half === "" ? [] : half.split(":")));
	if (!groups.every((group) => IPV6_GROUP.test(group))) return false;
	return halves.length === 1 ? groups.length === 8 : groups.length >= 1 && groups.length <= 7;
}

function scrubIpv6Text(text: string): string {
	return text.replace(/[\w:]+/g, (run) => {
		if (!run.includes(":")) return run;
		let core = run.length;
		while (core > 0 && run[core - 1] === ":") core--;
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

const CONTACT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	// Starts only where a local part starts, so the pattern stays linear on long text with no `@`.
	[/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted email]"],
	[GCC_GROUPED_MOBILE_PATTERN, "[redacted phone]"],
	[/\+\d{7,15}\b/g, "[redacted phone]"],
	[GCC_MOBILE_PATTERN, "[redacted phone]"],
	[IPV4_PATTERN, "[redacted ip]"],
];

export interface ProviderErrorClass {
	uncertain?: boolean;
	rateLimited?: boolean;
	providerCode?: string;
}

const UNCERTAIN_ERROR_TYPES: ReadonlySet<string> = new Set([
	"api_connection_error",
	"rate_limit_error",
]);

function conventionalErrorClass(body: unknown): ProviderErrorClass | undefined {
	if (!isRecord(body) || typeof body.type !== "string" || !UNCERTAIN_ERROR_TYPES.has(body.type))
		return undefined;
	return { uncertain: true, rateLimited: body.type === "rate_limit_error" };
}
const realSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
interface ProviderJsonRequest<
	TResponseSchema extends z.ZodTypeAny,
	TBodySchema extends z.ZodTypeAny | undefined = undefined,
> {
	provider: string;
	providerName: string;
	baseUrl: string;
	fetchImpl: ProviderFetch;
	method: ProviderHttpMethod;
	path: string;
	headers: Record<string, string>;
	body?: TBodySchema extends z.ZodTypeAny ? z.input<TBodySchema> : unknown;
	bodySchema?: TBodySchema;
	schema: TResponseSchema;
	label: string;
	timeoutMs?: number;
	sleep?: SleepFn;
	sanitizeBody?: ProviderBodySanitizer;
	classifyError?: (body: unknown, status: number) => ProviderErrorClass | undefined;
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
	request: ProviderJsonRequest<z.ZodTypeAny, TBodySchema>,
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
	let serializedBody: string | undefined;
	if (bodySchema !== undefined) {
		const result = bodySchema.safeParse(body);
		if (!result.success) {
			throw new PaymentProviderError(
				provider,
				`${providerName} ${label} request body failed validation`,
				{
					body: scrubDiagnosticDeep(sanitize(body)),
					cause: validationCause(result.error),
					rejected: true,
				},
			);
		}
		serializedBody = JSON.stringify(result.data);
	} else if (body !== undefined) serializedBody = JSON.stringify(body);
	const retryable = method === "GET";
	const maxAttempts = retryable ? MAX_GET_RETRIES + 1 : 1;
	let lastError: PaymentProviderError | undefined;
	const backOff = (error: PaymentProviderError, delay: number): Promise<void> => {
		if (delay >= deadline - Date.now()) throw error;
		lastError = error;
		return sleep(delay);
	};
	for (let attempt = 0; ; attempt++) {
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			throw (
				lastError ??
				new PaymentProviderError(
					provider,
					`${providerName} ${label} timed out after ${timeoutMs}ms`,
				)
			);
		}
		const signal = AbortSignal.timeout(remainingMs);
		try {
			const res = await fetchImpl(`${baseUrl}${path}`, {
				method,
				headers,
				...(serializedBody === undefined ? {} : { body: serializedBody }),
				signal,
				redirect: retryable ? "follow" : "manual",
			});
			const text = await res.text();
			const parsed = text ? safeJsonParse(text) : null;
			if (res.ok) return parsed;
			const errorBody = parsed ?? text;
			// Error bodies are diagnostics only: classification reads the raw body.
			const diagnostic = scrubDiagnosticDeep(sanitize(errorBody));
			const extracted = extractProviderErrorMessage(diagnostic);
			const message =
				extracted !== null
					? scrubDiagnosticText(extracted)
					: res.statusText
						? scrubDiagnosticText(res.statusText)
						: `${providerName} ${label} failed`;
			const errorClass = (request.classifyError ?? conventionalErrorClass)(errorBody, res.status);
			const providerCode = errorClass?.providerCode ?? extractProviderErrorCode(errorBody);
			const error = new PaymentProviderError(provider, message, {
				status: res.status,
				body: diagnostic,
				rejected:
					errorClass?.uncertain !== true &&
					!retryable &&
					res.status >= 400 &&
					res.status < 500 &&
					!UNCERTAIN_CLIENT_ERROR_STATUSES.has(res.status),
				providerCode:
					providerCode === undefined ? undefined : (safeProviderCode(providerCode) ?? "[redacted]"),
				rateLimited: res.status === 429 || errorClass?.rateLimited === true,
			});
			if (attempt + 1 < maxAttempts && RETRYABLE_STATUS.has(res.status)) {
				await backOff(
					error,
					retryAfterDelayMs(res.headers.get("Retry-After")) ?? backoffDelayMs(attempt),
				);
				continue;
			}
			throw error;
		} catch (err) {
			if (err instanceof PaymentProviderError) throw err;
			const timedOut =
				signal.aborted ||
				(err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
			// A fixed message: a fetch implementation may print the request URL, body or headers.
			const message = timedOut
				? `${providerName} ${label} timed out after ${timeoutMs}ms`
				: `${providerName} ${label} request failed: network error`;
			const error = new PaymentProviderError(provider, message, {
				cause: transportErrorCause(err, timedOut),
			});
			if (attempt + 1 >= maxAttempts) throw error;
			await backOff(error, backoffDelayMs(attempt));
		}
	}
}
export async function requestProviderJson<
	TResponseSchema extends z.ZodTypeAny,
	TBodySchema extends z.ZodTypeAny | undefined = undefined,
>(request: ProviderJsonRequest<TResponseSchema, TBodySchema>): Promise<z.infer<TResponseSchema>> {
	const raw = await requestProviderRaw(request);
	const result = request.schema.safeParse(raw);
	if (!result.success) {
		throw new PaymentProviderError(
			request.provider,
			`${request.providerName} ${request.label} returned unexpected shape`,
			{
				body: scrubDiagnosticDeep((request.sanitizeBody ?? keepBody)(raw)),
				cause: validationCause(result.error),
			},
		);
	}
	return result.data;
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

function errorCode(value: unknown): string | undefined {
	if (!isRecord(value) && !(value instanceof Error)) return undefined;
	const code = (value as { code?: unknown }).code;
	return typeof code === "string" && ERROR_CODE.test(code) && scrubDiagnosticText(code) === code
		? code
		: undefined;
}

function transportErrorCause(
	err: unknown,
	timedOut: boolean,
): { name: string; code?: string; timedOut: boolean } {
	const name = recognisedErrorName(err);
	const code = errorCode(err) ?? (err instanceof Error ? errorCode(err.cause) : undefined);
	return { name, ...(code === undefined ? {} : { code }), timedOut };
}

const MAX_ERROR_MESSAGE_LENGTH = 300;
export const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g;
const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b(Bearer|Basic)\s+[^\s"',;}]+/gi, "$1 [redacted]"],
	[/\b(?:sk|pk)_(?:test|live)_[A-Za-z0-9_-]+/g, "[redacted]"],
	[JWT_PATTERN, "[redacted]"],
];

/** Compared folded. Not `number`: Tap phone objects use that key. */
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

function credentialFieldKey(key: string): string {
	return key.toLowerCase().replace(/[\s_.-]+/g, "");
}

export function isCredentialFieldName(key: string): boolean {
	return CREDENTIAL_FIELD_KEYS.has(credentialFieldKey(key));
}

const CREDENTIAL_LABEL_SUFFIXES: readonly string[] = [...CREDENTIAL_FIELD_KEYS].filter(
	(key) => key.length >= 5,
);

function isCredentialLabel(label: string): boolean {
	const folded = credentialFieldKey(label);
	return (
		CREDENTIAL_FIELD_KEYS.has(folded) ||
		CREDENTIAL_LABEL_SUFFIXES.some((suffix) => folded.endsWith(suffix))
	);
}

const LABEL_CHAR = /[A-Za-z0-9_.-]/;
const LABEL_START = /[A-Za-z]/;
const MAX_LABEL_WORD = 64;
const MAX_LABEL_GAP = 8;
const MAX_SEPARATOR_SPACE = 16;
const VALUE_QUOTES: Readonly<Record<string, string>> = {
	'"': '"',
	"'": "'",
	"`": "`",
	"\u201c": "\u201d",
	"\u2018": "\u2019",
	"\u00ab": "\u00bb",
};
const CLAUSE_END = /[,;}\])\n\r]/;
const SPACE = /[ \t]/;
const WHITESPACE = /\s/;

function labelWordStart(text: string, end: number): number | undefined {
	let start = end;
	while (start >= 0 && end - start < MAX_LABEL_WORD && LABEL_CHAR.test(text.charAt(start))) start--;
	start += 1;
	if (start > end) return undefined;
	if (start > 0 && LABEL_CHAR.test(text.charAt(start - 1))) return undefined;
	return LABEL_START.test(text.charAt(start)) ? start : undefined;
}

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
		if (start === lastStart || text.charAt(lastStart - 1) !== quote) return undefined;
		start = lastStart;
	}
	return { label: text.slice(start, end + 1), last };
}

function escaped(text: string, at: number): boolean {
	let slashes = 0;
	for (let i = at - 1; i >= 0 && text.charAt(i) === "\\"; i--) slashes++;
	return slashes % 2 === 1;
}

function valueAfter(text: string, separator: number): { start: number; end: number } | undefined {
	let start = separator + 1;
	for (let spaces = 0; start < text.length && spaces < MAX_SEPARATOR_SPACE; spaces++) {
		if (!WHITESPACE.test(text.charAt(start))) break;
		start++;
	}
	if (start >= text.length) return undefined;
	const close = VALUE_QUOTES[text.charAt(start)];
	if (close !== undefined) {
		let at = text.indexOf(close, start + 1);
		while (at >= 0 && escaped(text, at)) at = text.indexOf(close, at + 1);
		return { start, end: at < 0 ? text.length : at + 1 };
	}
	let end = start;
	while (end < text.length && !CLAUSE_END.test(text.charAt(end))) end++;
	return end > start ? { start, end } : undefined;
}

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
		out += `${text.slice(copied, value.start)}[redacted]`;
		copied = value.end;
		at = value.end - 1;
	}
	return copied === 0 ? text : out + text.slice(copied);
}

export function scrubDiagnosticText(text: string): string {
	let scrubbed = text.replace(URL_IN_TEXT, "[redacted-url]");
	for (const [pattern, replacement] of CREDENTIAL_PATTERNS)
		scrubbed = scrubbed.replace(pattern, replacement);
	scrubbed = scrubLabelledValues(scrubbed);
	for (const [pattern, replacement] of CONTACT_PATTERNS)
		scrubbed = scrubbed.replace(pattern, replacement);
	return scrubIpv6Text(scrubbed);
}

function scrubErrorMessage(message: string): string {
	const scrubbed = scrubDiagnosticText(message);
	return scrubbed.length > MAX_ERROR_MESSAGE_LENGTH
		? `${scrubbed.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`
		: scrubbed;
}

export function boundedError(err: unknown): { name: string; message: string } {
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
function extractProviderErrorMessage(body: unknown): string | null {
	if (!isRecord(body)) return null;
	const errors = body.errors;
	const fieldMessages = isRecord(errors)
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

const SAFE_PROVIDER_CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function safeProviderCode(code: unknown): string | undefined {
	if (typeof code === "number" && Number.isSafeInteger(code)) return String(code);
	if (typeof code !== "string" || !SAFE_PROVIDER_CODE.test(code)) return undefined;
	return scrubDiagnosticText(code) === code ? code : undefined;
}

function extractProviderErrorCode(body: unknown): string | undefined {
	if (!isRecord(body)) return undefined;
	return (
		extractProviderErrorCodes(body)[0] ?? (typeof body.type === "string" ? body.type : undefined)
	);
}

export function extractProviderErrorCodes(body: unknown): string[] {
	if (!isRecord(body) || !Array.isArray(body.errors)) return [];
	return body.errors.flatMap((entry) => {
		if (!isRecord(entry)) return [];
		const code = entry.code;
		return typeof code === "string" || typeof code === "number" ? [String(code)] : [];
	});
}
