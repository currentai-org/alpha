import { error, redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import { shareLinksEnabled } from "$lib/chat/server/shareLinksGate";
import { importedShareId } from "$lib/chat/server/openWebUiImport/oldLinks";
import type { PageServerLoad } from "./$types";

// Open WebUI's address for a share link, kept working after its install was imported into Alpha: sends
// anyone, signed in or not, on to the share link the import wrote, where the viewer (r/[shareId]) applies
// Alpha's own share rules. An id the import did not write, a link revoked since, or any link while share
// links are off is a 404 here, never a redirect.
export const load: PageServerLoad = async ({ params, setHeaders }) => {
	// Not cached, so a revoke or a rerun of the import takes effect on the next load.
	setHeaders({ "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" });
	if (!shareLinksEnabled()) error(404, "This shared chat isn't available.");
	const shareId = await importedShareId(params.shareId);
	if (!shareId) error(404, "This shared chat isn't available.");
	redirect(302, `${base}/r/${shareId}`);
};
