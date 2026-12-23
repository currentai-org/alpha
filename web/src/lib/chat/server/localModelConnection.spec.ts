import { afterEach, describe, expect, it, vi } from "vitest";
import { checkServiceModel, ollamaConnection, ollamaState, serviceBaseUrl, serviceConnection, serviceModels } from "./localModelConnection";

type Answer = { status?: number; body?: unknown } | Error;
/** Answer fetches from a table of address → answer; any other address refuses the connection. */
function network(answers: Record<string, Answer>) {
	const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
		const answer = answers[url] ?? new TypeError("connection refused");
		if (answer instanceof Error) throw answer;
		return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200 });
	});
	vi.stubGlobal("fetch", fetch);
	return fetch;
}
afterEach(() => vi.unstubAllGlobals());

const list = (...ids: string[]) => ({ body: { data: ids.map((id) => ({ id })) } });

describe("the address of a model service", () => {
	it.each([
		["https://api.example/v1/", "https://api.example/v1"],
		["  api.example/v1 ", "https://api.example/v1"],
		["https://api.example/v1/chat/completions", "https://api.example/v1"],
		["http://127.0.0.1:1234/v1", "http://127.0.0.1:1234/v1"],
		["http://192.168.1.20:8000", "http://192.168.1.20:8000"],
	])("takes %s", (typed, baseUrl) => {
		expect(serviceBaseUrl(typed)).toEqual({ ok: true, baseUrl });
	});

	it("never sends a key unencrypted over the internet", () => {
		expect(serviceBaseUrl("http://api.example/v1")).toEqual({ ok: false, problem: "insecure" });
	});

	it.each(["", "not an address", "file:///etc/passwd", "ftp://example.org", "https://name:word@example.org"])("refuses %j", (typed) => {
		expect(serviceBaseUrl(typed)).toEqual({ ok: false, problem: "address" });
	});
});

describe("what a service offers", () => {
	it("lists chat models only", async () => {
		network({ "https://api.example/v1/models": list("big-chat", "text-embedding-3", "whisper-1") });
		expect(await serviceModels("https://api.example/v1", "key")).toMatchObject({ ok: true, models: ["big-chat"] });
	});

	it("finds /v1 when the address leaves it out", async () => {
		network({ "http://127.0.0.1:1234/models": { status: 404 }, "http://127.0.0.1:1234/v1/models": list("m") });
		expect(await serviceModels("http://127.0.0.1:1234", null)).toEqual({ ok: true, baseUrl: "http://127.0.0.1:1234/v1", models: ["m"] });
	});

	it("tells a refused key from a service that does not answer", async () => {
		network({ "https://api.example/v1/models": { status: 401 } });
		expect(await serviceModels("https://api.example/v1", "bad")).toEqual({ ok: false, problem: "key" });
		expect(await serviceModels("https://gone.example/v1", "key")).toEqual({ ok: false, problem: "unreachable" });
	});

	it("does not carry the key along a redirect to another address", async () => {
		const fetch = network({ "https://api.example/v1/models": list("m") });
		await serviceModels("https://api.example/v1", "key");
		expect(fetch.mock.calls[0][1]?.redirect).toBe("error");
	});

	it("tries the key on a real message, since some services list models to anyone", async () => {
		network({ "https://api.example/v1/chat/completions": { status: 401 } });
		expect(await checkServiceModel("https://api.example/v1", "bad", "m")).toEqual({ ok: false, problem: "key" });
	});
});

describe("the models a new chat gets", () => {
	it("offers the chosen one alone unless the person asks for all", () => {
		expect(serviceConnection("https://api.example/v1", "b", ["a", "b"], false).models).toEqual(["b"]);
		expect(serviceConnection("https://api.example/v1", "b", ["a", "b"], true).models).toEqual(["b", "a"]);
	});
});

describe("Ollama on this computer", () => {
	const tags = "http://127.0.0.1:11434/api/tags";

	it("leaves out models that answer from Ollama's own servers", async () => {
		network({ [tags]: { body: { models: [{ name: "qwen2.5:1.5b" }, { name: "big:cloud" }, { name: "x", remote_host: "https://ollama.com" }] } } });
		expect(await ollamaState()).toEqual({ running: true, models: ["qwen2.5:1.5b"] });
	});

	it("is not running when nothing answers, and a model it lacks is not saved", async () => {
		network({});
		expect(await ollamaState()).toEqual({ running: false });
		network({ [tags]: { body: { models: [{ name: "a" }] } } });
		expect(await ollamaConnection("b")).toBeNull();
		expect(await ollamaConnection("a")).toMatchObject({ kind: "ollama", model: "a" });
	});
});
