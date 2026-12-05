import type { BetterAuthPlugin } from "better-auth";
import { PAYMENT_ERROR_CODES } from "./core/errors";
import type { PaymentProvider } from "./core/provider";
import { assertProviderMap } from "./core/provider-map";
import type {
	PaymentPersistedOrder,
	PaymentPersistedOrderWithRemote,
	PaymentWebhookEvent,
} from "./core/types";
import type {
	PaymentEndpointRecord,
	PaymentEndpoints,
	PaymentEngine,
	PaymentOptions,
	PaymentSubPlugin,
} from "./plugin-types";
import { hasGuardedUpdates } from "./plugins/order-store";
import { listProvidersEndpoint } from "./plugins/providers";
import { reconcilePendingEndpoint } from "./plugins/sweeper";
import { gccPaymentsSchema } from "./schema";

export { PaymentProviders } from "./core/provider-map";

export const gccPayments = <
	Providers extends Record<string, PaymentProvider>,
	const Subs extends readonly PaymentSubPlugin[],
>(
	options: PaymentOptions<Providers, Subs>,
) => {
	const providerIds = Object.keys(options.providers);
	if (providerIds.length === 0)
		throw new Error("gcc-payments: at least one provider must be configured");
	assertProviderMap(options.providers);
	const engine: PaymentEngine = { callbacks: undefined };
	const composed: PaymentEndpointRecord = {};
	for (const sub of options.use) Object.assign(composed, sub(options.providers, options, engine));
	const endpoints = {
		...(composed as PaymentEndpoints<Subs>),
		gccPaymentsListProviders: listProvidersEndpoint(options.providers),
		gccPaymentsReconcilePending: reconcilePendingEndpoint({
			engine,
			providers: options.providers,
			options,
		}),
	};
	return {
		id: "gcc-payments",
		init(ctx) {
			if (!hasGuardedUpdates(ctx.adapter))
				throw new Error(
					"gcc-payments: this database adapter has no guarded `incrementOne` update. The payments engine needs Better Auth 1.6.23 or later.",
				);
			ctx.logger.info(`gcc-payments: configured providers: ${providerIds.join(", ")}`);
		},
		options,
		$Infer: {
			PaymentOrder: {} as PaymentPersistedOrder,
			PaymentOrderWithRemote: {} as PaymentPersistedOrderWithRemote,
			PaymentWebhookEvent: {} as PaymentWebhookEvent,
		},
		endpoints,
		schema: gccPaymentsSchema,
		$ERROR_CODES: PAYMENT_ERROR_CODES,
		rateLimit: [
			{ window: 60, max: 10, pathMatcher: (path: string) => path === "/gcc-payments/checkout" },
			{ window: 60, max: 60, pathMatcher: (path: string) => path === "/gcc-payments/providers" },
			{
				window: 60,
				max: 30,
				pathMatcher: (path: string) => path.startsWith("/gcc-payments/return/"),
			},
			{
				window: 60,
				max: 60,
				pathMatcher: (path: string) => path.startsWith("/gcc-payments/orders"),
			},
			{
				window: 60,
				max: 30,
				pathMatcher: (path: string) => path.startsWith("/gcc-payments/admin/"),
			},
			// Webhooks arrive from a handful of provider IPs and are authenticated; a per-IP limit
			// would only drop legitimate bursts, so this rule lifts Better Auth's default for them.
			{
				window: 60,
				max: Number.MAX_SAFE_INTEGER,
				pathMatcher: (path: string) => path.startsWith("/gcc-payments/webhooks/"),
			},
		],
	} satisfies BetterAuthPlugin;
};

export type GccPaymentsPlugin = ReturnType<typeof gccPayments>;
