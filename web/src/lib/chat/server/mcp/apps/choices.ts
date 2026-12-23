// The person's own choices about MCP Apps: which tools have a pill, and which chat data each server's app may
// read. Both are off until chosen, and stored with their settings.
import { createHash } from "node:crypto";
import { collections } from "$lib/chat/server/database";
import { authCondition } from "$lib/chat/server/auth";
import { logger } from "$lib/chat/server/logger";
import { sharedFields, type ChatDataField } from "$lib/chat/mcpApps/chatData";
import { METER_FN_NAME, pillChosen } from "$lib/chat/mcpApps/pillRules";
import { BUILT_IN_APP_GRANTS } from "../../../../../../config/mcpApps";
import type { McpServerConfig } from "../servers";
import type { AppToolMeta } from "./toolMeta";

export interface McpAppChoices {
	/** `server__tool` to whether it has a pill. */
	pills: Record<string, boolean>;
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

/** A failed read is no choices at all: no plugin pill and no plugin grant. */
export async function readMcpAppChoices(locals: App.Locals | undefined): Promise<McpAppChoices> {
	if (!locals) return { pills: {}, grants: {} };
	try {
		const row = await collections.settings.findOne(authCondition(locals));
		return { pills: row?.mcpAppPills ?? {}, grants: row?.mcpAppGrants ?? {} };
	} catch (e) {
		logger.warn(
			{ leg: "mcp-apps", err: e instanceof Error ? e.message : String(e) },
			"[mcp-apps] could not read the person's app choices; no plugin's app gets a pill or chat data"
		);
		return { pills: {}, grants: {} };
	}
}

/** Whether the session meter shows as an app: yes until the person takes its pill away. */
export async function meterPillFor(locals: App.Locals): Promise<boolean> {
	return pillChosen((await readMcpAppChoices(locals)).pills, METER_FN_NAME, true);
}

/** What was granted to this server: the person's word, or for an app built into Alpha that they have not
 *  decided on, web/config/mcpApps.ts. `builtIn` is Alpha saying so of its own server, never the server's claim. */
export function grantedFields(
	server: Pick<McpServerConfig, "name" | "url">,
	builtIn: boolean,
	grants: McpAppChoices["grants"]
): readonly ChatDataField[] {
	const key = grantKey(server);
	if (Object.hasOwn(grants, key)) return grants[key];
	return builtIn && Object.hasOwn(BUILT_IN_APP_GRANTS, server.name) ? BUILT_IN_APP_GRANTS[server.name] : [];
}

/** The fields one tool's app is given: what it asks for, cut to what was granted. */
export function fieldsFor(
	app: Pick<AppToolMeta, "requests">,
	server: Pick<McpServerConfig, "name" | "url">,
	builtIn: boolean,
	grants: McpAppChoices["grants"]
): ChatDataField[] {
	return sharedFields(app.requests, grantedFields(server, builtIn, grants));
}
