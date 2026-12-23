// The environment the server runs with. Built from nothing rather than from the person's own environment:
// a DATABASE_URL, an OPENAI_API_KEY or a DEPLOY_ENV set for other work must not reach Alpha.
import { hkdfSync } from "node:crypto";

/** What the operating system needs a program to have: lookups, temporary files, proxies, certificates. */
const FROM_SYSTEM =
	/^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_\w+|TZ|HTTPS?_PROXY|NO_PROXY|NODE_USE_ENV_PROXY|NODE_USE_SYSTEM_CA|NODE_EXTRA_CA_CERTS|UV_THREADPOOL_SIZE)$/i;

/** Nothing listens here, so the model list fails at once until a model is chosen. */
const NO_MODEL = "http://127.0.0.1:9/v1";

/** Features that need other people, or a server others can reach. */
const FLAGS_OFF = ["accounts", "workspace-org-creation", "share-links", "human-eval", "local-inference", "attachment-allowance"];

/**
 * Plugins' own UIs above the message box (MCP Apps). Off until Alpha's server has them: they are on the branch
 * `alpha-mcp-ui-pills`. True turns on the flag, gives the server the address the UIs are framed from, and has
 * gate.mjs answer that address's one page. Before the server has that page, its answer there would be an
 * ordinary page of Alpha's, given to whoever asks.
 */
export const PLUGIN_UIS = false;

export function serverEnvironment({ system, origin, sandboxOrigin, pluginUis = PLUGIN_UIS, filesDir, installSecret, model, modelKey }) {
	const inherited = Object.fromEntries(Object.entries(system).filter(([name]) => FROM_SYSTEM.test(name)));
	const derived = (use) => Buffer.from(hkdfSync("sha256", installSecret, "", `alpha-desktop:${use}`, 32)).toString("hex");
	return {
		...inherited,
		NODE_ENV: "production",
		ALPHA_EDITION: "selfhost",
		AUTOMATIC_LOGIN: "false",
		PUBLIC_ORIGIN: origin,
		ORIGIN: origin,
		ALLOW_INSECURE_COOKIES: "true",
		// The boot check wants an address. Connections come from the launcher and never read it.
		DATABASE_URL: "postgres://postgres@in-process/postgres",
		BETTER_AUTH_SECRET: derived("sessions"),
		CONTRIBUTION_IP_PEPPER: derived("addresses"),
		CUSTODIAL_STORAGE_BACKEND: "local",
		CUSTODIAL_LOCAL_DIR: filesDir,
		ALPHA_FLAGS: [...FLAGS_OFF.map((flag) => `-${flag}`), ...(pluginUis ? ["+mcp-app-pills"] : [])].join(","),
		...(pluginUis ? { MCP_APPS_SANDBOX_ORIGIN: sandboxOrigin } : {}),
		RATE_LIMIT: "0",
		MODELS_BOOT_SNAPSHOT: "off",
		GENERATION_TIMEOUT_MS: "150000",
		SILENCE_TIMEOUT_MS: "150000",
		// The largest attachment Alpha takes (web/src/lib/chat/constants/uploadLimits.ts), as in web/Dockerfile.
		BODY_SIZE_LIMIT: "4500000",
		// Who the model is told runs this app.
		BRAND_ORGANISATION_NAME: "the person using it",
		PUBLIC_APP_DESCRIPTION: "An open AI chat on your own computer",
		OPENAI_BASE_URL: model?.baseUrl ?? NO_MODEL,
		OPENAI_API_KEY: (model && modelKey) || "none",
		MODEL_ALLOWLIST: model?.models.join(",") ?? "*",
		...(model?.taskModel ? { TASK_MODEL: model.taskModel } : {}),
		// A model on this computer gets the short prompt and patience written for CPUs (harnessProfiles.ts).
		...(model?.kind === "ollama" || model?.kind === "builtin" ? { LOCAL_MODEL_ALIAS: model.model } : {}),
	};
}
