// The model-key-check service of deploy/compose.yaml runs this on every start, before web. It asks the
// provider at OPENAI_BASE_URL for its model list with OPENAI_API_KEY. When the provider refuses the key (401
// or 403), it says so and exits 1, so `docker compose up` stops within seconds with
// `service "model-key-check" didn't complete successfully` instead of waiting out web's health check. Anything
// else passes: a provider that is down or slow, or still starting inside the stack, never stops a start.
//
// The key comes from the environment and is never printed. It reaches the container from this checkout, not
// from the image, as master-key.mjs does, so a compose file ahead of its image still starts.

const TIMEOUT_MS = 5_000;

/** What to say about the key, and whether web may start. Never throws. */
export async function check(env = process.env, fetchImpl = fetch) {
	const base = (env.OPENAI_BASE_URL || "").trim().replace(/\/+$/, "");
	const key = (env.OPENAI_API_KEY || "").trim();
	// Alpha sends each person's own sign-in token there instead, so the key goes nowhere, here included. Any value
	// but "false" counts: one the app doesn't know stops the app itself, which says so.
	if (!["", "false"].includes((env.MODEL_GATEWAY_USES_SIGN_IN || "").trim().toLowerCase()))
		return { ok: true, said: "not used: MODEL_GATEWAY_USES_SIGN_IN is set" };
	if (!base || !key || key === "none") return { ok: true, said: "no OPENAI_API_KEY to check" };
	let host = base;
	try {
		host = new URL(base).host;
	} catch {
		return { ok: true, said: "OPENAI_BASE_URL is not a URL; the key was not checked" };
	}
	let status;
	try {
		const r = await fetchImpl(`${base}/models`, {
			headers: { Authorization: `Bearer ${key}` },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		status = r.status;
	} catch {
		return { ok: true, said: `${host} did not answer; the key was not checked` };
	}
	if (status === 401 || status === 403) {
		return {
			ok: false,
			said:
				`${host} refused the API key in OPENAI_API_KEY (${status}), so Alpha won't start with it. ` +
				"Put a working key in deploy/.env as OPENAI_API_KEY, then run docker compose up -d --wait again.",
		};
	}
	return { ok: true, said: `${host} answered ${status}` };
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const { ok, said } = await check();
	(ok ? console.log : console.error)(`model key: ${said}`);
	process.exit(ok ? 0 : 1);
}
