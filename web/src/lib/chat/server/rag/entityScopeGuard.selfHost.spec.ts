// A self-host that leaves MODEL_ALLOWLIST unset must still get a model registry, so the entity-scope
// guard's classifier actually runs. When the registry failed to build there, every classifier call
// failed and the guard kept every hit (its fail-open direction), so passages about a different entity
// grounded answers. This boots the real registry against a stubbed OpenAI-compatible endpoint that
// lists only its own model, then runs the real guard: the classifier call must reach that endpoint,
// and the hit it judges to be about another entity must be dropped.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BASE = "https://llm.selfhost.test/v1";
const LOCAL_MODEL = "local-org/local-chat-model";

const H = vi.hoisted(() => ({ cfg: {} as Record<string, string> }));

// "" for unset keys, like the real config proxy.
vi.mock("$lib/chat/server/config", () => {
	const config = new Proxy(H.cfg, {
		get: (target, prop) => (prop in target ? Reflect.get(target, prop) : ""),
	});
	return { config, ready: Promise.resolve() };
});

// Skip models.ts's module-eval boot so the spec drives bootModels() itself.
vi.mock("$app/env", () => ({ building: true, dev: false, browser: false, version: "test" }));

// No committed snapshot, so the boot reads the stubbed endpoint's /models.
vi.mock("$lib/chat/server/data/models-snapshot.json", () => ({
	default: { fetchedAt: "", baseURL: "", entries: [] },
}));

vi.mock("$lib/chat/server/logger", () => {
	const noop = () => {};
	const logger: Record<string, unknown> = {
		info: noop,
		warn: noop,
		error: noop,
		debug: noop,
		trace: noop,
		fatal: noop,
		silent: noop,
	};
	logger.child = () => logger;
	return { logger };
});

const json = (body: unknown) =>
	new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const sse = (text: string, model: string) => {
	const chunk = (delta: Record<string, unknown>, finish: string | null) =>
		`data: ${JSON.stringify({
			id: "c1",
			object: "chat.completion.chunk",
			created: 0,
			model,
			choices: [{ index: 0, delta, finish_reason: finish }],
		})}\n\n`;
	const body = chunk({ role: "assistant", content: text }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
};

// The classifier answers "no" for the passage about another company and "yes" otherwise.
const classifierCalls: string[] = [];
const endpoint = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = String(input instanceof Request ? input.url : input);
	if (url.endsWith("/models")) return json({ object: "list", data: [{ id: LOCAL_MODEL }] });
	if (url.endsWith("/chat/completions")) {
		const body = JSON.parse(String(init?.body ?? "{}")) as {
			model: string;
			stream?: boolean;
			messages: { content: unknown }[];
		};
		classifierCalls.push(body.model);
		const prompt = JSON.stringify(body.messages);
		const verdict = prompt.includes("Other Corp") ? "no" : "yes";
		if (body.stream) return sse(verdict, body.model);
		return json({
			id: "c1",
			object: "chat.completion",
			created: 0,
			model: body.model,
			choices: [{ index: 0, message: { role: "assistant", content: verdict }, finish_reason: "stop" }],
		});
	}
	return new Response("not found", { status: 404 });
});

beforeEach(() => {
	vi.resetModules();
	for (const k of Object.keys(H.cfg)) delete H.cfg[k];
	// A self-host as an operator leaves it: an endpoint, a key, the edition, and no MODEL_ALLOWLIST,
	// TASK_MODEL or models file.
	Object.assign(H.cfg, { OPENAI_BASE_URL: BASE, OPENAI_API_KEY: "none", ALPHA_EDITION: "selfhost" });
	classifierCalls.length = 0;
	endpoint.mockClear();
	vi.stubGlobal("fetch", endpoint);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("entity-scope guard on a self-host with MODEL_ALLOWLIST unset", () => {
	it("boots a registry from the endpoint's own models, runs the classifier, and drops the wrong-entity hit", async () => {
		const models = await import("$lib/chat/server/models");
		// A boot failure is logged and the server keeps serving, as in production, so the guard below runs
		// either way and the assertions read what it did with the hits.
		await models.bootModels().catch(() => {});

		const { filterByEntityScope } = await import("./entityScopeGuard");
		const onTopic = { title: "Example Co annual report", snippet: "Example Co is run by its board." };
		const wrongEntity = { title: "Other Corp safety policy", snippet: "Other Corp publishes a safety framework." };
		const kept = await filterByEntityScope("Who runs Example Co?", [onTopic, wrongEntity], undefined);

		expect(classifierCalls.length).toBeGreaterThan(0);
		expect(new Set(classifierCalls)).toEqual(new Set([LOCAL_MODEL]));
		expect(kept).toEqual([onTopic]);
		expect(models.models.map((m) => m.id)).toContain(LOCAL_MODEL);
	});
});
