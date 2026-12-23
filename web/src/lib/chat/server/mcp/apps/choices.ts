// The person's own choices about MCP Apps: which tools' pills they hid, and which chat data each server's app
// may read. Every pill shows until hidden, and no data is shared until granted. Stored with their settings.
import { createHash } from "node:crypto";
import { collections } from "$lib/chat/server/database";
import { authCondition } from "$lib/chat/server/auth";
import { logger } from "$lib/chat/server/logger";
import { sharedFields, type ChatDataField } from "$lib/chat/mcpApps/chatData";
import { BUILT_IN_APP_GRANTS } from "../../../../../../config/mcpApps";
import type { McpServerConfig } from "../servers";
import type { AppToolMeta } from "./toolMeta";

export interface McpAppChoices {
	/** `server__tool` to whether it has a pill. Null when the choices could not be read (pillShown). */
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

/** With no one to read them for, or on a failed read, no pill shows and no plugin has a grant. */
export async function readMcpAppChoices(locals: App.Locals | undefined): Promise<McpAppChoices> {
	if (!locals) return { pills: null, grants: {} };
	try {
		const row = await collections.settings.findOne(authCondition(locals));
		return { pills: row?.mcpAppPills ?? {}, grants: row?.mcpAppGrants ?? {} };
	} catch (e) {
		logger.warn(
			{ leg: "mcp-apps", err: e instanceof Error ? e.message : String(e) },
			"[mcp-apps] could not read the person's app choices; no app gets a pill, and no plugin's chat data"
		);
		return { pills: null, grants: {} };
	}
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
