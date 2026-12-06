import { describe, expect, it } from "vitest";
import { findConsumerByExternalId, findConsumerByIdentifiers } from "../src/utils/consumer";
import {
	createMockConsumer,
	createMockConsumerList,
	createMockStreamPayClient,
} from "./utils/mocks";

describe("findConsumerByExternalId (search_term-based)", () => {
	it("returns null when no row in the page matches exactly", async () => {
		const client = createMockStreamPayClient();
		client.listConsumers.mockResolvedValue(
			createMockConsumerList([createMockConsumer({ id: "cons_other", external_id: "user-other" })]),
		);

		const id = await findConsumerByExternalId(client, { externalId: "user-42" });
		expect(id).toBeNull();
	});
});

describe("findConsumerByIdentifiers (search_term-based)", () => {
	it("matches email case-insensitively — same rule as duplicate resolution", async () => {
		const client = createMockStreamPayClient();
		client.listConsumers.mockResolvedValue(
			createMockConsumerList([createMockConsumer({ id: "cons_case", email: "User@Example.COM" })]),
		);

		const consumer = await findConsumerByIdentifiers(client, { email: "user@example.com" });
		expect(consumer?.id).toBe("cons_case");
	});
});
