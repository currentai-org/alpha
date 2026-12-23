// Who may use which agent, asked by every agent route before anything else.
import { error } from "@sveltejs/kit";
import { requireUserId } from "$lib/chat/server/api/utils/requireAuth";
import { listUserMcpServers } from "$lib/chat/server/db/userMcpServers";
import { mcpServersEnabled } from "$lib/chat/server/mcp/servers";
import { userServerConfigs } from "$lib/chat/server/mcp/userServers";
import type { McpServer } from "@agentclientprotocol/sdk";
import { configuredAgents, type AgentConfig } from "./agents";
import { acpAgentsEnabled, mayUseLocalAgents } from "./gate";

/** The configured agents this person may use. None for a guest: a session belongs to an account. */
export function agentsFor(locals: App.Locals): AgentConfig[] {
	if (!locals.user?._id || !acpAgentsEnabled()) return [];
	return configuredAgents().filter((a) => a.kind === "remote" || mayUseLocalAgents(locals));
}

/** The person and the agent a route names, or the error it answers with. */
export function requireAgent(locals: App.Locals, name: string): { userId: string; agent: AgentConfig } {
	if (!acpAgentsEnabled()) error(404, "Not found");
	const userId = requireUserId(locals);
	const agent = agentsFor(locals).find((a) => a.name === name);
	if (!agent) error(404, "No such agent");
	return { userId, agent };
}

/**
 * The servers a person added in Settings → Connectors that an agent can be handed. One signed in to
 * through OAuth is left out: its token expires within the hour and only Alpha can renew it.
 */
async function shareableRows(userId: string) {
	if (!mcpServersEnabled()) return [];
	return (await listUserMcpServers(userId)).filter((r) => r.authKind === "bearer");
}

export async function shareableServerNames(userId: string): Promise<string[]> {
	return (await shareableRows(userId)).map((r) => r.name);
}

/** The named servers as the protocol passes them, with the token each needs. Only names the person holds count. */
export async function serversToShare(userId: string, names: string[]): Promise<McpServer[]> {
	if (!names.length) return [];
	const rows = (await shareableRows(userId)).filter((r) => names.includes(r.name));
	return userServerConfigs(rows).map((s) => ({
		type: "http",
		name: s.name,
		url: s.url,
		headers: Object.entries(s.headers).map(([name, value]) => ({ name, value })),
	}));
}
