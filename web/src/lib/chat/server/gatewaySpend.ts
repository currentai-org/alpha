// Each person's spend, read from the operator's own gateway rather than kept in a ledger of ours. Under the
// deploy/ money-cap profile, Otari (deploy/otari.yml) counts every model call against the end user Alpha
// names in `user` (gatewayEndUser: the account's doc-store id), and its end-user API returns what that person
// has spent in the current budget period. Alpha already holds the service key those end users belong to
// (OPENAI_API_KEY), and a config.yml key that names no scopes may read them.
//
// Nothing here is sent unless MODEL_GATEWAY_SENDS_USER=true, the same switch that makes Otari count people
// at all. Any failure (no gateway, a gateway that is not Otari, a timeout) leaves a member without a spend
// line rather than failing the usage panel.

import { config } from "$lib/chat/server/config";
import { gatewayUsesSignIn } from "$lib/chat/server/gatewaySignIn";
import { logger } from "$lib/chat/server/logger.js";

export type MemberSpend = {
	/** US dollars spent in the current budget period. */
	spendUsd: number;
	tokens: number;
	requests: number;
	/** When the budget period resets, ISO 8601, or null for a budget that never resets. */
	resetsAt: string | null;
};

type EndUserPublic = {
	external_id: string;
	spend: number;
	current_tokens: number;
	current_requests: number;
	next_budget_reset_at: string | null;
};

const TIMEOUT_MS = 3_000;

/** Spend per doc-store user id, for those the gateway knows. Empty when the gateway is not counting people. */
export async function gatewaySpendByUser(
	docStoreUserIds: string[],
	env: { MODEL_GATEWAY_SENDS_USER?: string; OPENAI_BASE_URL?: string; OPENAI_API_KEY?: string } = {
		MODEL_GATEWAY_SENDS_USER: config.MODEL_GATEWAY_SENDS_USER,
		OPENAI_BASE_URL: config.OPENAI_BASE_URL,
		OPENAI_API_KEY: config.OPENAI_API_KEY,
	},
	fetchImpl: typeof fetch = fetch
): Promise<Map<string, MemberSpend>> {
	const out = new Map<string, MemberSpend>();
	// These rows belong to the shared key's end users. With sign-in tokens on that key is not used, and each
	// person's spend is on their own account at the gateway.
	if (gatewayUsesSignIn()) return out;
	const base = env.OPENAI_BASE_URL?.trim().replace(/\/+$/, "");
	if (env.MODEL_GATEWAY_SENDS_USER !== "true" || !base || !env.OPENAI_API_KEY || docStoreUserIds.length === 0)
		return out;
	await Promise.all(
		docStoreUserIds.map(async (id) => {
			try {
				const res = await fetchImpl(`${base}/end-users?external_id=${encodeURIComponent(id)}`, {
					headers: { authorization: `Bearer ${env.OPENAI_API_KEY}` },
					signal: AbortSignal.timeout(TIMEOUT_MS),
				});
				if (!res.ok) return;
				const [row] = (await res.json()) as EndUserPublic[];
				if (!row || row.external_id !== id) return;
				out.set(id, {
					spendUsd: Number(row.spend) || 0,
					tokens: Number(row.current_tokens) || 0,
					requests: Number(row.current_requests) || 0,
					resetsAt: row.next_budget_reset_at ?? null,
				});
			} catch (e) {
				logger.warn({ event: "gateway-spend-read-failed", err: String(e) }, "[usage] gateway spend read failed");
			}
		})
	);
	return out;
}
