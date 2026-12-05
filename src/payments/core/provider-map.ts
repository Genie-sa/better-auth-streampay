import type { PaymentProvider } from "./provider";

/** Kept free of Better Auth so `./payments/server-client` works in scripts that do not install it. */
export type MatchingProviderIds<Providers extends Record<string, PaymentProvider>> = {
	[Id in keyof Providers]: Providers[Id] extends PaymentProvider<Id & string>
		? Providers[Id]
		: never;
};

export function assertProviderMap(
	providers: Record<string, PaymentProvider>,
	label = "gcc-payments",
): void {
	for (const [key, provider] of Object.entries(providers)) {
		if (provider.id !== key)
			throw new Error(
				`${label}: provider map key \`${key}\` must match provider.id \`${provider.id}\`. Use one configured provider instance per provider id.`,
			);
		const { capabilities } = provider;
		const missing = [
			capabilities.void && !provider.voidPayment ? "voidPayment" : null,
			capabilities.cancelPendingCheckout && !provider.cancelCheckout ? "cancelCheckout" : null,
			capabilities.manualCapture && !provider.capture ? "capture" : null,
		].filter((name): name is string => name !== null);
		if (missing.length > 0)
			throw new Error(
				`${label}: provider \`${key}\` declares capabilities without implementing ${missing.join(", ")}`,
			);
	}
}

/** Declares the provider map with each key checked against its provider's `id`. */
export function PaymentProviders<const Providers extends Record<string, PaymentProvider>>(
	providers: Providers & MatchingProviderIds<Providers>,
): Providers {
	return providers;
}
