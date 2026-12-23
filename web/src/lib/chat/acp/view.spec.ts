import { describe, expect, it } from "vitest";
import type { AgentSessionEvent, AgentSessionView } from "./types";
import { applyEvent, emptyView, MAX_ENTRIES, MAX_TEXT } from "./view";

const after = (...events: AgentSessionEvent[]): AgentSessionView => events.reduce(applyEvent, emptyView("s"));
const words = (text: string, messageId?: string): AgentSessionEvent => ({ type: "chunk", role: "agent", part: { kind: "text", text }, ...(messageId ? { messageId } : {}) });

describe("an agent session's view", () => {
	it("starts a new message when something else happened in between", () => {
		const view = after(words("a"), { type: "tool", tool: { id: "t", title: "Read" } }, words("b"));
		expect(view.entries.map((e) => e.type)).toEqual(["message", "tool", "message"]);
	});

	it("updates a tool call in place and keeps the fields an update leaves out", () => {
		const view = after({ type: "tool", tool: { id: "t", title: "Read", kind: "read" } }, words("a"), { type: "tool", tool: { id: "t", status: "completed" } });
		expect(view.entries[0]).toMatchObject({ tool: { title: "Read", kind: "read", status: "completed" } });
		expect(view.entries).toHaveLength(2);
	});

	it("keeps plans by id, replaces one whole, and removes one", () => {
		const plan = (id: string, text: string): AgentSessionEvent => ({ type: "plan", plan: { id, items: [{ text, status: "pending" }] } });
		const view = after(plan("a", "one"), plan("b", "two"), plan("a", "three"), { type: "planRemoved", id: "b" });
		expect(view.plans).toEqual([{ id: "a", items: [{ text: "three", status: "pending" }] }]);
	});

	it("leaves no question open once the turn has stopped", () => {
		const view = after(
			{ type: "turn" },
			{ type: "permission", ask: { id: "p", toolId: "t", options: [] } },
			{ type: "input", ask: { id: "i", mode: "url", message: "", url: "https://example.org" } },
			{ type: "stop", reason: "cancelled" }
		);
		expect(view).toMatchObject({ running: false, permissions: [], inputs: [] });
	});

	it("bounds how much an endless agent can make it hold, and counts what it dropped", () => {
		const many = after(...Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => words("x", `m${i}`)));
		expect(many.entries).toHaveLength(MAX_ENTRIES);
		expect(many.dropped).toBe(5);
		const long = after(...Array.from({ length: 5 }, () => words("y".repeat(MAX_TEXT / 2))));
		const [entry] = long.entries;
		expect(entry.type === "message" && entry.parts[0].kind === "text" && entry.parts[0].text.length).toBeLessThan(MAX_TEXT + 100);
	});
});
