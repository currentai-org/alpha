import { render, cleanup } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { on } from "svelte/events";
import type { PageData } from "./$types";
import { CHAT_API_PATH } from "$lib/chat/paths";

// The Google callback lands here as `?google=connected`. An enhanced form leaves the URL as it was,
// so the page itself must stop reporting the callback once the person acts on the page.
vi.mock("$app/state", () => ({
	page: { url: new URL("http://localhost/chat/settings/connectors?google=connected"), state: {} },
}));
// A bare mount has no router: run the page's submit callback the way SvelteKit's enhance would.
vi.mock("$app/forms", () => ({
	enhance: (form: HTMLFormElement, submit?: () => unknown) => {
		const off = on(form, "submit", (e) => {
			e.preventDefault();
			submit?.();
		});
		return { destroy: off };
	},
}));

const { default: Page } = await import("./+page.svelte");

const data = {
	signedIn: true,
	google: { available: true, email: "person@example.org", driveMissing: false, driveReads: true, driveWhole: false, picker: true },
	mcpServers: [],
	servers: [],
	policies: {},
};

afterEach(() => cleanup());

describe("Settings → Connectors, the Google callback's note", () => {
	it("says Google is connected on return from Google, and stops saying it once the person presses Disconnect", async () => {
		render(Page, { props: { data: data as unknown as PageData, form: null } });
		const note = page.getByRole("status").filter({ hasText: "Google is connected." });
		await expect.element(note).toBeInTheDocument();
		await page.getByRole("button", { name: "Disconnect" }).click();
		await expect.element(note).not.toBeInTheDocument();
	});
});

describe("Settings → Connectors, a connection made before Drive", () => {
	it("offers a reconnect for Drive and says chat reads Gmail and Calendar only, while the connection stays", async () => {
		const old = { ...data, google: { ...data.google, driveMissing: true, driveReads: false } };
		render(Page, { props: { data: old as unknown as PageData, form: null } });
		await expect.element(page.getByText("Connected as person@example.org")).toBeInTheDocument();
		await expect.element(page.getByRole("link", { name: "Reconnect for Drive" })).toHaveAttribute("href", `${CHAT_API_PATH}/connectors/google/connect`);
		await expect.element(page.getByText("Chat can read your Gmail and Calendar,")).toBeInTheDocument();
	});

	it("offers no reconnect once the grant includes Drive", async () => {
		render(Page, { props: { data: data as unknown as PageData, form: null } });
		await expect.element(page.getByText("Chat can read your Gmail, your Calendar and the Drive files you choose,")).toBeInTheDocument();
		await expect.element(page.getByRole("link", { name: "Reconnect for Drive" })).not.toBeInTheDocument();
	});
});

describe("Settings → Connectors, choosing Drive files", () => {
	it("offers Choose Drive files to a connected person, opening the Picker page", async () => {
		render(Page, { props: { data: data as unknown as PageData, form: null } });
		await expect.element(page.getByRole("link", { name: "Choose Drive files" })).toHaveAttribute("href", `${CHAT_API_PATH}/connectors/google/picker`);
	});

	it("offers no Choose Drive files while the operator has not set the Picker up", async () => {
		const unset = { ...data, google: { ...data.google, picker: false } };
		render(Page, { props: { data: unset as unknown as PageData, form: null } });
		await expect.element(page.getByText("Connected as person@example.org")).toBeInTheDocument();
		await expect.element(page.getByRole("link", { name: "Choose Drive files" })).not.toBeInTheDocument();
	});
});
