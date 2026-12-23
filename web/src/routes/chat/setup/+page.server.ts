import { error } from "@sveltejs/kit";
import { localRuntime } from "$lib/chat/server/localRuntime";
import { STARTER_MODEL } from "$lib/chat/server/localModelConnection";
import type { PageServerLoad } from "./$types";

// The desktop app's model page. It does not exist anywhere else.
export const load: PageServerLoad = async () => {
	const local = localRuntime();
	if (!local) error(404, "Not found");
	return { current: local.modelConnection(), starter: STARTER_MODEL };
};
