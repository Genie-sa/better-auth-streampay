import { describe, expect, it } from "vitest";
import { checkout as streampayCheckout } from "../../src/plugins/checkout";
import { streampay } from "../../src/streampay";
import { makeInstance } from "../payments/_harness";
import { createMockStreamPayClient } from "../utils/mocks";

// Existing StreamPay apps will add the payments engine next to the plugin they already run. Both
// must register side by side without sharing endpoint keys, paths, tables, or side effects.
describe("StreamPay and gcc-payments installed together", () => {
	async function setup() {
		const client = createMockStreamPayClient();
		const streampayPlugin = streampay({ client, use: [streampayCheckout()] });
		const instance = await makeInstance({ extraPlugins: [streampayPlugin] });
		return { client, streampayPlugin, instance };
	}

	it("registers both plugins with disjoint endpoint keys and paths", async () => {
		const { streampayPlugin, instance } = await setup();
		const ids = (instance.auth.options.plugins ?? []).map((plugin) => plugin.id);
		expect(ids).toEqual(expect.arrayContaining(["streampay", "gcc-payments"]));

		const payments = (instance.auth.options.plugins ?? []).find(
			(plugin) => plugin.id === "gcc-payments",
		);
		const streampayKeys = Object.keys(streampayPlugin.endpoints);
		const paymentKeys = Object.keys(payments?.endpoints ?? {});
		expect(paymentKeys.length).toBeGreaterThan(0);
		expect(paymentKeys.filter((key) => streampayKeys.includes(key))).toEqual([]);
		expect(paymentKeys.every((key) => key.startsWith("gccPayments"))).toBe(true);

		const paths = (endpoints: Record<string, unknown>) =>
			Object.values(endpoints).map((endpoint) => (endpoint as { path: string }).path);
		const paymentPaths = paths(payments?.endpoints ?? {});
		expect(paymentPaths.every((path) => path.startsWith("/gcc-payments/"))).toBe(true);
		expect(paymentPaths.filter((path) => paths(streampayPlugin.endpoints).includes(path))).toEqual(
			[],
		);
	});

	it("keeps StreamPay's schema and adds only the payments tables", async () => {
		const { streampayPlugin, instance } = await setup();
		const payments = (instance.auth.options.plugins ?? []).find(
			(plugin) => plugin.id === "gcc-payments",
		);
		expect(streampayPlugin.schema.user.fields.streampayConsumerId).toBeDefined();
		expect(Object.keys(payments?.schema ?? {}).sort()).toEqual([
			"gccPaymentOrder",
			"gccPaymentWebhookEvent",
		]);
	});

	it("runs a payments checkout without touching StreamPay", async () => {
		const { client, instance } = await setup();
		const res = await instance.startCheckout();
		expect(res.status).toBe(200);
		expect(instance.rows("gccPaymentOrder")).toHaveLength(1);
		expect(client.createConsumer).not.toHaveBeenCalled();
		expect(client.createPaymentLink).not.toHaveBeenCalled();
		expect(instance.rows("user").every((user) => user.streampayConsumerId == null)).toBe(true);
	});

	it("still routes StreamPay's own checkout endpoint", async () => {
		const { instance } = await setup();
		const res = await instance.http("POST", "/checkout", { body: {}, headers: instance.user });
		expect(res.status).not.toBe(404);
	});
});
