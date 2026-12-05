export type AbsoluteUrl = `http://${string}` | `https://${string}`;

export function isAbsoluteUrl(value: string): value is AbsoluteUrl {
	try {
		const parsed = new URL(value);
		return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host.length > 0;
	} catch {
		return false;
	}
}
