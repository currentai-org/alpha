// Settings → Connectors, the plugin apps: turning one off for good, which is not the same as unpinning it.
import { render, cleanup } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageData } from "./$types";

vi.mock("$app/state", () => ({ page: { url: new URL("http://localhost/chat/settings/connectors"), state: {} } }));
vi.mock("$app/forms", () => ({ enhance: () => ({ destroy: () => {} }) }));
vi.mock("$app/navigation", () => ({ invalidateAll: async () => {} }));
const { default: Page } = await import("./+page.svelte");

const app = (server: string, over: object = {}) => ({
	fnName: `${server}__show`,
	server,
	title: "Show",
	needsInput: false,
	takesInput: false,
	asks: false,
	policy: "allow",
	pinned: false,
	...over,
});
const data = (list: object[], pills: Record<string, boolean>) =>
	({ signedIn: true, google: null, mcpServers: [], servers: [], policies: {}, apps: { list, pills, grants: {} } }) as unknown as PageData;

let saved: unknown[];
let ok = true;
beforeEach(() => {
	saved = [];
	ok = true;
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		saved.push(JSON.parse(String(init.body)));
		return new Response(null, { status: ok ? 200 : 500 });
	});
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("Settings → Connectors, plugin apps", () => {
	it("says in plain words that full results are kept, that turning an app off stops it, and that unpinning does not", async () => {
		render(Page, { props: { data: data([app("maps", { takesInput: true })], {}), form: null } });
		await expect.element(page.getByText(/saves the full results/)).toBeVisible();
		await expect.element(page.getByText(/unpin it and only that button goes/)).toBeVisible();
	});

	it("does not speak of kept results where no app has any", async () => {
		render(Page, { props: { data: data([app("clock")], {}), form: null } });
		await expect.element(page.getByRole("switch")).toBeVisible();
		expect(document.querySelector("[data-connector-results-kept]")).toBeNull();
	});

	it("shows a pinned and an unpinned app both as on, and turns one off without touching the other", async () => {
		render(Page, { props: { data: data([app("maps"), app("notes")], { maps__show: true }), form: null } });
		const maps = page.getByRole("switch").nth(0);
		const notes = page.getByRole("switch").nth(1);
		await expect.element(maps).toBeChecked();
		await expect.element(notes).toBeChecked();
		await maps.click();
		await expect.element(maps).not.toBeChecked();
		await expect.element(notes).toBeChecked();
		await vi.waitFor(() => expect(saved).toEqual([{ fnName: "maps__show", choice: "off" }]));
		await maps.click();
		await vi.waitFor(() => expect(saved.at(-1)).toEqual({ fnName: "maps__show", choice: "listed" }));
	});

	it("puts the switch back when the choice was not saved", async () => {
		ok = false;
		render(Page, { props: { data: data([app("rivers")], {}), form: null } });
		await page.getByRole("switch").click();
		await vi.waitFor(() => expect(saved).toHaveLength(1));
		await expect.element(page.getByRole("switch")).toBeChecked();
	});
});
