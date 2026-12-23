// MCP Apps Alpha ships itself, and the chat data each may read without the person granting it
// (src/lib/chat/mcpApps/chatData.ts). A grant here reaches only an app built into Alpha, matched by the
// server Alpha itself supplies: a plugin a person adds under the same name gets nothing from this file.
// Everything else is granted, one plugin at a time, in Settings → Connectors.
import type { ChatDataField } from "../src/lib/chat/mcpApps/chatData";

export const BUILT_IN_APP_GRANTS: Readonly<Record<string, readonly ChatDataField[]>> = {
	"session-meter": ["usage.energy", "usage.water", "usage.time", "usage.answers"],
};
