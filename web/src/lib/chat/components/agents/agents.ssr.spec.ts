import { describe, expect, it } from "vitest";
import { render } from "svelte/server";
import type { AgentTool, ToolDetail } from "$lib/chat/acp/types";
import AgentToolCall from "./AgentToolCall.svelte";

const COMMAND = "rm -rf build";
const DIFF: ToolDetail = { kind: "diff", path: "/work/notes.txt", oldText: "a", newText: "b" };

/** The tag that holds a call's raw input, and whether the words in it are in the page. */
function rawInput(details: ToolDetail[]) {
	const tool: AgentTool = { id: "t1", title: "Do it", kind: "edit", status: "pending", details, locations: [], input: COMMAND };
	const { body } = render(AgentToolCall, { props: { tool, expanded: true } });
	const tag = body.match(/<details[^>]*data-agent-tool-input[^>]*>/)?.[0] ?? "";
	return { open: /\sopen\b/.test(tag), present: body.includes(COMMAND) };
}

describe("what an agent asks a person to approve", () => {
	it("shows the raw input open when nothing else says what will happen", () => {
		expect(rawInput([])).toEqual({ open: true, present: true });
	});

	it("starts the raw input closed beside a diff, with all of it still there to open", () => {
		expect(rawInput([DIFF])).toEqual({ open: false, present: true });
	});
});
