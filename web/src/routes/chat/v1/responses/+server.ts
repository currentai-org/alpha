// POST /v1/responses: Pi's agent loop behind the Open Responses API, for a stock client to drive.
//
// A spike, local or team-only preview: none of the chat route's guard, safety or grounding stages run
// here, so it must never be reachable on a public deployment. It 404s unless ALPHA_OPEN_RESPONSES_TOKEN
// is set, and then answers only a request carrying that token as its bearer key.
//
// Pi calls the gateway through its own OpenAI-compatible provider, with Alpha's calculate tool as the one
// tool it may run. Mapping to the spec: $lib/chat/server/openresponses/fromPiEvents.ts.

import { error, type RequestHandler } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { agentLoop, type AgentMessage } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { config } from "$lib/chat/server/config";
import { models } from "$lib/chat/server/models";
import { kitTools } from "$lib/chat/server/loop/kitTools";
import { CALCULATE_COUNTS_DEFINITIONS, runCalculate } from "$lib/chat/server/endpoints/openai/calculateTool";
import type { NativeToolKit } from "$lib/chat/server/endpoints/types";
import { finalResponse, openResponsesEvents, toPiMessages } from "$lib/chat/server/openresponses/fromPiEvents";

const calculateKit: NativeToolKit = {
	label: "calculate",
	definitions: CALCULATE_COUNTS_DEFINITIONS,
	async run(call) {
		const calculation = runCalculate(call);
		return { content: JSON.stringify(calculation), calculation };
	},
};

function token(): string {
	return String(Reflect.get(config, "ALPHA_OPEN_RESPONSES_TOKEN") ?? "").trim();
}

export const POST: RequestHandler = async ({ request }) => {
	const want = token();
	if (!want) error(404, "Not found");
	if (request.headers.get("authorization") !== `Bearer ${want}`) error(401, "A bearer key is required.");

	const body = (await request.json().catch(() => null)) as {
		model?: string;
		input?: unknown;
		instructions?: string | null;
		stream?: boolean;
	} | null;
	if (!body || body.input === undefined) error(400, "`input` is required.");

	const chosen = models.find((m) => m.id === body.model || m.name === body.model) ?? models[0];
	if (!chosen) error(503, "No model is configured.");
	const modelId = chosen.id;
	const shell = {
		id: `resp_${crypto.randomUUID().replaceAll("-", "")}`,
		model: body.model || modelId,
		instructions: body.instructions ?? null,
		createdAt: Math.floor(Date.now() / 1000),
	};
	const messages = toPiMessages(body.input, shell.instructions);
	const prompt = messages.pop();
	if (!prompt) error(400, "`input` holds no message.");

	const abort = new AbortController();
	const piEvents = agentLoop(
		[prompt as AgentMessage],
		{ messages, tools: kitTools(calculateKit) },
		{
			model: {
				id: modelId,
				name: modelId,
				api: "openai-completions",
				provider: "alpha",
				baseUrl: config.OPENAI_BASE_URL,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				reasoning: false,
				contextWindow: 128_000,
				maxTokens: 4_096,
				// Pi sends `store: false` by default; Mistral's API refuses an unknown field with a 422.
				compat: { supportsStore: false },
			} as never,
			apiKey: config.OPENAI_API_KEY || undefined,
			convertToLlm: (m) => m as never,
			toolExecution: "parallel",
		},
		AbortSignal.any([request.signal, abort.signal]),
		streamSimple as never
	);
	const events = openResponsesEvents(piEvents, shell);

	if (!body.stream) return json(await finalResponse(events));

	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			try {
				for await (const e of events) controller.enqueue(encoder.encode(`event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`));
				controller.enqueue(encoder.encode("data: [DONE]\n\n"));
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ type: "error", error: { message } })}\n\n`));
			} finally {
				controller.close();
			}
		},
		cancel() {
			abort.abort();
		},
	});
	return new Response(stream, {
		headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
	});
};
