import { error } from "@sveltejs/kit";
import { z } from "zod";
import { json } from "$lib/chat/server/api/utils/json";
import { localRuntime } from "$lib/chat/server/localRuntime";
import { serviceBaseUrl, serviceModels } from "$lib/chat/server/localModelConnection";

const body = z.object({ address: z.string().max(2_000), key: z.string().max(4_000).optional() });

/** The models a service offers with this key. Nothing is saved. */
export async function POST({ request }) {
	const local = localRuntime();
	if (!local) error(404, "Not found");
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Bad request");
	const typed = parsed.data.key?.trim();
	const base = serviceBaseUrl(parsed.data.address);
	// The saved key goes only to the address it was saved for, never to a new one typed over it.
	const savedFor = local.modelConnection()?.baseUrl;
	const sameAddress = base.ok && savedFor !== undefined && [base.baseUrl, `${base.baseUrl}/v1`].includes(savedFor);
	const key = typed || (sameAddress ? local.modelKey() : null);
	return json(await serviceModels(sameAddress ? savedFor : parsed.data.address, key));
}
