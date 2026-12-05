import * as crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { PaymentPluginError, PaymentProviderError } from "../../../../src/payments/core/errors";
import {
	ensureMoyasarWebhook,
	handleMoyasarWebhookHandshake,
	MOYASAR_ORDER_WEBHOOK_EVENTS,
	MoyasarClient,
	type MoyasarWebhook,
	type MoyasarWebhookList,
	moyasarSecretsEqual,
	readMoyasarHandshakeCode,
	verifyMoyasarWebhook,
} from "../../../../src/payments/providers/moyasar";
import {
	apiBody,
	apiFixture,
	BASE_URL,
	FIXTURE_WEBHOOK_SECRET,
	fakeFetch,
	TEST_SECRET_KEY,
	webhookFixture,
	webhookRequest,
} from "./helpers";

vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

const config = { secret: FIXTURE_WEBHOOK_SECRET, live: false };

describe("moyasarSecretsEqual", () => {
	it("accepts equal secrets and rejects different ones", () => {
		expect(moyasarSecretsEqual("abc123", "abc123")).toBe(true);
		expect(moyasarSecretsEqual("abc124", "abc123")).toBe(false);
		expect(moyasarSecretsEqual("", "abc123")).toBe(false);
	});

	it("never throws on a length mismatch (timingSafeEqual alone would raise RangeError)", () => {
		expect(() => moyasarSecretsEqual("a", "a much longer secret")).not.toThrow();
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

	it("accepts a recorded delivery and returns a sanitized payload with the event id", () => {
		const result = verifyMoyasarWebhook(webhookRequest(paid), config);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.deliveryId).toBe("d156f7e8-9cf7-443f-869b-06f086cca171");
		expect(result.eventType).toBe("payment_paid");
		expect(result.payload).not.toHaveProperty("secret_token");
		expect(JSON.stringify(result.payload)).not.toContain(FIXTURE_WEBHOOK_SECRET);
		expect(result.handshake).toBeUndefined();
	});

	it("accepts the header alone or the body secret alone", () => {
		const body = JSON.parse(paid.rawBody) as Record<string, unknown>;
		const { secret_token: _secret, ...withoutBodySecret } = body;
		expect(
			verifyMoyasarWebhook(
				webhookRequest(paid, { rawBody: JSON.stringify(withoutBodySecret) }),
				config,
			).ok,
		).toBe(true);
		expect(
			verifyMoyasarWebhook(webhookRequest(paid, { headers: { "x-event-secret": null } }), config)
				.ok,
		).toBe(true);
	});

	it("requires both to match when both are present", () => {
		const wrongHeader = verifyMoyasarWebhook(
			webhookRequest(paid, { headers: { "x-event-secret": "wrong" } }),
			config,
		);
		expect(wrongHeader).toEqual({ ok: false, reason: "webhook secret mismatch" });
		const body = { ...(JSON.parse(paid.rawBody) as object), secret_token: "wrong" };
		const wrongBody = verifyMoyasarWebhook(
			webhookRequest(paid, { rawBody: JSON.stringify(body) }),
			config,
		);
		expect(wrongBody).toEqual({ ok: false, reason: "webhook secret mismatch" });
	});

	it("rejects a delivery without any secret", () => {
		const body = JSON.parse(paid.rawBody) as Record<string, unknown>;
		delete body.secret_token;
		const result = verifyMoyasarWebhook(
			webhookRequest(paid, { headers: { "x-event-secret": null }, rawBody: JSON.stringify(body) }),
			config,
		);
		expect(result).toEqual({ ok: false, reason: "missing webhook secret" });
	});

	it("rejects a secret with a different length without throwing", () => {
		const result = verifyMoyasarWebhook(
			webhookRequest(paid, { headers: { "x-event-secret": `${FIXTURE_WEBHOOK_SECRET}x` } }),
			config,
		);
		expect(result.ok).toBe(false);
	});

	it("rejects a non-string secret_token", () => {
		const body = { ...(JSON.parse(paid.rawBody) as object), secret_token: 12345 };
		const result = verifyMoyasarWebhook(
			webhookRequest(paid, { rawBody: JSON.stringify(body) }),
			config,
		);
		expect(result).toEqual({ ok: false, reason: "webhook secret_token is not a string" });
	});

	it("rejects when no secret is configured", () => {
		expect(verifyMoyasarWebhook(webhookRequest(paid), { secret: "" }).ok).toBe(false);
	});

	it("rejects malformed bodies", () => {
		expect(verifyMoyasarWebhook(webhookRequest(paid, { rawBody: "{not json" }), config)).toEqual({
			ok: false,
			reason: "body is not valid JSON",
		});
		expect(verifyMoyasarWebhook(webhookRequest(paid, { rawBody: "[1,2]" }), config)).toEqual({
			ok: false,
			reason: "body is not a JSON object",
		});
		const noId = { secret_token: FIXTURE_WEBHOOK_SECRET, type: "payment_paid", live: false };
		expect(
			verifyMoyasarWebhook(webhookRequest(paid, { rawBody: JSON.stringify(noId) }), config).ok,
		).toBe(false);
	});

	it("rejects an X-Event-Id that disagrees with the body", () => {
		const result = verifyMoyasarWebhook(
			webhookRequest(paid, { headers: { "x-event-id": "another-event" } }),
			config,
		);
		expect(result).toEqual({ ok: false, reason: "X-Event-Id does not match the event id" });
	});

	it("rejects a live/test mismatch and a missing live flag", () => {
		expect(verifyMoyasarWebhook(webhookRequest(paid), { ...config, live: true }).ok).toBe(false);
		const body = JSON.parse(paid.rawBody) as Record<string, unknown>;
		delete body.live;
		expect(
			verifyMoyasarWebhook(webhookRequest(paid, { rawBody: JSON.stringify(body) }), config),
		).toEqual({ ok: false, reason: "webhook event has no live flag" });
		// Without a configured mode, the flag is not compared.
		expect(verifyMoyasarWebhook(webhookRequest(paid), { secret: FIXTURE_WEBHOOK_SECRET }).ok).toBe(
			true,
		);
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
	const payload = {
		id: "evt_1",
		type: "webhook_verification",
		data: { webhook_id: "wh_1" },
	};

	function setup(verify: (id: string, code: string) => Promise<unknown>) {
		const handshake = { webhookId: "wh_1", code: "482913" };
		const client = { verifyWebhookEndpoint: vi.fn(verify) } as unknown as Pick<
			MoyasarClient,
			"verifyWebhookEndpoint"
		>;
		return { handshake, client };
	}

	it("ignores ordinary events", async () => {
		const { handshake, client } = setup(async () => ({}));
		const result = await handleMoyasarWebhookHandshake(
			{ id: "evt_2", type: "payment_paid" },
			{ client, handshake, autoVerify: true },
		);
		expect(result).toEqual({ handled: false });
		expect(client.verifyWebhookEndpoint).not.toHaveBeenCalled();
	});

	it("posts the passed-through code back and reports success without the code", async () => {
		const { client } = setup(async () => apiBody("webhook-verify-ok"));
		const fetched = { ...payload, data: { webhook_id: "fce22ac1-fb01-4d7f-b7f8-77a80cfb2d67" } };
		const result = await handleMoyasarWebhookHandshake(fetched, {
			client,
			handshake: { webhookId: "fce22ac1-fb01-4d7f-b7f8-77a80cfb2d67", code: "482913" },
			autoVerify: true,
		});
		expect(client.verifyWebhookEndpoint).toHaveBeenCalledWith(
			"fce22ac1-fb01-4d7f-b7f8-77a80cfb2d67",
			"482913",
		);
		expect(result.handled).toBe(true);
		expect(result.detail).not.toContain("482913");
	});

	it("swallows the event without posting when autoVerify is off", async () => {
		const { handshake, client } = setup(async () => ({}));
		const warnings: string[] = [];
		const result = await handleMoyasarWebhookHandshake(payload, {
			client,
			handshake,
			autoVerify: false,
			logger: { info: () => {}, warn: (msg) => warnings.push(msg) },
		});
		expect(result.handled).toBe(true);
		expect(client.verifyWebhookEndpoint).not.toHaveBeenCalled();
		expect(warnings[0]).toContain("verify it manually");
	});

	it("fails when the code was not passed through", async () => {
		const { client } = setup(async () => ({}));
		await expect(
			handleMoyasarWebhookHandshake(payload, {
				client,
				handshake: undefined,
				autoVerify: true,
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_HANDSHAKE_FAILED" });
	});

	it("fails when the payload names another webhook than the code", async () => {
		const { handshake, client } = setup(async () => ({}));
		await expect(
			handleMoyasarWebhookHandshake(
				{ ...payload, data: { webhook_id: "wh_other" } },
				{ client, handshake, autoVerify: true },
			),
		).rejects.toBeInstanceOf(PaymentPluginError);
		expect(client.verifyWebhookEndpoint).not.toHaveBeenCalled();
	});

	it("treats webhook_already_verified as success", async () => {
		const { handshake, client } = setup(async () => {
			throw new PaymentProviderError("moyasar", "Webhook already verified", {
				status: 400,
				providerCode: "webhook_already_verified",
				rejected: true,
			});
		});
		const result = await handleMoyasarWebhookHandshake(payload, {
			client,
			handshake,
			autoVerify: true,
		});
		expect(result).toEqual({ handled: true, detail: "webhook wh_1 was already verified" });
	});

	it("maps a wrong or expired code to WEBHOOK_HANDSHAKE_FAILED", async () => {
		const { handshake, client } = setup(async () => {
			throw new PaymentProviderError("moyasar", "Verification code is incorrect", {
				status: 400,
				providerCode: "webhook_verification_invalid",
				rejected: true,
			});
		});
		await expect(
			handleMoyasarWebhookHandshake(payload, { client, handshake, autoVerify: true }),
		).rejects.toMatchObject({
			code: "WEBHOOK_HANDSHAKE_FAILED",
			message: expect.stringContaining("Verification code is incorrect"),
		});
	});

	it("fails when Moyasar does not confirm the verification", async () => {
		const { handshake, client } = setup(async () => ({ id: "wh_1", verified: false }));
		await expect(
			handleMoyasarWebhookHandshake(payload, { client, handshake, autoVerify: true }),
		).rejects.toMatchObject({ code: "WEBHOOK_HANDSHAKE_FAILED" });
	});
});

describe("ensureMoyasarWebhook", () => {
	const url = "https://merchant.example/api/auth/gcc-payments/webhooks/moyasar";
	const events = [...MOYASAR_ORDER_WEBHOOK_EVENTS];
	const verifiedWebhook: MoyasarWebhook = { ...apiBody<MoyasarWebhook>("webhook-verify-ok"), url };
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

	function client(routes: Parameters<typeof fakeFetch>[0]) {
		const fake = fakeFetch(routes);
		return {
			fake,
			client: new MoyasarClient({
				secretKey: TEST_SECRET_KEY,
				baseUrl: BASE_URL,
				fetch: fake.fetch,
			}),
		};
	}

	it("reuses a verified webhook that already has every event", async () => {
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([verifiedWebhook]) },
		]);
		const result = await ensureMoyasarWebhook({ url, sharedSecret: "s3cret", client: c });
		expect(result).toMatchObject({ action: "reused", verificationResent: false });
		expect(fake.calls).toHaveLength(1);
	});

	it("creates a webhook with the order events when none matches", async () => {
		const created = { ...apiBody<Record<string, unknown>>("webhook-created"), url, events };
		const { fake, client: c } = client([
			{
				method: "GET",
				path: "/v1/webhooks?page=1",
				body: list([{ ...verifiedWebhook, url: "https://other.example/hook" }]),
			},
			{ method: "POST", path: "/v1/webhooks", body: created },
		]);
		const result = await ensureMoyasarWebhook({ url, sharedSecret: "s3cret", client: c });
		expect(result.action).toBe("created");
		expect(fake.calls[1]?.body).toEqual({
			http_method: "post",
			url,
			shared_secret: "s3cret",
			events,
		});
	});

	/** Two minutes after the fixture webhook's creation: past Moyasar's resend throttle. */
	const later = () => new Date(Date.parse(String(verifiedWebhook.created_at)) + 120_000);
	const noSleep = async () => {};

	it("asks an unverified matching webhook to resend its verification", async () => {
		const unverified = { ...verifiedWebhook, verified: false, verified_at: null };
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([unverified]) },
			{
				method: "POST",
				path: `/v1/webhooks/${String(unverified.id)}/resend_verification`,
				body: { message: "ok" },
			},
		]);
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "s3cret",
			client: c,
			now: later,
		});
		expect(result).toMatchObject({ action: "reused", verificationResent: true, deleted: [] });
		expect(fake.pending()).toEqual([]);
	});

	it("does not resend for a webhook created under a minute ago (its first code may be in flight)", async () => {
		const unverified = { ...verifiedWebhook, verified: false, verified_at: null };
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([unverified]) },
		]);
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "s3cret",
			client: c,
			now: () => new Date(Date.parse(String(unverified.created_at)) + 30_000),
		});
		expect(result).toMatchObject({ action: "reused", verificationResent: false });
		expect(fake.calls).toHaveLength(1);
	});

	it("treats a throttled resend as another instance having just asked (recorded refusal)", async () => {
		const unverified = { ...verifiedWebhook, verified: false, verified_at: null };
		const throttled = apiFixture("webhook-resend-throttled");
		const { client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([unverified]) },
			{
				method: "POST",
				path: `/v1/webhooks/${String(unverified.id)}/resend_verification`,
				status: throttled.status,
				body: throttled.body,
			},
		]);
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "s3cret",
			client: c,
			now: later,
		});
		expect(result).toMatchObject({ action: "reused", verificationResent: false });
	});

	it("treats webhook_already_verified on resend as verified, and keeps the duplicates", async () => {
		const unverified = { ...verifiedWebhook, verified: false, verified_at: null };
		const duplicate = {
			...unverified,
			id: "wh_duplicate",
			created_at: "2026-12-01T09:00:00.000Z",
		};
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([duplicate, unverified]) },
			{
				method: "POST",
				path: `/v1/webhooks/${String(unverified.id)}/resend_verification`,
				status: 400,
				body: { type: "webhook_already_verified", message: "Webhook is already verified" },
			},
		]);
		const warnings: string[] = [];
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "s3cret",
			client: c,
			now: later,
			logger: { info: () => {}, warn: (message) => warnings.push(message) },
		});
		expect(result).toMatchObject({
			action: "reused",
			webhook: { id: unverified.id, verified: true },
			verificationResent: false,
			deleted: [],
			retained: ["wh_duplicate"],
		});
		expect(fake.pending()).toEqual([]);
		expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
		expect(warnings.join(" ")).toContain("wh_duplicate");
	});

	it("keeps the other same-URL webhooks, reported as retained, while the reused one is unverified", async () => {
		const unverified = { ...verifiedWebhook, verified: false, verified_at: null };
		const older = { ...unverified, id: "wh_older", created_at: "2026-12-01T09:00:00.000Z" };
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([older, unverified]) },
		]);
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "s3cret",
			client: c,
			now: () => new Date(Date.parse(String(unverified.created_at)) + 30_000),
		});
		expect(result).toMatchObject({
			action: "reused",
			webhook: { id: unverified.id },
			deleted: [],
			retained: ["wh_older"],
		});
		expect(fake.calls).toHaveLength(1);
	});

	it("still fails on other resend errors", async () => {
		const unverified = { ...verifiedWebhook, verified: false, verified_at: null };
		const { client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([unverified]) },
			{
				method: "POST",
				path: `/v1/webhooks/${String(unverified.id)}/resend_verification`,
				status: 401,
				body: { type: "authentication_error", message: "Invalid authorization credentials" },
			},
		]);
		await expect(
			ensureMoyasarWebhook({ url, sharedSecret: "s3cret", client: c, now: later }),
		).rejects.toBeInstanceOf(PaymentProviderError);
	});

	it("reuses the newest verified webhook and keeps same-URL duplicates (a routine setup never deletes)", async () => {
		const older = { ...verifiedWebhook, id: "wh_older", created_at: "2026-12-01T10:00:00.000Z" };
		const unverifiedDuplicate = {
			...verifiedWebhook,
			id: "wh_unverified",
			verified: false,
			created_at: "2026-12-01T09:00:00.000Z",
		};
		const { fake, client: c } = client([
			{
				method: "GET",
				path: "/v1/webhooks?page=1",
				body: list([older, unverifiedDuplicate, verifiedWebhook]),
			},
		]);
		const result = await ensureMoyasarWebhook({ url, sharedSecret: "s3cret", client: c });
		expect(result).toMatchObject({
			action: "reused",
			webhook: { id: verifiedWebhook.id },
			deleted: [],
			retained: ["wh_older", "wh_unverified"],
		});
		expect(fake.calls.map((call) => call.method)).toEqual(["GET"]);
	});

	it("keeps an old webhook a rotation could not delete in `retained` instead of failing", async () => {
		const { client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([verifiedWebhook]) },
			{ method: "POST", path: "/v1/webhooks", body: { ...verifiedWebhook, id: "wh_new" } },
			{
				method: "DELETE",
				path: `/v1/webhooks/${String(verifiedWebhook.id)}`,
				status: 403,
				body: { type: "authentication_error", message: "Forbidden" },
			},
		]);
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "rotated",
			client: c,
			recreate: true,
		});
		expect(result).toMatchObject({
			action: "recreated",
			deleted: [],
			retained: [verifiedWebhook.id],
		});
	});

	it("supersedes a same-URL webhook that misses events: create and wait for verification, keeping the old one", async () => {
		const partial = { ...verifiedWebhook, id: "wh_old", events: ["payment_paid"] };
		// Recorded: Moyasar accepts a second webhook for the same URL, so create can come first.
		const duplicate = apiBody<MoyasarWebhook>("webhook-created-duplicate-url");
		const created = { ...duplicate, id: "wh_new", url, events, verified: false };
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([partial]) },
			{ method: "POST", path: "/v1/webhooks", body: created },
			{ method: "GET", path: "/v1/webhooks/wh_new", body: created },
			{ method: "GET", path: "/v1/webhooks/wh_new", body: { ...created, verified: true } },
			{ method: "DELETE", path: "/v1/webhooks/wh_old", body: apiBody("webhook-deleted") },
		]);
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "s3cret",
			client: c,
			sleep: noSleep,
		});
		expect(result).toMatchObject({
			action: "recreated",
			webhook: { id: "wh_new", verified: true },
			deleted: [],
			retained: ["wh_old"],
		});
		expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			"GET /v1/webhooks?page=1",
			"POST /v1/webhooks",
			"GET /v1/webhooks/wh_new",
			"GET /v1/webhooks/wh_new",
		]);
	});

	it("keeps the superseded webhook even when Moyasar creates the new one verified", async () => {
		const partial = { ...verifiedWebhook, id: "wh_old", events: ["payment_paid"] };
		const created = { ...verifiedWebhook, id: "wh_new", events, verified: true };
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([partial]) },
			{ method: "POST", path: "/v1/webhooks", body: created },
		]);
		const sleep = async () => {
			throw new Error("must not wait for a webhook that is already verified");
		};
		const result = await ensureMoyasarWebhook({ url, sharedSecret: "s3cret", client: c, sleep });
		expect(result).toMatchObject({ action: "recreated", deleted: [], retained: ["wh_old"] });
		expect(fake.calls.map((call) => call.method)).toEqual(["GET", "POST"]);
	});

	it("keeps the old webhook when the replacement is not verified in time", async () => {
		const partial = { ...verifiedWebhook, id: "wh_old", events: ["payment_paid"] };
		const created = { ...verifiedWebhook, id: "wh_new", verified: false };
		const sleeps: number[] = [];
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([partial]) },
			{ method: "POST", path: "/v1/webhooks", body: created },
			{ method: "GET", path: "/v1/webhooks/wh_new", body: created },
			{ method: "GET", path: "/v1/webhooks/wh_new", status: 404, body: {} },
		]);
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "s3cret",
			client: c,
			verificationTimeoutMs: 1_500,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		expect(result).toMatchObject({
			action: "recreated",
			webhook: { id: "wh_new" },
			deleted: [],
			retained: ["wh_old"],
		});
		// The first read comes before any sleep: unverified, one pause, then the 404 ends the wait.
		expect(sleeps).toEqual([1_000]);
		expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
	});

	it("leaves the old webhook untouched when the create fails", async () => {
		const partial = { ...verifiedWebhook, id: "wh_old", events: ["payment_paid"] };
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([partial]) },
			{
				method: "POST",
				path: "/v1/webhooks",
				status: 400,
				body: { type: "validation_error", message: "Data validation failed" },
			},
		]);
		await expect(
			ensureMoyasarWebhook({ url, sharedSecret: "s3cret", client: c, sleep: noSleep }),
		).rejects.toBeInstanceOf(PaymentProviderError);
		expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
	});

	it("recreates on request, e.g. after rotating the secret: create first, then delete the old ones", async () => {
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([verifiedWebhook]) },
			{ method: "POST", path: "/v1/webhooks", body: { ...verifiedWebhook, id: "wh_new" } },
			{
				method: "DELETE",
				path: `/v1/webhooks/${String(verifiedWebhook.id)}`,
				body: apiBody("webhook-deleted"),
			},
		]);
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "rotated",
			client: c,
			recreate: true,
		});
		expect(result).toMatchObject({ action: "recreated", deleted: [verifiedWebhook.id] });
		expect(fake.calls.map((call) => call.method)).toEqual(["GET", "POST", "DELETE"]);
		expect(fake.calls[1]?.body).toMatchObject({ shared_secret: "rotated" });
	});

	it("rotates in order: create, wait for verification, then delete only the webhooks listed before", async () => {
		const created = { ...verifiedWebhook, id: "wh_new", verified: false };
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([verifiedWebhook]) },
			{ method: "POST", path: "/v1/webhooks", body: created },
			{ method: "GET", path: "/v1/webhooks/wh_new", body: created },
			{ method: "GET", path: "/v1/webhooks/wh_new", body: { ...created, verified: true } },
			{
				method: "DELETE",
				path: `/v1/webhooks/${String(verifiedWebhook.id)}`,
				body: apiBody("webhook-deleted"),
			},
		]);
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "rotated",
			client: c,
			recreate: true,
			sleep: noSleep,
		});
		expect(result).toMatchObject({
			action: "recreated",
			webhook: { id: "wh_new", verified: true },
			deleted: [verifiedWebhook.id],
			retained: [],
		});
		expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			"GET /v1/webhooks?page=1",
			"POST /v1/webhooks",
			"GET /v1/webhooks/wh_new",
			"GET /v1/webhooks/wh_new",
			`DELETE /v1/webhooks/${String(verifiedWebhook.id)}`,
		]);
	});

	it("deletes nothing on rotation when the new webhook is not verified in time, and says so", async () => {
		const created = { ...verifiedWebhook, id: "wh_new", verified: false };
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([verifiedWebhook]) },
			{ method: "POST", path: "/v1/webhooks", body: created },
			{ method: "GET", path: "/v1/webhooks/wh_new", body: created },
			{ method: "GET", path: "/v1/webhooks/wh_new", body: created },
		]);
		const warnings: string[] = [];
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "rotated",
			client: c,
			recreate: true,
			verificationTimeoutMs: 2_000,
			sleep: noSleep,
			logger: { info: () => {}, warn: (message) => warnings.push(message) },
		});
		expect(result).toMatchObject({
			action: "recreated",
			webhook: { id: "wh_new", verified: false },
			deleted: [],
			retained: [verifiedWebhook.id],
		});
		expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
		expect(warnings.join(" ")).toContain("deleted nothing");
	});

	it("stops waiting and deletes nothing when the rotation's new webhook can no longer be read", async () => {
		const created = { ...verifiedWebhook, id: "wh_new", verified: false };
		const sleeps: number[] = [];
		const { fake, client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([verifiedWebhook]) },
			{ method: "POST", path: "/v1/webhooks", body: created },
			{
				method: "GET",
				path: "/v1/webhooks/wh_new",
				status: 404,
				body: { type: "record_not_found", message: "Object not found" },
			},
		]);
		const result = await ensureMoyasarWebhook({
			url,
			sharedSecret: "rotated",
			client: c,
			recreate: true,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		expect(result).toMatchObject({ deleted: [], retained: [verifiedWebhook.id] });
		// The first read comes before any sleep, and its 404 ends the wait.
		expect(sleeps).toEqual([]);
		expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
	});

	it("follows pagination", async () => {
		const { client: c } = client([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([], 2) },
			{ method: "GET", path: "/v1/webhooks?page=2", body: list([verifiedWebhook], null, 2) },
		]);
		const result = await ensureMoyasarWebhook({ url, sharedSecret: "s3cret", client: c });
		expect(result.action).toBe("reused");
	});

	it("passes custom events and builds its own client from a secret key", async () => {
		const fake = fakeFetch([
			{ method: "GET", path: "/v1/webhooks?page=1", body: list([]) },
			{
				method: "POST",
				path: "/v1/webhooks",
				body: { ...verifiedWebhook, events: ["payment_paid"] },
			},
		]);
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

	/** A client whose webhook calls are spies; only `listWebhooks` answers until a test mocks more. */
	function spied(listed: MoyasarWebhook[] = [verifiedWebhook], meta?: MoyasarWebhookList["meta"]) {
		const { client: c } = client([]);
		vi.spyOn(c, "listWebhooks").mockResolvedValue({ webhooks: listed, meta });
		return c;
	}

	describe("rotation deadline", () => {
		const replacement = { ...verifiedWebhook, id: "wh_new", verified: false };

		function rotation(read: () => Promise<MoyasarWebhook>) {
			const c = spied();
			vi.spyOn(c, "createWebhook").mockResolvedValue(replacement);
			const get = vi.spyOn(c, "getWebhook").mockImplementation(read);
			const remove = vi.spyOn(c, "deleteWebhook").mockResolvedValue(undefined);
			return { c, get, remove };
		}

		/** A clock that only moves when a read or a sleep spends time. */
		function clock() {
			const state = { elapsed: 0 };
			return {
				state,
				now: () => new Date(2_000_000_000_000 + state.elapsed),
				sleep: async (ms: number) => {
					state.elapsed += ms;
				},
			};
		}

		it("still deletes once the replacement verifies within the deadline, reads included", async () => {
			const time = clock();
			const { c, remove } = rotation(async () => {
				time.state.elapsed += 400;
				return { ...replacement, verified: time.state.elapsed > 1000 };
			});
			const result = await ensureMoyasarWebhook({
				client: c,
				url,
				sharedSecret: "new",
				recreate: true,
				verificationTimeoutMs: 3000,
				now: time.now,
				sleep: time.sleep,
			});
			expect(remove).toHaveBeenCalledWith(verifiedWebhook.id);
			expect(result.deleted).toEqual([verifiedWebhook.id]);
		});

		it("deletes nothing when the verified read itself returns after the deadline", async () => {
			const time = clock();
			const { c, remove } = rotation(async () => {
				time.state.elapsed += 5000;
				return { ...replacement, verified: true };
			});
			const result = await ensureMoyasarWebhook({
				client: c,
				url,
				sharedSecret: "new",
				recreate: true,
				verificationTimeoutMs: 3000,
				now: time.now,
				sleep: time.sleep,
			});
			expect(remove).not.toHaveBeenCalled();
			expect(result.retained).toEqual([verifiedWebhook.id]);
		});

		it("bounds rotation wait when the last webhook read is still in flight", async () => {
			vi.useFakeTimers();
			try {
				const { c, remove } = rotation(async () => {
					await new Promise((resolve) => setTimeout(resolve, 6000));
					return { ...replacement, verified: true };
				});
				let finished = false;
				const run = ensureMoyasarWebhook({
					client: c,
					url,
					recreate: true,
					sharedSecret: "new",
					verificationTimeoutMs: 2000,
				}).then((result) => {
					finished = true;
					return result;
				});
				await vi.advanceTimersByTimeAsync(2001);
				const finishedAtDeadline = finished;
				await vi.advanceTimersByTimeAsync(6000);
				expect((await run).retained).toContain(verifiedWebhook.id);
				expect(remove).not.toHaveBeenCalled();
				expect(finishedAtDeadline).toBe(true);
			} finally {
				vi.useRealTimers();
			}
		});

		it("a positive half-second verification wait checks a replacement that verified after create", async () => {
			vi.useFakeTimers();
			try {
				const { c, get } = rotation(async () => ({ ...replacement, verified: true }));
				const run = ensureMoyasarWebhook({
					client: c,
					url,
					recreate: true,
					verificationTimeoutMs: 500,
					sharedSecret: "fixture-only",
				});
				await vi.advanceTimersByTimeAsync(500);
				const result = await run;
				expect(get).toHaveBeenCalled();
				expect(result.deleted).toEqual([verifiedWebhook.id]);
			} finally {
				vi.useRealTimers();
			}
		});

		it("makes no verification read for a zero budget", async () => {
			const { c, get, remove } = rotation(async () => ({ ...replacement, verified: true }));
			const result = await ensureMoyasarWebhook({
				client: c,
				url,
				recreate: true,
				verificationTimeoutMs: 0,
				sharedSecret: "fixture-only",
			});
			expect(get).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
			expect(result.retained).toEqual([verifiedWebhook.id]);
		});
	});

	describe("setup and rotation interleave safely", () => {
		/** Webhooks held in a map that list, delete and read share, so concurrent calls see each other. */
		function stateful() {
			const { client: c } = client([]);
			const webhooks = new Map([[verifiedWebhook.id, verifiedWebhook]]);
			vi.spyOn(c, "listWebhooks").mockImplementation(async () => ({
				webhooks: [...webhooks.values()],
				meta: { current_page: 1, next_page: null },
			}));
			vi.spyOn(c, "deleteWebhook").mockImplementation(async (id) => {
				webhooks.delete(id);
			});
			vi.spyOn(c, "getWebhook").mockImplementation(async (id) => {
				const webhook = webhooks.get(id);
				if (!webhook) {
					throw new PaymentProviderError("moyasar", "moyasar: Object not found", { status: 404 });
				}
				return webhook;
			});
			return { c, webhooks };
		}

		it("ends with only the rotation's webhook once it verifies, while the overlapping boot deletes nothing", async () => {
			const { c, webhooks } = stateful();
			const next = { ...verifiedWebhook, id: "wh_next", verified: false };
			const options = { client: c, url, sharedSecret: "new-secret" };
			let boot: Awaited<ReturnType<typeof ensureMoyasarWebhook>> | undefined;
			vi.spyOn(c, "createWebhook").mockImplementation(async () => {
				webhooks.set(next.id, { ...next, created_at: new Date().toISOString() });
				boot = await ensureMoyasarWebhook(options);
				// The engine's handshake verifies the new webhook while the rotation waits.
				webhooks.set(next.id, { ...next, verified: true });
				return next;
			});
			const result = await ensureMoyasarWebhook({ ...options, recreate: true, sleep: noSleep });
			expect(boot).toMatchObject({
				action: "reused",
				webhook: { id: verifiedWebhook.id },
				deleted: [],
				retained: [next.id],
			});
			expect(result).toMatchObject({
				webhook: { id: next.id },
				deleted: [verifiedWebhook.id],
				retained: [],
			});
			expect([...webhooks.keys()]).toEqual([next.id]);
		});

		it("leaves a verified webhook when two rotations overlap", async () => {
			const { c, webhooks } = stateful();
			const first = { ...verifiedWebhook, id: "wh_first", verified: false };
			const second = { ...verifiedWebhook, id: "wh_second", verified: true };
			const options = {
				client: c,
				url,
				sharedSecret: "new-secret",
				recreate: true,
				sleep: noSleep,
			};
			vi.spyOn(c, "createWebhook")
				.mockImplementationOnce(async () => {
					webhooks.set(first.id, {
						...first,
						created_at: new Date(Date.now() - 1000).toISOString(),
					});
					// A second rotation lists the first one's new webhook and replaces it.
					await ensureMoyasarWebhook(options);
					return first;
				})
				.mockImplementationOnce(async () => {
					webhooks.set(second.id, { ...second, created_at: new Date().toISOString() });
					return second;
				});
			const result = await ensureMoyasarWebhook(options);
			// The first rotation's webhook is gone, so it stops waiting and deletes nothing more.
			expect(result).toMatchObject({ webhook: { id: first.id }, deleted: [] });
			expect([...webhooks.keys()]).toEqual([second.id]);
			expect(webhooks.get(second.id)?.verified).toBe(true);
		});

		it("reports the 404 webhook as deleted and keeps a refused one", async () => {
			const gone = { ...verifiedWebhook, id: "wh_gone" };
			const missing = { ...verifiedWebhook, id: "wh_missing" };
			const refused = { ...verifiedWebhook, id: "wh_refused" };
			const c = spied([gone, missing, refused]);
			vi.spyOn(c, "createWebhook").mockResolvedValue({ ...verifiedWebhook, id: "wh_new" });
			vi.spyOn(c, "deleteWebhook").mockImplementation(async (id) => {
				if (id === gone.id) {
					throw new PaymentProviderError("moyasar", "Not found", {
						status: 404,
						providerCode: "record_not_found",
					});
				}
				if (id === missing.id)
					throw new PaymentProviderError("moyasar", "Not found", { status: 404 });
				throw new PaymentProviderError("moyasar", "Forbidden", { status: 403 });
			});
			const result = await ensureMoyasarWebhook({
				client: c,
				url,
				sharedSecret: "new",
				recreate: true,
			});
			expect(result.deleted).toEqual([gone.id, missing.id]);
			expect(result.retained).toEqual([refused.id]);
		});
	});

	describe("listing pages", () => {
		it("keeps Moyasar setup from creating a webhook on a prematurely terminal list", async () => {
			const c = spied([], { current_page: 1, next_page: null, total_pages: 2 });
			const create = vi.spyOn(c, "createWebhook");
			await expect(
				ensureMoyasarWebhook({ client: c, url, sharedSecret: "review" }),
			).rejects.toThrow(/page 1 names no next page, but reports 2 pages/);
			expect(create).not.toHaveBeenCalled();
		});

		it("refuses a webhook listing that jumps over a page", async () => {
			const c = spied([], { current_page: 1, next_page: 3, total_pages: 3 });
			const create = vi.spyOn(c, "createWebhook");
			await expect(
				ensureMoyasarWebhook({ client: c, url, sharedSecret: "review" }),
			).rejects.toThrow(/webhook listing is incomplete: page 1 names page 3/);
			expect(create).not.toHaveBeenCalled();
		});

		it("does not create a webhook when a listing page answers as another page", async () => {
			const c = spied([]);
			vi.spyOn(c, "listWebhooks")
				.mockResolvedValueOnce({ webhooks: [], meta: { current_page: 1, next_page: 2 } })
				.mockResolvedValueOnce({ webhooks: [], meta: { current_page: 3, next_page: null } });
			const create = vi.spyOn(c, "createWebhook");
			await expect(ensureMoyasarWebhook({ client: c, url, sharedSecret: "test" })).rejects.toThrow(
				/webhook listing is incomplete: asked for page 2, got page 3/,
			);
			expect(create).not.toHaveBeenCalled();
		});
	});

	describe("a replacement must be the webhook requested before old ones go", () => {
		const current = { ...verifiedWebhook, events: ["payment_failed"] };

		it("deletes nothing on recreate when the create answers for another URL", async () => {
			const c = spied([current]);
			vi.spyOn(c, "createWebhook").mockResolvedValue({
				...current,
				id: "other",
				url: "https://other.invalid/hook",
				events: ["payment_paid"],
			});
			const remove = vi.spyOn(c, "deleteWebhook");
			await expect(
				ensureMoyasarWebhook({
					client: c,
					url,
					events: ["payment_paid"],
					sharedSecret: "rotated",
					recreate: true,
				}),
			).rejects.toThrow(/not the one requested \(it is registered for another URL\)/);
			expect(remove).not.toHaveBeenCalled();
		});

		it("deletes nothing when the create reuses the old webhook's ID or misses an event", async () => {
			for (const answer of [
				{ ...current, events: ["payment_paid"], verified: true },
				{ ...current, id: "fresh", events: ["payment_failed"], verified: true },
				{ ...current, id: "fresh", http_method: "put", events: ["payment_paid"], verified: true },
			]) {
				const c = spied([current]);
				vi.spyOn(c, "createWebhook").mockResolvedValue(answer);
				const remove = vi.spyOn(c, "deleteWebhook");
				await expect(
					ensureMoyasarWebhook({ client: c, url, events: ["payment_paid"], sharedSecret: "test" }),
				).rejects.toThrow(/not the one requested/);
				expect(remove).not.toHaveBeenCalled();
			}
		});

		it("deletes nothing when the verification read describes another webhook", async () => {
			const c = spied([current]);
			const created = { ...current, id: "fresh", events: ["payment_paid"], verified: false };
			vi.spyOn(c, "createWebhook").mockResolvedValue(created);
			vi.spyOn(c, "getWebhook").mockResolvedValue({
				...created,
				url: "https://other.invalid/hook",
				verified: true,
			});
			const remove = vi.spyOn(c, "deleteWebhook");
			await expect(
				ensureMoyasarWebhook({
					client: c,
					url,
					events: ["payment_paid"],
					sharedSecret: "test",
					sleep: noSleep,
				}),
			).rejects.toThrow(/verification read answered with a webhook that is not the one requested/);
			expect(remove).not.toHaveBeenCalled();
		});
	});
});
