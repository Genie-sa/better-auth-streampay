/**
 * Public shapes of the Tap Payments v2 objects and requests the adapter uses.
 *
 * Declared as plain interfaces, not inferred from the zod schemas, so the published declarations
 * compile against zod 3 and 4 alike. The client's method signatures tie each interface to its
 * schema at build time. Response objects keep an index signature because Tap adds fields often.
 */

/** Tap sends amounts as JSON numbers in major units; numeric strings are accepted defensively. */
export type TapAmount = number | string;
/** Millisecond timestamps arrive as strings (`transaction.created`, refund `created`) or numbers. */
export type TapTimestamp = number | string;
export type TapCode = number | string;

type Nullish<T> = T | null | undefined;

export interface TapResponseCode {
	code?: Nullish<TapCode>;
	message?: Nullish<string>;
	[key: string]: unknown;
}

export interface TapReference {
	order?: Nullish<string>;
	transaction?: Nullish<string>;
	idempotent?: Nullish<string>;
	merchant?: Nullish<string>;
	gateway?: Nullish<TapCode>;
	payment?: Nullish<TapCode>;
	track?: Nullish<string>;
	[key: string]: unknown;
}

export interface TapSource {
	id?: Nullish<string>;
	object?: Nullish<string>;
	type?: Nullish<string>;
	payment_type?: Nullish<string>;
	payment_method?: Nullish<string>;
	channel?: Nullish<string>;
	[key: string]: unknown;
}

export interface TapCard {
	brand?: Nullish<string>;
	scheme?: Nullish<string>;
	last_four?: Nullish<string>;
	first_six?: Nullish<string>;
	[key: string]: unknown;
}

export interface TapTransaction {
	created?: Nullish<TapTimestamp>;
	url?: Nullish<string>;
	expiry?: Nullish<{ period?: Nullish<number>; type?: Nullish<string>; [key: string]: unknown }>;
	[key: string]: unknown;
}

/** One entry of `charge.refunds.refund[]`. It carries no merchant reference. */
export interface TapEmbeddedRefund {
	id: string;
	amount: TapAmount;
	currency?: Nullish<string>;
	status: string;
	created?: Nullish<TapTimestamp>;
	[key: string]: unknown;
}

interface TapUrlHolder {
	url?: Nullish<string>;
	[key: string]: unknown;
}

/** A charge (`chg_…`) or an authorization (`auth_…`): both share one shape. */
export interface TapCharge {
	id: string;
	object?: Nullish<string>;
	live_mode?: Nullish<boolean>;
	status: string;
	amount: TapAmount;
	currency: string;
	description?: Nullish<string>;
	metadata?: Nullish<Record<string, unknown>>;
	transaction?: Nullish<TapTransaction>;
	reference?: Nullish<TapReference>;
	response?: Nullish<TapResponseCode>;
	source?: Nullish<TapSource>;
	card?: Nullish<TapCard>;
	customer?: Nullish<{ id?: Nullish<string>; [key: string]: unknown }>;
	redirect?: Nullish<TapUrlHolder>;
	post?: Nullish<TapUrlHolder>;
	refunds?: Nullish<{ refund?: Nullish<TapEmbeddedRefund[]>; [key: string]: unknown }>;
	[key: string]: unknown;
}

export type TapAuthorize = TapCharge;

export interface TapRefund {
	id: string;
	object?: Nullish<string>;
	live_mode?: Nullish<boolean>;
	charge_id: string;
	amount: TapAmount;
	currency: string;
	status: string;
	created?: Nullish<TapTimestamp>;
	reason?: Nullish<string>;
	reference?: Nullish<TapReference>;
	response?: Nullish<TapResponseCode>;
	metadata?: Nullish<Record<string, unknown>>;
	[key: string]: unknown;
}

export interface TapListEnvelope {
	object?: Nullish<string>;
	live_mode?: Nullish<boolean>;
	count?: Nullish<number>;
	total_count?: Nullish<number>;
	has_more?: Nullish<boolean>;
	[key: string]: unknown;
}

export interface TapChargeList extends TapListEnvelope {
	charges: TapCharge[];
}

export interface TapRefundList extends TapListEnvelope {
	refunds: TapRefund[];
}

export interface TapAuthorizeList extends TapListEnvelope {
	authorizes: TapCharge[];
}

// Requests --------------------------------------------------------------------------------------

export interface TapPhone {
	country_code: string;
	number: string;
}

/** An existing Tap customer, or an inline one: a first name plus an email or a phone. */
export type TapCustomerRequest =
	| { id: string }
	| {
			first_name: string;
			middle_name?: string;
			last_name?: string;
			email?: string;
			phone?: TapPhone;
	  };

export interface TapUrl {
	url: string;
}

export interface TapCreateChargeRequest {
	amount: number;
	currency: string;
	customer: TapCustomerRequest;
	source: { id: string };
	redirect: TapUrl;
	post?: TapUrl;
	reference?: { order?: string; transaction?: string; idempotent?: string };
	description?: string;
	statement_descriptor?: string;
	metadata?: Record<string, string>;
	threeDSecure?: boolean;
	customer_initiated?: boolean;
	save_card?: boolean;
	merchant?: { id: string };
	transaction?: { expiry: { period: number; type: "MINUTE" } };
}

/** Same body as a charge, plus an optional automatic void or capture after `time` hours. */
export interface TapCreateAuthorizeRequest extends TapCreateChargeRequest {
	auto?: { type: "VOID" | "CAPTURE" | "AUTO"; time: number };
}

/**
 * A capture body: a charge whose `source.id` is the `auth_…` ID, which `TapClient.captureAuthorize`
 * sets. Tap answers it immediately, with no hosted page, so `redirect` is optional.
 */
export interface TapCaptureChargeRequest
	extends Omit<TapCreateChargeRequest, "source" | "redirect"> {
	redirect?: TapUrl;
}

export interface TapCreateRefundRequest {
	charge_id: string;
	amount: number;
	currency: string;
	/** Mandatory on Tap: missing → 1156, 250+ characters → 1157. */
	reason: string;
	description?: string;
	reference?: { merchant?: string; idempotent?: string };
	metadata?: Record<string, string>;
	post?: TapUrl;
}

export interface TapListRequest {
	/** Unix milliseconds, at most 31 days apart (Tap error 1174). */
	period?: { date: { from: number; to: number } };
	limit?: number;
	starting_after?: string;
	[key: string]: unknown;
}

/** Server-resolved Tap options a merchant may pass through `PaymentCheckoutInput.providerData`. */
export interface TapCheckoutData {
	/** Shown on the payer's statement; Tap refuses 60+ characters (1120). */
	statementDescriptor?: string | undefined;
}
