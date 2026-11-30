import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
	rows: new Map<string, { id: string; conversationId: string; originGenerationId: string | null; generationId: string | null; task: string; webSearchMode: string; state: string }>(),
	touched: [] as Array<{ id: string; generationId?: string }>,
}));
vi.mock("$lib/chat/server/db/backgroundTasks", () => ({
	startBackgroundTask: async (id: string) => {
		const r = db.rows.get(id);
		if (!r || !["queued", "interrupted"].includes(r.state)) return null;
		r.state = "running";
		return { ...r };
	},
	touchBackgroundTask: async (id: string, generationId?: string) => {
		db.touched.push({ id, generationId });
		const r = db.rows.get(id);
		if (r && generationId) r.generationId = generationId;
	},
	finishBackgroundTask: async (id: string, state: string) => {
		db.rows.get(id)!.state = state;
	},
	interruptStaleBackgroundTasks: async () => [],
}));

import { runLongTask, type LongTaskDeps } from "./longTask";

function queued(over: Partial<{ originGenerationId: string }> = {}) {
	db.rows.set("t1", { id: "t1", conversationId: "c1", originGenerationId: over.originGenerationId ?? null, generationId: null, task: "build the package", webSearchMode: "auto", state: "queued" });
}

function deps(over: Partial<LongTaskDeps> = {}) {
	const posted: Array<{ data: Record<string, unknown>; locals: App.Locals; id: string }> = [];
	const statuses = new Map<string, "in_flight" | "complete" | "error">();
	const d: LongTaskDeps = {
		target: async () => ({ locals: { sessionId: "s", isAdmin: false } as App.Locals, parentId: "m-assistant" }),
		post: async (event) => {
			const data = JSON.parse(String((await event.request.formData()).get("data")));
			posted.push({ data, locals: event.locals, id: event.params.id });
			statuses.set(data.generationId, "complete");
			return new Response("{}\n{}\n", { status: 200 });
		},
		generationStatus: async (id) => statuses.get(id) ?? null,
		asOwner: (_locals, fn) => fn(),
		keepAlive: async () => {},
		newId: () => "g-task",
		sleep: async () => {},
		...over,
	};
	return { d, posted, statuses };
}

beforeEach(() => {
	db.rows.clear();
	db.touched.length = 0;
});

describe("a long task runs as the conversation's next turn", () => {
	it("posts the task under the newest assistant message, marked as a background task, and ends done", async () => {
		queued();
		const { d, posted } = deps();
		expect(await runLongTask("t1", d)).toBe("done");
		expect(posted).toHaveLength(1);
		expect(posted[0].id).toBe("c1");
		expect(posted[0].data).toMatchObject({ inputs: "build the package", id: "m-assistant", generationId: "g-task", webSearchMode: "auto" });
		expect(posted[0].locals.backgroundTask).toEqual({ id: "t1" });
		expect(db.rows.get("t1")).toMatchObject({ state: "done", generationId: "g-task" });
	});

	it("waits for the turn that started it to end before posting", async () => {
		queued({ originGenerationId: "g-origin" });
		let polls = 0;
		const { d, posted, statuses } = deps();
		const inner = d.generationStatus;
		d.generationStatus = async (id) => {
			if (id !== "g-origin") return inner(id);
			polls++;
			return polls < 3 ? "in_flight" : "complete";
		};
		await runLongTask("t1", d);
		expect(polls).toBe(3);
		expect(posted).toHaveLength(1);
		expect(statuses.get("g-task")).toBe("complete");
	});

	it("never runs a task twice: a second run of a taken task is skipped", async () => {
		queued();
		const { d, posted } = deps();
		await runLongTask("t1", d);
		expect(await runLongTask("t1", d)).toBe("skipped");
		expect(posted).toHaveLength(1);
	});

	it("fails the task, without throwing, when the handler refuses the turn or the turn errors", async () => {
		queued();
		const refused = deps({ post: async () => new Response(null, { status: 429 }) });
		expect(await runLongTask("t1", refused.d)).toBe("failed");
		expect(db.rows.get("t1")?.state).toBe("failed");

		queued();
		const errored = deps();
		errored.d.post = async (event) => {
			const data = JSON.parse(String((await event.request.formData()).get("data")));
			errored.statuses.set(data.generationId, "error");
			return new Response("{}\n", { status: 200 });
		};
		expect(await runLongTask("t1", errored.d)).toBe("failed");
	});

	it("keeps the conversation fresh while its turn runs, so a page never declares a live task dead", async () => {
		vi.useFakeTimers();
		try {
			queued({ originGenerationId: "g-origin" });
			const kept: string[] = [];
			let releaseTurn!: () => void;
			const turnHeld = new Promise<void>((r) => (releaseTurn = r));
			let originPolls = 0;
			const { d, statuses } = deps({ keepAlive: async (id) => void kept.push(id), touchEveryMs: 1_000 });
			const inner = d.generationStatus;
			d.generationStatus = async (id) => (id === "g-origin" ? (++originPolls < 3 ? "in_flight" : "complete") : inner(id));
			let waitingOnOrigin!: () => void;
			const originWait = new Promise<void>((r) => (waitingOnOrigin = r));
			d.sleep = async () => {
				waitingOnOrigin();
				await new Promise<void>((r) => setTimeout(r, 2_000));
			};
			d.post = async (event) => {
				const data = JSON.parse(String((await event.request.formData()).get("data")));
				await turnHeld;
				statuses.set(data.generationId, "complete");
				return new Response("{}\n", { status: 200 });
			};
			const run = runLongTask("t1", d);
			await originWait;
			await vi.advanceTimersByTimeAsync(1_500);
			// The origin turn is still running: it keeps the conversation fresh itself.
			expect(kept).toEqual([]);
			await vi.advanceTimersByTimeAsync(6_000);
			const during = kept.length;
			expect(during).toBeGreaterThan(0);
			expect(kept.every((id) => id === "c1")).toBe(true);
			releaseTurn();
			expect(await run).toBe("done");
			await vi.advanceTimersByTimeAsync(5_000);
			// Stopped with the turn: a task that ended leaves the conversation's clock alone.
			expect(kept.length).toBe(during);
		} finally {
			vi.useRealTimers();
		}
	});

	it("fails the task when its conversation is gone", async () => {
		queued();
		const { d, posted } = deps({ target: async () => null });
		expect(await runLongTask("t1", d)).toBe("failed");
		expect(posted).toHaveLength(0);
	});
});
