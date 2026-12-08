// The boxes deploy/setup.sh offered (deploy/features.json), each shown on or off as setup.sh recorded
// them in ALPHA_PLACEMENTS. Read-only. Gated by the unified admin login like the other panels.
import { config } from "$lib/chat/server/config";
import { isAdminPermitted } from "$lib/chat/server/adminAuth";
import { featureBoxes } from "$lib/chat/server/featureBoxes";
import { redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, cookies }) => {
	if (!(await isAdminPermitted({ cookies, locals }, { console: "view" }))) {
		redirect(303, `${base}/admin`);
	}
	// Through the config proxy, as flags.ts reads ALPHA_FLAGS: a deploy-only key that a direct
	// `$env/dynamic/private` property read compiles to a missing export, always undefined.
	const placements = ((Reflect.get(config, "ALPHA_PLACEMENTS") as string | undefined) ?? "").trim();
	return { boxes: featureBoxes(placements), recorded: placements !== "" };
};
