/**
 * Field rules for the webhook projections (round 18, adapter important 2): each projected value is
 * built from the fields the plugin consumes, and each scalar is checked for its type and domain
 * before it is copied. A value that fails its rule is dropped, never copied as it came: a nested
 * object, an array, or text where a code or an ID belongs can carry anything (a payer's name).
 */
import { isRecord } from "../core/guards";

/**
 * Whether a value may be copied into a projection. A rule with a `marker` (`marked`) keeps that
 * marker in place of a present value that fails it, so the mapping can still tell a malformed field
 * from an absent one without its contents being stored (round 19, adapter important 6).
 */
export type FieldRule = ((value: unknown) => boolean) & { readonly marker?: Marker };

/** What a marked rule keeps in place of a failing value: fixed text, or fixed text chosen by it. */
export type Marker = string | ((value: unknown) => string);

/**
 * What a projection keeps in place of an object ID whose shape is not the provider's (round 19,
 * adapter important 6): a malformed ID stays distinguishable for the mapping's refusal, and its
 * contents (an email, a name) are never stored.
 */
export const INVALID_ID_MARKER = "[invalid id]";

/**
 * `rule`, keeping `marker` in place of a present value that fails it (see `FieldRule`). A marker
 * function must answer fixed text (a known prefix, say), never the value's own contents.
 */
export function marked(rule: FieldRule, marker: Marker): FieldRule {
	return Object.assign((value: unknown) => rule(value), { marker });
}

/** An object ID of the provider's documented `shape`, or `INVALID_ID_MARKER` in its place. */
export function providerId(shape: RegExp): FieldRule {
	return marked(textMatching(shape), INVALID_ID_MARKER);
}

/** A string matching `pattern`. */
export function textMatching(pattern: RegExp): FieldRule {
	return (value) => typeof value === "string" && pattern.test(value);
}

/**
 * A routing string the plugin or the merchant wrote (an order reference, a request key): 1 to `max`
 * characters with no control characters. Its contents are matched against what the plugin stored,
 * never read as free text.
 */
export function routingText(max = 255): FieldRule {
	return (value) =>
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= max &&
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
		!/[\u0000-\u001f\u007f]/.test(value);
}

/** A status or kind token: letters, digits, `_`, `-`, `.` and `:`, at most 128. */
export const isToken: FieldRule = textMatching(/^[A-Za-z0-9_.:-]{1,128}$/);

/** A three-letter currency code. */
export const isCurrencyCode: FieldRule = textMatching(/^[A-Za-z]{3}$/);

/** A boolean. */
export const isBooleanValue: FieldRule = (value) => typeof value === "boolean";

/** A non-negative safe integer (minor units, a count). */
export const isMinorUnits: FieldRule = (value) =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A non-negative finite number or a decimal string (an amount in major units). */
export const isDecimalAmount: FieldRule = (value) =>
	(typeof value === "number" && Number.isFinite(value) && value >= 0) ||
	(typeof value === "string" && /^\d{1,15}(\.\d{1,6})?$/.test(value));

/** A millisecond epoch, as a number or a string of digits. */
export const isEpochMillis: FieldRule = (value) =>
	(typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
	(typeof value === "string" && /^\d{1,16}$/.test(value));

/** An ISO 8601 timestamp string. */
export const isTimestampText: FieldRule = (value) =>
	typeof value === "string" &&
	value.length <= 40 &&
	/^\d{4}-\d{2}-\d{2}T[0-9:.]+(Z|[+-]\d{2}:?\d{2})?$/.test(value);

/** A response or result code: a short token, or a safe integer. */
export const isCodeValue: FieldRule = (value) =>
	(typeof value === "number" && Number.isSafeInteger(value)) ||
	textMatching(/^[A-Za-z0-9_.-]{1,32}$/)(value);

/** `rule`, or `null` (a marked rule keeps its marker). */
export function nullable(rule: FieldRule): FieldRule {
	const accepts = (value: unknown) => value === null || rule(value);
	return rule.marker === undefined ? accepts : marked(accepts, rule.marker);
}

/** One of `values`. */
export function oneOf(values: readonly unknown[]): FieldRule {
	return (value) => values.includes(value);
}

/**
 * The fields of `value` named in `rules` that pass their rule, as they are (a marked rule's marker in
 * place of a present value that fails it); undefined when `value` is not an object or nothing is kept
 * (an empty projection is left out, never copied as `{}`).
 */
export function projectFields(
	value: unknown,
	rules: Readonly<Record<string, FieldRule>>,
): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	const out: Record<string, unknown> = {};
	for (const [key, rule] of Object.entries(rules)) {
		if (value[key] === undefined) continue;
		if (rule(value[key])) out[key] = value[key];
		else if (rule.marker !== undefined)
			out[key] = typeof rule.marker === "string" ? rule.marker : rule.marker(value[key]);
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The projection of one entry of a list the mapping counts (a charge's embedded refunds, an
 * invoice's payments): what `project` keeps, or, when nothing passes, an entry holding the invalid-ID
 * marker alone, so the mapping still sees an entry it cannot read (and refuses or reports it) and no
 * empty object is stored (round 19, adapter important 6).
 */
export function projectEntry(
	entry: unknown,
	project: (entry: unknown) => Record<string, unknown> | undefined,
): Record<string, unknown> {
	return project(entry) ?? { id: INVALID_ID_MARKER };
}
