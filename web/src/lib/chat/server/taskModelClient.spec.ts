import { describe, it, expect, vi, beforeEach } from "vitest";

// The forced side call on TASK_MODEL's lane (violenceRecheck, groundcheck). The request must name the
// model the way its host does: the endpoint's `modelId`, which side-call registration sets to the
// router's wire id. Sending the TASK_MODEL id as written draws a 400 from a router that names the model
// differently, and the violence re-check then fails closed.
const sent: Record<string, unknown>[] = [];
const keys: string[] = [];
let modelId = "mistral-small-2603";
let endpoint: { baseURL: string; apiKeyEnv?: string; modelId?: string };

const config: Record<string, string | undefined> = { TASK_LANE_KEY: "k" };

vi.mock("$lib/chat/server/config", () => ({ config }));
vi.mock("$lib/chat/server/models", () => ({
	get models() {
		return [{ id: modelId, endpoints: [endpoint] }];
	},
	get taskModel() {
		return { id: modelId };
	},
}));
vi.mock("$lib/chat/server/openaiClient", () => ({
	createOpenAIClient: async ({ apiKey }: { apiKey: string }) => ({
		chat: {
			completions: {
				create: async (body: Record<string, unknown>) => {
					sent.push(body);
					keys.push(apiKey);
					return { choices: [{ message: { tool_calls: [{ function: { name: "t", arguments: "{}" } }] } }] };
				},
			},
		},
	}),
}));

const { forcedTaskModelToolCall } = await import("./taskModelClient");

const call = (over: { selfHostLane?: boolean } = {}) =>
	forcedTaskModelToolCall({
		system: "s",
		user: "u",
		tool: { type: "function", function: { name: "t", parameters: { type: "object" } } },
		maxTokens: 8,
		timeoutMs: 1_000,
		signal: new AbortController().signal,
		...over,
	});

describe("forcedTaskModelToolCall", () => {
	beforeEach(() => {
		sent.length = 0;
		keys.length = 0;
		modelId = "mistral-small-2603";
		config.LOCAL_MODEL_ALIAS = undefined;
		config.OPENAI_API_KEY = "gateway-key";
		config.TASK_MODEL = "mistral-small-2603";
	});

	it("sends the endpoint's wire id, not the TASK_MODEL id, when the host names the model differently", async () => {
		endpoint = { baseURL: "https://router.example/v1", apiKeyEnv: "TASK_LANE_KEY", modelId: "mistralai/mistral-small-2603" };
		await call();
		expect(sent[0]?.model).toBe("mistralai/mistral-small-2603");
	});

	it("sends the TASK_MODEL id when the endpoint carries no wire id of its own", async () => {
		endpoint = { baseURL: "https://api.mistral.ai/v1", apiKeyEnv: "TASK_LANE_KEY" };
		await call();
		expect(sent[0]?.model).toBe("mistral-small-2603");
	});

	it("with TASK_MODEL unset, calls the first registered model for a caller that asks for it, and nothing for one that doesn't", async () => {
		endpoint = { baseURL: "http://localai:8080/v1", apiKeyEnv: "TASK_LANE_KEY" };
		config.TASK_MODEL = undefined;
		expect(await call()).toBeNull();
		expect(sent).toHaveLength(0);
		expect(await call({ selfHostLane: true })).not.toBeNull();
		expect(sent[0]?.model).toBe("mistral-small-2603");
	});

	it("on an endpoint that names no key, as OPENAI_BASE_URL's models are, calls only for a caller that asks for a self-host's lane", async () => {
		endpoint = { baseURL: "http://localai:8080/v1" };
		expect(await call()).toBeNull();
		expect(sent).toHaveLength(0);
		expect(await call({ selfHostLane: true })).not.toBeNull();
		expect(keys).toEqual(["gateway-key"]);
	});

	it("on the model the bundled llama.cpp serves, a self-host's lane makes no call, and the same model on another server does", async () => {
		endpoint = { baseURL: "http://llama:8080/v1" };
		modelId = "qwen2.5-1.5b-instruct";
		config.TASK_MODEL = undefined;
		config.LOCAL_MODEL_ALIAS = modelId;
		expect(await call({ selfHostLane: true })).toBeNull();
		expect(sent).toHaveLength(0);
		config.LOCAL_MODEL_ALIAS = undefined;
		expect(await call({ selfHostLane: true })).not.toBeNull();
	});

	it("an endpoint whose own key is blank gets no call, whoever asks", async () => {
		endpoint = { baseURL: "https://api.mistral.ai/v1", apiKeyEnv: "UNSET_KEY" };
		expect(await call({ selfHostLane: true })).toBeNull();
		expect(sent).toHaveLength(0);
	});
});
