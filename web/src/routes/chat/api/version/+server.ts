import type { RequestHandler } from "@sveltejs/kit";
import { PUBLIC_COMMIT_SHA } from "$env/static/public";
import { json } from "$lib/chat/server/api/utils/json";
import { selfHostEdition } from "$lib/chat/server/edition";

// Which build is serving, so a self-hoster's `curl` and the deploy smoke can tell without access to the host's
// API. All three come from the build, never from the request: `version` is web/package.json's, inlined by
// vite.config.ts; `commit` is the commit sveltekit.config.js resolved at build time (GIT_SHA, Vercel's commit
// sha, or `git rev-parse HEAD`), or "unknown"; `edition` is "selfhost" or "hosted", never the raw setting.
// Public and the same for every visitor, so nothing else is said here.
export const GET: RequestHandler = () =>
	json(
		{
			version: __APP_VERSION__,
			commit: PUBLIC_COMMIT_SHA || "unknown",
			edition: selfHostEdition() ? "selfhost" : "hosted",
		},
		{ headers: { "Cache-Control": "no-store" } }
	);
