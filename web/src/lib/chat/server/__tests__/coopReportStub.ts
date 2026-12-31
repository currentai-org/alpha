import { createServer, type IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";
import { expect, onTestFinished, vi } from "vitest";

/** Capture the actual HTTP requests, including any sent after a turn or upload finishes. */
export async function stubCoopReports() {
	const { drainBackground } = await import("../vercelBackground");
	const requests: { request: IncomingMessage; body: unknown }[] = [];
	let readError: unknown;
	const server = createServer((request, response) => {
		json(request)
			.then((body) => {
				requests.push({ request, body });
				response.writeHead(201).end();
			})
			.catch((error: unknown) => {
				readError = error;
				response.writeHead(400).end();
			});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => {
		server.close();
		vi.unstubAllEnvs();
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
	vi.stubEnv("COOP_URL", `http://127.0.0.1:${address.port}`);
	vi.stubEnv("COOP_API_KEY", "test-key");
	vi.stubEnv("COOP_USER_TYPE_ID", "user-type");
	vi.stubEnv("COOP_ITEM_TYPE_ID", "item-type");
	vi.stubEnv("COOP_SYSTEM_REPORTER_ID", "test-reporter");
	vi.stubEnv("VERCEL", "");

	return async () => {
		expect(await drainBackground(2000)).toEqual({ left: 0 });
		if (readError !== undefined) throw readError;
		for (const { request } of requests) {
			expect(request.method).toBe("POST");
			expect(request.url).toBe("/api/v1/report");
			expect(request.headers).toMatchObject({ "content-type": "application/json", "x-api-key": "test-key" });
		}
		return requests.map(({ body }) => body);
	};
}
