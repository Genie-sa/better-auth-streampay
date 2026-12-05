export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isOneOf<const T extends readonly string[]>(
	value: unknown,
	options: T,
): value is T[number] {
	if (typeof value !== "string") return false;
	for (const opt of options) {
		if (opt === value) return true;
	}
	return false;
}

/** Brands an instance so `instanceof` works across bundled copies of this package (entry points, CJS). */
export function brandInstance(instance: object, brand: symbol): void {
	Object.defineProperty(instance, brand, { value: true });
}
function hasBrand(value: unknown, brand: symbol): boolean {
	return typeof value === "object" && value !== null && Reflect.get(value, brand) === true;
}

export function recogniseBrand(
	base: abstract new (...args: never[]) => unknown,
	brand: symbol,
): void {
	Object.defineProperty(base, Symbol.hasInstance, {
		value(this: unknown, value: unknown): boolean {
			return this === base
				? hasBrand(value, brand)
				: Function.prototype[Symbol.hasInstance].call(this, value);
		},
	});
}
