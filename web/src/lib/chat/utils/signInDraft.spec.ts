import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIPBOARD_MIME } from "$lib/chat/constants/mime";
import {
	SIGN_IN_DRAFT_MAX_MS,
	clearSignInDraft,
	keepSignInDraft,
	takeSignInDraft,
} from "./signInDraft";

function memoryStorage(limit = Infinity) {
	const items = new Map<string, string>();
	return {
		getItem: (k: string) => items.get(k) ?? null,
		setItem: (k: string, v: string) => {
			if (v.length > limit) throw new DOMException("full", "QuotaExceededError");
			items.set(k, v);
		},
		removeItem: (k: string) => void items.delete(k),
	};
}

const chip = (text: string) => new File([text], "Pasted Content", { type: CLIPBOARD_MIME });

describe("the draft kept through sign-in", () => {
	beforeEach(() => vi.stubGlobal("sessionStorage", memoryStorage()));
	afterEach(() => vi.unstubAllGlobals());

	it("comes back once, to the page it was typed on", async () => {
		await keepSignInDraft("/conversation/c1", "compare these two", []);
		expect(takeSignInDraft("/")).toBeUndefined();
		expect(takeSignInDraft("/conversation/c1")?.text).toBe("compare these two");
		expect(takeSignInDraft("/conversation/c1")).toBeUndefined();
	});

	it("is stored by the time the call returns, before a page that is leaving goes", () => {
		void keepSignInDraft("/", "typed", [chip("a long paste")]);
		expect(takeSignInDraft("/")?.text).toBe("typed");
	});

	it("brings back a long paste and leaves a real file behind", async () => {
		const photo = new File(["x"], "cat.png", { type: "image/png" });
		await keepSignInDraft("/", "sum this up", [chip("a long paste"), photo]);
		const files = takeSignInDraft("/")?.files ?? [];
		expect(files.map((file) => file.type)).toEqual([CLIPBOARD_MIME]);
		expect(await files[0].text()).toBe("a long paste");
	});

	it("keeps the typed text when the long paste does not fit in storage", async () => {
		vi.stubGlobal("sessionStorage", memoryStorage(200));
		await keepSignInDraft("/", "sum this up", [chip("x".repeat(500))]);
		expect(takeSignInDraft("/")).toEqual({ text: "sum this up", files: [] });
	});

	it("does not come back after sign-out clears it, even with a paste still being read", async () => {
		const keeping = keepSignInDraft("/", "private", [chip("a long paste")]);
		clearSignInDraft();
		await keeping;
		expect(takeSignInDraft("/")).toBeUndefined();
	});

	it("is dropped once it is older than the wait", async () => {
		await keepSignInDraft("/", "typed", [], 1_000);
		expect(takeSignInDraft("/", 1_000 + SIGN_IN_DRAFT_MAX_MS + 1)).toBeUndefined();
		expect(takeSignInDraft("/", 1_000)).toBeUndefined();
	});

	it("is replaced by nothing when the person leaves again with an empty composer", async () => {
		await keepSignInDraft("/", "typed", []);
		await keepSignInDraft("/", "  ", []);
		expect(takeSignInDraft("/")).toBeUndefined();
	});

	it("is lost quietly where storage is blocked", async () => {
		vi.stubGlobal("sessionStorage", undefined);
		await expect(keepSignInDraft("/", "typed", [])).resolves.toBeUndefined();
		expect(takeSignInDraft("/")).toBeUndefined();
	});
});
