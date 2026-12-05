/**
 * A stateful Moyasar API built from the recorded fixtures, so the real adapter runs through the
 * engine. Invoices echo the create request's amount, metadata and URLs, as Moyasar does.
 */
import { moyasar } from "../../src/payments/providers/moyasar";
import {
	type AdapterInstanceOptions,
	type AdminAction,
	adapterInstance,
	type InstanceOptions,
} from "./_harness";
import {
	apiBody,
	BASE_URL,
	FIXTURE_WEBHOOK_SECRET,
	TEST_SECRET_KEY,
	webhookFixture,
} from "./providers/moyasar/helpers";

type Json = Record<string, unknown>;

interface InvoiceState {
	id: string;
	amount: number;
	currency: string;
	metadata: Record<string, string>;
	urls: Json;
	fixture: string;
	/** Applied to the rendered body, oldest first. */
	patches: Array<(invoice: Json) => void>;
}

const EXTRA_IDS = [
	"11111111-1111-4111-8111-111111111111",
	"22222222-2222-4222-8222-222222222222",
	"33333333-3333-4333-8333-333333333333",
];

export interface MoyasarApiOptions {
	/** The ID of the first created invoice; later ones get generated IDs. */
	firstId?: string;
}

export function moyasarApi(options: MoyasarApiOptions = {}) {
	const invoices = new Map<string, InvoiceState>();
	const ids = [options.firstId ?? "928b03f5-5574-48b1-8768-9c6f27f1b825", ...EXTRA_IDS];
	const requests: Array<{ method: string; path: string; body?: Json }> = [];
	function lastId(): string {
		const id = [...invoices.keys()].at(-1);
		if (!id) throw new Error("moyasar api has no invoices");
		return id;
	}
	function patch(fn: (invoice: Json) => void, id: string = lastId()): void {
		state(id).patches.push(fn);
	}
	const api = {
		invoices,
		requests,
		/** Fails the next create after the invoice exists (lost response) or before (refused). */
		createFailure: null as "lost" | "network" | null,
		/** Answers refund requests; the default refunds synchronously. */
		onRefund: null as null | ((paymentId: string, body: Json) => Response | Promise<Response>),
		readFailure: null as Error | null,
		show(fixture: string, id: string = lastId()): void {
			const invoice = state(id);
			invoice.fixture = fixture;
			invoice.patches = [];
		},
		patch,
		lastId,
		render,
		/** A recorded delivery, re-addressed to one of this API's invoices. */
		webhook(
			name: string,
			id: string = lastId(),
			edit?: (event: Json) => void,
		): { raw: string; headers: Record<string, string> } {
			const recorded = webhookFixture(name);
			const event = JSON.parse(recorded.rawBody) as Json;
			const data = event.data as Json;
			const invoice = invoices.get(id);
			if (String(event.type).startsWith("invoice_")) {
				data.id = id;
				if (invoice) {
					data.amount = invoice.amount;
					data.metadata = invoice.metadata;
				}
			} else if (data.invoice_id !== undefined) {
				data.invoice_id = id;
				// The delivery names the invoice's own payment, as a real one would.
				const payments = invoice ? ((render(id).payments as Json[] | undefined) ?? []) : [];
				const payment = payments.find((p) => p.status === data.status) ?? payments[0];
				if (payment) data.id = payment.id;
			}
			edit?.(event);
			return { raw: JSON.stringify(event), headers: { ...recorded.headers } };
		},
		provider: moyasar({
			secretKey: TEST_SECRET_KEY,
			webhookSecret: FIXTURE_WEBHOOK_SECRET,
			baseUrl: BASE_URL,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				const url = new URL(request.url);
				const text = request.method === "GET" ? "" : await request.text();
				const body = text ? (JSON.parse(text) as Json) : undefined;
				requests.push({ method: request.method, path: url.pathname, ...(body ? { body } : {}) });
				return route(request.method, url, body);
			},
		}),
	};

	function state(id: string): InvoiceState {
		const invoice = invoices.get(id);
		if (!invoice) throw new Error(`moyasar api has no invoice ${id}`);
		return invoice;
	}

	function render(id: string): Json {
		const invoice = state(id);
		const body = apiBody<Json>(invoice.fixture);
		const payments = (body.payments as Json[] | undefined) ?? [];
		if (payments.length > 0 && body.amount !== invoice.amount)
			throw new Error(
				`fixture ${invoice.fixture} is for ${body.amount}, not ${invoice.amount}: pick a matching fixture`,
			);
		Object.assign(body, {
			id,
			amount: invoice.amount,
			currency: invoice.currency,
			url: `https://checkout.moyasar.com/invoices/${id}?lang=en`,
			metadata: invoice.metadata,
			...invoice.urls,
		});
		for (const payment of payments) payment.invoice_id = id;
		for (const patch of invoice.patches) patch(body);
		return body;
	}

	function json(body: unknown, status = 200): Response {
		return new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	}

	function paymentOf(paymentId: string): { id: string; payment: Json } | null {
		for (const id of invoices.keys()) {
			const payment = ((render(id).payments as Json[]) ?? []).find((p) => p.id === paymentId);
			if (payment) return { id, payment };
		}
		return null;
	}

	async function route(method: string, url: URL, body: Json | undefined): Promise<Response> {
		const path = url.pathname;
		if (method === "POST" && path === "/v1/invoices") {
			if (api.createFailure === "network") {
				api.createFailure = null;
				throw new TypeError("fetch failed");
			}
			const id = ids[invoices.size];
			if (!id) throw new Error("moyasar api ran out of invoice IDs");
			invoices.set(id, {
				id,
				amount: Number(body?.amount),
				currency: String(body?.currency),
				metadata: (body?.metadata as Record<string, string>) ?? {},
				urls: {
					success_url: body?.success_url ?? null,
					back_url: body?.back_url ?? null,
					...(body?.expired_at ? { expired_at: body.expired_at } : {}),
				},
				fixture: "invoice-created",
				patches: [],
			});
			if (api.createFailure === "lost") {
				api.createFailure = null;
				throw new TypeError("fetch failed");
			}
			return json(render(id), 201);
		}
		if (method === "GET" && path === "/v1/invoices") {
			const filters = [...url.searchParams.entries()]
				.map(([key, value]) => [/^metadata\[(.+)\]$/.exec(key)?.[1], value] as const)
				.filter((entry): entry is readonly [string, string] => entry[0] !== undefined);
			const matches = [...invoices.keys()]
				.filter((id) => filters.every(([key, value]) => state(id).metadata[key] === value))
				.map((id) => {
					const { payments: _payments, ...listed } = render(id);
					return listed;
				});
			return json({
				invoices: matches,
				meta: {
					current_page: 1,
					next_page: null,
					prev_page: null,
					total_pages: 1,
					total_count: matches.length,
				},
			});
		}
		if (method === "POST" && /^\/v1\/webhooks\/[^/]+\/verify$/.test(path))
			return json(apiBody("webhook-verify-ok"));
		const invoiceMatch = /^\/v1\/invoices\/([^/]+)(\/cancel)?$/.exec(path);
		if (invoiceMatch) {
			if (api.readFailure) throw api.readFailure;
			const id = decodeURIComponent(invoiceMatch[1] ?? "");
			if (!invoices.has(id)) return json(apiBody("invoice-not-found"), 404);
			if (invoiceMatch[2] && method === "PUT") {
				const current = render(id);
				if (current.status !== "initiated")
					return json(
						apiBody(`invoice-cancel-${current.status === "paid" ? "paid" : "again"}-error`),
						400,
					);
				patch((invoice) => {
					invoice.status = "canceled";
				}, id);
			}
			return json(render(id));
		}
		const paymentMatch = /^\/v1\/payments\/([^/]+)(\/refund|\/void)?$/.exec(path);
		if (paymentMatch) {
			const paymentId = decodeURIComponent(paymentMatch[1] ?? "");
			const found = paymentOf(paymentId);
			if (!found) return json({ type: "record_not_found", message: "not found" }, 404);
			if (paymentMatch[2] === "/refund") {
				if (api.onRefund) return api.onRefund(paymentId, body ?? {});
				const amount = Number(body?.amount);
				refundPayment(found.id, paymentId, amount);
				return json(paymentOf(paymentId)?.payment);
			}
			if (paymentMatch[2] === "/void") {
				patch((invoice) => {
					invoice.status = "voided";
					const payment = (invoice.payments as Json[]).find((p) => p.id === paymentId);
					if (payment) {
						payment.status = "voided";
						payment.voided_at = new Date().toISOString();
					}
				}, found.id);
				return json(paymentOf(paymentId)?.payment);
			}
			return json(found.payment);
		}
		return json({ type: "invalid_request_error", message: `no route ${method} ${path}` }, 404);
	}

	function refundPayment(id: string, paymentId: string, amount: number) {
		patch((invoice) => {
			invoice.status = "refunded";
			const payment = (invoice.payments as Json[]).find((p) => p.id === paymentId);
			if (payment) {
				payment.status = "refunded";
				payment.refunded = amount;
				payment.refunded_at = new Date().toISOString();
			}
		}, id);
	}

	return Object.assign(api, {
		/** Records a refund on the provider without answering a request (dashboard or late landing). */
		refundOnProvider(amount: number, id: string = lastId()): void {
			const payment = ((render(id).payments as Json[]) ?? []).find((p) =>
				["paid", "captured"].includes(String(p.status)),
			);
			if (!payment) throw new Error("no paid payment to refund");
			refundPayment(id, String(payment.id), amount);
		},
		json,
	});
}

export type MoyasarApi = ReturnType<typeof moyasarApi>;

export interface MoyasarOrderOptions extends MoyasarApiOptions {
	/** Default 1000. */
	amountMinor?: number;
	/** Default "review". */
	ref?: string;
	/** The invoice fixture shown after checkout; default "invoice-paid". `null` shows none. */
	show?: string | null;
	/** Reconciles once the fixture is shown; default true. */
	reconcile?: boolean;
	customer?: AdapterInstanceOptions["customer"];
	instance?: Omit<InstanceOptions, "gateway" | "providers" | "fake">;
}

/** A Moyasar checkout through the plugin on `moyasarApi`, by default shown paid and reconciled. */
export async function moyasarOrder(options: MoyasarOrderOptions = {}) {
	const {
		amountMinor = 1000,
		ref = "review",
		show = "invoice-paid",
		reconcile = true,
		customer,
		instance,
		...apiOptions
	} = options;
	const api = moyasarApi(apiOptions);
	const t = await adapterInstance(api.provider, { amountMinor, customer, instance });
	const started = await t.startCheckout({ provider: "moyasar", orderReferenceId: ref });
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
