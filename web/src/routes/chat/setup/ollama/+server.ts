import { error } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { localRuntime } from "$lib/chat/server/localRuntime";
import { ollamaState } from "$lib/chat/server/localModelConnection";

/** Whether Ollama runs on this computer, and its models. The page asks again until it does. */
export async function GET() {
	if (!localRuntime()) error(404, "Not found");
	return json(await ollamaState());
}
