import { beforeEach, describe, expect, it, vi } from "vitest";

let flagOn = true;
vi.mock("$lib/chat/server/flags", () => ({ flagEnabledOr: (_k: string, _f: () => boolean) => flagOn }));
vi.mock("$lib/chat/server/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));

const { memoryForTurn, withMemory } = await import("./forTurn");
const signedIn = { user: { _id: { toString: () => "u1" } } } as unknown as App.Locals;
const notes = [{ id: "a", title: "About me", body: "I am vegetarian.", everyConversation: true }];
const deps = (over: Partial<Parameters<typeof memoryForTurn>[2]> = {}) => ({
	listNotes: async () => notes,
	historySealed: async () => false,
	...over,
});

describe("memory loads only for a signed-in account that has it, and never fails the turn", () => {
	beforeEach(() => {
		flagOn = true;
	});

	it("loads the account's notes into the system prompt and names them", async () => {
		const m = await memoryForTurn(signedIn, "dinner ideas?", deps());
		expect(m).toMatchObject({ state: "on", loaded: [{ id: "a", reason: "every-conversation" }] });
		expect(withMemory("SYSTEM", m)).toContain("I am vegetarian.");
	});

	it("a guest, or the flag off, loads nothing and reads no notes", async () => {
		const listNotes = vi.fn(async () => notes);
		expect(await memoryForTurn(undefined, "hi", deps({ listNotes }))).toEqual({ state: "off" });
		flagOn = false;
		expect(await memoryForTurn(signedIn, "hi", deps({ listNotes }))).toEqual({ state: "off" });
		expect(listNotes).not.toHaveBeenCalled();
	});

	it("a sealed account loads nothing", async () => {
		const m = await memoryForTurn(signedIn, "hi", deps({ historySealed: async () => true }));
		expect(m).toEqual({ state: "sealed" });
		expect(withMemory("SYSTEM", m)).toBe("SYSTEM");
	});

	it("a failed read leaves the turn without notes", async () => {
		const m = await memoryForTurn(signedIn, "hi", deps({ listNotes: async () => Promise.reject(new Error("db down")) }));
		expect(m).toEqual({ state: "off" });
	});
});
