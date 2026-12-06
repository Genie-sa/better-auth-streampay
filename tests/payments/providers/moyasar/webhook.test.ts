import * as crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../../../src/payments/core/errors";
import {
	type EnsureMoyasarWebhookOptions,
	type EnsureMoyasarWebhookResult,
	ensureMoyasarWebhook,
	handleMoyasarWebhookHandshake,
	MOYASAR_ORDER_WEBHOOK_EVENTS,
	MoyasarClient,
	type MoyasarWebhook,
	type MoyasarWebhookVerifyConfig,
	moyasarSecretsEqual,
	readMoyasarHandshakeCode,
	verifyMoyasarWebhook,
} from "../../../../src/payments/providers/moyasar";
import {
	apiBody,
	apiFixture,
	BASE_URL,
	type FakeRoute,
	FIXTURE_WEBHOOK_SECRET,
	fakeFetch,
	route,
	TEST_SECRET_KEY,
	webhookFixture,
	webhookRequest,
} from "./helpers";

vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

const config = { secret: FIXTURE_WEBHOOK_SECRET, live: false };

/** A real client over `fakeFetch(routes)`; `beforeRequest` runs before each request is answered. */
function routed(routes: FakeRoute[], beforeRequest: (url: string) => unknown = () => {}) {
	const fake = fakeFetch(routes);
	const fetch: typeof globalThis.fetch = async (input, init) => {
		await beforeRequest(String(input));
		return fake.fetch(input, init);
	};
	return {
		fake,
		client: new MoyasarClient({
			secretKey: TEST_SECRET_KEY,
			baseUrl: BASE_URL,
			fetch,
			sleep: async () => {},
		}),
	};
}

/** `it.each` rows titled by their `name`, printed in full (`$name` would quote and truncate it). */
function named<T extends { name: string }>(rows: T[]): [string, T][] {
	return rows.map((row) => [row.name, row]);
}

const methods = (fake: ReturnType<typeof fakeFetch>) => fake.calls.map((call) => call.method);
const sent = (fake: ReturnType<typeof fakeFetch>) =>
	fake.calls.map((call) => `${call.method} ${call.path}`);

describe("moyasarSecretsEqual", () => {
	it("accepts equal secrets and rejects different ones", () => {
		expect(moyasarSecretsEqual("abc123", "abc123")).toBe(true);
		expect(moyasarSecretsEqual("abc124", "abc123")).toBe(false);
		expect(moyasarSecretsEqual("", "abc123")).toBe(false);
	});

	it("never throws on a length mismatch (timingSafeEqual alone would raise RangeError)", () => {
		expect(moyasarSecretsEqual("a", "a much longer secret")).toBe(false);
		expect(moyasarSecretsEqual("ü", "ü ")).toBe(false);
	});

	it("compares through crypto.timingSafeEqual on fixed-length digests", () => {
		const spy = vi.mocked(crypto.timingSafeEqual);
		spy.mockClear();
		moyasarSecretsEqual("short", "considerably longer secret value");
		expect(spy).toHaveBeenCalledTimes(1);
		const [a, b] = spy.mock.calls[0] as [Buffer, Buffer];
		expect(a.length).toBe(32);
		expect(b.length).toBe(32);
	});
});

describe("verifyMoyasarWebhook", () => {
	const paid = webhookFixture("payment-paid");
	const verify = (
		overrides: Parameters<typeof webhookRequest>[1] = {},
		cfg: MoyasarWebhookVerifyConfig = config,
	) => verifyMoyasarWebhook(webhookRequest(paid, overrides), cfg);
	const paidBody = (edit: (body: Record<string, unknown>) => void) => {
		const body = JSON.parse(paid.rawBody) as Record<string, unknown>;
		edit(body);
		return JSON.stringify(body);
	};

	it("accepts a recorded delivery and returns a sanitized payload with the event id", () => {
		const result = verify();
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.deliveryId).toBe("d156f7e8-9cf7-443f-869b-06f086cca171");
		expect(result.eventType).toBe("payment_paid");
		expect(result.payload).not.toHaveProperty("secret_token");
		expect(JSON.stringify(result.payload)).not.toContain(FIXTURE_WEBHOOK_SECRET);
		expect(result.handshake).toBeUndefined();
	});

	it("accepts the header alone or the body secret alone", () => {
		const withoutBodySecret = paidBody((body) => {
			delete body.secret_token;
		});
		expect(verify({ rawBody: withoutBodySecret }).ok).toBe(true);
		expect(verify({ headers: { "x-event-secret": null } }).ok).toBe(true);
	});

	it.each(
		named<{
			name: string;
			request?: Parameters<typeof webhookRequest>[1];
			cfg?: MoyasarWebhookVerifyConfig;
			reason: string;
		}>([
			{
				name: "a wrong header secret beside the right body secret",
				request: { headers: { "x-event-secret": "wrong" } },
				reason: "webhook secret mismatch",
			},
			{
				name: "a wrong body secret beside the right header secret",
				request: {
					rawBody: paidBody((body) => {
						body.secret_token = "wrong";
					}),
				},
				reason: "webhook secret mismatch",
			},
			{
				name: "a delivery without any secret",
				request: {
					headers: { "x-event-secret": null },
					rawBody: paidBody((body) => {
						delete body.secret_token;
					}),
				},
				reason: "missing webhook secret",
			},
			{
				name: "a non-string secret_token",
				request: {
					rawBody: paidBody((body) => {
						body.secret_token = 12345;
					}),
				},
				reason: "webhook secret_token is not a string",
			},
			{
				name: "any delivery when no secret is configured",
				cfg: { secret: "" },
				reason: "webhook secret is not configured",
			},
			{
				name: "a body that is not JSON",
				request: { rawBody: "{not json" },
				reason: "body is not valid JSON",
			},
			{
				name: "a body that is not a JSON object",
				request: { rawBody: "[1,2]" },
				reason: "body is not a JSON object",
			},
			{
				name: "a body without an event id",
				request: {
					rawBody: JSON.stringify({
						secret_token: FIXTURE_WEBHOOK_SECRET,
						type: "payment_paid",
						live: false,
					}),
				},
				reason: "webhook body is not a Moyasar event",
			},
			{
				name: "an X-Event-Id that disagrees with the body",
				request: { headers: { "x-event-id": "another-event" } },
				reason: "X-Event-Id does not match the event id",
			},
			{
				name: "a test delivery for a live key",
				cfg: { ...config, live: true },
				reason: "webhook live flag (false) does not match the live key",
			},
			{
				name: "an event without a live flag",
				request: {
					rawBody: paidBody((body) => {
						delete body.live;
					}),
				},
				reason: "webhook event has no live flag",
			},
		]),
	)("rejects %s", (_, { request, cfg, reason }) => {
		expect(verify(request, cfg)).toEqual({ ok: false, reason });
	});

	it("does not compare the live flag when no mode is configured", () => {
		expect(verify({}, { secret: FIXTURE_WEBHOOK_SECRET }).ok).toBe(true);
	});

	it("accepts the verification event without a live flag and extracts its code", () => {
		const result = verifyMoyasarWebhook(webhookRequest(webhookFixture("webhook-verification")), {
			...config,
			live: true,
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.handshake).toEqual({
			webhookId: "fce22ac1-fb01-4d7f-b7f8-77a80cfb2d67",
			code: "482913",
		});
		expect(JSON.stringify(result.payload)).not.toContain("482913");
	});

	it("rejects a verification event without a code", () => {
		const fixture = webhookFixture("webhook-verification");
		const body = JSON.parse(fixture.rawBody) as Record<string, Record<string, unknown>>;
		delete body.data?.verification_code;
		const result = verifyMoyasarWebhook(
			webhookRequest(fixture, { rawBody: JSON.stringify(body) }),
			config,
		);
		expect(result).toEqual({ ok: false, reason: "malformed webhook_verification event" });
	});
});

describe("readMoyasarHandshakeCode", () => {
	it("reads a code passed through from verifyWebhook", () => {
		expect(readMoyasarHandshakeCode({ webhookId: "wh_1", code: "111111" })).toEqual({
			webhookId: "wh_1",
			code: "111111",
		});
	});

	it("rejects missing or malformed handshake data", () => {
		expect(readMoyasarHandshakeCode(undefined)).toBeUndefined();
		expect(readMoyasarHandshakeCode({ webhookId: "wh_1" })).toBeUndefined();
		expect(readMoyasarHandshakeCode({ webhookId: "wh_1", code: "" })).toBeUndefined();
		expect(readMoyasarHandshakeCode({ webhookId: 1, code: "111111" })).toBeUndefined();
	});
});

describe("handleMoyasarWebhookHandshake", () => {
	const payload = { id: "evt_1", type: "webhook_verification", data: { webhook_id: "wh_1" } };
	const handshake = { webhookId: "wh_1", code: "482913" };
	const verifyRoute = (status: number, body: unknown): FakeRoute => ({
		method: "POST",
		path: "/v1/webhooks/wh_1/verify",
		status,
		body,
	});

	function handle(
		routes: FakeRoute[],
		event: Record<string, unknown> = payload,
		options: Partial<Parameters<typeof handleMoyasarWebhookHandshake>[1]> = {},
	) {
		const { fake, client } = routed(routes);
		const result = handleMoyasarWebhookHandshake(event, {
			client,
			handshake,
			autoVerify: true,
			...options,
		});
		return { fake, result };
	}

	it("ignores ordinary events", async () => {
		const { fake, result } = handle([], { id: "evt_2", type: "payment_paid" });
		expect(await result).toEqual({ handled: false });
		expect(fake.calls).toHaveLength(0);
	});

	it("posts the passed-through code back and reports success without the code", async () => {
		const { fake, result } = handle([
			verifyRoute(200, { ...apiBody<MoyasarWebhook>("webhook-verify-ok"), id: "wh_1" }),
		]);
		expect(await result).toEqual({ handled: true, detail: "verified webhook wh_1" });
		expect(fake.calls[0]?.body).toEqual({ code: "482913" });
	});

	it("swallows the event without posting when autoVerify is off", async () => {
		const warnings: string[] = [];
		const { fake, result } = handle([], payload, {
			autoVerify: false,
			logger: { info: () => {}, warn: (msg) => warnings.push(msg) },
		});
		expect((await result).handled).toBe(true);
		expect(fake.calls).toHaveLength(0);
		expect(warnings[0]).toContain("verify it manually");
	});

	it.each([
		["the code was not passed through", payload, undefined],
		[
			"the payload names another webhook than the code",
			{ ...payload, data: { webhook_id: "wh_other" } },
			handshake,
		],
	])("fails without posting when %s", async (_, event, passed) => {
		const { fake, result } = handle([], event, { handshake: passed });
		await expect(result).rejects.toMatchObject({ code: "WEBHOOK_HANDSHAKE_FAILED" });
		expect(fake.calls).toHaveLength(0);
	});

	it("treats webhook_already_verified as success", async () => {
		const { result } = handle([
			verifyRoute(400, { type: "webhook_already_verified", message: "Webhook already verified" }),
		]);
		expect(await result).toEqual({ handled: true, detail: "webhook wh_1 was already verified" });
	});

	const wrong = apiFixture("webhook-verify-wrong");
	it.each([
		["a wrong or expired code", wrong.status, wrong.body, "Verification code is incorrect"],
		[
			"an answer that does not confirm the verification",
			200,
			{ ...apiBody("webhook-verify-ok"), id: "wh_1", verified: false },
			"did not confirm",
		],
	])("fails the handshake on %s", async (_, status, body, message) => {
		await expect(handle([verifyRoute(status, body)]).result).rejects.toMatchObject({
			code: "WEBHOOK_HANDSHAKE_FAILED",
			message: expect.stringContaining(message),
		});
	});
});

describe("ensureMoyasarWebhook", () => {
	const url = "https://merchant.example/api/auth/gcc-payments/webhooks/moyasar";
	const events = [...MOYASAR_ORDER_WEBHOOK_EVENTS];
	const verifiedWebhook: MoyasarWebhook = { ...apiBody<MoyasarWebhook>("webhook-verify-ok"), url };
	const oldId = verifiedWebhook.id;
	const unverified = { ...verifiedWebhook, verified: false, verified_at: null };
	const partial = { ...verifiedWebhook, id: "wh_old", events: ["payment_paid"] };
	const replacement = { ...verifiedWebhook, id: "wh_new", verified: false };
	const list = (webhooks: unknown[], next: number | null = null, current = 1) => ({
		webhooks,
		meta: {
			current_page: current,
			next_page: next,
			prev_page: null,
			total_pages: 1,
			total_count: webhooks.length,
		},
	});
	const listed = (...webhooks: unknown[]): FakeRoute =>
		route("GET", "/v1/webhooks?page=1", list(webhooks));
	const created = (body: unknown): FakeRoute => ({ method: "POST", path: "/v1/webhooks", body });
	const read = (body: unknown, status = 200, id = "wh_new"): FakeRoute => ({
		method: "GET",
		path: `/v1/webhooks/${id}`,
		status,
		body,
	});
	const deleted = (
		id: string,
		status = 200,
		body: unknown = apiBody("webhook-deleted"),
	): FakeRoute => ({
		method: "DELETE",
		path: `/v1/webhooks/${id}`,
		status,
		body,
	});
	const resend = (status = 200, body: unknown = { message: "ok" }): FakeRoute => ({
		method: "POST",
		path: `/v1/webhooks/${oldId}/resend_verification`,
		status,
		body,
	});
	/** Two minutes after the fixture webhook's creation: past Moyasar's resend throttle. */
	const later = () => new Date(Date.parse(String(verifiedWebhook.created_at)) + 120_000);
	const noSleep = async () => {};

	function ensure(routes: FakeRoute[], options: Partial<EnsureMoyasarWebhookOptions> = {}) {
		const { fake, client } = routed(routes);
		return {
			fake,
			result: ensureMoyasarWebhook({
				url,
				sharedSecret: "s3cret",
				client,
				sleep: noSleep,
				...options,
			}),
		};
	}

	it("creates a webhook with the order events when none matches", async () => {
		const { fake, result } = ensure([
			listed({ ...verifiedWebhook, url: "https://other.example/hook" }),
			created({ ...apiBody<MoyasarWebhook>("webhook-created"), url, events }),
		]);
		expect((await result).action).toBe("created");
		expect(fake.calls[1]?.body).toEqual({
			http_method: "post",
			url,
			shared_secret: "s3cret",
			events,
		});
	});

	it("asks an unverified matching webhook to resend its verification", async () => {
		const { fake, result } = ensure([listed(unverified), resend()], { now: later });
		expect(await result).toMatchObject({ action: "reused", verificationResent: true, deleted: [] });
		expect(fake.pending()).toEqual([]);
	});

	it("does not resend for a webhook created under a minute ago, and keeps the other same-URL webhooks as retained", async () => {
		const older = { ...unverified, id: "wh_older", created_at: "2026-12-01T09:00:00.000Z" };
		const { fake, result } = ensure([listed(older, unverified)], {
			now: () => new Date(Date.parse(String(unverified.created_at)) + 30_000),
		});
		expect(await result).toMatchObject({
			action: "reused",
			webhook: { id: oldId },
			verificationResent: false,
			deleted: [],
			retained: ["wh_older"],
		});
		expect(fake.calls).toHaveLength(1);
	});

	it("treats a throttled resend as another instance having just asked (recorded refusal)", async () => {
		const throttled = apiFixture("webhook-resend-throttled");
		const { result } = ensure([listed(unverified), resend(throttled.status, throttled.body)], {
			now: later,
		});
		expect(await result).toMatchObject({ action: "reused", verificationResent: false });
	});

	it("treats webhook_already_verified on resend as verified, and keeps the duplicates", async () => {
		const duplicate = { ...unverified, id: "wh_duplicate", created_at: "2026-12-01T09:00:00.000Z" };
		const warnings: string[] = [];
		const { fake, result } = ensure(
			[
				listed(duplicate, unverified),
				resend(400, { type: "webhook_already_verified", message: "Webhook is already verified" }),
			],
			{ now: later, logger: { info: () => {}, warn: (message) => warnings.push(message) } },
		);
		expect(await result).toMatchObject({
			action: "reused",
			webhook: { id: oldId, verified: true },
			verificationResent: false,
			deleted: [],
			retained: ["wh_duplicate"],
		});
		expect(sent(fake)).toEqual([
			"GET /v1/webhooks?page=1",
			`POST /v1/webhooks/${oldId}/resend_verification`,
		]);
		expect(warnings.join(" ")).toContain("wh_duplicate");
	});

	it("still fails on other resend errors", async () => {
		const { result } = ensure(
			[
				listed(unverified),
				resend(401, { type: "authentication_error", message: "Invalid authorization credentials" }),
			],
			{ now: later },
		);
		await expect(result).rejects.toBeInstanceOf(PaymentProviderError);
	});

	it("reuses the newest verified webhook and keeps same-URL duplicates (a routine setup never deletes)", async () => {
		const older = { ...verifiedWebhook, id: "wh_older", created_at: "2026-12-01T10:00:00.000Z" };
		const unverifiedDuplicate = {
			...unverified,
			id: "wh_unverified",
			created_at: "2026-12-01T09:00:00.000Z",
		};
		const { fake, result } = ensure([listed(older, unverifiedDuplicate, verifiedWebhook)]);
		expect(await result).toMatchObject({
			action: "reused",
			webhook: { id: oldId },
			verificationResent: false,
			deleted: [],
			retained: ["wh_older", "wh_unverified"],
		});
		expect(fake.calls).toHaveLength(1);
	});

	it("supersedes a same-URL webhook that misses events: create and wait for verification, keeping the old one", async () => {
		// Recorded: Moyasar accepts a second webhook for the same URL, so create can come first.
		const fresh = {
			...apiBody<MoyasarWebhook>("webhook-created-duplicate-url"),
			id: "wh_new",
			url,
			events,
			verified: false,
		};
		const { fake, result } = ensure([
			listed(partial),
			created(fresh),
			read(fresh),
			read({ ...fresh, verified: true }),
		]);
		expect(await result).toMatchObject({
			action: "recreated",
			webhook: { id: "wh_new", verified: true },
			deleted: [],
			retained: ["wh_old"],
		});
		expect(sent(fake)).toEqual([
			"GET /v1/webhooks?page=1",
			"POST /v1/webhooks",
			"GET /v1/webhooks/wh_new",
			"GET /v1/webhooks/wh_new",
		]);
	});

	it("keeps the superseded webhook even when Moyasar creates the new one verified", async () => {
		const { fake, result } = ensure([
			listed(partial),
			created({ ...verifiedWebhook, id: "wh_new", events, verified: true }),
		]);
		expect(await result).toMatchObject({ action: "recreated", deleted: [], retained: ["wh_old"] });
		expect(methods(fake)).toEqual(["GET", "POST"]);
	});

	it("keeps the old webhook when the replacement is not verified in time", async () => {
		const sleeps: number[] = [];
		const { fake, result } = ensure(
			[listed(partial), created(replacement), read(replacement), read({}, 404)],
			{
				verificationTimeoutMs: 1_500,
				sleep: async (ms) => {
					sleeps.push(ms);
				},
			},
		);
		expect(await result).toMatchObject({
			action: "recreated",
			webhook: { id: "wh_new" },
			deleted: [],
			retained: ["wh_old"],
		});
		// The first read comes before any sleep: unverified, one pause, then the 404 ends the wait.
		expect(sleeps).toEqual([1_000]);
		expect(methods(fake)).not.toContain("DELETE");
	});

	it("leaves the old webhook untouched when the create fails", async () => {
		const { fake, result } = ensure([
			listed(partial),
			route(
				"POST",
				"/v1/webhooks",
				{ type: "validation_error", message: "Data validation failed" },
				400,
			),
		]);
		await expect(result).rejects.toBeInstanceOf(PaymentProviderError);
		expect(methods(fake)).toEqual(["GET", "POST"]);
	});

	it("recreates on request, e.g. after rotating the secret: create first, then delete the old ones", async () => {
		const { fake, result } = ensure(
			[listed(verifiedWebhook), created({ ...verifiedWebhook, id: "wh_new" }), deleted(oldId)],
			{ sharedSecret: "rotated", recreate: true },
		);
		expect(await result).toMatchObject({ action: "recreated", deleted: [oldId] });
		expect(methods(fake)).toEqual(["GET", "POST", "DELETE"]);
		expect(fake.calls[1]?.body).toMatchObject({ shared_secret: "rotated" });
	});

	it("rotates in order: create, wait for verification, then delete only the webhooks listed before", async () => {
		const { fake, result } = ensure(
			[
				listed(verifiedWebhook),
				created(replacement),
				read(replacement),
				read({ ...replacement, verified: true }),
				deleted(oldId),
			],
			{ recreate: true },
		);
		expect(await result).toMatchObject({
			action: "recreated",
			webhook: { id: "wh_new", verified: true },
			deleted: [oldId],
			retained: [],
		});
		expect(sent(fake)).toEqual([
			"GET /v1/webhooks?page=1",
			"POST /v1/webhooks",
			"GET /v1/webhooks/wh_new",
			"GET /v1/webhooks/wh_new",
			`DELETE /v1/webhooks/${oldId}`,
		]);
	});

	it("deletes nothing on rotation when the new webhook is not verified in time, and says so", async () => {
		const warnings: string[] = [];
		const { fake, result } = ensure(
			[
				listed(verifiedWebhook),
				created(replacement),
				read(replacement),
				read(replacement),
				read(replacement),
			],
			{
				recreate: true,
				verificationTimeoutMs: 2_000,
				logger: { info: () => {}, warn: (message) => warnings.push(message) },
			},
		);
		expect(await result).toMatchObject({
			action: "recreated",
			webhook: { id: "wh_new", verified: false },
			deleted: [],
			retained: [oldId],
		});
		expect(methods(fake)).not.toContain("DELETE");
		expect(warnings.join(" ")).toContain("deleted nothing");
	});

	it("keeps polling past a read that fails for now, and deletes once the replacement verifies", async () => {
		const failed: FakeRoute = route("GET", "/v1/webhooks/wh_new", new TypeError("fetch failed"));
		const { fake, result } = ensure(
			[
				listed(verifiedWebhook),
				created(replacement),
				failed,
				failed,
				failed,
				read({ ...replacement, verified: true }),
				deleted(oldId),
			],
			{ recreate: true },
		);
		expect(await result).toMatchObject({ deleted: [oldId], retained: [] });
		expect(fake.pending()).toEqual([]);
	});

	it("stops waiting and deletes nothing when the rotation's new webhook can no longer be read", async () => {
		const sleeps: number[] = [];
		const { fake, result } = ensure(
			[
				listed(verifiedWebhook),
				created(replacement),
				read({ type: "record_not_found", message: "Object not found" }, 404),
			],
			{
				recreate: true,
				sleep: async (ms) => {
					sleeps.push(ms);
				},
			},
		);
		expect(await result).toMatchObject({ deleted: [], retained: [oldId] });
		// The first read comes before any sleep, and its 404 ends the wait.
		expect(sleeps).toEqual([]);
		expect(methods(fake)).not.toContain("DELETE");
	});

	it("counts a rotation's 404 deletes as deleted and keeps a webhook whose delete is refused", async () => {
		const { result } = ensure(
			[
				listed(
					...["wh_gone", "wh_missing", "wh_refused"].map((id) => ({ ...verifiedWebhook, id })),
				),
				created({ ...verifiedWebhook, id: "wh_new" }),
				deleted("wh_gone", 404, { type: "record_not_found", message: "Not found" }),
				deleted("wh_missing", 404, {}),
				deleted("wh_refused", 403, { type: "authentication_error", message: "Forbidden" }),
			],
			{ recreate: true },
		);
		expect(await result).toMatchObject({
			action: "recreated",
			deleted: ["wh_gone", "wh_missing"],
			retained: ["wh_refused"],
		});
	});

	it("follows pagination", async () => {
		const { result } = ensure([
			route("GET", "/v1/webhooks?page=1", list([], 2)),
			route("GET", "/v1/webhooks?page=2", list([verifiedWebhook], null, 2)),
		]);
		expect((await result).action).toBe("reused");
	});

	it("reads a listing without pagination meta as one page", async () => {
		const { fake, result } = ensure([
			route("GET", "/v1/webhooks?page=1", { webhooks: [verifiedWebhook] }),
		]);
		expect((await result).action).toBe("reused");
		expect(fake.calls).toHaveLength(1);
	});

	it.each(
		named([
			{
				name: "a list that ends early",
				pages: [{ current_page: 1, next_page: null, total_pages: 2 }],
				error: /page 1 names no next page, but reports 2 pages/,
			},
			{
				name: "a list that jumps over a page",
				pages: [{ current_page: 1, next_page: 3, total_pages: 3 }],
				error: /webhook listing is incomplete: page 1 names page 3/,
			},
			{
				name: "a page that answers as another page",
				pages: [
					{ current_page: 1, next_page: 2 },
					{ current_page: 3, next_page: null },
				],
				error: /webhook listing is incomplete: asked for page 2, got page 3/,
			},
		]),
	)("creates no webhook on %s", async (_, { pages, error }) => {
		const { fake, result } = ensure(
			pages.map((meta, index) =>
				route("GET", `/v1/webhooks?page=${index + 1}`, { webhooks: [], meta }),
			),
		);
		await expect(result).rejects.toThrow(error);
		expect(methods(fake)).not.toContain("POST");
	});

	it("passes custom events and builds its own client from a secret key", async () => {
		const fake = fakeFetch([listed(), created({ ...verifiedWebhook, events: ["payment_paid"] })]);
		await ensureMoyasarWebhook({
			url,
			sharedSecret: "s3cret",
			events: ["payment_paid", "payment_paid"],
			secretKey: TEST_SECRET_KEY,
			baseUrl: BASE_URL,
			fetch: fake.fetch,
		});
		expect(fake.calls[1]?.body).toMatchObject({ events: ["payment_paid"] });
		expect(fake.calls[0]?.headers.authorization).toBe(
			`Basic ${Buffer.from(`${TEST_SECRET_KEY}:`).toString("base64")}`,
		);
	});

	it.each([
		[{ url: "http://merchant.example/hook", sharedSecret: "s" }, /HTTPS/],
		[{ url: "not a url", sharedSecret: "s" }, /absolute HTTPS/],
		[{ url, sharedSecret: " " }, /sharedSecret/],
		[{ url, sharedSecret: "s" }, /client` or `secretKey/],
		[{ url, sharedSecret: "s", events: [], secretKey: TEST_SECRET_KEY }, /events cannot be empty/],
		[
			{ url, sharedSecret: "s", verificationTimeoutMs: -1, secretKey: TEST_SECRET_KEY },
			/verificationTimeoutMs/,
		],
	])("validates its options: %j", async (options, message) => {
		await expect(ensureMoyasarWebhook(options)).rejects.toThrow(message);
	});

	describe("rotation deadline", () => {
		const verified = { ...replacement, verified: true };

		/** A rotation whose reads of the replacement answer `reads` in turn, each after `beforeRead`. */
		function rotation(reads: MoyasarWebhook[], beforeRead: () => unknown = () => {}) {
			const { fake, client } = routed(
				[
					listed(verifiedWebhook),
					created(replacement),
					...reads.map((body) => read(body)),
					deleted(oldId),
				],
				(requested) => (requested.endsWith("/v1/webhooks/wh_new") ? beforeRead() : undefined),
			);
			const run = (options: Partial<EnsureMoyasarWebhookOptions>) =>
				ensureMoyasarWebhook({ client, url, sharedSecret: "new", recreate: true, ...options });
			return { fake, run };
		}

		/** A clock that only moves when a read or a sleep spends time. */
		function clock() {
			let elapsed = 0;
			const spend = (ms: number) => {
				elapsed += ms;
			};
			return {
				spend,
				now: () => new Date(2_000_000_000_000 + elapsed),
				sleep: async (ms: number) => spend(ms),
			};
		}

		it("still deletes once the replacement verifies within the deadline, reads included", async () => {
			const time = clock();
			const { run } = rotation([replacement, verified], () => time.spend(400));
			const result = await run({ verificationTimeoutMs: 3000, now: time.now, sleep: time.sleep });
			expect(result.deleted).toEqual([oldId]);
		});

		it("deletes nothing when the verified read itself returns after the deadline", async () => {
			const time = clock();
			const { run } = rotation([verified], () => time.spend(5000));
			const result = await run({ verificationTimeoutMs: 3000, now: time.now, sleep: time.sleep });
			expect(result).toMatchObject({ deleted: [], retained: [oldId] });
		});

		it("bounds rotation wait when the last webhook read is still in flight", async () => {
			vi.useFakeTimers();
			try {
				const { run } = rotation(
					[verified],
					() => new Promise((resolve) => setTimeout(resolve, 6000)),
				);
				let finished = false;
				const done = run({ verificationTimeoutMs: 2000 }).then((result) => {
					finished = true;
					return result;
				});
				await vi.advanceTimersByTimeAsync(2001);
				const finishedAtDeadline = finished;
				await vi.advanceTimersByTimeAsync(6000);
				expect(await done).toMatchObject({ deleted: [], retained: [oldId] });
				expect(finishedAtDeadline).toBe(true);
			} finally {
				vi.useRealTimers();
			}
		});

		it("a positive half-second verification wait checks a replacement that verified after create", async () => {
			vi.useFakeTimers();
			try {
				const { run } = rotation([verified]);
				const done = run({ verificationTimeoutMs: 500 });
				await vi.advanceTimersByTimeAsync(500);
				expect((await done).deleted).toEqual([oldId]);
			} finally {
				vi.useRealTimers();
			}
		});

		it("makes no verification read for a zero budget", async () => {
			const { fake, run } = rotation([verified]);
			expect(await run({ verificationTimeoutMs: 0 })).toMatchObject({
				deleted: [],
				retained: [oldId],
			});
			expect(sent(fake)).not.toContain("GET /v1/webhooks/wh_new");
		});
	});

	describe("setup and rotation interleave safely", () => {
		/** An account whose list, read and delete share one map, so concurrent calls see each other. */
		function account(onCreate: (webhooks: Map<string, MoyasarWebhook>) => Promise<MoyasarWebhook>) {
			const webhooks = new Map([[oldId, verifiedWebhook]]);
			const client = new MoyasarClient({
				secretKey: TEST_SECRET_KEY,
				baseUrl: BASE_URL,
				fetch: async (input, init) => {
					const method = init?.method ?? "GET";
					const id = new URL(String(input)).pathname.split("/")[3];
					if (method === "POST") return Response.json(await onCreate(webhooks));
					if (!id) return Response.json(list([...webhooks.values()]));
					if (method === "DELETE") {
						webhooks.delete(id);
						return Response.json(apiBody("webhook-deleted"));
					}
					const webhook = webhooks.get(id);
					return webhook
						? Response.json(webhook)
						: Response.json(
								{ type: "record_not_found", message: "Object not found" },
								{ status: 404 },
							);
				},
			});
			return { client, webhooks };
		}

		it("ends with only the rotation's webhook once it verifies, while the overlapping boot deletes nothing", async () => {
			const next = { ...verifiedWebhook, id: "wh_next", verified: false };
			let boot: EnsureMoyasarWebhookResult | undefined;
			const { client, webhooks } = account(async (webhooks) => {
				webhooks.set(next.id, { ...next, created_at: new Date().toISOString() });
				boot = await ensureMoyasarWebhook({ client, url, sharedSecret: "new-secret" });
				// The engine's handshake verifies the new webhook while the rotation waits.
				webhooks.set(next.id, { ...next, verified: true });
				return next;
			});
			const result = await ensureMoyasarWebhook({
				client,
				url,
				sharedSecret: "new-secret",
				recreate: true,
				sleep: noSleep,
			});
			expect(boot).toMatchObject({
				action: "reused",
				webhook: { id: oldId },
				deleted: [],
				retained: [next.id],
			});
			expect(result).toMatchObject({ webhook: { id: next.id }, deleted: [oldId], retained: [] });
			expect([...webhooks.keys()]).toEqual([next.id]);
		});

		it("leaves a verified webhook when two rotations overlap", async () => {
			const first = { ...verifiedWebhook, id: "wh_first", verified: false };
			const second = { ...verifiedWebhook, id: "wh_second", verified: true };
			const options = { url, sharedSecret: "new-secret", recreate: true, sleep: noSleep };
			let creates = 0;
			const { client, webhooks } = account(async (webhooks) => {
				if (creates++ > 0) {
					webhooks.set(second.id, { ...second, created_at: new Date().toISOString() });
					return second;
				}
				webhooks.set(first.id, { ...first, created_at: new Date(Date.now() - 1000).toISOString() });
				// A second rotation lists the first one's new webhook and replaces it.
				await ensureMoyasarWebhook({ client, ...options });
				return first;
			});
			const result = await ensureMoyasarWebhook({ client, ...options });
			// The first rotation's webhook is gone, so it stops waiting and deletes nothing more.
			expect(result).toMatchObject({ webhook: { id: first.id }, deleted: [] });
			expect([...webhooks.keys()]).toEqual([second.id]);
			expect(webhooks.get(second.id)?.verified).toBe(true);
		});
	});

	describe("a replacement must be the webhook requested before old ones go", () => {
		const current = { ...verifiedWebhook, events: ["payment_failed"] };

		it.each(
			named([
				{
					name: "answers for another URL",
					answer: {
						...current,
						id: "other",
						url: "https://other.invalid/hook",
						events: ["payment_paid"],
					},
					recreate: true,
					mismatch: "it is registered for another URL",
				},
				{
					name: "reuses the old webhook's ID",
					answer: { ...current, events: ["payment_paid"], verified: true },
					recreate: false,
					mismatch: `its ID ${current.id} is an existing webhook's`,
				},
				{
					name: "misses an event",
					answer: { ...current, id: "fresh", events: ["payment_failed"], verified: true },
					recreate: false,
					mismatch: "it does not cover payment_paid",
				},
				{
					name: "uses another HTTP method",
					answer: {
						...current,
						id: "fresh",
						http_method: "put",
						events: ["payment_paid"],
						verified: true,
					},
					recreate: false,
					mismatch: "it uses HTTP put, not POST",
				},
			]),
		)("deletes nothing when the create %s", async (_, { answer, recreate, mismatch }) => {
			const { fake, result } = ensure([listed(current), created(answer)], {
				events: ["payment_paid"],
				recreate,
			});
			await expect(result).rejects.toThrow(
				`the webhook create answered with a webhook that is not the one requested (${mismatch}); no webhook was deleted`,
			);
			expect(methods(fake)).not.toContain("DELETE");
		});

		it("deletes nothing when the verification read describes another webhook", async () => {
			const fresh = { ...current, id: "fresh", events: ["payment_paid"], verified: false };
			const { fake, result } = ensure(
				[
					listed(current),
					created(fresh),
					read({ ...fresh, url: "https://other.invalid/hook", verified: true }, 200, "fresh"),
				],
				{ events: ["payment_paid"] },
			);
			await expect(result).rejects.toThrow(
				/verification read answered with a webhook that is not the one requested/,
			);
			expect(methods(fake)).not.toContain("DELETE");
		});
	});
});
