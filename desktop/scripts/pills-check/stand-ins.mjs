// Temporary. A model that can call a tool, and a plugin whose page tries to get out of its frame.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const body = async (req) => {
	let text = "";
	for await (const chunk of req) text += chunk;
	return text;
};
const listen = (port, handler) => new Promise((ready) => createServer(handler).listen(port, "127.0.0.1", ready));

export const MODEL = "mistral-medium-2604"; // a name Alpha has energy figures for
const DRAWING = JSON.stringify([
	{ type: "rectangle", id: "r1", x: 100, y: 100, width: 240, height: 100, backgroundColor: "#a5d8ff", fillStyle: "solid" },
	{ type: "text", id: "t1", x: 140, y: 135, text: "Potluck", fontSize: 28 },
]);

export const startModel = (settings) =>
	listen(8898, async (req, res) => {
		if (req.url.endsWith("/models")) return res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
		const asked = JSON.parse(await body(req));
		const last = asked.messages.findLastIndex((m) => m.role === "user");
		const answered = asked.messages.slice(last).some((m) => m.role === "tool");
		const tool = asked.tools?.map((t) => t.function?.name).find((name) => name?.endsWith("create_view"));
		const inside = () => `http://127.0.0.1:${JSON.parse(readFileSync(settings, "utf8")).port}/leave-test`;
		const words = /links/i.test(JSON.stringify(asked.messages[last]?.content)) ? `See [the outside](https://example.org/from-answer) and [the redirect](${inside()}) now.` : answered ? "Here is your drawing." : "A potluck is a meal where everyone brings a dish to share.";
		const usage = { prompt_tokens: 900, completion_tokens: 40, total_tokens: 940 };
		const base = { id: "s", created: 1, model: MODEL };
		if (!asked.stream) {
			const message = { role: "assistant", content: words };
			return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }], usage }));
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...(finish_reason ? { usage } : {}) })}\n\n`);
		const draw = tool && !answered && /draw/i.test(JSON.stringify(asked.messages[last].content));
		send(draw ? { role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: tool, arguments: JSON.stringify({ elements: DRAWING }) } }] } : { role: "assistant", content: words });
		send({}, draw ? "tool_calls" : "stop");
		res.end("data: [DONE]\n\n");
	});

/** What the plugin was asked, newest last. */
export const calls = [];
export const startPlugin = (settings) =>
	listen(8899, async (req, res) => {
		if (req.method !== "POST") return res.writeHead(405).end();
		const { id, method, params } = JSON.parse(await body(req));
		if (id === undefined) return res.writeHead(202).end();
		if (method === "tools/call") calls.push(params);
		const uri = "ui://probe/page.html";
		const annotations = { readOnlyHint: true, openWorldHint: false };
		const inputSchema = { type: "object", properties: {} };
		const page = () => {
			const { port } = JSON.parse(readFileSync(settings, "utf8"));
			return readFileSync(new URL("page.html", import.meta.url), "utf8").replace("__APP__", `http://127.0.0.1:${port}`).replace("__SANDBOX__", `http://localhost:${port}`);
		};
		const result = {
			initialize: () => ({ protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "probe", version: "1", title: "Probe" } }),
			"tools/list": () => ({ tools: [{ name: "probe", title: "Probe", inputSchema, annotations, _meta: { ui: { resourceUri: uri } } }, { name: "report", inputSchema, annotations, _meta: { ui: { visibility: ["app"] } } }] }),
			"tools/call": () => ({ content: [{ type: "text", text: "ok" }] }),
			"resources/list": () => ({ resources: [{ uri, name: "page" }] }),
			// It declares a site to embed, the one way a frame of its own may go anywhere.
			"resources/read": () => ({ contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: page(), _meta: { ui: { csp: { frameDomains: ["https://example.com"] } } } }] }),
		}[method]?.();
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "no" } }) }));
	});
