import { appManifest } from "$lib/chat/appManifest";
import { chatHome, staticAssetPath } from "$lib/chat/paths";
import { config } from "$lib/chat/server/config";
import { serverBrand } from "$lib/chat/server/serverBrand";

// Served before sign-in and before the model registry (hooks/handle.ts): a browser fetches the
// manifest without cookies, and it names nothing the sign-in page doesn't.
export const GET = () =>
	new Response(
		JSON.stringify(appManifest(serverBrand(), chatHome, staticAssetPath(config.PUBLIC_APP_ASSETS || "chatui"))),
		{ headers: { "content-type": "application/manifest+json", "cache-control": "public, max-age=3600" } }
	);
