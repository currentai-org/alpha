/**
 * A synthetic ChatGPT export, written by hand in the shape ChatGPT's `conversations.json` has. Shared by
 * the reader's unit tests and the account page's e2e spec.
 *
 * - "Three days in Portugal": the question was edited, so the tree branches under the hidden system
 *   message. The edited branch's answer came after a web search, a call to a tool and the tool's result,
 *   which are not imported. `current_node` names the edited branch. Both questions name the detail
 *   FIXTURE_DETAIL, which the e2e spec removes.
 * - "Sourdough schedule": one thread, with an image the person uploaded beside their words.
 * - "Tax return questions": the conversation the e2e spec unticks.
 * - An empty conversation (a root and a blank system message), which brings nothing.
 * - A project entry, which has no `mapping` and is not a conversation.
 */
import type { ChatGptConversation } from "./chatgptExport";

/** A name the person removes before importing. */
export const FIXTURE_DETAIL = "Ada Lovelace";

export const CHATGPT_FIXTURE_TITLES = {
	branched: "Three days in Portugal",
	flat: "Sourdough schedule",
	unticked: "Tax return questions",
} as const;

/** 2026-06-01 09:00 UTC plus `minute`, in Unix seconds as ChatGPT writes it. */
const at = (minute: number) => Date.UTC(2026, 5, 1, 9, minute) / 1000;

type Role = "system" | "user" | "assistant" | "tool";
function node(
	id: string,
	parent: string | null,
	children: string[],
	role: Role | null,
	parts: unknown[],
	extra: { minute?: number; recipient?: string; contentType?: string; hidden?: boolean } = {}
) {
	return {
		id,
		parent,
		children,
		message:
			role === null
				? null
				: {
						id,
						author: { role, name: null, metadata: {} },
						create_time: extra.minute === undefined ? null : at(extra.minute),
						content: { content_type: extra.contentType ?? "text", parts },
						status: "finished_successfully",
						recipient: extra.recipient ?? "all",
						metadata: extra.hidden ? { is_visually_hidden_from_conversation: true } : { model_slug: "gpt-4o" },
					},
	};
}

export function chatgptFixture(): (ChatGptConversation | Record<string, unknown>)[] {
	return [
		{
			title: CHATGPT_FIXTURE_TITLES.branched,
			create_time: at(0),
			update_time: at(9),
			current_node: "p-a1b",
			conversation_id: "6650a000-0000-4000-8000-000000000001",
			id: "6650a000-0000-4000-8000-000000000001",
			mapping: {
				"p-root": node("p-root", null, ["p-sys"], null, []),
				"p-sys": node("p-sys", "p-root", ["p-u1", "p-u1b"], "system", [""], { hidden: true }),
				"p-u1": node("p-u1", "p-sys", ["p-a1"], "user", [`Plan three days in Lisbon for me and ${FIXTURE_DETAIL}.`], { minute: 0 }),
				"p-a1": node("p-a1", "p-u1", [], "assistant", ["Day one: Alfama and the castle. Day two: Belém. Day three: Sintra."], { minute: 1 }),
				"p-u1b": node("p-u1b", "p-sys", ["p-call"], "user", [`Plan three days in Porto for me and ${FIXTURE_DETAIL} instead.`], { minute: 2 }),
				"p-call": node("p-call", "p-u1b", ["p-tool"], "assistant", ['search("Porto in June")'], { minute: 3, recipient: "web", contentType: "code" }),
				"p-tool": node("p-tool", "p-call", ["p-a1b"], "tool", ["Porto: São João festival on 23 June."], { minute: 4 }),
				"p-a1b": node("p-a1b", "p-tool", [], "assistant", ["Day one: Ribeira and the bridge. Day two: the port cellars. Day three: the Douro valley."], { minute: 5 }),
			},
		},
		{
			title: CHATGPT_FIXTURE_TITLES.flat,
			create_time: at(10),
			update_time: at(13),
			current_node: "s-a1",
			conversation_id: "6650a000-0000-4000-8000-000000000002",
			id: "6650a000-0000-4000-8000-000000000002",
			mapping: {
				"s-root": node("s-root", null, ["s-u1"], null, []),
				"s-u1": node(
					"s-u1",
					"s-root",
					["s-a1"],
					"user",
					[{ content_type: "image_asset_pointer", asset_pointer: "file-service://file-0000" }, "Here is my starter after six hours. When should I feed it?"],
					{ minute: 10, contentType: "multimodal_text" }
				),
				"s-a1": node("s-a1", "s-u1", [], "assistant", ["It has doubled, so feed it now and again in twelve hours."], { minute: 11 }),
			},
		},
		{
			title: CHATGPT_FIXTURE_TITLES.unticked,
			create_time: at(20),
			update_time: at(21),
			current_node: "t-a1",
			conversation_id: "6650a000-0000-4000-8000-000000000003",
			id: "6650a000-0000-4000-8000-000000000003",
			mapping: {
				"t-root": node("t-root", null, ["t-u1"], null, []),
				"t-u1": node("t-u1", "t-root", ["t-a1"], "user", ["Can I deduct a home office?"], { minute: 20 }),
				"t-a1": node("t-a1", "t-u1", [], "assistant", ["It depends on where you file. Which country?"], { minute: 21 }),
			},
		},
		{
			title: "",
			create_time: at(30),
			update_time: at(30),
			current_node: "e-sys",
			conversation_id: "6650a000-0000-4000-8000-000000000004",
			id: "6650a000-0000-4000-8000-000000000004",
			mapping: {
				"e-root": node("e-root", null, ["e-sys"], null, []),
				"e-sys": node("e-sys", "e-root", [], "system", [""], { hidden: true }),
			},
		},
		{ id: "g-p-0000", title: "Garden project", kind: "project" },
	];
}
