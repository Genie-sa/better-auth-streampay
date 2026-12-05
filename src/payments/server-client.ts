/** Direct provider calls for scripts. It imports nothing from Better Auth, so it works without it. */
import { PaymentPluginError } from "./core/errors";
import type { PaymentProvider, ProviderContext, ProviderLogger } from "./core/provider";
import { assertProviderMap } from "./core/provider-map";
import type {
	OptionalProviderResult,
	PaymentCancelCheckoutResult,
	PaymentCaptureArgs,
	PaymentCaptureResult,
	PaymentCheckoutInput,
	PaymentCheckoutLookupFilter,
	PaymentCheckoutResult,
	PaymentOrderState,
	PaymentRefundArgs,
	PaymentRefundDetail,
	PaymentRefundLookup,
	PaymentRefundLookupRequest,
	PaymentRefundResult,
	PaymentVoidArgs,
	PaymentVoidResult,
} from "./core/types";

export {
	type CaptureConflict,
	identityRefusal,
	isIdentityRefusal,
	isPaymentPluginError,
	isPaymentProviderError,
	isProviderValidationError,
	isRefundNotFound,
	type ObservedCapture,
	type ObservedMoneyOperation,
	observedOrderOf,
	PAYMENT_ERROR_CODES,
	type PaymentErrorCode,
	PaymentPluginError,
	PaymentProviderError,
	ProviderValidationError,
	type ProviderValidationIssue,
	refundNotFound,
	type UnexplainedMoneyReport,
	withObservedOrder,
} from "./core/errors";
export {
	formatAmount,
	moneyParseMessage,
	type PaymentCurrency,
	PaymentMoneyParseError,
	type PaymentMoneyParseErrorCode,
	parseAmount,
} from "./core/money";
export type {
	PaymentProvider,
	PaymentWebhookTarget,
	ProviderCapabilities,
	ProviderContext,
	ProviderKnownRefund,
	ProviderLogger,
} from "./core/provider";
export { PaymentProviders } from "./core/provider-map";
export type {
	PaymentCancelCheckoutResult,
	PaymentCaptureArgs,
	PaymentCaptureResult,
	PaymentCheckoutInput,
	PaymentCheckoutLookupFilter,
	PaymentCheckoutResult,
	PaymentIncompleteKind,
	PaymentMoneyOperation,
	PaymentObservedOrder,
	PaymentOrderState,
	PaymentRefundArgs,
	PaymentRefundDetail,
	PaymentRefundLookup,
	PaymentRefundLookupRequest,
	PaymentRefundResult,
	PaymentVoidArgs,
	PaymentVoidResult,
} from "./core/types";

const DEFAULT_LOGGER: ProviderLogger = {
	info: () => undefined,
	warn: (msg) => console.warn(`[gcc-payments] ${msg}`),
	error: (msg) => console.error(`[gcc-payments] ${msg}`),
};

export interface CreatePaymentClientOptions<Providers extends Record<string, PaymentProvider>> {
	providers: Providers;
	logger?: ProviderLogger;
}

type ProviderId<P extends Record<string, PaymentProvider>> = keyof P & string;

export interface PaymentRequiredOperations {
	createCheckout: (input: PaymentCheckoutInput) => Promise<PaymentCheckoutResult>;
	fetchOrder: (providerOrderId: string) => Promise<PaymentOrderState>;
	refund: (providerOrderId: string, args: PaymentRefundArgs) => Promise<PaymentRefundResult>;
}

export interface PaymentOptionalOperations {
	voidPayment: (
		providerOrderId: string,
		args: PaymentVoidArgs,
	) => Promise<OptionalProviderResult<PaymentVoidResult>>;
	cancelCheckout: (
		providerOrderId: string,
	) => Promise<OptionalProviderResult<PaymentCancelCheckoutResult>>;
	capture: (providerOrderId: string, args: PaymentCaptureArgs) => Promise<PaymentCaptureResult>;
	fetchRefund: (providerOrderId: string, refundId: string) => Promise<PaymentRefundDetail>;
	findRefund: (
		providerOrderId: string,
		request: PaymentRefundLookupRequest,
	) => Promise<PaymentRefundLookup>;
	findCheckoutsByReference: (
		orderReferenceId: string,
		filter?: PaymentCheckoutLookupFilter,
	) => Promise<PaymentOrderState[]>;
}

type OptionalOperation = keyof PaymentOptionalOperations;

type ImplementedOperations<Provider extends PaymentProvider> = {
	[K in OptionalOperation]-?: K extends keyof Provider
		? undefined extends Provider[K]
			? never
			: K
		: never;
}[OptionalOperation];

type DeclaredResult<Provider extends PaymentProvider, K extends OptionalOperation> = Provider[K &
	keyof Provider] extends (...args: never[]) => infer Result
	? Result
	: ReturnType<PaymentOptionalOperations[K]>;

/** Keeps the provider's own result type, so Moyasar's void result is not widened. */
type DeclaredOperation<Provider extends PaymentProvider, K extends OptionalOperation> = (
	...args: Parameters<PaymentOptionalOperations[K]>
) => DeclaredResult<Provider, K>;

/** Direct calls to one provider, with no persistence, journal or reconciliation. */
export type PaymentProviderNamespace<Provider extends PaymentProvider = PaymentProvider> =
	PaymentRequiredOperations & {
		[K in ImplementedOperations<Provider>]: DeclaredOperation<Provider, K>;
	} & {
		[K in Exclude<
			OptionalOperation,
			ImplementedOperations<Provider>
		>]?: PaymentOptionalOperations[K];
	};

type AllOperations = PaymentRequiredOperations & PaymentOptionalOperations;

type GenericOperations<Providers extends Record<string, PaymentProvider>> = {
	[K in keyof AllOperations]: (
		providerId: ProviderId<Providers>,
		...args: Parameters<AllOperations[K]>
	) => ReturnType<AllOperations[K]>;
};

export type PaymentServerClient<Providers extends Record<string, PaymentProvider>> = {
	[Id in ProviderId<Providers>]: PaymentProviderNamespace<Providers[Id]>;
} & GenericOperations<Providers> & {
		provider: <Id extends ProviderId<Providers>>(id: Id) => PaymentProviderNamespace<Providers[Id]>;
	};

function namespaceFor(
	p: PaymentProvider,
	ctx: ProviderContext,
): PaymentRequiredOperations & Partial<PaymentOptionalOperations> {
	const optional: Partial<PaymentOptionalOperations> = {};
	const {
		voidPayment,
		cancelCheckout,
		capture,
		fetchRefund,
		findRefund,
		findCheckoutsByReference,
	} = p;
	if (voidPayment)
		optional.voidPayment = (providerOrderId, args) =>
			voidPayment.call(p, providerOrderId, args, ctx);
	if (cancelCheckout)
		optional.cancelCheckout = (providerOrderId) => cancelCheckout.call(p, providerOrderId, ctx);
	if (capture)
		optional.capture = (providerOrderId, args) => capture.call(p, providerOrderId, args, ctx);
	if (fetchRefund)
		optional.fetchRefund = (providerOrderId, refundId) =>
			fetchRefund.call(p, providerOrderId, refundId, ctx);
	if (findRefund)
		optional.findRefund = (providerOrderId, request) =>
			findRefund.call(p, providerOrderId, request, ctx);
	if (findCheckoutsByReference)
		optional.findCheckoutsByReference = (orderReferenceId, filter) =>
			findCheckoutsByReference.call(p, orderReferenceId, ctx, filter);
	return {
		createCheckout: (input) => p.createCheckout(input, ctx),
		fetchOrder: (providerOrderId) => p.fetchOrder(providerOrderId, ctx),
		refund: (providerOrderId, args) => p.refund(providerOrderId, args, ctx),
		...optional,
	};
}

const OPERATIONS = [
	"createCheckout",
	"fetchOrder",
	"refund",
	"voidPayment",
	"cancelCheckout",
	"capture",
	"fetchRefund",
	"findRefund",
	"findCheckoutsByReference",
] as const satisfies readonly (keyof AllOperations)[];

/** Builds direct provider calls from the same provider map the plugin takes. */
export function createPaymentClient<Providers extends Record<string, PaymentProvider>>(
	opts: CreatePaymentClientOptions<Providers>,
): PaymentServerClient<Providers>;
export function createPaymentClient(
	opts: CreatePaymentClientOptions<Record<string, PaymentProvider>>,
): Record<string, unknown> {
	const ctx: ProviderContext = { logger: opts.logger ?? DEFAULT_LOGGER };
	assertProviderMap(opts.providers, "createPaymentClient");
	const reserved = new Set<string>([...OPERATIONS, "provider"]);
	const namespaces: Record<string, ReturnType<typeof namespaceFor>> = {};
	for (const [id, provider] of Object.entries(opts.providers)) {
		if (reserved.has(id))
			throw new Error(`createPaymentClient: provider id \`${id}\` is reserved for the client API`);
		namespaces[id] = namespaceFor(provider, ctx);
	}
	const requireNamespace = (id: string) => {
		const namespace = Object.hasOwn(namespaces, id) ? namespaces[id] : undefined;
		if (!namespace)
			throw new PaymentPluginError(
				"PROVIDER_NOT_CONFIGURED",
				`createPaymentClient: provider \`${id}\` is not configured`,
			);
		return namespace;
	};
	const generic: Record<string, unknown> = { provider: requireNamespace };
	for (const operation of OPERATIONS)
		generic[operation] = (id: string, ...args: unknown[]) => {
			const method = requireNamespace(id)[operation] as
				| ((...a: unknown[]) => Promise<unknown>)
				| undefined;
			if (method) return method(...args);
			return Promise.reject(
				new PaymentPluginError(
					"OPERATION_NOT_SUPPORTED",
					`${id} does not support ${operation}`,
					undefined,
					{ rejected: true },
				),
			);
		};
	return { ...namespaces, ...generic };
}
