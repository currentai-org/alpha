/**
 * A synthetic Claude.ai export, written by hand in the shape Claude's `conversations.json` has. Shared by
 * the reader's unit tests and the account page's e2e spec.
 *
 * - "Planning the garden": a retry made a second answer to the first question, so the tree branches
 *   at the root's first child. Messages carry `parent_message_uuid`, and `current_leaf_message_uuid`
 *   names the newer branch.
 * - "Bread starter": the older flat form, with no parent pointers and a `text` field per message, an
 *   attached file Claude read, and a thinking block that is not imported.
 * - An empty conversation (opened, never written in), which brings nothing.
 */
import type { ClaudeConversation } from "./claudeExport";

const ROOT = "00000000-0000-4000-8000-000000000000";
const at = (minute: number) => new Date(Date.UTC(2026, 5, 1, 9, minute)).toISOString();
const text = (t: string) => [{ type: "text", text: t }];

export const CLAUDE_FIXTURE_TITLES = { branched: "Planning the garden", flat: "Bread starter" } as const;

export function claudeFixture(): ClaudeConversation[] {
	return [
		{
			uuid: "c1a00000-0000-4000-8000-000000000001",
			name: CLAUDE_FIXTURE_TITLES.branched,
			created_at: at(0),
			updated_at: at(9),
			current_leaf_message_uuid: "m1-a2b",
			chat_messages: [
				{ uuid: "m1-h1", parent_message_uuid: ROOT, sender: "human", created_at: at(0), content: text("Which vegetables grow in partial shade?") },
				{ uuid: "m1-a1", parent_message_uuid: "m1-h1", sender: "assistant", created_at: at(1), content: text("Lettuce, spinach and chard do well.") },
				{ uuid: "m1-a1b", parent_message_uuid: "m1-h1", sender: "assistant", created_at: at(2), content: text("Leafy greens: kale, rocket and peas.") },
				{ uuid: "m1-h2b", parent_message_uuid: "m1-a1b", sender: "human", created_at: at(3), content: text("How far apart should kale go?") },
				{ uuid: "m1-a2b", parent_message_uuid: "m1-h2b", sender: "assistant", created_at: at(4), content: text("About 45 centimetres apart.") },
			],
		},
		{
			uuid: "c1a00000-0000-4000-8000-000000000002",
			name: CLAUDE_FIXTURE_TITLES.flat,
			created_at: at(10),
			updated_at: at(13),
			chat_messages: [
				{
					uuid: "m2-h1",
					sender: "human",
					created_at: at(10),
					text: "My starter smells of acetone. Here is my feeding log.",
					content: [],
					attachments: [{ file_name: "feeding-log.txt", extracted_content: "Day 1: 50 g flour, 50 g water" }],
				},
				{
					uuid: "m2-a1",
					sender: "assistant",
					created_at: at(11),
					text: "",
					content: [
						{ type: "thinking", thinking: "The starter is hungry." },
						{ type: "text", text: "It is hungry. Feed it twice a day for a few days." },
					],
				},
				{ uuid: "m2-h2", sender: "human", created_at: at(12), text: "Thank you.", content: [] },
			],
		},
		{ uuid: "c1a00000-0000-4000-8000-000000000003", name: "", created_at: at(20), updated_at: at(20), chat_messages: [] },
	];
}
