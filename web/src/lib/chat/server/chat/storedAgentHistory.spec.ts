// A conversation stored before chat stopped running agent turns still opens and goes on. Its past
// answers carry the agent's updates (AgentRun, AgentTools with counts, AgentStep), its record
// (agentRun, agentTools) and the files the agent wrote (agentPath). They render as they did, nothing
// re-attaches to the old task, and the next turn runs on the conversation's own model.
import { describe, expect, it } from "vitest";
import type { Conversation } from "$lib/chat/types/Conversation";
import type { Message } from "$lib/chat/types/Message";
import { MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";
import { addChildren } from "$lib/chat/utils/tree/addChildren.js";
import { appendTurnMessages } from "./messageTree";
import { resolveConversationModel } from "$lib/chat/server/conversationModel";
import { provenanceFacts } from "$lib/chat/utils/trace/provenanceFacts";
import { summarizeToolRun } from "$lib/chat/utils/trace/toolRunSummary";
import { deriveMessageStatus, isConversationGenerationActive } from "$lib/chat/utils/generationState";
import { processTokensSync } from "$lib/chat/utils/marked";

const CONV_ID = "66f1c2a9b3e4a5b6c7d8e9f2";
const REGISTRY = [{ id: "mistral-large-2512" }, { id: "swiss-ai/apertus-v1.5-70b" }] as const;
const DEFAULT = REGISTRY[0];
const COUNTS = { edit: 2, execute: 1 };
const LINK = `/chat/conversation/${CONV_ID}/agent-artifact/report.csv`;

const agentUpdates: MessageUpdate[] = [
	{ type: MessageUpdateType.AgentRun, taskId: "task-1", machineId: "m-1" },
	{ type: MessageUpdateType.AgentStep, index: 0, tool: "write_file", total: 2 },
	{ type: MessageUpdateType.AgentStep, index: 1, tool: "terminal", total: 2 },
	{ type: MessageUpdateType.AgentTools, toolKinds: ["edit", "execute"], counts: COUNTS },
	{ type: MessageUpdateType.FinalAnswer, text: `Done. [report.csv](${LINK})`, interrupted: false },
];

/** A conversation on a real model: a question, and a past agent answer with a file it wrote. */
function storedConversation(answer: Partial<Message> = {}) {
	const conv = { _id: CONV_ID, model: "swiss-ai/apertus-v1.5-70b", messages: [] } as unknown as Conversation;
	const questionId = addChildren(conv, { from: "user", content: "Make me a report", createdAt: new Date(), updatedAt: new Date() });
	conv.rootMessageId = questionId;
	const answerId = addChildren(
		conv,
		{
			from: "assistant",
			content: `Done. [report.csv](${LINK})`,
			updates: agentUpdates,
			agentRun: { taskId: "task-1", machineId: "m-1" },
			agentTools: { toolKinds: ["edit", "execute"], counts: COUNTS },
			files: [{ type: "hash", name: "report.csv", value: "a".repeat(64), mime: "text/csv", agentPath: "report.csv" }],
			createdAt: new Date(),
			updatedAt: new Date(),
			...answer,
		},
		questionId
	);
	const stored = () => conv.messages.find((m) => m.id === answerId)!;
	return { conv, answerId, stored };
}

describe("a stored conversation with a past agent answer", () => {
	it("renders the past agent turn: finished, its tool run summarised, its file link loading in place", () => {
		const { conv, stored } = storedConversation();
		const answer = stored();

		expect(deriveMessageStatus(answer)).toBe("complete");
		expect(isConversationGenerationActive(conv.messages)).toBe(false);
		expect(provenanceFacts(answer).agentToolsRan).toBe(true);
		expect(summarizeToolRun(answer.agentTools!.counts!)).toBe("Edited 2 files, ran 1 command");

		const html = processTokensSync(answer.content, [])
			.map((t) => (t.type === "text" && typeof t.html === "string" ? t.html : ""))
			.join("");
		expect(html).toContain(`href="${LINK}"`);
		expect(answer.files?.[0]).toMatchObject({ name: "report.csv", agentPath: "report.csv" });
	});

	it("an agent answer cut off mid-run reads as incomplete rather than running, so nothing waits on its task", () => {
		const { conv, stored } = storedConversation({
			content: "Working on it",
			interrupted: true,
			updates: [...agentUpdates.slice(0, 2), { type: MessageUpdateType.FinalAnswer, text: "Working on it", interrupted: true }],
		});
		expect(deriveMessageStatus(stored())).toBe("incomplete");
		expect(isConversationGenerationActive(conv.messages)).toBe(false);
	});

	it("takes a new turn under the past agent answer, on the conversation's own model, leaving that answer as stored", () => {
		const { conv, answerId, stored } = storedConversation();
		const { children: _children, ...before } = structuredClone(stored());

		const { messageToWriteToId, messagesForPrompt } = appendTurnMessages(conv, {
			messageId: answerId,
			newPrompt: "Add a total row",
			uploadedFiles: [],
		});

		const writeTo = conv.messages.find((m) => m.id === messageToWriteToId);
		expect(writeTo).toMatchObject({ from: "assistant", content: "" });
		expect(writeTo?.agentRun).toBeUndefined();
		expect(messagesForPrompt.map((m) => m.content)).toEqual([
			"Make me a report",
			`Done. [report.csv](${LINK})`,
			"Add a total row",
		]);
		// Only its list of children grows, by the new question.
		const { children, ...after } = stored();
		expect(after).toEqual(before);
		expect(children).toContain(messagesForPrompt.at(-1)?.id);

		const { model, retiredId } = resolveConversationModel(REGISTRY, DEFAULT, conv.model);
		expect(model.id).toBe("swiss-ai/apertus-v1.5-70b");
		expect(retiredId).toBeUndefined();
	});

	it("a conversation still naming the retired agent model goes on, on the default model, and says which id it replaced", () => {
		const { model, retiredId } = resolveConversationModel(REGISTRY, DEFAULT, "potluck-agent");
		expect(model.id).toBe(DEFAULT.id);
		expect(retiredId).toBe("potluck-agent");
	});
});
