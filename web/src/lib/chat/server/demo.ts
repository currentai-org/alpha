// The no-data demo (ALPHA_DEMO, web/config/env-manifest.mjs): a deployment that shows what running
// Alpha feels like and keeps nothing a visitor leaves behind. Sign-in is not offered, so no account
// exists; every chat is a temporary chat (temporaryChat.ts), deleted when its tab leaves it and swept
// within the hour if the tab never did; and a banner points to running your own.
// A leaf module, so oidcConfig.ts, temporaryChat.ts and the conversation route can all read it.
import { config } from "$lib/chat/server/config";

/** True when ALPHA_DEMO is "true" (case and surrounding space ignored). */
export function demoMode(): boolean {
	return String(Reflect.get(config, "ALPHA_DEMO") ?? "").trim().toLowerCase() === "true";
}
