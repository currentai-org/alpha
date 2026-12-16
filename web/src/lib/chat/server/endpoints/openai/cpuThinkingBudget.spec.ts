import { describe, it, expect, vi, afterEach } from "vitest";

// A self-hoster's reasoning model on a CPU, served by vLLM on their own server and named in
// LOCAL_MODEL_ALIAS: the answer request caps its reasoning, so the answer starts inside the turn's
// generation watchdog. Without the cap, the stubbed model below reasons first and only then answers.
const OWN_SERVER = "http://172.17.0.1:80/v1";
const settings: Record<string, string> = { OPENAI_BASE_URL: OWN_SERVER };

vi.mock("$lib/chat/server/config", () => {
	const target = { get: (k: string) => settings[k] ?? "" };
	const config = new Proxy(target, {
		get: (t, prop) => (prop in t ? Reflect.get(t, prop) : typeof prop === "string" ? (settings[prop] ?? "") : undefined),
	});
	return { config, ready: Promise.resolve() };
});
vi.mock("$lib/chat/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
}));
vi.mock("$lib/chat/server/flags", () => ({
	flagEnabledOr: (_key: string, fallback: () => boolean) => fallback(),
	ensureFlagsPolled: async () => {},
	flagsDebugState: () => ({ polledOk: true, lastRefreshAt: 0, size: 1 }),
}));

const { endpointOai } = await import("./endpointOai");

/** A reasoning-first model: reasoning deltas, then the answer. */
function reasoningFirst(): string {
	const chunk = (delta: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	return (
		chunk({ role: "assistant", reasoning_content: "Let me think about the question." }, null) +
		chunk({ reasoning_content: " The answer is short." }, null) +
		chunk({ content: "Paris." }, null) +
		chunk({}, "stop") +
		"data: [DONE]\n\n"
	);
}

async function answerRequest(modelId: string): Promise<Record<string, unknown>> {
	const bodies: Record<string, unknown>[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_input: unknown, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body ?? "{}")));
			return new Response(reasoningFirst(), { status: 200, headers: { "content-type": "text/event-stream" } });
		})
	);
	const endpoint = await endpointOai({
		type: "openai",
		baseURL: OWN_SERVER,
		apiKey: "own-key",
		model: { id: modelId, name: modelId, parameters: {} },
	});
	const stream = await endpoint({
		messages: [{ from: "user", content: "What is the capital of France?" }],
		servesUserAnswer: true,
	} as Parameters<typeof endpoint>[0]);
	for await (const _ of stream) void _;
	return bodies[0];
}

afterEach(() => {
	vi.unstubAllGlobals();
	delete settings.LOCAL_MODEL_ALIAS;
});

describe("a reasoning model on a self-host's CPU answers inside the generation watchdog", () => {
	it("caps the answer request's reasoning for the model LOCAL_MODEL_ALIAS names", async () => {
		settings.LOCAL_MODEL_ALIAS = "minicpm5-1b";
		const budget = (await answerRequest("minicpm5-1b")).thinking_token_budget;
		expect(typeof budget).toBe("number");
		expect(budget).toBeGreaterThan(0);
	});

	it("sends the same cap in llama.cpp's own field, which its server reads instead of vLLM's", async () => {
		settings.LOCAL_MODEL_ALIAS = "qwen3-4b-thinking";
		const body = await answerRequest("qwen3-4b-thinking");
		expect(body.reasoning_budget_tokens).toBeGreaterThan(0);
		expect(body.reasoning_budget_tokens).toBe(body.thinking_token_budget);
	});

	it("sends no cap for a model the operator did not name as their CPU model", async () => {
		const body = await answerRequest("minicpm5-1b");
		expect(body.thinking_token_budget).toBeUndefined();
		expect(body.reasoning_budget_tokens).toBeUndefined();
	});

	it("sends no cap to a hosted model", async () => {
		settings.LOCAL_MODEL_ALIAS = "minicpm5-1b";
		const body = await answerRequest("mistral-large-2610");
		expect(body.thinking_token_budget).toBeUndefined();
		expect(body.reasoning_budget_tokens).toBeUndefined();
	});
});
