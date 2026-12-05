import type { BetterAuthClientPlugin } from "better-auth";
import type { BetterFetchOption } from "better-auth/client";
import { PAYMENT_ERROR_CODES, type PaymentErrorCode } from "./core/errors";
import type { PaymentProvider } from "./core/provider";
import type { CanonicalStatus } from "./core/status";
import type {
	PaymentAdminOrder,
	PaymentAdminOrderWithRemote,
	PaymentAdminRemoteOrder,
	PaymentMoney,
	PaymentPersistedOrder,
	PaymentPersistedOrderWithRemote,
	PaymentWebhookEventKind,
} from "./core/types";
import type { gccPayments } from "./plugin";
import type {
	AdminAmendCaptureBodyInput,
	AdminAmendCaptureResponse,
	AdminCancelResponse,
	AdminRefundResponse,
	AdminResolveCaptureBodyInput,
	AdminResolveCaptureResponse,
	AdminResolveCommandBody,
	AdminResolveCommandResponse,
	AdminResolveDiscrepancyBody,
	AdminResolveDiscrepancyResponse,
	AdminResolveRefundBodyInput,
	AdminResolveRefundOwnerBody,
	AdminResolveRefundOwnerResponse,
	AdminResolveRefundResponse,
	AdminVerifyRefundsBody,
	AdminVerifyRefundsResponse,
	AdminVoidResponse,
} from "./plugins/admin";
import type { CaptureDecisionScope } from "./plugins/capture-command";
import type { CheckoutBodyInput, CheckoutResponse } from "./plugins/checkout";
import type { PaymentListProvidersQuery, PaymentListProvidersResult } from "./plugins/providers";
import type { RefundDecisionScope } from "./plugins/refund-command";
import type { StoredWebhookEvent, WebhookEventStatus } from "./plugins/webhook-events";

export { PAYMENT_ERROR_CODES, type PaymentErrorCode } from "./core/errors";
export { PAYMENT_CURRENCIES, type PaymentCurrency } from "./core/money";
export { CANONICAL_STATUSES, type CanonicalStatus } from "./core/status";
export {
	PAYMENT_METHODS,
	type PaymentAdminOrder,
	type PaymentAdminOrderWithRemote,
	type PaymentAdminRemoteOrder,
	type PaymentCustomer,
	type PaymentMethod,
	type PaymentMoney,
	type PaymentOrderCaptureDecision,
	type PaymentOrderCommand,
	type PaymentOrderDiscrepancy,
	type PaymentOrderDiscrepancyResolution,
	type PaymentOrderDisputedCapture,
	type PaymentOrderOpenRefund,
	type PaymentOrderRefundDecision,
	type PaymentOrderRefundOwnership,
	type PaymentOrderRefundVerification,
	type PaymentOrderRetainedMoney,
	type PaymentOrderRetainedRefund,
	type PaymentOrderUnexplainedMoney,
	type PaymentOrderUnexplainedPart,
	type PaymentOrderUnshownRefunds,
	type PaymentPersistedOrder,
	type PaymentPersistedOrderWithRemote,
	type PaymentRemoteOrder,
} from "./core/types";
export type {
	AdminAmendCaptureBodyInput,
	AdminAmendCaptureResponse,
	AdminCancelResponse,
	AdminRefundResponse,
	AdminResolveCaptureBodyInput,
	AdminResolveCaptureResponse,
	AdminResolveCommandBody,
	AdminResolveCommandResponse,
	AdminResolveDiscrepancyBody,
	AdminResolveDiscrepancyResponse,
	AdminResolveRefundBodyInput,
	AdminResolveRefundOwnerBody,
	AdminResolveRefundOwnerResponse,
	AdminResolveRefundResponse,
	AdminVerifyRefundsBody,
	AdminVerifyRefundsResponse,
	AdminVoidResponse,
} from "./plugins/admin";
export type { CaptureDecisionScope } from "./plugins/capture-command";
export type { CheckoutResponse, ClosedCheckoutStatus } from "./plugins/checkout";
export type {
	PaymentListProvidersQuery,
	PaymentListProvidersResult,
	PaymentProviderOption,
	PaymentProviderOptionCapabilities,
	PaymentProviderUnavailableReason,
} from "./plugins/providers";
export type { RefundDecisionScope } from "./plugins/refund-command";
export type { VerifiedRefundAnswer } from "./plugins/refund-verification";
export type { WebhookEventStatus } from "./plugins/webhook-events";

export type PaymentStartCheckoutBody<Provider extends string = string> = Omit<
	CheckoutBodyInput,
	"provider"
> & { provider: Provider };

/** The checkout answer. Branch on `outcome`: only `payable` carries a `checkoutUrl`. */
export type PaymentStartCheckoutResult<Provider extends string = string> = CheckoutResponse & {
	provider: Provider;
};

/** A webhook inbox row as the admin endpoint returns it, without payload, lease or delivery state. */
export type PaymentStoredWebhookEvent = Omit<
	StoredWebhookEvent,
	"payload" | "processingToken" | "deliveryState" | "processingUntil" | "processedAt"
> & {
	processingUntil: Date | null;
	processedAt: Date | null;
};

export interface PaymentListOrdersQuery<Provider extends string = string> {
	limit?: number;
	offset?: number;
	provider?: Provider;
	status?: CanonicalStatus;
}

export interface PaymentListOrdersResult<T = PaymentPersistedOrder> {
	orders: T[];
}

export interface PaymentAdminListOrdersQuery<Provider extends string = string>
	extends PaymentListOrdersQuery<Provider> {
	userId?: string;
	orderReferenceId?: string;
	providerPaymentId?: string;
}

export interface PaymentAdminListWebhookEventsQuery<Provider extends string = string> {
	status?: WebhookEventStatus;
	provider?: Provider;
	providerOrderId?: string;
	limit?: number;
	offset?: number;
}

export interface PaymentAdminRedeliverResult {
	redelivered: true;
	received: true;
	kind?: PaymentWebhookEventKind;
	ignored?: true;
}

export interface PaymentAdminRefundInput {
	totalAmount: PaymentMoney;
	merchantRefundId: string;
	reason?: string;
}

export interface PaymentAdminReconcileResult {
	synced: true;
	order: PaymentAdminOrder;
	remote: PaymentAdminRemoteOrder;
}

export interface PaymentClientError {
	code?: PaymentErrorCode | (string & {});
	message?: string;
	status: number;
	statusText: string;
	/** The unresolved money command a 409 names. Pass it to `admin.resolveCommand` once verified. */
	commandId?: string;
	/** What an operator decision must name, on `DECISION_STALE` and `CAPTURE_BELOW_REFUNDS`. */
	scope?: RefundDecisionScope | CaptureDecisionScope;
	/** On `PROVIDER_DISCREPANCY`: disputed refunds with the `generation` `resolveRefund` must name. */
	disputedRefunds?: Array<{ refundId: string; generation: string }>;
}

export type PaymentClientResponse<T> =
	| { data: T; error: null }
	| { data: null; error: PaymentClientError };

export type PaymentClientFetch = <T>(
	url: string,
	opts?: object,
) => Promise<PaymentClientResponse<T>>;

type CheckoutOptions = { redirect?: boolean; fetchOptions?: BetterFetchOption };
type RequestOptions = { fetchOptions?: BetterFetchOption };
type ReadOptions = { refresh?: boolean; fetchOptions?: BetterFetchOption };

export interface ProviderNamespacedClient<Provider extends string> {
	startCheckout: (
		data: Omit<PaymentStartCheckoutBody<Provider>, "provider">,
		options?: CheckoutOptions,
	) => Promise<PaymentClientResponse<PaymentStartCheckoutResult<Provider>>>;
}

/** Admin operations. Each order operation takes the order's `providerOrderId`. */
export interface PaymentAdminClient<ConfiguredProvider extends string = string> {
	listOrders: (
		query?: PaymentAdminListOrdersQuery<ConfiguredProvider>,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<PaymentListOrdersResult<PaymentAdminOrder>>>;
	/** The order a provider order belongs to. `refresh` re-reads the provider first. */
	getOrder: (
		providerOrderId: string,
		options?: ReadOptions,
	) => Promise<PaymentClientResponse<PaymentAdminOrderWithRemote>>;
	/** Any user's order by its `orderReferenceId`. `refresh` re-reads the provider first. */
	getOrderByReferenceId: (
		orderReferenceId: string,
		options?: ReadOptions,
	) => Promise<PaymentClientResponse<PaymentAdminOrderWithRemote>>;
	/** A lost provider reply answers 409 `REFUND_OUTCOME_UNKNOWN` with the `commandId`. */
	refund: (
		providerOrderId: string,
		data: PaymentAdminRefundInput,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminRefundResponse>>;
	void: (
		providerOrderId: string,
		data?: { reason?: string },
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminVoidResponse>>;
	cancel: (
		providerOrderId: string,
		data?: { reason?: string },
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminCancelResponse>>;
	reconcile: (
		providerOrderId: string,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<PaymentAdminReconcileResult>>;
	/** Resolves a stuck refund, void or cancel by `commandId`, once checked with the provider. */
	resolveCommand: (
		providerOrderId: string,
		data: AdminResolveCommandBody,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminResolveCommandResponse>>;
	/** Decides which refund command, if any, owns recorded native refunds. */
	resolveRefundOwner: (
		providerOrderId: string,
		data: AdminResolveRefundOwnerBody,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminResolveRefundOwnerResponse>>;
	/** Resolves a partial, disputed or omitted refund by `refundId`, naming its current `generation`. */
	resolveRefund: (
		providerOrderId: string,
		data: AdminResolveRefundBodyInput,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminResolveRefundResponse>>;
	/** Records the gross capture of a disputed capture after you checked it with the provider. */
	resolveCapture: (
		providerOrderId: string,
		data: AdminResolveCaptureBodyInput,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminResolveCaptureResponse>>;
	/** Amends your latest capture decision after checking the provider's final statement. */
	amendCapture: (
		providerOrderId: string,
		data: AdminAmendCaptureBodyInput,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminAmendCaptureResponse>>;
	/** Lifts a discrepancy block after you confirmed the real amounts with the provider. */
	resolveDiscrepancy: (
		providerOrderId: string,
		data: AdminResolveDiscrepancyBody,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminResolveDiscrepancyResponse>>;
	/** Books refunds the order read cannot reach (Tap reads at most 1,000 refunds of a charge). */
	verifyRefunds: (
		providerOrderId: string,
		data: AdminVerifyRefundsBody,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminVerifyRefundsResponse>>;
	listWebhookEvents: (
		query?: PaymentAdminListWebhookEventsQuery<ConfiguredProvider>,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<{ events: PaymentStoredWebhookEvent[] }>>;
	redeliverWebhookEvent: (
		id: string,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<PaymentAdminRedeliverResult>>;
}

export interface PaymentClientApi<ConfiguredProvider extends string> {
	/** Starts a server-priced checkout and, in a browser, follows the checkout URL. */
	startCheckout: (
		data: PaymentStartCheckoutBody<ConfiguredProvider>,
		options?: CheckoutOptions,
	) => Promise<PaymentClientResponse<PaymentStartCheckoutResult<ConfiguredProvider>>>;
	getOrder: (
		providerOrderId: string,
		options?: ReadOptions,
	) => Promise<PaymentClientResponse<PaymentPersistedOrderWithRemote>>;
	getOrderByReferenceId: (
		orderReferenceId: string,
		options?: ReadOptions,
	) => Promise<PaymentClientResponse<PaymentPersistedOrderWithRemote>>;
	listOrders: (
		query?: PaymentListOrdersQuery<ConfiguredProvider>,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<PaymentListOrdersResult<PaymentPersistedOrder>>>;
	/** Providers for a checkout picker. With `currency` and `amount`, whether each can take it. */
	listProviders: (
		query?: PaymentListProvidersQuery,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<PaymentListProvidersResult<ConfiguredProvider>>>;
	admin: PaymentAdminClient<ConfiguredProvider>;
	provider: <Id extends ConfiguredProvider>(id: Id) => ProviderNamespacedClient<Id>;
}

type BuiltInProviderId = "moyasar" | "tap";
type BuiltInShortcutIds<ConfiguredProvider extends string> = string extends ConfiguredProvider
	? BuiltInProviderId
	: Extract<ConfiguredProvider, BuiltInProviderId>;
type BuiltInProviderShortcuts<ConfiguredProvider extends string> = {
	[Id in BuiltInShortcutIds<ConfiguredProvider>]: ProviderNamespacedClient<Id>;
};

export type PaymentClientActions<ConfiguredProvider extends string> = {
	gccPayments: PaymentClientApi<ConfiguredProvider> & BuiltInProviderShortcuts<ConfiguredProvider>;
};

export type PaymentClientProviderInput = Record<string, PaymentProvider> | string;
export type PaymentClientProviderIds<Input extends PaymentClientProviderInput> =
	Input extends string ? Input : keyof Input & string;

/** Picked so Better Auth's path-derived actions do not collide with `gccPayments`. */
type InferredServerPlugin = Pick<
	ReturnType<typeof gccPayments>,
	"id" | "schema" | "$Infer" | "$ERROR_CODES"
>;

export type GccPaymentsClientPlugin<Providers extends PaymentClientProviderInput> = Omit<
	BetterAuthClientPlugin,
	"$InferServerPlugin" | "$ERROR_CODES"
> & {
	id: "gcc-payments-client";
	$InferServerPlugin: InferredServerPlugin;
	$ERROR_CODES: typeof PAYMENT_ERROR_CODES;
	getActions: (
		$fetch: PaymentClientFetch,
	) => PaymentClientActions<PaymentClientProviderIds<Providers>>;
};

function redirectIfBrowser(checkoutUrl: string | undefined, redirect: boolean | undefined): void {
	const shouldRedirect = redirect ?? typeof window !== "undefined";
	if (shouldRedirect && typeof window !== "undefined" && checkoutUrl) {
		window.location.href = checkoutUrl;
	}
}

function checkoutUrlOf(result: CheckoutResponse): string | undefined {
	return result.outcome === "payable" ? result.checkoutUrl : undefined;
}

function readQuery(options?: ReadOptions): { query?: { refresh: "true" } } {
	return options?.refresh ? { query: { refresh: "true" } } : {};
}

function makeProviderNamespace<Id extends string>(
	providerId: Id,
	$fetch: PaymentClientFetch,
): ProviderNamespacedClient<Id> {
	return {
		startCheckout: async (data, options) => {
			const res = await $fetch<PaymentStartCheckoutResult<Id>>("/gcc-payments/checkout", {
				method: "POST",
				body: { ...data, provider: providerId },
				...options?.fetchOptions,
			});
			if (res.data) redirectIfBrowser(checkoutUrlOf(res.data), options?.redirect);
			return res;
		},
	};
}

// better-fetch `params` encodes each path segment once; encoding here too would double-encode.
type Route = readonly [path: string, init: { params: Record<string, string> }];

function makeAdminClient($fetch: PaymentClientFetch): PaymentAdminClient {
	const order = (providerOrderId: string, operation?: string): Route => [
		`/gcc-payments/admin/orders/:providerOrderId${operation ? `/${operation}` : ""}`,
		{ params: { providerOrderId } },
	];
	const post = <T>([path, init]: Route, body?: object, options?: RequestOptions) =>
		$fetch<T>(path, {
			method: "POST",
			...init,
			...(body ? { body } : {}),
			...options?.fetchOptions,
		});
	return {
		listOrders: (query, options) =>
			$fetch("/gcc-payments/admin/orders", { method: "GET", query, ...options?.fetchOptions }),
		getOrder: (providerOrderId, options) => {
			const [path, init] = order(providerOrderId);
			return $fetch(path, {
				method: "GET",
				...init,
				...readQuery(options),
				...options?.fetchOptions,
			});
		},
		getOrderByReferenceId: (referenceId, options) =>
			$fetch("/gcc-payments/admin/orders/reference-id/:referenceId", {
				method: "GET",
				params: { referenceId },
				...readQuery(options),
				...options?.fetchOptions,
			}),
		refund: (providerOrderId, data, options) =>
			post(order(providerOrderId, "refund"), data, options),
		void: (providerOrderId, data, options) =>
			post(order(providerOrderId, "void"), data ?? {}, options),
		cancel: (providerOrderId, data, options) =>
			post(order(providerOrderId, "cancel"), data ?? {}, options),
		reconcile: (providerOrderId, options) =>
			post(order(providerOrderId, "reconcile"), undefined, options),
		resolveCommand: (providerOrderId, data, options) =>
			post(order(providerOrderId, "resolve-command"), data, options),
		resolveRefundOwner: (providerOrderId, data, options) =>
			post(order(providerOrderId, "resolve-refund-owner"), data, options),
		resolveRefund: (providerOrderId, data, options) =>
			post(order(providerOrderId, "resolve-refund"), data, options),
		resolveCapture: (providerOrderId, data, options) =>
			post(order(providerOrderId, "resolve-capture"), data, options),
		amendCapture: (providerOrderId, data, options) =>
			post(order(providerOrderId, "amend-capture"), data, options),
		resolveDiscrepancy: (providerOrderId, data, options) =>
			post(order(providerOrderId, "resolve-discrepancy"), data, options),
		verifyRefunds: (providerOrderId, data, options) =>
			post(order(providerOrderId, "verify-refunds"), data, options),
		listWebhookEvents: (query, options) =>
			$fetch("/gcc-payments/admin/webhook-events", {
				method: "GET",
				query,
				...options?.fetchOptions,
			}),
		redeliverWebhookEvent: (id, options) =>
			post(
				["/gcc-payments/admin/webhook-events/:id/redeliver", { params: { id } }],
				undefined,
				options,
			),
	};
}

export function gccPaymentsClient<
	Providers extends PaymentClientProviderInput = string,
>(): GccPaymentsClientPlugin<Providers>;
export function gccPaymentsClient() {
	return {
		id: "gcc-payments-client",
		$InferServerPlugin: {} as InferredServerPlugin,
		$ERROR_CODES: PAYMENT_ERROR_CODES,
		getActions: ($fetch: PaymentClientFetch) => {
			const actions = {
				startCheckout: async (data, options) => {
					const res = await $fetch<PaymentStartCheckoutResult>("/gcc-payments/checkout", {
						method: "POST",
						body: data,
						...options?.fetchOptions,
					});
					if (res.data) redirectIfBrowser(checkoutUrlOf(res.data), options?.redirect);
					return res;
				},
				getOrder: (providerOrderId, options) =>
					$fetch("/gcc-payments/orders/:providerOrderId", {
						method: "GET",
						params: { providerOrderId },
						...readQuery(options),
						...options?.fetchOptions,
					}),
				getOrderByReferenceId: (referenceId, options) =>
					$fetch("/gcc-payments/orders/reference-id/:referenceId", {
						method: "GET",
						params: { referenceId },
						...readQuery(options),
						...options?.fetchOptions,
					}),
				listOrders: (query, options) =>
					$fetch("/gcc-payments/orders", { method: "GET", query, ...options?.fetchOptions }),
				listProviders: (query, options) =>
					$fetch("/gcc-payments/providers", { method: "GET", query, ...options?.fetchOptions }),
				admin: makeAdminClient($fetch),
				provider: <Id extends string>(id: Id) => makeProviderNamespace(id, $fetch),
				moyasar: makeProviderNamespace("moyasar", $fetch),
				tap: makeProviderNamespace("tap", $fetch),
			} satisfies PaymentClientApi<string> & {
				moyasar: ProviderNamespacedClient<"moyasar">;
				tap: ProviderNamespacedClient<"tap">;
			};
			return { gccPayments: actions };
		},
	} satisfies BetterAuthClientPlugin;
}
