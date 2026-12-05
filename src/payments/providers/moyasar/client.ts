import type { z } from "zod";
import type { ProviderFetch } from "../../core/provider";
import {
	DEFAULT_PROVIDER_TIMEOUT_MS,
	type ProviderBodySanitizer,
	type ProviderHttpMethod,
	requestProviderJson,
	type SleepFn,
} from "../http";
import { errors, scrubMoyasarRaw, scrubMoyasarVerificationBody } from "./adapter";
import {
	moyasarAmountRequestSchema,
	moyasarAvailableEventsSchema,
	moyasarCreatedInvoiceSchema,
	moyasarCreateInvoiceRequestSchema,
	moyasarCreateWebhookRequestSchema,
	moyasarInvoiceListSchema,
	moyasarInvoiceSchema,
	moyasarMessageSchema,
	moyasarPaymentListSchema,
	moyasarPaymentSchema,
	moyasarRefundRequestSchema,
	moyasarVerifyWebhookRequestSchema,
	moyasarWebhookListSchema,
	moyasarWebhookSchema,
} from "./schemas";
import type {
	MoyasarAmountRequest,
	MoyasarCreateInvoiceRequest,
	MoyasarCreateWebhookRequest,
	MoyasarInvoice,
	MoyasarInvoiceList,
	MoyasarPaginationMeta,
	MoyasarPayment,
	MoyasarPaymentList,
	MoyasarWebhook,
	MoyasarWebhookList,
} from "./types";

/** One host serves test and live; the key prefix (`sk_test_` / `sk_live_`) selects the mode. */
export const MOYASAR_DEFAULT_BASE_URL = "https://api.moyasar.com";

export interface MoyasarClientConfig {
	/** `sk_test_…` or `sk_live_…`. Live keys work only from IPs allow-listed in the dashboard. */
	secretKey: string;
	baseUrl?: string;
	fetch?: ProviderFetch;
	timeoutMs?: number;
	/** Test hook for the GET retry backoff. */
	sleep?: SleepFn;
}

export interface MoyasarListInvoicesQuery {
	page?: number;
	status?: string;
	/** Exact-match filters on invoice metadata, sent as `metadata[key]=value`. */
	metadata?: Record<string, string>;
	createdAfter?: string;
	createdBefore?: string;
}

export interface MoyasarListPaymentsQuery {
	page?: number;
	status?: string;
	metadata?: Record<string, string>;
}

/** Typed Moyasar API client. Mutations are never retried (no idempotency); GETs retry. */
export class MoyasarClient {
	readonly baseUrl: string;
	private readonly authorization: string;
	private readonly fetchImpl: ProviderFetch;
	private readonly timeoutMs: number | undefined;
	private readonly sleep: SleepFn | undefined;

	constructor(config: MoyasarClientConfig) {
		this.baseUrl = (config.baseUrl ?? MOYASAR_DEFAULT_BASE_URL).replace(/\/+$/, "");
		this.authorization = `Basic ${Buffer.from(`${config.secretKey}:`, "utf8").toString("base64")}`;
		this.fetchImpl = config.fetch ?? globalThis.fetch;
		this.timeoutMs = config.timeoutMs;
		this.sleep = config.sleep;
	}

	private request<
		TResponseSchema extends z.ZodTypeAny,
		TBodySchema extends z.ZodTypeAny | undefined = undefined,
	>(args: {
		method: ProviderHttpMethod;
		path: string;
		schema: TResponseSchema;
		label: string;
		body?: TBodySchema extends z.ZodTypeAny ? z.input<TBodySchema> : unknown;
		bodySchema?: TBodySchema;
		sanitizeBody?: ProviderBodySanitizer;
		timeoutMs?: number;
	}): Promise<z.infer<TResponseSchema>> {
		const timeoutMs =
			args.timeoutMs === undefined
				? this.timeoutMs
				: Math.min(args.timeoutMs, this.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS);
		return requestProviderJson({
			provider: "moyasar",
			providerName: "Moyasar",
			baseUrl: this.baseUrl,
			fetchImpl: this.fetchImpl,
			method: args.method,
			path: args.path,
			headers: {
				Authorization: this.authorization,
				Accept: "application/json",
				...(args.body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			...(args.body === undefined ? {} : { body: args.body }),
			...(args.bodySchema === undefined ? {} : { bodySchema: args.bodySchema }),
			schema: args.schema,
			label: args.label,
			sanitizeBody: args.sanitizeBody ?? scrubMoyasarRaw,
			...(timeoutMs === undefined ? {} : { timeoutMs }),
			...(this.sleep === undefined ? {} : { sleep: this.sleep }),
		});
	}

	/** `POST /v1/invoices`. Not idempotent: a retried create can produce a second invoice. */
	async createInvoice(body: MoyasarCreateInvoiceRequest): Promise<MoyasarInvoice> {
		return this.request({
			method: "POST",
			path: "/v1/invoices",
			body,
			bodySchema: moyasarCreateInvoiceRequestSchema,
			schema: moyasarCreatedInvoiceSchema,
			label: "createInvoice",
		});
	}

	/** `GET /v1/invoices/:id`, with every payment attempt in `payments[]` (newest first). */
	async getInvoice(invoiceId: string): Promise<MoyasarInvoice> {
		return this.request({
			method: "GET",
			path: `/v1/invoices/${resourceId(invoiceId)}`,
			schema: moyasarInvoiceSchema,
			label: "getInvoice",
		});
	}

	/** `GET /v1/invoices`. Pages hold 40 items, newest first. List items carry no `payments[]`. */
	async listInvoices(query: MoyasarListInvoicesQuery = {}): Promise<MoyasarInvoiceList> {
		const params = new URLSearchParams();
		if (query.page !== undefined) params.set("page", String(query.page));
		if (query.status !== undefined) params.set("status", query.status);
		if (query.createdAfter !== undefined) params.set("created[gt]", query.createdAfter);
		if (query.createdBefore !== undefined) params.set("created[lt]", query.createdBefore);
		for (const [key, value] of Object.entries(query.metadata ?? {})) {
			params.set(`metadata[${key}]`, value);
		}
		return this.request({
			method: "GET",
			path: withQuery("/v1/invoices", params),
			schema: moyasarInvoiceListSchema,
			label: "listInvoices",
		});
	}

	/** `PUT /v1/invoices/:id/cancel` (note: PUT). Refused once the invoice is paid or `on_hold`. */
	async cancelInvoice(invoiceId: string): Promise<MoyasarInvoice> {
		return this.request({
			method: "PUT",
			path: `/v1/invoices/${resourceId(invoiceId)}/cancel`,
			schema: moyasarInvoiceSchema,
			label: "cancelInvoice",
		});
	}

	async getPayment(paymentId: string): Promise<MoyasarPayment> {
		return this.request({
			method: "GET",
			path: `/v1/payments/${resourceId(paymentId)}`,
			schema: moyasarPaymentSchema,
			label: "getPayment",
		});
	}

	async listPayments(query: MoyasarListPaymentsQuery = {}): Promise<MoyasarPaymentList> {
		const params = new URLSearchParams();
		if (query.page !== undefined) params.set("page", String(query.page));
		if (query.status !== undefined) params.set("status", query.status);
		for (const [key, value] of Object.entries(query.metadata ?? {})) {
			params.set(`metadata[${key}]`, value);
		}
		return this.request({
			method: "GET",
			path: withQuery("/v1/payments", params),
			schema: moyasarPaymentListSchema,
			label: "listPayments",
		});
	}

	/** `POST /v1/payments/:id/refund`. One refund per payment; a second returns 400. */
	async refundPayment(paymentId: string, body: MoyasarAmountRequest = {}): Promise<MoyasarPayment> {
		return this.request({
			method: "POST",
			path: `/v1/payments/${resourceId(paymentId)}/refund`,
			body,
			bodySchema: moyasarRefundRequestSchema,
			schema: moyasarPaymentSchema,
			label: "refundPayment",
		});
	}

	/** `POST /v1/payments/:id/void`: `authorized`, or `paid`/`captured` before settlement. */
	async voidPayment(paymentId: string): Promise<MoyasarPayment> {
		return this.request({
			method: "POST",
			path: `/v1/payments/${resourceId(paymentId)}/void`,
			schema: moyasarPaymentSchema,
			label: "voidPayment",
		});
	}

	/** `POST /v1/payments/:id/capture` on an `authorized` payment. One capture per payment. */
	async capturePayment(
		paymentId: string,
		body: MoyasarAmountRequest = {},
	): Promise<MoyasarPayment> {
		return this.request({
			method: "POST",
			path: `/v1/payments/${resourceId(paymentId)}/capture`,
			body,
			bodySchema: moyasarAmountRequestSchema,
			schema: moyasarPaymentSchema,
			label: "capturePayment",
		});
	}

	/** `POST /v1/webhooks`. The response never echoes `shared_secret`; it starts unverified. */
	async createWebhook(body: MoyasarCreateWebhookRequest): Promise<MoyasarWebhook> {
		return this.request({
			method: "POST",
			path: "/v1/webhooks",
			body,
			bodySchema: moyasarCreateWebhookRequestSchema,
			schema: moyasarWebhookSchema,
			label: "createWebhook",
		});
	}

	async listWebhooks(page?: number): Promise<MoyasarWebhookList> {
		const params = new URLSearchParams();
		if (page !== undefined) params.set("page", String(page));
		return this.request({
			method: "GET",
			path: withQuery("/v1/webhooks", params),
			schema: moyasarWebhookListSchema,
			label: "listWebhooks",
		});
	}

	async getWebhook(
		webhookId: string,
		options: { timeoutMs?: number } = {},
	): Promise<MoyasarWebhook> {
		return this.request({
			method: "GET",
			path: `/v1/webhooks/${resourceId(webhookId)}`,
			schema: moyasarWebhookSchema,
			label: "getWebhook",
			...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
		});
	}

	async deleteWebhook(webhookId: string): Promise<void> {
		await this.request({
			method: "DELETE",
			path: `/v1/webhooks/${resourceId(webhookId)}`,
			// Documented as 200 with a message; an empty 204 body means the same.
			schema: moyasarMessageSchema.nullable(),
			label: "deleteWebhook",
		});
	}

	/** `POST /v1/webhooks/:id/verify`. A correct code may be posted twice. */
	async verifyWebhookEndpoint(webhookId: string, code: string): Promise<MoyasarWebhook> {
		return this.request({
			method: "POST",
			path: `/v1/webhooks/${resourceId(webhookId)}/verify`,
			body: { code },
			bodySchema: moyasarVerifyWebhookRequestSchema,
			schema: moyasarWebhookSchema,
			label: "verifyWebhook",
			sanitizeBody: scrubMoyasarVerificationBody,
		});
	}

	/** `POST /v1/webhooks/:id/resend_verification`, at most once a minute. */
	async resendWebhookVerification(webhookId: string): Promise<void> {
		await this.request({
			method: "POST",
			path: `/v1/webhooks/${resourceId(webhookId)}/resend_verification`,
			schema: moyasarMessageSchema.nullable(),
			label: "resendWebhookVerification",
		});
	}

	async listAvailableWebhookEvents(): Promise<string[]> {
		const response = await this.request({
			method: "GET",
			path: "/v1/webhooks/available_events",
			schema: moyasarAvailableEventsSchema,
			label: "listAvailableWebhookEvents",
		});
		return response.events;
	}
}

/** Refuses empty or dot-segment IDs, which would change the route. */
function resourceId(id: string): string {
	if (typeof id !== "string" || id.trim().length === 0 || id === "." || id === "..") {
		throw errors.rejected(
			"INVALID_RESOURCE_ID",
			"resource ID must be nonempty and cannot be a dot segment",
		);
	}
	return encodeURIComponent(id);
}

function withQuery(path: string, params: URLSearchParams): string {
	const query = params.toString();
	return query ? `${path}?${query}` : path;
}

/** The page after `page`, or why the listing cannot be read to its end. */
export function moyasarNextPage(
	page: number,
	meta: MoyasarPaginationMeta | undefined,
): { next: number | null } | { incomplete: string } {
	if (meta === undefined) return { next: null };
	if (meta.current_page !== page) {
		return { incomplete: `asked for page ${page}, got page ${meta.current_page}` };
	}
	const next = meta.next_page;
	if (next === null) {
		return meta.total_pages !== undefined && meta.total_pages > page
			? { incomplete: `page ${page} names no next page, but reports ${meta.total_pages} pages` }
			: { next: null };
	}
	return next === page + 1
		? { next }
		: { incomplete: `page ${page} names page ${next} as the next one` };
}
