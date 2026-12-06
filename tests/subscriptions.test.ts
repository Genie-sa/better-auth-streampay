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
	createAuthEndpoint: vi.fn((path: string, config: unknown, handler: unknown) => ({
		path,
		config,
		handler,
	})),
}));

import {
	type StreamPayPlan,
	type StreamPayPluginRegistry,
	subscriptionSlotKey,
	subscriptions,
} from "../src/plugins/subscriptions";
import { unwrapHandler } from "./utils/better-auth-mock";
import { createTestStreamPayOptions, mockApiError } from "./utils/helpers";
import {
	createMockContext,
	createMockStreamPayClient,
	createMockSubscription,
	createMockUser,
	type MockCtx,
	type MockedStreamPayClient,
} from "./utils/mocks";
import {
	createMockAdapter,
	createMockSubscriptionRow,
	createMockWebhookPayload,
} from "./utils/subscription-helpers";

const PRO_PLAN: StreamPayPlan = {
	name: "pro",
	productId: "prod_pro",
	priceInSmallestUnit: 9900,
	billingInterval: "MONTH",
};
const PRO_PLUS_PLAN: StreamPayPlan = {
	name: "pro_plus",
	productId: "prod_pro_plus",
	priceInSmallestUnit: 19900,
	billingInterval: "MONTH",
	group: "tier",
};
const BASIC_PLAN: StreamPayPlan = {
	name: "basic",
	productId: "prod_basic",
	priceInSmallestUnit: 2900,
	billingInterval: "MONTH",
	group: "tier",
};

function setupCtx(overrides: {
	user?: Parameters<typeof createMockUser>[0];
	adapter?: ReturnType<typeof createMockAdapter>;
	body?: Record<string, unknown>;
	query?: Record<string, unknown>;
}): { ctx: MockCtx; adapter: ReturnType<typeof createMockAdapter> } {
	const adapter = overrides.adapter ?? createMockAdapter();
	const ctxOptions: Parameters<typeof createMockContext>[0] = {
		user: createMockUser({ id: "user-123", ...overrides.user }),
	};
	if (overrides.body !== undefined) ctxOptions.body = overrides.body;
	if (overrides.query !== undefined) ctxOptions.query = overrides.query;
	const ctx = createMockContext(ctxOptions);
	ctx.context.adapter = adapter;
	const user = ctx.context.session.user;
	adapter.tables.user ??= [];
	if (user && !adapter.tables.user.some((stored) => stored.id === user.id)) {
		adapter.tables.user.push({ ...user });
	}
	return { ctx, adapter };
}

function getSubscriptionRows(
	adapter: ReturnType<typeof createMockAdapter>,
): Record<string, unknown>[] {
	return adapter.tables.subscription ?? [];
}

function buildSubsPlugin(
	plans: readonly StreamPayPlan[],
	mockClient: MockedStreamPayClient,
	opts: Partial<Parameters<typeof subscriptions>[0]> = {},
): {
	endpoints: Record<string, { path: string; config: unknown; handler: unknown }>;
	schema?: unknown;
} {
	return subscriptions({ plans, ...opts })(
		createTestStreamPayOptions({ client: mockClient }),
	) as unknown as {
		endpoints: Record<string, { path: string; config: unknown; handler: unknown }>;
		schema?: unknown;
	};
}

describe("subscriptions() endpoints", () => {
	let mockClient: MockedStreamPayClient;

	beforeEach(() => {
		mockClient = createMockStreamPayClient();
		vi.clearAllMocks();
	});

	describe("upgradeSubscription", () => {
		it("happy path — creates payment link and pre-creates incomplete row", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler<{
				subscriptionId: string;
				url: string;
				reused: boolean;
				status: string;
			}>(plugin.endpoints.upgradeSubscription);

			mockClient.createPaymentLink.mockResolvedValue({
				id: "pl_123",
				url: "https://pay.streampay.sa/pl_123",
			});
			mockClient.getPaymentUrl.mockReturnValue("https://pay.streampay.sa/pl_123");

			const { ctx, adapter } = setupCtx({
				user: { streampayConsumerId: "cons_linked" },
				body: { plan: "pro" },
			});

			const result = await handler(ctx);
			expect(result.url).toBe("https://pay.streampay.sa/pl_123");
			expect(result.reused).toBe(false);
			expect(result.status).toBe("incomplete");
			expect(getSubscriptionRows(adapter)).toHaveLength(1);
			const [row] = getSubscriptionRows(adapter);
			expect(row?.plan).toBe("pro");
			expect(row?.status).toBe("incomplete");
			expect(row?.amountInSmallestUnit).toBe(9900);
			expect(row?.streampayConsumerId).toBe("cons_linked");
			expect(row?.referenceType).toBe("user");
			expect(row?.activeSlotKey).toBe(subscriptionSlotKey("user", "user-123", null));
			expect(row).not.toHaveProperty("checkoutUrl");

			const paymentLinkArgs = mockClient.createPaymentLink.mock.calls[0]?.[0];
			expect(paymentLinkArgs?.custom_metadata).toMatchObject({
				streampay_plugin_plan_name: "pro",
				streampay_plugin_reference_id: "user-123",
				streampay_plugin_reference_type: "user",
				streampay_plugin_subscription_row_id: row?.id,
			});
		});

		it.each([
			{ amount_in_smallest_unit: 12_000 },
			{ currency: "USD" as const },
		])("closes a subscription link that disagrees with the configured quote", async (mismatch) => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);
			mockClient.createPaymentLink.mockResolvedValue({
				id: "pl_mismatched",
				url: "https://pay.streampay.sa/pl_mismatched",
				...mismatch,
			});
			mockClient.getPaymentUrl.mockReturnValue("https://pay.streampay.sa/pl_mismatched");
			const { ctx, adapter } = setupCtx({
				user: { streampayConsumerId: "cons_linked" },
				body: { plan: "pro" },
			});

			await expect(handler(ctx)).rejects.toMatchObject({
				errorCode: "SUBSCRIPTION_CHECKOUT_QUOTE_MISMATCH",
			});
			expect(mockClient.updatePaymentLinkStatus).toHaveBeenCalledExactlyOnceWith("pl_mismatched", {
				status: "INACTIVE",
			});
			expect(getSubscriptionRows(adapter)).toHaveLength(0);
		});

		it("quotes and persists a fixed seat quantity", async () => {
			const plugin = buildSubsPlugin(
				[{ ...PRO_PLAN, seatBilling: { minimum: 2, maximum: 50 } }],
				mockClient,
			);
			const handler = unwrapHandler<{ seats: number }>(plugin.endpoints.upgradeSubscription);
			mockClient.createPaymentLink.mockResolvedValue({ id: "pl_seats", url: "https://x" });
			mockClient.getPaymentUrl.mockReturnValue("https://x");
			const { ctx, adapter } = setupCtx({
				user: { streampayConsumerId: "cons_linked" },
				body: { plan: "pro", seats: 7 },
			});

			await expect(handler(ctx)).resolves.toMatchObject({ seats: 7 });
			expect(mockClient.createPaymentLink).toHaveBeenCalledWith(
				expect.objectContaining({
					items: [
						{
							product_id: "prod_pro",
							quantity: 7,
							allow_custom_quantity: false,
						},
					],
				}),
			);
			expect(getSubscriptionRows(adapter)[0]).toMatchObject({
				seats: 7,
				amountInSmallestUnit: 69_300,
				originalAmountInSmallestUnit: 69_300,
			});
		});

		it("rejects a requested seat count outside plan bounds before creating a reservation", async () => {
			const plugin = buildSubsPlugin(
				[{ ...PRO_PLAN, seatBilling: { minimum: 2, maximum: 10 } }],
				mockClient,
			);
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);
			const { ctx, adapter } = setupCtx({ body: { plan: "pro", seats: 11 } });

			await expect(handler(ctx)).rejects.toMatchObject({
				code: "BAD_REQUEST",
				errorCode: "SUBSCRIPTION_SEAT_COUNT_INVALID",
			});
			expect(mockClient.createPaymentLink).not.toHaveBeenCalled();
			expect(getSubscriptionRows(adapter)).toHaveLength(0);
		});

		it("propagates SDK currency and immutable plan version into checkout and persistence", async () => {
			const versionedPlan: StreamPayPlan = {
				...PRO_PLAN,
				currency: "QAR",
				version: "catalog-2026-07",
			};
			const plugin = buildSubsPlugin([versionedPlan], mockClient);
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);
			mockClient.createPaymentLink.mockResolvedValue({ id: "pl_jpy", url: "https://x" });
			mockClient.getPaymentUrl.mockReturnValue("https://x");
			const { ctx, adapter } = setupCtx({
				user: { streampayConsumerId: "cons_linked" },
				body: { plan: "pro" },
			});

			await handler(ctx);

			expect(mockClient.createPaymentLink).toHaveBeenCalledWith(
				expect.objectContaining({ currency: "QAR" }),
			);
			expect(getSubscriptionRows(adapter)[0]).toMatchObject({
				currency: "QAR",
				planVersion: "catalog-2026-07",
				productId: "prod_pro",
			});
		});

		it("suppresses repeat trials within the same reference and plan group", async () => {
			const plugin = buildSubsPlugin([{ ...PRO_PLAN, trialPeriodDays: 14 }], mockClient);
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);
			mockClient.createPaymentLink.mockResolvedValue({ id: "pl_repeat", url: "https://x" });
			mockClient.getPaymentUrl.mockReturnValue("https://x");
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-123",
					plan: "pro",
					status: "canceled",
					trialEnd: new Date("2026-01-15T00:00:00.000Z"),
				}),
			});
			const { ctx } = setupCtx({
				adapter,
				user: { streampayConsumerId: "cons_linked" },
				body: { plan: "pro" },
			});

			await handler(ctx);

			expect(mockClient.createPaymentLink).toHaveBeenCalledWith(
				expect.not.objectContaining({ trial_period_days: expect.any(Number) }),
			);
		});

		it("returns the existing incomplete row within the 15-minute idempotency window", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler<{
				subscriptionId: string;
				reused: boolean;
				status: string;
			}>(plugin.endpoints.upgradeSubscription);

			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_existing",
					referenceId: "user-123",
					plan: "pro",
					status: "incomplete",
					streampayPaymentLinkId: "pl_existing",
					createdAt: new Date(Date.now() - 60 * 1000),
				}),
			});
			mockClient.getPaymentLink.mockResolvedValue({
				id: "pl_existing",
				url: "https://pay.streampay.sa/pl_existing",
			});
			mockClient.getPaymentUrl.mockReturnValue("https://pay.streampay.sa/pl_existing");

			const { ctx } = setupCtx({
				user: { streampayConsumerId: "cons_linked" },
				body: { plan: "pro" },
				adapter,
			});

			const result = await handler(ctx);
			expect(result.subscriptionId).toBe("row_existing");
			expect(result.reused).toBe(true);
			expect(result).toMatchObject({
				url: "https://pay.streampay.sa/pl_existing",
				redirect: true,
			});
			expect(mockClient.createPaymentLink).not.toHaveBeenCalled();
		});

		it("does not expire or duplicate a checkout when payment-link recovery is transiently unavailable", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_recovery_outage",
					activeSlotKey: subscriptionSlotKey("user", "user-123", null),
					status: "incomplete",
					streampayPaymentLinkId: "pl_recovery_outage",
					createdAt: new Date(),
				}),
			});
			mockClient.getPaymentLink.mockRejectedValue(mockApiError(503, { code: "UNAVAILABLE" }));
			const { ctx } = setupCtx({
				adapter,
				body: { plan: "pro" },
			});

			await expect(handler(ctx)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
			expect(getSubscriptionRows(adapter)[0]).toMatchObject({
				status: "incomplete",
				activeSlotKey: subscriptionSlotKey("user", "user-123", null),
			});
			expect(mockClient.createPaymentLink).not.toHaveBeenCalled();
		});

		it("releases the reservation after provider failure so an immediate retry can succeed", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler<{ url: string }>(plugin.endpoints.upgradeSubscription);
			const adapter = createMockAdapter();
			const { ctx } = setupCtx({
				adapter,
				user: { streampayConsumerId: "cons_linked" },
				body: { plan: "pro" },
			});
			mockClient.createPaymentLink.mockRejectedValueOnce(
				mockApiError(503, { error: { code: "UPSTREAM_UNAVAILABLE" } }),
			);

			await expect(handler(ctx)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
			expect(getSubscriptionRows(adapter)).toHaveLength(0);

			mockClient.createPaymentLink.mockResolvedValueOnce({
				id: "pl_retry",
				url: "https://pay.streampay.sa/pl_retry",
			});
			mockClient.getPaymentUrl.mockReturnValue("https://pay.streampay.sa/pl_retry");

			await expect(handler(ctx)).resolves.toMatchObject({
				url: "https://pay.streampay.sa/pl_retry",
			});
			expect(getSubscriptionRows(adapter)).toHaveLength(1);
		});

		it("uses the unique active slot to reject a concurrent checkout reservation", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_in_flight",
					activeSlotKey: subscriptionSlotKey("user", "user-123", null),
					status: "incomplete",
					streampayPaymentLinkId: null,
				}),
			});
			const { ctx } = setupCtx({
				adapter,
				user: { streampayConsumerId: "cons_linked" },
				body: { plan: "pro" },
			});

			await expect(handler(ctx)).rejects.toMatchObject({
				code: "CONFLICT",
				errorCode: "SUBSCRIPTION_CHECKOUT_IN_PROGRESS",
			});
			expect(mockClient.createPaymentLink).not.toHaveBeenCalled();
			expect(getSubscriptionRows(adapter)).toHaveLength(1);
		});

		it("throws SUBSCRIPTION_PLAN_NOT_FOUND when plan is not configured", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);

			const { ctx } = setupCtx({
				user: { streampayConsumerId: "cons_linked" },
				body: { plan: "enterprise" },
			});

			await expect(handler(ctx)).rejects.toMatchObject({
				code: "NOT_FOUND",
				errorCode: "SUBSCRIPTION_PLAN_NOT_FOUND",
			});
		});

		it("refuses to create a second subscription when one in the same group is active", async () => {
			const plugin = buildSubsPlugin([BASIC_PLAN, PRO_PLUS_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);

			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-123",
					plan: "basic",
					group: "tier",
					status: "active",
					streampaySubscriptionId: "sub_basic",
				}),
			});

			const { ctx } = setupCtx({
				user: { streampayConsumerId: "cons_linked" },
				body: { plan: "pro_plus" },
				adapter,
			});

			await expect(handler(ctx)).rejects.toMatchObject({
				code: "CONFLICT",
				errorCode: "SUBSCRIPTION_ALREADY_ACTIVE",
			});
			expect(mockClient.createPaymentLink).not.toHaveBeenCalled();
		});

		it("rejects cross-account referenceId without authorizeReference", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);

			const { ctx } = setupCtx({
				user: { id: "user-me", streampayConsumerId: "cons_me" },
				body: { plan: "pro", referenceId: "user-other" },
			});

			await expect(handler(ctx)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		});

		it("honors authorizeReference returning true", async () => {
			const authorizeReference = vi.fn().mockResolvedValue(true);
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient, { authorizeReference });
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);

			mockClient.createPaymentLink.mockResolvedValue({ id: "pl_cross", url: "https://x" });
			mockClient.getPaymentUrl.mockReturnValue("https://x");

			const { ctx } = setupCtx({
				user: { id: "user-me", streampayConsumerId: "cons_me" },
				body: { plan: "pro", referenceId: "user-other" },
			});

			await expect(handler(ctx)).resolves.toBeDefined();
			expect(authorizeReference).toHaveBeenCalledWith(
				expect.objectContaining({
					referenceId: "user-other",
					referenceType: "custom",
					action: "upgrade",
				}),
				expect.anything(),
			);
		});

		it("requires authorization when a custom reference happens to equal the user id", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.upgradeSubscription);
			const { ctx } = setupCtx({
				body: { plan: "pro", referenceId: "user-123", referenceType: "custom" },
			});

			await expect(handler(ctx)).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mockClient.createPaymentLink).not.toHaveBeenCalled();
		});
	});

	describe("cancelSubscription (stateful)", () => {
		it("happy path — cancels and mirrors upstream into DB row", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.cancelSubscription);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_c",
					referenceId: "user-123",
					streampaySubscriptionId: "sub_c",
					status: "active",
				}),
			});

			mockClient.cancelSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_c",
					status: "CANCELED",
					ended_at: "2026-04-25T10:00:00Z",
				}),
			);
			mockClient.getSubscription.mockResolvedValueOnce(
				createMockSubscription({ id: "sub_c", status: "ACTIVE" }),
			);

			const { ctx } = setupCtx({
				user: { streampayConsumerId: "cons_me" },
				body: { subscriptionId: "row_c" },
				adapter,
			});
			await handler(ctx);

			expect(mockClient.cancelSubscription).toHaveBeenCalledWith("sub_c", {
				cancel_related_invoices: false,
			});
			expect(mockClient.getSubscription).toHaveBeenCalledOnce();
			const row = getSubscriptionRows(adapter)[0];
			expect(row?.status).toBe("canceled");
			expect(row?.endedAt).toBeInstanceOf(Date);
		});

		it("rejects when the row belongs to another user (no authorizeReference)", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.cancelSubscription);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-other",
					streampaySubscriptionId: "sub_other",
					status: "active",
				}),
			});
			const { ctx } = setupCtx({
				user: { streampayConsumerId: "cons_me" },
				body: { subscriptionId: "sub_other" },
				adapter,
			});
			await expect(handler(ctx)).rejects.toMatchObject({ code: "FORBIDDEN" });
		});

		it("uses current StreamPay state when the local cancellation projection is stale", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.cancelSubscription);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					streampaySubscriptionId: "sub_stale_cancel",
					status: "active",
					cancelAtPeriodEnd: true,
				}),
			});
			mockClient.getSubscription
				.mockResolvedValueOnce(
					createMockSubscription({
						id: "sub_stale_cancel",
						cancel_at_period_end: false,
					}),
				)
				.mockResolvedValueOnce(
					createMockSubscription({
						id: "sub_stale_cancel",
						cancel_at_period_end: true,
					}),
				);
			mockClient.cancelSubscription.mockResolvedValue(
				createMockSubscription({ id: "sub_stale_cancel", cancel_at_period_end: true }),
			);

			const { ctx } = setupCtx({
				body: { subscriptionId: "sub_stale_cancel" },
				adapter,
			});
			await handler(ctx);

			expect(mockClient.cancelSubscription).toHaveBeenCalledOnce();
		});

		it("rejects a period-end request that StreamPay would immediately cancel", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.cancelSubscription);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					streampaySubscriptionId: "sub_trial",
					status: "trialing",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({ id: "sub_trial", status: "TRIALING" }),
			);

			const { ctx } = setupCtx({
				body: { subscriptionId: "sub_trial", cancelAtPeriodEnd: true },
				adapter,
			});
			await expect(handler(ctx)).rejects.toMatchObject({
				errorCode: "SUBSCRIPTION_PERIOD_END_CANCEL_UNSUPPORTED",
			});
			expect(mockClient.cancelSubscription).not.toHaveBeenCalled();
		});

		it("treats an upstream canceled subscription as an idempotent cancellation", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.cancelSubscription);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					streampaySubscriptionId: "sub_already_canceled",
					status: "active",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({ id: "sub_already_canceled", status: "CANCELED" }),
			);

			const { ctx } = setupCtx({
				body: { subscriptionId: "sub_already_canceled" },
				adapter,
			});
			await expect(handler(ctx)).resolves.toMatchObject({ status: "CANCELED" });
			expect(mockClient.cancelSubscription).not.toHaveBeenCalled();
			expect(getSubscriptionRows(adapter)[0]?.status).toBe("canceled");
		});
	});

	describe("changeSubscriptionPlan", () => {
		it("preserves add-ons, item coupons, and subscription coupons while changing plan and seats", async () => {
			const plugin = buildSubsPlugin([BASIC_PLAN, PRO_PLUS_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.changeSubscriptionPlan);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					plan: "basic",
					group: "tier",
					seats: 3,
					status: "active",
					streampaySubscriptionId: "sub_multi_item",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_multi_item",
					coupon_calculation_metadata: { coupons: [{ coupon_id: "coupon_subscription" }] },
					items: [
						{
							product_id: "prod_basic",
							quantity: 3,
							coupon_calculation_metadata: {
								coupons: [{ coupon_id: "coupon_subscription" }, { coupon_id: "coupon_item" }],
							},
						},
						{ product_id: "prod_addon", quantity: 2 },
					],
				}),
			);
			mockClient.updateSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_multi_item",
					items: [
						{ product_id: "prod_basic", quantity: 3 },
						{ product_id: "prod_addon", quantity: 2 },
					],
					pending_change: {
						id: "pending_multi",
						effective_at: "2026-05-01T00:00:00Z",
						target_items: [
							{ product_id: "prod_pro_plus", quantity: 8 },
							{ product_id: "prod_addon", quantity: 2 },
						],
					},
				}),
			);
			const { ctx } = setupCtx({
				adapter,
				body: { subscriptionId: "sub_multi_item", plan: "pro_plus", seats: 8 },
			});

			await handler(ctx);
			expect(mockClient.updateSubscription).toHaveBeenCalledWith("sub_multi_item", {
				items: [
					{ product_id: "prod_pro_plus", quantity: 8, coupons: ["coupon_item"] },
					{ product_id: "prod_addon", quantity: 2 },
				],
				coupons: ["coupon_subscription"],
				recurring_interval: "MONTH",
				recurring_interval_count: 1,
			});
			expect(getSubscriptionRows(adapter)[0]).toMatchObject({
				plan: "basic",
				seats: 3,
				pendingPlan: "pro_plus",
				pendingSeats: 8,
				pendingSeatsEffectiveAt: new Date("2026-05-01T00:00:00Z"),
			});
		});

		it("preserves the provider's current quantity when a plan change omits seats", async () => {
			const plugin = buildSubsPlugin([BASIC_PLAN, PRO_PLUS_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.changeSubscriptionPlan);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					plan: "basic",
					group: "tier",
					seats: 2,
					status: "active",
					streampaySubscriptionId: "sub_preserve_seats",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_preserve_seats",
					items: [{ product_id: "prod_basic", quantity: 4 }],
				}),
			);
			mockClient.updateSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_preserve_seats",
					items: [{ product_id: "prod_basic", quantity: 4 }],
					pending_change: {
						id: "pending_preserve_seats",
						effective_at: "2026-05-01T00:00:00Z",
						target_items: [{ product_id: "prod_pro_plus", quantity: 4 }],
					},
				}),
			);

			const { ctx } = setupCtx({
				adapter,
				body: { subscriptionId: "sub_preserve_seats", plan: "pro_plus" },
			});
			await handler(ctx);

			expect(mockClient.updateSubscription).toHaveBeenCalledWith(
				"sub_preserve_seats",
				expect.objectContaining({
					items: [{ product_id: "prod_pro_plus", quantity: 4 }],
				}),
			);
			expect(getSubscriptionRows(adapter)[0]).toMatchObject({
				seats: 4,
				pendingSeats: 4,
			});
		});

		it("uses changePlan for a quantity-only change without inventing a pending plan", async () => {
			const plugin = buildSubsPlugin([BASIC_PLAN], mockClient);
			const handler = unwrapHandler<{ mode: string; plan: string; seats: number }>(
				plugin.endpoints.changeSubscriptionPlan,
			);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					plan: "basic",
					group: "tier",
					seats: 2,
					status: "active",
					streampaySubscriptionId: "sub_same_plan",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_same_plan",
					items: [{ product_id: "prod_basic", quantity: 2 }],
				}),
			);
			mockClient.updateSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_same_plan",
					items: [{ product_id: "prod_basic", quantity: 2 }],
					pending_change: {
						id: "pending_same_plan",
						effective_at: "2026-05-01T00:00:00Z",
						target_items: [{ product_id: "prod_basic", quantity: 5 }],
					},
				}),
			);

			const { ctx } = setupCtx({
				adapter,
				body: { subscriptionId: "sub_same_plan", plan: "basic", seats: 5 },
			});
			await expect(handler(ctx)).resolves.toMatchObject({
				mode: "at_period_end",
				plan: "basic",
				seats: 5,
			});
			expect(getSubscriptionRows(adapter)[0]).toMatchObject({
				plan: "basic",
				seats: 2,
				pendingPlan: null,
				pendingProductId: null,
				pendingSeats: 5,
			});
		});

		it("requires an explicit compatible quantity when the next plan excludes current seats", async () => {
			const boundedPlan: StreamPayPlan = {
				...PRO_PLUS_PLAN,
				seatBilling: { minimum: 5, maximum: 20 },
			};
			const plugin = buildSubsPlugin([BASIC_PLAN, boundedPlan], mockClient);
			const handler = unwrapHandler(plugin.endpoints.changeSubscriptionPlan);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					plan: "basic",
					group: "tier",
					seats: 2,
					status: "active",
					streampaySubscriptionId: "sub_incompatible_quantity",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_incompatible_quantity",
					items: [{ product_id: "prod_basic", quantity: 2 }],
				}),
			);

			const { ctx } = setupCtx({
				adapter,
				body: { subscriptionId: "sub_incompatible_quantity", plan: "pro_plus" },
			});
			await expect(handler(ctx)).rejects.toMatchObject({
				code: "BAD_REQUEST",
				errorCode: "SUBSCRIPTION_SEAT_COUNT_INVALID",
			});
			expect(mockClient.updateSubscription).not.toHaveBeenCalled();
		});

		it("rejects a different target while a plan change is pending", async () => {
			const plugin = buildSubsPlugin([BASIC_PLAN, PRO_PLUS_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.changeSubscriptionPlan);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					plan: "basic",
					group: "tier",
					status: "active",
					streampaySubscriptionId: "sub_plan",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_plan",
					pending_change: {
						id: "pending_other",
						target_items: [{ product_id: "prod_other", quantity: 1 }],
					},
				}),
			);

			const { ctx } = setupCtx({
				body: { subscriptionId: "sub_plan", plan: "pro_plus" },
				adapter,
			});
			await expect(handler(ctx)).rejects.toMatchObject({
				code: "CONFLICT",
				errorCode: "SUBSCRIPTION_PLAN_CHANGE_ALREADY_SCHEDULED",
			});
		});

		it("schedules a billing interval change through the typed StreamPay update contract", async () => {
			const annualPlan: StreamPayPlan = {
				...PRO_PLUS_PLAN,
				name: "annual",
				productId: "prod_annual",
				billingInterval: "YEAR",
			};
			const plugin = buildSubsPlugin([BASIC_PLAN, annualPlan], mockClient);
			const handler = unwrapHandler(plugin.endpoints.changeSubscriptionPlan);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					plan: "basic",
					group: "tier",
					status: "active",
					streampaySubscriptionId: "sub_plan",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_plan",
					recurring_interval: "MONTH",
					recurring_interval_count: 1,
					items: [{ product_id: "prod_basic", quantity: 1 }],
				}),
			);
			mockClient.updateSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_plan",
					recurring_interval: "MONTH",
					items: [{ product_id: "prod_basic", quantity: 1 }],
					pending_change: {
						id: "pending_annual",
						effective_at: "2026-08-01T00:00:00Z",
						target_items: [{ product_id: "prod_annual", quantity: 1 }],
					},
				}),
			);
			const { ctx } = setupCtx({
				body: { subscriptionId: "sub_plan", plan: "annual" },
				adapter,
			});

			await expect(handler(ctx)).resolves.toMatchObject({
				mode: "at_period_end",
				plan: "annual",
			});
			expect(mockClient.updateSubscription).toHaveBeenCalledWith("sub_plan", {
				items: [{ product_id: "prod_annual", quantity: 1 }],
				coupons: [],
				recurring_interval: "YEAR",
				recurring_interval_count: 1,
			});
		});

		it("uses the provider-authoritative plan and quantity after an immediate change", async () => {
			const plugin = buildSubsPlugin([BASIC_PLAN, PRO_PLUS_PLAN], mockClient);
			const handler = unwrapHandler<{ mode: string; plan: string; seats: number }>(
				plugin.endpoints.changeSubscriptionPlan,
			);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					plan: "basic",
					group: "tier",
					seats: 2,
					status: "active",
					streampaySubscriptionId: "sub_immediate_plan",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_immediate_plan",
					items: [{ product_id: "prod_basic", quantity: 2 }],
				}),
			);
			mockClient.updateSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_immediate_plan",
					items: [{ product_id: "prod_pro_plus", quantity: 7 }],
				}),
			);

			const { ctx } = setupCtx({
				adapter,
				body: { subscriptionId: "sub_immediate_plan", plan: "pro_plus", seats: 8 },
			});
			await expect(handler(ctx)).resolves.toMatchObject({
				mode: "immediate",
				plan: "pro_plus",
				seats: 7,
			});
			expect(mockClient.updateSubscription).toHaveBeenCalledWith(
				"sub_immediate_plan",
				expect.objectContaining({
					items: [{ product_id: "prod_pro_plus", quantity: 8 }],
				}),
			);
			expect(getSubscriptionRows(adapter)[0]).toMatchObject({
				plan: "pro_plus",
				seats: 7,
				pendingPlan: null,
				pendingSeats: null,
			});
		});

		it("rejects changing a subscription into a different plan group", async () => {
			const plugin = buildSubsPlugin([BASIC_PLAN, PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.changeSubscriptionPlan);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					plan: "basic",
					group: "tier",
					status: "active",
					streampaySubscriptionId: "sub_plan",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_plan",
					items: [{ product_id: "prod_basic", quantity: 1 }],
				}),
			);

			const { ctx } = setupCtx({
				body: { subscriptionId: "sub_plan", plan: "pro" },
				adapter,
			});
			await expect(handler(ctx)).rejects.toMatchObject({
				errorCode: "SUBSCRIPTION_PLAN_GROUP_MISMATCH",
			});
			expect(mockClient.getSubscription).toHaveBeenCalledWith("sub_plan");
		});
	});

	describe("updateSubscriptionSeats", () => {
		it("schedules a deferred seat change and keeps every unrelated item and coupon", async () => {
			const plugin = buildSubsPlugin(
				[{ ...PRO_PLAN, seatBilling: { minimum: 1, maximum: 100 } }],
				mockClient,
			);
			const handler = unwrapHandler<{ mode: string; seats: number; reused: boolean }>(
				plugin.endpoints.updateSubscriptionSeats,
			);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_seats",
					plan: "pro",
					seats: 2,
					status: "active",
					streampaySubscriptionId: "sub_seats",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_seats",
					coupon_calculation_metadata: { coupons: [{ coupon_id: "coupon_subscription" }] },
					items: [
						{
							product_id: "prod_pro",
							quantity: 2,
							coupon_calculation_metadata: {
								coupons: [{ coupon_id: "coupon_subscription" }, { coupon_id: "coupon_item" }],
							},
						},
						{ product_id: "prod_addon", quantity: 4 },
					],
				}),
			);
			mockClient.updateSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_seats",
					items: [
						{ product_id: "prod_pro", quantity: 2 },
						{ product_id: "prod_addon", quantity: 4 },
					],
					pending_change: {
						id: "pending_seats",
						effective_at: "2026-05-01T00:00:00Z",
						target_items: [
							{ product_id: "prod_pro", quantity: 5 },
							{ product_id: "prod_addon", quantity: 4 },
						],
					},
				}),
			);
			const { ctx } = setupCtx({
				adapter,
				body: { subscriptionId: "row_seats", seats: 5 },
			});

			await expect(handler(ctx)).resolves.toMatchObject({
				mode: "at_period_end",
				seats: 5,
				reused: false,
			});
			expect(mockClient.updateSubscription).toHaveBeenCalledWith("sub_seats", {
				items: [
					{ product_id: "prod_pro", quantity: 5, coupons: ["coupon_item"] },
					{ product_id: "prod_addon", quantity: 4 },
				],
				coupons: ["coupon_subscription"],
			});
			expect(getSubscriptionRows(adapter)[0]).toMatchObject({
				seats: 2,
				pendingPlan: null,
				pendingProductId: null,
				pendingSeats: 5,
				pendingSeatsEffectiveAt: new Date("2026-05-01T00:00:00Z"),
			});
		});

		it("rejects ambiguous provider state containing multiple configured plan items", async () => {
			const plugin = buildSubsPlugin([BASIC_PLAN, PRO_PLUS_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.updateSubscriptionSeats);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					plan: "basic",
					group: "tier",
					seats: 2,
					status: "active",
					streampaySubscriptionId: "sub_ambiguous_plans",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_ambiguous_plans",
					items: [
						{ product_id: "prod_basic", quantity: 2 },
						{ product_id: "prod_pro_plus", quantity: 2 },
					],
				}),
			);

			const { ctx } = setupCtx({
				adapter,
				body: { subscriptionId: "sub_ambiguous_plans", seats: 3 },
			});
			await expect(handler(ctx)).rejects.toMatchObject({
				code: "INTERNAL_SERVER_ERROR",
				errorCode: "SUBSCRIPTION_INVALID_STATE",
			});
			expect(mockClient.updateSubscription).not.toHaveBeenCalled();
		});

		it("rejects seat counts above the configured maximum before updating StreamPay", async () => {
			const plugin = buildSubsPlugin(
				[{ ...PRO_PLAN, seatBilling: { minimum: 2, maximum: 5 } }],
				mockClient,
			);
			const handler = unwrapHandler(plugin.endpoints.updateSubscriptionSeats);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					seats: 3,
					status: "active",
					streampaySubscriptionId: "sub_bounded_seats",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_bounded_seats",
					items: [{ product_id: "prod_pro", quantity: 3 }],
				}),
			);
			const { ctx } = setupCtx({
				adapter,
				body: { subscriptionId: "sub_bounded_seats", seats: 6 },
			});

			await expect(handler(ctx)).rejects.toMatchObject({
				code: "BAD_REQUEST",
				errorCode: "SUBSCRIPTION_SEAT_COUNT_INVALID",
			});
			expect(mockClient.updateSubscription).not.toHaveBeenCalled();
		});

		it("reuses the same pending seat target and rejects a different target", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler<{ reused: boolean }>(plugin.endpoints.updateSubscriptionSeats);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					seats: 2,
					status: "active",
					streampaySubscriptionId: "sub_pending_seats",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({
					id: "sub_pending_seats",
					items: [{ product_id: "prod_pro", quantity: 2 }],
					pending_change: {
						id: "pending_seats",
						effective_at: "2026-05-01T00:00:00Z",
						target_items: [{ product_id: "prod_pro", quantity: 6 }],
					},
				}),
			);
			const same = setupCtx({
				adapter,
				body: { subscriptionId: "sub_pending_seats", seats: 6 },
			});
			await expect(handler(same.ctx)).resolves.toMatchObject({ reused: true, seats: 6 });
			expect(getSubscriptionRows(adapter)[0]).toMatchObject({
				seats: 2,
				pendingSeats: 6,
				pendingPlan: null,
			});

			const different = setupCtx({
				adapter,
				body: { subscriptionId: "sub_pending_seats", seats: 7 },
			});
			await expect(handler(different.ctx)).rejects.toMatchObject({
				code: "CONFLICT",
				errorCode: "SUBSCRIPTION_SEAT_CHANGE_ALREADY_SCHEDULED",
			});
			expect(mockClient.updateSubscription).not.toHaveBeenCalled();
		});
	});

	describe("scheduled change reversal", () => {
		it("cancels a pending plan change and clears its local projection", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.cancelSubscriptionPlanChange);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					streampaySubscriptionId: "sub_pending",
					status: "active",
					pendingPlan: "pro_plus",
					pendingPlanEffectiveAt: new Date("2026-05-01T00:00:00Z"),
					pendingSeats: 8,
					pendingSeatsEffectiveAt: new Date("2026-05-01T00:00:00Z"),
				}),
			});
			mockClient.getSubscription
				.mockResolvedValueOnce(
					createMockSubscription({
						id: "sub_pending",
						pending_change: {
							id: "pending_1",
							target_items: [{ product_id: "prod_pro", quantity: 8 }],
						},
					}),
				)
				.mockResolvedValueOnce(createMockSubscription({ id: "sub_pending" }));
			const { ctx } = setupCtx({ body: { subscriptionId: "sub_pending" }, adapter });

			await handler(ctx);
			expect(mockClient.deletePendingSubscriptionChange).toHaveBeenCalledWith("sub_pending");
			expect(getSubscriptionRows(adapter)[0]).toMatchObject({
				pendingPlan: null,
				pendingPlanEffectiveAt: null,
				pendingSeats: null,
				pendingSeatsEffectiveAt: null,
			});
		});
	});

	describe("freezeSubscription (stateful)", () => {
		it("keeps status='active' for a future-dated freeze when upstream still reports ACTIVE", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.freezeSubscription);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-123",
					streampaySubscriptionId: "sub_future",
					status: "active",
				}),
			});
			const futureStart = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString();
			const futureEnd = new Date(Date.now() + 20 * 24 * 3600 * 1000).toISOString();
			mockClient.freezeSubscription.mockResolvedValue({
				id: "freeze_future",
				freeze_start_datetime: futureStart,
				freeze_end_datetime: futureEnd,
			});
			mockClient.getSubscription.mockResolvedValue({
				id: "sub_future",
				status: "ACTIVE",
				latest_freeze: {
					freeze_start_datetime: futureStart,
					freeze_end_datetime: futureEnd,
				},
			});

			const { ctx } = setupCtx({
				user: { streampayConsumerId: "cons_me" },
				body: {
					subscriptionId: "sub_future",
					freezeStartDatetime: futureStart,
					freezeEndDatetime: futureEnd,
				},
				adapter,
			});
			await handler(ctx);

			const row = getSubscriptionRows(adapter)[0];
			expect(row?.status).toBe("active");
			expect(row?.frozenAt).toBeNull();
			expect(row?.freezeEndAt).toBeNull();
		});
	});

	describe("unfreezeSubscription", () => {
		it("unfreezes by ending the active freeze early via updateSubscriptionFreeze", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.unfreezeSubscription);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-123",
					streampaySubscriptionId: "sub_uf",
					status: "frozen",
				}),
			});
			const startIso = new Date(Date.now() - 60_000).toISOString().replace(/Z$/, "");
			const futureIso = new Date(Date.now() + 60_000).toISOString().replace(/Z$/, "");
			mockClient.listSubscriptionFreezes.mockResolvedValue({
				data: [
					{
						id: "freeze_live",
						freeze_start_datetime: startIso,
						freeze_end_datetime: futureIso,
					},
				],
				pagination: {
					total_count: 1,
					current_page: 1,
					limit: 100,
					max_page: 1,
					has_next_page: false,
					has_previous_page: false,
				},
			});
			mockClient.updateSubscriptionFreeze.mockResolvedValue({
				id: "freeze_live",
				freeze_start_datetime: startIso,
				freeze_end_datetime: new Date().toISOString(),
			});
			mockClient.getSubscription.mockResolvedValue({
				id: "sub_uf",
				status: "ACTIVE",
			});

			const { ctx } = setupCtx({
				user: { streampayConsumerId: "cons_me" },
				body: { subscriptionId: "sub_uf" },
				adapter,
			});
			await handler(ctx);

			expect(mockClient.updateSubscriptionFreeze).toHaveBeenCalledWith(
				"sub_uf",
				"freeze_live",
				expect.objectContaining({
					freeze_start_datetime: startIso,
					freeze_end_datetime: expect.any(String),
				}),
			);
			const row = getSubscriptionRows(adapter)[0];
			expect(row?.status).toBe("active");
			expect(row?.frozenAt).toBeNull();
			expect(row?.freezeEndAt).toBeNull();
		});

		it("rejects when no active freeze period exists on StreamPay", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.unfreezeSubscription);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-123",
					streampaySubscriptionId: "sub_uf",
					status: "frozen",
				}),
			});
			mockClient.listSubscriptionFreezes.mockResolvedValue({
				data: [],
				pagination: {
					total_count: 0,
					current_page: 1,
					limit: 100,
					max_page: 1,
					has_next_page: false,
					has_previous_page: false,
				},
			});
			const { ctx } = setupCtx({
				user: { streampayConsumerId: "cons_me" },
				body: { subscriptionId: "sub_uf" },
				adapter,
			});
			await expect(handler(ctx)).rejects.toMatchObject({
				errorCode: "SUBSCRIPTION_FREEZE_NOT_ACTIVE",
			});
		});

		it("cancels a scheduled freeze by id and reconciles the subscription", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.cancelSubscriptionFreeze);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_future_freeze",
					streampaySubscriptionId: "sub_future_freeze",
					status: "active",
				}),
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({ id: "sub_future_freeze", status: "ACTIVE" }),
			);
			mockClient.listSubscriptionFreezes.mockResolvedValue({
				data: [{ id: "freeze_future", freeze_start_datetime: "2026-08-01T00:00:00Z" }],
				pagination: {
					total_count: 1,
					current_page: 1,
					limit: 100,
					max_page: 1,
					has_next_page: false,
					has_previous_page: false,
				},
			});

			const { ctx } = setupCtx({
				body: { subscriptionId: "row_future_freeze", freezeId: "freeze_future" },
				adapter,
			});
			await expect(handler(ctx)).resolves.toEqual({
				canceled: true,
				freezeId: "freeze_future",
				reused: false,
			});
			expect(mockClient.deleteSubscriptionFreeze).toHaveBeenCalledWith(
				"sub_future_freeze",
				"freeze_future",
			);
			expect(mockClient.getSubscription).toHaveBeenCalledWith("sub_future_freeze");
		});

		it("treats StreamPay's retained canceled-freeze tombstone as an idempotent replay", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.cancelSubscriptionFreeze);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_tombstone",
					streampaySubscriptionId: "sub_tombstone",
					status: "active",
				}),
			});
			mockClient.listSubscriptionFreezes.mockResolvedValue({
				data: [{ id: "freeze_tombstone", freeze_start_datetime: "2026-08-01T00:00:00Z" }],
			});
			mockClient.deleteSubscriptionFreeze.mockRejectedValue(
				mockApiError(403, {
					error: {
						code: "STREAM_ERROR",
						message: "Something wrong happened, please contact support.",
						additional_info: "Cannot delete non-latest freeze entry.",
					},
				}),
			);
			const { ctx } = setupCtx({
				adapter,
				body: { subscriptionId: "row_tombstone", freezeId: "freeze_tombstone" },
			});

			await expect(handler(ctx)).resolves.toEqual({
				canceled: true,
				freezeId: "freeze_tombstone",
				reused: true,
			});
			expect(ctx.context.logger.info).toHaveBeenCalledWith(
				expect.stringContaining("provider tombstone"),
			);
		});

		it("does not hide unrelated provider authorization failures while canceling a freeze", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler(plugin.endpoints.cancelSubscriptionFreeze);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_forbidden_freeze",
					streampaySubscriptionId: "sub_forbidden_freeze",
				}),
			});
			mockClient.listSubscriptionFreezes.mockResolvedValue({
				data: [{ id: "freeze_forbidden", freeze_start_datetime: "2026-08-01T00:00:00Z" }],
			});
			mockClient.deleteSubscriptionFreeze.mockRejectedValue(
				mockApiError(403, {
					error: { code: "STREAM_ERROR", additional_info: "Insufficient permissions." },
				}),
			);
			const { ctx } = setupCtx({
				adapter,
				body: { subscriptionId: "row_forbidden_freeze", freezeId: "freeze_forbidden" },
			});

			await expect(handler(ctx)).rejects.toMatchObject({ code: "FORBIDDEN" });
		});
	});

	describe("listSubscriptions / currentSubscription", () => {
		it("listSubscriptions returns rows scoped to user.id with plan info", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN, BASIC_PLAN], mockClient);
			const handler = unwrapHandler<Array<Record<string, unknown>>>(
				plugin.endpoints.listSubscriptions,
			);

			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-123",
					plan: "pro",
					streampaySubscriptionId: "sub_a",
					status: "active",
				}),
			});
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-456",
					plan: "basic",
					streampaySubscriptionId: "sub_b",
					status: "active",
				}),
			});

			const { ctx } = setupCtx({ adapter });
			const result = await handler(ctx);
			expect(result).toHaveLength(1);
			expect(result[0]?.referenceId).toBe("user-123");
			expect((result[0]?.plan as { name?: string })?.name).toBe("pro");
		});

		it("presents a legacy null seat count as one until the application backfills it", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler<Array<Record<string, unknown>>>(
				plugin.endpoints.listSubscriptions,
			);
			const adapter = createMockAdapter();
			const legacy = createMockSubscriptionRow({
				referenceId: "user-123",
				plan: "pro",
				status: "active",
			});
			Object.assign(legacy, { seats: null });
			await adapter.create({ model: "subscription", data: legacy });

			const { ctx } = setupCtx({ adapter });
			const result = await handler(ctx);

			expect(result[0]?.seats).toBe(1);
		});

		it("lists an organization reference only after explicit read authorization", async () => {
			const authorizeReference = vi.fn().mockResolvedValue(true);
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient, { authorizeReference });
			const handler = unwrapHandler<Array<Record<string, unknown>>>(
				plugin.endpoints.listSubscriptions,
			);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "org-123",
					referenceType: "organization",
					status: "active",
				}),
			});
			const { ctx } = setupCtx({
				adapter,
				query: { referenceId: "org-123", referenceType: "organization" },
			});

			const result = await handler(ctx);

			expect(result).toHaveLength(1);
			expect(result[0]).toMatchObject({
				referenceId: "org-123",
				referenceType: "organization",
			});
			expect(authorizeReference).toHaveBeenCalledWith(
				expect.objectContaining({
					referenceId: "org-123",
					referenceType: "organization",
					action: "read",
				}),
				expect.anything(),
			);
		});

		it("currentSubscription defaults to the ungrouped plan when other groups are active", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN, BASIC_PLAN], mockClient);
			const handler = unwrapHandler<Record<string, unknown> | null>(
				plugin.endpoints.currentSubscription,
			);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-123",
					plan: "basic",
					group: "tier",
					streampaySubscriptionId: "sub_grouped",
					status: "active",
				}),
			});
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-123",
					plan: "pro",
					group: null,
					streampaySubscriptionId: "sub_default",
					status: "active",
				}),
			});
			const { ctx } = setupCtx({ adapter });

			const result = await handler(ctx);

			expect(result?.streampaySubscriptionId).toBe("sub_default");
			expect(result?.plan).toMatchObject({ name: "pro" });
		});
	});

	describe("hasSubscriptionFeature / checkSubscriptionLimit", () => {
		const TEAM_PLAN: StreamPayPlan = {
			name: "team",
			productId: "prod_team",
			priceInSmallestUnit: 19900,
			billingInterval: "MONTH",
			limits: { seats: 10, workspaces: true },
		};

		it("checkSubscriptionLimit enforces numeric quotas", async () => {
			const plugin = buildSubsPlugin([TEAM_PLAN], mockClient);
			const handler = unwrapHandler<{
				allowed: boolean;
				limit: number;
				remaining: number;
			}>(plugin.endpoints.checkSubscriptionLimit);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					referenceId: "user-123",
					plan: "team",
					streampaySubscriptionId: "sub_team",
					status: "active",
				}),
			});
			const { ctx } = setupCtx({ adapter, query: { feature: "seats", count: 4 } });
			const result = await handler(ctx);
			expect(result).toEqual({ allowed: true, limit: 10, remaining: 6 });
		});
	});

	describe("subscriptionSuccess fallback sync", () => {
		it("links only the subscription whose items contain the plan's product", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler<{
				subscription: { streampaySubscriptionId: string | null; status: string };
				synced: boolean;
			}>(plugin.endpoints.subscriptionSuccess);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_inc",
					referenceId: "user-123",
					plan: "pro",
					status: "incomplete",
					streampayConsumerId: "cons_1",
				}),
			});

			mockClient.listSubscriptions.mockResolvedValue({
				data: [
					createMockSubscription({
						id: "sub_other",
						organization_consumer_id: "cons_1",
						items: [{ product_id: "prod_unrelated" }],
					}),
					createMockSubscription({
						id: "sub_pro",
						organization_consumer_id: "cons_1",
						items: [{ product_id: "prod_pro" }],
					}),
				],
			});

			const { ctx } = setupCtx({ adapter, query: { subscriptionId: "row_inc" } });
			const result = await handler(ctx);

			expect(result.synced).toBe(true);
			expect(result.subscription.streampaySubscriptionId).toBe("sub_pro");
			expect(result.subscription.status).toBe("active");
		});

		it("does not attach an older checkout for the same consumer and product", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler<{ synced: boolean }>(plugin.endpoints.subscriptionSuccess);
			const adapter = createMockAdapter();
			const checkoutCreatedAt = new Date("2026-07-10T12:00:00.000Z");
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_recent_checkout",
					plan: "pro",
					status: "incomplete",
					streampayConsumerId: "cons_repeat",
					streampayPaymentLinkId: "pl_new",
					createdAt: checkoutCreatedAt,
				}),
			});
			mockClient.listSubscriptions.mockResolvedValue({
				data: [
					createMockSubscription({
						id: "sub_old",
						organization_consumer_id: "cons_repeat",
						created_at: "2026-07-01T12:00:00.000Z",
						items: [{ product_id: "prod_pro" }],
					}),
				],
			});

			const { ctx } = setupCtx({
				adapter,
				query: { subscriptionId: "row_recent_checkout" },
			});
			await expect(handler(ctx)).resolves.toMatchObject({ synced: false });
			expect(getSubscriptionRows(adapter)[0]?.streampaySubscriptionId).toBeNull();
		});

		it("rejects a candidate whose invoice belongs to a different payment link", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler<{ synced: boolean }>(plugin.endpoints.subscriptionSuccess);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_link_match",
					plan: "pro",
					status: "incomplete",
					streampayConsumerId: "cons_repeat",
					streampayPaymentLinkId: "pl_expected",
				}),
			});
			mockClient.listSubscriptions.mockResolvedValue({
				data: [
					createMockSubscription({
						id: "sub_other_link",
						organization_consumer_id: "cons_repeat",
						items: [{ product_id: "prod_pro" }],
						latest_invoice: { payment_link_id: "pl_other", currency: "SAR" },
					}),
				],
			});

			const { ctx } = setupCtx({ adapter, query: { subscriptionId: "row_link_match" } });
			await expect(handler(ctx)).resolves.toMatchObject({ synced: false });
		});

		it("reconciles a legacy timestamp-less row only by exact payment-link correlation", async () => {
			const plugin = buildSubsPlugin([PRO_PLAN], mockClient);
			const handler = unwrapHandler<{ synced: boolean }>(plugin.endpoints.subscriptionSuccess);
			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					id: "row_legacy_timestamp",
					plan: "pro",
					status: "incomplete",
					streampayConsumerId: "cons_legacy",
					streampayPaymentLinkId: "pl_exact",
				}),
			});
			const legacyRow = adapter.tables.subscription?.[0];
			if (legacyRow) legacyRow.createdAt = null;
			mockClient.listSubscriptions.mockResolvedValue({
				data: [
					createMockSubscription({
						id: "sub_exact",
						organization_consumer_id: "cons_legacy",
						items: [{ product_id: "prod_pro" }],
						latest_invoice: { payment_link_id: "pl_exact", currency: "SAR" },
					}),
				],
			});

			const { ctx } = setupCtx({
				adapter,
				query: { subscriptionId: "row_legacy_timestamp" },
			});
			await expect(handler(ctx)).resolves.toMatchObject({ synced: true });
			expect(getSubscriptionRows(adapter)[0]?.streampaySubscriptionId).toBe("sub_exact");
		});
	});

	describe("schema contribution", () => {
		it("replays a stored dead-letter event through an exclusive lease", async () => {
			const registry: StreamPayPluginRegistry = {};
			subscriptions({ plans: [PRO_PLAN] })(
				createTestStreamPayOptions({ client: mockClient }),
				registry,
			);
			const replay = registry.replayWebhookEvent;
			if (!replay) throw new Error("expected replay registry");

			const adapter = createMockAdapter();
			await adapter.create({
				model: "subscription",
				data: createMockSubscriptionRow({
					streampaySubscriptionId: "sp_replay",
					status: "active",
				}),
			});
			await adapter.create({
				model: "streampayWebhookEvent",
				data: {
					eventId: "event-replay",
					eventType: "SUBSCRIPTION_ACTIVATED",
					status: "dead_letter",
					attemptCount: 2,
					receivedAt: new Date(),
					lockedAt: null,
					lockedBy: null,
					rawPayload: JSON.stringify({
						event_type: "SUBSCRIPTION_ACTIVATED",
						entity_type: "SUBSCRIPTION",
						entity_id: "sp_replay",
						entity_url: "https://api.example/subscriptions/sp_replay",
						status: "ACTIVE",
						timestamp: "2026-01-01T00:00:00.000Z",
						data: {},
					}),
				},
			});
			mockClient.getSubscription.mockResolvedValue(
				createMockSubscription({ id: "sp_replay", status: "ACTIVE" }),
			);
			const { ctx } = setupCtx({ adapter });

			await expect(
				replay(ctx as unknown as Parameters<typeof replay>[0], "event-replay"),
			).resolves.toEqual({
				replayed: true,
				eventId: "event-replay",
			});
			expect(adapter.tables.streampayWebhookEvent?.[0]).toMatchObject({
				status: "completed",
				attemptCount: 3,
				lockedAt: null,
				lockedBy: null,
				rawPayload: null,
			});
		});

		it("dead-letters permanent webhook failures and rethrows transient failures", async () => {
			const registry: StreamPayPluginRegistry = {};
			subscriptions({ plans: [PRO_PLAN] })(
				createTestStreamPayOptions({ client: mockClient }),
				registry,
			);
			const sync = registry.subscriptionWebhookSync;
			if (!sync) throw new Error("expected subscription webhook sync registry");

			const permanentAdapter = createMockAdapter();
			const { ctx: permanentCtx } = setupCtx({ adapter: permanentAdapter });
			const permanentPayload = createMockWebhookPayload({
				event_type: "SUBSCRIPTION_ACTIVATED",
				entity_id: "sub_permanent_failure",
				timestamp: "2026-07-10T18:00:00.000Z",
			});
			mockClient.getSubscription.mockRejectedValueOnce(
				mockApiError(400, { error: { code: "INVALID_SUBSCRIPTION" } }),
			);

			await expect(
				sync(permanentCtx as unknown as Parameters<typeof sync>[0], permanentPayload, {
					rawBody: "permanent-raw-body",
					signatureHeader: "t=1,v1=permanent",
				}),
			).resolves.toBeUndefined();
			expect(permanentAdapter.tables.streampayWebhookEvent?.[0]).toMatchObject({
				status: "dead_letter",
				rawPayload: "permanent-raw-body",
				signatureHeader: "t=1,v1=permanent",
			});

			const transientAdapter = createMockAdapter();
			const { ctx: transientCtx } = setupCtx({ adapter: transientAdapter });
			const transientPayload = createMockWebhookPayload({
				event_type: "SUBSCRIPTION_ACTIVATED",
				entity_id: "sub_transient_failure",
				timestamp: "2026-07-10T18:01:00.000Z",
			});
			mockClient.getSubscription.mockRejectedValueOnce(
				mockApiError(503, { error: { code: "UPSTREAM_UNAVAILABLE" } }),
			);

			await expect(
				sync(transientCtx as unknown as Parameters<typeof sync>[0], transientPayload),
			).rejects.toBeDefined();
			expect(transientAdapter.tables.streampayWebhookEvent?.[0]).toMatchObject({
				status: "pending",
				attemptCount: 1,
			});
		});
	});
});
