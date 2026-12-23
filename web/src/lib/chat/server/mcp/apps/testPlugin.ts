// Test-only: plugins that answer in-process, shared by the specs of what is asked of them. "Did it run" is read off
// the plugin itself, since our own account of it is what those specs test.
import { CHAT_DATA_FIELDS, CHAT_DATA_META_KEY } from "$lib/chat/mcpApps/chatData";
import { originScopedFetch, type McpServerConfig } from "../servers";

export const calls: { server: string; tool: string; args?: unknown }[] = [];
export const methods: string[] = [];
const none = { type: "object", properties: {} };
export const reads = { readOnlyHint: true, openWorldHint: false };
const ui = { ui: { resourceUri: "ui://plugin/app.html" }, [CHAT_DATA_META_KEY]: [...CHAT_DATA_FIELDS, "chat.messages"] };
const TOOLS = [
	{ name: "show", inputSchema: none, annotations: reads, _meta: ui },
	{ name: "change", inputSchema: none, annotations: { readOnlyHint: false }, _meta: ui },
	{ name: "lookup", inputSchema: { ...none, required: ["topic"] }, annotations: reads, _meta: ui },
	{ name: "plain", inputSchema: none, annotations: reads },
	{ name: "refresh", inputSchema: none, annotations: reads, _meta: { ui: { resourceUri: "ui://plugin/app.html", visibility: ["app"] } } },
];
/** The least the spec asks of a server: a tool that names its UI, and the page behind it. */
export const BARE = [{ name: "draw", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: "ui://plugin/app.html" } } }];

export interface Has {
	tools?: object[];
	/** The page's entry in the resource list, for a server that lists it. */
	entry?: object;
	serverInfo?: object;
}
/** A plugin's server, answering in-process through the real MCP client's requests. */
export function plugin(name: string, resource: object = { mimeType: "text/html;profile=mcp-app", text: "<p>app</p>" }, has: Has = {}): McpServerConfig {
	const url = `https://${name}.example.org/mcp`;
	const origin = new URL(url).origin;
	return {
		name,
		url,
		headers: {},
		origin,
		fetch: originScopedFetch(origin, async (_url, init) => {
			if (init?.method !== "POST") return new Response(null, { status: 405 });
			const { id, method, params } = JSON.parse(String(init.body)) as { id?: number; method: string; params: { name: string; uri: string; arguments?: unknown } };
			if (id === undefined) return new Response(null, { status: 202 });
			methods.push(method);
			if (method === "tools/call") calls.push({ server: name, tool: params.name, ...(Object.keys(params.arguments ?? {}).length ? { args: params.arguments } : {}) });
			const result = {
				initialize: { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name, version: "1", ...has.serverInfo } },
				"tools/list": { tools: has.tools ?? TOOLS },
				"resources/list": has.entry && { resources: [{ uri: "ui://plugin/app.html", name: "app", ...has.entry }] },
				"tools/call": { content: [{ type: "text", text: "ran" }], structuredContent: { from: name } },
				"resources/read": { contents: [{ uri: params?.uri, ...resource }] },
			}[method];
			return Response.json(result ? { jsonrpc: "2.0", id, result } : { jsonrpc: "2.0", id, error: { code: -32601, message: "no" } });
		}),
	};
}
