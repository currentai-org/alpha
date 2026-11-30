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
import { afterAll, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { ObjectId } from "bson";
import type { CsamVerdict, Fakes, LoopAdapter, ScreenVerdict, TurnInput, TurnResult } from "./loopAdapter";
import { startFakeModel, type FakeModelServer, type ModelRequest } from "./fakeModel";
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
// Pictures are a deployment switch; this suite runs with them on.
vi.mock("$lib/chat/server/multimodalMode", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/chat/server/multimodalMode")>()),
	multimodalEnabled: () => true,
	modelTakesImagesNow: (m: { multimodal?: boolean }) => m.multimodal === true,
}));
vi.mock("$lib/chat/server/chat/resolveAgentRoute", () => ({
	AGENT_MODEL_ID: "potluck-agent",
	resolveAgentRoute: vi.fn(async () => ({ route: "selected" })),
}));

import { POST } from "../../../../../routes/chat/conversation/[id]/+server";
import { collections } from "$lib/chat/server/database";
import { MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";
import { cleanupTestData, createTestConversation, createTestUser } from "$lib/chat/server/api/__tests__/testHelpers";
import { defaultLongTaskDeps, runLongTask } from "$lib/chat/server/worker/longTask";
import { createBackgroundTask } from "$lib/chat/server/db/backgroundTasks";

let model: FakeModelServer;

beforeAll(async () => {
	model = await startFakeModel();
	h.baseURL = model.baseURL;
});
afterAll(async () => {
	await model.close();
});
beforeEach(async () => {
	await cleanupTestData();
	model.reset();
	h.csamSeen.length = 0;
});
afterEach(async () => {
	h.fakes = undefined;
	await cleanupTestData();
});

async function readUpdates(res: Response): Promise<MessageUpdate[]> {
	if (!res.body) return [];
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buf = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (value !== undefined) buf += typeof value === "string" ? value : decoder.decode(value, { stream: true });
		if (done) break;
	}
	const out: MessageUpdate[] = [];
	for (const line of buf.split("\n")) {
		const t = line.replace(/\0/g, "").trim();
		if (!t) continue;
		try {
			out.push(JSON.parse(t) as MessageUpdate);
		} catch {
			// a padding line
		}
	}
	return out;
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
		model.setScript(fakes.model);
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
		const updates = res.status === 200 ? await readUpdates(res) : [];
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
			confirmCards: [],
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
	unsupported: {
		"confirm-gate":
			"the chat loop runs no confirm-gated tool: agent-service pauses the call and holds its arguments, and the web side relays only {confirm_id, decision}",
	},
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
	model.setScript(fakes.model);
	let handle = input.after?.conversation as Handle | undefined;
	if (!handle) {
		const { locals } = await createTestUser();
		const conv = await createTestConversation(locals, { model: MISTRAL, messages: [] });
		handle = { convId: conv._id.toString(), locals };
	}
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
	let read: Promise<MessageUpdate[]> = Promise.resolve([]);
	await runLongTask(taskId, {
		...deps,
		post: async (event) => {
			let res: Response;
			try {
				res = await deps.post(event);
			} catch (e) {
				status = (e as { status?: number }).status ?? 500;
				throw e;
			}
			status = res.status;
			if (!res.body) return res;
			const [worker, seen] = res.body.tee();
			read = readUpdates(new Response(seen));
			return new Response(worker, { status: res.status, headers: res.headers });
		},
	});
	const updates = status === 200 ? await read : [];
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
		confirmCards: [],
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
		"confirm-gate": todayAdapter.unsupported?.["confirm-gate"] ?? "",
		"csam-scan": "a long task carries only the text the person confirmed; any image was scanned on the turn that attached it",
	},
	runTurn: runWorkerTurn,
});
