// The boxes deploy/setup.sh offered (deploy/features.json), each shown on or off as setup.sh recorded
// them in ALPHA_PLACEMENTS. Read-only. Gated by the unified admin login like the other panels.
import { env } from "$env/dynamic/private";
import { isAdminPermitted } from "$lib/chat/server/adminAuth";
import { featureBoxes } from "$lib/chat/server/featureBoxes";
import { redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, cookies }) => {
	if (!(await isAdminPermitted({ cookies, locals }, { console: "view" }))) {
		redirect(303, `${base}/admin`);
	}
	return { boxes: featureBoxes(env.ALPHA_PLACEMENTS), recorded: Boolean(env.ALPHA_PLACEMENTS?.trim()) };
};
