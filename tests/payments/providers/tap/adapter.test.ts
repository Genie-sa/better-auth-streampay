import { describe, expect, it, vi } from "vitest";
import {
	isDefinitiveRejection,
	PaymentPluginError,
	PaymentProviderError,
} from "../../../../src/payments/core/errors";
import { PAYMENT_CURRENCIES } from "../../../../src/payments/core/money";
import { isCanonicalStatus } from "../../../../src/payments/core/status";
import {
	PAYMENT_METHODS,
	type PaymentMethod,
	type PaymentOrderState,
} from "../../../../src/payments/core/types";
import { assertSnapshotTotals, snapshotMoney } from "../../../../src/payments/plugins/snapshot";
import { moyasarOperationCreatedAt } from "../../../../src/payments/providers/moyasar/adapter";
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
	tapCreatedAt,
	tapResponseText,
} from "../../../../src/payments/providers/tap/adapter";
import { tapCreateChargeRequestSchema } from "../../../../src/payments/providers/tap/schemas";
import {
	formatTapDecimal,
	isTapNativeId,
	tapWebhookProjection,
} from "../../../../src/payments/providers/tap/webhook";
import { moyasarApi } from "../../_moyasar-api";
import {
	BASE_URL,
	chargeFixture,
	checkoutInput,
	type FakeRoute,
	FIXTURE_NOW,
	fakeFetch,
	fixtureClock,
	logs,
	refundFixture,
	tapAdapter,
	webhookPayload,
	withOwnKey,
} from "./helpers";

const charge = chargeFixture("charge-captured-sar");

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

const CHARGE_ID = "chg_TS03A4120261937Bm420212603";

const OUR_REFUND_ID = "re_TS05A1620261941Fi990212576";

function tapProvider(routes: FakeRoute[]) {
	const { provider: tap, http } = tapAdapter(routes, { baseUrl: BASE_URL }, { now: fixtureClock });
	return { ...http, log: logs(), tap };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

const captured = () => chargeFixture("charge-captured-sar");

const initiated = () => chargeFixture("charge-initiated-sar");

function listedMoney(state: PaymentOrderState): { refunded: number; voided: number } {
	const money = snapshotMoney(state);
	expect([money.unexplainedRefundedMinor, money.unexplainedVoidedMinor]).toEqual([0, 0]);
	return { refunded: money.listedRefundedMinor, voided: money.listedVoidedMinor };
}

function checkBalances(
	state: PaymentOrderState,
	captured: number,
	refund: number,
	reversal: number,
) {
	expect(state.incomplete).toBeUndefined();
	assertSnapshotTotals({ currency: state.totalAmount.currency }, state);
	const listed = listedMoney(state);
	expect([
		state.capturedAmountMinor,
		state.refundedAmountMinor,
		listed.refunded,
		listed.voided,
	]).toEqual([captured, refund, refund, reversal]);
	if (state.voidedAmountMinor !== undefined) expect(state.voidedAmountMinor).toBe(reversal);
	expect(new Set(state.operations?.map((op) => op.id)).size).toBe(state.operations?.length);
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
			requestKeyAttribution: "observed",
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

describe("Tap object identity", () => {
	it("will not infer a capture from inconsistent Tap object types", () => {
		const charge = { ...chargeFixture("charge-captured-sar"), object: "authorize" };
		expect(() => fromTapCharge(charge)).toThrow();
	});

	it.each(["refund", "invoice"])("refuses a chg_ object labelled %s", (object) => {
		const charge = { ...chargeFixture("charge-captured-sar"), object };
		expect(() => fromTapCharge(charge)).toThrow(/is not a charge/);
	});

	it("maps a genuine captured authorization without crediting a capture (control)", () => {
		const authorization = {
			...chargeFixture("charge-captured-sar"),
			id: "auth_TS_fixture",
			object: "authorize",
		};
		const state = fromTapCharge(authorization);
		expect(state.capturedAmountMinor).toBe(0);
		expect(state.operations?.some((operation) => operation.kind === "captured")).toBe(false);
	});

	it("refuses a refund whose object contradicts its ID", () => {
		const refund = { ...refundFixture("refund-get-sar"), object: "charge" };
		expect(() => fromTapRefund(refund)).toThrow(/is not a refund/);
	});

	it("maps a relabelled webhook payload to no money event", () => {
		const charge = { ...chargeFixture("charge-captured-sar"), object: "authorize" };
		const events = toTapCanonicalEvents(charge as unknown as Record<string, unknown>);
		expect(events.map((event) => event.kind)).toEqual(["unknown"]);
	});

	it("refuses a direct charge read whose object contradicts its ID, without crediting anything", async () => {
		const relabelled = { ...chargeFixture("charge-captured-sar"), object: "authorize" };
		const { tap, log } = tapProvider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: relabelled },
		]);
		const error = await rejection(tap.fetchOrder(CHARGE_ID, log.ctx));
		expect((error as Error).message).toContain("identity mismatch");
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("refuses a create response whose object contradicts its ID", async () => {
		const relabelled = { ...chargeFixture("charge-initiated-sar"), object: "authorize" };
		const { tap, log } = tapProvider([{ method: "POST", path: "/v2/charges", body: relabelled }]);
		const error = await rejection(tap.createCheckout(checkoutInput(), log.ctx));
		expect((error as Error).message).toContain("identity mismatch");
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("refuses a refund create response or refund read whose object contradicts its ID", async () => {
		const relabelled = {
			...refundFixture("refund-get-sar"),
			object: "charge",
			reference: { idempotent: "fixture-key" },
		};
		const { tap, log } = tapProvider([
			{ method: "POST", path: "/v2/refunds", body: relabelled },
			{ method: "GET", path: `/v2/refunds/${OUR_REFUND_ID}`, body: relabelled },
		]);
		const created = await rejection(
			tap.refund(
				CHARGE_ID,
				{ totalAmount: { amount: "2.00", currency: "SAR" }, idempotencyKey: "fixture-key" },
				log.ctx,
			),
		);
		expect((created as Error).message).toContain("identity mismatch");
		const read = await rejection(tap.fetchRefund(CHARGE_ID, OUR_REFUND_ID, log.ctx));
		expect((read as Error).message).toContain("identity mismatch");
	});
});

describe("precision controls", () => {
	it.each(["KWD", "BHD", "OMR"] as const)("round-trips a three-decimal %s amount", (currency) => {
		expect(tapAmountToMinor("1.234", currency)).toBe(1234);
		expect(minorToTapAmount(1234, currency)).toBe(1.234);
	});
});

describe("an unusable optional timestamp drops the expiry", () => {
	it("preserves the captured amount when an optional expiry is outside the Date range", () => {
		const row = chargeFixture("charge-captured-sar");
		row.transaction = { ...row.transaction, created: Number.MAX_SAFE_INTEGER };
		const state = fromTapCharge(row);
		expect(state.capturedAmountMinor).toBe(1050);
		expect(state.expiresAt).toBeUndefined();
	});
});

describe("controls", () => {
	it.each([
		"KWD",
		"BHD",
		"OMR",
	] as const)("keeps a single minor unit in %s and detects excess precision", (currency) => {
		expect(minorToTapAmount(1, currency)).toBe(0.001);
		expect(tapAmountToMinor("0.0010", currency)).toBe(1);
		expect(() => tapAmountToMinor("0.0011", currency)).toThrow();
	});
});

it("gives no capture ID to a distinct void operation in either observation path", () => {
	const charge = captured();
	const voided = { ...charge, status: "VOID" };
	const captureId = fromTapCharge(charge).operations?.find((row) => row.kind === "captured")?.id;
	expect(captureId).toBe(charge.id);
	const operation = fromTapCharge(voided).operations?.find((row) => row.kind === "voided");
	const event = toTapCanonicalEvents(voided).find((row) => row.kind === "voided");
	expect(operation?.id).toBe(event?.voidId);
	expect(operation?.id).not.toBe(captureId);
});

it.each(["KWD", "BHD", "OMR"] as const)("round-trips ordinary minor amounts in %s", (currency) => {
	for (const minor of [1, 99, 100, 999, 1000, 1234, 999999]) {
		expect(tapAmountToMinor(minorToTapAmount(minor, currency), currency)).toBe(minor);
	}
	expect(() => tapAmountToMinor("1.2341", currency)).toThrow();
});

it.each([
	"KWD",
	"BHD",
	"OMR",
] as const)("rejects a positive sub-minor JSON amount in %s even in scientific notation", (currency) => {
	expect(() => tapAmountToMinor(1e-21, currency)).toThrow();
});

describe("VOID is a failed charge, or an authorization's release under its own ID", () => {
	it("reads a charge-level VOID as declined, with no void and no capture", () => {
		const voided = { ...captured(), status: "VOID", response: { code: "401", message: "Void" } };
		const state = fromTapCharge(voided);
		expect(state).toMatchObject({
			status: "declined",
			capturedAmountMinor: 0,
			operations: [],
			failureReason: "Void (401)",
		});
		expect(state.attempts?.[0]?.status).toBe("failed");
		expect(toTapCanonicalEvents(voided)).toMatchObject([{ kind: "declined", reason: "401" }]);
	});

	it("gives an authorization's void the authorization ID in fetch and webhook alike", () => {
		const auth = { ...initiated(), id: "auth_void", object: "authorize", status: "VOID" };
		const operation = fromTapCharge(auth).operations?.find((row) => row.kind === "voided");
		const event = toTapCanonicalEvents(auth).find((row) => row.kind === "voided");
		expect(operation?.id).toBe("auth_void");
		expect(event).toMatchObject({ voidId: "auth_void", amountMinor: 1050 });
	});
});

describe("Tap money rejects sub-minor precision in any notation", () => {
	it.each(["SAR", "KWD"] as const)("refuses exponent amounts finer than %s allows", (currency) => {
		expect(() => tapAmountToMinor(1e-7, currency)).toThrow(/more decimals/);
		expect(tapAmountToMinor(0, currency)).toBe(0);
	});

	it("leaves the webhook signer's formatting unchanged", () => {
		expect(formatTapDecimal(1e-21, 3)).toBe("0.000");
		expect(formatTapDecimal(10.5, 2)).toBe("10.50");
	});
});

describe("automatic authorization action limit", () => {
	function tap(routes: ReturnType<typeof fakeFetch>) {
		return tapAdapter([], { fetch: routes.fetch }, { now: fixtureClock }).provider;
	}

	it("enforces Tap's documented 168-hour automatic authorization action limit", async () => {
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/authorize", status: 400, body: { errors: [{ code: "1117" }] } },
		]);
		await tap(routes)
			.client.createAuthorize({
				amount: 1,
				currency: "SAR",
				source: { id: "tok_review" },
				redirect: { url: "https://merchant.example/return" },
				customer: { first_name: "Test", email: "tester@example.com" },
				auto: { type: "VOID", time: 169 },
			})
			.catch(() => undefined);
		expect(routes.calls).toHaveLength(0);
	});

	describe("Tap's automatic authorization action stays within 1-168 hours", () => {
		const authorize = (time: number) => ({
			amount: 1,
			currency: "SAR",
			source: { id: "tok_review" },
			redirect: { url: "https://merchant.example/return" },
			customer: { first_name: "Test", email: "tester@example.com" },
			auto: { type: "VOID" as const, time },
		});

		it("dispatches 168 hours", async () => {
			const routes = fakeFetch([
				{
					method: "POST",
					path: "/v2/authorize",
					status: 400,
					body: { errors: [{ code: "1117" }] },
				},
			]);
			await tap(routes)
				.client.createAuthorize(authorize(168))
				.catch(() => undefined);
			expect(routes.calls).toHaveLength(1);
		});

		it("refuses 0 hours before dispatch", async () => {
			const routes = fakeFetch([]);
			await expect(tap(routes).client.createAuthorize(authorize(0))).rejects.toThrow();
			expect(routes.calls).toHaveLength(0);
		});
	});
});

describe("Tap reports the charge as the payment", () => {
	it("sets providerPaymentId to the charge ID once money moved", () => {
		const captured = chargeFixture("charge-captured-sar");
		expect(fromTapCharge(captured).providerPaymentId).toBe(captured.id);
		const refunded = chargeFixture("charge-partially-refunded-sar");
		expect(fromTapCharge(refunded).providerPaymentId).toBe(refunded.id);
		// An authorization's VOID released a hold: the authorization is the payment.
		const released = {
			...chargeFixture("charge-initiated-sar"),
			id: "auth_x",
			object: "authorize",
			status: "VOID",
		};
		expect(fromTapCharge(released).providerPaymentId).toBe("auth_x");
	});

	it("leaves it unset for a charge-level VOID, a failed charge like DECLINED", () => {
		const voided = { ...chargeFixture("charge-captured-sar"), status: "VOID" };
		expect(fromTapCharge(voided)).toMatchObject({ status: "declined", capturedAmountMinor: 0 });
		expect(fromTapCharge(voided).providerPaymentId).toBeUndefined();
		const declined = { ...chargeFixture("charge-captured-sar"), status: "DECLINED" };
		expect(fromTapCharge(declined).providerPaymentId).toBeUndefined();
	});

	it.each([
		"charge-initiated-sar",
		"charge-failed",
		"charge-cancelled",
	])("leaves it unset while no money moved (%s)", (name) => {
		expect(fromTapCharge(chargeFixture(name)).providerPaymentId).toBeUndefined();
	});
});

it.each([
	"tap",
	"moyasar",
])("%s excludes the user-supplied metadata key from the reserved-prefix rejection", async (name) => {
	const p = name === "tap" ? tapAdapter().provider : moyasarApi().provider;
	const failure = await p
		.createCheckout(
			checkoutInput({ metadata: { "gcc_ https://order.example/private-path": "1" } }),
			logs().ctx,
		)
		.then(
			() => undefined,
			(error: Error) => error,
		);
	expect(failure?.message).toMatch(/reserved/);
	expect(failure?.message).not.toContain("private-path");
});

it.each<[string, number, number]>([
	["charge-captured-sar", 0, 0],
	["charge-partially-refunded-sar", 1, 200],
	["charge-partially-refunded-sar", 2, 400],
	["charge-partially-refunded-sar", 4, 750],
	["charge-fully-refunded-sar", 5, 1050],
])("Tap %s with %i refunds covers its prior spending bound", async (file, count, amount) => {
	const charge = chargeFixture(file);
	const summaries = charge.refunds?.refund?.slice(0, count) ?? [];
	charge.refunds = { refund: summaries };
	const rows = summaries.map((summary) =>
		withOwnKey({ ...refundFixture("refund-get-sar"), ...summary }),
	);
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: rows, has_more: false } },
	]);
	const provider = tapAdapter([], { fetch: network.fetch }).provider;
	checkBalances(await provider.fetchOrder(charge.id, logs().ctx), 1050, amount, 0);
	expect(network.calls).toHaveLength(2);
});

it.each(["charge", "authorize"])("Tap VOID on %s accounts for the release", (object) => {
	const charge = {
		...chargeFixture("charge-captured-sar"),
		id: object === "charge" ? "chg_one" : "auth_one",
		object,
		status: "VOID",
	};
	checkBalances(fromTapCharge(charge), 0, 0, object === "authorize" ? 1050 : 0);
});

it.each(["KWD", "BHD", "OMR"] as const)("Tap preserves three decimals in %s", (currency) => {
	const charge = { ...chargeFixture("charge-captured-sar"), amount: 1.234, currency };
	const refund = { ...refundFixture("refund-get-sar"), amount: 0.001, currency };
	checkBalances(fromTapCharge(charge, [refund]), 1234, 1, 0);
	expect(() => tapAmountToMinor("1.2341", currency)).toThrow();
});

it.each([
	"TIMEDOUT",
	"UNKNOWN",
])("a Tap %s charge retains the documented failure reason", (status) => {
	const charge = chargeFixture("charge-failed");
	charge.status = status;
	charge.response =
		status === "TIMEDOUT"
			? { code: "801", message: "Timed Out" }
			: { code: "901", message: "Unknown" };
	expect(fromTapCharge(charge).failureReason).toContain(charge.response.code);
});

describe("creation times", () => {
	/** The value, or a thrown error naming what was missing from a fixture. */
	function must<T>(value: T | null | undefined, what: string): T {
		if (value === null || value === undefined) throw new Error(`missing ${what}`);
		return value;
	}

	const charge = () => chargeFixture("charge-captured-sar");

	it("reads a Tap creation time only from a sane epoch in milliseconds", () => {
		const ms = 1796240476670;
		expect([tapCreatedAt(String(ms)), tapCreatedAt(ms)]).toEqual([
			new Date(ms).toISOString(),
			new Date(ms).toISOString(),
		]);
		// Seconds read as 1970; a far-future value or a non-integer is not a Tap timestamp.
		for (const value of ["1796240476", "99999999999999", 1.5, null, undefined])
			expect(tapCreatedAt(value as never)).toBeUndefined();
		expect(
			fromTapRefund({ ...refundFixture("refund-get-sar"), created: "1796240476" }),
		).not.toHaveProperty("createdAt");
		expect(moyasarOperationCreatedAt("not a date")).toBeUndefined();
		expect(moyasarOperationCreatedAt("2026-12-02T19:35:24.834Z")).toBe("2026-12-02T19:35:24.834Z");
	});

	it.each([
		["agree", 1796240476670, new Date(1796240476670).toISOString()],
		["disagree", 1796240476999, undefined],
	])("a Tap refund's creation time is kept only where its copies %s", async (_name, listedCreated, expected) => {
		const c = charge();
		const listed = refundFixture("refund-get-sar");
		c.refunds = {
			refund: [
				{ id: listed.id, amount: 2, currency: "SAR", status: "REFUNDED", created: 1796240476670 },
			],
		};
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [{ ...listed, amount: 2, created: String(listedCreated) }],
			has_more: false,
		});
		const state = await provider.fetchOrder(c.id, logs().ctx);
		const operation = must(
			state.operations?.find((o) => o.id === listed.id),
			"the refund operation",
		);
		expect(operation.createdAt).toBe(expected);
	});
});

it("rejects an impossible refund aggregate even when the remaining balance is absent", async () => {
	const ctx = logs().ctx;
	const { id, status, amount, currency } = chargeFixture("charge-captured-sar");
	const charge = { id, object: "charge", status, amount, currency, live_mode: false };
	function tap(routes: Parameters<typeof fakeFetch>[0]) {
		const api = fakeFetch(routes);
		return {
			api,
			provider: tapAdapter([], { fetch: api.fetch }).provider,
		};
	}
	const chargePath = `/v2/charges/${charge.id}`;
	const refundList = "/v2/refunds/list";

	const impossible = {
		...charge,
		refunds: { summary: { charge_amount: 10.5, refund_amount: 20, refunded_count: 1 } },
	};
	const { provider } = tap([
		{ method: "GET", path: chargePath, body: impossible },
		{ method: "POST", path: refundList, body: { refunds: [], has_more: false } },
	]);
	const seen = await provider.fetchOrder(charge.id, ctx);
	expect(snapshotMoney(seen).unexplainedRefundedMinor).toBe(0);
	// An invalid aggregate may warrant its own diagnostic. It cannot establish a missing valid refund balance.
	expect(seen.incomplete ?? "").not.toMatch(/summary reports more refunded/);
});

it("rejects an unrelated source ID prefix and uses the native grammar for refund IDs", () => {
	const charge = { ...chargeFixture("charge-captured-sar"), merchant: { id: "our-store" } };
	const receipt = {
		...refundFixture("refund-get-sar"),
		amount: 1,
		charge_id: charge.id,
		merchant: charge.merchant,
	};

	const projection = tapWebhookProjection({
		...charge,
		source: { id: "customer_Jane.Doe" },
		refunds: { refund: [{ ...receipt, id: "re_Jane.Doe" }] },
	});
	expect(projection).toMatchObject({
		source: { id: "[invalid id]" },
		refunds: { refund: [{ id: "re_[invalid id]" }] },
	});
});

it("recognizes the documented authorize ID when it is a charge source", () => {
	const charge = { ...chargeFixture("charge-captured-sar"), merchant: { id: "store" } };

	const id = "auth_TS015320221616g5FJ0906442";
	expect(isTapNativeId(id, "authorize")).toBe(true);
	expect(tapWebhookProjection({ ...charge, source: { id } }).source).toEqual({ id });
});

it("preserves observed attribution in public mappers given a listed refund", () => {
	const owner = { ...refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
	const idempotencyKey = owner.reference?.idempotent;
	if (!idempotencyKey) throw new Error("fixture lacks request key");
	const request = {
		idempotencyKey,
		currency: "SAR" as const,
		amountMinor: 100,
	};

	const state = fromTapCharge({ ...charge, refunds: { refund: [owner] } }, [owner]);
	const operations = [fromTapRefund(owner), state.operations?.find((op) => op.id === owner.id)];
	expect(operations.map((op) => op?.requestKey)).toEqual([
		request.idempotencyKey,
		request.idempotencyKey,
	]);
	expect(operations.map((op) => op?.requestKeyAttribution)).toEqual(["observed", "observed"]);
});

it("keeps a single publicly mapped refund observed", () => {
	const owner = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		amount: 1,
		reference: { idempotent: "review-owner" },
	};

	expect(fromTapRefund(owner).requestKeyAttribution).toBe("observed");
});
