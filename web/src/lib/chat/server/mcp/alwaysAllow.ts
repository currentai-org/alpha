// "Always allow" on a confirmation card: the person's choice for that tool becomes allow, the same
// `mcpToolPolicies` entry Settings → Connectors writes, so later turns run it without a card. The
// answer route saves it before a parked long task goes back in the queue, so the task's next run reads
// it and its next call to the same tool runs straight away.
import { collections } from "$lib/chat/server/database";
import { authCondition } from "$lib/chat/server/auth";
import { MAX_MCP_TOOL_POLICIES, type McpToolPolicy } from "$lib/chat/mcpToolPolicy";
import { namespacedName } from "./serverTools";
import { BACKGROUND_TASK_SERVER } from "./backgroundTaskKit";

const KEY = /^[a-zA-Z0-9_-]{1,64}$/;

/** Saves allow for `server`'s `tool`. Returns the tool's name, or null when nothing was saved: the long
 *  task's own card (no choice governs it), a name that is not a policy key, or a map already holding the
 *  most tools a person may set. */
export async function allowToolForLaterTurns(
	locals: App.Locals,
	pending: { server: string; tool: string }
): Promise<string | null> {
	if (pending.server === BACKGROUND_TASK_SERVER) return null;
	const fnName = namespacedName(pending.server, pending.tool);
	if (!KEY.test(fnName)) return null;
	// The settings store keeps the map as one value, so the whole map is written back, as the
	// settings page writes it.
	const row = await collections.settings.findOne(authCondition(locals));
	const policies: Record<string, McpToolPolicy> = { ...(row?.mcpToolPolicies ?? {}) };
	if (!(fnName in policies) && Object.keys(policies).length >= MAX_MCP_TOOL_POLICIES) return null;
	policies[fnName] = "allow";
	const now = new Date();
	await collections.settings.updateOne(
		authCondition(locals),
		{ $set: { mcpToolPolicies: policies, updatedAt: now }, $setOnInsert: { createdAt: now } },
		{ upsert: true }
	);
	return fnName;
}
