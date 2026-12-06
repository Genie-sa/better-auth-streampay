import { describe, expect, it } from "vitest";
import * as client from "../../src/client";
import * as root from "../../src/index";
import snapshot from "./root-exports.snapshot.json";

// Projects depend on the StreamPay entry points. The payments engine ships through new entry
// points only, so these export lists must stay exactly as they were on `main`.
describe("StreamPay entry-point compatibility", () => {
	it("keeps the root runtime exports unchanged", () => {
		expect(Object.keys(root).sort()).toEqual(snapshot.index);
	});

	it("keeps the client runtime exports unchanged", () => {
		expect(Object.keys(client).sort()).toEqual(snapshot.client);
	});
});
