// The person's own choices about MCP Apps: which are pinned or turned off, and which chat data each server's app
// may read. Every app is listed until turned off, and no data is shared until granted. Stored with their settings.
import { createHash } from "node:crypto";
import { collections } from "$lib/chat/server/database";
import { authCondition } from "$lib/chat/server/auth";
import { logger } from "$lib/chat/server/logger";
import { withAppChoice, type AppChoice } from "$lib/chat/mcpApps/pillRules";
import { MAX_MCP_TOOL_POLICIES } from "$lib/chat/mcpToolPolicy";
import { sharedFields, type ChatDataField } from "$lib/chat/mcpApps/chatData";
import { BUILT_IN_APP_GRANTS } from "../../../../../../config/mcpApps";
import type { McpServerConfig } from "../servers";
import type { AppToolMeta } from "./toolMeta";

export interface McpAppChoices {
	/** `server__tool` to the person's choice for its app (`appChoice`). Null when they could not be read. */
	pills: Record<string, boolean> | null;
	/** `grantKey` to the fields that server's apps may read. */
	grants: Record<string, ChatDataField[]>;
}

/**
 * What a grant is stored under: the server's name and a hash of its address. A person grants a server they can
 * see, so one later added under the same name at another address starts with nothing.
 */
export function grantKey(server: Pick<McpServerConfig, "name" | "url">): string {
	return `${server.name}__${createHash("sha256").update(server.url).digest("hex").slice(0, 16)}`;
}

/** With no one to read them for, or on a failed read, no app is listed and no plugin has a grant. */
export async function readMcpAppChoices(locals: App.Locals | undefined): Promise<McpAppChoices> {
	if (!locals) return { pills: null, grants: {} };
	try {
		const row = await collections.settings.findOne(authCondition(locals));
		return { pills: row?.mcpAppPills ?? {}, grants: row?.mcpAppGrants ?? {} };
	} catch (e) {
		logger.warn(
			{ leg: "mcp-apps", err: e instanceof Error ? e.message : String(e) },
			"[mcp-apps] could not read the person's app choices; no app is listed, and no plugin's chat data"
		);
		return { pills: null, grants: {} };
	}
}

/**
 * Saves the choice for one app and leaves every other as it is stored now: a page open since before an app was
 * turned off elsewhere must not turn it, and the keeping of its results, back on. False when the person already
 * has the most choices one may hold.
 */
export async function saveAppChoice(locals: App.Locals, fnName: string, choice: AppChoice): Promise<boolean> {
	const now = new Date();
	let full = false;
	const saved = await collections.settings.modifyOne(authCondition(locals), (row) => {
		const pills = withAppChoice(row.mcpAppPills ?? {}, fnName, choice);
		full = Object.keys(pills).length > MAX_MCP_TOOL_POLICIES;
		return full ? null : { $set: { mcpAppPills: pills, updatedAt: now } };
	});
	if (full) return false;
	if (saved.matchedCount === 0) {
		await collections.settings.updateOne(
			authCondition(locals),
			{ $set: { mcpAppPills: withAppChoice({}, fnName, choice), updatedAt: now }, $setOnInsert: { createdAt: now } },
			{ upsert: true }
		);
	}
	return true;
}

/** What was granted to this server: the person's word, or for a server of Alpha's own (`house`) that they have
 *  not decided on, web/config/mcpApps.ts. */
export function grantedFields(
	server: Pick<McpServerConfig, "name" | "url" | "house">,
	grants: McpAppChoices["grants"]
): readonly ChatDataField[] {
	const key = grantKey(server);
	if (Object.hasOwn(grants, key)) return grants[key];
	return server.house && Object.hasOwn(BUILT_IN_APP_GRANTS, server.name) ? BUILT_IN_APP_GRANTS[server.name] : [];
}

/** The fields one tool's app is given: what it asks for, cut to what was granted. */
export function fieldsFor(
	app: Pick<AppToolMeta, "requests">,
	server: Pick<McpServerConfig, "name" | "url" | "house">,
	grants: McpAppChoices["grants"]
): ChatDataField[] {
	return sharedFields(app.requests, grantedFields(server, grants));
}
