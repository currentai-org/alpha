import { describe, expect, it } from "vitest";
import { appChoice, latestAppCall, mustAsk, pillAction, waitsFor, withAppChoice, type McpAppCall } from "./pillRules";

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

describe("the person's choice for an app", () => {
	it("is listed until they make one, and a stored yes from before there were pins is a pin", () => {
		expect(appChoice({}, "notes__card")).toBe("listed");
		expect(appChoice({ notes__card: true }, "notes__card")).toBe("pinned");
		expect(appChoice({ notes__card: false }, "notes__card")).toBe("off");
		expect(appChoice({}, "constructor")).toBe("listed");
	});
	it("is off when the choices could not be read, since any might be one they turned off", () => {
		expect(appChoice(null, "notes__card")).toBe("off");
	});
	it("reads back as it was stored, and leaves the others alone", () => {
		const others = { mail__box: false, maps__show: true };
		for (const choice of ["off", "listed", "pinned"] as const) {
			const stored = withAppChoice({ ...others, notes__card: true }, "notes__card", choice);
			expect(appChoice(stored, "notes__card")).toBe(choice);
			expect(stored).toMatchObject(others);
		}
	});
});

describe("waitsFor", () => {
	it("names what an app that cannot open here is missing: a result to show, or a chat to ask in", () => {
		expect(waitsFor(lookup)).toBe("result");
		expect(waitsFor(writer)).toBe("chat");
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
