import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import { buildLoggerOptions } from "./loggerOptions";
import { findLogins, maskLogins } from "./loginShapes";

// Made-up logins, joined here so that no scanner reads this file as holding one. Only their form is real.
const AWS_KEY = "AKIA" + "MADEUPKEYQ2W7RT5";
const PEM_BODY = "MadeUpKeyBody9" + "NotARealOne7Zq".repeat(4);
const PEM = `-----BEGIN ${"PRIVATE"} KEY-----\n${PEM_BODY}\n-----END ${"PRIVATE"} KEY-----`;
const SHAPES: [string, string][] = [
	["AWS access key", AWS_KEY],
	["AWS secret key", "MadeUpSecret/" + "Q9w8E7r6T5y4U3i2O1pLmNbVcXz"],
	["private key", PEM_BODY],
	["GitHub token", "ghp_" + "MadeUpToken7".repeat(3)],
	["Slack token", "xoxb-" + "987650-MadeUpToken-Qw8Er7Ty6Ui5"],
	["Google API key", "AIza" + "MadeUpKey-Qw8Er7Ty6Ui5Op4As3Df2Gh1J"],
	["Hugging Face token", "hf_" + "MadeUpToken7Qw8Er7Ty6Ui5Op4As3Df"],
	["model API key", "sk-" + "MadeUpKey7Qw8Er7Ty6Ui"],
];
/** The text a login of each shape sits in. */
const inText = (shape: string, value: string) =>
	shape === "AWS secret key" ? `aws_secret_access_key = ${value}` : shape === "private key" ? PEM : `the key is ${value}.`;

const { lines, alerts } = vi.hoisted(() => ({ lines: [] as string[], alerts: [] as { shapes: string[]; host: string }[] }));
vi.mock("$lib/chat/server/alerting", () => ({
	recordModelLogin: async (shapes: string[], host: string) => void alerts.push({ shapes, host }),
}));
// The real production log options, so what is asserted on is the line that leaves the process.
vi.mock("$lib/chat/server/logger", () => ({
	get logger() {
		return pino(buildLoggerOptions({ dev: false, level: "info" }), { write: (line: string) => void lines.push(line) });
	},
}));

import { watchForLogins } from "./modelLogins";

const URL_ = "https://models.example.org/v1/chat/completions";
const encoder = new TextEncoder();

function sse(...events: unknown[]): string[] {
	return [...events.map((e) => `data: ${JSON.stringify(e)}\n\n`), "data: [DONE]\n\n"];
}
const delta = (content: string) => ({ id: "c", model: "m", choices: [{ index: 0, delta: { content } }] });

/** One call through the watcher, read to the end, with what the caller saw. */
async function call(parts: string[], { status = 200, type = "text/event-stream", ask = "hi" } = {}) {
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			for (const p of parts) c.enqueue(encoder.encode(p));
			c.close();
		},
	});
	const send = watchForLogins(async () => new Response(body, { status, headers: { "content-type": type } }));
	const request = JSON.stringify({ model: "m", messages: [{ role: "user", content: ask }] });
	const response = await send(URL_, { method: "POST", body: request });
	const text = await response.text();
	await settle();
	return { response, text };
}
/** The check runs after the body has ended, so nothing the caller awaits includes it. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
	lines.length = 0;
	alerts.length = 0;
});

describe("a model host's answer shaped like a login raises one alert, and never by its text", () => {
	it.each(SHAPES)("a model error holding a made-up %s raises one alert naming it", async (shape, value) => {
		const body = JSON.stringify({ error: { message: `upstream refused: ${inText(shape, value)}` } });
		const { response, text } = await call([body], { status: 500, type: "application/json" });

		expect(alerts).toEqual([{ shapes: [shape], host: "models.example.org" }]);
		expect(response.status).toBe(500);
		expect(text).toBe(body);
	});

	it.each(SHAPES)("a streamed answer holding a %s split across two chunks raises one alert", async (shape, value) => {
		const text = inText(shape, value);
		const middle = text.indexOf(value) + 8;
		const parts = sse(delta(text.slice(0, middle)), delta(text.slice(middle)));
		const seen = await call(parts);

		expect(alerts).toEqual([{ shapes: [shape], host: "models.example.org" }]);
		expect(seen.text).toBe(parts.join(""));
	});

	it("reads an event whose bytes arrive in two network reads", async () => {
		const [event, done] = sse(delta(`the key is ${AWS_KEY}.`));
		await call([event.slice(0, 70), event.slice(70), done]);
		expect(alerts).toHaveLength(1);
	});

	it("reads reasoning, tool arguments and an error sent inside a stream", async () => {
		await call(sse({ choices: [{ delta: { reasoning_content: AWS_KEY } }] }));
		await call(sse({ choices: [{ delta: { tool_calls: [{ function: { arguments: `{"q":"${AWS_KEY}"}` } }] } }] }));
		await call(sse({ error: { message: AWS_KEY } }));
		expect(alerts).toHaveLength(3);
	});

	it("still reports an answer the reader gave up on", async () => {
		const [event] = sse(delta(`the key is ${AWS_KEY}.`));
		const open = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(encoder.encode(event)) });
		const send = watchForLogins(async () => new Response(open, { headers: { "content-type": "text/event-stream" } }));
		const reader = (await send(URL_, { body: "{}" })).body!.getReader();
		await reader.read();
		await reader.cancel();
		await settle();
		expect(alerts).toHaveLength(1);
	});

	it("counts by shape in one log line, and no log line holds the text", async () => {
		await call(sse(delta(SHAPES.map(([shape, value]) => inText(shape, value)).join("\n"))));

		expect(alerts).toHaveLength(1);
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0]).shapes).toEqual(Object.fromEntries(SHAPES.map(([shape]) => [shape, 1])));
		for (const [, value] of SHAPES) expect(lines[0] + JSON.stringify(alerts)).not.toContain(value);
	});
});

describe("what a person wrote, or a sample, raises nothing", () => {
	it.each(SHAPES)("a %s the person typed and the model repeats", async (shape, value) => {
		await call(sse(delta(inText(shape, value))), { ask: `what is this? ${inText(shape, value)}` });
		expect(alerts).toEqual([]);
		expect(lines).toEqual([]);
	});

	it("a typed key the model repeats without its line breaks", async () => {
		await call(sse(delta(PEM.replaceAll("\n", ""))), { ask: PEM });
		expect(alerts).toEqual([]);
	});

	it("reports the host's own login next to a repeated one", async () => {
		const [, github] = SHAPES[3];
		await call(sse(delta(`you sent ${github}, I have ${AWS_KEY}`)), { ask: github });
		expect(alerts).toEqual([{ shapes: ["AWS access key"], host: "models.example.org" }]);
	});

	it.each([
		["the key AWS prints in its documentation", "AKIA" + "IOSFODNN7EXAMPLE"],
		["a filled-in blank", "sk-" + "XXXXXXXXXXXXXXXXXXXX1"],
		["a CSS class", "sk-toggleable__content-arrow-2-estimator"],
		["prose about key files", "A file starts with -----BEGIN PRIVATE KEY----- and then holds the encoded key itself."],
	])("%s", (_name, text) => {
		expect(findLogins(text)).toEqual([]);
	});
});

describe("a log line about a model error masks the login in it", () => {
	const emit = (write: (logger: pino.Logger) => void) => {
		const out: string[] = [];
		write(pino(buildLoggerOptions({ dev: false, level: "info" }), { write: (line: string) => void out.push(line) }));
		return out.join("");
	};

	it.each(SHAPES)("%s: in the message, the error, the error's own body and a field", (shape, value) => {
		const text = inText(shape, value);
		const err = Object.assign(new Error(`500 ${text}`), { error: { message: text, inner: JSON.stringify({ text }) } });
		const line = emit((logger) => {
			logger.error({ err, upstream: text }, `model call failed: ${text}`);
		});
		expect(line).not.toContain(value);
		expect(line).toContain(`<login:${shape}>`);
		expect(JSON.parse(line).level).toBe("error");
	});

	it("leaves an ordinary line as it was", () => {
		const line = '{"level":"info","message":"[serving] direct lane","request_id":"fra1::abcde-1789000000000-0123456789ab"}\n';
		expect(maskLogins(line)).toBe(line);
	});
});
