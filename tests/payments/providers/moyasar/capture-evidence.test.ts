import { describe, expect, it, vi } from "vitest";
import {
	isIdentityRefusal,
	observedOrderOf,
	PaymentProviderError,
} from "../../../../src/payments/core/errors";
import { writeLedger } from "../../../../src/payments/plugins/ledger";
import {
	fromMoyasarInvoice,
	type MoyasarInvoice,
	type MoyasarPayment,
	moyasar,
} from "../../../../src/payments/providers/moyasar";
import { moyasarInvoiceStatusFor } from "../../../../src/payments/providers/moyasar/adapter";
import {
	captureCopy,
	conflictingCopies,
	provenCopy,
	supportedBy,
} from "../../../../src/payments/providers/moyasar/copies";
import { adapterInstance, sar } from "../../_harness";
import {
	type FakeRoute,
	FIXTURE_WEBHOOK_SECRET,
	invoiceFixture,
	moyasarAdapter,
	silentContext,
	TEST_SECRET_KEY,
	timeoutError,
} from "./helpers";

function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("expected a fixture value");
	return value;
}

function thrown(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("expected a throw");
}

const ctx = silentContext();
const invoice = invoiceFixture("invoice-paid");
const payment = must(invoice.payments?.[0]);
/** The same invoice and payment after a 3.00 refund. */
const refunded = invoiceFixture("invoice-refunded-partial");
const refundedPayment = must(refunded.payments?.[0]);
const invPath = `/v1/invoices/${invoice.id}`;
const payPath = `/v1/payments/${payment.id}`;
const SECOND_ID = "253528a1-6c7a-4efa-b948-299ef062b1b2";
/** A manual-capture preflight: the payment still authorized on an initiated invoice. */
const authorizing = {
	...invoice,
	status: "initiated",
	payments: [{ ...payment, status: "authorized" }],
};
/** The paid invoice with this one copy, under the copy's own status. */
const showing = (copy: MoyasarPayment): MoyasarInvoice => ({
	...invoice,
	status: copy.status,
	payments: [copy],
});

/** A void whose POST times out, so the adapter recovers from the payment GET and an invoice reread. */
function voidRecovery(
	before: MoyasarInvoice,
	detail: MoyasarPayment,
	after: MoyasarInvoice | Error,
) {
	const inv = `/v1/invoices/${before.id}`;
	const pay = `/v1/payments/${must(before.payments?.[0]).id}`;
	const { provider, http } = moyasarAdapter([
		{ method: "GET", path: inv, body: before },
		{ method: "POST", path: `${pay}/void`, error: timeoutError() },
		{ method: "GET", path: pay, body: detail },
		after instanceof Error
			? { method: "GET", path: inv, error: after }
			: { method: "GET", path: inv, body: after },
	]);
	return { http, run: () => provider.voidPayment(before.id, { idempotencyKey: "void" }, ctx) };
}

/** The recovery's outcome: its result, or the error it raised. */
function recover(before: MoyasarInvoice, detail: MoyasarPayment, after: MoyasarInvoice | Error) {
	return voidRecovery(before, detail, after)
		.run()
		.catch((error: unknown) => error);
}

/** A read with the shown invoice's payment disputed, so the adapter also reads the payment itself. */
function refresh(shown: MoyasarInvoice, detail?: MoyasarPayment | Error, disputedId = payment.id) {
	const pay = `/v1/payments/${must(shown.payments?.[0]).id}`;
	const routes: FakeRoute[] = [{ method: "GET", path: `/v1/invoices/${shown.id}`, body: shown }];
	if (detail instanceof Error) routes.push({ method: "GET", path: pay, error: detail });
	else if (detail) routes.push({ method: "GET", path: pay, body: detail });
	const { provider, http } = moyasarAdapter(routes);
	const order = provider.fetchOrder(shown.id, { ...ctx, disputedCaptures: new Set([disputedId]) });
	const paymentReads = () =>
		http.calls.filter((call) => call.method === "GET" && call.path.startsWith("/v1/payments/"))
			.length;
	return { order, http, paymentReads };
}

describe("invoice copies", () => {
	it("a paid purchase followed by its recorded void cannot omit its capture on a complete snapshot", () => {
		const voided = invoiceFixture("invoice-voided");
		const purchase = must(voided.payments?.[0]);
		const before = fromMoyasarInvoice({
			...voided,
			status: "paid",
			payments: [{ ...purchase, status: "paid", voided_at: null }],
		});
		const after = fromMoyasarInvoice(voided);
		expect(before.operations).toContainEqual(
			expect.objectContaining({ kind: "captured", id: purchase.id, amountMinor: 1500 }),
		);
		expect(after.operations).toContainEqual(
			expect.objectContaining({ kind: "voided", id: `${purchase.id}:void` }),
		);
		expect(
			Boolean(after.incomplete) ||
				after.operations?.some((o) => o.kind === "captured" && o.id === purchase.id),
		).toBe(true);
	});

	it("preserves both the dispute and its named refund in the source invoice mapper", () => {
		const twoPaid = {
			...refunded,
			payments: [refundedPayment, { ...refundedPayment, id: SECOND_ID }],
		};
		expect(thrown(() => fromMoyasarInvoice(twoPaid))).toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining([`${SECOND_ID}:refund`]),
		});
	});

	it("freezes an independent nested Moyasar source copy", () => {
		const own = invoiceFixture("invoice-paid");
		const record = must(own.payments?.[0]);
		const copy = captureCopy(record, "invoice", { invoice: own });
		expect(copy.payment.source).not.toBe(record.source);
		expect(Object.isFrozen(copy.payment.source)).toBe(true);
		if (!record.source || !copy.payment.source) throw new Error("fixture lacks a source");
		const name = copy.payment.source.type;
		Object.assign(record.source, { type: "changed" });
		expect(copy.payment.source.type).toBe(name);
		expect(Reflect.set(copy.payment.source, "type", "changed")).toBe(false);
	});

	it("Moyasar: an invoice's status applies only to the exact copy it contained", () => {
		const release = { ...payment, status: "voided", captured: 0 };
		const voidedInvoice = { ...invoice, status: "voided", payments: [payment] };
		expect(moyasarInvoiceStatusFor(voidedInvoice, payment)).toBe("voided");
		// A zero-capture void the invoice never showed borrows nothing: no purchase is invented.
		expect(moyasarInvoiceStatusFor(voidedInvoice, release)).toBeUndefined();
		const placed = fromMoyasarInvoice(
			{ ...voidedInvoice, payments: [release] },
			{ source: voidedInvoice },
		);
		expect(placed.capturedAmountMinor).toBe(0);
		// The same void inside the invoice that showed it keeps the purchase its status records.
		const own = fromMoyasarInvoice({ ...voidedInvoice, payments: [release] });
		expect(own.capturedAmountMinor).toBe(payment.amount);
	});
});

describe("disputed-capture refresh", () => {
	it("reads the invoice only for an undisputed capture and both sources for a dispute", async () => {
		const ordinary = moyasarAdapter([{ method: "GET", path: invPath, body: invoice }]);
		const order = await ordinary.provider.fetchOrder(invoice.id, ctx);
		expect(order.capturedAmountMinor).toBe(payment.amount);
		expect(order.corroboratedCaptures).toBeUndefined();
		expect(ordinary.http.calls.map((call) => call.path)).toEqual([invPath]);
		const checked = refresh(invoice, payment);
		expect((await checked.order).corroboratedCaptures).toEqual([payment.id]);
		expect(checked.http.calls.map((call) => call.path)).toEqual([invPath, payPath]);
	});

	it("throws both captures when the payment still disagrees with the invoice", async () => {
		const read = refresh(invoice, { ...payment, status: "captured", captured: 500 });
		const error = await read.order.catch((e: unknown) => e);
		expect(read.paymentReads()).toBe(1);
		expect(error).toMatchObject({
			discrepancy: true,
			order: { capturedAmountMinor: 500, incompleteKind: "gap" },
			captures: [
				{
					id: payment.id,
					currency: "SAR",
					observations: [
						{ source: "detail", capturedMinor: 500 },
						{ source: "list", capturedMinor: 1000 },
					],
				},
			],
		});
	});

	it("marks the read a gap when the payment cannot be read", async () => {
		const read = refresh(invoice, timeoutError());
		const order = await read.order;
		// The client retries a timed-out GET; every attempt is a read of the payment.
		expect(read.paymentReads()).toBeGreaterThan(0);
		expect(order.incompleteKind).toBe("gap");
		expect(order.corroboratedCaptures).toBeUndefined();
	});

	it("reads nothing for a disputed payment the invoice does not list", async () => {
		const read = refresh(invoice, undefined, "0b1fd3a4-5d0e-4c3b-9a47-6a3c0f0b9e11");
		const order = await read.order;
		expect(read.paymentReads()).toBe(0);
		expect(order.corroboratedCaptures).toBeUndefined();
	});

	it("keeps a refund learned during capture corroboration", async () => {
		const captured = { ...payment, status: "captured", captured: 500 };
		const order = await refresh(
			{ ...invoice, status: "initiated", payments: [captured] },
			{ ...captured, status: "refunded", refunded: 300 },
		).order;
		expect(order.refundedAmountMinor).toBe(300);
		expect(order.operations).toContainEqual(
			expect.objectContaining({ kind: "refunded", amountMinor: 300 }),
		);
	});

	it("joins a whole purchase and its zero-raw void at the amount both observations support", async () => {
		const order = await refresh(invoice, { ...payment, status: "voided", captured: 0 }).order;
		expect(order).toMatchObject({
			capturedAmountMinor: payment.amount,
			voidedAmountMinor: payment.amount,
		});
		expect(order.corroboratedCaptures ?? []).toEqual([]);
	});

	it("keeps the purchase a voided invoice copy records beside the payment's own zero-capture void", async () => {
		// The invoice contains the voided purchase itself, so its status applies to that copy; the
		// payment's own record supports no capture and lends none either.
		const shown = {
			...invoice,
			status: "voided",
			payments: [{ ...payment, status: "voided", captured: 0, refunded: 0 }],
		};
		const order = await refresh(shown, { ...payment, status: "voided", captured: 0 }).order;
		expect(order.capturedAmountMinor).toBe(payment.amount);
		expect(order.voidedAmountMinor).toBe(payment.amount);
	});

	describe("a payment refunded after a smaller capture", () => {
		const preflight = {
			...invoice,
			status: "initiated",
			payments: [{ ...payment, status: "captured", captured: 500 }],
		};
		const reversed = { ...payment, status: "refunded", captured: 800, refunded: 100 };
		const zero = { ...reversed, status: "voided", captured: 0, refunded: 0 };

		it("retains the detail's full explicit capture beside an ambiguous void on an initiated invoice", async () => {
			const order = await refresh(
				{ ...preflight, payments: [zero] },
				{ ...zero, captured: zero.amount },
			).order;
			expect(order).toMatchObject({
				capturedAmountMinor: zero.amount,
				voidedAmountMinor: zero.amount,
				incompleteKind: "gap",
			});
			expect(order.corroboratedCaptures ?? []).toEqual([]);
		});

		it("keeps the larger cumulative refund with a gap in either read order", async () => {
			for (const [a, b] of [
				[100, 300],
				[300, 100],
			] as const) {
				const order = await refresh(
					{ ...preflight, payments: [{ ...reversed, refunded: a }] },
					{ ...reversed, refunded: b },
				).order;
				expect(order).toMatchObject({
					refundedAmountMinor: 300,
					capturedAmountMinor: 800,
					incompleteKind: "gap",
				});
				expect(order.operations?.filter((op) => op.kind === "refunded")).toHaveLength(1);
				expect(order.corroboratedCaptures ?? []).toEqual([]);
			}
		});

		it("keeps an invoice-only capture beside a zero-raw void record complete and uncorroborated", async () => {
			const order = await refresh({ ...preflight, status: "paid", payments: [zero] }, zero).order;
			expect(order).toMatchObject({
				capturedAmountMinor: zero.amount,
				voidedAmountMinor: zero.amount,
			});
			expect(order.incompleteKind).toBeUndefined();
			expect(order.corroboratedCaptures ?? []).toEqual([]);
		});
	});

	describe("an invoice void beside a partial capture", () => {
		const voided = { ...payment, status: "voided", captured: 0, refunded: 0 };
		const initiated = (copy: MoyasarPayment) => ({
			...invoice,
			status: "initiated",
			payments: [copy],
		});

		it("keeps the explicit partial capture without inventing a partial void when only the invoice shows a void", async () => {
			const detail = { ...payment, status: "captured", captured: 500 };
			await expect(refresh(initiated(voided), detail).order).rejects.toMatchObject({
				discrepancy: true,
				evidence: expect.arrayContaining([
					expect.objectContaining({
						operation: expect.objectContaining({ kind: "voided", amountMinor: 1000 }),
					}),
				]),
				order: {
					capturedAmountMinor: 500,
					operations: expect.not.arrayContaining([
						expect.objectContaining({ kind: "voided", amountMinor: 500 }),
					]),
				},
			});
		});

		it("keeps both void amounts in evidence when the detail itself confirms the partial reversal", async () => {
			const error = (await refresh(initiated(voided), { ...voided, captured: 500 }).order.catch(
				(e: unknown) => e,
			)) as PaymentProviderError;
			expect(error).toMatchObject({
				discrepancy: true,
				evidence: expect.arrayContaining(
					[500, 1000].map((amountMinor) =>
						expect.objectContaining({
							operation: expect.objectContaining({ kind: "voided", amountMinor }),
						}),
					),
				),
				order: {
					capturedAmountMinor: 500,
					voidedAmountMinor: 500,
					incompleteKind: "gap",
					operations: expect.arrayContaining([
						{ id: payment.id, kind: "captured", currency: "SAR", amountMinor: 500 },
					]),
				},
			});
			expect(error.order?.corroboratedCaptures ?? []).toEqual([]);
		});

		it("omits the refund from the order even when the smaller capture's own copy also has a settled refund", async () => {
			const refund = { ...payment, status: "refunded", captured: 800, refunded: 600 };
			await expect(
				refresh(initiated({ ...refund, captured: 500, refunded: 100 }), refund).order,
			).rejects.toMatchObject({
				discrepancy: true,
				evidence: expect.arrayContaining([
					expect.objectContaining({
						operation: expect.objectContaining({ kind: "refunded", amountMinor: 600 }),
					}),
				]),
				order: {
					capturedAmountMinor: 500,
					refundedAmountMinor: 0,
					operations: expect.not.arrayContaining([expect.objectContaining({ kind: "refunded" })]),
				},
			});
		});
	});
});

describe("void recovery", () => {
	it("retains both positive refunds when the refreshed invoice replaces its settled payment", async () => {
		const error = await recover(invoice, refundedPayment, {
			...refunded,
			payments: [{ ...refundedPayment, id: SECOND_ID }],
		});
		expect(error).toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining([`${payment.id}:refund`, `${SECOND_ID}:refund`]),
		});
	});

	it("does not certify a smaller historical capture because a payment progressed to refunded", async () => {
		const before = {
			...invoice,
			status: "initiated",
			payments: [{ ...refundedPayment, status: "authorized", refunded: 0, captured: 0 }],
		};
		const captured = { ...refundedPayment, status: "captured", refunded: 0, captured: 800 };
		const last = { ...refunded, payments: [{ ...refundedPayment, captured: 500, refunded: 300 }] };
		const error = await recover(before, captured, last);
		const discrepancy = (error as { discrepancy?: boolean }).discrepancy === true;
		if (!discrepancy) expect(observedOrderOf(error)?.refundedAmountMinor).toBe(300);
		expect(observedOrderOf(error)?.incompleteKind === "gap" || discrepancy).toBe(true);
	});

	it("retains the recorded refund with a gap when the invoice still shows paid", async () => {
		expect(observedOrderOf(await recover(invoice, refundedPayment, invoice))).toMatchObject({
			refundedAmountMinor: 300,
			incompleteKind: "gap",
		});
	});

	it("accepts an invoice that shows a further refund of the same capture as complete", async () => {
		const more = { ...refundedPayment, refunded: 500 };
		const order = observedOrderOf(
			await recover(invoice, refundedPayment, { ...refunded, payments: [more] }),
		);
		expect(order?.refundedAmountMinor).toBe(500);
		expect(order?.incompleteKind).toBeUndefined();
	});

	it("carries a refund the void response shows instead of the void", async () => {
		const { provider } = moyasarAdapter([
			{ method: "GET", path: invPath, body: invoice },
			{ method: "POST", path: `${payPath}/void`, body: refundedPayment },
			{ method: "GET", path: invPath, body: refunded },
		]);
		const error = await provider
			.voidPayment(invoice.id, { idempotencyKey: "void" }, ctx)
			.catch((e: unknown) => e);
		expect(observedOrderOf(error)?.operations).toContainEqual(
			expect.objectContaining({ id: `${payment.id}:refund`, amountMinor: 300 }),
		);
	});

	it("keeps an implicit purchase capture when the later refund reports a smaller explicit capture", async () => {
		// The purchase's implicit capture (1,000) and the refund record's explicit capture (500) are two
		// gross captures of one payment: the order carries the capture both prove, never the larger claim.
		const error = await recover(
			authorizing,
			payment,
			showing({ ...refundedPayment, captured: 500 }),
		);
		expect(observedOrderOf(error)).toMatchObject({
			capturedAmountMinor: 500,
			refundedAmountMinor: 300,
			incompleteKind: "gap",
		});
	});

	it("checks payment amount when the two raw capture fields are both zero", async () => {
		const error = await recover(authorizing, payment, showing({ ...payment, amount: 500 }));
		expect(error).toMatchObject({ discrepancy: true });
		expect(observedOrderOf(error)).toMatchObject({
			capturedAmountMinor: 500,
			incompleteKind: "gap",
		});
	});

	it("accepts a consistent purchase followed by its recorded partial refund", async () => {
		const error = await recover(authorizing, payment, showing(refundedPayment));
		expect(observedOrderOf(error)).toMatchObject({
			capturedAmountMinor: 1000,
			refundedAmountMinor: 300,
		});
	});

	it("keeps a change to the gross capture beside a void from certifying a complete invoice", async () => {
		const error = await recover(
			authorizing,
			{ ...payment, status: "captured", captured: 800 },
			showing({ ...payment, status: "voided", captured: 500 }),
		);
		expect(observedOrderOf(error)).toMatchObject({ incompleteKind: "gap" });
	});

	it.each([
		["initiated", "gap"],
		["voided", undefined],
	] as const)("retains a purchase through a void on an invoice marked %s", async (status, incomplete) => {
		const order = observedOrderOf(
			await recover(authorizing, payment, {
				...invoice,
				status,
				payments: [{ ...payment, status: "voided" }],
			}),
		);
		expect(order).toMatchObject({ capturedAmountMinor: 1000, voidedAmountMinor: 1000 });
		expect(order?.incompleteKind).toBe(incomplete);
	});

	it.each([
		["paid", 1000, "gap"],
		["authorized", 0, undefined],
	] as const)("carries the capture proved by a %s preflight into a recovered void", async (status, captured, incomplete) => {
		const before = {
			...invoice,
			status: status === "paid" ? "paid" : "initiated",
			payments: [{ ...payment, status }],
		};
		const voided = { ...payment, status: "voided", captured: 0 };
		const result = await voidRecovery(before, voided, {
			...invoice,
			status: "initiated",
			payments: [voided],
		}).run();
		expect(result.order).toMatchObject({ capturedAmountMinor: captured, voidedAmountMinor: 1000 });
		expect(result.order?.incompleteKind).toBe(incomplete);
	});

	it("reports both gross capture amounts when a purchase and a partial manual capture conflict", async () => {
		const error = await recover(
			authorizing,
			{ ...payment, status: "captured", captured: 500 },
			invoice,
		);
		expect(error).toBeInstanceOf(PaymentProviderError);
		if (!(error instanceof PaymentProviderError)) throw new Error("missing discrepancy");
		expect(error.discrepancy).toBe(true);
		// The order carries only the capture every copy supports; the purchase's 1,000 stays a disputed
		// observation on the error.
		expect(error.order).toMatchObject({ capturedAmountMinor: 500, incompleteKind: "gap" });
		expect(JSON.stringify([error.message, error.body, error.evidence, error.order])).toMatch(
			/\b500\b/,
		);
		expect(error.captures).toEqual([
			{
				id: payment.id,
				currency: "SAR",
				observations: [
					{ source: "detail", status: "captured", capturedMinor: 500 },
					{ source: "list", status: "paid", capturedMinor: 1000 },
				],
			},
		]);
	});

	describe("a void record reread beside the invoice", () => {
		const voidAttempt = (before: MoyasarInvoice, captured: number, status: string) => {
			const voided = { ...payment, status: "voided", captured };
			return voidRecovery(before, voided, { ...invoice, status, payments: [voided] }).run();
		};

		it("keeps a paid-to-initiated invoice regression incomplete when the void explicitly confirms gross capture", async () => {
			const result = await voidAttempt(invoice, payment.amount, "initiated");
			expect(result.order?.incompleteKind).toBe("gap");
		});

		it("does not overwrite an explicit smaller void with the preflight purchase", async () => {
			await expect(voidAttempt(invoice, 500, "paid")).rejects.toMatchObject({
				discrepancy: true,
				order: { capturedAmountMinor: 500 },
			});
		});

		it("returns the void amount proved by the preflight partial capture and carried in the order", async () => {
			const before = {
				...invoice,
				status: "initiated",
				payments: [{ ...payment, status: "captured", captured: 500 }],
			};
			const result = await voidAttempt(before, 0, "initiated");
			expect(result.order?.voidedAmountMinor).toBe(500);
			expect(result.amountMinor).toBe(500);
		});
	});

	it("keeps a different currency out of the payment's capture range", async () => {
		const error = await recover(authorizing, payment, {
			...authorizing,
			currency: "KWD",
			payments: [{ ...payment, currency: "KWD", status: "captured", captured: 500 }],
		});
		expect(error).toBeInstanceOf(Error);
		expect((error as PaymentProviderError).captures ?? []).toEqual([]);
	});

	it("attaches the smaller reversal when only the refreshed invoice reports a smaller explicit void", async () => {
		const zero = { ...payment, status: "voided", captured: 0 };
		await expect(
			voidRecovery(invoice, zero, {
				...invoice,
				status: "voided",
				payments: [{ ...zero, captured: 500 }],
			}).run(),
		).rejects.toMatchObject({
			discrepancy: true,
			order: { capturedAmountMinor: 500, voidedAmountMinor: 500 },
		});
	});

	it("does not move a void read at a larger capture onto the smaller capture another copy supports", async () => {
		await expect(
			voidRecovery(
				authorizing,
				{ ...payment, status: "voided", captured: 800 },
				{ ...authorizing, payments: [{ ...payment, status: "captured", captured: 500 }] },
			).run(),
		).rejects.toMatchObject({
			discrepancy: true,
			evidence: expect.arrayContaining([
				expect.objectContaining({
					operation: expect.objectContaining({ kind: "voided", amountMinor: 800 }),
				}),
			]),
			captures: [{ observations: [{ capturedMinor: 800 }, { capturedMinor: 500 }] }],
			order: {
				capturedAmountMinor: 500,
				voidedAmountMinor: 0,
				operations: expect.not.arrayContaining([expect.objectContaining({ kind: "voided" })]),
			},
		});
	});

	it("passes the raw payment detail and both invoice copies to the recovery's conflict builder", async () => {
		const before = {
			...invoice,
			status: "initiated",
			payments: [{ ...payment, status: "captured", captured: 500 }],
		};
		const detail = { ...payment, status: "voided", captured: 0 };
		const after = { ...before, payments: [{ ...payment, status: "captured", captured: 800 }] };
		const sent = structuredClone([before, detail, after]);
		const error = await voidRecovery(before, detail, after)
			.run()
			.then(
				() => {
					throw new Error("the void recovery should raise a typed conflict");
				},
				(caught: unknown) => caught as PaymentProviderError,
			);
		expect([before, detail, after]).toEqual(sent);
		expect(error).toMatchObject({ discrepancy: true });
		// The capture range comes from the two invoice copies; the zero-raw void supports none.
		expect(error.captures?.[0]?.observations).toEqual([
			{ source: "list", status: "captured", capturedMinor: 800 },
			{ source: "list", status: "captured", capturedMinor: 500 },
		]);
		// The record's own reversal stays in evidence for the operator, as the record reports it.
		expect(error.evidence).toContainEqual(
			expect.objectContaining({
				operation: expect.objectContaining({ kind: "voided", amountMinor: payment.amount }),
			}),
		);
		expect(error.order).toMatchObject({
			capturedAmountMinor: 500,
			voidedAmountMinor: 0,
			incompleteKind: "gap",
		});
	});

	it("never attributes the preflight invoice status to the payment GET in capture evidence", async () => {
		const before = { ...invoice, payments: [{ ...payment, status: "captured", captured: 500 }] };
		const after = { ...before, payments: [{ ...payment, status: "captured", captured: 800 }] };
		const error = (await recover(
			before,
			{ ...payment, status: "voided", captured: 0 },
			after,
		)) as PaymentProviderError;
		expect(error).toMatchObject({ discrepancy: true });
		expect(error.captures?.[0]?.observations).toEqual(
			expect.arrayContaining([
				{ source: "list", status: "captured", capturedMinor: 500 },
				{ source: "list", status: "captured", capturedMinor: 800 },
			]),
		);
		expect(error.captures?.[0]?.observations.some((o) => o.source === "detail")).toBe(false);
	});

	describe("a released authorization", () => {
		const authorized = invoiceFixture("invoice-authorized");
		const held = must(authorized.payments?.[0]);
		const release = { ...held, status: "voided", captured: 0 };

		async function voidAfterTimeout(invoiceStatus: string) {
			const { run, http } = voidRecovery(
				{ ...authorized, status: invoiceStatus },
				release,
				timeoutError(),
			);
			const result = await run();
			expect(http.pending()).toEqual([]);
			expect(result.amountMinor).toBe(held.amount);
			return result.order;
		}

		async function recoveredRelease(freshStatus: string) {
			const { run, http } = voidRecovery(authorized, release, {
				...authorized,
				status: freshStatus,
			});
			const result = await run();
			expect(http.pending()).toEqual([]);
			expect(result.order?.voidedAmountMinor).toBe(held.amount);
			return result.order;
		}

		it("keeps a recovered authorization release at zero gross capture when the invoice GET fails", async () => {
			expect((await voidAfterTimeout("initiated"))?.capturedAmountMinor).toBe(0);
		});

		it("does not lend the paid preflight's status to the void detail in a scoped fallback", async () => {
			expect((await voidAfterTimeout("paid"))?.capturedAmountMinor).toBe(0);
		});

		it("keeps a release at zero gross capture beside a lagging initiated invoice", async () => {
			expect((await recoveredRelease("initiated"))?.capturedAmountMinor).toBe(0);
		});

		it("uses only each payment copy's own capture when joining a release to a paid invoice showing an authorization", async () => {
			const order = await refresh({ ...authorized, status: "paid" }, release, held.id).order;
			expect(order.voidedAmountMinor).toBe(held.amount);
			expect(order.capturedAmountMinor).toBe(0);
			expect((await recoveredRelease("paid"))?.capturedAmountMinor).toBe(0);
		});

		it.each([
			"refunded",
			"voided",
		])("a %s invoice still showing the authorization lends no capture to a zero-capture release", async (status) => {
			const { run, http } = voidRecovery(authorized, release, { ...authorized, status });
			const order = await run().then(
				(result) => result.order,
				(error: unknown) => (error as PaymentProviderError).order,
			);
			expect(http.pending()).toEqual([]);
			expect(order?.capturedAmountMinor ?? 0).toBe(0);
		});

		it("a fresh invoice that drops the payment cannot carry a purchase status into the missing-copy join", async () => {
			// A paid fresh invoice with no settled payment fails its own mapping first: a typed
			// discrepancy carrying the fallback order, which maps the release on its own record.
			const fellBack = await voidRecovery(authorized, release, {
				...authorized,
				status: "paid",
				payments: [],
			})
				.run()
				.then(
					() => undefined,
					(caught: unknown) => caught as PaymentProviderError,
				);
			expect(fellBack?.discrepancy).toBe(true);
			expect(fellBack?.order?.capturedAmountMinor ?? 0).toBe(0);
			// With another settled payment the join holds two settled payments: a typed discrepancy.
			const other = { ...held, id: "0b1d3c55-9a7e-4f43-8a52-5f6b1d2c3e4f", status: "paid" };
			const error = await recover(authorized, release, {
				...authorized,
				status: "paid",
				payments: [other],
			});
			expect((error as PaymentProviderError | undefined)?.discrepancy).toBe(true);
		});
	});

	it("a voided purchase keeps its capture when the fresh invoice contains the voided copy", async () => {
		const voided = {
			...payment,
			status: "voided",
			captured: 0,
			voided_at: "2026-12-02T19:43:04.672Z",
		};
		const result = await voidRecovery(invoice, voided, {
			...invoice,
			status: "voided",
			payments: [voided],
		}).run();
		expect(result.order?.capturedAmountMinor).toBe(payment.amount);
		expect(result.order?.voidedAmountMinor).toBe(payment.amount);
		expect(result.amountMinor).toBe(payment.amount);
	});
});

describe("refund recovery", () => {
	const refundArgs = { idempotencyKey: "refund", totalAmount: sar(100) };

	it("carries the refund under its stable ID beside the smaller capture on both reply paths", async () => {
		const preflight = {
			...invoice,
			status: "initiated",
			payments: [{ ...payment, status: "captured", captured: 500 }],
		};
		const reversed = { ...payment, status: "refunded", captured: 800, refunded: 100 };
		for (const routes of [
			[
				{ method: "GET", path: invPath, body: preflight },
				{ method: "POST", path: `${payPath}/refund`, body: reversed },
			],
			[
				{ method: "GET", path: invPath, body: preflight },
				{ method: "POST", path: `${payPath}/refund`, error: timeoutError() },
				{ method: "GET", path: payPath, body: reversed },
				{ method: "GET", path: invPath, body: preflight },
			],
		] as FakeRoute[][]) {
			const { provider } = moyasarAdapter(routes);
			const error = await provider.refund(invoice.id, refundArgs, ctx).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect(error).toMatchObject({
				discrepancy: true,
				order: {
					capturedAmountMinor: 500,
					refundedAmountMinor: 100,
					incompleteKind: "gap",
					operations: expect.arrayContaining([
						expect.objectContaining({
							id: `${payment.id}:refund`,
							kind: "refunded",
							amountMinor: 100,
						}),
					]),
				},
				captures: [
					{
						id: payment.id,
						observations: expect.arrayContaining([
							expect.objectContaining({ capturedMinor: 800 }),
							expect.objectContaining({ capturedMinor: 500 }),
						]),
					},
				],
			});
		}
	});

	describe("after an 8.00 capture", () => {
		const captured = { ...payment, status: "captured", captured: 800 };
		const reversed = { ...captured, status: "refunded", refunded: 100 };
		const initiated = (copy: MoyasarPayment) => ({
			...invoice,
			status: "initiated",
			payments: [copy],
		});

		it("keeps a refund under its stable ID when only the fresh invoice changes the capture", async () => {
			const { provider, http } = moyasarAdapter([
				{ method: "GET", path: invPath, body: initiated(captured) },
				{ method: "POST", path: `${payPath}/refund`, error: timeoutError() },
				{ method: "GET", path: payPath, body: reversed },
				{ method: "GET", path: invPath, body: initiated({ ...reversed, captured: 500 }) },
			]);
			await expect(provider.refund(invoice.id, refundArgs, ctx)).rejects.toMatchObject({
				discrepancy: true,
				captures: [
					{
						id: payment.id,
						observations: expect.arrayContaining([
							expect.objectContaining({ capturedMinor: 500 }),
							expect.objectContaining({ capturedMinor: 800 }),
						]),
					},
				],
				order: {
					capturedAmountMinor: 500,
					refundedAmountMinor: 100,
					incompleteKind: "gap",
					operations: expect.arrayContaining([
						expect.objectContaining({ id: `${payment.id}:refund`, amountMinor: 100 }),
					]),
				},
			});
			expect(http.calls.map((call) => call.path)).toEqual([
				invPath,
				`${payPath}/refund`,
				payPath,
				invPath,
			]);
		});

		it("never reports a synthesized settled refund when its confirmed amount exceeds the smaller capture", async () => {
			const { provider } = moyasarAdapter([
				{ method: "GET", path: invPath, body: initiated(captured) },
				{ method: "POST", path: `${payPath}/refund`, error: timeoutError() },
				{ method: "GET", path: payPath, body: { ...reversed, refunded: 600 } },
				{ method: "GET", path: invPath, body: initiated({ ...captured, captured: 500 }) },
			]);
			const error = await provider
				.refund(
					invoice.id,
					{ idempotencyKey: "refund", totalAmount: { amount: "6.00", currency: "SAR" } },
					ctx,
				)
				.then(
					() => undefined,
					(caught: unknown) => caught as PaymentProviderError,
				);
			expect(error).toMatchObject({
				discrepancy: true,
				evidence: expect.arrayContaining([
					expect.objectContaining({
						operation: expect.objectContaining({ kind: "refunded", amountMinor: 600 }),
					}),
				]),
			});
			for (const operation of error?.order?.operations ?? []) {
				if (operation.kind === "refunded") expect(operation.amountMinor).toBe(600);
			}
		});
	});
});

describe("refund detail reads", () => {
	it("shows the information available when a refund detail read races a purchase void", async () => {
		const voided = invoiceFixture("invoice-voided");
		const target = must(voided.payments?.[0]);
		const { provider } = moyasarAdapter([
			{ method: "GET", path: `/v1/invoices/${voided.id}`, body: voided },
		]);
		const detail = await provider.fetchRefund(voided.id, `${target.id}:refund`, ctx);
		expect(detail).toMatchObject({ kind: "refunded", state: "failed", amountMinor: 0 });
		expect(fromMoyasarInvoice(voided).operations).toContainEqual(
			expect.objectContaining({ kind: "voided", amountMinor: 1500 }),
		);
		expect(detail.order?.operations).toContainEqual(
			expect.objectContaining({ kind: "voided", amountMinor: 1500 }),
		);
		expect(detail.order?.incomplete).toBeUndefined();
	});

	it("refuses a refund ID of no payment of the invoice as an identity refusal", async () => {
		const { provider } = moyasarAdapter([{ method: "GET", path: invPath, body: invoice }]);
		const error = await provider
			.fetchRefund(invoice.id, "00000000-0000-4000-8000-000000000000:refund", ctx)
			.catch((e: unknown) => e);
		expect(isIdentityRefusal(error)).toBe(true);
	});
});

describe("through the engine", () => {
	const lowerPayment = { ...payment, status: "captured", captured: 500 };
	const lowerInvoice = { ...invoice, status: "initiated", payments: [lowerPayment] };

	/** A Moyasar checkout over scripted responses, and a reconcile action for its invoice. */
	async function checkoutOver(routes: FakeRoute[]) {
		const { provider, http } = moyasarAdapter([
			{ method: "POST", path: "/v1/invoices", body: invoiceFixture("invoice-created") },
			...routes,
		]);
		const app = await adapterInstance(provider);
		const started = await app.startCheckout({
			provider: "moyasar",
			orderReferenceId: "ord_fixture_1",
		});
		expect(started.status).toBe(200);
		const paymentReads = () =>
			http.calls.filter((call) => call.method === "GET" && call.path.startsWith("/v1/payments/"))
				.length;
		return { app, paymentReads, reconcile: () => app.admin(invoice.id, "reconcile") };
	}

	/** Stores a standing dispute of the payment's capture: 500 proven, 1,000 claimed. */
	function disputeStored(app: Awaited<ReturnType<typeof checkoutOver>>["app"]) {
		const ledger = app.ledger();
		ledger.discrepancy = {
			generation: "review",
			observedAt: "2026-12-04T00:00:00Z",
			reason: "payment detail reported 500",
			captures: { [payment.id]: { provenMinor: 500, claimedMinor: 1000 } },
		};
		app.orderRow().appliedOperations = writeLedger(ledger);
	}

	it("requires both sources before an invoice-only read covers a disputed capture", async () => {
		const { app, reconcile } = await checkoutOver([
			{ method: "GET", path: invPath, body: lowerInvoice },
			{ method: "GET", path: invPath, body: invoice },
			{ method: "GET", path: payPath, body: lowerPayment },
		]);
		expect((await reconcile()).status).toBe(200);
		expect(app.orderRow().capturedAmountMinor).toBe(500);
		disputeStored(app);
		await reconcile();
		expect.soft(app.orderRow().capturedAmountMinor).toBe(500);
		expect(app.ledger().discrepancy?.captures).toBeDefined();
	});

	it("clears the dispute on agreement at the proven amount, and reconciles invoice-only after", async () => {
		const { app, reconcile, paymentReads } = await checkoutOver([
			{ method: "GET", path: invPath, body: lowerInvoice },
			{ method: "GET", path: invPath, body: lowerInvoice },
			{ method: "GET", path: payPath, body: lowerPayment },
			{ method: "GET", path: invPath, body: lowerInvoice },
		]);
		expect((await reconcile()).status).toBe(200);
		expect([app.orderRow().capturedAmountMinor, paymentReads()]).toEqual([500, 0]);
		disputeStored(app);
		expect((await reconcile()).status).toBe(200);
		expect(paymentReads()).toBe(1);
		expect(app.orderRow().capturedAmountMinor).toBe(500);
		expect(app.ledger().discrepancy).toBeUndefined();
		expect((await reconcile()).status).toBe(200);
		expect(paymentReads()).toBe(1);
	});

	it("carries the gross capture that the direct void reply newly proves", async () => {
		const { app, reconcile } = await checkoutOver([
			{ method: "GET", path: invPath, body: authorizing },
			{ method: "GET", path: invPath, body: authorizing },
			{
				method: "POST",
				path: `${payPath}/void`,
				body: { ...payment, status: "voided", captured: 500 },
			},
		]);
		expect((await reconcile()).status).toBe(200);
		expect(app.orderRow().status).toBe("authorised");
		expect((await app.admin(invoice.id, "void")).status).toBe(200);
		expect(app.orderRow()).toMatchObject({ capturedAmountMinor: 500, voidedAmountMinor: 500 });
	});
});

/** A seeded generator, so each property run draws the same cases. */
function seeded(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
	return { next, pick };
}

/**
 * The gross capture a payment record supports on its own source, from an independent table: `paid`
 * its amount; `captured` its positive `captured`; `refunded` its positive `captured`, or its amount for
 * a purchase; `voided` its positive `captured`, or its amount only when the invoice that showed it
 * records a purchase; `authorized` zero. A record whose figures contradict its status supports nothing.
 */
function supportOracle(
	record: MoyasarPayment | undefined,
	invoiceStatus: string | undefined,
): number | undefined {
	if (record === undefined) return undefined;
	const { status, amount, captured, refunded } = record;
	if (captured > amount || refunded > amount) return undefined;
	if (status !== "refunded" && refunded > 0) return undefined;
	const purchase = ["paid", "refunded", "voided"].includes(invoiceStatus ?? "");
	let gross: number | undefined;
	if (status === "paid") gross = amount;
	else if (status === "captured") gross = captured > 0 ? captured : undefined;
	else if (status === "refunded")
		gross = refunded > 0 ? (captured > 0 ? captured : amount) : undefined;
	else if (status === "voided") gross = captured > 0 ? captured : purchase ? amount : undefined;
	else if (status === "authorized") gross = captured > 0 ? undefined : 0;
	if (gross !== undefined && refunded > gross) return undefined;
	return gross;
}

/**
 * Whether a record books no capture on its own source: an uncaptured authorization, or a zero-raw void
 * outside a purchase (a released authorization). Only such a copy lets an order book a zero capture.
 */
function supportsNoCapture(record: MoyasarPayment, invoiceStatus: string | undefined): boolean {
	if (supportOracle(record, invoiceStatus) === 0) return true;
	const purchase = ["paid", "refunded", "voided"].includes(invoiceStatus ?? "");
	return (
		record.status === "voided" &&
		record.captured === 0 &&
		record.refunded === 0 &&
		record.amount > 0 &&
		!purchase
	);
}

/** A copy a void recovery was actually served: which read delivered it, and the invoice status beside it. */
interface Delivered {
	source: "preflight" | "reply" | "detail" | "reread";
	payment: MoyasarPayment;
	invoiceStatus: string | undefined;
}

/**
 * A transport where each request takes the next outcome scripted for its method and path (a body or a
 * timeout) and records every body it delivered. An unscripted request times out, so no body the call
 * did not receive can reach it, however the GET retries consume the script.
 */
function scriptedMoyasar(script: Record<string, Array<{ body: unknown } | "timeout">>) {
	const delivered: Array<{ route: string; body: unknown }> = [];
	const queues = new Map(Object.entries(script).map(([route, steps]) => [route, [...steps]]));
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const route = `${init?.method ?? "GET"} ${url.pathname}`;
		const step = queues.get(route)?.shift() ?? "timeout";
		if (step === "timeout") throw timeoutError();
		delivered.push({ route, body: structuredClone(step.body) });
		return new Response(JSON.stringify(step.body), {
			status: 200,
			headers: { "content-type": "application/json; charset=utf-8" },
		});
	}) as typeof globalThis.fetch;
	const provider = moyasar({
		secretKey: TEST_SECRET_KEY,
		webhookSecret: FIXTURE_WEBHOOK_SECRET,
		fetch,
	});
	return { provider, delivered };
}

describe("generated copies", () => {
	it("leaves every copy unchanged through the conflict builder and attaches only what one copy supports", () => {
		const r = seeded(26);
		const statuses = ["paid", "captured", "voided", "refunded", "authorized"] as const;
		for (let round = 0; round < 500; round++) {
			const count = 2 + Math.floor(r.next() * 2);
			const payments = Array.from({ length: count }, () => ({
				...payment,
				status: r.pick(statuses),
				captured: r.pick([0, 500, 800, payment.amount]),
				refunded: r.pick([0, 100, 600]),
			}));
			const origins = ["detail", "invoice", "preflight-invoice"] as const;
			// A caller may pass an invoice status for the payment's own record too; that copy ignores it.
			const passed = payments.map(() => r.pick([undefined, "paid", "initiated"] as const));
			const snapshot = structuredClone(payments) as MoyasarPayment[];
			const copies = payments.map((p, index) => {
				const status = passed[index];
				return captureCopy(p, origins[index % origins.length] ?? "invoice", {
					invoice: status === undefined ? undefined : { status, payments: [p] },
				});
			});
			copies.forEach((copy, index) => {
				const origin = origins[index % origins.length];
				const own = origin === "detail" ? undefined : passed[index];
				expect(copy.invoiceStatus).toBe(own);
				expect(copy.capture).toBe(supportOracle(snapshot[index], own));
				expect(copy.capture).toBe(supportedBy(copy));
			});
			const before = structuredClone(copies);
			const proven = provenCopy(copies);
			const error = conflictingCopies("property", copies);
			expect(copies).toEqual(before);
			expect(payments).toEqual(snapshot);
			for (const copy of copies) expect(Object.isFrozen(copy.payment)).toBe(true);
			expect(Object.isFrozen(payments[0])).toBe(false);
			// The attachment: the smallest supported capture, a void only from a copy that supports it.
			const supported = copies.flatMap((copy) =>
				copy.capture === undefined ? [] : [copy.capture],
			);
			if (supported.length === 0) expect(proven).toBeUndefined();
			else {
				const smallest = Math.min(...supported);
				expect(proven).toBeDefined();
				if (proven?.status === "voided")
					expect(
						copies.some((copy) => copy.payment.status === "voided" && copy.capture === smallest),
					).toBe(true);
				if (proven?.status === "refunded") {
					expect(proven.refunded).toBeLessThanOrEqual(smallest);
					expect(copies.map((copy) => copy.payment.refunded)).toContain(proven.refunded);
				}
			}
			// Every void and refund the evidence reports is one copy's own.
			for (const { operation } of error.evidence ?? []) {
				if (operation.kind === "refunded")
					expect(payments.map((p) => p.refunded)).toContain(operation.amountMinor);
				if (operation.kind === "voided")
					expect(
						payments
							.filter((p) => p.status === "voided")
							.map((p) => (p.captured > 0 ? p.captured : p.amount)),
					).toContain(operation.amountMinor);
			}
		}
	});

	it("books only what the responses a void recovery actually received support", async () => {
		const r = seeded(29);
		const counts = {
			conflicts: 0,
			returned: 0,
			fellBack: 0,
			releases: 0,
			paidAuthorized: 0,
			detailFailed: 0,
			replies: 0,
			missing: 0,
		};
		// No backoff between GET retries: the transport's script, not the clock, decides each outcome.
		const random = vi.spyOn(Math, "random").mockReturnValue(0);
		try {
			for (let round = 0; round < 400; round++) {
				const pick = <T>(values: readonly T[]): T => r.pick(values);
				const release = r.next() < 0.3;
				const priorStatus = release
					? "authorized"
					: pick(["captured", "paid", "authorized"] as const);
				const before = {
					...invoice,
					status: pick(["paid", "initiated"]),
					payments: [
						{
							...payment,
							status: priorStatus,
							captured: priorStatus === "captured" ? pick([500, 800, payment.amount]) : 0,
						},
					],
				};
				const ownStatus = release
					? pick(["voided", "voided", "authorized"] as const)
					: pick(["voided", "captured", "paid", "authorized"] as const);
				const detail = {
					...payment,
					status: ownStatus,
					captured:
						ownStatus === "authorized"
							? 0
							: ownStatus === "voided"
								? pick([0, 0, 500, 800, payment.amount])
								: pick([0, 500, 800, payment.amount]),
				};
				// A release's reread often lags in the payment while its invoice already says paid.
				const staleRelease = release && r.next() < 0.4;
				const laterStatus = staleRelease
					? "authorized"
					: pick(["captured", "voided", "paid", "authorized"] as const);
				const after = {
					...before,
					status: staleRelease ? "paid" : pick(["paid", "initiated", "voided"]),
					// A reread that no longer lists the payment, more often beside a release; a stale
					// authorized copy now and then reports a capture it cannot have.
					payments:
						r.next() < (release ? 0.3 : 0.1)
							? []
							: [
									{
										...payment,
										status: laterStatus,
										captured:
											laterStatus === "authorized"
												? r.next() < 0.25
													? pick([500, 800])
													: 0
												: pick([0, 500, 800]),
									},
								],
				};
				/** A GET that fails every retry, answers on a retry, or answers at once. */
				const get = (body: unknown, failAll: number, failOnce: number) => {
					const roll = r.next();
					if (roll < failAll) return ["timeout", "timeout", "timeout"] as const;
					if (roll < failAll + failOnce) return ["timeout", { body }] as const;
					return [{ body }] as const;
				};
				const reply = r.next() < 0.12 ? { ...detail, status: "voided" } : undefined;
				const script: Record<string, Array<{ body: unknown } | "timeout">> = {
					[`GET ${invPath}`]: [...get(before, 0.04, 0.04), ...get(after, 0.2, 0.1)],
					[`POST ${payPath}/void`]: [reply === undefined ? "timeout" : { body: reply }],
					[`GET ${payPath}`]: [...get(detail, 0.15, 0.1)],
				};
				const sent = structuredClone([before, detail, after]);
				const { provider, delivered } = scriptedMoyasar(script);
				const outcome = await provider
					.voidPayment(invoice.id, { idempotencyKey: `void-${round}` }, ctx)
					.then(
						(result) => ({ result }),
						(caught: unknown) => ({ error: caught as PaymentProviderError }),
					);
				expect([before, detail, after]).toEqual(sent);
				const seen: Delivered[] = [];
				let invoiceReads = 0;
				for (const { route, body } of delivered) {
					if (route === `GET ${invPath}`) {
						const read = body as typeof before;
						const source = invoiceReads === 0 ? "preflight" : "reread";
						invoiceReads += 1;
						for (const copy of read.payments)
							seen.push({ source, payment: copy as MoyasarPayment, invoiceStatus: read.status });
					} else
						seen.push({
							source: route.startsWith("POST") ? "reply" : "detail",
							payment: body as MoyasarPayment,
							invoiceStatus: undefined,
						});
				}
				const rereadDelivered = seen.some((copy) => copy.source === "reread") || invoiceReads > 1;
				if (reply) counts.replies += 1;
				if (!seen.some((copy) => copy.source === "detail") && !reply) counts.detailFailed += 1;
				if (invoiceReads > 1 && after.payments.length === 0) counts.missing += 1;
				if (
					rereadDelivered &&
					after.status === "paid" &&
					after.payments[0]?.status === "authorized"
				)
					counts.paidAuthorized += 1;
				if (release && before.status === "paid") counts.releases += 1;
				// Zero only when a delivered copy books no capture: an order that drops a capture every
				// delivered copy supports fails.
				const supported = [
					...(seen.some((copy) => supportsNoCapture(copy.payment, copy.invoiceStatus)) ? [0] : []),
					...seen.flatMap((copy) => {
						const value = supportOracle(copy.payment, copy.invoiceStatus);
						return value === undefined ? [] : [value];
					}),
				];
				const order = "result" in outcome ? outcome.result.order : outcome.error.order;
				const label = `round ${round}: ${JSON.stringify({ seen, outcome: "result" in outcome ? "returned" : outcome.error.message, order: order && { captured: order.capturedAmountMinor, voided: order.voidedAmountMinor, status: order.status } })}`;
				if (order) {
					expect(supported, label).toContain(order.capturedAmountMinor);
					// A reversal voids what was captured, or the whole amount of a released authorization,
					// and only a delivered copy that shows the payment voided books one.
					const voided = order.voidedAmountMinor ?? 0;
					const captured = order.capturedAmountMinor ?? 0;
					if (voided > 0) {
						expect(
							seen.some((copy) => copy.payment.status === "voided"),
							label,
						).toBe(true);
						expect(voided, label).toBe(captured > 0 ? captured : payment.amount);
					}
					if ("result" in outcome) counts.returned += 1;
					if (invoiceReads <= 1) counts.fellBack += 1;
				}
				// A void the call reports as done rests on a delivered copy that shows it voided.
				if ("result" in outcome)
					expect(
						seen.some((copy) => copy.source !== "preflight" && copy.payment.status === "voided"),
						label,
					).toBe(true);
				const observations =
					"error" in outcome ? outcome.error.captures?.[0]?.observations : undefined;
				if (!observations) continue;
				counts.conflicts += 1;
				// Each observation is one delivered copy, matched by source, status and the capture that
				// copy supports on its own context; no copy stands for two observations.
				const unused = [...seen];
				for (const observation of observations) {
					const at = unused.findIndex(
						(copy) =>
							(observation.source === "detail"
								? copy.source === "detail" || copy.source === "reply"
								: copy.source === "preflight" || copy.source === "reread") &&
							copy.payment.status === observation.status &&
							supportOracle(copy.payment, copy.invoiceStatus) === observation.capturedMinor,
					);
					expect(at, `${label}: observation ${JSON.stringify(observation)}`).toBeGreaterThanOrEqual(
						0,
					);
					unused.splice(at, 1);
				}
			}
		} finally {
			random.mockRestore();
		}
		expect(counts.conflicts).toBeGreaterThan(10);
		expect(counts.returned).toBeGreaterThan(10);
		expect(counts.fellBack).toBeGreaterThan(10);
		expect(counts.releases).toBeGreaterThan(10);
		expect(counts.paidAuthorized).toBeGreaterThan(10);
		expect(counts.detailFailed).toBeGreaterThan(10);
		expect(counts.replies).toBeGreaterThan(10);
		expect(counts.missing).toBeGreaterThan(5);
	}, 120_000);

	it("books only what each copy a disputed-capture refresh read supports on its own", async () => {
		const r = seeded(2929);
		let joined = 0;
		let paidAuthorized = 0;
		for (let round = 0; round < 400; round++) {
			const pick = <T>(values: readonly T[]): T => r.pick(values);
			// A fifth of the rounds are the stale release: a paid invoice still showing the authorization
			// beside the payment's own zero-capture void.
			const stale = r.next() < 0.2;
			const listedStatus = stale
				? "authorized"
				: pick(["authorized", "captured", "paid", "voided", "refunded"] as const);
			const listed = {
				...payment,
				status: listedStatus,
				captured: ["authorized", "paid"].includes(listedStatus)
					? 0
					: pick([0, 500, 800, payment.amount]),
				refunded: listedStatus === "refunded" ? pick([100, 600]) : 0,
			};
			const status = stale ? "paid" : pick(["paid", "initiated", "voided", "refunded"]);
			const ownStatus = stale
				? "voided"
				: pick(["voided", "voided", "captured", "paid", "authorized", "refunded"] as const);
			const detail = {
				...payment,
				status: ownStatus,
				captured:
					stale || ["authorized", "paid"].includes(ownStatus)
						? 0
						: pick([0, 0, 500, 800, payment.amount]),
				refunded: ownStatus === "refunded" ? pick([100, 600]) : 0,
			};
			if (status === "paid" && listedStatus === "authorized" && ownStatus === "voided")
				paidAuthorized += 1;
			const outcome = await refresh({ ...invoice, status, payments: [listed] }, detail).order.then(
				(order) => ({ order }),
				(caught: unknown) => ({ error: caught as PaymentProviderError }),
			);
			const order = "order" in outcome ? outcome.order : outcome.error.order;
			if (order === undefined) continue;
			if (order.incompleteKind === "gap") joined += 1;
			// Zero only when one of the two copies books no capture.
			const supported = [
				...(supportsNoCapture(listed, status) || supportsNoCapture(detail, undefined) ? [0] : []),
				...[supportOracle(listed, status), supportOracle(detail, undefined)].filter(
					(value): value is number => value !== undefined,
				),
			];
			expect(
				supported,
				`round ${round}: ${JSON.stringify({ status, listed, detail, captured: order.capturedAmountMinor })}`,
			).toContain(order.capturedAmountMinor);
		}
		expect(joined).toBeGreaterThan(10);
		expect(paidAuthorized).toBeGreaterThan(10);
	});
});
