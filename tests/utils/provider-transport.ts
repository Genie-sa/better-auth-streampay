import StreamSDK from "@streamsdk/typescript";
import type { StreamPayClient } from "../../src/types";

/** The published SDK over a local transport that records every request. */
export function provider(respond: (request: Request) => Response) {
	const requests: Request[] = [];
	const client: StreamPayClient = StreamSDK.init("test-key", {
		baseUrl: "https://stream.example.test",
		fetchFn: async (input, init) => {
			const request = new Request(input, init);
			requests.push(request);
			return respond(request);
		},
	});
	return { client, requests };
}
