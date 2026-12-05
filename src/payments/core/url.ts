/**
 * Absolute URL type and check, with no dependency: the provider contract and
 * `./payments/server-client` name `AbsoluteUrl`, and their declarations must not import Zod. The
 * Zod schemas built on it live in `url-schema.ts`.
 */
export type AbsoluteUrl = `http://${string}` | `https://${string}`;

export function isAbsoluteUrl(value: string): value is AbsoluteUrl {
	try {
		const parsed = new URL(value);
		return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host.length > 0;
	} catch {
		return false;
	}
}
