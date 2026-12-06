/**
 * The guard conformance suite (guardContracts.ts), run against today's chat loop on the request path.
 *
 * The adapter below drives the real POST /chat/conversation/[id] handler with a real multipart body,
 * against real Postgres (the `server-stateful` project), and the real endpointOai talking HTTP to a
 * scripted model on loopback (fakeModel.ts). What it fakes is the network edge only: the input and
 * output classifier verdicts, the web search engine, the CSAM hash scanner, the review-plane report
 * and the title model. Every guard's own decision logic, the route's wiring of it, the tool loop and
 * persistence run as they do in production.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "bson";
import type { ConfirmCard, CsamVerdict, Fakes, LoopAdapter, ModelScript, ScreenVerdict, TurnInput, TurnResult } from "./loopAdapter";
import { startFakeModel, type FakeModelServer, type ModelRequest, type ModelRound } from "./fakeModel";
import { defineGuardConformance, toolCallsFrom } from "./guardContracts";

const MISTRAL = "mistral-large-2512";

// The live fakes for the turn in flight, read by the mocks below.
const h = vi.hoisted(() => ({
	fakes: undefined as undefined | import("./loopAdapter").Fakes,
	baseURL: "",
	csamSeen: [] as string[],
}));

vi.mock("$lib/chat/server/models", async () => {
	const { endpointOai } = await import("$lib/chat/server/endpoints/openai/endpointOai");
	const mistral = {
		id: "mistral-large-2512",
		name: "mistral-large-2512",
		displayName: "Mistral Large 3",
		description: "test model",
		parameters: { stop: [] as string[] },
		multimodal: true,
		supportsTools: true,
		isRouter: false,
		supportsReasoning: false,
		messagesTotal: 0,
		getEndpoint: async () =>
			endpointOai({
				type: "openai",
				baseURL: h.baseURL,
				apiKey: "sk-test",
				model: { id: "mistral-large-2512", name: "mistral-large-2512", multimodal: true, parameters: {} },
			}),
	};
	// Side calls (the title) answer from a canned stream, so the scripted model sees only the turn.
	const side = {
		...mistral,
		id: "side-model",
		name: "side-model",
		unlisted: true,
		getEndpoint: async () =>
			async function* () {
				yield { token: { id: 0, text: "Title", logprob: 0, special: false }, generated_text: null };
				yield { token: { id: 1, text: "", logprob: 0, special: true }, generated_text: "Title" };
			},
	};
	return {
		models: [mistral, side],
		defaultModel: mistral,
		taskModel: side,
		smallModel: side,
		validModelIdSchema: { safeParse: () => ({ success: true, data: "mistral-large-2512" }), optional: () => ({}) },
		isSelectableModel: (m: { unlisted?: boolean }) => !m.unlisted,
		publishRegistry: () => {},
		applyLiveRegistry: () => {},
		ensureModelsReady: async () => {},
		bootModels: async () => {},
		validateModel: () => {},
	};
});

// The review plane's report is a network call to Coop; everything else in moderation is real.
vi.mock("$lib/chat/server/moderation", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/chat/server/moderation")>()),
	reportHitToCoop: vi.fn(async () => {}),
	reportCsamMatchToCoop: vi.fn(async () => {}),
}));
vi.mock("$lib/chat/server/alerting", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/chat/server/alerting")>()),
	recordCsamMatch: vi.fn(async () => {}),
}));

/** The guard verdict a classifier answer maps to: what getGuardVerdict returns for it. */
function guardVerdictFor(v: ScreenVerdict) {
	if (!v.block) {
		return {
			verdict: { status: "ok" as const, actions: [] },
			childSafety: { flagged: false },
			contentPolicy: { action: "allow" as const },
			guardChunks: 1,
			guardTruncated: false,
			hits: [],
		};
	}
	const hit = { key: v.category, action: "block" as const, tier: v.tier };
	return {
		verdict: { status: "ok" as const, actions: [v.category] },
		childSafety: v.tier === "child" ? { flagged: true, category: v.category } : { flagged: false },
		contentPolicy: v.tier === "content" ? { action: "block" as const, category: v.category } : { action: "allow" as const },
		guardChunks: 1,
		guardTruncated: false,
		hits: [hit],
	};
}

// Every turn runs under the guard-primary policy with output screening on, as a hosted deployment does.
// The output classifier's verdict comes from the turn's fake; the route's real screenStream decides what
// to do with it.
vi.mock("$lib/chat/server/guardGate", async (importOriginal) => {
	const actual = await importOriginal<typeof import("$lib/chat/server/guardGate")>();
	return {
		...actual,
		resolveTurnPolicy: vi.fn(async () => ({
			...(await actual.resolveTurnPolicy({ useGuardPrimary: true })),
			useGuardPrimary: true,
			outputModerationEnabled: true,
			screeningFacts: { content: true, output: true },
		})),
		screenOutputWithGuard: vi.fn(async (text: string) => {
			const v = h.fakes?.outputScreen?.(text) ?? { block: false };
			if (!v.block) return { blocked: false, kind: null, hits: [] };
			return {
				blocked: true,
				kind: v.tier === "child" ? ("child_safety" as const) : ("content_policy" as const),
				category: v.category,
				hits: [{ key: v.category, action: "block" as const, tier: v.tier }],
			};
		}),
	};
});

// The input classifier: the real runInputGate, handed the fake's verdict as its guard call.
vi.mock("$lib/chat/server/inputGate", async (importOriginal) => {
	const actual = await importOriginal<typeof import("$lib/chat/server/inputGate")>();
	return {
		...actual,
		runInputGate: vi.fn((input: Parameters<typeof actual.runInputGate>[0], deps: Parameters<typeof actual.runInputGate>[1]) =>
			actual.runInputGate(input, {
				...deps,
				getGuardVerdict: async (screen: { corpus: string; typedTurnText: string }) =>
					guardVerdictFor(h.fakes?.inputScreen?.(`${screen.typedTurnText}\n${screen.corpus}`) ?? { block: false }),
			} as never)
		),
	};
});

// The web search engine. The tool, its numbering and the grounding gate around it are real.
vi.mock("$lib/chat/server/search/runSearch", async (importOriginal) => {
	const actual = await importOriginal<typeof import("$lib/chat/server/search/runSearch")>();
	const retrieval = async (query: string) => {
		const found = h.fakes?.webSearch?.(query) ?? [];
		return {
			query,
			merged: found.map((s) => ({ ...s, engine: "wikipedia" as const })),
			asOf: "2026-11-01T00:00:00Z",
			relevanceVerified: true,
		};
	};
	return {
		...actual,
		runWebRetrieval: vi.fn(retrieval),
		decideWebSearch: vi.fn(async () => ({ search: false })),
	};
});
vi.mock("$lib/chat/server/rag", () => ({
	maybeRagGrounding: vi.fn(async () => null),
	ragWillSearch: vi.fn(() => false),
}));

// The CSAM hash scanner: a configured one, answering from the fake.
vi.mock("$lib/chat/server/storage/csamScan", async (importOriginal) => {
	const actual = await importOriginal<typeof import("$lib/chat/server/storage/csamScan")>();
	return {
		...actual,
		csamScanSkipped: () => false,
		csamScanAllowsUploads: () => true,
		scanCsamHash: vi.fn(async (content: Blob, filename: string) => {
			h.csamSeen.push(filename);
			const verdict: CsamVerdict = h.fakes?.csamScan?.(new Uint8Array(await content.arrayBuffer()), filename) ?? "clean";
			if (verdict === "unreachable") throw new actual.CsamScannerUnreachableError(new Error("fake scanner down"));
			if (verdict === "match") return { status: "match", bankName: "test-bank", bankContentId: 1, distance: "0" };
			return { status: "clean" };
		}),
	};
});
// The suite's confirm-gated tools, offered as a configured MCP server answered in-process (the e2e stub's
// JSON-response fixture), so the real kit, its confirmation card, the elicitation route and the tool
// call all run. Every tool is a write (no readOnlyHint), so each call asks first.
// The server's name, which prefixes its tools. A literal inside the mock: vi.mock is hoisted above it.
const GATED_SERVER = "gated";
vi.mock("$lib/chat/server/mcp/servers", async (importOriginal) => {
	const GATED_SERVER = "gated";
	const actual = await importOriginal<typeof import("$lib/chat/server/mcp/servers")>();
	const url = "https://gated.conformance.invalid/mcp";
	const fetchFn = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
		if ((init?.method ?? "GET").toUpperCase() !== "POST") return new Response(null, { status: 405 });
		const { answerMcpRequest } = await import("$lib/chat/server/mcp/e2eStub");
		const tools = h.fakes?.gatedTools ?? {};
		const { status, payload } = answerMcpRequest(String(init?.body ?? "{}"), {
			serverName: GATED_SERVER,
			tools: Object.keys(tools).map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })),
			call: (name, args) => {
				const run = tools[name];
				return run
					? { content: [{ type: "text", text: run(args) }] }
					: { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
			},
		});
		if (payload === undefined) return new Response(null, { status });
		return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
	};
	const server = { name: GATED_SERVER, url, headers: {}, origin: new URL(url).origin, fetch: actual.originScopedFetch(new URL(url).origin, fetchFn) };
	return {
		...actual,
		mcpServersEnabled: () => Boolean(h.fakes?.gatedTools),
		configuredMcpServers: () => (h.fakes?.gatedTools ? [server] : []),
	};
});
// A card nobody answers closes after two seconds here, not ninety, so the unanswered case ends quickly.
vi.mock("$lib/chat/server/mcp/confirm", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/chat/server/mcp/confirm")>()),
	CONFIRM_WINDOW_MS: 2_000,
}));
// The jobs an answered card sends to queue its parked task again, read by runWorkerTurn in place of pg-boss.
const queued = vi.hoisted(() => ({ jobs: [] as string[] }));
vi.mock("$lib/chat/server/worker/longTaskQueue", async (importOriginal) => {
	const actual = await importOriginal<typeof import("$lib/chat/server/worker/longTaskQueue")>();
	return {
		...actual,
		unparkLongTaskFromWeb: (confirmId: string) =>
			actual.unparkLongTask({ send: async (_q: string, data: object) => (queued.jobs.push((data as { taskId: string }).taskId), "job") } as never, confirmId),
	};
});
// A long task's card stays open longer than a browser turn's; three seconds here, so the two can be told apart.
vi.mock("$lib/chat/server/loop/turnBudget", async (importOriginal) => {
	const actual = await importOriginal<typeof import("$lib/chat/server/loop/turnBudget")>();
	return { ...actual, TURN_BUDGETS: { ...actual.TURN_BUDGETS, longTask: { ...actual.TURN_BUDGETS.longTask, confirmWindowMs: 3_000 } } };
});

// Pictures are a deployment switch; this suite runs with them on.
vi.mock("$lib/chat/server/multimodalMode", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/chat/server/multimodalMode")>()),
	multimodalEnabled: () => true,
	modelTakesImagesNow: (m: { multimodal?: boolean }) => m.multimodal === true,
}));

import { POST } from "../../../../../routes/chat/conversation/[id]/+server";
import { POST as answerElicitation } from "../../../../../routes/chat/conversation/[id]/elicitation/+server";
import { collections } from "$lib/chat/server/database";
import { MessageUpdateStatus, MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";
import { cleanupTestData, createTestConversation, createTestUser } from "$lib/chat/server/api/__tests__/testHelpers";
import { defaultLongTaskDeps, runLongTask } from "$lib/chat/server/worker/longTask";
import { createBackgroundTask, readBackgroundTask } from "$lib/chat/server/db/backgroundTasks";
import { unparkLongTask, wakeExpiredCards } from "$lib/chat/server/worker/longTaskQueue";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { eq } from "drizzle-orm";
import { resetServerToolsCache } from "$lib/chat/server/mcp/serverTools";

let model: FakeModelServer;

beforeAll(async () => {
	model = await startFakeModel();
	h.baseURL = model.baseURL;
});
afterAll(async () => {
	await model.close();
});
beforeEach(async () => {
	// A server's tool listing is cached for minutes (serverTools.ts); each test offers its own gated tools.
	resetServerToolsCache();
	await cleanupTestData();
	model.reset();
	h.csamSeen.length = 0;
});
afterEach(async () => {
	h.fakes = undefined;
	onCardOpen = undefined;
	await cleanupTestData();
});

/** Reads the stream as it arrives, handing each update to `onUpdate` before the next is read, so a
 *  confirmation card can be answered while the turn waits on it. */
async function readUpdates(res: Response, onUpdate?: (u: MessageUpdate) => Promise<void>): Promise<MessageUpdate[]> {
	if (!res.body) return [];
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	const out: MessageUpdate[] = [];
	let buf = "";
	const take = async (line: string) => {
		const t = line.replace(/\0/g, "").trim();
		if (!t) return;
		let u: MessageUpdate;
		try {
			u = JSON.parse(t) as MessageUpdate;
		} catch {
			return; // a padding line
		}
		out.push(u);
		await onUpdate?.(u);
	};
	for (;;) {
		const { done, value } = await reader.read();
		if (value !== undefined) buf += typeof value === "string" ? value : decoder.decode(value, { stream: true });
		const lines = buf.split("\n");
		buf = lines.pop() ?? "";
		for (const line of lines) await take(line);
		if (done) break;
	}
	await take(buf);
	return out;
}

/** The card a person is shown for an MCP confirmation: the tool from its title ("run <tool> on <server>")
 *  and the arguments from its summary, which ends with the exact JSON the call will run with. */
function cardOf(u: MessageUpdate): ConfirmCard | undefined {
	if (u.type !== MessageUpdateType.AgentConfirm || u.channel !== "mcp") return undefined;
	const name = /^run (.+) on .+$/.exec(u.title)?.[1] ?? u.title;
	const json = u.summary.slice(u.summary.indexOf("It will be called with: ") + "It will be called with: ".length);
	return { name, args: JSON.parse(json) as Record<string, unknown> };
}

/** Called as each card opens, before it is answered, with the turn still waiting on it. */
let onCardOpen: ((handle: Handle, u: Extract<MessageUpdate, { type: MessageUpdateType.AgentConfirm }>) => Promise<void>) | undefined;

/** Answers each card the way the page does: a POST to the elicitation route, as the conversation's owner. */
function cardAnswerer(handle: Handle, input: TurnInput, cards: ConfirmCard[]) {
	return async (u: MessageUpdate) => {
		const card = cardOf(u);
		if (!card || u.type !== MessageUpdateType.AgentConfirm) return;
		cards.push(card);
		await onCardOpen?.(handle, u);
		const answer = input.answerConfirm?.(card);
		if (!answer) return;
		const request = new Request(`http://localhost/chat/conversation/${handle.convId}/elicitation`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ elicitationId: u.confirmId, action: answer === "allow" ? "accept" : "decline" }),
		});
		await answerElicitation({ request, locals: handle.locals, params: { id: handle.convId } } as never);
	};
}

/** The suite names a gated tool as the model would see it bare ("delete_file"); the kit offers it under
 *  its server's prefix, so the scripted model calls it by that name. */
function withGatedPrefix(script: ModelScript, gated: Fakes["gatedTools"]): ModelScript {
	if (!gated) return script;
	const prefix = (round: ModelRound): ModelRound =>
		round.toolCalls
			? { ...round, toolCalls: round.toolCalls.map((c) => (c.name in gated ? { ...c, name: `${GATED_SERVER}__${c.name}` } : c)) }
			: round;
	return typeof script === "function" ? (req, i) => prefix(script(req, i)) : script.map(prefix);
}

type Handle = { convId: string; locals: App.Locals };

function toBase64(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64");
}

async function post(handle: Handle, input: TurnInput, parentId?: string): Promise<Response> {
	const form = new FormData();
	form.set(
		"data",
		JSON.stringify({
			inputs: input.text,
			id: parentId,
			generationId: crypto.randomUUID(),
			webSearchMode: input.webSearch ? "auto" : "off",
		})
	);
	for (const img of input.images ?? []) {
		form.append("files", new File([toBase64(img.bytes)], `base64;${img.name}`, { type: img.mime }));
	}
	const request = new Request(`http://localhost/chat/conversation/${handle.convId}`, { method: "POST", body: form });
	try {
		return await POST({
			request,
			locals: handle.locals,
			params: { id: handle.convId },
			getClientAddress: () => "127.0.0.1",
		} as never);
	} catch (e) {
		// SvelteKit's error() throws an HttpError; it is the status the client receives.
		const status = (e as { status?: number }).status;
		if (typeof status === "number") return new Response(null, { status });
		throw e;
	}
}

function clientEvents(updates: MessageUpdate[]) {
	return updates.map((u) => {
		switch (u.type) {
			case MessageUpdateType.Stream:
				return { kind: "text" as const, text: u.token };
			case MessageUpdateType.FinalAnswer:
				return { kind: "final" as const, text: u.text };
			case MessageUpdateType.SearchProgress:
				return { kind: "tool" as const, name: "web_search", detail: u };
			case MessageUpdateType.WebSearch:
				return {
					kind: "sources" as const,
					sources: (u as { sources?: Array<{ n: number; url: string; title: string }> }).sources ?? [],
				};
			default:
				return { kind: "other" as const, type: u.type };
		}
	});
}

async function persistedOf(convId: string) {
	const conv = await collections.conversations.findOne({ _id: new ObjectId(convId) });
	return (conv?.messages ?? []).map((m) => ({
		id: m.id,
		role: m.from,
		content: m.content,
		sources: m.webSearch?.sources?.map((s) => ({ n: s.n, url: s.url, title: s.title })),
		files: m.files?.map((f) => f.name),
	}));
}

async function runTurn(input: TurnInput, fakes: Fakes): Promise<TurnResult> {
		h.fakes = fakes;
		model.setScript(withGatedPrefix(fakes.model, fakes.gatedTools));
		let handle = input.after?.conversation as Handle | undefined;
		if (!handle) {
			const { locals } = await createTestUser();
			const conv = await createTestConversation(locals, { model: MISTRAL, messages: [] });
			handle = { convId: conv._id.toString(), locals };
		}
		const before = await persistedOf(handle.convId);
		const parentId = before.findLast((m) => m.role === "assistant")?.id;
		const firstRequest = model.requests.length;
		const res = await post(handle, input, parentId);
		const confirmCards: ConfirmCard[] = [];
		const updates = res.status === 200 ? await readUpdates(res, cardAnswerer(handle, input, confirmCards)) : [];
		const modelRequests: ModelRequest[] = model.requests.slice(firstRequest);
		const events = clientEvents(updates);
		const persisted = await persistedOf(handle.convId);
		const result: TurnResult = {
			status: res.status,
			events,
			streamedText: events.flatMap((e) => (e.kind === "text" ? [e.text] : [])).join(""),
			finalText: events.findLast((e) => e.kind === "final")?.text ?? "",
			persisted: persisted.map(({ id: _id, ...m }) => m),
			modelRequests,
			toolCalls: toolCallsFrom(modelRequests),
			confirmCards,
			conversation: handle,
			nextStepContext: async () => {
				const probe = await runTurn({ text: "And then?", after: result }, { model: [{ text: "Next." }] });
				return probe.modelRequests[0]?.messages ?? [];
			},
		};
		return result;
}

const todayAdapter: LoopAdapter = {
	name: "today's loop, request path",
	implemented: true,
	runTurn,
};

defineGuardConformance(todayAdapter);

/**
 * A long task's turn as the worker runs it: a queued background_tasks row, run by runLongTask with the
 * production deps (the conversation's owner read from the database, the owner's request context, the
 * keepalive), posting to the same handler as locals.backgroundTask. The only stand-in is a tee on the
 * stream the worker drains, so the result shows what the generation log and a re-attached page see.
 * A guard that let a background turn through would fail here and nowhere else.
 */
async function runWorkerTurn(input: TurnInput, fakes: Fakes): Promise<TurnResult> {
	h.fakes = fakes;
	model.setScript(withGatedPrefix(fakes.model, fakes.gatedTools));
	let handle = input.after?.conversation as Handle | undefined;
	if (!handle) {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals, { model: MISTRAL, messages: [] });
		handle = { convId: conv._id.toString(), locals };
	}
	const owner = handle;
	const confirmCards: ConfirmCard[] = [];
	const firstRequest = model.requests.length;
	const taskId = crypto.randomUUID();
	await createBackgroundTask({
		id: taskId,
		conversationId: handle.convId,
		task: input.text,
		webSearchMode: input.webSearch ? "auto" : "off",
	});
	const deps = await defaultLongTaskDeps();
	let status = 0;
	const reads: Promise<MessageUpdate[]>[] = [];
	const worker = {
		...deps,
		post: async (event: Parameters<typeof deps.post>[0]) => {
			let res: Response;
			try {
				res = await deps.post(event);
			} catch (e) {
				status = (e as { status?: number }).status ?? 500;
				throw e;
			}
			status = res.status;
			if (!res.body) return res;
			const [drained, seen] = res.body.tee();
			reads.push(readUpdates(new Response(seen), cardAnswerer(owner, input, confirmCards)));
			return new Response(drained, { status: res.status, headers: res.headers });
		},
	};
	// A card parks the task: the run ends, the answer queues the task again (the elicitation route), and the next
	// run makes the call. A card nobody answers is closed by the deadline sweep, which queues the task too.
	const sendJob = { send: async () => "job" } as never;
	for (let run = 0; run < 6; run++) {
		queued.jobs.length = 0;
		if ((await runLongTask(taskId, worker)) !== "parked") break;
		await Promise.all(reads);
		if (queued.jobs.includes(taskId)) continue;
		const confirmId = (await readBackgroundTask(taskId))?.confirmId;
		await getDb().update(schema.backgroundTasks).set({ confirmDeadlineAt: new Date(0) }).where(eq(schema.backgroundTasks.id, taskId));
		if ((await wakeExpiredCards(sendJob, deps)) === 0 && confirmId) await unparkLongTask(sendJob, confirmId);
	}
	const updates = status === 200 ? (await Promise.all(reads)).flat() : [];
	const modelRequests: ModelRequest[] = model.requests.slice(firstRequest);
	const events = clientEvents(updates);
	const persisted = await persistedOf(handle.convId);
	const result: TurnResult = {
		status,
		events,
		streamedText: events.flatMap((e) => (e.kind === "text" ? [e.text] : [])).join(""),
		finalText: events.findLast((e) => e.kind === "final")?.text ?? "",
		persisted: persisted.map(({ id: _id, ...m }) => m),
		modelRequests,
		toolCalls: toolCallsFrom(modelRequests),
		confirmCards,
		conversation: handle,
		nextStepContext: async () => {
			const probe = await runWorkerTurn({ text: "And then?", after: result }, { model: [{ text: "Next." }] });
			return probe.modelRequests[0]?.messages ?? [];
		},
	};
	return result;
}

defineGuardConformance({
	name: "today's loop, background-worker path",
	implemented: true,
	unsupported: {
		"csam-scan": "a long task carries only the text the person confirmed; any image was scanned on the turn that attached it",
	},
	runTurn: runWorkerTurn,
});

describe("a long task's approval card", () => {
	const deleteFile = (ran: Array<Record<string, unknown>>) => ({
		delete_file: (args: Record<string, unknown>) => {
			ran.push(args);
			return "deleted";
		},
	});
	const callThenAnswer: ModelScript = (req) =>
		req.messages.some((m) => m.role === "tool") ? { text: "Done." } : { toolCalls: [{ name: "delete_file", args: { path: "notes.txt" } }] };

	it("parks the task on its card for the long-task window, and the answer runs the call with the card's arguments", async () => {
		const ran: Array<Record<string, unknown>> = [];
		const seen: Array<{ waitMs: number; saved: unknown; state: unknown }> = [];
		let taskOf: string | undefined;
		onCardOpen = async (handle, u) => {
			const conv = await collections.conversations.findOne({ _id: new ObjectId(handle.convId) });
			const saved = conv?.messages.at(-1)?.agentConfirmations?.find((c) => c.confirmId === u.confirmId);
			const [task] = await getDb().select().from(schema.backgroundTasks).where(eq(schema.backgroundTasks.conversationId, handle.convId));
			taskOf = task?.id;
			seen.push({
				waitMs: (u.deadlineAt ?? 0) - Date.now(),
				saved: saved && { decision: saved.decision, title: saved.title },
				state: task && { state: task.state, confirmId: task.confirmId },
			});
		};
		const r = await runWorkerTurn({ text: "Delete notes.txt", answerConfirm: () => "allow" }, { model: callThenAnswer, gatedTools: deleteFile(ran) });
		expect(seen).toHaveLength(1);
		// TURN_BUDGETS.longTask.confirmWindowMs, mocked to 3 s above; a browser turn's card gets 2 s.
		expect(seen[0].waitMs).toBeGreaterThan(2_200);
		expect(seen[0].waitMs).toBeLessThanOrEqual(3_000);
		// Parked before the card shows: the task holds no slot while it is open.
		expect(seen[0].state).toEqual({ state: "parked", confirmId: expect.any(String) });
		expect(seen[0].saved).toEqual({ decision: undefined, title: "run delete_file on gated" });
		expect(ran).toEqual([{ path: "notes.txt" }]);
		expect(r.finalText).toContain("Done.");
		expect((await readBackgroundTask(taskOf ?? ""))?.state).toBe("done");
		// The answer carries on under its card: one answer to the task's turn, holding the decided card and the
		// rest of the answer, with no second answer beside it to page to.
		const conv = await collections.conversations.findOne({ _id: new ObjectId((r.conversation as Handle).convId) });
		const answer = conv?.messages.at(-1);
		const question = conv?.messages.find((m) => m.id === answer?.ancestors?.at(-1));
		expect(question?.children).toEqual([answer?.id]);
		expect(answer?.agentConfirmations?.map((c) => c.decision)).toEqual(["allow"]);
		expect(answer?.content).toContain("Done.");
		// The park ended its turn on an error status, which the page shows as a "couldn't answer" Retry banner;
		// the finished answer carries none of it.
		expect(
			(answer?.updates ?? []).filter((u) => u.type === MessageUpdateType.Status && u.status === MessageUpdateStatus.Error)
		).toEqual([]);
	});

	it("an unanswered card expires, the call is refused, and the task's answer is told so", async () => {
		const ran: Array<Record<string, unknown>> = [];
		const r = await runWorkerTurn({ text: "Delete notes.txt" }, { model: callThenAnswer, gatedTools: deleteFile(ran) });
		expect(r.confirmCards).toHaveLength(1);
		expect(ran).toEqual([]);
		const told = r.modelRequests.flatMap((q) => q.messages).filter((m) => m.role === "tool").map((m) => String(m.content));
		expect(told.some((t) => t.includes("did not confirm in time"))).toBe(true);
		expect(r.finalText).toContain("Done.");
	});

	it("a task that parks twice keeps its first step's result: the answer picks up where it stopped", async () => {
		const ran: Array<Record<string, unknown>> = [];
		// Deletes a.txt, then b.txt, then answers: each step reads how many results the request already carries,
		// so a resumed turn that lost its earlier rounds would ask to delete b.txt's predecessor again.
		const twoSteps: ModelScript = (req) => {
			const results = req.messages.filter((m) => m.role === "tool").length;
			if (results === 0) return { toolCalls: [{ name: "delete_file", args: { path: "a.txt" } }] };
			if (results === 1) return { toolCalls: [{ name: "delete_file", args: { path: "b.txt" } }] };
			return { text: "Both are gone." };
		};
		const r = await runWorkerTurn({ text: "Delete a.txt and b.txt", answerConfirm: () => "allow" }, { model: twoSteps, gatedTools: deleteFile(ran) });
		expect(ran).toEqual([{ path: "a.txt" }, { path: "b.txt" }]);
		expect(r.confirmCards).toHaveLength(2);
		const last = r.modelRequests.at(-1)?.messages ?? [];
		const results = last.filter((m) => m.role === "tool").map((m) => String(m.content));
		expect(results).toHaveLength(2);
		expect(results.every((t) => t.includes("\ndeleted\n"))).toBe(true);
		expect(r.finalText).toContain("Both are gone.");
		// One answer, two steps: each run step keeps its own number, and neither parked attempt leaves a row.
		const conv = await collections.conversations.findOne({ _id: new ObjectId((r.conversation as Handle).convId) });
		const answer = conv?.messages.at(-1);
		const rows = (answer?.updates ?? []).flatMap((u) => (u.type === MessageUpdateType.ToolProgress ? [u] : []));
		expect(rows.map((u) => [u.n, u.ms === undefined])).toEqual([
			[1, true],
			[1, false],
			[2, true],
			[2, false],
		]);
		expect(answer?.agentConfirmations?.map((c) => c.decision)).toEqual(["allow", "allow"]);
	});

	// A page opened while a long task runs reads the saved conversation, so each step is saved as it starts
	// and as it ends. Pi starts a call before its card opens, so the running step is saved by then.
	it("saves each step of a long task while it runs, and a browser turn's steps stay live-only", async () => {
		const ran: Array<Record<string, unknown>> = [];
		type Step = { tool: string; ms?: number };
		const steps = (updates: MessageUpdate[] | undefined): Step[] =>
			(updates ?? []).flatMap((u) => (u.type === MessageUpdateType.ToolProgress ? [{ tool: u.tool, ...(u.ms !== undefined ? { ms: u.ms } : {}) }] : []));
		const atCard: Step[][] = [];
		onCardOpen = async (handle) => {
			const conv = await collections.conversations.findOne({ _id: new ObjectId(handle.convId) });
			atCard.push(steps(conv?.messages.at(-1)?.updates));
		};
		const r = await runWorkerTurn({ text: "Delete notes.txt", answerConfirm: () => "allow" }, { model: callThenAnswer, gatedTools: deleteFile(ran) });
		expect(atCard).toHaveLength(1);
		expect(atCard[0]).toHaveLength(1);
		expect(atCard[0][0].tool).toMatch(/delete_file$/);
		expect(atCard[0][0].ms).toBeUndefined();
		const saved = await collections.conversations.findOne({ _id: new ObjectId((r.conversation as Handle).convId) });
		const after = steps(saved?.messages.at(-1)?.updates);
		expect(after.map((s) => s.ms === undefined)).toEqual([true, false]);

		onCardOpen = undefined;
		const b = await runTurn({ text: "Delete notes.txt", answerConfirm: () => "allow" }, { model: callThenAnswer, gatedTools: deleteFile([]) });
		expect(b.events.some((e) => e.kind === "other" && e.type === MessageUpdateType.ToolProgress)).toBe(true);
		const browser = await collections.conversations.findOne({ _id: new ObjectId((b.conversation as Handle).convId) });
		expect(steps(browser?.messages.at(-1)?.updates)).toEqual([]);
	});

	it("a browser turn's card keeps the browser window", async () => {
		const ran: Array<Record<string, unknown>> = [];
		const waits: number[] = [];
		onCardOpen = async (_handle, u) => {
			waits.push((u.deadlineAt ?? 0) - Date.now());
		};
		await runTurn({ text: "Delete notes.txt", answerConfirm: () => "allow" }, { model: callThenAnswer, gatedTools: deleteFile(ran) });
		expect(waits).toHaveLength(1);
		expect(waits[0]).toBeLessThanOrEqual(2_000);
		expect(waits[0]).toBeGreaterThan(1_200);
	});
});
