import { moyasar } from "../.dist-snapshot/payments/providers/moyasar/index.js";
import { tap } from "../.dist-snapshot/payments/providers/tap/index.js";
import { MOYASAR_API } from "./config.mjs";
import { assert, log, sleep } from "./runner.mjs";

// Strips provider IDs so a charge ID containing "1225" is not read as Tap's throttle code.
export const throttleText = (message) => String(message ?? "").replace(/\b(re|chg|auth)_[A-Za-z0-9]+/g, "<id>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>");
// The shared Tap sandbox rate-limits with 429 or HTTP 400 code 1225.
export async function tapRetry(fn, label = "tap read") {
	for (let attempt = 0; ; attempt++) {
		try {
			return await fn();
		} catch (error) {
			const limited =
				error?.rateLimited === true ||
				error?.status === 429 ||
				error?.providerCode === "1225" ||
				/Too many requests|limit exceeded/i.test(String(error?.message));
			if (!limited || attempt >= 4) throw error;
			log(`     (${label}: Tap rate limit, backing off ${8 * 2 ** attempt}s)`);
			await sleep(8000 * 2 ** attempt);
		}
	}
}
export const moyasarProvider = moyasar({
	secretKey: process.env.MOYASAR_SECRET_KEY,
	webhookSecret: process.env.MOYASAR_WEBHOOK_SECRET,
});
async function moyasarRetry(fn, label = "moyasar read") {
	for (let attempt = 0; ; attempt++) {
		try {
			return await fn();
		} catch (error) {
			const limited =
				error?.status === 429 ||
				error?.rateLimited === true ||
				/Too many requests/i.test(String(error?.message));
			if (!limited || attempt >= 4) throw error;
			log(`     (${label}: Moyasar rate limit, backing off ${5 * 2 ** attempt}s)`);
			await sleep(5000 * 2 ** attempt);
		}
	}
}
{
	const raw = moyasarProvider.client;
	moyasarProvider.client = new Proxy(raw, {
		get(target, prop) {
			const value = target[prop];
			return typeof value === "function"
				? (...a) => moyasarRetry(() => value.apply(target, a), `moyasar ${String(prop)}`)
				: value;
		},
	});
}
export const tapProvider = tap({ secretKey: process.env.TAP_SECRET_KEY, timeoutMs: 30_000 });
export const tapc = new Proxy(tapProvider.client, {
	get(target, prop) {
		const value = target[prop];
		return typeof value === "function"
			? (...a) => tapRetry(() => value.apply(target, a), `tap ${String(prop)}`)
			: value;
	},
});
export const TEST_CARD = {
	type: "creditcard",
	number: "4111111111111111",
	month: "12",
	year: "2030",
	cvc: "123",
	name: "Test Buyer",
};
// Moyasar's ACS emulator: plain form posts up to acs_return, whose Location (the callback_url) is returned unfollowed.
export async function complete3ds(transactionUrl, result) {
	const cookies = new Map();
	const send = async (url, form, follow = true) => {
		const res = await fetch(url, {
			method: form ? "POST" : "GET",
			headers: {
				...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
				...(cookies.size > 0
					? { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") }
					: {}),
			},
			...(form ? { body: new URLSearchParams(form).toString() } : {}),
			redirect: follow ? "follow" : "manual",
		});
		for (const cookie of res.headers.getSetCookie()) {
			const [pair] = cookie.split(";");
			const [key, ...rest] = (pair ?? "").split("=");
			if (key) cookies.set(key.trim(), rest.join("="));
		}
		return {
			text: await res.text(),
			status: res.status,
			location: res.headers.get("location"),
			url: res.url,
		};
	};
	const action = (html) => {
		const match = /<form[^>]*action="([^"]+)"/i.exec(html);
		if (!match?.[1]) throw new Error(`3DS emulator page has no form: ${html.slice(0, 200)}`);
		return new URL(match[1].replace(/&amp;/g, "&"), MOYASAR_API).toString();
	};
	const prepare = await send(transactionUrl);
	const challenge = await send(action(prepare.text), {
		color_depth: "24",
		js_enabled: "true",
		language: "en-US",
		screen_height: "900",
		screen_width: "1440",
		time_zone: "0",
	});
	const creq = /name="creq" value="([^"]+)"/.exec(challenge.text)?.[1];
	if (!creq) throw new Error("3DS emulator did not return a creq");
	const emulator = await send(action(challenge.text), { creq });
	const done = await send(action(emulator.text), { auth_result: result });
	let final = await send(action(done.text), {}, false);
	let hops = 0;
	while (
		final.location &&
		hops < 5 &&
		new URL(final.location, MOYASAR_API).origin === MOYASAR_API
	) {
		final = await send(new URL(final.location, MOYASAR_API).toString(), undefined, false);
		hops += 1;
	}
	if (!final.location) {
		// Some flows return an auto-submitting page instead of a 302.
		const meta =
			/url=([^"'>]+)/i.exec(final.text)?.[1] ??
			/window\.location(?:\.href)?\s*=\s*["']([^"']+)/.exec(final.text)?.[1];
		if (meta) return meta.replace(/&amp;/g, "&");
		throw new Error(
			`3DS did not end in a redirect (HTTP ${final.status}): ${final.text.slice(0, 200)}`,
		);
	}
	return new URL(final.location, MOYASAR_API).toString();
}
export async function moyasarInvoice(invoiceId) {
	return moyasarProvider.client.getInvoice(invoiceId);
}
export async function payInvoice(invoiceId, amountMinor, callbackUrl, result) {
	let res;
	for (let attempt = 0; attempt < 5; attempt++) {
		res = await fetch(`${MOYASAR_API}/v1/payments`, {
			method: "POST",
			headers: {
				Authorization: `Basic ${Buffer.from(`${process.env.MOYASAR_PUBLISHABLE_KEY}:`).toString("base64")}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				amount: amountMinor,
				currency: "SAR",
				description: "gcc-payments e2e",
				invoice_id: invoiceId,
				callback_url: callbackUrl,
				source: TEST_CARD,
			}),
		});
		if (res.status !== 429) break;
		log(`     (payInvoice: Moyasar rate limit, backing off ${5 * 2 ** attempt}s)`);
		await sleep(5000 * 2 ** attempt);
	}
	const payment = await res.json();
	assert(
		res.status === 201 || res.status === 200,
		`create payment HTTP ${res.status}: ${JSON.stringify(payment).slice(0, 300)}`,
	);
	const transactionUrl = payment.source?.transaction_url;
	assert(transactionUrl, `payment did not start 3DS (status ${payment.status})`);
	const redirect = await complete3ds(transactionUrl, result);
	return { paymentId: payment.id, redirect };
}
