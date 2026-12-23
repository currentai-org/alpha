// A stand-in for a model service: lists one model and answers every chat with the same words.
//
//   node scripts/stub-model.mjs [port]     serve it, to try the app without a real model
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const STUB_MODEL = "stand-in-model";
export const STUB_KEY = "stand-in-key";
export const STUB_ANSWER = "A potluck is a meal where everyone brings a dish to share.";

export async function startStubModel(port = 0) {
	const server = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${STUB_KEY}`) return res.writeHead(401).end("{}");
		const json = (value) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
		if (req.url.endsWith("/models")) return json({ object: "list", data: [{ id: STUB_MODEL, object: "model" }] });
		let text = "";
		for await (const chunk of req) text += chunk;
		const base = { id: "stub", created: 0, model: STUB_MODEL };
		const usage = { prompt_tokens: 1, completion_tokens: 12, total_tokens: 13 };
		if (!JSON.parse(text).stream) {
			const message = { role: "assistant", content: STUB_ANSWER };
			return json({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }], usage });
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (choices, extra = {}) => res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...extra })}\n\n`);
		for (const word of STUB_ANSWER.match(/\S+\s*/g)) send([{ index: 0, delta: { role: "assistant", content: word }, finish_reason: null }]);
		send([{ index: 0, delta: {}, finish_reason: "stop" }], { usage });
		res.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
	return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { baseUrl } = await startStubModel(Number(process.argv[2] ?? 0));
	console.log(`Address: ${baseUrl}\nKey: ${STUB_KEY}`);
}
