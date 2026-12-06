import { beforeEach, describe, expect, it, vi } from "vitest";

const { MockAPIError } = vi.hoisted(() => {
	class MockAPIError extends Error {
		public readonly code: string;
		public readonly data: { message?: string; code?: string } | undefined;
		public readonly errorCode: string | undefined;
		constructor(code: string, data?: { message?: string; code?: string }) {
			super(data?.message ?? code);
			this.name = "APIError";
			this.code = code;
			this.data = data;
			this.errorCode = data?.code;
		}
	}
	return { MockAPIError };
});

vi.mock("better-auth/api", () => ({
	APIError: MockAPIError,
	sessionMiddleware: vi.fn(),
	getSessionFromCtx: vi.fn(),
	createAuthEndpoint: vi.fn((path: string, config: unknown, handler: unknown) => ({
		path,
		config,
		handler,
	})),
}));

import { ensureConsumerForUser } from "../src/utils/ensure-consumer";
import { createTestStreamPayOptions, mockApiError } from "./utils/helpers";
import {
	createMockConsumer,
	createMockConsumerList,
	createMockContext,
	createMockStreamPayClient,
	createMockUser,
	type MockedStreamPayClient,
} from "./utils/mocks";

async function storedLink(ctx: ReturnType<typeof createMockContext>, userId: string) {
	const user = await ctx.context.adapter.findOne<{ streampayConsumerId?: string | null }>({
		model: "user",
		where: [{ field: "id", value: userId }],
	});
	return user?.streampayConsumerId ?? null;
}

function expectNoLinkWrite(ctx: ReturnType<typeof createMockContext>) {
	expect(ctx.context.adapter.update).not.toHaveBeenCalledWith(
		expect.objectContaining({
			model: "user",
			update: { streampayConsumerId: expect.any(String) },
		}),
	);
}

describe("lazy consumer provisioning (createConsumerOnSignUp: false)", () => {
	let mockClient: MockedStreamPayClient;

	beforeEach(() => {
		mockClient = createMockStreamPayClient();
		mockClient.listConsumers.mockResolvedValue(createMockConsumerList());
		mockClient.getPaymentUrl.mockImplementation((link) => link.url ?? null);
		vi.clearAllMocks();
	});

	describe("ensureConsumerForUser", () => {
		it("recovers an existing consumer by external_id without creating a new one", async () => {
			mockClient.listConsumers.mockResolvedValue(
				createMockConsumerList([createMockConsumer({ id: "cons_prior", external_id: "user-1" })]),
			);
			const options = createTestStreamPayOptions({ client: mockClient });
			const ctx = createMockContext();

			const result = await ensureConsumerForUser(options, ctx, {
				id: "user-1",
				email: "a@b.com",
			});

			expect(result).toEqual({ consumerId: "cons_prior", created: false });
			expect(mockClient.createConsumer).not.toHaveBeenCalled();
			expect(await storedLink(ctx, "user-1")).toBe("cons_prior");
		});

		it("rejects a recovered consumer linked to another local user", async () => {
			mockClient.listConsumers.mockResolvedValue(
				createMockConsumerList([createMockConsumer({ id: "cons_prior", external_id: "user-1" })]),
			);
			const options = createTestStreamPayOptions({ client: mockClient });
			const ctx = createMockContext();
			vi.mocked(ctx.context.adapter.findOne).mockResolvedValue({ id: "user-other" });

			await expect(
				ensureConsumerForUser(options, ctx, { id: "user-1", email: "a@b.com" }),
			).rejects.toMatchObject({
				code: "CONFLICT",
				errorCode: "STREAMPAY_CONSUMER_LINK_CONFLICT",
			});
			expectNoLinkWrite(ctx);
			expect(mockClient.createConsumer).not.toHaveBeenCalled();
		});

		it("creates a consumer with external_id and persists the id on the user row", async () => {
			mockClient.createConsumer.mockResolvedValue(
				createMockConsumer({ id: "cons_new", external_id: "user-1" }),
			);
			const options = createTestStreamPayOptions({ client: mockClient });
			const ctx = createMockContext();

			const result = await ensureConsumerForUser(options, ctx, {
				id: "user-1",
				email: "a@b.com",
				name: "Alpha",
			});

			expect(result).toEqual({ consumerId: "cons_new", created: true });
			expect(mockClient.createConsumer).toHaveBeenCalledWith(
				expect.objectContaining({
					email: "a@b.com",
					external_id: "user-1",
				}),
			);
			expect(await storedLink(ctx, "user-1")).toBe("cons_new");
		});

		it("handles DUPLICATE_CONSUMER via resolve-and-reuse when the existing consumer is stranded", async () => {
			mockClient.createConsumer.mockRejectedValue(
				mockApiError(
					409,
					{ error: { code: "DUPLICATE_CONSUMER", message: "dup" } },
					"POST",
					"/api/v2/consumers",
				),
			);
			mockClient.listConsumers.mockResolvedValue(
				createMockConsumerList([
					createMockConsumer({ id: "cons_stranded", email: "a@b.com", external_id: "" }),
				]),
			);
			const options = createTestStreamPayOptions({ client: mockClient });
			const ctx = createMockContext();

			const result = await ensureConsumerForUser(options, ctx, {
				id: "user-1",
				email: "a@b.com",
			});

			expect(result).toEqual({ consumerId: "cons_stranded", created: false });
			expect(await storedLink(ctx, "user-1")).toBe("cons_stranded");
		});

		it("fails closed when duplicate-consumer external_id backfill fails", async () => {
			mockClient.createConsumer.mockRejectedValue(
				mockApiError(409, { error: { code: "DUPLICATE_CONSUMER" } }),
			);
			mockClient.listConsumers.mockResolvedValue(
				createMockConsumerList([
					createMockConsumer({ id: "cons_stranded", email: "a@b.com", external_id: "" }),
				]),
			);
			mockClient.updateConsumer.mockRejectedValue(new Error("provider write failed"));
			const options = createTestStreamPayOptions({ client: mockClient });
			const ctx = createMockContext();

			await expect(
				ensureConsumerForUser(options, ctx, { id: "user-1", email: "a@b.com" }),
			).rejects.toMatchObject({
				code: "INTERNAL_SERVER_ERROR",
				errorCode: "STREAMPAY_CONSUMER_LINK_WRITE_FAILED",
			});
			expect(await storedLink(ctx, "user-1")).toBeNull();
			expect(ctx.context.adapter.update).toHaveBeenCalledWith({
				model: "user",
				where: [
					{ field: "id", value: "user-1" },
					{ field: "streampayConsumerId", value: "cons_stranded" },
				],
				update: { streampayConsumerId: null },
			});
		});

		it("handles DUPLICATE_CONSUMER when the existing consumer is already linked to the same user (idempotent)", async () => {
			mockClient.createConsumer.mockRejectedValue(
				mockApiError(409, { error: { code: "DUPLICATE_CONSUMER" } }, "POST", "/api/v2/consumers"),
			);
			mockClient.listConsumers.mockResolvedValue(
				createMockConsumerList([
					createMockConsumer({
						id: "cons_already",
						email: "a@b.com",
						external_id: "user-1",
					}),
				]),
			);
			const options = createTestStreamPayOptions({ client: mockClient });
			const ctx = createMockContext();

			const result = await ensureConsumerForUser(options, ctx, {
				id: "user-1",
				email: "a@b.com",
			});

			expect(result).toEqual({ consumerId: "cons_already", created: false });
		});

		it("carries the CONSUMER_DUPLICATE_LINKED structured code on the duplicate-linked rejection", async () => {
			mockClient.createConsumer.mockRejectedValue(
				mockApiError(409, { error: { code: "DUPLICATE_CONSUMER" } }, "POST", "/api/v2/consumers"),
			);
			mockClient.listConsumers.mockResolvedValue(
				createMockConsumerList([
					createMockConsumer({
						id: "cons_other",
						email: "a@b.com",
						external_id: "user-different",
					}),
				]),
			);
			const options = createTestStreamPayOptions({ client: mockClient });
			const ctx = createMockContext();

			await expect(
				ensureConsumerForUser(options, ctx, { id: "user-1", email: "a@b.com" }),
			).rejects.toMatchObject({
				code: "CONFLICT",
				errorCode: "CONSUMER_DUPLICATE_LINKED",
			});
		});

		it("surfaces the provider failure when recovery finds no customer", async () => {
			mockClient.createConsumer.mockRejectedValue(mockApiError(503, {}));
			const ctx = createMockContext();
			await expect(
				ensureConsumerForUser(createTestStreamPayOptions({ client: mockClient }), ctx, {
					id: "user-1",
					email: "a@b.com",
				}),
			).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
			expect(mockClient.listConsumers).toHaveBeenCalledTimes(2);
			expect(mockClient.createConsumer).toHaveBeenCalledTimes(1);
			expectNoLinkWrite(ctx);
		});

		it("recovers a lost creation response by exact external ID without another create", async () => {
			mockClient.createConsumer.mockRejectedValue(new TypeError("fetch failed"));
			mockClient.listConsumers
				.mockResolvedValueOnce(createMockConsumerList())
				.mockResolvedValueOnce(
					createMockConsumerList([
						createMockConsumer({ id: "cons_created", external_id: "user-1" }),
					]),
				);
			const ctx = createMockContext();
			const options = createTestStreamPayOptions({ client: mockClient });
			await expect(
				ensureConsumerForUser(options, ctx, { id: "user-1", email: "a@b.com" }),
			).resolves.toEqual({ consumerId: "cons_created", created: false });
			expect(mockClient.createConsumer).toHaveBeenCalledTimes(1);
			expect(await storedLink(ctx, "user-1")).toBe("cons_created");
		});

		it("fails closed when writing streampayConsumerId to the user row fails", async () => {
			mockClient.createConsumer.mockResolvedValue(createMockConsumer({ id: "cons_created" }));
			const options = createTestStreamPayOptions({ client: mockClient });
			const ctx = createMockContext();
			ctx.context.adapter.update = vi.fn().mockRejectedValue(new Error("db down"));

			await expect(
				ensureConsumerForUser(options, ctx, {
					id: "user-1",
					email: "a@b.com",
				}),
			).rejects.toMatchObject({
				code: "INTERNAL_SERVER_ERROR",
				errorCode: "STREAMPAY_CONSUMER_LINK_WRITE_FAILED",
			});
			expect(ctx.context.logger.error).toHaveBeenCalledWith(
				expect.stringContaining("link write failed"),
			);
		});

		it("leaves the winner's link alone when its own duplicate backfill fails after losing the claim", async () => {
			const ctx = createMockContext();
			mockClient.createConsumer.mockRejectedValue(
				mockApiError(409, { error: { code: "DUPLICATE_CONSUMER" } }, "POST", "/api/v2/consumers"),
			);
			mockClient.listConsumers.mockResolvedValue(
				createMockConsumerList([
					createMockConsumer({ id: "cons_shared", email: "a@b.com", external_id: null }),
				]),
			);
			mockClient.updateConsumer.mockRejectedValue(mockApiError(503, "unavailable"));
			const update = ctx.context.adapter.update;
			ctx.context.adapter.update = vi.fn(async (input) => {
				const winner = { ...input, update: { streampayConsumerId: "cons_shared" } };
				await update?.(winner);
				return null;
			});

			await expect(
				ensureConsumerForUser(createTestStreamPayOptions({ client: mockClient }), ctx, {
					id: "user-1",
					email: "a@b.com",
				}),
			).resolves.toEqual({ consumerId: "cons_shared", created: false });

			expect(mockClient.updateConsumer).not.toHaveBeenCalled();
			expect(await storedLink(ctx, "user-1")).toBe("cons_shared");
		});

		it("converges concurrent first checkouts on the first stored consumer and deletes the other", async () => {
			let created = 0;
			mockClient.createConsumer.mockImplementation(async () =>
				createMockConsumer({ id: `cons_${++created}`, external_id: "user-race" }),
			);
			mockClient.deleteConsumer.mockResolvedValue(undefined);
			const ctx = createMockContext();
			const user = { id: "user-race", email: "race@example.com" };
			const options = createTestStreamPayOptions({ client: mockClient });

			const [first, second] = await Promise.all([
				ensureConsumerForUser(options, ctx, user),
				ensureConsumerForUser(options, ctx, user),
			]);

			expect(created).toBe(2);
			expect(second.consumerId).toBe(first.consumerId);
			const stored = await ctx.context.adapter.findOne<{ streampayConsumerId: string }>({
				model: "user",
				where: [{ field: "id", value: "user-race" }],
			});
			expect(stored?.streampayConsumerId).toBe(first.consumerId);
			const orphan = first.consumerId === "cons_1" ? "cons_2" : "cons_1";
			expect(mockClient.deleteConsumer).toHaveBeenCalledWith(orphan);
			expect(mockClient.deleteConsumer).toHaveBeenCalledTimes(1);
		});

		it("uses a link stored after the session was issued instead of provisioning again", async () => {
			const sessionUser = createMockUser({ id: "user-cached", streampayConsumerId: null });
			const ctx = createMockContext({ user: sessionUser });
			await ctx.context.adapter.update?.({
				model: "user",
				where: [{ field: "id", value: "user-cached" }],
				update: { streampayConsumerId: "cons_stored" },
			});

			await expect(
				ensureConsumerForUser(createTestStreamPayOptions({ client: mockClient }), ctx, {
					id: "user-cached",
					email: "cached@example.com",
					streampayConsumerId: null,
				}),
			).resolves.toEqual({ consumerId: "cons_stored", created: false });

			expect(mockClient.listConsumers).not.toHaveBeenCalled();
			expect(mockClient.createConsumer).not.toHaveBeenCalled();
		});

		it("reports a concurrent unique-write loss as an ownership conflict", async () => {
			mockClient.createConsumer.mockResolvedValue(createMockConsumer({ id: "cons_created" }));
			const options = createTestStreamPayOptions({ client: mockClient });
			const ctx = createMockContext();
			ctx.context.adapter.update = vi.fn().mockRejectedValue(new Error("unique constraint"));
			vi.mocked(ctx.context.adapter.findOne)
				.mockResolvedValueOnce(null)
				.mockResolvedValueOnce(null)
				.mockResolvedValueOnce({ id: "user-other" });

			await expect(
				ensureConsumerForUser(options, ctx, { id: "user-1", email: "a@b.com" }),
			).rejects.toMatchObject({
				code: "CONFLICT",
				errorCode: "STREAMPAY_CONSUMER_LINK_CONFLICT",
			});
		});
	});

	void MockAPIError;
});
