import { error } from "@sveltejs/kit";
import { z } from "zod";
import { json } from "$lib/chat/server/api/utils/json";
import { localRuntime } from "$lib/chat/server/localRuntime";
import { checkServiceModel, ollamaConnection, serviceBaseUrl, serviceConnection, serviceModels } from "$lib/chat/server/localModelConnection";

const body = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("builtin"), model: z.string().min(1).max(100) }),
	z.object({ kind: z.literal("ollama"), model: z.string().min(1).max(300) }),
	z.object({
		kind: z.literal("service"),
		address: z.string().max(2_000),
		key: z.string().max(4_000).optional(),
		model: z.string().min(1).max(300),
		offerAll: z.boolean(),
	}),
]);

/** Check the choice once more, save it, and restart the server on it. The window reloads by itself. */
export async function POST({ request }) {
	const local = localRuntime();
	if (!local) error(404, "Not found");
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Bad request");
	const choice = parsed.data;

	if (choice.kind === "builtin") {
		const { installed } = await local.localModels.status();
		const { model } = choice;
		if (!installed.some((one) => one.id === model)) return json({ ok: false, problem: "model" });
		return json({ ok: true, ...(await local.saveModelConnection({ kind: "builtin", baseUrl: "", model, models: [model], apiKey: null })) });
	}

	if (choice.kind === "ollama") {
		const connection = await ollamaConnection(choice.model);
		if (!connection) return json({ ok: false, problem: "unreachable" });
		return json({ ok: true, ...(await local.saveModelConnection({ ...connection, apiKey: null })) });
	}

	const base = serviceBaseUrl(choice.address);
	if (!base.ok) return json(base);
	const typed = choice.key?.trim() || undefined;
	const keepsSavedKey = !typed && local.modelConnection()?.baseUrl === base.baseUrl;
	const key = typed ?? (keepsSavedKey ? local.modelKey() : null);
	const listed = await serviceModels(base.baseUrl, key);
	if (!listed.ok) return json(listed);
	if (!listed.models.includes(choice.model)) return json({ ok: false, problem: "model" });
	const works = await checkServiceModel(listed.baseUrl, key, choice.model);
	if (!works.ok) return json(works);
	const connection = serviceConnection(listed.baseUrl, choice.model, listed.models, choice.offerAll);
	return json({ ok: true, ...(await local.saveModelConnection({ ...connection, apiKey: keepsSavedKey ? undefined : key })) });
}
