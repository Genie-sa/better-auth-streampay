import { type BetterAuthOptions, betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";
import { gccPayments, PaymentProviders } from "../../src/payments/plugin";
import { admin } from "../../src/payments/plugins/admin";
import { checkout } from "../../src/payments/plugins/checkout";
import { orders } from "../../src/payments/plugins/orders";
import { webhooks } from "../../src/payments/plugins/webhooks";
import { createStreamPayTestInstance } from "../utils/auth-instance";
import { FakeGateway, fakeProvider } from "./_harness";
import { hasNodeSqlite } from "./_node-sqlite";

const resolveCheckout = () => ({
	totalAmount: { amount: "10.00", currency: "SAR" as const },
	description: "x",
});

function plugin(providers = { fake: fakeProvider("fake", new FakeGateway()) }) {
	return gccPayments({
		providers,
		use: [checkout({ resolveCheckout }), webhooks(), orders(), admin({ isAuthorized: () => true })],
	});
}

describe("gccPayments()", () => {
	it("uses the gcc-payments id and prefixes every endpoint key", () => {
		const built = plugin();
		expect(built.id).toBe("gcc-payments");
		const keys = Object.keys(built.endpoints);
		expect(keys.length).toBeGreaterThan(10);
		for (const key of keys) expect(key.startsWith("gccPayments")).toBe(true);
		expect(Object.keys(built.schema)).toEqual(["gccPaymentOrder", "gccPaymentWebhookEvent"]);
	});

	it("requires at least one provider and matching provider keys", () => {
		expect(() => gccPayments({ providers: {}, use: [] })).toThrow(/at least one provider/);
		const gateway = new FakeGateway();
		expect(() =>
			gccPayments({ providers: { tap: fakeProvider("fake", gateway) }, use: [] }),
		).toThrow(/must match provider.id/);
	});

	it("rejects capabilities the provider does not implement", () => {
		const provider = fakeProvider("fake", new FakeGateway(), { without: ["voidPayment"] });
		expect(() => gccPayments({ providers: { fake: provider }, use: [] })).toThrow(/voidPayment/);
	});

	it("checks provider keys at the type level too", () => {
		const gateway = new FakeGateway();
		const ok = PaymentProviders({ fake: fakeProvider("fake", gateway) });
		expect(ok.fake.id).toBe("fake");
		// @ts-expect-error the key must equal the provider id
		PaymentProviders({ other: fakeProvider("fake", gateway) });
	});

	it("refuses an adapter without guarded incrementOne updates", async () => {
		const db: Record<string, Record<string, unknown>[]> = {};
		const base = memoryAdapter(db);
		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			secret: "better-auth-secret-that-is-long-enough-for-validation-test",
			logger: { disabled: true },
			database: (options: BetterAuthOptions) => {
				const adapter = base(options) as unknown as Record<string, unknown>;
				const { incrementOne: _dropped, ...rest } = adapter;
				return rest as unknown as ReturnType<typeof base>;
			},
			plugins: [plugin()],
		});
		await expect(auth.$context).rejects.toThrow(/incrementOne/);
	});
});

describe("coexistence with StreamPay", () => {
	it.skipIf(!hasNodeSqlite)(
		"migrates and serves both plugins in one Better Auth instance",
		async () => {
			const gateway = new FakeGateway();
			const instance = await createStreamPayTestInstance({
				additionalPlugins: [plugin({ fake: fakeProvider("fake", gateway) })],
			});
			const ids = (instance.auth.options.plugins ?? []).map((p) => p.id);
			expect(ids).toEqual(expect.arrayContaining(["streampay", "gcc-payments"]));
			const ctx = await instance.auth.$context;
			const created = await ctx.adapter.create<{ id: string }>({
				model: "gccPaymentOrder",
				data: {
					provider: "fake",
					orderReferenceId: "coexist",
					status: "new",
					amountMinor: 1000,
					currency: "SAR",
					capturedAmountMinor: 0,
					refundedAmountMinor: 0,
					version: 0,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			});
			expect(created.id).toBeTruthy();
			const res = await instance.auth.handler(
				new Request("http://localhost:3000/api/auth/gcc-payments/webhooks/fake", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				}),
			);
			expect(res.status).toBe(401);
		},
	);
});
