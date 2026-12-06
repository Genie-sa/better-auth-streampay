import { afterEach, describe, expect, it, vi } from "vitest";
import { admin } from "../../src";
import { callAuthEndpoint } from "../utils/auth-instance";
import { type Harness, harness, TEST_WITH } from "../utils/webhook-harness";

function payment(status: string, amountRefunded = "0.00", refunds: unknown[] = []) {
	return {
		id: "pay_1",
		current_status: status,
		currency: "SAR",
		amount_in_smallest_unit: 100,
		amount_refunded: amountRefunded,
		refunds,
	} as never;
}

function refundsInFull(h: Harness, refundId: string) {
	h.stream.refundPayment.mockImplementation(async (_, request) =>
		payment("REFUNDED", "1.00", [
			{
				id: refundId,
				status: "REFUNDED",
				amount_refunded: "1.00",
				refund_reason: request.refund_reason,
				refund_note: request.refund_note,
			},
		]),
	);
}

function refund(h: Harness, key: string, amount?: string | number) {
	return callAuthEndpoint(h.auth, "/admin/streampay/payments/pay_1/refund", {
		method: "POST",
		headers: h.headers,
		body: {
			idempotencyKey: key,
			refund_reason: "OTHER",
			...(amount === undefined ? {} : { amount }),
		},
	});
}

function refundStatus(h: Harness, key: string) {
	return callAuthEndpoint(
		h.auth,
		`/admin/streampay/payments/pay_1/refund-intent?idempotencyKey=${key}`,
		{ headers: h.headers },
	);
}

async function errorCode(response: Response | Promise<Response>) {
	const resolved = await response;
	return { status: resolved.status, code: ((await resolved.json()) as { code?: string }).code };
}

function durable() {
	return harness([admin({ durableRefunds: true, isAdmin: () => true })]);
}

afterEach(() => {
	vi.useRealTimers();
});

describe(`durable refund claims (${TEST_WITH})`, () => {
	it("releases a slow claim to a status poll without sending it, then accepts a new key", async () => {
		const h = await durable();
		let releaseRead: () => void = () => {};
		const slowRead = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		h.stream.getPayment
			.mockImplementationOnce(async () => {
				await slowRead;
				return payment("SUCCEEDED");
			})
			.mockResolvedValue(payment("SUCCEEDED"));
		refundsInFull(h, "refund_1");
		vi.useFakeTimers({ toFake: ["Date"] });
		const pending = refund(h, "slow-read");
		await vi.waitFor(() => expect(h.stream.getPayment).toHaveBeenCalledTimes(1));
		vi.setSystemTime(Date.now() + 61_000);

		expect(await (await refundStatus(h, "slow-read")).json()).toMatchObject({
			status: "rejected",
		});
		releaseRead();

		expect(await errorCode(pending)).toEqual({ status: 409, code: "PAYMENT_REFUND_REJECTED" });
		expect(h.stream.refundPayment).not.toHaveBeenCalled();
		expect((await refund(h, "after-slow-read")).status).toBe(200);
		expect(h.stream.refundPayment).toHaveBeenCalledTimes(1);
	});

	it("settles an expired in-flight write from provider evidence", async () => {
		const h = await durable();
		h.stream.getPayment.mockResolvedValue(payment("SUCCEEDED"));
		let finishWrite: () => void = () => {};
		const write = new Promise<void>((resolve) => {
			finishWrite = resolve;
		});
		h.stream.refundPayment.mockImplementation(async (_, request) => {
			await write;
			throw new Error(`reply lost for ${request.refund_note}`);
		});
		vi.useFakeTimers({ toFake: ["Date"] });
		const pending = refund(h, "in-flight");
		await vi.waitFor(() => expect(h.stream.refundPayment).toHaveBeenCalledTimes(1));
		const note = h.stream.refundPayment.mock.calls[0]?.[1].refund_note;
		vi.setSystemTime(Date.now() + 61_000);
		h.stream.getPayment.mockResolvedValue(
			payment("REFUNDED", "1.00", [
				{
					id: "refund_in_flight",
					status: "REFUNDED",
					amount_refunded: "1.00",
					refund_reason: "OTHER",
					refund_note: note,
				},
			]),
		);

		expect(await (await refundStatus(h, "in-flight")).json()).toMatchObject({
			status: "confirmed",
			providerRefundId: "refund_in_flight",
		});
		finishWrite();
		expect((await pending).status).toBe(200);
		expect(h.stream.refundPayment).toHaveBeenCalledTimes(1);
	});

	it.each([
		[".50", "0.50"],
	])("accepts the decimal %s in both refund modes", async (amount, sent) => {
		for (const durableRefunds of [false, true]) {
			const h = await harness([admin({ durableRefunds, isAdmin: () => true })]);
			h.stream.getPayment.mockResolvedValue(payment("SUCCEEDED"));
			h.stream.refundPayment.mockResolvedValue(payment("PARTIALLY_REFUNDED", "0.50"));
			const response = await refund(h, `decimal-${durableRefunds}`, amount);
			expect(response.status).not.toBe(400);
			const sentRequest = h.stream.refundPayment.mock.calls[0]?.[1] as { amount?: unknown };
			expect(sentRequest.amount).toBe(sent);
		}
	});
});
