import { isRecord } from "../core/guards";

// biome-ignore lint/suspicious/noExplicitAny: a part reads stored JSON of any shape, and `ok` vets it.
export type Loose = any;

// One stored field: `ok` validates a read, `out` writes the canonical form (`undefined` omits it).
// `code` marks a scalar that `rec` checks and copies inline; `keep` marks an optional part.
export interface Part {
	ok: (value: Loose, parent?: Loose) => boolean;
	out: (value: Loose, parent?: Loose, context?: Loose) => Loose;
	code: number;
	inner: Part | undefined;
	keep: number;
}

export type Spec<T> = { [K in keyof T]-?: Part } & Record<string, Part>;

const STR = 1;
const TEXT = 2;
const INT = 3;
const FINITE = 4;
const MONEY = 5;
const POSITIVE = 6;
const TRUE = 7;
const ABSENT = 8;
const ANY = 9;
function scalar(code: number, value: Loose): boolean {
	switch (code) {
		case STR:
			return typeof value === "string";
		case TEXT:
			return typeof value === "string" && value.length > 0;
		case INT:
			return Number.isSafeInteger(value);
		case FINITE:
			return Number.isFinite(value);
		case MONEY:
			return Number.isSafeInteger(value) && value >= 0;
		case POSITIVE:
			return Number.isSafeInteger(value) && value > 0;
		case TRUE:
			return value === true;
		case ABSENT:
			return value === undefined;
		default:
			return true;
	}
}

const DEFINED = 1;
const TRUTHY = 2;
const FILLED = 3;
const SOME = 4;
function kept(keep: number, value: Loose): boolean {
	switch (keep) {
		case DEFINED:
			return value !== undefined;
		case TRUTHY:
			return Boolean(value);
		case FILLED:
			return Boolean(value && value.length > 0);
		default:
			return Boolean(value?.length);
	}
}

const same = (value: unknown) => value;
export const part = (
	ok: Part["ok"],
	out: Part["out"] = same,
	code = 0,
	inner?: Part,
	keep = 0,
): Part => ({
	ok,
	out,
	code,
	inner,
	keep,
});
const scalarPart = (code: number) => part((value) => scalar(code, value), same, code);
export const truthy = TRUTHY;
export const filled = FILLED;
export const some = SOME;
export const copy = (value: Loose) => [...value];
export const sortedUnique = (value: Loose) => [...new Set<string>(value)].sort();
export const isFilled = (value: Loose) => kept(FILLED, value);

export const anyValue = scalarPart(ANY);
export const str = scalarPart(STR);
export const text = scalarPart(TEXT);
export const int = scalarPart(INT);
export const finite = scalarPart(FINITE);
export const money = scalarPart(MONEY);
export const positive = scalarPart(POSITIVE);
export const absent = part(
	(value) => value === undefined,
	() => undefined,
	ABSENT,
);
export const oneOf = (...values: unknown[]) => part((value) => values.includes(value));

export const opt = (inner: Part, keep = DEFINED): Part =>
	part(
		(value, parent) => value === undefined || inner.ok(value, parent),
		(value, parent) => (kept(keep, value) ? inner.out(value, parent) : undefined),
		0,
		inner,
		keep,
	);

export const flag = opt(
	part(
		(value) => value === true,
		() => true,
		TRUE,
	),
	TRUTHY,
);

export const list = (
	item: Part,
	min = 0,
	out: Part["out"] = (value) => value.map((entry: unknown) => item.out(entry, value)),
): Part =>
	part((value) => {
		if (!Array.isArray(value) || value.length < min) return false;
		for (const entry of value) if (!item.ok(entry, value)) return false;
		return true;
	}, out);

// Compiled once: scalars and optional wrappers are checked and written inline, without a call.
export function rec<T>(spec: Spec<T>, rule?: (value: Loose) => boolean): Part {
	const keys = Object.keys(spec);
	const fields = keys.map((key) => {
		const field = spec[key] as Part;
		const inner = field.inner ?? field;
		return { key, ok: inner.ok, out: inner.out, code: inner.code, keep: field.keep };
	});
	const written = fields.filter((field) => field.code !== ABSENT);
	// Checked once per present key; a missing counted field fails, and `always` parts run regardless.
	const always = fields.filter((field) => field.code === 0 && field.keep === 0);
	const byKey = new Map(
		fields
			.filter((field) => !always.includes(field))
			.map((field) => [
				field.key,
				{ ...field, counted: field.keep === 0 && field.code !== ABSENT && field.code !== ANY },
			]),
	);
	const requiredCount = [...byKey.values()].filter((field) => field.counted).length;
	return part(
		(value) => {
			if (!isRecord(value)) return false;
			let required = 0;
			for (const key in value) {
				const field = byKey.get(key);
				if (field === undefined) continue;
				const entry = value[key];
				if (entry === undefined && field.keep !== 0) continue;
				if (field.code === 0 ? !field.ok(entry, value) : !scalar(field.code, entry)) return false;
				if (field.counted) required++;
			}
			if (required !== requiredCount) return false;
			for (const { key, ok } of always) if (!ok(value[key], value)) return false;
			return rule === undefined || rule(value);
		},
		(value, _, context) => {
			const out: Record<string, unknown> = {};
			for (const { key, out: write, code, keep } of written) {
				const field = value[key];
				if (keep !== 0 && !kept(keep, field)) continue;
				const result = code === 0 ? write(field, value, context) : code === TRUE ? true : field;
				if (result !== undefined) out[key] = result;
			}
			return out;
		},
	);
}

export const nonEmpty = (value: Loose) => (Object.keys(value).length > 0 ? value : undefined);

// Sorted by ID. `keepEmpty` keeps a map whose every value was dropped.
export function writeMap(value: Loose, write: (entry: Loose) => unknown, keepEmpty = false) {
	const ids = Object.keys(value ?? {}).sort();
	if (!value || ids.length === 0) return undefined;
	const out: Record<string, unknown> = {};
	for (const id of ids) {
		const written = write(value[id]);
		if (written !== undefined) out[id] = written;
	}
	return keepEmpty ? out : nonEmpty(out);
}
