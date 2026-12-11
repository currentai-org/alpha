/**
 * A self-host's own model marked as calling tools (ALPHA_MODELS_FILE) has no harness row, so it takes the
 * pipeline turn. Its turn must offer the person's skills by description, as the native turn does.
 *
 * Drives the real textGeneration with the edge stubs cannedReply.turn.spec.ts uses; `generate` keeps the
 * tools and the system prompt the answer request was given.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "bson";
import { MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";
import type { NativeToolKit } from "../endpoints/types";

const seen: { tools: string[]; preprompt: string } = { tools: [], preprompt: "" };

vi.mock("./generate", () => ({
	generate: async function* (ctx: { nativeTools?: NativeToolKit }, preprompt?: string): AsyncGenerator<MessageUpdate> {
		seen.tools = ctx.nativeTools?.definitions.map((d) => d.function.name) ?? [];
		seen.preprompt = preprompt ?? "";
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
vi.mock("../skills/forTurn", async (importOriginal) => ({
	...(await importOriginal<typeof import("../skills/forTurn")>()),
	skillsEnabled: () => true,
	skillForTurn: async () => null,
}));
vi.mock("../memory/forTurn", async (importOriginal) => ({
	...(await importOriginal<typeof import("../memory/forTurn")>()),
	memoryForTurn: async () => ({ state: "off" }),
}));
vi.mock("../db/skills", () => ({
	listSkills: async () => [{ id: "s1", name: "harvest-label", description: "Makes a harvest label for crates.", updatedAt: new Date("2026-12-01") }],
	skillByName: async () => null,
	skillFilesOf: async () => [],
}));

import { textGeneration } from "./index";
import { harnessForTurn } from "../harness";
import type { TextGenerationContext } from "./types";

async function run(supportsTools: boolean, content = "Make me a harvest label for 64 crates.", id = "own-model") {
	const model = { id, name: id, supportsTools };
	const question = { id: crypto.randomUUID(), from: "user", content, createdAt: new Date(), updatedAt: new Date() };
	const ctx = {
		model,
		harness: harnessForTurn(model),
		endpoint: {},
		conv: { _id: new ObjectId(), title: "New Chat", model: id, messages: [question], preprompt: "" },
		messages: [question],
		promptedAt: new Date(),
		ip: "127.0.0.1",
		speakMode: "off",
		locals: { user: { _id: new ObjectId() } },
		abortController: new AbortController(),
		faultInjection: null,
	} as unknown as TextGenerationContext;
	expect(ctx.harness?.retrieval, "this model should take the pipeline turn").not.toBe("tools");
	for await (const _ of textGeneration(ctx)) void _;
}

beforeEach(() => {
	seen.tools = [];
	seen.preprompt = "";
});

describe("the pipeline turn offers a person's skills to a model that calls tools", () => {
	it("gives a tool-capable model load_skill and the list of skills", async () => {
		await run(true);
		expect(seen.tools).toContain("load_skill");
		expect(seen.preprompt).toContain('<skill name="harvest-label"');
	});

	it("keeps calculate beside load_skill", async () => {
		await run(true);
		expect(seen.tools).toEqual(["calculate", "load_skill"]);
	});

	it("gives load_skill to a model on the bundled CPU server's row, marked as calling tools", async () => {
		await run(true, undefined, "qwen2.5-0.5b-instruct");
		expect(seen.tools).toContain("load_skill");
	});

	it("offers nothing to a model that does not call tools", async () => {
		await run(false);
		expect(seen.tools).not.toContain("load_skill");
		expect(seen.preprompt).not.toContain("<available_skills>");
	});

	it("lists no skills on a message that already starts with /name", async () => {
		await run(true, "/harvest-label 64 crates");
		expect(seen.tools).not.toContain("load_skill");
	});
});
