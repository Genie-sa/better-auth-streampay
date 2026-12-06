import { randomBytes } from "node:crypto";
import { BASE, LOCAL, runId } from "./config.mjs";
import { assert, redact, round12, round13, round15, round16, round17, round19, sleep } from "./runner.mjs";
import { pendingOf } from "./store.mjs";

class Jar {
	cookies = new Map();
	header() {
		return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
	}
	store(res) {
		for (const cookie of res.headers.getSetCookie()) {
			const [pair] = cookie.split(";");
			const index = pair.indexOf("=");
			this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1));
		}
	}
}
export async function api(jar, method, path, body) {
	const res = await fetch(`${LOCAL}/api/auth${path}`, {
		method,
		headers: {
			origin: BASE,
			...(body ? { "content-type": "application/json" } : {}),
			...(jar?.cookies.size ? { cookie: jar.header() } : {}),
		},
		...(body ? { body: JSON.stringify(body) } : {}),
		redirect: "manual",
	});
	jar?.store(res);
	const text = await res.text();
	let json;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = { raw: text.slice(0, 300) };
	}
	return { status: res.status, json, headers: res.headers };
}
const password = `E2e-${randomBytes(9).toString("base64url")}`;
export const BUYER = {
	email: `buyer.${runId.toLowerCase()}@example.com`,
	name: "Test Buyer",
	jar: new Jar(),
};
export const ADMIN = {
	email: `admin.${runId.toLowerCase()}@example.com`,
	name: "Test Admin",
	jar: new Jar(),
};
export async function signUpAndIn(user) {
	const up = await api(user.jar, "POST", "/sign-up/email", {
		email: user.email,
		password,
		name: user.name,
	});
	assert(up.status === 200, `sign-up ${up.status} ${JSON.stringify(up.json)}`);
	user.jar.cookies.clear();
	const inRes = await api(user.jar, "POST", "/sign-in/email", { email: user.email, password });
	assert(inRes.status === 200, `sign-in ${inRes.status} ${JSON.stringify(inRes.json)}`);
	const session = await api(user.jar, "GET", "/get-session");
	assert(session.json?.user?.email === user.email, "get-session did not return the user");
	user.id = session.json.user.id;
	return `${user.name}: sign-up 200, sign-in 200, session user ${user.id}`;
}
export async function checkoutFor(provider, product, extra = {}) {
	const res = await api(BUYER.jar, "POST", "/gcc-payments/checkout", {
		provider,
		additionalData: { product },
		...extra,
	});
	assert(res.status === 200, `checkout ${res.status} ${JSON.stringify(res.json)}`);
	assert(
		!("attempt" in res.json),
		`checkout response still carries attempt: ${JSON.stringify(redact(res.json))}`,
	);
	if (!extra.orderReferenceId)
		assert(
			res.json.outcome === "payable" && res.json.checkoutUrl,
			`new checkout is not payable: ${JSON.stringify(redact(res.json))}`,
		);
	return res.json;
}
export async function control(method, path, body) {
	const res = await fetch(`${LOCAL}/e2e${path}`, {
		method,
		...(body
			? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
			: {}),
	});
	const json = await res.json();
	assert(res.ok, `control ${path} ${res.status} ${JSON.stringify(json)}`);
	return json;
}
export const sweep = (body = { staleAfterMinutes: 0 }) => control("POST", "/reconcile-pending", body);
export const fault = (rule) => control("POST", "/fault", rule);
export const faultHits = () => control("GET", "/fault-hits");
export async function withFaults(rules, fn, after) {
	for (const rule of rules) await fault(rule);
	try {
		return await fn();
	} finally {
		const cleared = await control("DELETE", "/fault");
		if (after) await after(cleared);
	}
}
export const isInFlight = (res) => res.status === 409 && /may still be in flight/.test(String(res.json?.message ?? ""));
export async function retryInFlight(call, expired, seen) {
	for (;;) {
		const res = await call();
		seen(res);
		if (!isInFlight(res) || expired()) return res;
		await sleep(5000);
	}
}
export async function ownerCallWaiting(providerOrderId, body, provider, { label = "owner", maxMs = 180_000 } = {}) {
	const t0 = Date.now();
	let first;
	let tries = 0;
	const res = await retryInFlight(
		() => adminCallRaw("POST", `/orders/${providerOrderId}/resolve-refund-owner`, body),
		() => Date.now() - t0 > maxMs,
		(r) => {
			tries++;
			first ??= r;
		},
	);
	if (tries > 1)
		round19.inflight.push({ route: "resolve-refund-owner", label, provider, tries, waitedMs: Date.now() - t0, commandIdOn409: (first.json?.commandId ?? null) === body.commandId, endedWith: codeOf(res) });
	return res;
}
export async function waitOutGrace(providerOrderIds, marginMs = 4000) {
	const ids = Array.isArray(providerOrderIds) ? providerOrderIds : [providerOrderIds];
	const entries = ids.flatMap((id) => pendingOf(id));
	assert(entries.length > 0, "no pending command to wait for");
	const quietFrom = Math.max(...entries.map((entry) => entry.leaseUntil ?? entry.reservedAt));
	const waitMs = quietFrom + 60_000 + marginMs - Date.now();
	if (waitMs > 0) await sleep(waitMs);
	return Math.round(Math.max(waitMs, 0) / 1000);
}
export async function adminOrder(providerOrderId) {
	const res = await adminCall("GET", `/orders/${providerOrderId}`);
	assert(
		res.status === 200 && Array.isArray(res.json?.commands),
		`admin GET order → ${codeOf(res)} ${JSON.stringify(res.json).slice(0, 200)}`,
	);
	const miss = (k) => (round12.dtoMissing ??= new Set()).add(k);
	if (!Array.isArray(res.json.refundVerifications)) miss("refundVerifications");
	(round12.dtoReads ??= { n: 0 }).n++;
	if (!Array.isArray(res.json.captureDecisions)) miss("captureDecisions");
	for (const o of res.json.openRefunds ?? []) if (!("generation" in o)) miss("openRefunds[].generation");
	for (const c of Object.values(res.json.discrepancy?.captures ?? {}))
		for (const k of ["bookedMinor", "generation", "decidable", "refundFloorMinor"]) if (!(k in c)) miss(`discrepancy.captures[].${k}`);
	for (const c of Object.values(res.json.discrepancy?.captures ?? {})) {
		(round15.dtoCaptures ??= []).push({ ceilingMinor: c.ceilingMinor, refundFloorMinor: c.refundFloorMinor, decidable: c.decidable, rejectable: c.rejectable ?? null, shortfallMinor: c.shortfallMinor ?? null, releasableMinor: c.releasableMinor ?? null });
		if (!Number.isSafeInteger(c.ceilingMinor)) miss("discrepancy.captures[].ceilingMinor");
		if (c.decidable && Number.isSafeInteger(c.ceilingMinor) && c.decidable.toMinor > c.ceilingMinor) miss("discrepancy.captures[].decidable<=ceilingMinor");
		if (c.decidable === null) {
			if (c.rejectable) {
				if (!(c.rejectable.fromMinor === c.refundFloorMinor && c.rejectable.toMinor === c.refundFloorMinor)) miss("discrepancy.captures[].rejectable={floor,floor}");
			} else if (!Number.isSafeInteger(c.shortfallMinor) || !Number.isSafeInteger(c.releasableMinor)) miss("discrepancy.captures[].shortfallMinor+releasableMinor");
		} else if (c.rejectable !== undefined) miss("discrepancy.captures[].rejectable-with-decidable");
		const obs = c.observedMinor;
		(round16.dtoCaptures ??= []).push({ observedMinor: obs ?? null, awaitingProviderMinor: c.awaitingProviderMinor ?? null, releasableMinor: c.releasableMinor ?? null, shortfallMinor: c.shortfallMinor ?? null, rejectable: c.rejectable ?? null, decidable: c.decidable, refundFloorMinor: c.refundFloorMinor });
		if (!Array.isArray(obs) || obs.length === 0 || !obs.every((v, i) => Number.isSafeInteger(v) && (i === 0 || v > obs[i - 1]))) miss("discrepancy.captures[].observedMinor");
		if (c.awaitingProviderMinor !== undefined && (!Number.isSafeInteger(c.awaitingProviderMinor) || c.shortfallMinor === undefined)) miss("discrepancy.captures[].awaitingProviderMinor-with-shortfall");
		if (Number.isSafeInteger(c.shortfallMinor) && Number.isSafeInteger(c.releasableMinor) && c.releasableMinor + (c.awaitingProviderMinor ?? 0) < c.shortfallMinor) miss("discrepancy.captures[].releasable+awaiting>=shortfall");
	}
	const own = res.json.refundOwnership;
	(round17.dtoOwnership ??= { reads: 0, nonEmpty: 0, keys: [] }).reads++;
	if (!Array.isArray(own)) miss("refundOwnership");
	else if (own.length) {
		round17.dtoOwnership.nonEmpty++;
		for (const d of own) {
			round17.dtoOwnership.keys = [...new Set([...round17.dtoOwnership.keys, ...Object.keys(d)])].sort();
			if (typeof d.actor !== "string" || !d.actor) miss("refundOwnership[].actor");
			if (typeof d.decidedAt !== "string" && typeof d.decidedAt !== "number") miss("refundOwnership[].decidedAt");
			if (!Array.isArray(d.refundIds) || d.refundIds.length === 0) miss("refundOwnership[].refundIds");
			if (!(d.commandId === null || typeof d.commandId === "string")) miss("refundOwnership[].commandId");
			if (d.overruledKeys !== undefined && !Array.isArray(d.overruledKeys)) miss("refundOwnership[].overruledKeys");
			if (typeof d.reason !== "string" || !d.reason) miss("refundOwnership[].reason");
		}
	}
	if ((res.json.openRefunds ?? []).length) round13.dtoOpenRefundKeys = [...new Set([...(round13.dtoOpenRefundKeys ?? []), ...res.json.openRefunds.flatMap((o) => Object.keys(o))])];
	assert(
		Array.isArray(res.json.openRefunds) && "discrepancy" in res.json,
		`admin GET order lacks openRefunds/discrepancy: ${Object.keys(res.json).join(",")}`,
	);
	return res.json;
}
export const brieflyCommands = (commands) =>
	commands.map((c) => ({
		id: `${c.id.slice(0, 8)}…`,
		operation: c.operation,
		state: c.state,
		amountMinor: c.amountMinor,
		inFlight: c.inFlight,
	}));
export const codeOf = (res) => `${res.status} ${res.json?.code ?? ""}`.trim();
export const deliveries = () => control("GET", "/deliveries");
export async function releaseHeldWebhooks(match) {
	await control("DELETE", "/drop");
	const held = (await deliveries()).filter(
		(d) => d.dropped && Object.values(d.summary ?? {}).includes(match) && !d.released,
	);
	const out = [];
	for (const d of held) {
		const r = await control("POST", `/redeliver/${d.n}`);
		out.push(r.status);
		await sleep(600);
	}
	return out;
}
export async function adminCall(method, path, body) {
	if (!(method === "POST" && /\/resolve-(command|refund-owner)$/.test(path))) return adminCallRaw(method, path, body);
	const t0 = Date.now();
	let first;
	let tries = 0;
	const res = await retryInFlight(
		() => adminCallRaw(method, path, body),
		() => Date.now() - t0 > 240_000,
		(r) => {
			tries++;
			first ??= r;
		},
	);
	if (tries > 1) {
		const commandId = first.json?.commandId ?? null;
		round19.inflight.push({ route: path.endsWith("resolve-refund-owner") ? "resolve-refund-owner" : "resolve-command", outcome: body?.outcome ?? null, tries, waitedS: Math.round((Date.now() - t0) / 1000), commandIdOn409: body?.commandId ? commandId === body.commandId : commandId !== null, endedWith: codeOf(res), at: new Date(t0).toISOString() });
	}
	return res;
}
export async function adminCallRaw(method, path, body) {
	return api(ADMIN.jar, method, `/gcc-payments/admin${path}`, body);
}
export async function getNoFollow(url) {
	const res = await fetch(url, {
		redirect: "manual",
		headers: { "user-agent": "gccp-e2e-runner" },
	});
	await res.arrayBuffer().catch(() => {});
	return { status: res.status, location: res.headers.get("location") };
}
export function returnUrlParts(url) {
	const parsed = new URL(url);
	const match = /\/gcc-payments\/return\/([^/]+)\/([A-Za-z0-9_-]{22})(\/cancel)?$/.exec(
		parsed.pathname,
	);
	return match ? { provider: match[1], token: match[2], cancel: Boolean(match[3]) } : null;
}
export const expectDestination = (location, kind, ref) => {
	assert(location, "no Location header");
	const url = new URL(location);
	assert(url.origin === BASE, `Location origin ${url.origin} is not the tunnel ${BASE}`);
	assert(
		url.pathname === `/payment/${kind}`,
		`expected /payment/${kind}, got ${url.pathname}${url.search}`,
	);
	if (ref !== undefined)
		assert(
			url.searchParams.get("orderReferenceId") === ref,
			`orderReferenceId ${url.searchParams.get("orderReferenceId")} ≠ ${ref}`,
		);
};
