import BackgroundTaskNotice from "./BackgroundTaskNotice.svelte";
import { render, cleanup } from "vitest-browser-svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backgroundGenerationEntries, removeBackgroundGeneration } from "$lib/chat/stores/backgroundGenerations";

const CONV = "6b13d1373622e08e9124746c";

function answerTasks(state: string) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(JSON.stringify({ tasks: [{ id: "t1", state }] }), { headers: { "content-type": "application/json" } }))
	);
}

describe("BackgroundTaskNotice while a long task runs", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		removeBackgroundGeneration(CONV);
	});

	// The worker saves the task's turn as each step starts and ends. The page follows those saves only for
	// a conversation tracked as a background generation (BackgroundGenerationPoller), so a page opened while
	// the task runs has to track it to show the steps as they happen.
	it("tracks the conversation while its task runs, so each saved step reloads the page", async () => {
		answerTasks("running");
		await render(BackgroundTaskNotice, { conversationId: CONV });
		await expect.poll(() => backgroundGenerationEntries.some((e) => e.id === CONV)).toBe(true);
	});

	it("stops tracking once the task is done", async () => {
		answerTasks("done");
		await render(BackgroundTaskNotice, { conversationId: CONV });
		await new Promise((r) => setTimeout(r, 300));
		expect(backgroundGenerationEntries.some((e) => e.id === CONV)).toBe(false);
	});
});
