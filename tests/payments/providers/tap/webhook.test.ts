import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PaymentProviderError } from "../../../../src/payments/core/errors";
import { moyasarWebhookProjection } from "../../../../src/payments/providers/moyasar/adapter";
import { INVALID_ID_MARKER } from "../../../../src/payments/providers/projection";
import {
	computeTapHashString,
	formatTapDecimal,
	sanitizeTapPayload,
	tapCurrencyDecimals,
	tapHashStringMessage,
	tapWebhookDeliveryId,
	verifyTapHashString,
	verifyTapWebhook,
} from "../../../../src/payments/providers/tap";
import { createTapProvider } from "../../../../src/payments/providers/tap/provider";
import type { TapRefund } from "../../../../src/payments/providers/tap/types";
import {
	isTapNativeId,
	tapSignedObject,
	tapWebhookProjection,
} from "../../../../src/payments/providers/tap/webhook";
import { webhookPayload as moyasarWebhookPayload } from "../moyasar/helpers";
import {
	chargeFixture,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	tapAdapter,
	tapReads,
	WEBHOOK_FIXTURES,
	webhookFixture,
	webhookPayload,
	webhookRequest,
} from "./helpers";

const charge = { ...chargeFixture("charge-captured-sar"), merchant: { id: "store" } };

const KEY = TAP_FIXTURE_SECRET_KEY;

function resign(
	payload: Record<string, unknown>,
	key = KEY,
): { headers: Record<string, string>; rawBody: string } {
	const hashstring = computeTapHashString(payload, key);
	if (!hashstring) throw new Error("payload cannot be signed");
	return { headers: { hashstring }, rawBody: JSON.stringify(payload) };
}

const paidCharge = chargeFixture("charge-captured-sar");

const parent = { ...paidCharge, merchant: { id: "store-A" } };

const tapCharge = { ...chargeFixture("charge-captured-sar") } as unknown as Record<string, unknown>;

describe("formatTapDecimal", () => {
	it.each([
		[1, 2, "1.00"],
		[1, 3, "1.000"],
		[10.5, 2, "10.50"],
		[1.234, 3, "1.234"],
		[0.1, 3, "0.100"],
		[0.01, 2, "0.01"],
		["2", 2, "2.00"],
		["1.5", 0, "2"],
		[123456789.12, 2, "123456789.12"],
		// Half-up on decimal digits, never on binary floats: 1.005 is 1.00499999… as a double.
		[1.005, 2, "1.01"],
		[0.125, 2, "0.13"],
		[0.124, 2, "0.12"],
		[9.995, 2, "10.00"],
		[0.0005, 3, "0.001"],
		[1e-7, 2, "0.00"],
	] as const)("formats %s with %i decimals as %s", (value, decimals, expected) => {
		expect(formatTapDecimal(value, decimals)).toBe(expected);
	});

	it.each([
		-1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		1e21,
		"1e3",
		"",
		"abc",
		null,
		undefined,
		{},
	])("refuses %j", (value) => {
		expect(formatTapDecimal(value, 2)).toBeNull();
	});

	it("uses 3 decimals for KWD, BHD, OMR, JOD and 2 for the others", () => {
		expect(["KWD", "BHD", "OMR", "JOD", "IQD", "LYD", "TND"].map(tapCurrencyDecimals)).toEqual([
			3, 3, 3, 3, 3, 3, 3,
		]);
		expect(
			["SAR", "AED", "QAR", "USD", "EGP", "EUR", "GBP", "XYZ"].map(tapCurrencyDecimals),
		).toEqual([2, 2, 2, 2, 2, 2, 2, 2]);
	});

	it("uses no decimals for ISO zero-decimal currencies and ignores case", () => {
		expect(
			["JPY", "KRW", "VND", "CLP", "ISK", "UGX", "RWF", "XOF", "XAF", "XPF", "BIF"].map(
				tapCurrencyDecimals,
			),
		).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
		expect(["kwd", "jpy", "sar", " omr "].map(tapCurrencyDecimals)).toEqual([3, 0, 2, 3]);
	});
});

describe("tapHashStringMessage", () => {
	it("signs charges with transaction.created (recorded SAR delivery)", () => {
		expect(tapHashStringMessage(webhookPayload("charge-captured-sar"))).toBe(
			"x_idchg_TS03A4120261937Bm420212603x_amount10.50x_currencySARx_gateway_reference123456789x_payment_reference41022619371266644667x_statusCAPTUREDx_created1796240261603",
		);
	});

	it("formats KWD amounts with 3 decimals", () => {
		expect(tapHashStringMessage(webhookPayload("charge-captured-kwd"))).toContain(
			"x_amount1.234x_currencyKWD",
		);
		expect(tapHashStringMessage(webhookPayload("refund-kwd"))).toContain(
			"x_amount0.123x_currencyKWD",
		);
	});

	it("signs refunds with the top-level created", () => {
		const refund = webhookPayload("refund-sar");
		expect(tapHashStringMessage(refund)).toBe(
			`x_id${refund.id}x_amount2.00x_currencySARx_gateway_reference123456789x_payment_referenceactivity_TS07A1620261941Rg4r0212702x_statusREFUNDEDx_created1796240476670`,
		);
	});

	it("signs a missing gateway reference as an empty string (recorded ABANDONED delivery)", () => {
		const message = tapHashStringMessage(webhookPayload("charge-abandoned-legacy-notifier"));
		expect(message).toContain("x_gateway_referencex_payment_reference43022619421271962409");
	});

	it("infers the object from the ID prefix when `object` is absent", () => {
		const { object: _drop, ...charge } = webhookPayload("charge-captured-sar");
		expect(tapHashStringMessage(charge)).toBe(
			tapHashStringMessage(webhookPayload("charge-captured-sar")),
		);
		const { object: _drop2, ...refund } = webhookPayload("refund-sar");
		expect(tapHashStringMessage(refund)).toBe(tapHashStringMessage(webhookPayload("refund-sar")));
	});

	it("returns null when a signed field is missing or the object is unsupported", () => {
		const charge = webhookPayload("charge-captured-sar");
		expect(tapHashStringMessage({ ...charge, id: undefined })).toBeNull();
		expect(tapHashStringMessage({ ...charge, amount: "ten" })).toBeNull();
		expect(tapHashStringMessage({ ...charge, status: undefined })).toBeNull();
		expect(tapHashStringMessage({ ...charge, transaction: {} })).toBeNull();
		expect(tapHashStringMessage({ ...charge, transaction: { created: "" } })).toBeNull();
		expect(tapHashStringMessage({ ...charge, object: "invoice" })).toBeNull();
		expect(tapHashStringMessage({ id: "inv_1" })).toBeNull();
	});

	it("hashes the currency exactly as sent while reading its decimals case-insensitively", () => {
		const payload = { ...webhookPayload("charge-captured-kwd"), currency: "kwd" };
		expect(tapHashStringMessage(payload)).toContain("x_amount1.234x_currencykwd");
	});

	it("refuses a payload whose `object` contradicts its signed ID prefix", () => {
		const refund = webhookPayload("refund-sar");
		expect(tapHashStringMessage({ ...refund, object: "charge" })).toBeNull();
		expect(
			tapHashStringMessage({ ...webhookPayload("charge-captured-sar"), object: "refund" }),
		).toBeNull();
		expect(tapHashStringMessage({ ...refund, id: "x_1", object: "refund" })).toBeNull();
	});
});

describe("verifyTapHashString / verifyTapWebhook (real deliveries)", () => {
	it.each(WEBHOOK_FIXTURES)("verifies the recorded %s delivery", (name) => {
		const result = verifyTapWebhook(webhookRequest(webhookFixture(name)), KEY);
		expect(result.ok).toBe(true);
	});

	it("fails with a different key", () => {
		const result = verifyTapWebhook(
			webhookRequest(webhookFixture("charge-captured-sar")),
			"sk_test_other",
		);
		expect(result).toEqual({ ok: false, reason: "`hashstring` does not match the payload" });
	});

	it("fails when the header is missing", () => {
		expect(
			verifyTapWebhook(
				webhookRequest(webhookFixture("refund-sar"), { headers: { hashstring: null } }),
				KEY,
			),
		).toEqual({ ok: false, reason: "missing `hashstring` header" });
		expect(verifyTapHashString(webhookPayload("refund-sar"), undefined, KEY).ok).toBe(false);
	});

	it("fails on a malformed header", () => {
		for (const hashstring of ["zz", "a".repeat(63), `${"a".repeat(64)}, ${"b".repeat(64)}`]) {
			const result = verifyTapWebhook(
				webhookRequest(webhookFixture("refund-sar"), { headers: { hashstring } }),
				KEY,
			);
			expect(result).toEqual({ ok: false, reason: "`hashstring` is not a SHA-256 hex digest" });
		}
	});

	it("accepts an uppercase header", () => {
		const fixture = webhookFixture("charge-captured-kwd");
		const upper = fixture.headers.hashstring?.toUpperCase() ?? "";
		expect(
			verifyTapWebhook(webhookRequest(fixture, { headers: { hashstring: upper } }), KEY).ok,
		).toBe(true);
	});

	it.each([
		["id", "chg_TS03A4120261937Bm420212604"],
		["amount", 105],
		["currency", "KWD"],
		["status", "FAILED"],
	])("fails when the signed field %s is tampered", (field, value) => {
		const fixture = webhookFixture("charge-captured-sar");
		const payload = { ...webhookPayload("charge-captured-sar"), [field]: value };
		const result = verifyTapWebhook(
			webhookRequest(fixture, { rawBody: JSON.stringify(payload) }),
			KEY,
		);
		expect(result.ok).toBe(false);
	});

	it("fails when signed references or timestamps are tampered", () => {
		const fixture = webhookFixture("charge-captured-sar");
		const base = webhookPayload("charge-captured-sar");
		const reference = base.reference as Record<string, unknown>;
		const transaction = base.transaction as Record<string, unknown>;
		for (const payload of [
			{ ...base, reference: { ...reference, gateway: "999" } },
			{ ...base, reference: { ...reference, payment: "1" } },
			{ ...base, transaction: { ...transaction, created: "1796240261604" } },
		]) {
			expect(
				verifyTapWebhook(webhookRequest(fixture, { rawBody: JSON.stringify(payload) }), KEY).ok,
			).toBe(false);
		}
	});

	it("fails when a refund's created is tampered, and does not accept transaction dates instead", () => {
		const fixture = webhookFixture("refund-sar");
		const base = webhookPayload("refund-sar");
		const tampered = { ...base, created: String(Number(base.created) + 1) };
		expect(
			verifyTapWebhook(webhookRequest(fixture, { rawBody: JSON.stringify(tampered) }), KEY).ok,
		).toBe(false);
	});

	it("still verifies when unsigned fields change, because Tap signs only selected fields", () => {
		const fixture = webhookFixture("refund-sar");
		const payload = {
			...webhookPayload("refund-sar"),
			charge_id: "chg_someone_else",
			metadata: { a: "b" },
		};
		expect(
			verifyTapWebhook(webhookRequest(fixture, { rawBody: JSON.stringify(payload) }), KEY).ok,
		).toBe(true);
	});

	it("rejects bodies that are not JSON objects or not signed Tap objects", () => {
		const header = { hashstring: "a".repeat(64) };
		const request = (rawBody: string) => webhookRequest({ headers: header, rawBody });
		expect(verifyTapWebhook(request("not json"), KEY)).toEqual({
			ok: false,
			reason: "body is not valid JSON",
		});
		expect(verifyTapWebhook(request("[1]"), KEY)).toEqual({
			ok: false,
			reason: "body is not a JSON object",
		});
		expect(
			verifyTapWebhook(request(JSON.stringify({ id: "inv_1", object: "invoice" })), KEY),
		).toEqual({
			ok: false,
			reason: "payload is not a signed Tap charge, authorize, or refund",
		});
		expect(
			verifyTapWebhook(request(JSON.stringify({ id: "chg_1", object: "charge" })), KEY),
		).toEqual({
			ok: false,
			reason: "payload is missing a field Tap signs",
		});
	});

	it("verifies payloads signed for the 3-decimal currencies and numeric timestamps", () => {
		for (const currency of ["BHD", "OMR", "JOD"]) {
			const payload = { ...webhookPayload("charge-captured-kwd"), currency, amount: 1.5 };
			expect(tapHashStringMessage(payload)).toContain("x_amount1.500");
			expect(verifyTapWebhook(webhookRequest(resign(payload)), KEY).ok).toBe(true);
		}
		const numeric = { ...webhookPayload("refund-sar"), created: 1796240476670 };
		expect(tapHashStringMessage(numeric)).toContain("x_created1796240476670");
	});

	it("does not let a refund body relabelled as a charge verify against a forged created", () => {
		const refund = webhookPayload("refund-sar");
		// The attacker copies the refund's signed `created` into `transaction.created`.
		const relabelled = {
			...refund,
			object: "charge",
			transaction: { created: refund.created },
		};
		const request = webhookRequest({
			headers: webhookFixture("refund-sar").headers,
			rawBody: JSON.stringify(relabelled),
		});
		expect(verifyTapWebhook(request, KEY)).toEqual({
			ok: false,
			reason: "payload is not a signed Tap charge, authorize, or refund",
		});
	});

	it("refuses an empty secret key", () => {
		const fixture = webhookFixture("charge-captured-sar");
		expect(verifyTapWebhook(webhookRequest(fixture), "  ").ok).toBe(false);
		expect(
			verifyTapHashString(webhookPayload("charge-captured-sar"), fixture.headers.hashstring, ""),
		).toEqual({
			ok: false,
			reason: "no secret key to verify with",
		});
	});

	it("refuses a delivery whose live_mode contradicts the key's mode", () => {
		const live = "sk_live_example_only_not_a_real_key";
		const payload = webhookPayload("charge-captured-sar");
		expect(payload.live_mode).toBe(false);
		const signedWithLive = resign(payload, live);
		expect(verifyTapWebhook(webhookRequest(signedWithLive), live)).toEqual({
			ok: false,
			reason: "`live_mode: false` does not match the secret key's mode",
		});
		// A key of unknown form, or a payload without live_mode, is not judged.
		const custom = "custom_key";
		expect(verifyTapWebhook(webhookRequest(resign(payload, custom)), custom).ok).toBe(true);
		const { live_mode: _drop, ...withoutMode } = payload;
		expect(verifyTapWebhook(webhookRequest(resign(withoutMode, live)), live).ok).toBe(true);
	});
});

describe("verified result", () => {
	it("returns a sanitized payload and a payload-derived delivery ID", () => {
		const result = verifyTapWebhook(webhookRequest(webhookFixture("charge-captured-sar")), KEY);
		if (!result.ok) throw new Error(result.reason);
		expect(result.deliveryId).toBe(
			"tap:charge:chg_TS03A4120261937Bm420212603:CAPTURED:1796240261603",
		);
		expect(result.eventType).toBe("charge.CAPTURED");
		const text = JSON.stringify(result.payload);
		expect(text).not.toContain("authentication_token");
		expect(text).not.toContain("first_eight");
		expect(text).not.toContain("tok_TS");
		expect(result.payload.redirect).toBeUndefined();
		expect(result.payload.customer).toBeUndefined();
		expect(text).not.toContain("example.com/return");
		expect(result.payload.id).toBe("chg_TS03A4120261937Bm420212603");
	});

	it("gives both notifiers' copies of one event the same delivery ID", () => {
		const legacy = verifyTapWebhook(
			webhookRequest(webhookFixture("charge-abandoned-legacy-notifier")),
			KEY,
		);
		const notifier = verifyTapWebhook(
			webhookRequest(webhookFixture("charge-abandoned-merchant-notifier")),
			KEY,
		);
		if (!legacy.ok || !notifier.ok) throw new Error("fixtures must verify");
		expect(
			webhookFixture("charge-abandoned-legacy-notifier").headers["x-event-id"],
		).toBeUndefined();
		expect(webhookFixture("charge-abandoned-merchant-notifier").headers["x-event-id"]).toBe(
			"chg_TS05A4320261942o9KR0212688",
		);
		expect(legacy.deliveryId).toBe(notifier.deliveryId);
	});

	it("separates status changes of the same object", () => {
		const refund = webhookPayload("refund-sar");
		expect(tapWebhookDeliveryId({ ...refund, status: "PENDING" })).not.toBe(
			tapWebhookDeliveryId(refund),
		);
		expect(tapWebhookDeliveryId(refund)).toBe(
			"tap:refund:re_TS05A1620261941Fi990212576:REFUNDED:1796240476670",
		);
		expect(tapWebhookDeliveryId({ id: "x" })).toBe("tap:unknown:x::");
	});
});

describe("sanitizeTapPayload", () => {
	it("removes the hosted page URL and JWTs, keeps mapped fields", () => {
		const charge = chargeFixture("charge-initiated-sar") as unknown as Record<string, unknown>;
		(charge.transaction as Record<string, unknown>).url =
			"https://checkout.tap.company/?mode=page&token=eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjZiMTA3Mzg1ZTVlNGQ1In0.ooALzRf2gB7TmI6yp";
		charge.description =
			"see eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjZiMTA3Mzg1ZTVlNGQ1In0.ooALzRf2gB7TmI6yp";
		const clean = sanitizeTapPayload(charge);
		expect((clean.transaction as Record<string, unknown>).url).toBeUndefined();
		expect((clean.transaction as Record<string, unknown>).created).toBe("1796240261603");
		expect(clean.description).toBe("see [redacted]");
		expect(clean.id).toBe(charge.id);
		expect(clean.amount).toBe(10.5);
	});

	it("drops redirect, post and transaction URLs and secrets at any depth, whatever their case", () => {
		const clean = sanitizeTapPayload({
			redirect: { url: "https://merchant.example/return/tap?token=opaque#x", status: "PENDING" },
			post: { url: "https://merchant.example/hook?secret=1" },
			transaction: { url: "https://checkout.tap.company/?token=x", created: "1" },
			nested: [
				{
					authentication: { Authentication_Token: "kHyn", status: "Y" },
					PASSWORD: "p",
					Token: "t",
				},
			],
			source: { id: "src_all" },
			broken: { redirect: { url: "not a url" } },
		});
		expect(clean).toEqual({
			redirect: { status: "PENDING" },
			post: {},
			transaction: { created: "1" },
			nested: [{ authentication: { status: "Y" } }],
			source: { id: "src_all" },
			broken: { redirect: {} },
		});
	});

	it("drops url and *_url fields anywhere, merchant metadata included, whatever they hold", () => {
		const clean = sanitizeTapPayload({
			metadata: {
				receipt_url: "https://merchant.example/r?sig=SIGNED",
				Logo_URL: null,
				note: "kept",
			},
			merchant: { url: { href: "https://merchant.example" }, id: "m_1" },
			errors: { url: ["is invalid"] },
			urls: "kept: not a *_url key",
		});
		expect(clean).toEqual({
			metadata: { note: "kept" },
			merchant: { id: "m_1" },
			errors: { url: ["is invalid"] },
			urls: "kept: not a *_url key",
		});
	});

	it("never keeps the plugin's path-based return token, even inside an error body", () => {
		const token = "AbCdEfGhIjKlMnOpQrStUv";
		const charge = {
			...chargeFixture("charge-initiated-sar"),
			redirect: { url: `https://merchant.example/api/auth/gcc-payments/return/tap/${token}` },
			post: { url: `https://merchant.example/api/auth/gcc-payments/webhooks/tap/${token}` },
		};
		const clean = JSON.stringify(sanitizeTapPayload(charge));
		expect(clean).not.toContain(token);
		expect(clean).not.toContain("gcc-payments/return");
		expect(clean).not.toContain("checkout.tap.company");
		const error = new PaymentProviderError("tap", "tap: identity mismatch", {
			body: sanitizeTapPayload(charge),
		});
		expect(JSON.stringify(error.body)).not.toContain(token);
	});

	it("does not modify its input", () => {
		const payload = webhookPayload("charge-captured-sar");
		const before = JSON.stringify(payload);
		sanitizeTapPayload(payload);
		expect(JSON.stringify(payload)).toBe(before);
	});
});

describe("recorded signatures and invalid refund IDs", () => {
	function row(id: string, amount = 2, status = "REFUNDED"): TapRefund {
		return { ...refundFixture("refund-get-sar"), id, amount, status };
	}

	const fixtures = "tests/fixtures/tap";

	const files = readdirSync(fixtures, { recursive: true, encoding: "utf8" }).filter((name) =>
		name.endsWith(".json"),
	);

	const deliveries = files
		.map((name) => ({ name, envelope: JSON.parse(readFileSync(join(fixtures, name), "utf8")) }))
		.filter(
			({ envelope }) =>
				envelope.rawBody !== undefined || envelope.headers?.hashstring !== undefined,
		);

	it.each(deliveries)("independently signs $name", ({ envelope }) => {
		const body = JSON.parse(envelope.rawBody);
		const precision = new Intl.NumberFormat("en", {
			style: "currency",
			currency: body.currency,
		}).resolvedOptions().maximumFractionDigits;
		const signed = [
			["id", body.id],
			["amount", Number(body.amount).toFixed(precision)],
			["currency", body.currency],
			["gateway_reference", body.reference?.gateway ?? ""],
			["payment_reference", body.reference?.payment ?? ""],
			["status", body.status],
			["created", body.object === "refund" ? body.created : body.transaction.created],
		]
			.map(([key, value]) => `x_${key}${value}`)
			.join("");
		expect(createHmac("sha256", TAP_FIXTURE_SECRET_KEY).update(signed).digest("hex")).toBe(
			envelope.headers.hashstring,
		);
	});

	it("a refund webhook with an invalid ID is not mapped to an operation", () => {
		const payload = { ...row("re_invalid/value") } as unknown as Record<string, unknown>;
		expect(() =>
			createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY }).toCanonicalEvents(payload),
		).toThrow(/not a Tap refund ID/);
	});
});

it("keeps unconsumed Tap metadata and summary fields out of the inbox", () => {
	const charge = { ...chargeFixture("charge-captured-sar"), refunds: { refund: [] } };

	const payload = tapWebhookProjection({
		...charge,
		metadata: { gcc_checkout_note: "Sample Buyer" },
		refunds: { summary: { refund_amount: 1, receipt_recipient: "Sample Buyer" } },
	});
	expect(JSON.stringify(payload)).not.toContain("Sample Buyer");
});

describe("webhook projections", () => {
	it("are idempotent, so a stored projection reads back unchanged", () => {
		for (const name of ["charge-captured-sar", "refund-sar", "charge-failed"]) {
			const once = tapWebhookProjection(webhookPayload(name));
			expect(tapWebhookProjection(once)).toEqual(once);
		}
		for (const name of ["payment-paid", "payment-refunded", "payment-failed"]) {
			const once = moyasarWebhookProjection(moyasarWebhookPayload(name));
			expect(moyasarWebhookProjection(once)).toEqual(once);
		}
	});

	it("keep only the consumed Tap metadata key and a response with a code", () => {
		const charge = chargeFixture("charge-captured-sar");
		const projected = tapWebhookProjection({
			...charge,
			metadata: { gcc_expiry_minutes: "30", gcc_other: "Sample Buyer", note: "Sample" },
			response: { message: "Account holder Sample Buyer" },
		});
		expect(projected.metadata).toEqual({ gcc_expiry_minutes: "30" });
		expect(projected).not.toHaveProperty("response");
	});
});

describe("expiry and decline projections", () => {
	const recorded = refundFixture("refund-get-sar");

	const charge = {
		...chargeFixture("charge-captured-sar"),
		merchant: { id: "review-store" },
		refunds: { refund: [] },
	};

	const own = { ...recorded, merchant: { id: "review-store" }, charge_id: charge.id, amount: 1 };

	function tap(body = own, merchantId = "review-store") {
		return tapAdapter([{ method: "GET", path: `/v2/refunds/${own.id}`, body }], { merchantId })
			.provider;
	}

	it("projects only the fields used from Tap transaction expiry", () => {
		const projected = tapWebhookProjection({
			...charge,
			transaction: { expiry: { period: 5, type: "MINUTE", receiptName: "Sample Buyer" } },
		});
		expect(projected.transaction).toEqual({ expiry: { period: 5, type: "MINUTE" } });
	});

	it("maps a declined Tap webhook to the code alone", () => {
		const adapter = tap();
		const events = adapter.toCanonicalEvents({
			...charge,
			status: "DECLINED",
			response: { code: "501", message: "Sample Buyer" },
		});
		expect(events).toContainEqual(expect.objectContaining({ kind: "declined", reason: "501" }));
		expect(JSON.stringify(events)).not.toContain("Sample Buyer");
	});
});

it("drops an unrecognized expiry unit from the stored projection", () => {
	const projected = tapWebhookProjection({
		...parent,
		transaction: { expiry: { period: 1, type: "Amelia" } },
	});
	expect(JSON.stringify(projected)).not.toContain("Amelia");
});

it("keeps an email outside the stored provider ID fields", () => {
	const email = "payer@example.test";
	const tap = tapWebhookProjection({ ...parent, source: { id: email } });
	const moyasar = moyasarWebhookProjection({ type: "payment_paid", data: { invoice_id: email } });
	expect(JSON.stringify([tap, moyasar])).not.toContain(email);
});

it("keeps Tap's minute and hour expiry units and marks any other unit unreadable", () => {
	const expiry = (type: unknown) =>
		(
			tapWebhookProjection({
				...tapCharge,
				transaction: { created: "1", expiry: { period: 5, type } },
			}).transaction as { expiry?: { type?: unknown } }
		).expiry?.type;
	expect(expiry("MINUTE")).toBe("MINUTE");
	expect(expiry("hour")).toBe("hour");
	expect(expiry("Amelia")).toBe("unrecognized");
	expect(expiry({ name: "Amelia" })).toBe("unrecognized");
});

it("stores a malformed Tap ID as the marker behind the object prefix it started with", () => {
	const projected = tapWebhookProjection({
		...tapCharge,
		refunds: {
			refund: [{ id: "re_payer@example.test", amount: 1, currency: "SAR" }, "Sample Buyer", {}],
		},
	});
	expect(JSON.stringify(projected)).not.toMatch(/payer@example|Sample Buyer/);
	expect((projected.refunds as { refund: unknown[] }).refund).toEqual([
		{ id: `re_${INVALID_ID_MARKER}`, amount: 1, currency: "SAR" },
		{ id: INVALID_ID_MARKER },
		{ id: INVALID_ID_MARKER },
	]);
	const refundDelivery = tapWebhookProjection({
		...refundFixture("refund-get-sar"),
		charge_id: "payer@example.test",
	} as unknown as Record<string, unknown>);
	expect(refundDelivery.charge_id).toBe(INVALID_ID_MARKER);
	// The projection is idempotent: projecting the stored copy again changes nothing.
	expect(tapWebhookProjection(projected)).toEqual(projected);
});

it("keeps Tap source IDs, the redacted card token included, and marks anything else", () => {
	const source = (id: string) =>
		(tapWebhookProjection({ ...tapCharge, source: { id } }).source as { id?: string }).id;
	expect(source("src_sa.mada")).toBe("src_sa.mada");
	expect(source("tok_secretcardtoken")).toBe("tok_[redacted]");
	expect(source("Sample Buyer")).toBe(INVALID_ID_MARKER);
});

describe("foreign and malformed refund deliveries", () => {
	const charge = { ...chargeFixture("charge-captured-sar"), merchant: { id: "our-store" } };

	const receipt = {
		...refundFixture("refund-get-sar"),
		amount: 1,
		charge_id: charge.id,
		merchant: charge.merchant,
	};

	function tap(rows: (typeof receipt)[], parent = charge) {
		return tapReads({
			charge: parent,
			rows,
			merchantId: charge.merchant.id,
			detailError: new Error("detail unavailable"),
		});
	}

	it("keeps a foreign embedded refund out of canonical charge delivery events", () => {
		const { provider } = tap([]);
		const delivery = {
			...charge,
			refunds: { refund: [{ ...receipt, merchant: { id: "other-store" } }] },
		};
		const events = provider.toCanonicalEvents(tapWebhookProjection(delivery));
		expect(events.some((event) => event.kind === "refunded")).toBe(false);
	});

	it("recognizes a malformed refund delivery after projection and rejects the native ID", () => {
		const projection = tapWebhookProjection({ ...receipt, id: "re_bad id" });
		expect(projection.id).toBe("re_[invalid id]");
		expect(tapSignedObject(projection)).toBe("refund");
		expect(isTapNativeId(projection.id, "refund")).toBe(false);
		expect(tapWebhookProjection(projection)).toEqual(projection);
	});

	it.each([
		["minute", "minute"],
		["HOUR", "HOUR"],
		["payer", "unrecognized"],
	])("projects expiry unit %s", (type, expected) => {
		const projected = tapWebhookProjection({
			...charge,
			transaction: { expiry: { period: 5, type } },
		});
		expect(projected.transaction).toEqual({ expiry: { period: 5, type: expected } });
	});
});

describe("foreign deliveries and recorded IDs", () => {
	const row = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		merchant: charge.merchant,
		amount: 1,
	};

	function tap(rows: (typeof row)[], parent = charge) {
		return tapReads({
			charge: parent,
			rows,
			merchantId: "store",
			detailError: new Error("offline"),
		});
	}

	it("projects foreign deliveries to an update through a second projection", () => {
		const { provider } = tap([]);
		for (const obj of [charge, row]) {
			const projected = tapWebhookProjection({ ...obj, merchant: { id: " other " } }, "store");
			expect(projected).toMatchObject({ merchant: { id: "[another merchant]" } });
			expect(projected.amount).toBeUndefined();
			expect(provider.toCanonicalEvents(projected).map((e) => e.kind)).toEqual(["updated"]);
		}
		expect(
			tapWebhookProjection({ ...charge, merchant: { id: " store " } }, "store").merchant,
		).toEqual({ id: "store" });
	});

	it("preserves signed IDs, embedded IDs, parent IDs and safe source forms in every Tap recording", () => {
		const root = new URL("../../../fixtures/tap/", import.meta.url);
		let checked = 0;
		for (const prefix of ["", "webhooks/"]) {
			for (const file of readdirSync(new URL(prefix, root)).filter((name) =>
				name.endsWith(".json"),
			)) {
				const fixture = JSON.parse(readFileSync(new URL(prefix + file, root), "utf8"));
				const obj = fixture.rawBody ? JSON.parse(fixture.rawBody) : fixture;
				if (!obj.id) continue;
				const projected = tapWebhookProjection(obj);
				expect(isTapNativeId(obj.id), file).toBe(true);
				expect(projected.id, file).toBe(obj.id);
				if (obj.charge_id) expect(projected.charge_id, file).toBe(obj.charge_id);
				if (obj.source?.id)
					expect(projected.source, file).toMatchObject({
						id: obj.source.id.startsWith("tok_") ? "tok_[redacted]" : obj.source.id,
					});
				for (const entry of obj.refunds?.refund ?? []) {
					expect(projected.refunds, file).toMatchObject({
						refund: expect.arrayContaining([expect.objectContaining({ id: entry.id })]),
					});
				}
				checked++;
			}
		}
		expect(checked).toBeGreaterThan(20);
	});

	it("omits a foreign refund's settlement status from the stored delivery and callback payload", () => {
		const { provider } = tap([]);
		const projected = tapWebhookProjection({ ...row, merchant: { id: "other" } }, "store");
		const [event] = provider.toCanonicalEvents(projected);
		expect(event?.kind).toBe("updated");
		expect.soft(projected.status).toBeUndefined();
		expect(event?.raw).not.toHaveProperty("status");
	});
});

it("keeps only routing fields when a foreign refund is projected twice", () => {
	const row = {
		...refundFixture("refund-get-sar"),
		amount: 1,
		charge_id: charge.id,
		merchant: charge.merchant,
		reference: { idempotent: "listed-request" },
	};

	const first = tapWebhookProjection({ ...row, merchant: { id: "other" } }, "store");
	const expected = {
		id: row.id,
		object: "refund",
		charge_id: charge.id,
		merchant: { id: "[another merchant]" },
	};
	expect(first).toEqual(expected);
	expect(tapWebhookProjection(first)).toEqual(expected);
});
