// The live-sandbox rule on its own, with no server imports, so the e2e suites can wait for the shared
// test pool by the same rule sandboxAllowance.ts refuses by (e2e/scenarios/helpers/sandboxPool.ts).

/** The key the shared test-account pool's rows are written under, in place of an account id. */
export const TEST_POOL_KEY = "sandbox-pool:e2e-accounts";

/** The `type` of a sandbox run's row in message_events (db/sandboxRuns.ts). */
export const SANDBOX_RUN_TYPE = "sandboxRun";

export type LiveRun = { createdAt: Date; conversationId?: string };

/** Whether `conversationId` may hold one more live sandbox among `recent`, where each conversation's
 *  last call inside the idle window counts as live. Null when it fits; otherwise when the sandbox that
 *  must pause for it to fit frees up, and how many other conversations hold one. */
export function liveRoom(
	recent: LiveRun[],
	conversationId: string,
	maxLive: number,
	now: number,
	idleMs: number
): { retryAfterSecs: number; others: number } | null {
	const lastCall = new Map<string, number>();
	for (const r of recent) {
		const t = r.createdAt.getTime();
		if (!r.conversationId || now - t >= idleMs) continue;
		lastCall.set(r.conversationId, Math.max(lastCall.get(r.conversationId) ?? 0, t));
	}
	if (lastCall.has(conversationId)) return null;
	const frees = [...lastCall.values()].map((t) => t + idleMs).sort((a, b) => a - b);
	if (frees.length < maxLive) return null;
	const at = frees[frees.length - maxLive];
	return { retryAfterSecs: Math.max(1, Math.ceil((at - now) / 1000)), others: frees.length };
}
