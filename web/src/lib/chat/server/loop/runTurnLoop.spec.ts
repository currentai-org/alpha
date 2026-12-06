import { describe, expect, it, vi } from "vitest";
import type { NativeToolKit, StreamedToolCall, TextGenerationStreamOutputSimplified } from "$lib/chat/server/endpoints/types";
import { MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";

vi.mock("$lib/chat/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
}));
vi.mock("$lib/chat/server/flags", () => ({
	flagEnabledOr: (_key: string, fallback: () => boolean) => fallback(),
	ensureFlagsPolled: async () => {},
	flagsDebugState: () => ({ polledOk: true, lastRefreshAt: 0, size: 1 }),
}));

const { runTurnLoop, NARRATION_HOLD_CHARS } = await import("./runTurnLoop");
const { ToolRoundHandoff } = await import("$lib/chat/server/endpoints/openai/calculateTool");
const { screenOutputStream } = await import("$lib/chat/server/textGeneration/screenStream");

type Chunk = TextGenerationStreamOutputSimplified;
const text = (t: string): Chunk => ({ token: { id: 0, text: t, logprob: 0, special: false }, generated_text: null, details: null });
const call = (id: string): Chunk => ({
	token: { id: 1, text: "", logprob: 0, special: true },
	generated_text: null,
	details: null,
	toolCalls: [{ id, name: "set_note", arguments: '{"text":"tides"}' }],
});

function gate() {
	let open!: () => void;
	const opened = new Promise<void>((r) => (open = r));
	return { open, opened };
}

/** Lets every pending promise chain run: Pi, the kit and the stream reader all hop through several. */
const settle = () => new Promise((r) => setTimeout(r, 20));

/** A kit whose one tool writes something, so a call that starts is a write the person never saw. */
function writeKit(ran: string[], extra: Partial<NativeToolKit> = {}): NativeToolKit {
	return {
		label: "test",
		definitions: [
			{
				type: "function",
				function: { name: "set_note", description: "Sets a note.", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
			},
		],
		async run(c: StreamedToolCall) {
			ran.push(c.id);
			return { content: "saved", mcpCall: { server: "notes", tool: "set_note", outcome: "ok", ms: 1 } };
		},
		...extra,
	};
}

/** Round 1 writes `opening`, then waits on `hold` before it calls the tool; every later round answers. */
function scripted(opening: string, hold: Promise<void>) {
	const sent: unknown[] = [];
	const attempt = async (_m: unknown, choice: unknown) => {
		sent.push(choice);
		if (sent.length > 1) return (async function* () { yield text("Done."); })();
		return (async function* () {
			yield text(opening);
			await hold;
			yield call("c1");
		})();
	};
	return { sent, attempt };
}

describe("a tool loop whose reader stops starts no tool call and sends no request afterwards", () => {
	it("the reader returns the stream mid-round, before the round's call arrives", async () => {
		const ran: string[] = [];
		const hold = gate();
		const { sent, attempt } = scripted("Let me look that up. ", hold.opened);
		const out = await runTurnLoop({ messages: [{ role: "user", content: "q" }], attempt: attempt as never, kit: writeKit(ran) });

		// The round's text is held until the round ends, so the reader is left waiting on a read in flight.
		const reading = out.next();
		await settle();
		await out.return();
		hold.open();
		await settle();
		await reading;

		expect(ran, "a tool call ran after the reader stopped").toEqual([]);
		expect(sent).toHaveLength(1);
	});

	it("the reader returns while a read is in flight and the call's confirmation is still open, and the person then says yes", async () => {
		const ran: string[] = [];
		const answered = gate();
		const confirmShown = gate();
		const kit = writeKit(ran, {
			async *beforeRun() {
				yield { agentConfirm: { id: "c1" } } as never;
				confirmShown.open();
				await answered.opened;
				yield { agentConfirmResult: { id: "c1", approved: true } } as never;
			},
		});
		const { sent, attempt } = scripted("I'll save that. ", Promise.resolve());
		const out = await runTurnLoop({ messages: [{ role: "user", content: "q" }], attempt: attempt as never, kit });

		for (;;) {
			const { value } = await out.next();
			if (value && "agentConfirm" in value) break;
		}
		await confirmShown.opened;
		// A read in flight: return() on a plain generator would wait behind it until Pi's next event.
		const reading = out.next();
		await out.return();
		answered.open();
		await settle();
		await reading;

		expect(ran, "the confirmed call ran after the reader stopped").toEqual([]);
		expect(sent).toHaveLength(1);
	});

	it("output screening blocks the round's text and leaves while it is still reading ahead", async () => {
		const ran: string[] = [];
		const hold = gate();
		// Past the narration hold, so the text streams as the answer and reaches the screen before the call.
		const { sent, attempt } = scripted("Here is how to do the forbidden thing. ".repeat(Math.ceil(NARRATION_HOLD_CHARS / 30)), hold.opened);
		const answerStop = new AbortController();
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "q" }],
			attempt: attempt as never,
			kit: writeKit(ran),
			retry: { signal: answerStop.signal },
		});
		// textGeneration's shape: the loop's tokens as stream updates, read by a generator of its own.
		async function* asUpdates(): AsyncGenerator<MessageUpdate> {
			for await (const o of out) if (!o.token.special && o.token.text) yield { type: MessageUpdateType.Stream, token: o.token.text };
		}
		const screened = screenOutputStream(asUpdates(), {
			screen: async () => ({ blocked: true, kind: "content_policy" as const }),
			onLeaveEarly: () => answerStop.abort(),
		});
		for await (const _ of screened) void _;
		hold.open();
		await settle();

		expect(ran, "a tool call ran after the screen withheld the answer").toEqual([]);
		expect(sent).toHaveLength(1);
	});
});

async function* rounds(...chunks: Chunk[]): AsyncGenerator<Chunk, void, void> {
	for (const c of chunks) yield c;
}

describe("the tool loop's last answer keeps what the endpoint said about it", () => {
	it("an answer cut at the length limit after a tool round reaches the turn marked truncated", async () => {
		let n = 0;
		const cut: Chunk = { token: { id: -1, text: "", logprob: 0, special: true }, generated_text: "The total is", details: null };
		Object.assign(cut, { truncated: true });
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "q" }],
			attempt: (async () => (n++ === 0 ? rounds(call("c1")) : rounds(text("The total is"), cut))) as never,
			kit: writeKit([]),
		});
		const outputs: Chunk[] = [];
		for await (const o of out) outputs.push(o);
		const last = outputs.find((o) => o.generated_text);
		expect(last?.generated_text).toBe("The total is");
		expect((last as { truncated?: boolean } | undefined)?.truncated, "the length notice has nothing to go on").toBe(true);
	});
});

describe("an answer asked for again after it was lost in reasoning keeps what the endpoint said about it", () => {
	it("the second ask cut at the length limit reaches the turn marked truncated", async () => {
		let n = 0;
		const cut: Chunk = { token: { id: -1, text: "", logprob: 0, special: true }, generated_text: "The total is", details: null };
		Object.assign(cut, { truncated: true });
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "q" }],
			attempt: (async () => {
				const i = n++;
				if (i === 0) return rounds(call("c1"));
				if (i === 1) return rounds(text("<think>Draft: the total is 4.</think>"));
				return rounds(text("The total is"), cut);
			}) as never,
			kit: writeKit([]),
		});
		const outputs: Chunk[] = [];
		for await (const o of out) outputs.push(o);
		expect(n, "the lost answer was not asked for again").toBe(3);
		const last = outputs.find((o) => o.generated_text);
		expect(last?.generated_text).toContain("The total is");
		expect((last as { truncated?: boolean } | undefined)?.truncated, "the length notice has nothing to go on").toBe(true);
	});
});

describe("a rate-limited lane hands its transcript on at the round it reached", () => {
	it("a lane that resumed at round 2 and is rate-limited on its next request hands off at round 3", async () => {
		let n = 0;
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "q" }],
			attempt: (async () => {
				if (n++ === 0) return rounds(call("c1"));
				throw Object.assign(new Error("rate limited"), { status: 429 });
			}) as never,
			kit: writeKit([]),
			maxRounds: 5,
			resumeRound: 2,
			retry: { hedgeAfterMs: null, policy: { maxAttempts: 1, baseMs: 0, maxMs: 0, reserveMs: 0 } },
		});
		let failure: unknown;
		try {
			for await (const _ of out) void _;
		} catch (e) {
			failure = e;
		}
		expect(failure).toBeInstanceOf(ToolRoundHandoff);
		expect((failure as InstanceType<typeof ToolRoundHandoff>).round).toBe(3);
	});
});

describe("the files a turn's calls wrote reach the answer as files", () => {
	const answered = async () => {
		const sent: unknown[] = [];
		const attempt = async (_m: unknown, choice: unknown) => {
			sent.push(choice);
			if (sent.length > 1) return (async function* () { yield text("Here is your file."); })();
			return (async function* () { yield call("c1"); })();
		};
		return attempt;
	};

	it("saves what the kit hands back and yields one agentFile per saved file, before the answer's last chunk", async () => {
		const bytes = new TextEncoder().encode("a,b\n1,2\n");
		const saved: File[][] = [];
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "write me a csv" }],
			attempt: (await answered()) as never,
			kit: writeKit([], { handBack: async () => [{ agentPath: "out/data.csv", bytes }] }),
			saveFiles: async (files) => {
				saved.push(files);
				return files.map((f) => ({ type: "hash" as const, value: "f".repeat(64), mime: f.type, name: f.name }));
			},
		});
		const chunks: Chunk[] = [];
		for await (const c of out) chunks.push(c);

		expect(saved).toHaveLength(1);
		expect(saved[0][0].name).toBe("data.csv");
		expect(saved[0][0].type).toBe("text/csv");
		expect(new Uint8Array(await saved[0][0].arrayBuffer())).toEqual(bytes);
		const fileAt = chunks.findIndex((c) => c.agentFile);
		expect(chunks[fileAt]?.agentFile).toEqual({ name: "data.csv", sha: "f".repeat(64), mime: "text/csv", agentPath: "out/data.csv" });
		expect(fileAt).toBeLessThan(chunks.findIndex((c) => c.generated_text !== null));
	});

	it("a file the save refused is left off the answer, and the others keep their own paths", async () => {
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "write me two files" }],
			attempt: (await answered()) as never,
			kit: writeKit([], {
				handBack: async () => [
					{ agentPath: "chart.png", bytes: new Uint8Array([1]) },
					{ agentPath: "out/data.csv", bytes: new Uint8Array([2]) },
				],
			}),
			saveFiles: async () => [undefined, { type: "hash" as const, value: "e".repeat(64), mime: "text/csv", name: "data.csv" }],
		});
		const chunks: Chunk[] = [];
		for await (const c of out) chunks.push(c);
		expect(chunks.filter((c) => c.agentFile).map((c) => c.agentFile?.agentPath)).toEqual(["out/data.csv"]);
		expect(chunks.at(-1)?.generated_text).toContain("Here is your file.");
	});

	it("a save that fails costs the files, never the answer", async () => {
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "write me a csv" }],
			attempt: (await answered()) as never,
			kit: writeKit([], { handBack: async () => [{ agentPath: "a.txt", bytes: new Uint8Array([97]) }] }),
			saveFiles: async () => {
				throw new Error("storage down");
			},
		});
		const chunks: Chunk[] = [];
		for await (const c of out) chunks.push(c);
		expect(chunks.some((c) => c.agentFile)).toBe(false);
		expect(chunks.at(-1)?.generated_text).toContain("Here is your file.");
	});
});

describe("each tool call reaches the live log as it starts and as it ends, before the answer", () => {
	const roundThenAnswer = (calls: Chunk) => {
		let n = 0;
		return async () => (n++ ? (async function* () { yield text("Saved it."); })() : (async function* () { yield calls; })());
	};

	it("a call's start, then its end with how long it ran, both before the answer's first word", async () => {
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "note this" }],
			attempt: roundThenAnswer(call("c1")) as never,
			kit: writeKit([]),
		});
		const chunks: Chunk[] = [];
		for await (const c of out) chunks.push(c);
		const steps = chunks.flatMap((c, i) => (c.toolProgress ? [{ i, ...c.toolProgress }] : []));
		expect(steps.map(({ i: _i, ms, ...rest }) => ({ ...rest, ended: ms !== undefined }))).toEqual([
			{ n: 1, tool: "set_note", ended: false },
			{ n: 1, tool: "set_note", ended: true },
		]);
		const answerAt = chunks.findIndex((c) => c.token.text.includes("Saved"));
		expect(steps.at(-1)!.i, "the step's end came after the answer started").toBeLessThan(answerAt);
	});

	it("a web search is left to its own numbered rows and sends no tool step", async () => {
		const search: Chunk = { ...call("s1"), toolCalls: [{ id: "s1", name: "web_search", arguments: '{"query":"tides"}' }] };
		const kit = writeKit([], {
			definitions: [{ type: "function", function: { name: "web_search", description: "Searches.", parameters: { type: "object", properties: { query: { type: "string" } } } } }],
			run: async () => ({ content: "no results" }),
		});
		const out = await runTurnLoop({ messages: [{ role: "user", content: "look it up" }], attempt: roundThenAnswer(search) as never, kit });
		const chunks: Chunk[] = [];
		for await (const c of out) chunks.push(c);
		expect(chunks.some((c) => c.token.text.includes("Saved")), "the turn never answered").toBe(true);
		expect(chunks.filter((c) => c.toolProgress)).toEqual([]);
	});
});

describe("a turn a card parked picks up where it stopped when the task runs again", () => {
	it("the card that parks the turn is handed the rounds before its own, and the round it stopped at", async () => {
		const parkedWith: unknown[] = [];
		let n = 0;
		const kit = writeKit([], {
			async *beforeRun(calls: StreamedToolCall[], paused?: () => unknown) {
				// The first call runs; the second parks the turn.
				if (calls[0]?.id === "c2") parkedWith.push(paused?.());
				yield* [];
			},
			endsTurn: (id: string) => id === "c2",
		});
		const out = await runTurnLoop({
			messages: [{ role: "system", content: "sys" }, { role: "user", content: "q" }],
			attempt: (async () => (n++ === 0 ? rounds(text("Looking. "), call("c1")) : rounds(call("c2")))) as never,
			kit,
			maxRounds: 10,
		});
		for await (const _ of out) void _;
		expect(parkedWith).toHaveLength(1);
		const saved = parkedWith[0] as { messages: { role: string; tool_call_id?: string; tool_calls?: { id: string }[] }[]; round: number };
		// Round 0 (the first call and its result) is kept; round 1, the one the card stopped, is the resumed call.
		expect(saved.round).toBe(1);
		expect(saved.messages.map((m) => m.role)).toEqual(["assistant", "tool"]);
		expect(saved.messages[0]?.tool_calls?.[0]?.id).toBe("c1");
		expect(saved.messages[1]?.tool_call_id).toBe("c1");
	});

	it("a card that parks the turn ends it even when the same round made other calls: no call after it runs and no further round is sent", async () => {
		const ran: string[] = [];
		let requests = 0;
		const kit = writeKit(ran, {
			async *beforeRun() {
				yield* [];
			},
			endsTurn: (id: string) => id === "c1",
		});
		const both: Chunk = {
			...call("c1"),
			toolCalls: [
				{ id: "c0", name: "set_note", arguments: '{"text":"sun"}' },
				{ id: "c1", name: "set_note", arguments: '{"text":"tides"}' },
				{ id: "c2", name: "set_note", arguments: '{"text":"moon"}' },
			],
		};
		const out = await runTurnLoop({
			messages: [{ role: "system", content: "sys" }, { role: "user", content: "q" }],
			attempt: (async () =>
				requests++ === 0
					? (async function* () {
							yield both;
						})()
					: (async function* () {
							yield text("The confirmation was declined, so nothing was written.");
						})()) as never,
			kit,
			maxRounds: 10,
		});
		const chunks: Chunk[] = [];
		for await (const c of out) chunks.push(c);
		expect(requests, "a round was sent after the card parked the turn").toBe(1);
		expect(chunks.some((c) => c.token.text.includes("declined")), "text after the card was written").toBe(false);
		// A parallel round clears every call before any runs, so neither call beside the card runs here: the resumed
		// turn makes them after the person answers, each exactly once.
		expect(ran, "a call beside the parked one ran in the turn the card ended").toEqual([]);
	});

	it("a card that parks a round of several calls saves them all in order, with the result of each that ran before it", async () => {
		const ran: string[] = [];
		const parkedWith: unknown[] = [];
		const kit = writeKit(ran, {
			// One call at a time, so the call before the card has run when the card parks the turn.
			sequentialTools: ["set_note"],
			async *beforeRun(calls: StreamedToolCall[], paused?: () => unknown) {
				if (calls[0]?.id === "c1") parkedWith.push(paused?.());
				yield* [];
			},
			endsTurn: (id: string) => id === "c1",
		});
		const three: Chunk = {
			...call("c1"),
			toolCalls: [
				{ id: "c0", name: "set_note", arguments: '{"text":"sun"}' },
				{ id: "c1", name: "set_note", arguments: '{"text":"tides"}' },
				{ id: "c2", name: "set_note", arguments: '{"text":"moon"}' },
			],
		};
		const out = await runTurnLoop({
			messages: [{ role: "system", content: "sys" }, { role: "user", content: "q" }],
			attempt: (async () => (async function* () { yield three; })()) as never,
			kit,
			maxRounds: 10,
		});
		for await (const _ of out) void _;
		expect(ran, "only the call before the card runs; the one after it waits for the answer").toEqual(["c0"]);
		const saved = parkedWith[0] as { parkedRound?: { calls: { name: string; arguments: string; result?: string }[]; card: number } };
		expect(saved.parkedRound).toEqual({
			calls: [
				{ name: "set_note", arguments: '{"text":"sun"}', result: "saved" },
				{ name: "set_note", arguments: '{"text":"tides"}' },
				{ name: "set_note", arguments: '{"text":"moon"}' },
			],
			card: 1,
		});
	});

	it("the resumed turn makes the whole parked round: the card's call, the call after it, and the result of the call before it without running it again", async () => {
		const ran: string[] = [];
		const sent: { role: string; content?: unknown; tool_calls?: { function: { arguments: string } }[] }[][] = [];
		const asked: string[] = [];
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "q" }],
			attempt: (async (msgs: never) => {
				sent.push(msgs);
				return rounds(text("All three notes are saved."));
			}) as never,
			kit: writeKit(ran, {
				async *beforeRun(calls: StreamedToolCall[]) {
					asked.push(...calls.map((c) => c.arguments));
					yield* [];
				},
				firstRoundCalls: [{ id: "resume-1", name: "set_note", arguments: '{"text":"tides"}' }],
				pausedRounds: {
					messages: [],
					round: 0,
					parkedRound: {
						calls: [
							{ name: "set_note", arguments: '{"text":"sun"}', result: "saved earlier" },
							{ name: "set_note", arguments: '{"text":"tides"}' },
							{ name: "set_note", arguments: '{"text":"moon"}' },
						],
						card: 1,
					},
				},
			}),
			maxRounds: 10,
		});
		for await (const _ of out) void _;
		// The card's call and the call after it run once each; the call before it ran in the parked turn.
		expect(ran.length).toBe(2);
		expect(ran[0]).toBe("resume-1");
		expect(ran[1]).toMatch(/^parked-2-/);
		// Two server rounds: the card's call with the saved result of the call before it, then the call that never ran.
		const replay = sent[0] ?? [];
		expect(replay.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "assistant", "tool"]);
		expect(replay[1]?.tool_calls?.map((c) => c.function.arguments)).toEqual(['{"text":"sun"}', '{"text":"tides"}']);
		expect(replay[4]?.tool_calls?.map((c) => c.function.arguments)).toEqual(['{"text":"moon"}']);
		expect(replay[2]?.content, "the call that ran before the card is answered from its saved result").toBe("saved earlier");
		expect(asked, "the call that ran before the card was asked about again").not.toContain('{"text":"sun"}');
	});

	it("a call the resumed turn makes that parks on its own card saves the card's call and the earlier result as run, so a second resume runs neither again", async () => {
		const ran: string[] = [];
		const parkedWith: unknown[] = [];
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "q" }],
			attempt: (async () => rounds(text("Done."))) as never,
			kit: writeKit(ran, {
				async *beforeRun(calls: StreamedToolCall[], paused?: () => unknown) {
					if (calls[0]?.arguments === '{"text":"moon"}') parkedWith.push(paused?.());
					yield* [];
				},
				endsTurn: (id: string) => id.startsWith("parked-2-"),
				firstRoundCalls: [{ id: "resume-1", name: "set_note", arguments: '{"text":"tides"}' }],
				pausedRounds: {
					messages: [],
					round: 0,
					parkedRound: {
						calls: [
							{ name: "set_note", arguments: '{"text":"sun"}', result: "saved earlier" },
							{ name: "set_note", arguments: '{"text":"tides"}' },
							{ name: "set_note", arguments: '{"text":"moon"}' },
						],
						card: 1,
					},
				},
			}),
			maxRounds: 10,
		});
		for await (const _ of out) void _;
		expect(ran, "the card's call runs once; the call that parks waits").toEqual(["resume-1"]);
		const saved = parkedWith[0] as { messages: { role: string; content?: unknown }[]; parkedRound?: { calls: { arguments: string; result?: string }[]; card: number } };
		// The round before the new card, with both results, is in the saved turn; the new card's round is only itself.
		expect(saved.messages.filter((m) => m.role === "tool").map((m) => m.content)).toEqual(["saved earlier", "saved"]);
		expect(saved.parkedRound).toEqual({ calls: [{ name: "set_note", arguments: '{"text":"moon"}' }], card: 0 });
	});

	it("a turn parked after a round of only reasoning ends at the card: no answer is asked for again without tools", async () => {
		let requests = 0;
		const kit = writeKit([], {
			async *beforeRun() {
				yield* [];
			},
			endsTurn: (id: string) => id === "c1",
		});
		const out = await runTurnLoop({
			messages: [{ role: "system", content: "sys" }, { role: "user", content: "q" }],
			attempt: (async () =>
				requests++ === 0
					? (async function* () {
							yield text("<think>I will save the note.</think>");
							yield call("c1");
						})()
					: (async function* () {
							yield text("The results don't include the note, so I can't report it.");
						})()) as never,
			kit,
			maxRounds: 10,
		});
		const chunks: Chunk[] = [];
		for await (const c of out) chunks.push(c);
		// The resumed turn writes this answer; a second ask here writes one the resumed turn then has to race.
		expect(requests, "an answer was asked for again after the card parked the turn").toBe(1);
		expect(chunks.some((c) => (c.generated_text ?? c.token.text).includes("can't report")), "text after the card was written").toBe(false);
	});

	it("the resumed turn sends the saved rounds after the prompt, makes the card's call first, and counts rounds on from them", async () => {
		const ran: string[] = [];
		const sent: { role: string }[][] = [];
		const saved = [
			{ role: "assistant" as const, content: "", tool_calls: [{ id: "c1", type: "function" as const, function: { name: "set_note", arguments: '{"text":"a"}' } }] },
			{ role: "tool" as const, tool_call_id: "c1", content: "saved" },
		];
		const out = await runTurnLoop({
			messages: [{ role: "user", content: "q" }],
			attempt: (async (msgs: { role: string }[]) => {
				sent.push(msgs);
				return rounds(text("Both notes are saved."));
			}) as never,
			kit: writeKit(ran, {
				firstRoundCalls: [{ id: "resume-1", name: "set_note", arguments: '{"text":"b"}' }],
				pausedRounds: { messages: saved, round: 1 },
			}),
			maxRounds: 10,
		});
		const chunks: Chunk[] = [];
		for await (const c of out) chunks.push(c);
		expect(ran).toEqual(["resume-1"]);
		expect(sent).toHaveLength(1);
		// prompt, the saved round, then the resumed call and its result.
		expect(sent[0]?.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "tool"]);
		expect(chunks.some((c) => c.token.text.includes("Both notes are saved"))).toBe(true);
	});

	it("a lane continuing a resumed turn's loop does not send the saved rounds twice or make the call again", async () => {
		const ran: string[] = [];
		const sent: { role: string }[][] = [];
		const out = await runTurnLoop({
			// The transcript the lane before handed on already holds the saved rounds and the resumed call.
			messages: [{ role: "user", content: "q" }, { role: "assistant", content: "carried" }],
			promptLength: 1,
			resumeRound: 3,
			attempt: (async (msgs: { role: string }[]) => {
				sent.push(msgs);
				return rounds(text("Done."));
			}) as never,
			kit: writeKit(ran, {
				firstRoundCalls: [{ id: "resume-1", name: "set_note", arguments: '{"text":"b"}' }],
				pausedRounds: { messages: [{ role: "assistant", content: "carried" }], round: 1 },
			}),
			maxRounds: 10,
		});
		for await (const _ of out) void _;
		expect(ran).toEqual([]);
		expect(sent[0]?.map((m) => m.role)).toEqual(["user", "assistant"]);
	});
});
