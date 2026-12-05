import { isRecord } from "../core/guards";

export type FieldRule = ((value: unknown) => boolean) & { readonly marker?: Marker };

export type Marker = string | ((value: unknown) => string);

/** Kept in place of a malformed ID, so the mapping can refuse it without storing its contents. */
export const INVALID_ID_MARKER = "[invalid id]";

/** A marker function must answer fixed text, never the value's own contents. */
export function marked(rule: FieldRule, marker: Marker): FieldRule {
	return Object.assign((value: unknown) => rule(value), { marker });
}

export function providerId(shape: RegExp): FieldRule {
	return marked(textMatching(shape), INVALID_ID_MARKER);
}

export function textMatching(pattern: RegExp): FieldRule {
	return (value) => typeof value === "string" && pattern.test(value);
}

export function routingText(max = 255): FieldRule {
	return (value) =>
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= max &&
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
		!/[\u0000-\u001f\u007f]/.test(value);
}

export const isToken: FieldRule = textMatching(/^[A-Za-z0-9_.:-]{1,128}$/);

export const isCurrencyCode: FieldRule = textMatching(/^[A-Za-z]{3}$/);

export const isBooleanValue: FieldRule = (value) => typeof value === "boolean";

export const isMinorUnits: FieldRule = (value) =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const isDecimalAmount: FieldRule = (value) =>
	(typeof value === "number" && Number.isFinite(value) && value >= 0) ||
	(typeof value === "string" && /^\d{1,15}(\.\d{1,6})?$/.test(value));

export const isEpochMillis: FieldRule = (value) =>
	(typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
	(typeof value === "string" && /^\d{1,16}$/.test(value));

export const isTimestampText: FieldRule = (value) =>
	typeof value === "string" &&
	value.length <= 40 &&
	/^\d{4}-\d{2}-\d{2}T[0-9:.]+(Z|[+-]\d{2}:?\d{2})?$/.test(value);

export const isCodeValue: FieldRule = (value) =>
	(typeof value === "number" && Number.isSafeInteger(value)) ||
	textMatching(/^[A-Za-z0-9_.-]{1,32}$/)(value);

export function nullable(rule: FieldRule): FieldRule {
	const accepts = (value: unknown) => value === null || rule(value);
	return rule.marker === undefined ? accepts : marked(accepts, rule.marker);
}

export function oneOf(values: readonly unknown[]): FieldRule {
	return (value) => values.includes(value);
}

/** The fields of `value` that pass their rules; undefined when nothing is kept, never `{}`. */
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

/** Like `projectFields`, but an empty entry becomes the invalid-ID marker, so it still counts. */
export function projectEntry(
	entry: unknown,
	project: (entry: unknown) => Record<string, unknown> | undefined,
): Record<string, unknown> {
	return project(entry) ?? { id: INVALID_ID_MARKER };
}
