import { error } from "@sveltejs/kit";
import { z } from "zod";
import { json } from "$lib/chat/server/api/utils/json";
import { localRuntime } from "$lib/chat/server/localRuntime";

const body = z.discriminatedUnion("do", [
	z.object({ do: z.literal("download"), model: z.string().min(1).max(100) }),
	z.object({ do: z.literal("stop") }),
	z.object({ do: z.literal("delete"), model: z.string().min(1).max(100) }),
]);

/** What this computer can run, what is downloaded, and how a download is going. The page asks again for news. */
export async function GET() {
	const local = localRuntime();
	if (!local) error(404, "Not found");
	return json(await local.localModels.status());
}

/** Download a model, stop, or delete one. A download goes on by itself after this has answered. */
export async function POST({ request }) {
	const local = localRuntime();
	if (!local) error(404, "Not found");
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Bad request");
	const { localModels } = local;
	const asked = parsed.data;
	if (asked.do === "download") return json({ refused: await localModels.start(asked.model) });
	if (asked.do === "stop") return json(await localModels.cancel().then(() => ({})));
	return json(await localModels.remove(asked.model));
}
