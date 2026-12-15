/**
 * Which pipeline turns are offered the code sandbox: a model the operator's models file marks as calling
 * tools, on a deployment with a sandbox. A hosted model on the same turn is not, since a hosted deployment
 * refuses to start with a models file (env/operatorModels.ts).
 *
 * Drives the real textGeneration and the real mcpServersKitForTurn; the sandbox's tool list is stubbed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "bson";
import { MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";
import type { NativeToolKit } from "../endpoints/types";

const state = vi.hoisted(() => ({ marked: false, sandboxUrl: "", tools: [] as string[], turnType: "", preprompt: "" }));

vi.mock("./generate", () => ({
	generate: async function* (ctx: { nativeTools?: NativeToolKit }, preprompt?: string): AsyncGenerator<MessageUpdate> {
		state.tools = ctx.nativeTools?.definitions.map((d) => d.function.name) ?? [];
		state.turnType = ctx.nativeTools?.turnType ?? "ordinary";
		state.preprompt = preprompt ?? "";
		yield { type: MessageUpdateType.FinalAnswer, text: "model text", interrupted: false };
	},
}));
vi.mock("./title", async (importOriginal) => ({
	...(await importOriginal<typeof import("./title")>()),
	generateTitleForConversation: async function* (): AsyncGenerator<MessageUpdate> {},
}));
vi.mock("../mcp", async (importOriginal) => ({
	...(await importOriginal<typeof import("../mcp")>()),
	mcpEnabled: () => false,
}));
vi.mock("./worldModel", async (importOriginal) => ({
	...(await importOriginal<typeof import("./worldModel")>()),
	WORLD_MODEL_PREPASS: false,
	maybeWorldModelNote: async () => null,
}));
vi.mock("./turnPreferences", () => ({
	resolveTurnPreferences: async () => ({ replyInUserLanguage: false }),
	effectivePreprompt: (preprompt: string | undefined) => preprompt,
}));
vi.mock("../tuning", () => ({ getTuning: async () => ({ decoding: {} }) }));
vi.mock("../endpoints/preprocessMessages", () => ({ preprocessMessages: async (messages: unknown) => messages }));
vi.mock("./grounding", async (importOriginal) => ({
	...(await importOriginal<typeof import("./grounding")>()),
	hardenLastUserTurn: async () => undefined,
}));
vi.mock("../skills/catalog", () => ({ skillCatalogForTurn: async () => null }));
vi.mock("../skills/forTurn", async (importOriginal) => ({
	...(await importOriginal<typeof import("../skills/forTurn")>()),
	skillForTurn: async () => null,
}));
vi.mock("../memory/forTurn", async (importOriginal) => ({
	...(await importOriginal<typeof import("../memory/forTurn")>()),
	memoryForTurn: async () => ({ state: "off" }),
}));
vi.mock("../env/operatorModels", async (importOriginal) => ({
	...(await importOriginal<typeof import("../env/operatorModels")>()),
	operatorMarksTools: () => state.marked,
}));
vi.mock("../agentService", async (importOriginal) => ({
	...(await importOriginal<typeof import("../agentService")>()),
	agentServiceUrl: () => state.sandboxUrl,
	agentServiceToken: () => "token",
}));
vi.mock("../mcp/userServers", async (importOriginal) => ({
	...(await importOriginal<typeof import("../mcp/userServers")>()),
	userMcpServersFor: async () => [],
}));
vi.mock("../mcp/serverTools", async (importOriginal) => ({
	...(await importOriginal<typeof import("../mcp/serverTools")>()),
	listServerTools: async (servers: { name: string }[]) =>
		servers.map((s) => ({
			fnName: `${s.name}__run_code`,
			server: s.name,
			tool: "run_code",
			sha256: "",
			definition: { type: "function", function: { name: `${s.name}__run_code`, description: "", parameters: {} } },
		})),
}));

import { textGeneration } from "./index";
import { harnessForTurn } from "../harness";
import type { TextGenerationContext } from "./types";

const OWN = "own-model";
// A hosted model that calls tools and still takes the pipeline turn (harnessProfiles.ts).
const HOSTED = "speakleash/bielik-11b-v3.2-instruct";

async function run(id: string, locals: object | undefined = { user: { _id: new ObjectId() } }) {
	const model = { id, name: id, supportsTools: true };
	const question = { id: crypto.randomUUID(), from: "user", content: "Run some code.", createdAt: new Date(), updatedAt: new Date() };
	const ctx = {
		model,
		harness: harnessForTurn(model),
		endpoint: {},
		conv: { _id: new ObjectId(), title: "New Chat", model: id, messages: [question], preprompt: "" },
		messages: [question],
		promptedAt: new Date(),
		ip: "127.0.0.1",
		speakMode: "off",
		locals,
		abortController: new AbortController(),
		faultInjection: null,
	} as unknown as TextGenerationContext;
	expect(ctx.harness?.retrieval, "this model should take the pipeline turn").not.toBe("tools");
	for await (const _ of textGeneration(ctx)) void _;
}

beforeEach(() => {
	Object.assign(state, { marked: true, sandboxUrl: "https://sandbox.example.test", tools: [], turnType: "", preprompt: "" });
});

describe("the code sandbox on a pipeline turn", () => {
	it("is offered to a self-host's own model that its models file marks, on the sandbox's turn budget", async () => {
		await run(OWN);
		expect(state.tools).toEqual(["calculate", "sandbox__run_code"]);
		expect(state.turnType).toBe("sandbox");
		expect(state.preprompt).toContain("The sandbox__ tools run Python 3");
	});

	it("is not offered to a hosted model, with a sandbox configured", async () => {
		state.marked = false;
		await run(HOSTED);
		expect(state.tools).toEqual([]);
		expect(state.turnType).toBe("ordinary");
	});

	it("is not offered to a marked model with no sandbox configured", async () => {
		state.sandboxUrl = "";
		await run(OWN);
		expect(state.tools).toEqual([]);
	});

	it("is not offered to a guest on a marked model", async () => {
		await run(OWN, {});
		expect(state.tools).toEqual([]);
	});
});
