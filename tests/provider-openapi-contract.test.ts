import { describe, expect, it } from "vitest";
import { findPaidCheckoutInvoice } from "../src/utils/payment-evidence";
import contract from "./fixtures/streampay-openapi-contract.json";
import { provider } from "./utils/provider-transport";

const linkId = "87832f58-8480-409b-afd0-f349d4be237b";
const paymentId = "86f70d57-fbd5-4ce7-9f3c-db03c1f6cee3";
const subscriptionId = "ccb26acc-a851-4383-8b30-37dc0bf7026e";

describe("StreamPay's public OpenAPI contract via the published SDK", () => {
	it("queries the owned checkout and fetches its payment by ID", async () => {
		const { client, requests } = provider((request) => {
			const url = new URL(request.url);
			if (url.pathname === contract.invoices.path) {
				return Response.json({
					data: [
						{
							id: "invoice",
							payment_link_id: linkId,
							organization_consumer_id: "consumer",
							status: "COMPLETED",
							currency: "SAR",
							total_amount: "5.50",
							payments: [{ id: paymentId }],
						},
					],
				});
			}
			expect(url.pathname).toBe(`/api/v2/payments/${paymentId}`);
			return Response.json({
				id: paymentId,
				current_status: "SUCCEEDED",
				currency: "SAR",
				amount_in_smallest_unit: 550,
			});
		});

		expect(await findPaidCheckoutInvoice(client, linkId, "consumer")).toMatchObject({
			status: "paid",
			invoice: { paymentId, total: 550 },
		});
		const invoiceRequest = new URL(requests[0]?.url ?? "");
		const query = Object.fromEntries(invoiceRequest.searchParams);
		expect(Object.keys(contract.invoices.query)).toEqual(
			expect.arrayContaining(Object.keys(query)),
		);
		expect(query).toEqual({
			payment_link_id: linkId,
			include_payments: "true",
			statuses: "COMPLETED",
			limit: "2",
		});
		expect(contract.invoices.statuses).toContain(query.statuses);
		expect(requests.map(({ method }) => method)).toEqual(["GET", "GET"]);
	});

	it("serializes subscription invoice history and consumer product filters", async () => {
		const { client, requests } = provider(() => Response.json({ data: [] }));
		await client.listInvoices({
			subscription_id: subscriptionId,
			limit: 50,
			statuses: ["COMPLETED"],
		});
		await client.listSubscriptions({
			organization_consumer_id: linkId,
			product_ids: [paymentId],
			limit: 10,
		});
		const [invoices, subscriptions] = requests.map((request) => new URL(request.url));
		expect(invoices?.pathname).toBe(contract.invoices.path);
		const invoiceQuery = Object.fromEntries(invoices?.searchParams ?? []);
		expect(Object.keys(contract.invoices.query)).toEqual(
			expect.arrayContaining(Object.keys(invoiceQuery)),
		);
		expect(invoiceQuery).toEqual({
			subscription_id: subscriptionId,
			limit: "50",
			statuses: "COMPLETED",
		});
		expect(contract.invoices.statuses).toContain(invoiceQuery.statuses);
		expect(subscriptions?.pathname).toBe(contract.subscriptions.path);
		const subscriptionQuery = Object.fromEntries(subscriptions?.searchParams ?? []);
		expect(Object.keys(contract.subscriptions.query)).toEqual(
			expect.arrayContaining(Object.keys(subscriptionQuery)),
		);
		expect(subscriptionQuery).toEqual({
			organization_consumer_id: linkId,
			product_ids: paymentId,
			limit: "10",
		});
	});
});
