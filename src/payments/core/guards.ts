export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isOneOf<const T extends readonly string[]>(
	value: unknown,
	options: T,
): value is T[number] {
	return typeof value === "string" && options.includes(value);
}

/** Brands an instance so `instanceof` works across bundled copies of this package (entry points, CJS). */
export function brandInstance(instance: object, brand: symbol): void {
	Object.defineProperty(instance, brand, { value: true });
}

export function recogniseBrand(
	base: abstract new (...args: never[]) => unknown,
	brand: symbol,
): void {
	Object.defineProperty(base, Symbol.hasInstance, {
		value(this: unknown, value: unknown): boolean {
			return this === base
				? typeof value === "object" && value !== null && Reflect.get(value, brand) === true
				: Function.prototype[Symbol.hasInstance].call(this, value);
		},
	});
}
