type Nullish<T> = T | null | undefined;

/** Moyasar metadata is a flat string map, or `null` when none was set. */
export type MoyasarMetadata = Record<string, string>;

export interface MoyasarPaymentSource {
	type: string;
	company?: Nullish<string>;
	name?: Nullish<string>;
	number?: Nullish<string>;
	message?: Nullish<string>;
	response_code?: Nullish<string>;
	transaction_url?: Nullish<string>;
	token?: Nullish<string>;
	reference_number?: Nullish<string>;
	refund_reference?: Nullish<string>;
	void_reference?: Nullish<string>;
	capture_reference?: Nullish<string>;
}

export interface MoyasarPayment {
	id: string;
	status: string;
	/** Minor units, like every Moyasar amount. */
	amount: number;
	currency: string;
	refunded: number;
	captured: number;
	refunded_at?: Nullish<string>;
	captured_at?: Nullish<string>;
	voided_at?: Nullish<string>;
	invoice_id?: Nullish<string>;
	description?: Nullish<string>;
	created_at: string;
	updated_at?: Nullish<string>;
	metadata?: Nullish<MoyasarMetadata>;
	source?: Nullish<MoyasarPaymentSource>;
}

export interface MoyasarInvoice {
	id: string;
	status: string;
	amount: number;
	currency: string;
	description?: Nullish<string>;
	url: string;
	callback_url?: Nullish<string>;
	success_url?: Nullish<string>;
	back_url?: Nullish<string>;
	expired_at?: Nullish<string>;
	created_at: string;
	updated_at?: Nullish<string>;
	metadata?: Nullish<MoyasarMetadata>;
	/** Every payment attempt, newest first; absent on list items. */
	payments?: MoyasarPayment[] | undefined;
}

export interface MoyasarPaginationMeta {
	current_page: number;
	next_page: number | null;
	prev_page?: Nullish<number>;
	total_pages?: number | undefined;
	total_count?: number | undefined;
}

export interface MoyasarInvoiceList {
	invoices: MoyasarInvoice[];
	meta: MoyasarPaginationMeta;
}

export interface MoyasarPaymentList {
	payments: MoyasarPayment[];
	meta: MoyasarPaginationMeta;
}

export interface MoyasarWebhook {
	id: string;
	http_method: string;
	url: string;
	events: string[];
	verified?: boolean | undefined;
	verified_at?: Nullish<string>;
	created_at?: Nullish<string>;
}

export interface MoyasarWebhookList {
	webhooks: MoyasarWebhook[];
	meta?: MoyasarPaginationMeta | undefined;
}

export interface MoyasarCreateInvoiceRequest {
	/** Minor units, at least 100. */
	amount: number;
	currency: string;
	description: string;
	success_url?: string;
	back_url?: string;
	callback_url?: string;
	/** ISO 8601. */
	expired_at?: string;
	/** At most 30 keys of 1-40 characters, values of at most 500. */
	metadata?: MoyasarMetadata;
}

/** A capture or refund amount in minor units; omit it for the full amount. */
export interface MoyasarAmountRequest {
	amount?: number;
}

export interface MoyasarCreateWebhookRequest {
	http_method: "post" | "put" | "patch";
	url: string;
	shared_secret: string;
	/** Omit (or send `[]`) for a global webhook that receives every current and future event. */
	events?: string[];
}
