// End-to-end sandbox server for the gcc-payments engine.
//
// Starts Better Auth (node:sqlite, email + password) with gccPayments() wired to the real Moyasar
// and Tap sandboxes and every sub-plugin. Every merchant callback the engine fires is appended to
// `.data/callbacks.jsonl`, and every Better Auth log line to `.data/logs.jsonl`, so `run.mjs` can
// assert on them. Usually started by `run.mjs`; see README in RESULTS.md.
//
// Round 8: a fourth fault mode, `delay-response` with `delayMs`: the request is sent at once and its
// real answer is handed to the engine `delayMs` later, unchanged. The hit is recorded when the
// request is sent, so the runner can start a concurrent call while this one is still reading (D6).
//
// Round 14: `rewrite-response` also takes `rewrite.sets: [{ matchId, set }]` (several objects in one answer).
// Round 7: fault rules take `skip` (let the first N matching requests through) and a third mode,
// `rewrite-response` with `rewrite: { matchId, set }`: the request is sent, and the engine gets the
// provider's real JSON answer with `set` merged into every object whose `id` is `matchId`. That
// produces an inconsistent provider read (a payment reporting more than its invoice amount) for the
// discrepancy scenarios without touching anything at the provider.
//
// Round 5: every real outbound provider request is logged to logs.jsonl as "provider request"
// (method, host, path, status only), so the runner can count dispatches and re-sends.
//
// Round 4: no `attempt` on CheckoutCreatedContext (one provider checkout per order reference).
// POST /e2e/fault `{ method, urlIncludes, bodyIncludes?, mode, times? }` makes the providers' outbound
// fetch fail with a network error (`TypeError: fetch failed`): `drop-request` never sends the request
// (the provider never sees it), `drop-response` sends it, reads the provider's answer and then
// throws, like a connection lost after the provider acted. DELETE /e2e/fault clears the rules.
//
// Round 3: checkout input is `additionalData` (was `data`), the callback is `onAuthorized`.
//
// Round 2 additions (local-only control routes under /e2e/, never reachable through the tunnel):
// - POST /e2e/reconcile-pending: calls the SERVER_ONLY sweeper `auth.api.gccPaymentsReconcilePending`.
// - POST /e2e/drop: `{ kind: "webhook" | "return", match }` makes the server answer matching
//   deliveries/returns itself (200, never shown to the engine), to simulate a lost webhook and a payer
//   who never came back. DELETE /e2e/drop clears the rules.
// - GET /e2e/deliveries lists captured webhook deliveries (metadata only, never the body: Moyasar's
//   carries the webhook secret). POST /e2e/redeliver/:n re-POSTs delivery n's exact raw body and
//   headers to the public webhook URL through the tunnel. Captures live only in this process' memory.
//
// Env: PUBLIC_BASE_URL (the tunnel origin, required), PORT (default 3210), DATA_DIR, keys from
// .env.local (MOYASAR_SECRET_KEY, MOYASAR_PUBLISHABLE_KEY, MOYASAR_WEBHOOK_SECRET, TAP_SECRET_KEY),
// E2E_ADMIN_EMAIL (the one user the admin sub-plugin authorizes).

import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { toNodeHandler } from "better-auth/node";
import { moyasar } from "./.dist-snapshot/payments/providers/moyasar/index.js";
import { tap } from "./.dist-snapshot/payments/providers/tap/index.js";
import { admin, checkout, gccPayments, orders, webhooks } from "./.dist-snapshot/payments/index.js";

const PORT = Number(process.env.PORT ?? 3210);
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL;
if (!PUBLIC_BASE_URL) throw new Error("PUBLIC_BASE_URL is required");
const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? "";
const dataDir = process.env.DATA_DIR ?? fileURLToPath(new URL(".data/", import.meta.url));
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const CALLBACKS_FILE = `${dataDir}/callbacks.jsonl`;
const LOGS_FILE = `${dataDir}/logs.jsonl`;
// Round 12: what onPayload receives (the stored projection), with the order money at that moment.
const PAYLOADS_FILE = `${dataDir}/payloads.jsonl`;

for (const key of ["MOYASAR_SECRET_KEY", "MOYASAR_WEBHOOK_SECRET", "TAP_SECRET_KEY"]) {
	if (!process.env[key]) throw new Error(`${key} is required`);
	if (key.endsWith("SECRET_KEY") && !process.env[key].startsWith("sk_test_"))
		throw new Error(`${key} must be a test key`);
}

const stamp = () => new Date().toISOString();
function record(file, entry) {
	appendFileSync(file, `${JSON.stringify({ at: stamp(), ...entry })}\n`);
}

/** Drops `raw` (provider bodies) from callback contexts before logging. */
function slim(ctx) {
	const { event, ...rest } = ctx;
	if (!event) return rest;
	const { raw: _raw, ...eventRest } = event;
	return { ...rest, event: eventRest };
}

function callback(type) {
	return async (ctx) => {
		record(CALLBACKS_FILE, { type, ...slim(ctx) });
	};
}

/** Server-side catalogue: the browser only names a product; the price comes from here. */
const CATALOGUE = {
	"e2e-widget": { amount: "10.00", currency: "SAR", name: "E2E widget" },
	"e2e-gadget": { amount: "8.00", currency: "SAR", name: "E2E gadget" },
	"e2e-trinket": { amount: "5.00", currency: "SAR", name: "E2E trinket" },
	"e2e-tap-item": { amount: "3.00", currency: "SAR", name: "E2E Tap item" },
	// Round 11: room for 52 refunds of distinct amounts (0.01–0.52 = 13.78); Tap refuses a repeated amount on a charge.
	"e2e-tap-bulk": { amount: "15.00", currency: "SAR", name: "E2E Tap bulk" },
	// Round 6: below Tap's 0.100 minimum; the checkout must be refused before any Tap request.
	"e2e-tap-tiny": { amount: "0.05", currency: "SAR", name: "E2E Tap tiny" },
};

/** Outbound fault rules for provider requests (local control route only). */
let faultRules = [];
const faultHits = [];
const realFetch = globalThis.fetch;
const PROVIDER_HOSTS = new Set(["api.moyasar.com", "api.tap.company"]);
// Round 7: Moyasar answered 429 to the engine in run 1 (about 37 engine calls plus the runner's own
// reads in one minute). Real Moyasar requests are spaced at least MOYASAR_MIN_GAP_MS apart (default
// 900 ms). Pacing only delays a request; it never changes or retries one.
const PACE_MS = { "api.moyasar.com": Number(process.env.MOYASAR_MIN_GAP_MS ?? 900) };
const lastSentAt = {};
let paceChain = Promise.resolve();
function pace(host) {
	const gap = PACE_MS[host];
	if (!gap) return Promise.resolve();
	const turn = paceChain.then(async () => {
		const wait = (lastSentAt[host] ?? 0) + gap - Date.now();
		if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		lastSentAt[host] = Date.now();
	});
	paceChain = turn.catch(() => {});
	return turn;
}
// The provider clients capture `globalThis.fetch` when they are constructed, so wrap it first.
globalThis.fetch = async (input, init = {}) => {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	const pacedHost = (() => {
		try {
			return new URL(url).host;
		} catch {
			return "";
		}
	})();
	const method = (init.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
	const body = typeof init.body === "string" ? init.body : "";
	let rule = faultRules.find((r) => r.remaining > 0 && r.method === method && url.includes(r.urlIncludes) && (!r.urlExcludes || !url.includes(r.urlExcludes)) && (!r.bodyIncludes || body.includes(r.bodyIncludes)));
	// Round 7: `skip` lets the first N matching requests through untouched (a void's pre-dispatch
	// invoice read, say), so only the later ones (its follow-up read) fail.
	if (rule && rule.skip > 0) {
		rule.skip -= 1;
		rule = undefined;
	}
	if (!rule) {
		await pace(pacedHost);
		const res = await realFetch(input, init);
		// Round 5: every real provider request is logged (method, host, path, status; never the
		// query, headers or body), so the runner can count dispatches such as a sweeper re-send.
		const parsedUrl = new URL(url);
		if (PROVIDER_HOSTS.has(parsedUrl.host)) record(LOGS_FILE, { level: "http", message: "provider request", method, host: parsedUrl.host, path: parsedUrl.pathname, status: res.status, ...(body.includes("chg_") ? { chargeInBody: /chg_[A-Za-z0-9]+/.exec(body)?.[0] } : {}), ...(body.includes("starting_after") ? { startingAfter: true } : {}) });
		return res;
	}
	rule.remaining -= 1;
	const hit = { at: stamp(), mode: rule.mode, method, path: new URL(url).pathname };
	// Round 12: `rewrite-url` sends the request to another URL (`rewrite: { from, to }` substring) and hands
	// the engine the provider's real answer for it (e.g. Tap's 1160 "Refund id not found" for a refund
	// GET redirected to an ID Tap does not have). Nothing changes at the provider.
	if (rule.mode === "rewrite-url") {
		await pace(pacedHost);
		const target = url.replace(rule.rewrite.from, rule.rewrite.to);
		const res = await realFetch(target, init);
		const text = await res.text();
		hit.providerStatus = res.status;
		hit.sentPath = new URL(target).pathname;
		try {
			const parsed = JSON.parse(text);
			hit.providerCode = parsed?.errors?.[0]?.code ?? null;
		} catch {}
		faultHits.push(hit);
		record(LOGS_FILE, { level: "http", message: "provider request redirected", ...hit });
		const headers = new Headers(res.headers);
		headers.delete("content-length");
		headers.delete("content-encoding");
		return new Response(text, { status: res.status, statusText: res.statusText, headers });
	}
	// Round 12: `omit-object` sends the request and removes every array element whose `id` is
	// `rewrite.matchId` from the provider's real JSON (a list or a charge that no longer shows a refund).
	if (rule.mode === "omit-object") {
		await pace(pacedHost);
		const res = await realFetch(input, init);
		const text = await res.text();
		let removed = 0;
		let out = text;
		try {
			const parsed = JSON.parse(text);
			const walk = (value) => {
				if (Array.isArray(value)) {
					for (let i = value.length - 1; i >= 0; i--) {
						if (value[i] && typeof value[i] === "object" && value[i].id === rule.rewrite.matchId) {
							value.splice(i, 1);
							removed += 1;
						}
					}
					return value.forEach(walk);
				}
				if (value && typeof value === "object") for (const child of Object.values(value)) walk(child);
			};
			walk(parsed);
			if (removed > 0 && parsed && typeof parsed === "object" && typeof parsed.count === "number") parsed.count -= removed;
			if (removed > 0 && parsed && typeof parsed === "object" && typeof parsed.total_count === "number") parsed.total_count -= removed;
			out = JSON.stringify(parsed);
		} catch {}
		hit.providerStatus = res.status;
		hit.rewritten = removed;
		hit.omitted = removed;
		faultHits.push(hit);
		record(LOGS_FILE, { level: "http", message: "provider response object omitted", ...hit });
		const headers = new Headers(res.headers);
		headers.delete("content-length");
		headers.delete("content-encoding");
		return new Response(out, { status: res.status, statusText: res.statusText, headers });
	}
	// Round 7: `rewrite-response` sends the request and hands the engine the provider's real answer
	// with fields changed on every object whose `id` is `rewrite.matchId` (an inconsistent provider
	// read for the discrepancy scenarios). Nothing is changed at the provider.
	if (rule.mode === "rewrite-response") {
		await pace(pacedHost);
		const res = await realFetch(input, init);
		const text = await res.text();
		let changed = 0;
		let out = text;
		try {
			const parsed = JSON.parse(text);
			const walk = (value) => {
				if (Array.isArray(value)) return value.forEach(walk);
				if (value && typeof value === "object") {
					// Round 14: `rewrite.sets: [{ matchId, set }]` changes several objects in one answer.
					for (const { matchId, set } of rule.rewrite.sets ?? [{ matchId: rule.rewrite.matchId, set: rule.rewrite.set }]) {
						if (value.id === matchId) {
							Object.assign(value, set);
							changed += 1;
						}
					}
					for (const child of Object.values(value)) walk(child);
				}
			};
			walk(parsed);
			out = JSON.stringify(parsed);
		} catch {}
		hit.providerStatus = res.status;
		hit.rewritten = changed;
		hit.set = rule.rewrite.set ?? rule.rewrite.sets?.map((x) => x.set);
		faultHits.push(hit);
		record(LOGS_FILE, { level: "http", message: "provider response rewritten", ...hit });
		const headers = new Headers(res.headers);
		headers.delete("content-length");
		headers.delete("content-encoding");
		return new Response(out, { status: res.status, statusText: res.statusText, headers });
	}
	if (rule.mode === "delay-response") {
		await pace(pacedHost);
		hit.delayMs = rule.delayMs ?? 5000;
		faultHits.push(hit);
		record(LOGS_FILE, { level: "http", message: "provider response delayed", ...hit });
		const res = await realFetch(input, init);
		const parsedUrl = new URL(url);
		record(LOGS_FILE, { level: "http", message: "provider request", method, host: parsedUrl.host, path: parsedUrl.pathname, status: res.status, delayed: hit.delayMs });
		await new Promise((resolve) => setTimeout(resolve, hit.delayMs));
		return res;
	}
	if (rule.mode === "drop-response") {
		await pace(pacedHost);
		const res = await realFetch(input, init);
		const text = await res.text();
		hit.providerStatus = res.status;
		try {
			const parsed = JSON.parse(text);
			hit.providerObject = { id: parsed.id ?? null, status: parsed.status ?? null, amount: parsed.amount ?? null, refunded: parsed.refunded ?? null };
		} catch {}
	}
	faultHits.push(hit);
	record(LOGS_FILE, { level: "http", message: "provider fetch fault injected", ...hit });
	throw new TypeError("fetch failed");
};

const moyasarProvider = moyasar({
	secretKey: process.env.MOYASAR_SECRET_KEY,
	publishableKey: process.env.MOYASAR_PUBLISHABLE_KEY,
	webhookSecret: process.env.MOYASAR_WEBHOOK_SECRET,
});
const tapProvider = tap({ secretKey: process.env.TAP_SECRET_KEY, timeoutMs: 30_000 });

const database = new DatabaseSync(`${dataDir}/e2e.sqlite`);
database.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");

const options = {
	database,
	secret: process.env.BETTER_AUTH_SECRET ?? randomBytes(32).toString("hex"),
	baseURL: PUBLIC_BASE_URL,
	trustedOrigins: [PUBLIC_BASE_URL],
	emailAndPassword: { enabled: true },
	logger: {
		level: "debug",
		log: (level, message, ...args) => {
			record(LOGS_FILE, { level, message: String(message), ...(args.length ? { args } : {}) });
			if (level !== "debug") console.log(`[${level}] ${message}`);
		},
	},
	plugins: [
		gccPayments({
			providers: { moyasar: moyasarProvider, tap: tapProvider },
			use: [
				checkout({
					resolveCheckout: ({ input, provider, user }) => {
						const productId = input.additionalData?.product;
						const product = typeof productId === "string" ? CATALOGUE[productId] : undefined;
						if (!product)
							throw new APIError("BAD_REQUEST", { message: "Unknown product", code: "UNKNOWN_PRODUCT" });
						return {
							totalAmount: { amount: product.amount, currency: product.currency },
							description: `${product.name} via ${provider.id}`,
							items: [
								{
									name: product.name,
									quantity: 1,
									unitPrice: { amount: product.amount, currency: product.currency },
								},
							],
							metadata: { e2e_user: user.id, e2e_product: productId },
							expiresInMinutes: 60,
						};
					},
					onCheckoutCreated: (ctx) => {
						record(CALLBACKS_FILE, {
							type: "checkoutCreated",
							orderReferenceId: ctx.orderReferenceId,
							hasAttempt: "attempt" in ctx,
							provider: ctx.provider.id,
							providerOrderId: ctx.checkoutResult.providerOrderId,
							status: ctx.checkoutResult.status,
						});
					},
				}),
				orders(),
				webhooks({
					onPayload: (ctx) => {
						// Round 12: the projection itself and the order money at this moment (the hook runs after the
						// money write). Projections carry no payer identity or secret; the file stays in .data/.
						const orders = {};
						for (const ev of ctx.events) {
							const id = ev.orderId;
							if (typeof id !== "string" || id in orders) continue;
							try {
								const row = database.prepare('SELECT "status","capturedAmountMinor","refundedAmountMinor","pendingRefundAmountMinor","voidedAmountMinor","version" FROM "gccPaymentOrder" WHERE "providerOrderId" = ?').get(id);
								orders[id] = row ? { ...row } : null;
							} catch (error) {
								orders[id] = { error: String(error?.message ?? error).slice(0, 120) };
							}
						}
						record(PAYLOADS_FILE, {
							provider: ctx.provider,
							deliveryId: ctx.deliveryId,
							payload: ctx.payload,
							rawSameAsPayload: ctx.events.every((e) => e.raw === undefined || JSON.stringify(e.raw) === JSON.stringify(ctx.payload)),
							events: ctx.events.map(({ raw: _raw, ...event }) => event),
							orders,
						});
						record(CALLBACKS_FILE, {
							type: "payload",
							provider: ctx.provider,
							deliveryId: ctx.deliveryId,
							events: ctx.events.map(({ raw: _raw, ...event }) => event),
							payloadType: ctx.payload?.type ?? ctx.payload?.object ?? null,
						});
					},
					onAuthorized: callback("authorized"),
					onCaptured: callback("captured"),
					onRefunded: callback("refunded"),
					onRefundPending: callback("refundPending"),
					onRefundFailed: callback("refundFailed"),
					onVoided: callback("voided"),
					onCanceled: callback("canceled"),
					onExpired: callback("expired"),
					onDeclined: callback("declined"),
					onStatusChange: callback("statusChange"),
				}),
				admin({ isAuthorized: ({ session }) => ADMIN_EMAIL !== "" && session.user.email === ADMIN_EMAIL }),
			],
		}),
	],
};

await (await getMigrations(options)).runMigrations();
const auth = betterAuth(options);
const authHandler = toNodeHandler(auth);

/** Paths the internet (providers, payer browser) may reach through the tunnel. */
const PUBLIC_PATHS = [/^\/api\/auth\/gcc-payments\/webhooks\//, /^\/api\/auth\/gcc-payments\/return\//, /^\/payment\//];

function landingPage(path) {
	const name = path.split("?")[0].split("/").pop();
	return `<!doctype html><meta charset="utf-8"><title>payment ${name}</title><h1 id="result">payment ${name}</h1>`;
}

/** Webhook deliveries seen by this process: raw bodies stay in memory only. */
const deliveries = [];
/** Drop rules: `{ kind, match }`; a matching webhook body or return URL is answered by the server. */
let dropRules = [];

// Round 5: Pinggy (the fallback tunnel) adds `forwarded`/`x-forwarded-*`; the runner's browser sends
// `x-pinggy-no-screen` to skip Pinggy's notice page. Unlike cloudflared, Pinggy passes hop-by-hop
// headers (`keep-alive`, `expect`, …) through, and undici's fetch throws on them when /e2e/redeliver
// re-POSTs a delivery. None of these reach the engine.
const HOP_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "cdn-loop", "cf-connecting-ip", "cf-ipcountry", "cf-ray", "cf-visitor", "cf-warp-tag-id", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "forwarded", "x-pinggy-no-screen", "true-client-ip", "keep-alive", "expect", "upgrade", "te", "trailer", "proxy-connection"]);

function readBody(request) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		request.on("data", (chunk) => chunks.push(chunk));
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});
}

/** Non-secret identifiers of a delivery body, for the runner. */
function summarize(provider, rawBody) {
	try {
		const body = JSON.parse(rawBody);
		if (provider === "moyasar")
			return { type: body.type ?? null, eventId: body.id ?? null, objectId: body.data?.id ?? null, invoiceId: body.data?.invoice_id ?? null, status: body.data?.status ?? null };
		if (provider === "tap")
			return { type: body.object ?? null, objectId: body.id ?? null, status: body.status ?? null, chargeId: body.charge_id ?? body.charge?.id ?? (body.object === "charge" ? body.id : null), amount: body.amount ?? null };
	} catch {}
	return { type: "unparseable" };
}

function sendJson(response, status, body) {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** Hands a buffered request to Better Auth and copies the Fetch response back. */
async function forward(method, url, headers, rawBody, response) {
	const res = await auth.handler(new Request(`${PUBLIC_BASE_URL}${url}`, { method, headers, ...(rawBody !== undefined && method !== "GET" ? { body: rawBody } : {}) }));
	const text = await res.text();
	const outHeaders = {};
	res.headers.forEach((value, key) => {
		if (key !== "set-cookie" && key !== "content-length") outHeaders[key] = value;
	});
	response.writeHead(res.status, outHeaders).end(text);
	return { status: res.status, text, location: res.headers.get("location") };
}

async function handleControl(request, response, url) {
	if (url === "/e2e/reconcile-pending" && request.method === "POST") {
		const raw = await readBody(request);
		const body = raw ? JSON.parse(raw) : {};
		const started = Date.now();
		const result = await auth.api.gccPaymentsReconcilePending({ body });
		record(LOGS_FILE, { level: "http", message: "reconcile-pending", body, result, ms: Date.now() - started });
		sendJson(response, 200, result);
		return;
	}
	if (url === "/e2e/drop" && request.method === "POST") {
		const rule = JSON.parse(await readBody(request));
		dropRules.push(rule);
		sendJson(response, 200, { rules: dropRules.length });
		return;
	}
	if (url === "/e2e/drop" && request.method === "DELETE") {
		dropRules = [];
		sendJson(response, 200, { rules: 0 });
		return;
	}
	if (url === "/e2e/fault" && request.method === "POST") {
		const rule = JSON.parse(await readBody(request));
		faultRules.push({ ...rule, method: (rule.method ?? "POST").toUpperCase(), remaining: rule.times ?? 1, skip: rule.skip ?? 0 });
		sendJson(response, 200, { rules: faultRules.length });
		return;
	}
	if (url === "/e2e/fault" && request.method === "DELETE") {
		const unused = faultRules.filter((r) => r.remaining > 0).length;
		faultRules = [];
		sendJson(response, 200, { rules: 0, unused });
		return;
	}
	if (url === "/e2e/fault-hits" && request.method === "GET") {
		sendJson(response, 200, faultHits);
		return;
	}
	if (url === "/e2e/deliveries" && request.method === "GET") {
		sendJson(response, 200, deliveries.map(({ rawBody: _raw, headers: _headers, ...meta }) => meta));
		return;
	}
	const redeliver = /^\/e2e\/redeliver\/(\d+)$/.exec(url);
	if (redeliver && request.method === "POST") {
		const original = deliveries[Number(redeliver[1])];
		if (!original) return sendJson(response, 404, { error: "no such delivery" });
		// Round 5: Pinggy closes idle keep-alive sockets, so a reused socket can fail at once with
		// `TypeError: fetch failed` before anything is sent. Retry such a failure up to twice.
		let res;
		for (let attempt = 0; ; attempt++) {
			try {
				res = await fetch(`${PUBLIC_BASE_URL}${original.path}`, { method: "POST", headers: original.headers, body: original.rawBody });
				break;
			} catch (error) {
				if (attempt >= 2 || !(error instanceof TypeError)) throw error;
				record(LOGS_FILE, { level: "http", message: "redeliver retry", of: original.n, error: String(error.cause?.code ?? error.message) });
				await new Promise((resolve) => setTimeout(resolve, 1000));
			}
		}
		const text = await res.text();
		record(LOGS_FILE, { level: "http", message: "redelivered", of: original.n, status: res.status, body: text.slice(0, 300) });
		sendJson(response, 200, { status: res.status, body: text });
		return;
	}
	sendJson(response, 404, { error: "unknown control route" });
}

createServer(async (request, response) => {
	try {
		const url = request.url ?? "/";
		const local = /^(localhost|127\.0\.0\.1):\d+$/.test(request.headers.host ?? "");
		// cloudflared sets cf-connecting-ip; Pinggy sets x-forwarded-for / forwarded and keeps its own Host.
		const viaTunnel = request.headers["cf-connecting-ip"] !== undefined || request.headers["x-forwarded-for"] !== undefined || request.headers.forwarded !== undefined;
		const publicPath = PUBLIC_PATHS.some((pattern) => pattern.test(url));
		if (url.startsWith("/api/auth/gcc-payments/webhooks/") || url.startsWith("/api/auth/gcc-payments/return/")) {
			record(LOGS_FILE, {
				level: "http",
				message: `${request.method} ${url.split("?")[0]}`,
				query: url.includes("?") ? url.slice(url.indexOf("?") + 1).replace(/(data|message)=[^&]*/g, "$1=…") : "",
				viaTunnel,
				ua: request.headers["user-agent"] ?? null,
			});
		}
		if ((viaTunnel || !local) && !publicPath) {
			response.writeHead(404).end();
			return;
		}
		if (url.startsWith("/e2e/")) {
			await handleControl(request, response, url);
			return;
		}
		if (url === "/health") {
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, baseURL: PUBLIC_BASE_URL }));
			return;
		}
		if (url.startsWith("/payment/")) {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(landingPage(url));
			return;
		}
		if (url.startsWith("/api/auth/gcc-payments/webhooks/") && request.method === "POST") {
			const rawBody = await readBody(request);
			const provider = url.split("?")[0].split("/").pop();
			const headers = {};
			for (const [key, value] of Object.entries(request.headers)) if (!HOP_HEADERS.has(key) && value !== undefined) headers[key] = Array.isArray(value) ? value.join(", ") : value;
			const delivery = { n: deliveries.length, at: stamp(), provider, path: url, viaTunnel, repeatOf: deliveries.find((d) => d.rawBody === rawBody)?.n ?? null, summary: summarize(provider, rawBody), headers, rawBody };
			deliveries.push(delivery);
			// Log the arriving webhook before the engine sees it (no body: it can carry secrets).
			const logged = Object.fromEntries(Object.entries(headers).filter(([key]) => ["x-event-id", "x-event-version", "idempotency-key", "content-type", "user-agent"].includes(key)));
			record(LOGS_FILE, { level: "http", message: "webhook headers", n: delivery.n, headers: logged, summary: delivery.summary, headerNames: Object.keys(request.headers), hasHashstring: "hashstring" in headers, hasEventSecret: "x-event-secret" in headers });
			const rule = dropRules.find((r) => r.kind === "webhook" && rawBody.includes(r.match));
			if (rule) {
				delivery.dropped = true;
				delivery.status = 200;
				record(LOGS_FILE, { level: "http", message: "webhook dropped by e2e rule", n: delivery.n, summary: delivery.summary });
				sendJson(response, 200, { received: true, e2eDropped: true });
				return;
			}
			const res = await forward("POST", url, headers, rawBody, response);
			delivery.status = res.status;
			delivery.ack = res.text.slice(0, 300);
			record(LOGS_FILE, { level: "http", message: `webhook response ${res.status}`, n: delivery.n, path: url, body: res.text.slice(0, 300) });
			return;
		}
		if (url.startsWith("/api/auth/gcc-payments/return/")) {
			const rule = dropRules.find((r) => r.kind === "return" && url.includes(r.match));
			if (rule) {
				record(LOGS_FILE, { level: "http", message: "return dropped by e2e rule", path: url.split("?")[0] });
				response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end('<!doctype html><title>dropped</title><h1 id="result">return dropped</h1>');
				return;
			}
			const originalWriteHead = response.writeHead.bind(response);
			response.writeHead = (status, ...rest) => {
				record(LOGS_FILE, { level: "http", message: `return response ${status}`, path: url.split("?")[0], location: response.getHeader("location") ?? (rest.find((r) => r && typeof r === "object")?.location ?? null) });
				return originalWriteHead(status, ...rest);
			};
		}
		if (url.startsWith("/api/auth/")) {
			await authHandler(request, response);
			return;
		}
		response.writeHead(404).end();
	} catch (error) {
		record(LOGS_FILE, { level: "error", message: `server error: ${error instanceof Error ? error.stack : error}${error?.cause ? ` (cause: ${error.cause.message ?? error.cause})` : ""}` });
		if (!response.headersSent) response.writeHead(500).end("e2e server error");
	}
}).listen(PORT, "127.0.0.1", () => {
	console.log(`gcc-payments e2e server on http://127.0.0.1:${PORT} (public ${PUBLIC_BASE_URL})`);
});
