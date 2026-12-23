// The live agent connections of this process, one per person and agent.
//
// A connection is a running process or an open socket, so it lives in this process's memory. Two web
// processes behind one address would each hold their own, and a permission answered on one would not
// reach the agent waiting on the other: agents need a single web process, or sticky sessions.
// Who owns a session is in the database (db/acpSessions.ts) and outlives a restart.
import { onExit } from "$lib/chat/server/exitHandler";
import { logger } from "$lib/chat/server/logger";
import type { AgentConfig } from "./agents";
import { AgentError, AgentLink } from "./connection";
import { openTransport, type AgentTransport } from "./transports";

const MAX_LINKS = 50;
const SWEEP_MS = 60_000;
/** How long a connection nobody watches is kept, idle and with a turn still running. */
const IDLE_MS = 15 * 60_000;
const UNWATCHED_TURN_MS = 60 * 60_000;

type Held = { opening: Promise<AgentLink>; link?: AgentLink; transport?: AgentTransport };
const held = new Map<string, Held>();
let sweeper: ReturnType<typeof setInterval> | undefined;

const keyOf = (userId: string, agent: string) => `${agent}\n${userId}`;

function drop(key: string, entry: Held): void {
	if (held.get(key) === entry) held.delete(key);
	entry.link?.close();
	entry.transport?.close();
}

export function sweepLinks(now = Date.now()): void {
	for (const [key, entry] of held) {
		const link = entry.link;
		if (!link || link.watched) continue;
		if (now - link.lastUsed > (link.running ? UNWATCHED_TURN_MS : IDLE_MS)) drop(key, entry);
	}
	if (!held.size) {
		clearInterval(sweeper);
		sweeper = undefined;
	}
}

export function closeAllLinks(): void {
	for (const [key, entry] of held) drop(key, entry);
}
onExit(closeAllLinks);

/** The person's connection to `agent`, opened if there is none. */
export function linkFor(userId: string, agent: AgentConfig, open: (a: AgentConfig) => AgentTransport = openTransport): Promise<AgentLink> {
	const key = keyOf(userId, agent.name);
	const current = held.get(key);
	if (current && !current.link?.isClosed) return current.opening;
	if (current) drop(key, current);
	if (held.size >= MAX_LINKS) return Promise.reject(new AgentError("busy", "Too many agents are connected right now. Try again in a few minutes."));
	const entry = {} as Held;
	// Held before it is opened: `open` can throw at once, and the entry must be there for `drop` to remove.
	held.set(key, entry);
	entry.opening = (async () => {
		try {
			entry.transport = open(agent);
			entry.link = await AgentLink.open(entry.transport.stream, agent.cwd, __APP_VERSION__);
			void entry.link.closed.then(() => drop(key, entry));
			return entry.link;
		} catch (e) {
			drop(key, entry);
			logger.warn({ leg: "acp", agent: agent.name, err: e instanceof Error ? e.message : String(e) }, "[acp] could not connect to an agent");
			throw e;
		}
	})();
	sweeper ??= setInterval(sweepLinks, SWEEP_MS).unref();
	return entry.opening;
}
