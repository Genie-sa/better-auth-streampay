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
import { errors, moyasarWebhookProjection } from "./adapter";
import { MoyasarClient, moyasarNextPage } from "./client";
import { moyasarWebhookEnvelopeSchema, moyasarWebhookVerificationDataSchema } from "./schemas";
import type { MoyasarWebhook } from "./types";

/** Header Moyasar sets to the webhook's shared secret on every delivery (sandbox-verified). */
export const MOYASAR_SECRET_HEADER = "x-event-secret";
/** Header carrying the event ID, equal to the body `id`. Retries reuse it. */
export const MOYASAR_EVENT_ID_HEADER = "x-event-id";
export const MOYASAR_WEBHOOK_VERIFICATION_EVENT = "webhook_verification";

/** The events the payments engine consumes. */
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

/** Constant-time string comparison that never throws on a length mismatch. */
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
	/** `false` for `sk_test_`, `true` for `sk_live_`; a mismatched `live` flag is rejected. */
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

/** Authenticates a delivery. Moyasar signs nothing: every shared-secret copy present must match. */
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
	// Evaluate every comparison before deciding, so the timing does not reveal which failed.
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
	/** The code from this request's `verifyWebhook` result; never persisted. */
	handshake: MoyasarHandshakeCode | undefined;
	/** When false the event is still swallowed, but the code must be posted back by hand. */
	autoVerify: boolean;
	logger?: Pick<ProviderLogger, "info" | "warn">;
}

/** Answers Moyasar's ownership check. The verification event is sent once and never retried. */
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
			throw errors.plain("webhook verify response did not confirm");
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
			`moyasar: verifying webhook ${handshake.webhookId} failed: ${errors.describe(cause)}`,
			cause,
		);
	}
	options.logger?.info(`moyasar: verified webhook ${handshake.webhookId}`);
	return { handled: true, detail: `verified webhook ${handshake.webhookId}` };
}

export interface EnsureMoyasarWebhookOptions {
	/** Public HTTPS URL of the engine's Moyasar webhook endpoint. */
	url: string;
	/** The shared secret Moyasar echoes in `X-Event-Secret`; the provider's `webhookSecret`. */
	sharedSecret: string;
	/** Defaults to `MOYASAR_ORDER_WEBHOOK_EVENTS`. */
	events?: readonly string[];
	/** Rotate: create with the current secret, delete old same-URL webhooks once it verifies. */
	recreate?: boolean;
	/** How long a rotation waits for its webhook to verify before deleting (default 10 s). */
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
	/** Same-URL webhooks this call deleted. Always empty for a routine setup. */
	deleted: string[];
	/** Same-URL webhooks this call kept besides `webhook`. */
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
 * Registers the engine's webhook URL, safely under concurrent boots and rotations. A routine setup
 * never deletes; a rotation deletes old same-URL webhooks only after its new one verifies.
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
		throw errors.plain(
			`${what} answered with a webhook that is not the one requested (${mismatch}); no webhook was deleted`,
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
				// A concurrent rotation already deleted it (404), so it is not kept.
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
	const deadline = now().getTime() + verificationTimeoutMs;
	const polled =
		created.verified === true
			? created
			: await waitForVerification(client, created.id, verificationTimeoutMs, sleep, now);
	const verified = polled && assertRequested(polled, "the verification read");
	// Checked again before deleting: a verification after the deadline authorizes no deletion.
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
	// Only webhooks listed before this create: newer ones belong to a concurrent call.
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

function isWebhookNotFound(error: unknown): boolean {
	return (
		error instanceof PaymentProviderError &&
		error.status === 404 &&
		(error.providerCode === undefined || error.providerCode === "record_not_found")
	);
}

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

/** The first read comes before the first sleep, so any positive timeout checks at least once. */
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
			if (isLastingReadFailure(error)) return undefined;
		}
		const pause = Math.min(VERIFICATION_POLL_MS, timeoutMs - slept, remaining());
		if (pause <= 0) return undefined;
		await sleep(pause);
		slept += pause;
	}
}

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

async function listAllWebhooks(client: MoyasarClient): Promise<MoyasarWebhook[]> {
	const webhooks: MoyasarWebhook[] = [];
	let page: number | null = 1;
	for (let fetched = 0; page !== null && fetched < MAX_WEBHOOK_PAGES; fetched++) {
		const response = await client.listWebhooks(page);
		const continuation = moyasarNextPage(page, response.meta);
		if ("incomplete" in continuation) {
			throw errors.plain(`the webhook listing is incomplete: ${continuation.incomplete}`);
		}
		webhooks.push(...response.webhooks);
		page = continuation.next;
	}
	if (page !== null) {
		throw errors.plain(`more than ${MAX_WEBHOOK_PAGES} pages of webhooks; refusing to guess`);
	}
	return webhooks;
}
