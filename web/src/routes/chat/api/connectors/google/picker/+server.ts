import { error, type RequestHandler } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import { logger } from "$lib/chat/server/logger";
import { googleConnectApp, googleConnectorEnabled, googlePickerApp } from "$lib/chat/server/connectors/google";
import { googlePickerPage } from "$lib/chat/server/connectors/googlePickerPage";
import { getUserGoogleConnection } from "$lib/chat/server/db/userGoogleConnections";

const CONNECTORS = `${base}/settings/connectors`;

// Settings → Connectors' Choose Drive files lands here: the Google Picker, for a person who has
// connected Google. The page asks Google for its own drive.file token, so nothing this server holds for
// the person leaves it.
export const GET: RequestHandler = async ({ locals }) => {
	if (!googleConnectorEnabled()) error(404, "Not found");
	const accountId = locals.user?._id?.toString();
	if (!accountId) error(401, "Sign in to choose Drive files.");
	const app = googleConnectApp();
	const picker = googlePickerApp();
	if (!app || !picker) {
		logger.error("[google-connector] Choose Drive files needs GOOGLE_PICKER_API_KEY and a Google client id with its project number");
		error(503, "Choosing Drive files isn't set up on this server.");
	}
	const row = await getUserGoogleConnection(accountId);
	if (!row) error(409, "Connect Google first, then choose Drive files.");
	return googlePickerPage({ ...picker, clientId: app.clientId, loginHint: row.email, returnTo: CONNECTORS });
};
