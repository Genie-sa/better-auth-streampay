import type {
	BetterAuthPlugin,
	GenericEndpointContext,
	UnionToIntersection,
	User,
} from "better-auth";
import type { PaymentProvider } from "./core/provider";
import type { PaymentCustomer } from "./core/types";
import type { PaymentCallbacks } from "./plugins/callbacks";
import type { WebhookPayloadContext } from "./plugins/webhooks";

export interface MapUserToCustomerContext {
	user: User;
	request: Request | undefined;
	endpointContext: GenericEndpointContext;
}

export type MapUserToCustomer = (
	ctx: MapUserToCustomerContext,
) => Promise<PaymentCustomer | undefined> | PaymentCustomer | undefined;

export interface PaymentOptions<
	out Providers extends Record<string, PaymentProvider> = Record<string, PaymentProvider>,
	out Subs extends readonly PaymentSubPlugin[] = readonly PaymentSubPlugin[],
> {
	providers: Providers;
	/**
	 * Builds the payer details sent to the provider. Defaults to the Better Auth user's name and
	 * email. Fields the browser sends in `customer` override the mapped ones.
	 */
	mapUserToCustomer?: MapUserToCustomer;
	/** Where providers send notifications. Defaults to `${baseURL}/gcc-payments/webhooks/:provider`. */
	notificationUrlBuilder?: (provider: string, baseURL: string) => string;
	use: Subs;
}

/**
 * State the sub-plugins share at runtime. `webhooks()` registers the merchant callbacks here, so
 * every path that reconciles an order (webhook, return redirect, order refresh, admin command,
 * sweeper) records and delivers the same callbacks.
 */
export interface PaymentEngine {
	callbacks: PaymentCallbacks | undefined;
	onPayload?: (ctx: WebhookPayloadContext) => Promise<void> | void;
}

export type PaymentEndpointRecord = NonNullable<BetterAuthPlugin["endpoints"]>;

export type PaymentSubPlugin<Endpoints extends PaymentEndpointRecord = PaymentEndpointRecord> = (
	providers: Record<string, PaymentProvider>,
	options: PaymentOptions,
	engine: PaymentEngine,
) => Endpoints;

export type PaymentEndpoints<Subs extends readonly PaymentSubPlugin[]> =
	UnionToIntersection<ReturnType<Subs[number]>> extends infer Record
		? Record extends PaymentEndpointRecord
			? Record
			: PaymentEndpointRecord
		: PaymentEndpointRecord;
