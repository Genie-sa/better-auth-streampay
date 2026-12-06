import { describe, expect, it } from "vitest";
import { checkLimit, resolvePlans, validatePlansShape } from "../src/plugins/subscriptions/plans";

describe("resolvePlans", () => {
	it("resolves function-backed plans again after the previous resolution completes", async () => {
		let planName = "starter";
		const plans = async () => [
			{
				name: planName,
				productId: `prod_${planName}`,
				priceInSmallestUnit: 9900,
				billingInterval: "MONTH" as const,
			},
		];

		expect((await resolvePlans(plans)).byName.has("starter")).toBe(true);
		planName = "pro";
		expect((await resolvePlans(plans)).byName.has("pro")).toBe(true);
	});

	it("retries function-backed plans after a failed resolution", async () => {
		let calls = 0;
		const plans = async () => {
			calls += 1;
			if (calls === 1) throw new Error("database unavailable");
			return [
				{
					name: "pro",
					productId: "prod_pro",
					priceInSmallestUnit: 9900,
					billingInterval: "MONTH" as const,
				},
			];
		};

		await expect(resolvePlans(plans)).rejects.toThrow("database unavailable");
		expect((await resolvePlans(plans)).byName.has("pro")).toBe(true);
		expect(calls).toBe(2);
	});
});

describe("validatePlansShape", () => {
	const baseline = {
		name: "pro",
		productId: "prod_pro",
		priceInSmallestUnit: 9900,
		billingInterval: "MONTH" as const,
	};

	it("rejects duplicate product IDs that would make webhook inference ambiguous", () => {
		expect(() => validatePlansShape([baseline, { ...baseline, name: "pro-annual" }])).toThrow(
			/duplicate productId/,
		);
	});

	it("rejects negative, fractional, and unsafe priceInSmallestUnit values", () => {
		for (const priceInSmallestUnit of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => validatePlansShape([{ ...baseline, priceInSmallestUnit }])).toThrow(
				/non-negative safe-integer `priceInSmallestUnit`/,
			);
		}
	});

	it("rejects non-numeric priceInSmallestUnit", () => {
		expect(() => validatePlansShape([{ ...baseline, priceInSmallestUnit: NaN }])).toThrow(
			/non-negative safe-integer `priceInSmallestUnit`/,
		);
	});

	it("rejects unsafe or contradictory seat billing configuration", () => {
		expect(() =>
			validatePlansShape([{ ...baseline, seatBilling: { minimum: 5, maximum: 4 } }]),
		).toThrow(/greater than or equal/);
		expect(() =>
			validatePlansShape([{ ...baseline, seatBilling: { default: 11, minimum: 1, maximum: 10 } }]),
		).toThrow(/within the configured minimum/);
		expect(() =>
			validatePlansShape([{ ...baseline, seatBilling: { customerEditable: true } }]),
		).toThrow(/requires explicit/);
		expect(() =>
			validatePlansShape([
				{
					...baseline,
					priceInSmallestUnit: Number.MAX_SAFE_INTEGER,
					seatBilling: { maximum: 2 },
				},
			]),
		).toThrow(/unsafe total/);
	});
});

describe("hasFeature / checkLimit", () => {
	it.each([
		NaN,
		0.5,
	])("rejects invalid usage count %s instead of treating it as zero", (requested) => {
		const plan = {
			name: "pro",
			productId: "p",
			priceInSmallestUnit: 0,
			billingInterval: "MONTH" as const,
			limits: { seats: 10 },
		};
		expect(
			checkLimit(
				{ status: "active" } as Parameters<typeof checkLimit>[0],
				plan,
				"seats",
				requested,
			),
		).toEqual({ allowed: false, limit: 10, remaining: 0 });
	});
	it("hasFeature respects frozen status", async () => {
		const { hasFeature } = await import("../src/plugins/subscriptions/plans");
		const sub = {
			status: "frozen",
			plan: "pro",
			referenceId: "u1",
		} as Parameters<typeof hasFeature>[0];
		const plan = {
			name: "pro",
			productId: "p",
			priceInSmallestUnit: 0,
			billingInterval: "MONTH" as const,
			limits: { teams: true },
		};
		expect(hasFeature(sub, plan, "teams")).toBe(true);
	});

	it.each(["trialing"] as const)("hasFeature grants access to %s by default", async (status) => {
		const { hasFeature } = await import("../src/plugins/subscriptions/plans");
		const sub = { status } as Parameters<typeof hasFeature>[0];
		const plan = {
			name: "pro",
			productId: "p",
			priceInSmallestUnit: 0,
			billingInterval: "MONTH" as const,
			limits: { teams: true },
		};
		expect(hasFeature(sub, plan, "teams")).toBe(true);
	});

	it("hasFeature honors an explicit access-status policy", async () => {
		const { hasFeature } = await import("../src/plugins/subscriptions/plans");
		const sub = { status: "past_due" } as Parameters<typeof hasFeature>[0];
		const plan = {
			name: "pro",
			productId: "p",
			priceInSmallestUnit: 0,
			billingInterval: "MONTH" as const,
			limits: { teams: true },
		};
		expect(hasFeature(sub, plan, "teams", ["active", "trialing"])).toBe(false);
	});

	it("checkLimit returns allowed false when requested > limit", async () => {
		const { checkLimit } = await import("../src/plugins/subscriptions/plans");
		const sub = {
			status: "active",
			plan: "pro",
			referenceId: "u1",
		} as Parameters<typeof checkLimit>[0];
		const plan = {
			name: "pro",
			productId: "p",
			priceInSmallestUnit: 0,
			billingInterval: "MONTH" as const,
			limits: { seats: 10 },
		};
		const result = checkLimit(sub, plan, "seats", 12);
		expect(result).toEqual({ allowed: false, limit: 10, remaining: 0 });
	});

	it("checkLimit returns zero-limit for non-active subscriptions", async () => {
		const { checkLimit } = await import("../src/plugins/subscriptions/plans");
		const sub = {
			status: "canceled",
			plan: "pro",
			referenceId: "u1",
		} as Parameters<typeof checkLimit>[0];
		const plan = {
			name: "pro",
			productId: "p",
			priceInSmallestUnit: 0,
			billingInterval: "MONTH" as const,
			limits: { seats: 10 },
		};
		const result = checkLimit(sub, plan, "seats", 1);
		expect(result).toEqual({ allowed: false, limit: 0, remaining: 0 });
	});
});
