import { brandInstance, isRecord, recogniseBrand } from "./guards";
import type { PaymentMoney } from "./types";
export const PAYMENT_CURRENCIES = [
	"SAR",
	"AED",
	"KWD",
	"BHD",
	"OMR",
	"QAR",
	"USD",
	"EGP",
	"JOD",
	"EUR",
	"GBP",
] as const;
export type PaymentCurrency = (typeof PAYMENT_CURRENCIES)[number];
export const CURRENCY_MINOR_UNIT_EXPONENT = {
	SAR: 2,
	AED: 2,
	KWD: 3,
	BHD: 3,
	OMR: 3,
	QAR: 2,
	USD: 2,
	EGP: 2,
	JOD: 3,
	EUR: 2,
	GBP: 2,
} as const satisfies Record<PaymentCurrency, number>;
export const DECIMAL_PATTERN = /^\d+(\.\d{1,3})?$/;
export type PaymentMoneyParseErrorCode =
	| "INVALID_FORMAT"
	| "UNKNOWN_CURRENCY"
	| "TOO_MANY_DECIMALS"
	| "AMOUNT_TOO_LARGE";
const MONEY_PARSE_ERROR_BRAND = Symbol.for("better-auth-gcc-payments.PaymentMoneyParseError");
/**
 * The fixed message of each parse code. A message never quotes the value it refused: a caller can
 * pass anything as an amount or currency by mistake (a private URL, a token), and the message
 * reaches API responses, logs and provider errors (live sandbox round 10, F10-2). The value stays
 * on `PaymentMoneyParseError.input` for code that needs it.
 */
const PARSE_MESSAGES: Readonly<Record<PaymentMoneyParseErrorCode, string>> = {
	INVALID_FORMAT:
		'Amount must be a canonical non-negative decimal string (e.g. "100.00"): no separators, sign, or scientific notation',
	UNKNOWN_CURRENCY: "Unsupported payment currency",
	TOO_MANY_DECIMALS: "Amount has more decimals than its currency supports",
	AMOUNT_TOO_LARGE: "Amount in minor units exceeds the safe-integer range",
};

/** The fixed message of a parse code (`PARSE_MESSAGES`), with the code: `… (INVALID_FORMAT)`. */
export function moneyParseMessage(code: PaymentMoneyParseErrorCode): string {
	return `${PARSE_MESSAGES[code]} (${code})`;
}

export class PaymentMoneyParseError extends Error {
	readonly code: PaymentMoneyParseErrorCode;
	readonly input: unknown;
	constructor(code: PaymentMoneyParseErrorCode, message: string, input: unknown) {
		super(message);
		brandInstance(this, MONEY_PARSE_ERROR_BRAND);
		this.name = "PaymentMoneyParseError";
		this.code = code;
		this.input = input;
	}
}
recogniseBrand(PaymentMoneyParseError, MONEY_PARSE_ERROR_BRAND);
export const isPaymentCurrency = (currency: string): currency is PaymentCurrency =>
	Object.hasOwn(CURRENCY_MINOR_UNIT_EXPONENT, currency);
export function parseAmount(money: { amount: number | string; currency: string }): number {
	if (!isPaymentCurrency(money.currency)) {
		throw new PaymentMoneyParseError(
			"UNKNOWN_CURRENCY",
			moneyParseMessage("UNKNOWN_CURRENCY"),
			money.currency,
		);
	}
	const exponent = CURRENCY_MINOR_UNIT_EXPONENT[money.currency];
	const multiplier = 10 ** exponent;
	if (typeof money.amount === "number") {
		if (!Number.isFinite(money.amount) || money.amount < 0) {
			throw new PaymentMoneyParseError(
				"INVALID_FORMAT",
				moneyParseMessage("INVALID_FORMAT"),
				money.amount,
			);
		}
		const minor = Math.round(money.amount * multiplier);
		if (!Number.isSafeInteger(minor)) {
			throw new PaymentMoneyParseError(
				"AMOUNT_TOO_LARGE",
				moneyParseMessage("AMOUNT_TOO_LARGE"),
				money.amount,
			);
		}
		const roundTrip = minor / multiplier;
		if (Math.abs(roundTrip - money.amount) > 1e-9) {
			throw new PaymentMoneyParseError(
				"TOO_MANY_DECIMALS",
				moneyParseMessage("TOO_MANY_DECIMALS"),
				money.amount,
			);
		}
		return minor;
	}
	if (typeof money.amount !== "string" || !DECIMAL_PATTERN.test(money.amount)) {
		throw new PaymentMoneyParseError(
			"INVALID_FORMAT",
			moneyParseMessage("INVALID_FORMAT"),
			money.amount,
		);
	}
	const [wholeStr, fraction = ""] = money.amount.split(".");
	const whole = wholeStr ?? "0";
	if (fraction.length > exponent) {
		throw new PaymentMoneyParseError(
			"TOO_MANY_DECIMALS",
			moneyParseMessage("TOO_MANY_DECIMALS"),
			money.amount,
		);
	}
	const paddedFraction = fraction.padEnd(exponent, "0");
	const minor =
		Number.parseInt(whole, 10) * multiplier + Number.parseInt(paddedFraction || "0", 10);
	if (!Number.isSafeInteger(minor)) {
		throw new PaymentMoneyParseError(
			"AMOUNT_TOO_LARGE",
			moneyParseMessage("AMOUNT_TOO_LARGE"),
			money.amount,
		);
	}
	return minor;
}
export function formatAmount(minor: number, currency: string): PaymentMoney {
	if (!isPaymentCurrency(currency)) {
		throw new PaymentMoneyParseError(
			"UNKNOWN_CURRENCY",
			moneyParseMessage("UNKNOWN_CURRENCY"),
			currency,
		);
	}
	if (!Number.isInteger(minor) || minor < 0) {
		throw new PaymentMoneyParseError(
			"INVALID_FORMAT",
			"Minor-unit amount must be a non-negative integer (INVALID_FORMAT)",
			minor,
		);
	}
	if (!Number.isSafeInteger(minor)) {
		throw new PaymentMoneyParseError(
			"AMOUNT_TOO_LARGE",
			"Minor-unit amount exceeds the safe-integer range",
			minor,
		);
	}
	const exponent = CURRENCY_MINOR_UNIT_EXPONENT[currency];
	const multiplier = 10 ** exponent;
	const whole = Math.trunc(minor / multiplier);
	const fraction = minor % multiplier;
	return {
		amount: `${whole}.${String(fraction).padStart(exponent, "0")}`,
		currency,
	};
}
export function extractMinorAmount(
	data: unknown,
	key: string,
	expectedCurrency: string,
	logger: {
		warn: (msg: string) => void;
	},
): number | null {
	if (!isRecord(data)) return null;
	const value = data[key];
	if (!isRecord(value)) return null;
	const currency = value.currency;
	if (typeof currency !== "string") {
		logger.warn(`gcc-payments: ${key} has no currency — skipping`);
		return null;
	}
	if (currency !== expectedCurrency) {
		logger.warn(
			`gcc-payments: ${key} currency ${currency} differs from order currency ${expectedCurrency} — skipping`,
		);
		return null;
	}
	const amount = value.amount;
	if (amount === undefined) return null;
	if (typeof amount !== "string" && typeof amount !== "number") return null;
	try {
		return parseAmount({ amount, currency });
	} catch (e) {
		logger.warn(`gcc-payments: ${key} parse failed: ${e instanceof Error ? e.message : e}`);
		return null;
	}
}
