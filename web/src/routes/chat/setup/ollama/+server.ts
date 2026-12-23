import { error } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { localRuntime } from "$lib/chat/server/localRuntime";
import { ollamaState, pullStarterModel } from "$lib/chat/server/localModelConnection";

/** Whether Ollama runs on this computer, and its models. The page asks again until it does. */
export async function GET() {
	if (!localRuntime()) error(404, "Not found");
	return json(await ollamaState());
}

/** Download the starter model, streaming Ollama's progress. Leaving the page stops the download. */
export async function POST({ request }) {
	if (!localRuntime()) error(404, "Not found");
	const pull = await pullStarterModel(request.signal).catch(() => null);
	if (!pull?.ok || !pull.body) error(502, "Ollama did not start the download");
	return new Response(pull.body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}
