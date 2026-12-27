// How the code reviewer signs in to Claude. A run that has the federation rule's id trades its own GitHub identity
// token for a Claude token that lasts minutes, so no key is stored. A key, where one is still set, is used when
// there is no rule or the trade is refused.

const ISSUED_FOR = "https://api.anthropic.com";
// A Claude token lasts at least 10 minutes here (the rule's lifetime), and one request at most 5.
const RENEW_MS = 4 * 60_000;

async function answer(res, what) {
	const text = await res.text();
	if (!res.ok) throw Object.assign(new Error(`${what} ${res.status}: ${text.slice(0, 300)}`), { status: res.status });
	return JSON.parse(text);
}

/**
 * A function resolving to the headers that authorize one request, safe to call before every request.
 * GitHub's identity token can be traded once only, so each trade asks for a new one.
 * @param {{env: Record<string, string | undefined>, fetchImpl?: typeof fetch, log?: (line: string) => void,
 *          now?: () => number}} opts
 */
export function claudeSignIn({ env, fetchImpl = fetch, log = () => {}, now = Date.now }) {
	const key = env.REVIEW_ANTHROPIC_API_KEY && { "x-api-key": env.REVIEW_ANTHROPIC_API_KEY };
	const { REVIEW_FEDERATION_RULE_ID: rule, REVIEW_FEDERATION_ORGANIZATION_ID: organization } = env;
	const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer } = env;
	if (!(rule && organization && url && bearer)) {
		if (!key) throw new Error("no federation rule and no key to sign in to Claude with");
		log("signing in to Claude with the stored key");
		return async () => key;
	}

	async function trade() {
		const identity = await answer(
			await fetchImpl(`${url}&audience=${encodeURIComponent(ISSUED_FOR)}`, {
				headers: { authorization: `Bearer ${bearer}` },
				signal: AbortSignal.timeout(30_000),
			}),
			"GitHub's identity token"
		);
		const { access_token } = await answer(
			await fetchImpl(`${ISSUED_FOR}/v1/oauth/token`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
					assertion: identity.value,
					federation_rule_id: rule,
					organization_id: organization,
				}),
				signal: AbortSignal.timeout(30_000),
			}),
			"Claude sign-in"
		);
		log("signed in to Claude with this run's identity");
		return { authorization: `Bearer ${access_token}` };
	}

	let held;
	return () => {
		if (held && now() < held.until) return held.headers;
		const mine = { until: now() + RENEW_MS };
		mine.headers = trade().catch((err) => {
			if (!key) {
				if (held === mine) held = undefined;
				throw err;
			}
			log(`${err.message}; using the stored key`);
			return key;
		});
		held = mine;
		return mine.headers;
	};
}
