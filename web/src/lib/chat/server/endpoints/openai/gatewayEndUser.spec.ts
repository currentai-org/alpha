import { describe, it, expect, vi, afterEach } from "vitest";

// The answer call's body as the gateway receives it, with MODEL_GATEWAY_SENDS_USER on and off.
const GATEWAY = "http://otari:8000/api/v1";
const settings: Record<string, string> = { OPENAI_BASE_URL: GATEWAY, MODEL_GATEWAY_SENDS_USER: "true" };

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

function sse(): string {
	const chunk = (delta: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	return chunk({ role: "assistant", content: "hi" }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
}

async function sentBody(locals: unknown): Promise<Record<string, unknown>> {
	const bodies: Record<string, unknown>[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_input: unknown, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body ?? "{}")));
			return new Response(sse(), { status: 200, headers: { "content-type": "text/event-stream" } });
		})
	);
	const endpoint = await endpointOai({
		type: "openai",
		baseURL: GATEWAY,
		apiKey: "tk-test",
		model: { id: "mistral-large-2610", name: "mistral-large-2610", parameters: {} },
	});
	const stream = await endpoint({
		messages: [{ from: "user", content: "hello" }],
		locals,
		servesUserAnswer: true,
	} as Parameters<typeof endpoint>[0]);
	for await (const _ of stream) void _;
	return bodies[0];
}

afterEach(() => {
	vi.unstubAllGlobals();
	settings.MODEL_GATEWAY_SENDS_USER = "true";
});

describe("the answer call names its guest to the operator's gateway", () => {
	it("sends the guest's session id as user", async () => {
		expect((await sentBody({ sessionId: "s-hash" })).user).toBe("s-hash");
	});
	it("sends no user with the setting off", async () => {
		settings.MODEL_GATEWAY_SENDS_USER = "";
		expect((await sentBody({ sessionId: "s-hash" })).user).toBeUndefined();
	});
});
