import ChatIntroduction from "./ChatIntroduction.svelte";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { catalog } from "$lib/chat/routing/catalog";
import { setStandIns } from "$lib/chat/routing/standIns";
import type { Model } from "$lib/chat/types/Model";
import { AUTO, modelChoice } from "$lib/chat/routing/choice";

// The Auto line reads the `auto-routing` flag off the layout data (autoRoutingEnabled).
const appState = vi.hoisted(() => ({ page: { data: {} as { autoRoutingEnabled?: boolean } } }));
vi.mock("$app/state", () => appState);

beforeEach(() => {
	appState.page.data = {};
	modelChoice.set(AUTO);
});

function fakeModel(id: string): Model {
	return { id, name: id, displayName: id } as Model;
}

// Before a turn, where a catalog model runs is a forecast that pooling and fallbacks make
// wrong, so the greeting names no host for one and points at the answer's own record instead.
// A local model's turns never leave the user's own server, so that one is stated.
describe("ChatIntroduction's serving line states only what config can't get wrong", () => {
	it("names no host for a catalog model and points at X-ray's per-answer record", async () => {
		await render(ChatIntroduction, {
			currentModel: fakeModel("swiss-ai/apertus-v1.5-70b"),
		});
		const line = page.getByText(/^Running on /);
		await expect.element(line).toHaveTextContent(/X-ray on each answer shows where it ran\./);
		await expect.element(line).not.toHaveTextContent(/served/i);
	});

	it("names the user's own local server for a local: model id", async () => {
		await render(ChatIntroduction, {
			currentModel: fakeModel("local:20a5be97fcb02afb7ef902d2:llama3.2:latest"),
		});
		const line = page.getByText(/^Running on /);
		await expect.element(line).toHaveTextContent(/, served from your own local inference server\./);
		await expect.element(line).not.toHaveTextContent(/X-ray on each answer/);
	});

	it("names no model while Auto is chosen, since Auto picks one per message", async () => {
		await render(ChatIntroduction, {
			currentModel: fakeModel("mistralai/Mistral-Large-3"),
			auto: true,
		});
		const line = page.getByText(/^Alpha picks a model for each message\./);
		await expect.element(line).toBeVisible();
		await expect.element(line).not.toHaveTextContent(/Mistral/);
	});

	it("follows the model passed in when the composer's pick changes", async () => {
		const view = await render(ChatIntroduction, {
			currentModel: fakeModel("swiss-ai/apertus-v1.5-70b"),
			auto: true,
		});
		await view.rerender({ currentModel: fakeModel("swiss-ai/apertus-v1.5-70b"), auto: false });
		await expect.element(page.getByText(/^Running on /)).toHaveTextContent(/Apertus/);
	});
});

// With Auto on and left on Auto, the model is chosen per message once the person types, so the
// greeting must not name a model ("Running on Apertus 1.5 70B") that the first answer usually won't be.
describe("ChatIntroduction names no model while Auto is choosing", () => {
	it("says Alpha picks per message, and names no model, when auto-routing is on and the choice is Auto", async () => {
		appState.page.data = { autoRoutingEnabled: true };
		await render(ChatIntroduction, { currentModel: fakeModel("swiss-ai/apertus-v1.5-70b") });
		await expect.element(page.getByText(/^Alpha picks a model for each message\./)).toBeVisible();
		await expect.element(page.getByText(/Running on/)).not.toBeInTheDocument();
	});

	it("still names the model picked by hand while auto-routing is on", async () => {
		appState.page.data = { autoRoutingEnabled: true };
		modelChoice.set("apertus-70b");
		await render(ChatIntroduction, { currentModel: fakeModel("swiss-ai/apertus-v1.5-70b") });
		await expect.element(page.getByText(/^Running on /)).toBeVisible();
	});
});

// The picked model's measured weak spot is one quiet line on the empty state, since its
// Settings page is developer-only. Nothing is shown for a model with none, or while Auto is choosing.
describe("ChatIntroduction shows the picked model's known weak spot, and only that model's", () => {
	const weakSpot = "Often answers in Spanish when asked in Catalan.";

	it("shows the weak-spot line for a picked model that has one", async () => {
		await render(ChatIntroduction, {
			currentModel: { ...fakeModel("BSC-LT/ALIA-40b-instruct"), knownWeakSpot: weakSpot },
		});
		await expect.element(page.getByText(weakSpot)).toBeVisible();
	});

	it("shows no weak-spot line for a model with none on record", async () => {
		const { container } = await render(ChatIntroduction, {
			currentModel: fakeModel("mistral-large-2512"),
		});
		expect(container.querySelector("[data-known-weak-spot]")).toBeNull();
	});

	it("shows no weak-spot line while Auto is choosing, because no model is named yet", async () => {
		appState.page.data = { autoRoutingEnabled: true };
		const { container } = await render(ChatIntroduction, {
			currentModel: { ...fakeModel("BSC-LT/ALIA-40b-instruct"), knownWeakSpot: weakSpot },
		});
		expect(container.querySelector("[data-known-weak-spot]")).toBeNull();
	});
});

// A stand-in: the gateway answers an allowlisted id through a listed minor-version sibling.
describe("ChatIntroduction names a model a listed sibling answers for at the version that answers", () => {
	afterEach(() => setStandIns([]));

	it("reads the sibling's version on the serving line", async () => {
		const bielik = catalog.find((m) => m.id === "bielik-11b")!;
		setStandIns([{ id: bielik.gatewayId!, answeredBy: bielik.gatewayId!.replace(/v3\.\d+/, "v3.9") }]);
		await render(ChatIntroduction, { currentModel: fakeModel(bielik.gatewayId!) });
		await expect.element(page.getByText(/^Running on /)).toHaveTextContent(/Bielik 11B v3\.9/);
	});
});
