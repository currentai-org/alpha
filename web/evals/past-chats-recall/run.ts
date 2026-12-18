/**
 * Past-chat recall: can the model answer questions about the person's earlier chats with the tools a
 * signed-in turn offers? Runs QUESTIONS (corpus.ts) against the synthetic history, through the same
 * system prompt (nativeSystemPrompt), tool kit (nativeToolKit) and past-chat search
 * (searchPastChats) a real turn uses. Only the history comes from corpus.ts instead of the database.
 *
 * The loop matches a native turn's: up to three rounds that may call a tool, then a closing round
 * with tool_choice "none" and the closing message (closingRound). Answers are graded by string match
 * against each question's gold spellings, so the score needs no judge model. The answer stays free
 * text, since the free-text answer is the thing under test.
 *
 * Every model call is cached on disk by a hash of its request, so a rerun only pays for requests that
 * changed. Results and the cache go under web/.cache, which git ignores.
 *
 * Needs MISTRAL_CHAT_BASE_URL and MISTRAL_CHAT_API_KEY, plus MISTRAL_CHAT_MODEL_MAP when the host names
 * the models differently:
 *
 *   pnpm eval:past-chats [--models mistral-medium-2604,mistral-large-2512] [--trials 3] [--only late-car]
 */
import "../../scripts/setups/harnessEnv"; // first: strips blank scaffold env so `??` reads defaults
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { nativeSystemPrompt } from "$lib/chat/server/textGeneration/native";
import { nativeToolKit } from "$lib/chat/server/textGeneration/nativeTools";
import { searchPastChats } from "$lib/chat/server/rag/pastChats";
import { fenceToolTurn } from "$lib/chat/server/textGeneration/grounding";
import { todayLine } from "$lib/chat/server/textGeneration/datetimeTool";
import { closingRound } from "$lib/chat/server/endpoints/openai/calculateTool";
import { NO_SUCH_CHAT } from "$lib/chat/server/rag/pastChatBrowse";
import { QUESTIONS, buildCorpus, grade, type RecallQuestion } from "./corpus";

const TOOL_ROUNDS = 3;
const MAX_TOKENS = 800;
const OWNER = { userId: "eval-person", currentConversationId: "eval-current" };

function arg(name: string, fallback: string): string {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const models = arg("models", "mistral-medium-2604,mistral-large-2512").split(",");
const trials = Number(arg("trials", "3"));
const only = arg("only", "");
const concurrency = Number(arg("concurrency", "3"));
const outDir = arg("out", ".cache/past-chats-recall");
// --web-first: the turn a signed-in person gets when the search gate sends their message to the web
// before round 1. The server's web search takes round 0 and returns pages that say nothing about this
// person (stubbed: no network, no cost).
const webFirst = process.argv.includes("--web-first");
// --catalog-first: the turn where the server searches the catalog before round 1 and it holds nothing on
// the question.
const catalogFirst = process.argv.includes("--catalog-first");
const cacheDir = join(outDir, "cache");
mkdirSync(cacheDir, { recursive: true });

const baseUrl = process.env.MISTRAL_CHAT_BASE_URL;
const apiKey = process.env.MISTRAL_CHAT_API_KEY;
if (!baseUrl || !apiKey) {
	console.error("MISTRAL_CHAT_BASE_URL and MISTRAL_CHAT_API_KEY are required; see the header.");
	process.exit(2);
}
// Our model ids as the router names them, as the chat lane maps them.
const wireName = new Map(
	(process.env.MISTRAL_CHAT_MODEL_MAP ?? "")
		.split(",")
		.map((pair) => pair.split("=").map((s) => s.trim()))
		.filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1])
);

// Midnight UTC today: the corpus dates and the system prompt's date agree.
const now = new Date();
const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
const corpus = buildCorpus(today);
const corpusHash = createHash("sha256").update(JSON.stringify(corpus)).digest("hex").slice(0, 12);

type Msg = { role: string; content?: string | null; tool_calls?: unknown; tool_call_id?: string };

/** A delta's content as text. Mistral Large 3 sends a citation as a `{type: "reference"}` part, which
 *  the app writes back as `[n]` (openAIChatToTextGenerationStream.ts); the router's non-streamed reply
 *  keeps only the text after the last such part, so this streams the way the app does. */
function partsText(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	let text = "";
	for (const part of value as { type?: string; text?: unknown; reference_ids?: unknown }[]) {
		if (typeof part === "string") text += part;
		else if (part?.type === "reference" && Array.isArray(part.reference_ids)) text += part.reference_ids.map((id) => `[${id}]`).join("");
		else if (part?.type === "text" && typeof part.text === "string") text += part.text;
	}
	return text;
}

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

/** Reads an SSE chat completion into one message. */
async function readStream(res: Response): Promise<{ message: Msg; finish: string; usage: unknown }> {
	const text = await res.text();
	let content = "";
	let finish = "";
	let usage: unknown;
	const calls: ToolCall[] = [];
	for (const line of text.split("\n")) {
		if (!line.startsWith("data: {")) continue;
		const chunk = JSON.parse(line.slice(6)) as {
			choices?: { delta?: { content?: unknown; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[];
			usage?: unknown;
		};
		if (chunk.usage) usage = chunk.usage;
		const choice = chunk.choices?.[0];
		if (!choice) continue;
		if (choice.finish_reason) finish = choice.finish_reason;
		content += partsText(choice.delta?.content);
		for (const d of choice.delta?.tool_calls ?? []) {
			const i = d.index ?? calls.length;
			calls[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
			if (d.id) calls[i].id = d.id;
			if (d.function?.name) calls[i].function.name += d.function.name;
			if (d.function?.arguments) calls[i].function.arguments += d.function.arguments;
		}
	}
	const message: Msg = { role: "assistant", content, ...(calls.length ? { tool_calls: calls.filter(Boolean) } : {}) };
	return { message, finish, usage };
}

/** `trial` joins the cache key, so each trial keeps its own file; the fence makes its request differ. */
async function complete(body: object, trial: number): Promise<{ message: Msg; finish: string; usage: unknown }> {
	const key = createHash("sha256").update(JSON.stringify({ body, trial, stream: true })).digest("hex");
	const file = join(cacheDir, `${key}.json`);
	if (existsSync(file) && !process.env.RECALL_NOCACHE) return JSON.parse(readFileSync(file, "utf8"));
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(`${baseUrl}/chat/completions`, {
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
			signal: AbortSignal.timeout(120_000),
		});
		if (res.ok) {
			const out = await readStream(res);
			writeFileSync(file, JSON.stringify(out));
			return out;
		}
		if ((res.status === 429 || res.status >= 500) && attempt < 4) {
			await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
			continue;
		}
		throw new Error(`${res.status} ${await res.text()}`);
	}
}

interface Run {
	question: string;
	kind: string;
	model: string;
	trial: number;
	pass: boolean;
	answer: string;
	finish: string;
	queries: string[];
	/** Whether the answer reached the model: every chat the question needs came back from a search or
	 *  a read_chat_window and, where the answer is a value written in a chat (late, dated), that value
	 *  was in what came back. A spread answer is computed from two chats and appears in neither, so
	 *  there the chats alone decide. False with a failed answer is a search miss; true is a reading miss. */
	answerRetrieved: boolean;
	rounds: number;
	ms: number;
}

async function runOne(q: RecallQuestion, model: string, trial: number): Promise<Run> {
	const started = Date.now();
	// Random in a live turn. Here it is fixed per question and trial: a rerun still hits the disk cache, and no
	// two trials send the same request, which a caching gateway would answer with one reply.
	const fence = `Q_${createHash("sha256").update(`${q.id} ${trial}`).digest("hex").slice(0, 8)}`;
	const system = nativeSystemPrompt({
		modelId: model,
		fence,
		today: todayLine("UTC", new Date(today.getTime() + 12 * 3_600_000)),
		web: webFirst,
		account: { loginOffered: true, signedIn: true, pastChats: true },
	});
	const returned: string[] = [];
	const returnedChats = new Set<string>();
	const kit = nativeToolKit({
		locals: undefined,
		web: webFirst,
		...(webFirst ? { preSearch: { query: q.question } } : {}),
		...(catalogFirst ? { searchDocumentsFirst: q.question } : {}),
		pastChats: OWNER,
		engines: {
			web: (async (query: string) => ({
				query,
				asOf: today.toISOString(),
				relevanceVerified: true,
				merged: [1, 2, 3].map((i) => ({
					title: `General guide ${i}`,
					url: `https://guide.example/${i}`,
					snippet: `General advice on the subject of "${query}": typical values and how people usually choose. It says nothing about any one person.`,
					engine: "Wikipedia" as const,
				})),
			})) as never,
			catalog: (async () => null) as never,
			pastChats: async (query, owner, startAt) => {
				const r = await searchPastChats(query, owner, startAt, async () => corpus);
				for (const s of r?.sources ?? []) {
					returned.push(s.snippet ?? "");
					returnedChats.add(s.url.split("/").pop() ?? "");
				}
				return r;
			},
			pastChatsRead: async () => corpus,
		},
	});
	const messages: Msg[] = [
		{ role: "system", content: system },
		{ role: "user", content: fenceToolTurn(q.question, fence, false) },
	];
	const queries: string[] = [];
	let answer = "";
	let finish = "";
	let rounds = 0;
	let startRound = 0;
	if (kit.firstRoundCalls?.length) {
		// The server's own round, as runTurnLoop runs it: its calls and results join the messages and it
		// counts against the turn's rounds.
		messages.push({
			role: "assistant",
			content: "",
			tool_calls: kit.firstRoundCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })),
		} as never);
		for (const c of kit.firstRoundCalls) messages.push({ role: "tool", tool_call_id: c.id, content: (await kit.run(c)).content });
		startRound = 1;
	}
	for (let round = startRound; round <= TOOL_ROUNDS; round++) {
		rounds = round + 1;
		const choice = round < TOOL_ROUNDS ? "auto" : "none";
		const body = {
			model: wireName.get(model) ?? model,
			temperature: 0,
			max_tokens: MAX_TOKENS,
			messages: closingRound(messages as never, choice),
			tools: kit.definitions,
			tool_choice: choice,
		};
		const { message, finish: fr } = await complete(body, trial);
		finish = fr;
		const calls = (message.tool_calls ?? []) as { id: string; function: { name: string; arguments: string } }[];
		if (!calls.length || choice === "none") {
			answer = message.content ?? "";
			break;
		}
		messages.push({ role: "assistant", content: message.content ?? "", tool_calls: message.tool_calls });
		for (const c of calls) {
			if (c.function.name === "search_past_chats") {
				try {
					queries.push(String(JSON.parse(c.function.arguments).query ?? ""));
				} catch {
					queries.push("(unparsable)");
				}
			}
			const r = await kit.run({ id: c.id, name: c.function.name, arguments: c.function.arguments });
			if (c.function.name === "list_chats" || c.function.name === "read_chat_window") {
				queries.push(`${c.function.name}(${c.function.arguments})`);
				returned.push(r.content);
				if (c.function.name === "read_chat_window" && r.content !== NO_SUCH_CHAT) {
					try {
						returnedChats.add(String(JSON.parse(c.function.arguments).chat_id ?? "").split("/").pop() ?? "");
					} catch {
						// An unparsable call read nothing.
					}
				}
			}
			messages.push({ role: "tool", tool_call_id: c.id, content: r.content });
		}
	}
	return {
		question: q.id,
		kind: q.kind,
		model,
		trial,
		pass: grade(q, answer),
		answer,
		finish,
		queries,
		answerRetrieved: q.goldChats.every((c) => returnedChats.has(c)) && (q.kind === "spread" || grade(q, returned.join("\n"))),
		rounds,
		ms: Date.now() - started,
	};
}

async function pool<T>(jobs: (() => Promise<T>)[], n: number): Promise<T[]> {
	const out: T[] = new Array(jobs.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: n }, async () => {
			while (next < jobs.length) {
				const i = next++;
				out[i] = await jobs[i]();
			}
		})
	);
	return out;
}

const questions = QUESTIONS.filter((q) => !only || only.split(",").includes(q.id));
// A request that errors or times out is a failed run with finish "error", so one slow reply cannot
// abort the batch; a rerun retries it, since only completed requests are cached.
const settle = (q: RecallQuestion, m: string, t: number) => async (): Promise<Run> => {
	const started = Date.now();
	try {
		return await runOne(q, m, t);
	} catch (error) {
		console.error(`${m} ${q.id} trial ${t}: ${String(error)}`);
		return { question: q.id, kind: q.kind, model: m, trial: t, pass: false, answer: "", finish: "error", queries: [], answerRetrieved: false, rounds: 0, ms: Date.now() - started };
	}
};
const jobs = models.flatMap((m) => questions.flatMap((q) => Array.from({ length: trials }, (_, t) => settle(q, m, t))));
const t0 = Date.now();
const runs = await pool(jobs, concurrency);
const wallS = Math.round((Date.now() - t0) / 1000);

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outFile = join(outDir, `run-${stamp}.json`);
writeFileSync(outFile, JSON.stringify({ today: today.toISOString(), corpusHash, models, trials, runs }, null, 1));

const pct = (k: number, n: number) => `${k}/${n} (${Math.round((100 * k) / n)}%)`;
console.log(`corpus ${corpusHash} · ${questions.length} questions × ${trials} trials · wall ${wallS}s`);
for (const m of models) {
	const mine = runs.filter((r) => r.model === m);
	const line = ["late", "dated", "spread"]
		.map((k) => {
			const rs = mine.filter((r) => r.kind === k);
			return rs.length ? `${k} ${pct(rs.filter((r) => r.pass).length, rs.length)}` : "";
		})
		.filter(Boolean)
		.join(" · ");
	const failed = mine.filter((r) => !r.pass);
	const searchMiss = failed.filter((r) => !r.answerRetrieved).length;
	const noSearch = mine.filter((r) => !r.queries.length).length;
	const cut = mine.filter((r) => r.finish === "length").length;
	const errored = mine.filter((r) => r.finish === "error").length;
	console.log(
		`${m}: ${pct(mine.filter((r) => r.pass).length, mine.length)} · ${line} · of ${failed.length} fails, ${searchMiss} search misses and ${failed.length - searchMiss} reading misses · no search ${noSearch} · cut by max_tokens ${cut} · errored ${errored}`
	);
}
for (const r of runs.filter((r) => !r.pass)) {
	console.log(`fail ${r.model} ${r.question} t${r.trial} retrieved=${r.answerRetrieved} q=${JSON.stringify(r.queries)} :: ${r.answer.replace(/\s+/g, " ").slice(0, 160)}`);
}
console.log(`results: ${outFile}`);
