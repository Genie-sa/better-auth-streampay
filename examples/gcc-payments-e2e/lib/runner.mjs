import { LOGS_FILE } from "./config.mjs";
import { readJsonl } from "./store.mjs";

export const results = [];
export function log(...parts) {
	console.log(...parts);
}
export async function step(id, name, fn) {
	const started = Date.now();
	const startedIso = new Date(started).toISOString();
	const tapRefundGets = () => {
		try {
			const n = readJsonl(LOGS_FILE).filter((l) => l.at >= startedIso && l.message === "provider request" && l.method === "GET" && /^\/v2\/refunds\/re_/.test(String(l.path))).length;
			if (n > 0 || /^T|^U|^V|^D|^M[OP]|^OW|^NF/.test(id)) (globalThis.__tapRefundGets ??= {})[id] = n;
		} catch {}
	};
	try {
		const value = await fn();
		tapRefundGets();
		const shown = redact(
			value && typeof value === "object" && "evidence" in value ? value.evidence : value,
		);
		results.push({ id, name, status: "PASS", evidence: shown, ms: Date.now() - started });
		log(
			`PASS ${id} ${name}${shown ? `\n     ${typeof shown === "string" ? shown : JSON.stringify(shown)}` : ""}`,
		);
		return value;
	} catch (error) {
		const message = redact(error instanceof Error ? error.message : String(error));
		tapRefundGets();
		results.push({ id, name, status: "FAIL", evidence: message, ms: Date.now() - started });
		log(`FAIL ${id} ${name}\n     ${message}`);
		return undefined;
	}
}
export const TUNNEL_ORIGIN =
	/https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.(trycloudflare\.com|pinggy\.(net|link|io|online)|pinggy-free\.link)/gi;
export const TUNNEL_HOST =
	/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(trycloudflare\.com|pinggy\.(net|link|io|online)|pinggy-free\.link)\b/gi;
export function redact(value) {
	if (value === undefined || value === null) return value;
	const text = typeof value === "string" ? value : JSON.stringify(value);
	const out = text
		.replace(/\/return\/(moyasar|tap)\/[A-Za-z0-9_-]{22}/g, "/return/$1/<token>")
		.replace(/token=[A-Za-z0-9._-]+/g, "token=<redacted>")
		.replace(TUNNEL_ORIGIN, "<tunnel>")
		.replace(TUNNEL_HOST, "<tunnel>");
	return typeof value === "string" ? out : JSON.parse(out);
}
export function note(id, text) {
	text = redact(text);
	results.push({ id, name: "observation", status: "NOTE", evidence: text });
	log(`NOTE ${id} ${text}`);
}
export function assert(condition, message) {
	if (!condition) throw new Error(message);
}
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function waitFor(label, fn, { timeoutMs = 60_000, intervalMs = 1000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await fn();
			if (last) return last;
		} catch (error) {
			last = error;
		}
		await sleep(intervalMs);
	}
	throw new Error(
		`timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ""}`,
	);
}
export const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export const round9 = {};
export const round10 = {};
export const round11 = {};
export const round12 = {};
export const round13 = {};
export const round14 = {};
export const round15 = {};
export const round16 = {};
export const round17 = {};
export const round18 = { inflight: [] };
export const round19 = { inflight: [] };
