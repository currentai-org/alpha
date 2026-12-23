// The MCP servers Alpha ships itself, for the apps it offers as pills. They are listed, opened, hidden and
// framed as any plugin's are (pills.ts); what sets them apart is only their `house` extras (servers.ts), and
// that they are answered in-process, so the chat page has their pills from its first paint.
import { defaultModel } from "$lib/chat/server/models";
import { servingFor } from "$lib/chat/server/serving";
import type { McpServerConfig } from "../servers";
import { METER_SERVER_NAME, sessionMeterServer } from "./meterServer";

/** Names no plugin may use: it would take over that server's pill and what was granted to it. */
export const HOUSE_SERVER_NAMES: readonly string[] = [METER_SERVER_NAME];

export const houseServers = (): McpServerConfig[] => [
	sessionMeterServer({ namesSwitzerland: servingFor(defaultModel, defaultModel?.id).namesSwitzerland }),
];
