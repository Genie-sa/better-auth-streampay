import { describe, expect, it } from "vitest";
import { PaymentPluginError, PaymentProviderError } from "../../../../src/payments/core/errors";
import { PAYMENT_CURRENCIES } from "../../../../src/payments/core/money";
import { isCanonicalStatus } from "../../../../src/payments/core/status";
import { PAYMENT_METHODS, type PaymentMethod } from "../../../../src/payments/core/types";
import {
	fromTapCharge,
	fromTapRefund,
	minorToTapAmount,
	splitE164Phone,
	TAP_CHARGE_STATUSES,
	TAP_METHOD_CURRENCIES,
	TAP_METHOD_SOURCES,
	TAP_REFUND_STATES,
	tapAmountToMinor,
	tapChargeStatusToCanonical,
	tapPaymentMethodDetails,
	tapRefundState,
	tapSourceForMethods,
	toTapCanonicalEvents,
	toTapChargeRequest,
	toTapCustomer,
	truncateUtf16,
} from "../../../../src/payments/providers/tap";
import {
	normalizeTapStatus,
	parseTapRequestMoney,
	tapCheckoutExpiresAt,
	tapResponseText,
} from "../../../../src/payments/providers/tap/adapter";
import { tapCreateChargeRequestSchema } from "../../../../src/payments/providers/tap/schemas";
import { tapWebhookProjection } from "../../../../src/payments/providers/tap/webhook";
import {
	chargeFixture,
	checkoutInput,
	FIXTURE_NOW,
	fixtureClock,
	refundFixture,
	webhookPayload,
} from "./helpers";

function expectRejected(fn: () => unknown, code: string): void {
	try {
		fn();
	} catch (error) {
		expect(error).toBeInstanceOf(PaymentPluginError);
		expect((error as PaymentPluginError).code).toBe(code);
		expect((error as PaymentPluginError).rejected).toBe(true);
		return;
	}
	throw new Error(`expected ${code}`);
}

describe("tapChargeStatusToCanonical", () => {
	it.each([
		["INITIATED", "new"],
		["IN_PROGRESS", "new"],
		["DEFERRED", "new"],
		["TIMEDOUT", "new"],
		["TIMED_OUT", "new"],
		["UNKNOWN", "new"],
		["AUTHORIZED", "authorised"],
		["CAPTURED", "fully_captured"],
		["FAILED", "declined"],
		["DECLINED", "declined"],
		["RESTRICTED", "declined"],
		["ABANDONED", "expired"],
		["EXPIRED", "expired"],
		["CANCELLED", "canceled"],
		["CANCELED", "canceled"],
		["VOID", "voided"],
	] as const)("maps %s to %s", (status, canonical) => {
		expect(tapChargeStatusToCanonical(status)).toBe(canonical);
	});

	it("covers every documented charge status with a canonical status", () => {
		for (const status of TAP_CHARGE_STATUSES) {
			expect(isCanonicalStatus(tapChargeStatusToCanonical(status))).toBe(true);
		}
	});

	it("never treats an unresolved outcome as terminal", () => {
		expect(tapChargeStatusToCanonical("TIMEDOUT")).toBe("new");
		expect(tapChargeStatusToCanonical("UNKNOWN")).toBe("new");
	});

	it("normalizes case and whitespace", () => {
		expect(tapChargeStatusToCanonical(" captured ")).toBe("fully_captured");
		expect(normalizeTapStatus(" in_progress ")).toBe("IN_PROGRESS");
	});

	it("throws a non-rejected provider error for an undocumented status", () => {
		expect(() => tapChargeStatusToCanonical("PAID")).toThrow(PaymentProviderError);
		try {
			tapChargeStatusToCanonical("PAID");
		} catch (error) {
			expect((error as PaymentProviderError).rejected).toBe(false);
		}
	});
});

describe("tapRefundState", () => {
	it.each([
		["REFUNDED", "succeeded"],
		["PENDING", "pending"],
		["IN_PROGRESS", "pending"],
		["ACCEPTED", "pending"],
		["DECLINED", "failed"],
		["FAILED", "failed"],
		["RESTRICTED", "failed"],
		["CANCELLED", "failed"],
		["CANCELED", "failed"],
		["REJECTED", "failed"],
		["TIMED_OUT", "unknown"],
		["TIMEDOUT", "unknown"],
		["UNKNOWN", "unknown"],
	] as const)("maps %s to %s", (status, state) => {
		expect(tapRefundState(status)).toBe(state);
	});

	it("keeps every documented refund status explicit", () => {
		expect(Object.keys(TAP_REFUND_STATES).sort()).toEqual(
			[
				"ACCEPTED",
				"CANCELLED",
				"CANCELED",
				"DECLINED",
				"FAILED",
				"IN_PROGRESS",
				"PENDING",
				"REFUNDED",
				"REJECTED",
				"RESTRICTED",
				"TIMEDOUT",
				"TIMED_OUT",
				"UNKNOWN",
			].sort(),
		);
	});

	it("treats an undocumented status as unknown so the amount stays reserved", () => {
		expect(tapRefundState("SETTLING")).toBe("unknown");
		expect(tapRefundState("refunded")).toBe("succeeded");
		expect(tapRefundState("__proto__")).toBe("unknown");
	});
});

describe("amounts", () => {
	it.each([
		[1050, "SAR", 10.5],
		[1, "SAR", 0.01],
		[100, "SAR", 1],
		[1234, "KWD", 1.234],
		[1, "KWD", 0.001],
		[10, "BHD", 0.01],
		[1005, "OMR", 1.005],
		[1005, "JOD", 1.005],
		[125, "EGP", 1.25],
		[99999999, "USD", 999999.99],
		[100000000001, "KWD", 100000000.001],
	] as const)("formats %i minor %s as %d", (minor, currency, major) => {
		expect(minorToTapAmount(minor, currency)).toBe(major);
		expect(JSON.stringify(minorToTapAmount(minor, currency))).toBe(String(major));
	});

	it("survives classic binary-float traps without rounding", () => {
		expect(minorToTapAmount(30, "SAR")).toBe(0.3); // not 0.30000000000000004
		expect(minorToTapAmount(101, "SAR")).toBe(1.01);
		expect(minorToTapAmount(1005, "SAR")).toBe(10.05);
		expect(minorToTapAmount(1115, "KWD")).toBe(1.115);
		expect(tapAmountToMinor(1.005, "KWD")).toBe(1005);
		expect(tapAmountToMinor(0.29, "SAR")).toBe(29); // 0.29 * 100 = 28.999999999999996
		expect(tapAmountToMinor(1.13, "SAR")).toBe(113);
	});

	it("refuses amounts a double cannot carry exactly", () => {
		expectRejected(() => minorToTapAmount(9007199254740991, "KWD"), "INVALID_AMOUNT");
	});

	it("reads Tap's echoed formats (1, 1.0, 1.000, numeric strings)", () => {
		expect(tapAmountToMinor(1, "SAR")).toBe(100);
		expect(tapAmountToMinor("1.0", "SAR")).toBe(100);
		expect(tapAmountToMinor("1.000", "SAR")).toBe(100);
		expect(tapAmountToMinor("1.2340", "KWD")).toBe(1234);
		expect(tapAmountToMinor(1.234, "KWD")).toBe(1234);
	});

	it("rejects provider amounts with more precision than the currency", () => {
		expect(() => tapAmountToMinor(1.234, "SAR")).toThrow(/more decimals/);
		expect(() => tapAmountToMinor("0.0001", "KWD")).toThrow(/more decimals/);
		expect(() => tapAmountToMinor(-1, "SAR")).toThrow(/invalid amount/);
		expect(() => tapAmountToMinor("1e3", "SAR")).toThrow(/invalid amount/);
		expect(() => tapAmountToMinor(Number.NaN, "SAR")).toThrow(/invalid amount/);
	});

	it("parses request money, rejecting excess precision, zero and unknown currencies", () => {
		expect(parseTapRequestMoney({ amount: "10.50", currency: "SAR" }, "x")).toBe(1050);
		expect(parseTapRequestMoney({ amount: "1.234", currency: "KWD" }, "x")).toBe(1234);
		expectRejected(
			() => parseTapRequestMoney({ amount: "1.005", currency: "SAR" }, "x"),
			"INVALID_AMOUNT",
		);
		expectRejected(
			() => parseTapRequestMoney({ amount: "1.0001", currency: "KWD" }, "x"),
			"INVALID_AMOUNT",
		);
		expectRejected(
			() => parseTapRequestMoney({ amount: "0.00", currency: "SAR" }, "x"),
			"INVALID_AMOUNT",
		);
		expectRejected(
			() => parseTapRequestMoney({ amount: "-1", currency: "SAR" }, "x"),
			"INVALID_AMOUNT",
		);
		expectRejected(
			() => parseTapRequestMoney({ amount: "1", currency: "JPY" as "SAR" }, "x"),
			"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
		);
	});

	it("supports every core currency", () => {
		for (const currency of PAYMENT_CURRENCIES) {
			expect(parseTapRequestMoney({ amount: "1", currency }, "x")).toBeGreaterThan(0);
		}
	});
});

describe("splitE164Phone", () => {
	it.each([
		["+966500000001", "966", "500000001"],
		["+971501234567", "971", "501234567"],
		["+96550012345", "965", "50012345"],
		["+97336001234", "973", "36001234"],
		["+96891234567", "968", "91234567"],
		["+97433123456", "974", "33123456"],
		["+201001234567", "20", "1001234567"],
		["+962791234567", "962", "791234567"],
		["+14155550123", "1", "4155550123"],
		["+79161234567", "7", "9161234567"],
		["+447700900123", "44", "7700900123"],
		["+919876543210", "91", "9876543210"],
		["00966500000001", "966", "500000001"],
		["+966 50-000 (0001)", "966", "500000001"],
	])("splits %s", (phone, countryCode, number) => {
		expect(splitE164Phone(phone)).toEqual({ country_code: countryCode, number });
	});

	it.each([
		"0500000001",
		"966500000001",
		"+0966500000001",
		"+96650",
		"+1234567890123456",
		"",
		"+966abc",
	])("refuses %j", (phone) => {
		expect(splitE164Phone(phone)).toBeNull();
	});
});

describe("toTapCustomer", () => {
	it("maps first name, last name, email and phone", () => {
		expect(
			toTapCustomer({
				firstName: " Test ",
				lastName: "User",
				email: "test@example.com",
				phone: "+966500000001",
			}),
		).toEqual({
			first_name: "Test",
			last_name: "User",
			email: "test@example.com",
			phone: { country_code: "966", number: "500000001" },
		});
	});

	it("accepts a phone alone or an email alone", () => {
		expect(toTapCustomer({ firstName: "A", phone: "+971501234567" })).toEqual({
			first_name: "A",
			phone: { country_code: "971", number: "501234567" },
		});
		expect(toTapCustomer({ firstName: "A", email: "a@example.com" })).toEqual({
			first_name: "A",
			email: "a@example.com",
		});
	});

	it("requires a first name and a contact", () => {
		expectRejected(() => toTapCustomer(undefined), "CUSTOMER_CONTACT_REQUIRED");
		expectRejected(
			() => toTapCustomer({ firstName: "  ", email: "a@example.com" }),
			"CUSTOMER_CONTACT_REQUIRED",
		);
		expectRejected(() => toTapCustomer({ firstName: "A" }), "CUSTOMER_CONTACT_REQUIRED");
	});

	it("drops an invalid contact with a warning when the other one works", () => {
		const warnings: string[] = [];
		expect(
			toTapCustomer({ firstName: "A", email: "not-an-email", phone: "+966500000001" }, (w) =>
				warnings.push(w),
			),
		).toEqual({ first_name: "A", phone: { country_code: "966", number: "500000001" } });
		expect(
			toTapCustomer({ firstName: "A", email: "a@example.com", phone: "0500" }, (w) =>
				warnings.push(w),
			),
		).toEqual({
			first_name: "A",
			email: "a@example.com",
		});
		expect(warnings).toHaveLength(2);
		expectRejected(
			() => toTapCustomer({ firstName: "A", email: "bad", phone: "bad" }),
			"CUSTOMER_CONTACT_REQUIRED",
		);
	});

	it("truncates names to the schema's UTF-16 limit without splitting an emoji", () => {
		const customer = toTapCustomer({
			firstName: "ع".repeat(200),
			lastName: "😀".repeat(200),
			email: "a@example.com",
		});
		if (!("first_name" in customer)) throw new Error("expected an inline customer");
		expect(customer.first_name).toHaveLength(149);
		// 149 code units would end on half of an emoji, so the cut lands one unit earlier.
		expect(customer.last_name).toHaveLength(148);
		expect(customer.last_name).toBe("😀".repeat(74));
	});
});

describe("tapSourceForMethods", () => {
	it("uses src_all (or the configured default) when nothing is restricted", () => {
		expect(tapSourceForMethods(undefined)).toBe("src_all");
		expect(tapSourceForMethods([])).toBe("src_all");
		expect(tapSourceForMethods([], "src_card")).toBe("src_card");
	});

	it.each(Object.entries(TAP_METHOD_SOURCES))("maps a lone %s to %s", (method, source) => {
		expect(tapSourceForMethods([method as PaymentMethod])).toBe(source);
	});

	it("treats duplicates as one method", () => {
		expect(tapSourceForMethods(["mada", "mada"])).toBe("src_sa.mada");
	});

	it("refuses restrictions Tap cannot enforce", () => {
		expectRejected(() => tapSourceForMethods(["card", "mada"]), "ALLOWED_METHODS_NOT_ENFORCEABLE");
		expectRejected(() => tapSourceForMethods(["stcpay"]), "ALLOWED_METHODS_NOT_ENFORCEABLE");
		expectRejected(() => tapSourceForMethods(["sadad"]), "ALLOWED_METHODS_NOT_ENFORCEABLE");
	});

	it("has a source or an explicit refusal for every core method", () => {
		for (const method of PAYMENT_METHODS) {
			if (method in TAP_METHOD_SOURCES) expect(tapSourceForMethods([method])).toMatch(/^src_/);
			else expectRejected(() => tapSourceForMethods([method]), "ALLOWED_METHODS_NOT_ENFORCEABLE");
		}
	});
});

describe("toTapChargeRequest", () => {
	it("builds the hosted-checkout charge", () => {
		const input = checkoutInput({ locale: "ar", expiresInMinutes: 15 });
		expect(toTapChargeRequest(input, { merchantId: "599424" })).toEqual({
			amount: 10.5,
			currency: "SAR",
			customer: {
				first_name: "Test",
				last_name: "User",
				email: "test@example.com",
				phone: { country_code: "966", number: "500000001" },
			},
			source: { id: "src_all" },
			redirect: { url: input.urls.return },
			post: { url: input.urls.notification },
			reference: { order: "gccpay-fx-1", idempotent: "gccpay-fx-1-idem-a" },
			description: "gcc-payments tap fixture 1",
			// The requested lifetime is recorded too, for reads whose response omits the expiry.
			metadata: { orderReferenceId: "gccpay-fx-1", gcc_expiry_minutes: "15" },
			threeDSecure: true,
			customer_initiated: true,
			save_card: false,
			merchant: { id: "599424" },
			transaction: { expiry: { period: 15, type: "MINUTE" } },
		});
	});

	it("formats 3-decimal currencies exactly", () => {
		expect(
			toTapChargeRequest(checkoutInput({ totalAmount: { amount: "1.234", currency: "KWD" } }))
				.amount,
		).toBe(1.234);
		expect(
			toTapChargeRequest(checkoutInput({ totalAmount: { amount: "0.1", currency: "BHD" } })).amount,
		).toBe(0.1);
	});

	it("rejects excess precision before dispatch instead of letting Tap round", () => {
		expectRejected(
			() =>
				toTapChargeRequest(checkoutInput({ totalAmount: { amount: "0.1234", currency: "KWD" } })),
			"INVALID_AMOUNT",
		);
		expectRejected(
			() =>
				toTapChargeRequest(checkoutInput({ totalAmount: { amount: "10.505", currency: "SAR" } })),
			"INVALID_AMOUNT",
		);
	});

	it("clamps the hosted page lifetime to 5-60 minutes", () => {
		const period = (minutes: number) =>
			toTapChargeRequest(checkoutInput({ expiresInMinutes: minutes })).transaction?.expiry.period;
		expect(period(1)).toBe(5);
		expect(period(30.4)).toBe(30);
		expect(period(500)).toBe(60);
		expect(toTapChargeRequest(checkoutInput()).transaction).toBeUndefined();
	});

	it.each([
		0,
		-5,
		Number.NaN,
		Number.POSITIVE_INFINITY,
	])("refuses a non-positive or non-finite lifetime (%s) instead of dropping it", (minutes) => {
		expectRejected(
			() => toTapChargeRequest(checkoutInput({ expiresInMinutes: minutes })),
			"CHECKOUT_REJECTED",
		);
	});

	it.each([
		["return", { return: "ftp://merchant.example/return" }],
		["notification", { notification: "/relative/webhook" }],
	] as const)("refuses a %s URL that is not absolute http(s), before Tap sees it", (_what, url) => {
		const input = checkoutInput();
		expectRejected(
			() =>
				toTapChargeRequest({
					...input,
					urls: { ...input.urls, ...url } as unknown as typeof input.urls,
				}),
			"INVALID_URL",
		);
	});

	it("refuses an untrimmed idempotency key, which Tap would echo trimmed", () => {
		expectRejected(
			() => toTapChargeRequest(checkoutInput({ idempotencyKey: " key " })),
			"CHECKOUT_CREATION_FAILED",
		);
	});

	it("checks the currency of a single-method default source, not only of allowedMethods", () => {
		expectRejected(
			() => toTapChargeRequest(checkoutInput(), { defaultSourceId: "src_kw.knet" }),
			"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
		);
		const kwd = checkoutInput({ totalAmount: { amount: "1.000", currency: "KWD" } });
		expect(toTapChargeRequest(kwd, { defaultSourceId: "src_kw.knet" }).source).toEqual({
			id: "src_kw.knet",
		});
	});

	it("maps allowed methods and the default source", () => {
		expect(toTapChargeRequest(checkoutInput({ allowedMethods: ["mada"] })).source).toEqual({
			id: "src_sa.mada",
		});
		expect(toTapChargeRequest(checkoutInput(), { defaultSourceId: "src_card" }).source).toEqual({
			id: "src_card",
		});
		expectRejected(
			() => toTapChargeRequest(checkoutInput({ allowedMethods: ["card", "applepay"] })),
			"ALLOWED_METHODS_NOT_ENFORCEABLE",
		);
	});

	it("keeps emoji names and descriptions within the request schema's limits", () => {
		const body = toTapChargeRequest(
			checkoutInput({
				description: `a${"🧾".repeat(600)}`,
				customer: { firstName: "😀".repeat(100), lastName: `b${"👍".repeat(80)}`, email: "a@b.co" },
			}),
		);
		expect(tapCreateChargeRequestSchema.safeParse(body).success).toBe(true);
		expect(body.description).toBe(`a${"🧾".repeat(499)}`);
	});

	it("truncates long descriptions and omits empty ones and empty metadata", () => {
		const long = toTapChargeRequest(checkoutInput({ description: "x".repeat(1200) }));
		expect(long.description).toHaveLength(999);
		const bare = toTapChargeRequest(checkoutInput({ description: "  ", metadata: {} }));
		expect(bare.description).toBeUndefined();
		expect(bare.metadata).toBeUndefined();
	});

	it("rejects invalid metadata, references and provider data as 400-class plugin errors", () => {
		for (const [input, code] of [
			[checkoutInput({ metadata: { ["k".repeat(250)]: "v" } }), "CHECKOUT_REJECTED"],
			[checkoutInput({ metadata: { k: "v".repeat(1000) } }), "CHECKOUT_REJECTED"],
			[checkoutInput({ orderReferenceId: "r".repeat(100) }), "REFERENCE_ID_REQUIRED"],
			[checkoutInput({ orderReferenceId: " padded " }), "REFERENCE_ID_REQUIRED"],
			[checkoutInput({ idempotencyKey: " " }), "CHECKOUT_CREATION_FAILED"],
			[checkoutInput({ providerData: { unknown: true } }), "CHECKOUT_REJECTED"],
			[
				checkoutInput({ providerData: { statementDescriptor: "s".repeat(60) } }),
				"CHECKOUT_REJECTED",
			],
		] as const) {
			expectRejected(() => toTapChargeRequest(input), code);
		}
		expect(
			toTapChargeRequest(checkoutInput({ orderReferenceId: "r".repeat(99) })).reference?.order,
		).toHaveLength(99);
		expect(
			toTapChargeRequest(checkoutInput({ providerData: { statementDescriptor: "s".repeat(59) } }))
				.statement_descriptor,
		).toHaveLength(59);
		expectRejected(
			() => toTapChargeRequest(checkoutInput({ orderReferenceId: "" })),
			"REFERENCE_ID_REQUIRED",
		);
		expectRejected(
			() => toTapChargeRequest(checkoutInput({ customer: { firstName: "A" } })),
			"CUSTOMER_CONTACT_REQUIRED",
		);
	});

	it.each([
		["mada", "AED"],
		["knet", "SAR"],
		["benefit", "KWD"],
		["qpay", "SAR"],
		["omannet", "BHD"],
		["applepay", "EUR"],
	] as const)("refuses %s in %s before dispatch", (method, currency) => {
		const amount = currency === "KWD" || currency === "BHD" ? "1.000" : "1.00";
		expectRejected(
			() =>
				toTapChargeRequest(
					checkoutInput({ allowedMethods: [method], totalAmount: { amount, currency } }),
				),
			"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
		);
	});

	it("accepts each method in its own currencies", () => {
		for (const [method, currencies] of Object.entries(TAP_METHOD_CURRENCIES)) {
			for (const currency of currencies) {
				const amount =
					currency === "KWD" || currency === "BHD" || currency === "OMR" ? "1.000" : "1.00";
				const body = toTapChargeRequest(
					checkoutInput({
						allowedMethods: [method as PaymentMethod],
						totalAmount: { amount, currency },
					}),
				);
				expect(body.currency).toBe(currency);
			}
		}
		expect(
			toTapChargeRequest(
				checkoutInput({
					allowedMethods: ["card"],
					totalAmount: { amount: "1.00", currency: "EUR" },
				}),
			).source,
		).toEqual({ id: "src_card" });
	});

	it("takes Apple Pay in OMR, which Tap lists for it", () => {
		const body = toTapChargeRequest(
			checkoutInput({
				allowedMethods: ["applepay"],
				totalAmount: { amount: "1.000", currency: "OMR" },
			}),
		);
		expect(body).toMatchObject({ currency: "OMR", source: { id: "src_apple_pay" } });
	});

	it("warns when Tap would have to post to localhost", () => {
		const warnings: string[] = [];
		const input = checkoutInput();
		toTapChargeRequest(
			{ ...input, urls: { ...input.urls, notification: "http://localhost:3000/api/auth/hook" } },
			{ onWarning: (message) => warnings.push(message) },
		);
		toTapChargeRequest(input, { onWarning: (message) => warnings.push(message) });
		expect(warnings).toEqual([expect.stringContaining("localhost")]);
	});

	it("passes a statement descriptor from provider data", () => {
		expect(
			toTapChargeRequest(checkoutInput({ providerData: { statementDescriptor: "GCC STORE" } }))
				.statement_descriptor,
		).toBe("GCC STORE");
	});
});

describe("fromTapCharge (recorded fixtures)", () => {
	it("maps an initiated charge", () => {
		const state = fromTapCharge(chargeFixture("charge-initiated-sar"));
		expect(state).toMatchObject({
			providerOrderId: "chg_TS03A4120261937Bm420212603",
			orderReferenceId: "gccpay-fx-1",
			status: "new",
			totalAmount: { amount: "10.50", currency: "SAR" },
			capturedAmountMinor: 0,
			refundedAmountMinor: 0,
			operations: [],
			attempts: [{ id: "chg_TS03A4120261937Bm420212603", status: "initiated" }],
		});
		expect(state.paymentMethod).toBeUndefined();
		expect(state.failureReason).toBeUndefined();
	});

	it("strips the hosted page URL from raw but reports it as the payable checkout URL", () => {
		const state = fromTapCharge(chargeFixture("charge-initiated-sar"), [], { now: fixtureClock });
		expect(JSON.stringify(state.raw)).not.toContain("checkout.tap.company");
		expect(state.checkoutUrl).toMatch(/^https:\/\/checkout\.tap\.company\//);
		expect(state.requestKey).toBe("gccpay-fx-1-idem-a");
	});

	it("reports the page's expiry on every status, and no checkout URL once it has passed", () => {
		const expiresAt = new Date(1796240261603 + 30 * 60_000).toISOString();
		const initiated = chargeFixture("charge-initiated-sar");
		const atExpiry = () => new Date(expiresAt);
		expect(fromTapCharge(initiated, [], { now: fixtureClock }).expiresAt).toBe(expiresAt);
		const expired = fromTapCharge(initiated, [], { now: atExpiry });
		expect(expired).toMatchObject({ status: "new", expiresAt });
		expect(expired).not.toHaveProperty("checkoutUrl");
		expect(fromTapCharge(chargeFixture("charge-captured-sar")).expiresAt).toBe(expiresAt);
		expect(FIXTURE_NOW.getTime()).toBeLessThan(Date.parse(expiresAt));
	});

	it("reports no checkout URL once the charge is no longer payable", () => {
		const declined = fromTapCharge(chargeFixture("charge-declined-at-create-knet"));
		expect(declined.status).toBe("declined");
		expect(declined.checkoutUrl).toBeUndefined();
		expect(declined.requestKey).toBeUndefined();
	});

	it("adds refunds discovered through the refund API without dropping listed ones", () => {
		const charge = chargeFixture("charge-partially-refunded-sar");
		const listed = refundFixture("refund-get-sar");
		const extra = { ...listed, id: "re_discovered", amount: 1, status: "PENDING" };
		const state = fromTapCharge(charge, [listed, extra]);
		expect(state.operations?.filter((op) => op.kind === "refunded").map((op) => op.id)).toEqual([
			"re_TS05A1620261941Fi990212576",
			"re_TS01A1820261941n2BP0212243",
			"re_TS02A3320261941Pc9b0212644",
			"re_TS03A3520261941Mi990212353",
			"re_discovered",
		]);
		expect(state.operations?.at(-1)).toMatchObject({ amountMinor: 100, state: "pending" });
		expect(state.refundedAmountMinor).toBe(750);
		expect(() => fromTapCharge(charge, [{ ...extra, charge_id: "chg_someone_else" }])).toThrow(
			/belongs to/,
		);
	});

	it("maps a captured SAR charge with card details", () => {
		const state = fromTapCharge(chargeFixture("charge-captured-sar"));
		expect(state).toMatchObject({
			status: "fully_captured",
			capturedAmountMinor: 1050,
			refundedAmountMinor: 0,
			paymentMethod: { method: "card", brand: "mastercard", last4: "0008" },
			operations: [
				{
					id: "chg_TS03A4120261937Bm420212603",
					kind: "captured",
					amountMinor: 1050,
					currency: "SAR",
					// The capture is the charge, so it carries the checkout's idempotency key.
					requestKey: "gccpay-fx-1-idem-a",
				},
			],
			attempts: [{ status: "paid" }],
		});
	});

	it("leaves the request key off a capture whose charge recorded none", () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.reference = { ...charge.reference, idempotent: null };
		const capture = fromTapCharge(charge).operations?.[0];
		expect(capture?.kind).toBe("captured");
		expect(capture).not.toHaveProperty("requestKey");
	});

	it("maps a captured KWD charge with 3 decimals", () => {
		const state = fromTapCharge(chargeFixture("charge-captured-kwd"));
		expect(state).toMatchObject({
			status: "fully_captured",
			totalAmount: { amount: "1.234", currency: "KWD" },
			capturedAmountMinor: 1234,
		});
	});

	it("maps partial refunds from charge.refunds.refund[]", () => {
		const state = fromTapCharge(chargeFixture("charge-partially-refunded-sar"));
		expect(state.status).toBe("partially_refunded");
		expect(state.refundedAmountMinor).toBe(750);
		const refunds = state.operations?.filter((operation) => operation.kind === "refunded") ?? [];
		expect(refunds.map((operation) => operation.amountMinor)).toEqual([200, 200, 200, 150]);
		expect(
			refunds.every((operation) => operation.state === "succeeded" && !operation.reference),
		).toBe(true);
	});

	it("maps a fully refunded charge (Tap keeps it CAPTURED)", () => {
		const charge = chargeFixture("charge-fully-refunded-sar");
		expect(charge.status).toBe("CAPTURED");
		const state = fromTapCharge(charge);
		expect(state.status).toBe("fully_refunded");
		expect(state.refundedAmountMinor).toBe(1050);
		expect(state.attempts).toEqual([{ id: charge.id, status: "refunded" }]);
	});

	it("counts only settled refunds; pending and unknown ones stay reported", () => {
		const charge = chargeFixture("charge-partially-refunded-sar");
		const [first, second, third] = charge.refunds?.refund ?? [];
		if (!first || !second || !third) throw new Error("fixture changed");
		first.status = "PENDING";
		second.status = "TIMED_OUT";
		third.status = "FAILED";
		const state = fromTapCharge(charge);
		expect(state.refundedAmountMinor).toBe(150);
		expect(state.status).toBe("partially_refunded");
		expect(
			state.operations
				?.filter((operation) => operation.kind === "refunded")
				.map((operation) => operation.state),
		).toEqual(["pending", "unknown", "failed", "succeeded"]);
	});

	it("keeps a charge whose only refund is pending fully captured", () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = {
			refund: [{ id: "re_pending", amount: 10.5, currency: "SAR", status: "PENDING" }],
		};
		const state = fromTapCharge(charge);
		expect(state.status).toBe("fully_captured");
		expect(state.refundedAmountMinor).toBe(0);
	});

	it("maps failed, cancelled and declined-at-create charges with Tap's reason", () => {
		expect(fromTapCharge(chargeFixture("charge-failed"))).toMatchObject({
			status: "declined",
			failureReason: "Failed, Unspecified Failure (408)",
			attempts: [{ status: "failed", failureReason: "Failed, Unspecified Failure (408)" }],
			capturedAmountMinor: 0,
		});
		expect(fromTapCharge(chargeFixture("charge-cancelled"))).toMatchObject({
			status: "canceled",
			failureReason: "Cancelled (302)",
		});
		expect(fromTapCharge(chargeFixture("charge-declined-at-create-knet"))).toMatchObject({
			status: "declined",
			totalAmount: { amount: "1.000", currency: "KWD" },
			paymentMethod: { method: "knet" },
			failureReason: "Declined, Tap (515)",
		});
	});

	it("maps abandoned and voided objects", () => {
		const abandoned = webhookPayload("charge-abandoned-merchant-notifier");
		expect(fromTapCharge(abandoned as never)).toMatchObject({
			status: "expired",
			failureReason: "Abandoned (301)",
		});
		const voided = {
			...chargeFixture("charge-initiated-sar"),
			id: "auth_x",
			object: "authorize",
			status: "VOID",
		};
		expect(fromTapCharge(voided)).toMatchObject({
			status: "voided",
			capturedAmountMinor: 0,
			operations: [{ id: "auth_x", kind: "voided", amountMinor: 1050 }],
		});
	});

	it("refuses inconsistent financial history", () => {
		const refundedButUnpaid = chargeFixture("charge-partially-refunded-sar");
		refundedButUnpaid.status = "INITIATED";
		expect(() => fromTapCharge(refundedButUnpaid)).toThrow(/has refunds/);
		const overRefunded = chargeFixture("charge-captured-sar");
		overRefunded.refunds = { refund: [{ id: "re_a", amount: 11, status: "REFUNDED" }] };
		expect(() => fromTapCharge(overRefunded)).toThrow(/exceed/);
		const duplicate = chargeFixture("charge-captured-sar");
		duplicate.refunds = {
			refund: [
				{ id: "re_a", amount: 1, status: "REFUNDED" },
				{ id: "re_a", amount: 1, status: "REFUNDED" },
			],
		};
		expect(() => fromTapCharge(duplicate)).toThrow(/twice/);
		// A summary in another currency is withheld with an explicit gap naming it, not a mapping
		// error that makes the whole charge unreadable (review round 12, contradictory summaries).
		const otherCurrency = chargeFixture("charge-captured-sar");
		otherCurrency.refunds = {
			refund: [{ id: "re_a", amount: 1, currency: "KWD", status: "REFUNDED" }],
		};
		const withheld = fromTapCharge(otherCurrency);
		expect(withheld.incomplete).toContain("re_a");
		expect([withheld.refundedAmountMinor, withheld.operations?.map((op) => op.id)]).toEqual([
			0,
			[otherCurrency.id],
		]);
		expect(() =>
			fromTapCharge({ ...chargeFixture("charge-captured-sar"), currency: "JPY" }),
		).toThrow(/currency/);
	});
});

describe("discrepancy marking", () => {
	/** The error `run` throws, which must be a `PaymentProviderError`. */
	function providerErrorOf(run: () => unknown): PaymentProviderError {
		try {
			run();
		} catch (error) {
			expect(error).toBeInstanceOf(PaymentProviderError);
			return error as PaymentProviderError;
		}
		throw new Error("expected a provider error");
	}

	it.each([
		[
			"refunds on a charge that captured nothing",
			() => ({ ...chargeFixture("charge-partially-refunded-sar"), status: "INITIATED" }),
			/has refunds/,
		],
		[
			"refunds beyond the capture",
			() => ({
				...chargeFixture("charge-captured-sar"),
				refunds: { refund: [{ id: "re_a", amount: 11, status: "REFUNDED" }] },
			}),
			/exceed/,
		],
		[
			"a refund listed twice",
			() => ({
				...chargeFixture("charge-captured-sar"),
				refunds: {
					refund: [
						{ id: "re_a", amount: 1, status: "REFUNDED" },
						{ id: "re_a", amount: 1, status: "REFUNDED" },
					],
				},
			}),
			/twice/,
		],
	])("marks money that does not add up as a discrepancy: %s", (_name, charge, message) => {
		const error = providerErrorOf(() => fromTapCharge(charge()));
		expect(error.message).toMatch(message);
		expect([error.discrepancy, error.rejected]).toEqual([true, false]);
	});

	it.each([
		["an unknown status", () => ({ ...chargeFixture("charge-captured-sar"), status: "WHATEVER" })],
		[
			"an unsupported currency",
			() => ({ ...chargeFixture("charge-captured-sar"), currency: "JPY" }),
		],
		["an invalid amount", () => ({ ...chargeFixture("charge-captured-sar"), amount: "1.2.3" })],
		[
			"an entry that is not a refund",
			() => ({
				...chargeFixture("charge-captured-sar"),
				refunds: { refund: [{ id: "chg_x", amount: 1, status: "REFUNDED" }] },
			}),
		],
		[
			"an object that is not a charge",
			() => ({ ...chargeFixture("charge-captured-sar"), id: "re_x" }),
		],
	])("leaves shape and identity errors unmarked: %s", (_name, charge) => {
		expect(providerErrorOf(() => fromTapCharge(charge() as never)).discrepancy).toBe(false);
	});

	it("leaves a refund read in another currency unmarked", () => {
		const refund = refundFixture("refund-get-sar");
		expect(providerErrorOf(() => fromTapRefund(refund, "KWD")).discrepancy).toBe(false);
	});

	it("leaves a malformed webhook payload unmarked", () => {
		expect(
			providerErrorOf(() => toTapCanonicalEvents({ id: "chg_x", object: "charge" })).discrepancy,
		).toBe(false);
	});
});

describe("payment method details", () => {
	const withSource = (paymentMethod: string, card?: Record<string, string>) => ({
		...chargeFixture("charge-captured-sar"),
		source: { payment_method: paymentMethod },
		card: card ?? null,
	});

	it.each([
		["MADA", "mada"],
		["APPLE_PAY", "applepay"],
		["GOOGLE_PAY", "googlepay"],
		["SAMSUNG_PAY", "samsungpay"],
		["STC_PAY", "stcpay"],
		["KNET", "knet"],
		["BENEFIT", "benefit"],
		["NAPS", "qpay"],
		["OMANNET", "omannet"],
		["BENEFITPAY", "benefit"],
		["BENEFIT_PAY", "benefit"],
		["Benefit Pay", "benefit"],
		["apple-pay", "applepay"],
		["VISA", "card"],
		["AMERICAN_EXPRESS", "card"],
		["TABBY", "tabby"],
	])("maps %s to %s", (raw, method) => {
		expect(tapPaymentMethodDetails(withSource(raw))?.method).toBe(method);
	});

	it("uses the card brand and only valid last-four digits", () => {
		expect(tapPaymentMethodDetails(withSource("VISA"))).toEqual({ method: "card", brand: "visa" });
		expect(
			tapPaymentMethodDetails(withSource("MADA", { brand: "MADA", last_four: "0007" })),
		).toEqual({
			method: "mada",
			brand: "mada",
			last4: "0007",
		});
		expect(
			tapPaymentMethodDetails(withSource("VISA", { scheme: "VISA", last_four: "12" })),
		).toEqual({
			method: "card",
			brand: "visa",
		});
		expect(tapPaymentMethodDetails(withSource(""))).toBeUndefined();
	});
});

describe("truncateUtf16", () => {
	it("cuts by UTF-16 length and never leaves half a surrogate pair", () => {
		expect(truncateUtf16("abc", 5)).toBe("abc");
		expect(truncateUtf16("abcdef", 3)).toBe("abc");
		expect(truncateUtf16("a😀b", 2)).toBe("a");
		expect(truncateUtf16("a😀b", 3)).toBe("a😀");
		expect(truncateUtf16("😀😀", 3)).toHaveLength(2);
	});
});

describe("fromTapRefund", () => {
	it("maps recorded refunds with their merchant reference and request key", () => {
		expect(fromTapRefund(refundFixture("refund-create-sar"))).toEqual({
			id: "re_TS05A1620261941Fi990212576",
			kind: "refunded",
			amountMinor: 200,
			currency: "SAR",
			state: "succeeded",
			reference: "gccpay-fx-1-rf-a",
			requestKey: "gccpay-fx-1-rf-a-idem",
			// Rewritten expectation (fixer, round 28, adapter important 3): the public mapper marks a key
			// read from data observed; only the provider's verified boundaries promote it.
			requestKeyAttribution: "observed",
			// The top-level `created` (epoch milliseconds) as ISO 8601 (round 13, finding C).
			createdAt: new Date(1796240476670).toISOString(),
		});
		expect(fromTapRefund(refundFixture("refund-create-kwd"))).toMatchObject({
			amountMinor: 123,
			currency: "KWD",
			requestKey: "gccpay-fx-kwd-rf-a-idem",
		});
	});

	it("checks the expected currency", () => {
		expect(() => fromTapRefund(refundFixture("refund-create-kwd"), "SAR")).toThrow(/currency/);
	});
});

describe("helpers", () => {
	it("formats Tap response text", () => {
		expect(tapResponseText({ code: "000", message: "Captured" })).toBe("Captured (000)");
		expect(tapResponseText({ code: 515 })).toBe("515");
		expect(tapResponseText({ message: "Declined" })).toBe("Declined");
		expect(tapResponseText(null)).toBeUndefined();
	});

	it("computes the hosted page expiry", () => {
		expect(tapCheckoutExpiresAt(chargeFixture("charge-initiated-sar"))).toBe(
			new Date(1796240261603 + 30 * 60_000).toISOString(),
		);
		const charge = chargeFixture("charge-initiated-sar");
		charge.transaction = { created: "1796240261602", expiry: { period: 2, type: "HOUR" } };
		expect(tapCheckoutExpiresAt(charge)).toBe(
			new Date(1796240261602 + 2 * 3_600_000).toISOString(),
		);
		charge.transaction = { created: "1796240261602", expiry: { period: 2, type: "DAY" } };
		expect(tapCheckoutExpiresAt(charge)).toBeUndefined();
		charge.transaction = { created: "abc" as never };
		expect(tapCheckoutExpiresAt(charge)).toBeUndefined();
	});
});

describe("toTapCanonicalEvents", () => {
	it("maps a captured charge delivery to a captured event keyed by the charge ID", () => {
		expect(toTapCanonicalEvents(webhookPayload("charge-captured-sar"))).toEqual([
			{
				kind: "captured",
				provider: "tap",
				orderId: "chg_TS03A4120261937Bm420212603",
				orderReferenceId: "gccpay-fx-1",
				captureId: "chg_TS03A4120261937Bm420212603",
				amountMinor: 1050,
				currency: "SAR",
				// Round 16 (adapter important 1): the minimal projection, never the payer's identity.
				raw: tapWebhookProjection(webhookPayload("charge-captured-sar")),
			},
		]);
		expect(toTapCanonicalEvents(webhookPayload("charge-captured-kwd"))[0]).toMatchObject({
			kind: "captured",
			amountMinor: 1234,
			currency: "KWD",
		});
	});

	it("maps lifecycle deliveries", () => {
		expect(toTapCanonicalEvents(webhookPayload("charge-failed"))).toMatchObject([
			{
				kind: "declined",
				orderId: "chg_TS02A4220261942Pm5i0212589",
				// Round 17 (adapter important 4): the webhook projection keeps the response code and
				// drops Tap's free-text message (it can carry a payer's name), so an event mapped from a
				// delivery reports the code alone. The order's own read still carries the message.
				reason: "408",
			},
		]);
		expect(toTapCanonicalEvents(webhookPayload("charge-abandoned-legacy-notifier"))).toMatchObject([
			{
				kind: "expired",
				orderId: "chg_TS05A4320261942o9KR0212688",
				orderReferenceId: "gccpay-fx-abandon",
			},
		]);
		expect(
			toTapCanonicalEvents(webhookPayload("charge-abandoned-merchant-notifier")),
		).toMatchObject([{ kind: "expired" }]);
		expect(toTapCanonicalEvents(webhookPayload("charge-cancelled"))).toMatchObject([
			{ kind: "canceled", orderId: "chg_TS06A4520261942Mq9e0212809" },
		]);
	});

	it.each([
		["INITIATED", "updated"],
		["IN_PROGRESS", "updated"],
		["TIMEDOUT", "updated"],
		["UNKNOWN", "updated"],
		["DECLINED", "declined"],
		["RESTRICTED", "declined"],
		["AUTHORIZED", "authorized"],
		// Tap lists a charge-level VOID among failed payments: a failed charge, not a reversal.
		["VOID", "declined"],
	] as const)("maps a %s charge to %s", (status, kind) => {
		const [event] = toTapCanonicalEvents({ ...webhookPayload("charge-failed"), status });
		expect(event?.kind).toBe(kind);
		if (kind === "updated") expect(event).toMatchObject({ status: "new" });
	});

	it("maps only an authorization's VOID to a void, under the authorization's own ID", () => {
		const auth = {
			...webhookPayload("charge-failed"),
			id: "auth_TS02A4220261942Pm5i0212589",
			object: "authorize",
			status: "VOID",
		};
		expect(toTapCanonicalEvents(auth)).toMatchObject([
			{ kind: "voided", voidId: "auth_TS02A4220261942Pm5i0212589", amountMinor: 100 },
		]);
	});

	it("maps refund deliveries with the parent charge as orderId", () => {
		expect(toTapCanonicalEvents(webhookPayload("refund-sar"))).toEqual([
			{
				kind: "refunded",
				provider: "tap",
				orderId: "chg_TS03A4120261937Bm420212603",
				refundId: "re_TS05A1620261941Fi990212576",
				amountMinor: 200,
				currency: "SAR",
				state: "succeeded",
				// Round 16 (adapter important 1): the minimal projection, never the payer's identity.
				raw: tapWebhookProjection(webhookPayload("refund-sar")),
			},
		]);
		expect(toTapCanonicalEvents(webhookPayload("refund-kwd"))[0]).toMatchObject({
			kind: "refunded",
			amountMinor: 123,
			currency: "KWD",
		});
	});

	it("never takes orderReferenceId for a refund from unsigned metadata", () => {
		const [event] = toTapCanonicalEvents(webhookPayload("refund-sar"));
		expect(event && "orderReferenceId" in event).toBe(false);
	});

	it.each([
		["PENDING", "pending"],
		["ACCEPTED", "pending"],
		["FAILED", "failed"],
		["TIMED_OUT", "unknown"],
	] as const)("reports a %s refund as %s, not refunded", (status, state) => {
		expect(toTapCanonicalEvents({ ...webhookPayload("refund-sar"), status })).toMatchObject([
			{ kind: "refunded", state },
		]);
	});

	it("emits a refunded event per refund listed on a captured charge", () => {
		const charge = chargeFixture("charge-partially-refunded-sar") as unknown as Record<
			string,
			unknown
		>;
		const events = toTapCanonicalEvents(charge);
		expect(events.map((event) => event.kind)).toEqual([
			"captured",
			"refunded",
			"refunded",
			"refunded",
			"refunded",
		]);
		expect(events[1]).toMatchObject({
			refundId: "re_TS05A1620261941Fi990212576",
			state: "succeeded",
		});
	});

	it("routes a captured authorization to a re-fetch", () => {
		expect(
			toTapCanonicalEvents({
				...webhookPayload("charge-captured-sar"),
				id: "auth_x",
				object: "authorize",
			}),
		).toMatchObject([{ kind: "updated", orderId: "auth_x" }]);
	});

	it("maps an undocumented charge status to a re-fetch instead of refusing the delivery", () => {
		const charge = webhookPayload("charge-captured-sar");
		expect(toTapCanonicalEvents({ ...charge, status: "PAID" })).toEqual([
			{
				kind: "updated",
				provider: "tap",
				orderId: charge.id,
				// Round 16 (adapter important 1): the minimal projection, never the payer's identity.
				raw: tapWebhookProjection({ ...charge, status: "PAID" }),
			},
		]);
	});

	it.each([
		["EXPIRED", "expired"],
		["CANCELED", "canceled"],
		["DEFERRED", "updated"],
		["TIMED_OUT", "updated"],
	] as const)("maps a %s charge webhook to %s", (status, kind) => {
		const charge = { ...webhookPayload("charge-cancelled"), status };
		const [event] = toTapCanonicalEvents(charge);
		expect(event?.kind).toBe(kind);
		const state = fromTapCharge({ ...chargeFixture("charge-cancelled"), status });
		expect(state.attempts?.[0]?.status).toBe(kind === "updated" ? "initiated" : "failed");
	});

	it("returns unknown for objects it does not handle", () => {
		expect(toTapCanonicalEvents({ id: "inv_1", object: "invoice", status: "PAID" })).toEqual([
			{
				kind: "unknown",
				provider: "tap",
				orderId: "inv_1",
				eventType: "invoice.PAID",
				raw: { id: "inv_1", object: "invoice", status: "PAID" },
			},
		]);
		expect(toTapCanonicalEvents({})).toMatchObject([
			{ kind: "unknown", eventType: "unrecognized.unknown" },
		]);
	});

	it("throws on malformed charge and refund payloads", () => {
		const charge = webhookPayload("charge-captured-sar");
		expect(() => toTapCanonicalEvents({ ...charge, amount: "ten" })).toThrow(PaymentProviderError);
		expect(() => toTapCanonicalEvents({ ...charge, status: 7 })).toThrow(/malformed/);
		expect(() => toTapCanonicalEvents({ ...charge, currency: "XYZ" })).toThrow(/currency/);
		const refund = webhookPayload("refund-sar");
		const { charge_id: _drop, ...withoutCharge } = refund;
		expect(() => toTapCanonicalEvents(withoutCharge)).toThrow(/malformed refund/);
		expect(() => toTapCanonicalEvents({ ...refund, amount: 1.001 })).toThrow(/more decimals/);
	});
});
