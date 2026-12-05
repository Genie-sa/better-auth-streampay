/**
 * A stateful Tap API built from the recorded fixtures, so the real adapter runs through the engine.
 * Charges keep the fixture's ID because the recorded webhooks are signed over it.
 */
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import {
	type AdapterInstanceOptions,
	type AdminAction,
	adapterInstance,
	type InstanceOptions,
} from "./_harness";
import { fixture, TAP_FIXTURE_SECRET_KEY, webhookFixture } from "./providers/tap/helpers";

type Json = Record<string, unknown>;

interface ChargeState {
	id: string;
	/** Stamps `transaction.created`, so expiry is relative to when the fake created the charge. */
	createdAt: number;
	fixture: string;
	echo: Json;
	patches: Array<(charge: Json) => void>;
}

export interface TapApiOptions {
	/** The fixture a create answers with, and the first charge's ID. */
	create?: string;
	/** The first charge's ID, when it should differ from the create fixture's. */
	firstId?: string;
	/** Applied to every new charge, from its create response on (e.g. a different amount). */
	createPatch?: (charge: Json) => void;
	/** The adapter's clock for the hosted page's expiry check. */
	now?: () => Date;
}

export function tapApi(options: TapApiOptions = {}) {
	const charges = new Map<string, ChargeState>();
	const refunds = new Map<string, Json>();
	const requests: Array<{ method: string; path: string; body?: Json }> = [];
	let refundSequence = 0;
	function lastId(): string {
		const id = [...charges.keys()].at(-1);
		if (!id) throw new Error("tap api has no charges");
		return id;
	}
	const api = {
		charges,
		refunds,
		requests,
		createFixture: options.create ?? "charge-initiated-sar",
		/** The next create records the charge, then loses the response. */
		createFailure: null as "lost" | null,
		/** Answers refund creates; the default records a REFUNDED refund. */
		onRefund: null as null | ((body: Json) => Response | Promise<Response>),
		readFailure: null as Error | null,
		/** Runs when a create request arrives, before the charge exists. */
		beforeCreate: null as null | (() => Promise<void>),
		show(name: string, id: string = lastId()): void {
			const charge = state(id);
			charge.fixture = name;
			charge.patches = options.createPatch ? [options.createPatch] : [];
		},
		patch(fn: (charge: Json) => void, id: string = lastId()): void {
			state(id).patches.push(fn);
		},
		lastId,
		render,
		/** Records a refund on the provider without a request from the engine (dashboard). */
		refundOnProvider(amount: number, reference: Json = {}, id: string = lastId()): Json {
			return record(id, amount, reference, "REFUNDED");
		},
		webhook(name: string): { raw: string; headers: Record<string, string> } {
			const recorded = webhookFixture(name);
			return { raw: recorded.rawBody, headers: { ...recorded.headers } };
		},
		json,
		provider: createTapProvider(
			{
				secretKey: TAP_FIXTURE_SECRET_KEY,
				fetch: async (input, init) => {
					const request = new Request(input, init);
					const url = new URL(request.url);
					const text = request.method === "GET" ? "" : await request.text();
					const body = text ? (JSON.parse(text) as Json) : undefined;
					requests.push({ method: request.method, path: url.pathname, ...(body ? { body } : {}) });
					return route(request.method, url.pathname, body);
				},
			},
			{ sleep: async () => {}, ...(options.now ? { now: options.now } : {}) },
		),
	};

	function state(id: string): ChargeState {
		const charge = charges.get(id);
		if (!charge) throw new Error(`tap api has no charge ${id}`);
		return charge;
	}

	function render(id: string): Json {
		const charge = state(id);
		const body = fixture<Json>(charge.fixture);
		body.id = id;
		if (body.transaction)
			body.transaction = { ...(body.transaction as Json), created: String(charge.createdAt) };
		body.reference = { ...(body.reference as Json), ...(charge.echo.reference as Json) };
		if (charge.echo.redirect)
			body.redirect = { ...(body.redirect as Json), ...(charge.echo.redirect as Json) };
		if (charge.echo.post) body.post = { ...(body.post as Json), ...(charge.echo.post as Json) };
		const own = [...refunds.values()].filter((refund) => refund.charge_id === id);
		if (own.length > 0) {
			const embedded = ((body.refunds as { refund?: Json[] } | undefined)?.refund ?? []).slice();
			for (const refund of own)
				embedded.push({
					id: refund.id,
					amount: refund.amount,
					currency: refund.currency,
					created: refund.created,
					date: refund.created,
					status: refund.status,
				});
			body.refunds = { refund: embedded };
		}
		for (const patch of charge.patches) patch(body);
		return body;
	}

	function record(chargeId: string, amount: number, reference: Json, status: string): Json {
		refundSequence += 1;
		const refund = fixture<Json>("refund-create-sar");
		Object.assign(refund, {
			id: refundSequence === 1 ? refund.id : `re_TS_ENGINE_${refundSequence}`,
			charge_id: chargeId,
			amount,
			status,
			created: String(1796240476670 + refundSequence),
			reference: {
				...(refund.reference as Json),
				merchant: undefined,
				idempotent: undefined,
				...reference,
			},
		});
		refunds.set(String(refund.id), refund);
		return refund;
	}

	function json(body: unknown, status = 200): Response {
		return new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	}

	async function route(method: string, path: string, body: Json | undefined): Promise<Response> {
		if (api.readFailure && method === "GET") throw api.readFailure;
		if (method === "POST" && path === "/v2/charges") {
			const hook = api.beforeCreate;
			api.beforeCreate = null;
			await hook?.();
			const replayed = [...charges.values()].find(
				(charge) =>
					(charge.echo.reference as Json | undefined)?.idempotent ===
					(body?.reference as Json)?.idempotent,
			);
			const id =
				replayed?.id ??
				(charges.size === 0
					? (options.firstId ?? String(fixture<Json>(api.createFixture).id))
					: `chg_TS_ENGINE_${charges.size + 1}`);
			if (!replayed)
				charges.set(id, {
					id,
					createdAt: Date.now(),
					fixture: api.createFixture,
					echo: { reference: body?.reference, redirect: body?.redirect, post: body?.post },
					patches: options.createPatch ? [options.createPatch] : [],
				});
			if (api.createFailure === "lost") {
				api.createFailure = null;
				throw new TypeError("fetch failed");
			}
			return json(render(id));
		}
		if (method === "POST" && path === "/v2/charges/list")
			return json({ charges: [...charges.keys()].reverse().map(render), has_more: false });
		const charge = /^\/v2\/charges\/([^/]+)$/.exec(path);
		if (method === "GET" && charge) {
			const id = decodeURIComponent(charge[1] ?? "");
			if (!charges.has(id)) return json(fixture("error-9997-not-found"), 404);
			return json(render(id));
		}
		if (method === "POST" && path === "/v2/refunds") {
			if (api.onRefund) return api.onRefund(body ?? {});
			const reference = (body?.reference as Json) ?? {};
			const existing = [...refunds.values()].find(
				(refund) => (refund.reference as Json).idempotent === reference.idempotent,
			);
			return json(
				existing ?? record(String(body?.charge_id), Number(body?.amount), reference, "REFUNDED"),
			);
		}
		if (method === "POST" && path === "/v2/refunds/list") {
			const wanted = (body?.charges as string[] | undefined) ?? [];
			const listed = [...refunds.values()].filter(
				(refund) => wanted.length === 0 || wanted.includes(String(refund.charge_id)),
			);
			return json({ refunds: listed.reverse(), has_more: false });
		}
		const refund = /^\/v2\/refunds\/([^/]+)$/.exec(path);
		if (method === "GET" && refund) {
			const found = refunds.get(decodeURIComponent(refund[1] ?? ""));
			return found ? json(found) : json(fixture("error-9997-not-found"), 404);
		}
		return json({ errors: [{ code: "9999", description: `no route ${method} ${path}` }] }, 404);
	}

	return api;
}

export type TapApi = ReturnType<typeof tapApi>;

export interface TapOrderOptions extends TapApiOptions {
	/** Default 1050. */
	amountMinor?: number;
	/** Default "review". */
	ref?: string;
	/** The charge fixture shown after checkout; default "charge-captured-sar". `null` shows none. */
	show?: string | null;
	/** Reconciles once the fixture is shown; default true. */
	reconcile?: boolean;
	customer?: AdapterInstanceOptions["customer"];
	instance?: Omit<InstanceOptions, "gateway" | "providers" | "fake">;
}

/** A Tap checkout through the plugin on `tapApi`, by default shown captured and reconciled. */
export async function tapOrder(options: TapOrderOptions = {}) {
	const {
		amountMinor = 1050,
		ref = "review",
		show = "charge-captured-sar",
		reconcile = true,
		customer,
		instance,
		...apiOptions
	} = options;
	const api = tapApi(apiOptions);
	const t = await adapterInstance(api.provider, { amountMinor, customer, instance });
	const started = await t.startCheckout({ provider: "tap", orderReferenceId: ref });
	if (started.status !== 200) throw new Error(`checkout failed: ${JSON.stringify(started.body)}`);
	const id = api.lastId();
	const admin = (action?: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body);
	if (show !== null) {
		api.show(show);
		const reconciled = reconcile ? await admin("reconcile") : undefined;
		if (reconciled && reconciled.status !== 200)
			throw new Error(`reconcile failed: ${reconciled.status}`);
	}
	return { api, t, id, admin };
}
