// The session meter as an MCP server with one MCP App, built into Alpha and answered in-process through the
// real SDK client, like any other server.
//
// The tool returns no usage. Those numbers are counted in the person's browser and Alpha tells people they are
// not sent anywhere (textGeneration/persona.ts SESSION_METER_FACT), so the page hands them straight to the
// app's frame (mcpApps/chatData.ts) and this server never sees them. It is therefore kept from the model
// (`visibility: ["app"]`), which could only report an empty answer, and declares that a person may open it
// (`entrypoints`), as any plugin's tool can.
import { m } from "$lib/paraglide/messages.js";
import { getLocale } from "$lib/paraglide/runtime.js";
import { CHAT_DATA_FIELDS, CHAT_DATA_META_KEY } from "$lib/chat/mcpApps/chatData";
import { css, script } from "$lib/chat/mcpApps/sessionMeter/view.ts?mcp-app";
import { originScopedFetch, type McpServerConfig } from "../servers";

/** Reserved: no plugin may use the name (house.ts). */
export const METER_SERVER_NAME = "session-meter";
export const METER_TOOL = "show_session_meter";

const METER_URI = "ui://session-meter/meter.html";
const METER_URL = "https://session-meter.alpha.invalid/mcp";
const APP_MIME = "text/html;profile=mcp-app";

// A closing tag inside the bundled script would end the element early.
const html = () =>
	`<!doctype html><html lang="${getLocale()}"><head><meta charset="utf-8"><title>${METER_SERVER_NAME}</title><style>${css}</style></head><body><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`;

function answer(method: string, params: Record<string, unknown>, deps: MeterDeps): unknown {
	switch (method) {
		case "initialize":
			return {
				protocolVersion: params.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {}, resources: {} },
				serverInfo: { name: METER_SERVER_NAME, title: m.product_mcpAppMeterTitle(), version: "1.0.0" },
			};
		case "tools/list":
			return {
				tools: [
					{
						name: METER_TOOL,
						title: m.product_mcpAppMeterTitle(),
						description: m.product_mcpAppMeterWhat(),
						inputSchema: { type: "object", properties: {} },
						annotations: { readOnlyHint: true, openWorldHint: false },
						_meta: {
							ui: { resourceUri: METER_URI, visibility: ["app"], entrypoints: [{ type: "global" }] },
							[CHAT_DATA_META_KEY]: [...CHAT_DATA_FIELDS],
						},
					},
				],
			};
		case "tools/call":
			return {
				content: [{ type: "text", text: m.product_mcpAppMeterWhat() }],
				structuredContent: { namesSwitzerland: deps.namesSwitzerland },
			};
		case "resources/read":
			return params.uri === METER_URI
				? { contents: [{ uri: METER_URI, mimeType: APP_MIME, text: html(), _meta: { ui: { prefersBorder: false } } }] }
				: undefined;
	}
}

interface MeterDeps {
	/** Whether the energy method's note may name Switzerland (servingProvenance.ts). */
	namesSwitzerland: boolean;
}

export function sessionMeterServer(deps: MeterDeps): McpServerConfig {
	const origin = new URL(METER_URL).origin;
	return {
		name: METER_SERVER_NAME,
		url: METER_URL,
		headers: {},
		origin,
		variant: getLocale(),
		house: { live: "session-usage" },
		fetch: originScopedFetch(origin, async (_url, init) => {
			if ((init?.method ?? "GET").toUpperCase() !== "POST") return new Response(null, { status: 405 });
			const msg = JSON.parse(String(init?.body ?? "{}")) as { id?: number | string; method: string; params?: Record<string, unknown> };
			if (msg.id === undefined) return new Response(null, { status: 202 });
			const result = answer(msg.method, msg.params ?? {}, deps);
			return Response.json(
				result === undefined
					? { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }
					: { jsonrpc: "2.0", id: msg.id, result }
			);
		}),
	};
}
