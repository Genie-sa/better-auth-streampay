import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Moyasar rate-limits the whole account, and the provider clients capture globalThis.fetch when built, so pace it first.
{
	const realFetch = globalThis.fetch;
	const gap = Number(process.env.MOYASAR_RUNNER_GAP_MS ?? 900);
	let last = 0;
	let chain = Promise.resolve();
	globalThis.__runnerMoyasar = [];
	globalThis.fetch = (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (!/^https:\/\/api\.moyasar\.com\//.test(url)) return realFetch(input, init);
		globalThis.__runnerMoyasar.push({
			method: (init?.method ?? (typeof input === "object" && input.method) ?? "GET").toUpperCase(),
			path: new URL(url).pathname,
			at: Date.now(),
		});
		const turn = chain.then(async () => {
			const wait = last + gap - Date.now();
			if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
			last = Date.now();
		});
		chain = turn.catch(() => {});
		return turn.then(() => realFetch(input, init));
	};
}
const args = process.argv.slice(2);
export const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;
export const keepWebhook = args.includes("--keep-webhook");
export const PORT = Number(process.env.PORT ?? 3210);
export const LOCAL = `http://127.0.0.1:${PORT}`;
export const MOYASAR_API = "https://api.moyasar.com";
export const SESSION = process.env.E2E_SESSION ?? "e2e-r19";
export const here = fileURLToPath(new URL("..", import.meta.url));
export const runId = new Date().toISOString().replace(/[:.]/g, "-");
export const DATA = `${here}.data/run-${runId}`;
mkdirSync(DATA, { recursive: true, mode: 0o700 });
export const CALLBACKS_FILE = `${DATA}/callbacks.jsonl`;
export const LOGS_FILE = `${DATA}/logs.jsonl`;
for (const key of [
	"MOYASAR_SECRET_KEY",
	"MOYASAR_PUBLISHABLE_KEY",
	"MOYASAR_WEBHOOK_SECRET",
	"TAP_SECRET_KEY",
]) {
	if (!process.env[key]) throw new Error(`${key} is required (load .env.local)`);
}
if (!process.env.MOYASAR_PUBLISHABLE_KEY.startsWith("pk_test_")) throw new Error("test keys only");
export let BASE;
export let AUTH;
export function setBase(url) {
	BASE = url;
	AUTH = `${BASE}/api/auth`;
}
