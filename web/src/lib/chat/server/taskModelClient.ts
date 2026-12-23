import { APP_USER_AGENT } from "$lib/chat/constants/app";
import type OpenAI from "openai";
import { config } from "$lib/chat/server/config";
import { configKey, endpointApiKey } from "$lib/chat/server/endpointKey";
import { createChatCompletion } from "$lib/chat/server/chatRequest";
import { gatewayUsesSignIn } from "$lib/chat/server/gatewaySignIn";
import { ignoresNamedToolChoice } from "$lib/chat/server/harnessProfiles";

/**
 * A client on TASK_MODEL's own registered lane, with the model id to send. null when TASK_MODEL is
 * unset, or names no registered model with a usable endpoint whose own key is set. With
 * `selfHostLane`, an unset TASK_MODEL means the first registered model, as it does for titles
 * (resolveTaskModel in models.ts), and an endpoint that names no key of its own, as OPENAI_BASE_URL's
 * models do (modelsCatalog.ts), gets the key endpointOai would send it. That lane is null on the bundled
 * llama.cpp's model, whose server ignores the forced tool choice (harnessProfiles.ts).
 *
 * The forced-tool side call that must run on that lane (violenceRecheck) opens its client here
 * rather than re-deriving the lane.
 */
async function taskModelClient(
	timeoutMs: number,
	selfHostLane: boolean
): Promise<{ client: OpenAI; modelId: string; baseURL: string } | null> {
	const wanted = ((Reflect.get(config, "TASK_MODEL") as string | undefined) ?? "").trim();
	if (!wanted && !selfHostLane) return null;
	// Imported here, not at the top: models.ts reads its whole config at import, and specs of the
	// callers that never reach this path should not pay for it.
	const { requestModels, requestTaskModel } = await import("$lib/chat/server/requestModels");
	const models = requestModels();
	// A person whose own list has no TASK_MODEL gets the model their other side calls use.
	const modelId = (gatewayUsesSignIn() ? undefined : wanted) || requestTaskModel()?.id;
	if (selfHostLane && ignoresNamedToolChoice(modelId)) return null;
	const ep = models.find((m) => m.id === modelId)?.endpoints?.[0] as
		| { baseURL?: string; apiKeyEnv?: string; modelId?: string }
		| undefined;
	const apiKey =
		endpointApiKey(ep) ??
		(selfHostLane && ep && !ep.apiKeyEnv ? (configKey("OPENAI_API_KEY") ?? configKey("HF_TOKEN") ?? "sk-") : undefined);
	if (!modelId || !ep?.baseURL || !apiKey) return null;
	const { createOpenAIClient } = await import("$lib/chat/server/openaiClient");
	const client: OpenAI = await createOpenAIClient({
		baseURL: ep.baseURL,
		apiKey,
		timeout: timeoutMs,
		defaultHeaders: { "User-Agent": APP_USER_AGENT },
	});
	// The endpoint's `modelId` is the id its host knows the model by: a router can name
	// mistral-small-2603 `mistralai/mistral-small-2603` and answer 400 to ours.
	return { client, modelId: ep.modelId || modelId, baseURL: ep.baseURL };
}

/**
 * One forced call of `tool` on TASK_MODEL's lane: a system message, a user message, temperature 0.
 * Returns the first tool call for the caller to parse, or null when TASK_MODEL is unset (unless
 * `selfHostLane`) or unregistered. Throws on a transport failure.
 */
export async function forcedTaskModelToolCall(opts: {
	system: string;
	user: string;
	tool: OpenAI.Chat.Completions.ChatCompletionFunctionTool;
	maxTokens: number;
	timeoutMs: number;
	signal: AbortSignal;
	/** Also call on a self-host's ordinary lane: see taskModelClient. */
	selfHostLane?: boolean;
}): Promise<unknown> {
	const lane = await taskModelClient(opts.timeoutMs, opts.selfHostLane ?? false);
	if (!lane) return null;
	const res = await createChatCompletion(
		lane.client,
		{
			model: lane.modelId,
			messages: [
				{ role: "system", content: opts.system },
				{ role: "user", content: opts.user },
			],
			tools: [opts.tool],
			tool_choice: { type: "function", function: { name: opts.tool.function.name } },
			temperature: 0,
			max_tokens: opts.maxTokens,
		},
		{ baseURL: lane.baseURL },
		{ signal: opts.signal, timeout: opts.timeoutMs }
	);
	return res.choices?.[0]?.message?.tool_calls?.[0] ?? null;
}
