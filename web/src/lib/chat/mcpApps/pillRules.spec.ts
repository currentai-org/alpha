import { describe, expect, it } from "vitest";
import { latestAppCall, mustAsk, pillAction, pillChosen, type McpAppCall } from "./pillRules";

const ready = { chosen: true, policy: "ask", hasResult: false, hasConversation: true } as const;
const reader = { needsInput: false, asks: false };
const writer = { needsInput: false, asks: true };
const lookup = { needsInput: true, asks: false };

describe("pillAction", () => {
	it("shows no pill the person did not choose", () => {
		expect(pillAction(reader, { ...ready, chosen: false })).toBeNull();
	});
	it("shows no pill for a tool the person turned off, even with a result to show", () => {
		expect(pillAction(reader, { ...ready, policy: "block" })).toBeNull();
		expect(pillAction(lookup, { ...ready, policy: "block", hasResult: true })).toBeNull();
	});
	it("holds back a tool with required inputs until the chat has a result, then opens on that result", () => {
		expect(pillAction(lookup, ready)).toBeNull();
		expect(pillAction(lookup, { ...ready, hasResult: true })).toBe("result");
	});
	it("never calls a tool with required inputs, whatever the person allowed", () => {
		expect(pillAction({ needsInput: true, asks: true }, { ...ready, policy: "allow", hasResult: true })).toBe("result");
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

describe("pillChosen", () => {
	it("is off for a plugin until chosen, and on for a built-in app until taken away", () => {
		expect(pillChosen(undefined, "notes__card")).toBe(false);
		expect(pillChosen({ notes__card: true }, "notes__card")).toBe(true);
		expect(pillChosen({}, "session-meter__show", true)).toBe(true);
		expect(pillChosen({ "session-meter__show": false }, "session-meter__show", true)).toBe(false);
	});
	it("reads no choice from the object's own prototype", () => {
		expect(pillChosen({}, "constructor")).toBe(false);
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
