/**
 * Provider discovery for checkout pickers: what each configured provider accepts and can do, with
 * an optional availability check against one amount. Static configuration only: no provider call.
 */
import { createAuthEndpoint } from "better-auth/api";
import { z } from "zod";
import { PAYMENT_CURRENCIES, type PaymentCurrency, parseAmount } from "../core/money";
import type { PaymentProvider, ProviderCapabilities, ProviderDisplay } from "../core/provider";
import type { PublicSchema } from "../core/schema";
import type { PaymentMethod } from "../core/types";
import { moneySchema } from "./shared";

/** The capabilities a checkout picker or an operator screen needs. */
export type PaymentProviderOptionCapabilities = Pick<
	ProviderCapabilities,
	| "partialRefund"
	| "multipleRefunds"
	| "manualCapture"
	| "void"
	| "cancelPendingCheckout"
	| "enforcesAllowedMethods"
>;

/** Why a provider cannot take the amount the request asked about. */
export type PaymentProviderUnavailableReason = "currency_not_supported" | "amount_below_minimum";

export interface PaymentProviderOption<Id extends string = string> {
	id: Id;
	display: ProviderDisplay;
	supportedCurrencies: PaymentCurrency[];
	supportedMethods: PaymentMethod[];
	/** Smallest chargeable amount per currency, in minor units. Empty when the provider sets none. */
	minimumAmountMinor: Partial<Record<PaymentCurrency, number>>;
	capabilities: PaymentProviderOptionCapabilities;
	/** Always true without an amount in the query; otherwise whether this provider can take it. */
	available: boolean;
	reason?: PaymentProviderUnavailableReason;
}

export interface PaymentListProvidersResult<Id extends string = string> {
	providers: PaymentProviderOption<Id>[];
}

/** An amount to check availability against, as a decimal string in major units. */
export interface PaymentListProvidersQuery {
	amount?: string | undefined;
	currency?: PaymentCurrency | undefined;
}

const listProvidersQuerySchema: PublicSchema<
	PaymentListProvidersQuery | undefined,
	PaymentListProvidersQuery | undefined
> = z
	.object({ amount: z.string().optional(), currency: z.enum(PAYMENT_CURRENCIES).optional() })
	.superRefine((query, ctx) => {
		if (query.amount === undefined) return;
		if (query.currency === undefined) {
			ctx.addIssue({ code: "custom", path: ["currency"], message: "amount needs a currency" });
			return;
		}
		const parsed = moneySchema.safeParse({ amount: query.amount, currency: query.currency });
		if (!parsed.success)
			ctx.addIssue({ code: "custom", path: ["amount"], message: "amount is invalid" });
	})
	.optional();

export function providerOption(
	provider: PaymentProvider,
	query: PaymentListProvidersQuery = {},
): PaymentProviderOption {
	const { capabilities } = provider;
	const option: PaymentProviderOption = {
		id: provider.id,
		display: { ...provider.display },
		supportedCurrencies: [...provider.supportedCurrencies],
		supportedMethods: [...provider.supportedMethods],
		minimumAmountMinor: { ...provider.minimumAmountMinor },
		capabilities: {
			partialRefund: capabilities.partialRefund,
			multipleRefunds: capabilities.multipleRefunds,
			manualCapture: capabilities.manualCapture,
			void: capabilities.void,
			cancelPendingCheckout: capabilities.cancelPendingCheckout,
			enforcesAllowedMethods: capabilities.enforcesAllowedMethods,
		},
		available: true,
	};
	const { currency, amount } = query;
	if (currency === undefined) return option;
	if (!provider.supportedCurrencies.includes(currency))
		return { ...option, available: false, reason: "currency_not_supported" };
	const minimum = provider.minimumAmountMinor?.[currency];
	if (amount !== undefined && minimum !== undefined && parseAmount({ amount, currency }) < minimum)
		return { ...option, available: false, reason: "amount_below_minimum" };
	return option;
}

/**
 * `GET /gcc-payments/providers`: every configured provider, in configuration order. Public, like the
 * provider list a checkout page renders; it reveals no keys or account data.
 */
export function listProvidersEndpoint(providers: Record<string, PaymentProvider>) {
	return createAuthEndpoint(
		"/gcc-payments/providers",
		{ method: "GET", query: listProvidersQuerySchema },
		async (ctx) => {
			const query = ctx.query ?? {};
			const result: PaymentListProvidersResult = {
				providers: Object.values(providers).map((provider) => providerOption(provider, query)),
			};
			return ctx.json(result);
		},
	);
}
