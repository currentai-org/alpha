// Route parameters reach these calls already decoded. Whatever an id or a model name holds, the request
// stays under the API path the call names, and a name that no URL can carry sends no request.
import { describe, expect, it, vi } from "vitest";
import { isHttpError } from "@sveltejs/kit";

vi.mock("$app/env", () => ({ browser: false, building: false, dev: false, version: "test" }));

import { useAPIClient } from "$lib/chat/APIClient";
import { base } from "$lib/chat/paths";
import { load as openModel } from "../../../routes/chat/models/[...model]/+page";

const ORIGIN = "http://localhost:5173";
const API = `${base}/api/v2`;

type Client = ReturnType<typeof useAPIClient>;

/** The path of the one request `call` sends, or "refused" when it answers 404 and sends none. */
async function requested(call: (fetch: typeof globalThis.fetch) => unknown): Promise<string> {
	const fetch = vi.fn(async (_url: unknown, _init?: unknown) => new Response("{}"));
	try {
		await call(fetch as unknown as typeof globalThis.fetch);
	} catch (err) {
		expect(isHttpError(err, 404), String(err)).toBe(true);
		expect(fetch).not.toHaveBeenCalled();
		return "refused";
	}
	expect(fetch).toHaveBeenCalledTimes(1);
	return new URL(String(fetch.mock.calls[0][0]), ORIGIN).pathname;
}

const viaClient = (call: (client: Client) => unknown) => requested((fetch) => call(useAPIClient({ fetch, origin: ORIGIN })));

const viaModelPage = (model: string) =>
	requested((fetch) => openModel({ params: { model }, parent: async () => ({ settings: {} }), fetch } as never));

const byId: [string, (client: Client, id: string) => unknown, (id: string) => string][] = [
	["a conversation", (c, id) => c.conversations({ id }).get(), (id) => `${API}/conversations/${id}`],
	[
		"a message, by its conversation",
		(c, id) => c.conversations({ id }).message({ messageId: "m1" }).delete(),
		(id) => `${API}/conversations/${id}/message/m1`,
	],
	[
		"a message, by its own id",
		(c, id) => c.conversations({ id: "c1" }).message({ messageId: id }).delete(),
		(id) => `${API}/conversations/c1/message/${id}`,
	],
	[
		"a local endpoint",
		(c, id) => c.user["local-inference-endpoints"]({ id }).delete(),
		(id) => `${API}/user/local-inference-endpoints/${id}`,
	],
	[
		"a local endpoint's status",
		(c, id) => c.user["local-inference-endpoints"]({ id }).status.get(),
		(id) => `${API}/user/local-inference-endpoints/${id}/status`,
	],
	["a folder", (c, id) => c.folders({ id }).patch({}), (id) => `${API}/folders/${id}`],
];

describe.each(byId)("a call for %s", (_name, call, path) => {
	it.each([
		["a slash", "a/b", "a%2Fb"],
		["an encoded slash", "a%2Fb", "a%252Fb"],
		["a backslash", "a\\b", "a%5Cb"],
		["an encoded backslash", "a%5Cb", "a%255Cb"],
		["dot segments behind slashes", "../../x", "..%2F..%2Fx"],
		["dot segments behind backslashes", "..\\..\\x", "..%5C..%5Cx"],
		["a query and a fragment", "a?b#c", "a%3Fb%23c"],
	])("keeps an id with %s in its own segment", async (_kind, id, encoded) => {
		expect(await viaClient((client) => call(client, id))).toBe(path(encoded));
	});

	it.each(["..", ".", ""])("sends nothing for the id %j", async (id) => {
		expect(await viaClient((client) => call(client, id))).toBe("refused");
	});

	it("leaves an ordinary id as it is", async () => {
		expect(await viaClient((client) => call(client, "65f0c0ffee65f0c0ffee65f0"))).toBe(path("65f0c0ffee65f0c0ffee65f0"));
	});
});

describe("opening a model page", () => {
	it.each([
		["a slash", "mistralai/Mistral-Large-4", "mistralai/Mistral-Large-4"],
		["no slash", "mistral-large-4", "mistral-large-4"],
		["an encoded slash", "a%2Fb", "a%252Fb"],
		["a backslash", "a\\b", "a%5Cb"],
		["dot segments behind backslashes", "..\\..\\x", "..%5C..%5Cx"],
		["a query and a fragment", "a?b#c", "a%3Fb%23c"],
	])("subscribes to a model name with %s", async (_kind, model, encoded) => {
		expect(await viaModelPage(model)).toBe(`${API}/models/${encoded}/subscribe`);
	});

	it.each(["../../x", "a/../b", "./a", "..", "a//b"])("answers 404 for the model name %j", async (model) => {
		expect(await viaModelPage(model)).toBe("refused");
	});
});
