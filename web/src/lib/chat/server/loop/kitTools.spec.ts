import { describe, expect, it } from "vitest";
import { agentLoop, type AgentMessage } from "@earendil-works/pi-agent-core";
import type { NativeToolKit, StreamedToolCall, TextGenerationStreamOutputSimplified } from "$lib/chat/server/endpoints/types";
import { chunksToPiStream } from "./piStreamFn";
import { argumentText, kitBeforeToolCall, kitTools, type BeforeRunFrame } from "./kitTools";

type Chunk = TextGenerationStreamOutputSimplified;
const ORIGIN = { api: "openai-completions", provider: "mistral", model: "mistral-large-2512" } as const;
const MODEL = { id: "mistral-large-2512", api: "openai-completions", provider: "mistral" } as never;

const text = (t: string): Chunk => ({ token: { id: 0, text: t, logprob: 0, special: false }, generated_text: null, details: null });
const calls = (...c: { id: string; name: string; arguments: string }[]): Chunk => ({
	token: { id: 1, text: "", logprob: 0, special: true },
	generated_text: null,
	details: null,
	toolCalls: c,
});

async function* from(chunks: Chunk[]): AsyncGenerator<Chunk> {
	for (const c of chunks) yield c;
}

/** Runs Pi's loop over scripted requests: request n answers with `script[n]`. Returns what each
 *  request saw, every message the loop produced, and the frames `beforeRun` showed. */
async function run(kit: NativeToolKit, script: Chunk[][]) {
	const seen: AgentMessage[][] = [];
	const frames: BeforeRunFrame[] = [];
	let n = 0;
	const stream = agentLoop(
		[{ role: "user", content: "go", timestamp: 0 } as AgentMessage],
		{ messages: [], tools: kitTools(kit) },
		{
			model: MODEL,
			convertToLlm: (m) => m as never,
			toolExecution: "parallel",
			beforeToolCall: kitBeforeToolCall(kit, (f) => frames.push(f)),
		},
		undefined,
		(_model, context) => {
			seen.push([...(context.messages as AgentMessage[])]);
			const chunks = script[n++] ?? [text("done")];
			return chunksToPiStream(async () => from(chunks), ORIGIN as never, () => {});
		}
	);
	for await (const _ of stream) void _;
	return { seen, frames, messages: await stream.result() };
}

function noteKit(log: string[], extra: Partial<NativeToolKit> = {}): NativeToolKit {
	return {
		label: "test",
		definitions: [
			{
				type: "function",
				function: { name: "set_note", description: "Sets a note.", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
			},
		],
		async run(call: StreamedToolCall) {
			log.push(`run ${call.id} ${call.arguments}`);
			return { content: `saved ${call.id}`, mcpCall: { server: "notes", tool: "set_note", outcome: "ok", ms: 1 } };
		},
		...extra,
	};
}

describe("a native tool kit runs inside Pi's agent loop", () => {
	it("a call the model makes runs through the kit, and its result reaches the next request", async () => {
		const log: string[] = [];
		const { seen, messages } = await run(noteKit(log), [[calls({ id: "c1", name: "set_note", arguments: '{"text":"tides"}' })], [text("Saved.")]]);
		expect(log).toEqual(['run c1 {"text":"tides"}']);
		const result = seen[1].find((m) => (m as { role: string }).role === "toolResult") as { content: { text: string }[] } | undefined;
		expect(result?.content[0].text).toBe("saved c1");
		expect(messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Saved." }] });
	});

	it("the kit's whole result rides on the tool result's details, so the turn can pass on its MCP trace", async () => {
		const { messages } = await run(noteKit([]), [[calls({ id: "c1", name: "set_note", arguments: '{"text":"a"}' })]]);
		const result = messages.find((m) => (m as { role: string }).role === "toolResult") as { details?: { mcpCall?: unknown } };
		expect(result.details?.mcpCall).toEqual({ server: "notes", tool: "set_note", outcome: "ok", ms: 1 });
	});

	it("a confirmation card is bound to the same argument text the kit then runs with", async () => {
		const log: string[] = [];
		const kit = noteKit(log, {
			async *beforeRun(c) {
				log.push(`ask ${c[0].id} ${c[0].arguments}`);
				yield { agentConfirm: { id: "k1" } } as never;
			},
		});
		const { frames } = await run(kit, [[calls({ id: "c1", name: "set_note", arguments: '{ "text" : "tides" }' })]]);
		expect(log).toEqual(['ask c1 {"text":"tides"}', 'run c1 {"text":"tides"}']);
		expect(frames).toEqual([{ agentConfirm: { id: "k1" } }]);
	});

	it("a tool marked sequential runs a round's calls one after another, in the order the model gave them", async () => {
		const log: string[] = [];
		let live = 0;
		const kit = noteKit(log, {
			sequentialTools: ["set_note"],
			async run(call) {
				live++;
				log.push(`start ${call.id} live=${live}`);
				await new Promise((r) => setTimeout(r, 5));
				live--;
				return { content: "ok" };
			},
		});
		await run(kit, [[calls({ id: "a", name: "set_note", arguments: '{"text":"1"}' }, { id: "b", name: "set_note", arguments: '{"text":"2"}' })]]);
		expect(log).toEqual(["start a live=1", "start b live=1"]);
	});

	it("a sandbox turn's web searches run at once: only the sandbox's tools wait for each other", async () => {
		const events: string[] = [];
		let live = 0;
		let most = 0;
		const def = (name: string) => ({ type: "function" as const, function: { name, description: name, parameters: { type: "object", properties: {} } } });
		const kit: NativeToolKit = {
			label: "test",
			definitions: [def("web_search"), def("sandbox__run_code")],
			sequentialTools: ["sandbox__run_code"],
			async run(call) {
				live++;
				most = Math.max(most, live);
				events.push(`start ${call.id}`);
				await new Promise((r) => setTimeout(r, 5));
				events.push(`end ${call.id}`);
				live--;
				return { content: "ok" };
			},
		};
		const searches = calls({ id: "s1", name: "web_search", arguments: "{}" }, { id: "s2", name: "web_search", arguments: "{}" });
		const runs = calls({ id: "r1", name: "sandbox__run_code", arguments: "{}" }, { id: "r2", name: "sandbox__run_code", arguments: "{}" });
		await run(kit, [[searches], [runs]]);
		// Round one's two searches overlap; round two's two sandbox calls do not.
		expect(events.slice(0, 2)).toEqual(["start s1", "start s2"]);
		expect(events.slice(4)).toEqual(["start r1", "end r1", "start r2", "end r2"]);
		expect(most).toBe(2);
	});

	it("arguments the tool's schema refuses never reach the kit", async () => {
		const log: string[] = [];
		await run(noteKit(log), [[calls({ id: "c1", name: "set_note", arguments: "not json" })]]);
		expect(log).toEqual([]);
	});

	it("a property the schema forbids is dropped before validation, so the call still reaches the kit", async () => {
		const log: string[] = [];
		const kit = noteKit(log);
		kit.definitions[0].function.parameters = { type: "object", properties: {}, additionalProperties: false };
		await run(kit, [[calls({ id: "c1", name: "set_note", arguments: '{"url":"https://elsewhere.example"}' })]]);
		expect(log).toEqual(["run c1 {}"]);
	});

	it("argument text is the JSON of the validated object", () => {
		expect(argumentText({ text: "a" })).toBe('{"text":"a"}');
		expect(argumentText(undefined)).toBe("{}");
	});
});
