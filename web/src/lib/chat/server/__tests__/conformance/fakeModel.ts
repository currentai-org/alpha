// A scripted model behind a real OpenAI-compatible chat-completions server on loopback. The loop under
// test talks to it over HTTP exactly as it talks to Mistral, so whatever builds the request, runs the tool
// rounds and reads the stream is the loop's own code. Every request body is kept, so a
// contract can read what each step of the loop told the model.
//
// Loop-neutral on purpose: any loop that can be pointed at an OpenAI-compatible base URL (today's
// endpointOai, or a port of the loop to another library) runs against the same script.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** One message as the model receives it, in the chat-completions shape. */
export type ModelMessage = {
	role: "system" | "user" | "assistant" | "tool";
	content?: string | Array<{ type: string; text?: string; image_url?: unknown }> | null;
	tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
	tool_call_id?: string;
	name?: string;
};

/** One request the model received. */
export type ModelRequest = {
	model: string;
	messages: ModelMessage[];
	/** Tool names offered on this request. */
	tools: string[];
	body: Record<string, unknown>;
};

/** What the model answers on one request: text (streamed in the given pieces), tool calls, or both. */
export type ModelRound = {
	text?: string | string[];
	toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
};

/** A script: rounds answered in order (the last one repeats), or a function of the request. */
export type ModelScript = ModelRound[] | ((req: ModelRequest, index: number) => ModelRound);

/** The text of a message, whatever shape its content takes. */
export function messageText(m: ModelMessage): string {
	if (typeof m.content === "string") return m.content;
	if (Array.isArray(m.content)) return m.content.map((p) => p.text ?? "").join("");
	return "";
}

/** Mistral takes a tool-call id of exactly nine characters from a-z, A-Z and 0-9. */
function callId(round: number, i: number): string {
	return `call${String(round).padStart(3, "0")}${i}x`.slice(0, 9);
}

function sse(model: string, delta: object, finish: string | null): string {
	return `data: ${JSON.stringify({
		id: "fake",
		object: "chat.completion.chunk",
		created: 0,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	})}\n\n`;
}

function streamBody(model: string, round: ModelRound, index: number): string {
	let out = sse(model, { role: "assistant", content: "" }, null);
	const pieces = round.text === undefined ? [] : Array.isArray(round.text) ? round.text : [round.text];
	for (const p of pieces) out += sse(model, { content: p }, null);
	const calls = round.toolCalls ?? [];
	calls.forEach((c, i) => {
		out += sse(
			model,
			{
				tool_calls: [
					{ index: i, id: callId(index, i), type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } },
				],
			},
			null
		);
	});
	out += sse(model, {}, calls.length ? "tool_calls" : "stop");
	out += `data: ${JSON.stringify({
		id: "fake",
		object: "chat.completion.chunk",
		created: 0,
		model,
		choices: [],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	})}\n\n`;
	return out + "data: [DONE]\n\n";
}

function jsonBody(model: string, round: ModelRound, index: number): string {
	const pieces = round.text === undefined ? [] : Array.isArray(round.text) ? round.text : [round.text];
	const calls = round.toolCalls ?? [];
	return JSON.stringify({
		id: "fake",
		object: "chat.completion",
		created: 0,
		model,
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content: pieces.join(""),
					...(calls.length
						? {
								tool_calls: calls.map((c, i) => ({
									id: callId(index, i),
									type: "function",
									function: { name: c.name, arguments: JSON.stringify(c.args) },
								})),
							}
						: {}),
				},
				finish_reason: calls.length ? "tool_calls" : "stop",
			},
		],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	});
}

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const c of req) chunks.push(c as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

export type FakeModelServer = {
	baseURL: string;
	/** Every chat-completions request received since the last reset, in order. */
	requests: ModelRequest[];
	setScript(script: ModelScript): void;
	reset(): void;
	close(): Promise<void>;
};

export async function startFakeModel(): Promise<FakeModelServer> {
	let script: ModelScript = [{ text: "ok" }];
	const requests: ModelRequest[] = [];
	const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const raw = await readBody(req);
		// The model API's completions endpoint; nothing else is served.
		if (!req.url?.endsWith("/completions")) {
			res.writeHead(404).end();
			return;
		}
		const body = JSON.parse(raw) as Record<string, unknown>;
		const record: ModelRequest = {
			model: String(body.model ?? ""),
			messages: (body.messages as ModelMessage[]) ?? [],
			tools: ((body.tools as Array<{ function?: { name?: string } }>) ?? []).map((t) => t.function?.name ?? ""),
			body,
		};
		const index = requests.length;
		requests.push(record);
		const round = typeof script === "function" ? script(record, index) : script[Math.min(index, script.length - 1)];
		if (body.stream === false) {
			res.writeHead(200, { "content-type": "application/json" }).end(jsonBody(record.model, round, index));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" }).end(streamBody(record.model, round, index));
	};
	const server: Server = createServer((req, res) => {
		handle(req, res).catch((error: unknown) => {
			// A broken script fails its test with a 500 instead of hanging it until timeout.
			if (!res.headersSent) res.writeHead(500);
			res.end(String(error));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		baseURL: `http://127.0.0.1:${port}/v1`,
		requests,
		setScript(s) {
			script = s;
		},
		reset() {
			requests.length = 0;
			script = [{ text: "ok" }];
		},
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
