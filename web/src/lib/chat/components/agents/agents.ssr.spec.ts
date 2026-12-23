import { describe, expect, it } from "vitest";
import { render } from "svelte/server";
import type { AgentClient } from "$lib/chat/acp/agentClient.svelte";
import type { AgentInfo, AgentTool, ToolDetail } from "$lib/chat/acp/types";
import AgentHome from "./AgentHome.svelte";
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

describe("an agent that needs a sign-in", () => {
	const page = (over: Partial<AgentInfo>) => {
		const can = { image: false, files: false, history: true, remove: true, rename: true, signOut: false, mcpHttp: false };
		const info: AgentInfo = { reportedName: null, reportedVersion: null, can, authMethods: [], signedIn: false, accounts: [], managesSignIn: false, ...over };
		const client = { inputs: [], sessions: [] } as unknown as AgentClient;
		const nothing = async () => {};
		const props = { agent: "Helper", client, info, shareable: [], needsSignIn: false, signIn: nothing, start: nothing, open: nothing, attempt: async () => true };
		return render(AgentHome, { props }).body.replace(/<[^>]+>/g, " ");
	};

	it("sends someone who may not sign it in to an admin", () => {
		expect(page({})).toContain("Ask an admin to sign it in");
	});

	it("offers its sign-in methods to someone who may", () => {
		const text = page({ managesSignIn: true, authMethods: [{ id: "browser", name: "Browser" }] });
		expect(text).toContain("Sign in with Browser");
		expect(text).not.toContain("Ask an admin");
	});
});
