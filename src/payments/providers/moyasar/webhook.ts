import { createHash, timingSafeEqual } from "node:crypto";
import { PaymentPluginError, PaymentProviderError } from "../../core/errors";
import { isRecord } from "../../core/guards";
import { parseJsonObject } from "../../core/json";
import type {
	ProviderFetch,
	ProviderLogger,
	WebhookHandshakeResult,
	WebhookRequest,
} from "../../core/provider";
import { scrubDiagnosticText } from "../http";
import { moyasarWebhookProjection } from "./adapter";
import { MoyasarClient, moyasarNextPage } from "./client";
import { moyasarWebhookEnvelopeSchema, moyasarWebhookVerificationDataSchema } from "./schemas";
import type { MoyasarWebhook } from "./types";

/** Header Moyasar sets to the webhook's shared secret on every delivery (sandbox-verified). */
export const MOYASAR_SECRET_HEADER = "x-event-secret";
/** Header carrying the event ID, equal to the body `id`. Retries reuse it. */
export const MOYASAR_EVENT_ID_HEADER = "x-event-id";
export const MOYASAR_WEBHOOK_VERIFICATION_EVENT = "webhook_verification";

/** The events the payments engine consumes. All appear in `GET /v1/webhooks/available_events`. */
export const MOYASAR_ORDER_WEBHOOK_EVENTS = [
	"payment_paid",
	"payment_failed",
	"payment_authorized",
	"payment_captured",
	"payment_refunded",
	"payment_voided",
	"payment_abandoned",
	"payment_canceled",
	"payment_expired",
	"invoice_canceled",
	"invoice_expired",
] as const;

/**
 * Constant-time string comparison. Both sides are hashed first, so the comparison never throws on
 * a length mismatch and its timing does not depend on where the inputs differ; the byte lengths
 * are compared as well so distinct inputs can never pass on a hash collision.
 */
export function moyasarSecretsEqual(received: string, expected: string): boolean {
	const a = Buffer.from(received, "utf8");
	const b = Buffer.from(expected, "utf8");
	const digestsEqual = timingSafeEqual(
		createHash("sha256").update(a).digest(),
		createHash("sha256").update(b).digest(),
	);
	return digestsEqual && a.length === b.length;
}

export interface MoyasarWebhookVerifyConfig {
	/** The `shared_secret` the webhook was registered with. */
	secret: string;
	/**
	 * `false` for an `sk_test_` key and `true` for `sk_live_`. A delivery whose `live` flag disagrees
	 * is rejected, so a test webhook can never move a live order (or the reverse).
	 */
	live?: boolean;
}

export interface MoyasarHandshakeCode {
	webhookId: string;
	code: string;
}

export type MoyasarWebhookVerification =
	| {
			ok: true;
			/** The minimal projection (`moyasarWebhookProjection`): safe to persist. */
			payload: Record<string, unknown>;
			deliveryId: string;
			eventType: string;
			/** Present only for `webhook_verification` deliveries. Never persist it. */
			handshake?: MoyasarHandshakeCode;
	  }
	| { ok: false; reason: string };

/**
 * Authenticates a Moyasar account-webhook delivery.
 *
 * Moyasar signs nothing: the shared secret arrives in the `X-Event-Secret` header and again as
 * `secret_token` in the body. At least one must be present, and every one present must match, in
 * constant time. There is no timestamp, so the secret is a static bearer token: the engine treats
 * a verified delivery as a trigger and re-fetches the invoice with the secret key.
 */
export function verifyMoyasarWebhook(
	req: Pick<WebhookRequest, "headers" | "rawBody">,
	config: MoyasarWebhookVerifyConfig,
): MoyasarWebhookVerification {
	if (config.secret.length === 0) return { ok: false, reason: "webhook secret is not configured" };
	const parsed = parseJsonObject(req.rawBody);
	if (!parsed.ok) return parsed;
	const body = parsed.data;
	const headerSecret = req.headers.get(MOYASAR_SECRET_HEADER);
	const bodySecret = body.secret_token;
	if (bodySecret !== undefined && bodySecret !== null && typeof bodySecret !== "string") {
		return { ok: false, reason: "webhook secret_token is not a string" };
	}
	const presented = [headerSecret, bodySecret].filter(
		(value): value is string => typeof value === "string",
	);
	if (presented.length === 0) return { ok: false, reason: "missing webhook secret" };
	// Evaluate every comparison before deciding, so the outcome's timing does not reveal which failed.
	const matches = presented.map((value) => moyasarSecretsEqual(value, config.secret));
	if (matches.includes(false)) return { ok: false, reason: "webhook secret mismatch" };

	const envelope = moyasarWebhookEnvelopeSchema.safeParse(body);
	if (!envelope.success) return { ok: false, reason: "webhook body is not a Moyasar event" };
	const { id: deliveryId, type: eventType, live } = envelope.data;
	const headerEventId = req.headers.get(MOYASAR_EVENT_ID_HEADER);
	if (headerEventId !== null && headerEventId !== deliveryId) {
		return { ok: false, reason: "X-Event-Id does not match the event id" };
	}
	const isHandshake = eventType === MOYASAR_WEBHOOK_VERIFICATION_EVENT;
	// The verification event carries no `live` flag (sandbox-verified); every other event does.
	if (live === undefined && !isHandshake) {
		return { ok: false, reason: "webhook event has no live flag" };
	}
	if (live !== undefined && config.live !== undefined && live !== config.live) {
		return {
			ok: false,
			reason: `webhook live flag (${live}) does not match the ${config.live ? "live" : "test"} key`,
		};
	}
	let handshake: MoyasarHandshakeCode | undefined;
	if (isHandshake) {
		const data = moyasarWebhookVerificationDataSchema.safeParse(envelope.data.data);
		if (!data.success) return { ok: false, reason: "malformed webhook_verification event" };
		handshake = { webhookId: data.data.webhook_id, code: data.data.verification_code };
	}
	return {
		ok: true,
		// The minimal projection (round 16, adapter important 1): what routing and the mapping read,
		// never the payer's identity. It is what the plugin persists and hands to `onPayload`.
		payload: moyasarWebhookProjection(body),
		deliveryId,
		eventType,
		...(handshake ? { handshake } : {}),
	};
}

/** Reads the verification code the engine hands back from `verifyWebhook`'s `handshake` field. */
export function readMoyasarHandshakeCode(value: unknown): MoyasarHandshakeCode | undefined {
	if (!isRecord(value)) return undefined;
	const { webhookId, code } = value;
	return typeof webhookId === "string" && typeof code === "string" && code.length > 0
		? { webhookId, code }
		: undefined;
}

export interface MoyasarHandshakeOptions {
	client: Pick<MoyasarClient, "verifyWebhookEndpoint">;
	/**
	 * The code from this request's `verifyWebhook` result. The engine passes it straight through
	 * and never persists it, so the code is never stored anywhere.
	 */
	handshake: MoyasarHandshakeCode | undefined;
	/** When false the event is still swallowed, but the code must be posted back by hand. */
	autoVerify: boolean;
	logger?: Pick<ProviderLogger, "info" | "warn">;
}

/**
 * Answers Moyasar's endpoint-ownership check. Moyasar sends one `webhook_verification` event per
 * new webhook and never retries it; until its code is posted to `/v1/webhooks/:id/verify`, the
 * webhook receives nothing, and events from that period are never delivered. Posting a correct
 * code twice is harmless (sandbox-verified: 200 with the verified webhook).
 */
export async function handleMoyasarWebhookHandshake(
	payload: Record<string, unknown>,
	options: MoyasarHandshakeOptions,
): Promise<WebhookHandshakeResult> {
	if (payload.type !== MOYASAR_WEBHOOK_VERIFICATION_EVENT) return { handled: false };
	const data = isRecord(payload.data) ? payload.data : undefined;
	const webhookId = typeof data?.webhook_id === "string" ? data.webhook_id : undefined;
	if (!options.autoVerify) {
		options.logger?.warn(
			scrubDiagnosticText(
				`moyasar: webhook ${webhookId ?? "?"} sent its verification event; autoVerifyWebhooks is off, so verify it manually within 30 minutes`,
			),
		);
		return { handled: true, detail: "webhook verification skipped: autoVerifyWebhooks is off" };
	}
	const handshake = options.handshake;
	if (!handshake || (webhookId !== undefined && handshake.webhookId !== webhookId)) {
		throw new PaymentPluginError(
			"WEBHOOK_HANDSHAKE_FAILED",
			"moyasar: the verification event reached the handshake without its code; pass verifyWebhook's `handshake` through",
		);
	}
	try {
		const webhook = await options.client.verifyWebhookEndpoint(handshake.webhookId, handshake.code);
		if (webhook.id !== handshake.webhookId || webhook.verified === false) {
			throw new PaymentProviderError("moyasar", "moyasar: webhook verify response did not confirm");
		}
	} catch (cause) {
		if (
			cause instanceof PaymentProviderError &&
			cause.providerCode === "webhook_already_verified"
		) {
			return { handled: true, detail: `webhook ${handshake.webhookId} was already verified` };
		}
		throw new PaymentPluginError(
			"WEBHOOK_HANDSHAKE_FAILED",
			`moyasar: verifying webhook ${handshake.webhookId} failed: ${scrubDiagnosticText(cause instanceof Error ? cause.message : String(cause))}`,
			cause,
		);
	}
	options.logger?.info(`moyasar: verified webhook ${handshake.webhookId}`);
	return { handled: true, detail: `verified webhook ${handshake.webhookId}` };
}

export interface EnsureMoyasarWebhookOptions {
	/** Public HTTPS URL of the engine's Moyasar webhook endpoint. */
	url: string;
	/** Shared secret Moyasar echoes in `X-Event-Secret`; the same value as the provider's `webhookSecret`. */
	sharedSecret: string;
	/** Defaults to `MOYASAR_ORDER_WEBHOOK_EVENTS`. */
	events?: readonly string[];
	/**
	 * Runs an explicit rotation instead of a routine setup. Moyasar never returns a webhook's secret,
	 * so a reused webhook cannot be checked against `sharedSecret`: after rotating the secret, a
	 * rotation creates a webhook with the new one. Only a rotation deletes. It deletes the same-URL
	 * webhooks it listed before its create, and only once Moyasar reports its new webhook verified
	 * and that webhook is the one requested. A webhook created after its listing (another
	 * instance's) is never touched. A rotation also removes duplicates a routine setup left, with
	 * the same secret.
	 */
	recreate?: boolean;
	/**
	 * How long a rotation waits for its new webhook to be verified before deleting the webhooks it
	 * replaces (default 10 s). Unverified webhooks receive nothing, so the old ones stay until the new
	 * one verifies. The timeout is elapsed time on `now`, from the create's answer: the polls' reads
	 * count as well as the pauses between them, and a verification read that returns after the
	 * deadline does not authorize a deletion. A read still in flight at the deadline does not hold
	 * the wait open either: each read gets the time left as its request timeout, so the HTTP request
	 * is aborted then, and the wait stops waiting for it at the deadline in any case (review round
	 * 11, important 2). The timeout bounds this wait only: the listing and the create before it, and
	 * the deletions after a verification in time, each have the client's own request timeout. When
	 * the wait runs out, or the new webhook can no longer be read, nothing is deleted (`retained`);
	 * run the rotation again once the endpoint verifies webhooks. A routine setup that creates a
	 * webhook superseding others waits as long to report it verified, and deletes nothing either way.
	 */
	verificationTimeoutMs?: number;
	/** Receives the duplicates a routine setup keeps, and a rotation that deletes nothing. */
	logger?: Pick<ProviderLogger, "info" | "warn"> | undefined;
	/** An existing client, or the options to build one. */
	client?: MoyasarClient;
	secretKey?: string;
	baseUrl?: string;
	fetch?: ProviderFetch;
	timeoutMs?: number;
	/** Test hooks. `now` is also the clock of the verification deadline. */
	now?: () => Date;
	sleep?: (ms: number) => Promise<void>;
}

export interface EnsureMoyasarWebhookResult {
	webhook: MoyasarWebhook;
	action: "reused" | "created" | "recreated";
	/** A reused, still-unverified webhook was asked to send a new verification event. */
	verificationResent: boolean;
	/**
	 * Same-URL webhooks this call deleted. Always empty for a routine setup; a rotation deletes only
	 * webhooks it listed before its create, after its new webhook was verified. A delete that
	 * Moyasar answers with its documented not-found (404) counts as deleted: a concurrent rotation
	 * already removed that webhook, and it is gone either way.
	 */
	deleted: string[];
	/**
	 * Same-URL webhooks this call kept besides `webhook`: duplicates or superseded webhooks a routine
	 * setup found (it never deletes), or, for a rotation, the webhooks its new one would replace when
	 * that one was not verified in time or a delete failed. A rotation removes them.
	 */
	retained: string[];
}

const MAX_WEBHOOK_PAGES = 10;
/** Moyasar throttles `resend_verification` to once a minute, counted from creation too. */
const RESEND_THROTTLE_MS = 60_000;
const DEFAULT_VERIFICATION_TIMEOUT_MS = 10_000;
const VERIFICATION_POLL_MS = 1_000;

function createdAtMs(webhook: MoyasarWebhook): number {
	const parsed = webhook.created_at ? Date.parse(webhook.created_at) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * Registers the engine's webhook URL, safely under concurrent boots and rotations. Sandbox-verified
 * facts it relies on: Moyasar accepts several webhooks with the same URL, a new webhook starts
 * unverified and receives nothing until its one verification event is answered, and
 * `resend_verification` is refused with `webhook_verification_throttled` within a minute of the
 * last code (creation included).
 *
 * A routine setup (the default, e.g. on every boot) never deletes anything:
 *
 * 1. Same-URL webhooks are listed newest first. The newest verified one with the same method and
 *    every needed event is reused.
 * 2. Otherwise the newest suitable unverified one is reused and asked to resend its verification,
 *    unless it is younger than a minute (its first event may still be in flight); a throttled
 *    resend means another instance just asked, and is not an error. A `webhook_already_verified`
 *    answer means another instance's handshake verified it meanwhile.
 * 3. Otherwise a webhook is created. When it supersedes same-URL webhooks (they miss an event or
 *    use another method) the call waits up to `verificationTimeoutMs` to report it verified
 *    (`recreated`); the verification read must be the webhook requested, or the call throws.
 *
 * Every other same-URL webhook is kept and reported in `retained` (and logged): a duplicate from two
 * instances that booted together, a superseded one, or a rotation's replacement that is still
 * waiting for its handshake. A setup cannot tell those apart, and deleting a newer unverified
 * replacement while the rotation that created it deletes the old one would leave the URL with none
 * (review round 8, blocker 2).
 *
 * A rotation (`recreate`) lists, creates a webhook with the current secret, and waits up to
 * `verificationTimeoutMs` for Moyasar to report it verified. Only then does it delete the same-URL
 * webhooks it listed before its create. The webhook the create and the verification read answered
 * with must be the one requested: a new ID, the same URL, POST, and every requested event
 * (`replacementMismatch`); otherwise the call throws and every old webhook stays. If the new webhook
 * is not verified in time, or can no longer be read, nothing is deleted.
 *
 * How the two interleave: a setup that runs during a rotation deletes nothing, so the rotation's new
 * webhook survives, and the rotation deletes the old one only after the new one works. A rotation
 * never deletes a webhook created after its own listing, so two rotations each delete only what
 * predates them, after their own replacement verified. The newest verified replacement therefore
 * always survives, and the URL is never left without a verified webhook by these calls.
 *
 * The listing must be complete: a page that answers as another page, a `next_page` that skips or
 * goes back, or a terminal page whose `total_pages` reports more pages throws before anything is
 * created, since a matching webhook could sit on the page that was never read.
 *
 * New webhooks are verified by the engine's handshake, so the endpoint must be deployed and
 * reachable, with the provider's `autoVerifyWebhooks` on, before this runs.
 */
export async function ensureMoyasarWebhook(
	options: EnsureMoyasarWebhookOptions,
): Promise<EnsureMoyasarWebhookResult> {
	const url = options.url;
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(url);
	} catch {
		throw new TypeError("ensureMoyasarWebhook: url must be an absolute HTTPS URL");
	}
	if (parsedUrl.protocol !== "https:") {
		throw new TypeError("ensureMoyasarWebhook: Moyasar only delivers webhooks to HTTPS URLs");
	}
	if (typeof options.sharedSecret !== "string" || options.sharedSecret.trim().length === 0) {
		throw new TypeError("ensureMoyasarWebhook: sharedSecret is required");
	}
	const verificationTimeoutMs = options.verificationTimeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS;
	if (!Number.isInteger(verificationTimeoutMs) || verificationTimeoutMs < 0) {
		throw new TypeError(
			"ensureMoyasarWebhook: verificationTimeoutMs must be a non-negative integer",
		);
	}
	const client = options.client ?? clientFromOptions(options);
	const events = [...new Set(options.events ?? MOYASAR_ORDER_WEBHOOK_EVENTS)];
	if (events.length === 0) throw new TypeError("ensureMoyasarWebhook: events cannot be empty");
	const now = options.now ?? (() => new Date());
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const logger = options.logger;

	const existing = (await listAllWebhooks(client))
		.filter((webhook) => webhook.url === url)
		.sort((a, b) => createdAtMs(b) - createdAtMs(a));
	const assertRequested = (webhook: MoyasarWebhook, what: string): MoyasarWebhook => {
		const mismatch = replacementMismatch(webhook, url, events, existing);
		if (mismatch === undefined) return webhook;
		throw new PaymentProviderError(
			"moyasar",
			`moyasar: ${what} answered with a webhook that is not the one requested (${mismatch}); no webhook was deleted`,
		);
	};
	const remove = async (webhooks: readonly MoyasarWebhook[]) => {
		const deleted: string[] = [];
		const retained: string[] = [];
		for (const webhook of webhooks) {
			try {
				await client.deleteWebhook(webhook.id);
				deleted.push(webhook.id);
			} catch (error) {
				// Two rotations that listed the same old webhook both delete it; the second gets
				// Moyasar's not-found. The webhook is gone, so it is not reported as kept.
				if (isWebhookNotFound(error)) {
					logger?.info(`moyasar: webhook ${webhook.id} was already deleted`);
					deleted.push(webhook.id);
				} else {
					retained.push(webhook.id);
				}
			}
		}
		return { deleted, retained };
	};
	const create = async () =>
		assertRequested(
			await client.createWebhook({
				http_method: "post",
				url,
				shared_secret: options.sharedSecret,
				events,
			}),
			"the webhook create",
		);
	/** A routine setup's result: it keeps every other same-URL webhook, and says so. */
	const kept = (
		webhook: MoyasarWebhook,
		action: EnsureMoyasarWebhookResult["action"],
		verificationResent: boolean,
	): EnsureMoyasarWebhookResult => {
		const retained = existing.filter((other) => other.id !== webhook.id).map((other) => other.id);
		if (retained.length > 0) {
			logger?.warn(
				scrubDiagnosticText(
					`moyasar: ${retained.length} other webhook(s) for this URL kept (${retained.join(", ")}); a routine setup never deletes, run a rotation (recreate) to remove them`,
				),
			);
		}
		return { webhook, action, verificationResent, deleted: [], retained };
	};

	if (!options.recreate) {
		const suitable = existing.filter(
			(webhook) =>
				webhook.http_method.toLowerCase() === "post" &&
				events.every((event) => webhook.events.includes(event)),
		);
		const verified = suitable.find((webhook) => webhook.verified === true);
		if (verified) return kept(verified, "reused", false);
		const unverified = suitable[0];
		if (unverified) {
			const resend = await resendVerification(client, unverified, now());
			return resend === "already_verified"
				? kept({ ...unverified, verified: true }, "reused", false)
				: kept(unverified, "reused", resend === "sent");
		}
		const created = await create();
		if (existing.length === 0) return kept(created, "created", false);
		// It supersedes webhooks that miss an event or the method. They are kept all the same: the
		// wait only reports whether the new one verified, and its read must still be the webhook
		// requested.
		const polled =
			created.verified === true
				? created
				: await waitForVerification(client, created.id, verificationTimeoutMs, sleep, now);
		return kept(
			polled ? assertRequested(polled, "the verification read") : created,
			"recreated",
			false,
		);
	}

	const created = await create();
	if (existing.length === 0) {
		return {
			webhook: created,
			action: "created",
			verificationResent: false,
			deleted: [],
			retained: [],
		};
	}
	// The timeout runs from here, on the clock: sleeps and reads alike count against it.
	const deadline = now().getTime() + verificationTimeoutMs;
	const polled =
		created.verified === true
			? created
			: await waitForVerification(client, created.id, verificationTimeoutMs, sleep, now);
	const verified = polled && assertRequested(polled, "the verification read");
	// Checked once more before anything is deleted: a verification that came after the deadline
	// does not authorize a deletion the timeout promised not to make (review round 10, important 5).
	if (!verified || (created.verified !== true && now().getTime() > deadline)) {
		const retained = existing.map((webhook) => webhook.id);
		logger?.warn(
			scrubDiagnosticText(
				`moyasar: webhook ${created.id} was not verified in time; the rotation deleted nothing and kept ${retained.join(", ")}. Run it again once the endpoint verifies webhooks`,
			),
		);
		return {
			webhook: created,
			action: "recreated",
			verificationResent: false,
			deleted: [],
			retained,
		};
	}
	// Only the webhooks listed before this call's create: never a newer one, which belongs to a
	// concurrent setup or rotation.
	const cleanup = await remove(existing);
	if (cleanup.retained.length > 0) {
		logger?.warn(
			scrubDiagnosticText(
				`moyasar: the rotation could not delete ${cleanup.retained.join(", ")}; run it again to remove them`,
			),
		);
	}
	return { webhook: verified, action: "recreated", verificationResent: false, ...cleanup };
}

/**
 * Why `webhook`, answered by a create or a verification read, is not the replacement that was
 * requested, or undefined when it is: an ID of its own (not one of the same-URL webhooks it would
 * replace), the requested URL, POST, and every requested event. Deleting the old webhooks on the
 * word of any other webhook could leave the URL without one.
 */
function replacementMismatch(
	webhook: MoyasarWebhook,
	url: string,
	events: readonly string[],
	replaced: readonly MoyasarWebhook[],
): string | undefined {
	if (typeof webhook.id !== "string" || webhook.id.length === 0) return "it has no ID";
	if (replaced.some((old) => old.id === webhook.id)) {
		return `its ID ${webhook.id} is an existing webhook's`;
	}
	if (webhook.url !== url) return "it is registered for another URL";
	if (webhook.http_method?.toLowerCase() !== "post") {
		return `it uses HTTP ${scrubDiagnosticText(String(webhook.http_method))}, not POST`;
	}
	const missing = events.filter((event) => !webhook.events?.includes(event));
	return missing.length > 0 ? `it does not cover ${missing.join(", ")}` : undefined;
}

/**
 * Asks Moyasar to resend the verification code, respecting its once-a-minute throttle. `skipped`
 * covers a webhook younger than a minute and a throttled resend (another instance just asked);
 * `already_verified` means another instance's handshake won the race.
 */
async function resendVerification(
	client: Pick<MoyasarClient, "resendWebhookVerification">,
	webhook: MoyasarWebhook,
	now: Date,
): Promise<"sent" | "skipped" | "already_verified"> {
	if (now.getTime() - createdAtMs(webhook) < RESEND_THROTTLE_MS) return "skipped";
	try {
		await client.resendWebhookVerification(webhook.id);
		return "sent";
	} catch (error) {
		if (!(error instanceof PaymentProviderError)) throw error;
		if (error.providerCode === "webhook_verification_throttled") return "skipped";
		if (error.providerCode === "webhook_already_verified") return "already_verified";
		throw error;
	}
}

/**
 * Moyasar's documented answer for a webhook that does not exist: HTTP 404, with the
 * `record_not_found` error type when the body names one.
 */
function isWebhookNotFound(error: unknown): boolean {
	return (
		error instanceof PaymentProviderError &&
		error.status === 404 &&
		(error.providerCode === undefined || error.providerCode === "record_not_found")
	);
}

/**
 * A read answered with a client error that waiting will not change: the webhook is gone (404,
 * e.g. deleted by an older release's setup during a rolling deploy) or the read is refused. A
 * timeout, a throttle (408, 429) or a server error is transient.
 */
function isLastingReadFailure(error: unknown): boolean {
	return (
		error instanceof PaymentProviderError &&
		error.status !== undefined &&
		error.status >= 400 &&
		error.status < 500 &&
		error.status !== 408 &&
		!error.rateLimited
	);
}

/**
 * Polls a new webhook until the engine's handshake verifies it, the timeout runs out, or a read
 * fails in a way waiting will not change (`isLastingReadFailure`). Anything but a verified read
 * keeps the old webhooks.
 *
 * The first read comes before the first sleep, so any positive timeout checks the replacement at
 * least once: a budget shorter than the poll interval used to sleep through its whole deadline and
 * read nothing (review round 12, important 2). Each later read follows a sleep of the poll interval,
 * cut to what is left of the timeout.
 *
 * The timeout is a deadline on `now`, set when the wait starts: sleeps and reads both count, so a
 * slow API cannot stretch it (review round 10, important 5). No poll starts after the deadline, and
 * a verified read that returns after it is not used. A read in flight is bounded by the time left
 * (`boundedRead`): its request is aborted then, and the wait does not outlast the deadline even
 * for a client that ignores the abort (review round 11, important 2). The sleeps also count on
 * their own, which never lengthens the wait and keeps it bounded under an instant test sleep.
 */
async function waitForVerification(
	client: Pick<MoyasarClient, "getWebhook">,
	webhookId: string,
	timeoutMs: number,
	sleep: (ms: number) => Promise<void>,
	now: () => Date,
): Promise<MoyasarWebhook | undefined> {
	const deadline = now().getTime() + timeoutMs;
	const remaining = () => deadline - now().getTime();
	for (let slept = 0; ; ) {
		const budget = remaining();
		if (budget <= 0) return undefined;
		try {
			const webhook = await boundedRead(
				client.getWebhook(webhookId, { timeoutMs: Math.max(1, Math.ceil(budget)) }),
				budget,
			);
			if (webhook === undefined || remaining() < 0) return undefined;
			if (webhook.id === webhookId && webhook.verified === true) return webhook;
		} catch (error) {
			// A failed read proves nothing; keep the old webhooks rather than guess.
			if (isLastingReadFailure(error)) return undefined;
		}
		const pause = Math.min(VERIFICATION_POLL_MS, timeoutMs - slept, remaining());
		if (pause <= 0) return undefined;
		await sleep(pause);
		slept += pause;
	}
}

/**
 * `read`, or undefined once `budgetMs` passes first. The read keeps its own request timeout (the
 * same budget, so it is aborted then); this timer only stops the wait from depending on it. A read
 * that settles after the timer is ignored, its failure included.
 */
async function boundedRead<T>(read: Promise<T>, budgetMs: number): Promise<T | undefined> {
	read.catch(() => {});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), budgetMs);
	});
	try {
		return await Promise.race([read, expired]);
	} finally {
		clearTimeout(timer);
	}
}

function clientFromOptions(options: EnsureMoyasarWebhookOptions): MoyasarClient {
	if (!options.secretKey) {
		throw new TypeError("ensureMoyasarWebhook: pass `client` or `secretKey`");
	}
	return new MoyasarClient({
		secretKey: options.secretKey,
		...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
		...(options.fetch === undefined ? {} : { fetch: options.fetch }),
		...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
	});
}

/**
 * Every webhook of the account, from every page. A listing that cannot be read to its end throws
 * instead of being treated as complete (`moyasarNextPage`): a page that answers as another page, a
 * `next_page` that skips ahead or goes back, or a terminal page whose `total_pages` reports more
 * pages. A response without `meta` is one page.
 */
async function listAllWebhooks(client: MoyasarClient): Promise<MoyasarWebhook[]> {
	const webhooks: MoyasarWebhook[] = [];
	let page: number | null = 1;
	for (let fetched = 0; page !== null && fetched < MAX_WEBHOOK_PAGES; fetched++) {
		const response = await client.listWebhooks(page);
		const continuation = moyasarNextPage(page, response.meta);
		if ("incomplete" in continuation) {
			throw new PaymentProviderError(
				"moyasar",
				`moyasar: the webhook listing is incomplete: ${continuation.incomplete}`,
			);
		}
		webhooks.push(...response.webhooks);
		page = continuation.next;
	}
	if (page !== null) {
		throw new PaymentProviderError(
			"moyasar",
			`moyasar: more than ${MAX_WEBHOOK_PAGES} pages of webhooks; refusing to guess`,
		);
	}
	return webhooks;
}
