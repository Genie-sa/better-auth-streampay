import {
	errorMessage,
	identityRefusal,
	type PaymentErrorCode,
	PaymentPluginError,
	PaymentProviderError,
	withObservedOrder,
} from "../core/errors";
import { isRecord } from "../core/guards";
import type { PaymentObservedOrder } from "../core/types";
import {
	isCredentialFieldName,
	isUrlValued,
	scrubDiagnosticDeep,
	scrubDiagnosticText,
} from "./http";

type ProviderErrorInit = NonNullable<ConstructorParameters<typeof PaymentProviderError>[2]>;

/** How one provider's body copies differ from the shared credential and URL rules. */
export interface ScrubPolicy {
	/** Whether strings under `key` stay verbatim: routing reads them from stored copies. */
	routing(key: string, parentKey: string | undefined): boolean;
	/** The value stored in place of `child`, or undefined to scrub it as usual. */
	keep?(key: string, child: unknown, parentKey: string | undefined, inMetadata: boolean): unknown;
	/** Applied to every string value before it is kept or scrubbed. */
	text?(value: string): string;
	/** Lower-case field names dropped on top of the shared credential names. */
	secretKeys?: ReadonlySet<string>;
}

/** `url` and any `*_url` key hold bearer URLs; a pattern keeps new ones out by default. */
const URL_FIELD = /(^|_)url$/i;

/** A copy of a provider body without credentials, card data or bearer URLs. */
export function createScrubber(policy: ScrubPolicy): (value: unknown) => unknown {
	const isSecret = (key: string) =>
		policy.secretKeys?.has(key.toLowerCase()) === true || isCredentialFieldName(key);
	// A field-error map's keys name request fields, so a URL-named key stays.
	const fieldErrors = (errors: Record<string, unknown>): Record<string, unknown> => {
		const out: Record<string, unknown> = {};
		for (const [field, messages] of Object.entries(errors)) {
			if (isSecret(field)) continue;
			const kept = fieldMessages(messages);
			if (kept !== undefined) out[field] = kept;
		}
		return out;
	};
	const fieldMessages = (messages: unknown): unknown => {
		if (typeof messages === "string") {
			return isUrlValued(messages) ? undefined : scrubDiagnosticText(messages);
		}
		if (Array.isArray(messages)) {
			return messages.flatMap((message) => {
				const kept = fieldMessages(message);
				return kept === undefined ? [] : [kept];
			});
		}
		return isRecord(messages) ? fieldErrors(messages) : messages;
	};
	const walk: Walk = (value, parentKey, inMetadata, root, verbatim) => {
		if (typeof value === "string") {
			const text = policy.text ? policy.text(value) : value;
			return verbatim ? text : scrubDiagnosticText(text);
		}
		if (Array.isArray(value)) {
			return value.map((item) => walk(item, parentKey, inMetadata, false, verbatim));
		}
		if (!isRecord(value)) return value;
		const out: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(value)) {
			if (isSecret(key)) continue;
			if (root && key === "errors" && isRecord(child)) {
				out[key] = fieldErrors(child);
				continue;
			}
			if (URL_FIELD.test(key)) continue;
			const kept = policy.keep?.(key, child, parentKey, inMetadata);
			const nested = inMetadata || key === "metadata";
			const routing = policy.routing(key, parentKey);
			out[key] = kept !== undefined ? kept : walk(child, key, nested, false, routing);
		}
		return out;
	};
	return (value) => walk(value, undefined, false, true, false);
}

type Walk = (
	value: unknown,
	parentKey: string | undefined,
	inMetadata: boolean,
	root: boolean,
	verbatim: boolean,
) => unknown;

/** One provider's scrubbers and error factories; every message starts with `<id>: `. */
export function providerErrors(id: string, policy: ScrubPolicy) {
	const scrub = createScrubber(policy);
	const diagnostic = (value: unknown) => scrubDiagnosticDeep(scrub(value));
	const scrubbed = (message: string) => `${id}: ${scrubDiagnosticText(message)}`;
	return {
		/** The body copy for storage and logs, with routing fields verbatim. */
		scrub,
		/** The copy an exception carries: routing fields are scrubbed too. */
		diagnostic,
		/** Scrubs the message and carries `body` as `diagnostic`. */
		provider: (message: string, body?: unknown, cause?: unknown) =>
			new PaymentProviderError(id, scrubbed(message), { body: diagnostic(body), cause }),
		/** Keeps the message as written. */
		plain: (message: string, init?: ProviderErrorInit) =>
			new PaymentProviderError(id, `${id}: ${message}`, init),
		discrepancy: (message: string, init: ProviderErrorInit) =>
			new PaymentProviderError(id, scrubbed(message), {
				...init,
				body: diagnostic(init.body),
				discrepancy: true,
			}),
		identity: (message: string, body: unknown) =>
			identityRefusal(id, scrubbed(message), { body: diagnostic(body) }),
		rejected: (code: PaymentErrorCode, message: string, cause?: unknown) =>
			new PaymentPluginError(code, `${id}: ${message}`, cause, { rejected: true }),
		notConfigured: (message: string) =>
			new PaymentPluginError("PROVIDER_NOT_CONFIGURED", `${id}: ${message}`),
		observed: (error: unknown, order: PaymentObservedOrder | undefined) =>
			withObservedOrder(id, error, order),
		describe: (error: unknown) => scrubDiagnosticText(errorMessage(error)),
	};
}
