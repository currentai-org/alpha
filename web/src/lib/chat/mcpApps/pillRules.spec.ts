import { describe, expect, it } from "vitest";
import { latestAppCall, mustAsk, pillAction, pillShown, type McpAppCall } from "./pillRules";

const ready = { policy: "ask", hasResult: false, hasConversation: true } as const;
const reader = { needsInput: false, takesInput: false, asks: false };
const writer = { needsInput: false, takesInput: false, asks: true };
const lookup = { needsInput: true, takesInput: true, asks: false };

describe("pillAction", () => {
	it("shows no pill for a tool the person turned off, even with a result to show", () => {
		expect(pillAction(reader, { ...ready, policy: "block" })).toBeNull();
		expect(pillAction(lookup, { ...ready, policy: "block", hasResult: true })).toBeNull();
	});
	it("holds back a tool with required inputs until the chat has a result, then opens on that result", () => {
		expect(pillAction(lookup, ready)).toBeNull();
		expect(pillAction(lookup, { ...ready, hasResult: true })).toBe("result");
	});
	it("never calls a tool with required inputs, whatever the person allowed", () => {
		expect(pillAction({ ...lookup, asks: true }, { ...ready, policy: "allow", hasResult: true })).toBe("result");
	});
	it("opens a tool with optional inputs on the chat's result when there is one, running nothing", () => {
		const map = { needsInput: false, takesInput: true, asks: true };
		expect(pillAction(map, ready)).toBe("call");
		expect(pillAction(map, { ...ready, hasResult: true })).toBe("result");
		expect(pillAction(map, { ...ready, hasResult: true, hasConversation: false })).toBe("result");
	});
	it("calls a tool with no inputs afresh, whatever the chat holds", () => {
		expect(pillAction(reader, { ...ready, hasResult: true })).toBe("call");
	});
	it("holds back a tool that asks first until there is a chat to ask in", () => {
		expect(pillAction(writer, { ...ready, hasConversation: false })).toBeNull();
		expect(pillAction(writer, ready)).toBe("call");
		expect(pillAction(writer, { ...ready, policy: "allow", hasConversation: false })).toBe("call");
	});
});

describe("mustAsk", () => {
	it("asks for a tool that may change something unless the person always allows it", () => {
		expect(mustAsk(writer, "ask")).toBe(true);
		expect(mustAsk(writer, "allow")).toBe(false);
		expect(mustAsk(reader, "ask")).toBe(false);
	});
});

describe("pillShown", () => {
	it("is yes for every app until the person hides it", () => {
		expect(pillShown({}, "notes__card")).toBe(true);
		expect(pillShown({ notes__card: true }, "notes__card")).toBe(true);
		expect(pillShown({ notes__card: false }, "notes__card")).toBe(false);
	});
	it("is no when the choices could not be read, since any might be one they hid", () => {
		expect(pillShown(null, "notes__card")).toBe(false);
	});
});

describe("latestAppCall", () => {
	const kept = (n: number): McpAppCall => ({ arguments: { n }, result: { content: [] } });
	const call = (tool: string, outcome: string, app?: McpAppCall) => ({ server: "notes", tool, outcome, ...(app ? { app } : {}) });

	it("finds the newest finished call to that tool that kept its result", () => {
		const messages = [
			{ mcpCalls: [call("card", "ok", kept(1)), call("card", "ok", kept(2))] },
			{},
			{ mcpCalls: [call("card", "declined"), call("card", "ok"), call("other", "ok", kept(9))] },
		];
		expect(latestAppCall(messages, { server: "notes", tool: "card" })).toEqual(kept(2));
	});
	it("finds nothing for another server's tool of the same name", () => {
		expect(latestAppCall([{ mcpCalls: [call("card", "ok", kept(1))] }], { server: "mail", tool: "card" })).toBeUndefined();
	});
});
