import { describe, expect, it, vi } from "vitest";
vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("$lib/chat/server/database", () => ({ collections: {} }));
vi.mock("$lib/chat/server/auth", () => ({ authCondition: () => ({}) }));
const { keptAppCall, keptAppTools } = await import("./keptCall");
type ServerTool = import("../serverTools").ServerTool;

const tool = (fnName: string, app?: Partial<ServerTool["app"]>) =>
	({ fnName, ...(app ? { app: { resourceUri: "ui://a/b", forModel: true, title: "", needsInput: true, requests: [], ...app } } : {}) }) as ServerTool;

describe("which calls are kept whole with an answer", () => {
	const read = async () => ({ pills: { a__card: true, a__cold: true, a__plain: true }, grants: {} });
	it("is only those of a tool that needs inputs, has an app, and was given a pill", async () => {
		const tools = [tool("a__card", {}), tool("a__cold", { needsInput: false }), tool("a__plain"), tool("a__unchosen", {})];
		expect([...(await keptAppTools(tools, undefined, read))]).toEqual(["a__card"]);
	});
	it("reads no choices when no tool has an app", async () => {
		const spy = vi.fn(read);
		await keptAppTools([tool("a__plain")], undefined, spy);
		expect(spy).not.toHaveBeenCalled();
	});
});

describe("keptAppCall", () => {
	it("keeps the arguments and result as the server sent them", () => {
		const result = { content: [{ type: "text", text: "x" }], structuredContent: { n: 1 } };
		expect(keptAppCall({ q: "otters" }, result)).toEqual({ arguments: { q: "otters" }, result });
	});
	it("keeps nothing of a result too long to store, rather than a cut one", () => {
		expect(keptAppCall({}, { content: [{ type: "text", text: "x".repeat(70_000) }] })).toBeUndefined();
	});
});
