// The sidebar's needs-your-input marker (WaitingTasksStore): a conversation is marked while a task in it is
// parked and unmarked once it is answered; each parked task is reported once; the store keeps looking only while
// something is still open.
import { describe, expect, it, vi } from "vitest";
import { POLL_MS, WaitingTasksStore, newlyParked, type WaitingTasks } from "./waitingTasks.svelte";

function harness(answers: (WaitingTasks | undefined)[]) {
	const store = new WaitingTasksStore();
	const onParked = vi.fn();
	const timers: { fn: () => void; ms: number }[] = [];
	let i = 0;
	store.start({
		fetchTasks: async () => answers[Math.min(i++, answers.length - 1)],
		onParked,
		setTimer: (fn, ms) => timers.push({ fn, ms }),
		clearTimer: () => undefined,
	});
	return { store, onParked, timers };
}

const parked = (taskId: string, conversationId: string) => ({ taskId, conversationId });

describe("the sidebar's needs-your-input marker", () => {
	it("marks a conversation while its task is parked and clears it once the card is answered", async () => {
		const { store, timers } = harness([
			{ waiting: [], open: 1 },
			{ waiting: [parked("t1", "c1")], open: 1 },
			{ waiting: [], open: 1 },
		]);
		await store.refresh();
		expect(store.isWaiting("c1")).toBe(false);
		expect(timers.at(-1)?.ms).toBe(POLL_MS);
		await store.refresh();
		expect(store.isWaiting("c1")).toBe(true);
		expect(store.isWaiting("c2")).toBe(false);
		await store.refresh();
		expect(store.isWaiting("c1")).toBe(false);
	});

	it("reports each parked task once, one already parked at the first look included", async () => {
		const { store, onParked } = harness([
			{ waiting: [parked("old", "c0")], open: 2 },
			{ waiting: [parked("old", "c0"), parked("t1", "c1")], open: 2 },
			{ waiting: [parked("old", "c0"), parked("t1", "c1")], open: 2 },
		]);
		await store.refresh();
		expect(store.isWaiting("c0")).toBe(true);
		await store.refresh();
		await store.refresh();
		expect(onParked.mock.calls).toEqual([[parked("old", "c0")], [parked("t1", "c1")]]);
	});

	it("stops looking once nothing is open, and a failed look keeps what it last showed", async () => {
		const { store, timers } = harness([{ waiting: [parked("t1", "c1")], open: 1 }, undefined, { waiting: [], open: 0 }]);
		await store.refresh();
		const afterFirst = timers.length;
		await store.refresh();
		expect(store.isWaiting("c1"), "a failed look clears nothing").toBe(true);
		expect(timers.length, "a failed look keeps polling while the last good one had something open").toBe(afterFirst + 1);
		await store.refresh();
		expect(store.isWaiting("c1")).toBe(false);
		expect(timers.length, "nothing open: no next look").toBe(afterFirst + 1);
	});

	it("newlyParked names only the tasks that were not parked before", () => {
		expect(newlyParked([parked("a", "c")], [parked("a", "c"), parked("b", "d")])).toEqual([parked("b", "d")]);
	});
});
