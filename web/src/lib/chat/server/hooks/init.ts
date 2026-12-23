// SPDX-FileCopyrightText: 2018- The Hugging Face team
// SPDX-License-Identifier: Apache-2.0
// Modified by Current AI from huggingface/chat-ui.
import { config, ready } from "$lib/chat/server/config";
import { logger } from "$lib/chat/server/logger";
import { dev } from "$app/env";
import { initExitHandler, onExit } from "$lib/chat/server/exitHandler";
import { startProcessKeepalive } from "$lib/chat/server/keepalive";
import { AbortedGenerations } from "$lib/chat/server/abortedGenerations";
import { MetricsServer } from "$lib/chat/server/metrics";
import { firstKey } from "$lib/chat/server/env/firstKey";
import { localMode } from "$lib/chat/server/localRuntime";

export async function initServer(): Promise<void> {
	// Wait for config to be fully loaded
	await ready;

	// Ensure legacy env expected by some libs: map OPENAI_API_KEY -> HF_TOKEN if absent.
	// `??=` would skip this when HF_TOKEN is "" rather than undefined — the manifest declares
	// it, so a local `pnpm dev` off the unstripped .env scaffold sees exactly that.
	// This boot path runs outside both the vitest and vite-node strips, so the fix has to be
	// here rather than upstream.
	const canonicalToken = firstKey(["OPENAI_API_KEY", "HF_TOKEN"], "canonicalToken");
	if (canonicalToken && !process.env.HF_TOKEN) {
		process.env.HF_TOKEN = canonicalToken;
	}

	// Warn if legacy-only var is used
	if (!config.OPENAI_API_KEY && config.HF_TOKEN) {
		logger.warn(
			"HF_TOKEN is deprecated in favor of OPENAI_API_KEY. Please migrate to OPENAI_API_KEY."
		);
	}

	logger.info("Starting server...");
	// Per-address caps need a pepper: CONTRIBUTION_IP_PEPPER, or off Vercel one generated once and kept
	// in Postgres (db/ipPepper.ts). On Vercel an unset pepper stops the boot here. Off Vercel a database
	// that is not up yet only delays the caps: the process keepalive retries.
	const { ensureIpPepper, onVercel } = await import("$lib/chat/server/db/ipPepper");
	try {
		await ensureIpPepper();
	} catch (err) {
		if (onVercel()) throw err;
		logger.error(
			{ err: String(err) },
			"[ip-hash] the stored pepper could not be loaded yet; per-address caps stay off until the keepalive loads it"
		);
	}
	// The safety screen's posture goes in the boot log, so a self-host without Coop says so at start
	// and a hosted deployment that lost its Coop config errors before the first turn.
	(await import("$lib/chat/server/moderation")).logCoopPostureAtBoot();
	// A self-host edition with no safety classifier says so at boot: its turns answer unscreened.
	(await import("$lib/chat/server/guardGate")).logGuardPostureAtBoot();
	// Each self-host feature left off for want of a setting is named in the boot log.
	(await import("$lib/chat/server/flags")).logSelfHostFlagPostureAtBoot();
	// A self-host's agent token never goes in cleartext to a host off its own network.
	(await import("$lib/chat/server/agentService")).assertAgentServiceAddressAtBoot();
	// A self-host says whether long tasks are available, and what turns them on when they are not.
	(await import("$lib/chat/server/mcp/backgroundTaskKit")).logLongTaskPostureAtBoot();
	// A self-host embedder under another model re-embeds the committed catalog now, not on the first turn.
	(await import("$lib/chat/server/rag/localStore")).prepareLocalCatalog();
	initExitHandler();

	if (config.METRICS_ENABLED === "true") {
		MetricsServer.getInstance();
	}

	// The desktop app has no worker or scheduler, so its own process sweeps what has expired: temporary
	// chats, finished turns' logs. The person's own chats are never on that list.
	if (localMode()) {
		const { runDailyCleanup } = await import("$lib/chat/server/dailyCleanup");
		const stop = startProcessKeepalive({
			tick: () => runDailyCleanup(),
			intervalMs: 24 * 60 * 60 * 1000,
			firstDelayMs: 60_000,
		});
		if (stop) onExit(stop);
	}

	// Init AbortedGenerations refresh process
	AbortedGenerations.getInstance();

	// Off Vercel, this process keeps its own flags, registry and DB connection fresh.
	if (!dev) {
		const stop = startProcessKeepalive({
			tick: async () => (await import("$lib/chat/server/warm")).warmProcess(),
		});
		if (stop) onExit(stop);
	}
}
