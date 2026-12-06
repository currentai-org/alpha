import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
	expireCutoffs: [] as Date[],
	rows: new Map<string, { id: string; conversationId: string; originGenerationId: string | null; generationId: string | null; task: string; webSearchMode: string; state: string; reason?: string | null; confirmId?: string | null; confirmCall?: string | null }>(),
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
	finishBackgroundTask: async (id: string, state: string, reason?: string) => {
		const r = db.rows.get(id)!;
		if (!["queued", "running"].includes(r.state)) return;
		r.state = state;
		r.reason = state === "failed" ? (reason ?? "error") : null;
	},
	readBackgroundTask: async (id: string) => db.rows.get(id) ?? null,
	expireQueuedBackgroundTasks: async (cutoff: Date) => (db.expireCutoffs.push(cutoff), ["t-old"]),
	interruptBackgroundTask: async (id: string) => {
		const r = db.rows.get(id);
		if (r?.state === "running") r.state = "interrupted";
	},
	interruptStaleBackgroundTasks: async () => [],
	takeParkedCard: async (id: string, confirmId: string) => {
		const r = db.rows.get(id);
		if (r?.confirmId !== confirmId) return false;
		r.confirmId = null;
		r.confirmCall = null;
		return true;
	},
}));

import { interruptStaleTasks, LongTaskTurnFailed, QUEUED_EXPIRE_MS, runLongTask, stopLongTasksForRestart, type LongTaskDeps } from "./longTask";

function queued(over: Partial<{ originGenerationId: string; generationId: string; state: string }> = {}) {
	db.rows.set("t1", { id: "t1", conversationId: "c1", originGenerationId: over.originGenerationId ?? null, generationId: over.generationId ?? null, task: "build the package", webSearchMode: "auto", state: over.state ?? "queued" });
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
		cutTurn: async () => null,
		cardAnswer: async () => null,
		expireCard: async () => true,
		stopTurn: () => {},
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
		expect(posted[0].locals.backgroundTask).toMatchObject({ id: "t1" });
		expect(posted[0].locals.backgroundTask?.resume).toBeUndefined();
		expect(db.rows.get("t1")).toMatchObject({ state: "done", generationId: "g-task" });
	});

	it("a turn that parks on a card ends the run without finishing the task, even when the answer already queued it", async () => {
		queued();
		const { d } = deps({
			post: async (event) => {
				// What turnKit's park hook does: the row moves to parked, and the person answers at once.
				db.rows.get("t1")!.state = "queued";
				event.locals.backgroundTask?.onPark?.();
				return new Response("{}\n", { status: 200 });
			},
		});
		expect(await runLongTask("t1", d)).toBe("parked");
		expect(db.rows.get("t1")?.state).toBe("queued");
	});

	it("a parked task's next run writes on in the parked answer with the card's call, arguments, answer and id, and takes the card once", async () => {
		queued({ generationId: "g-parked" });
		Object.assign(db.rows.get("t1")!, { confirmId: "card-1", confirmCall: "gated__delete_file" });
		const { d, posted } = deps({
			cutTurn: async () => "m-parked",
			cardAnswer: async (conversationId, confirmId) =>
				conversationId === "c1" && confirmId === "card-1" ? { args: { path: "notes.txt" }, decision: "allow" } : null,
		});
		expect(await runLongTask("t1", d)).toBe("done");
		expect(posted).toHaveLength(1);
		expect(posted[0].data).toMatchObject({ id: "m-parked", is_retry: true });
		expect(posted[0].locals.backgroundTask?.resume).toEqual({ call: "gated__delete_file", args: { path: "notes.txt" }, decision: "allow", confirmId: "card-1" });
		expect(db.rows.get("t1")?.confirmId).toBeNull();
	});

	it("a resumed run waits for the turn its card parked to end before writing in the same answer", async () => {
		queued({ generationId: "g-parked" });
		Object.assign(db.rows.get("t1")!, { confirmId: "card-1", confirmCall: "gated__delete_file" });
		let parkedPolls = 0;
		const order: string[] = [];
		const { d, posted } = deps({
			cutTurn: async () => "m-parked",
			cardAnswer: async () => ({ args: { path: "notes.txt" }, decision: "allow" }),
		});
		const inner = d.generationStatus;
		d.generationStatus = async (id) => {
			if (id !== "g-parked") return inner(id);
			order.push("poll");
			return ++parkedPolls < 3 ? "in_flight" : "complete";
		};
		const post = d.post;
		d.post = async (event) => {
			order.push("post");
			return post(event);
		};
		expect(await runLongTask("t1", d)).toBe("done");
		expect(posted).toHaveLength(1);
		expect(order, "the resumed turn posted while the parked turn was still writing").toEqual(["poll", "poll", "poll", "post"]);
	});

	it("a resumed run waits at most two minutes on a parked turn a dead worker left marked in flight", async () => {
		queued({ generationId: "g-parked" });
		Object.assign(db.rows.get("t1")!, { confirmId: "card-1", confirmCall: "gated__delete_file" });
		let clock = 0;
		const { d, posted } = deps({
			cutTurn: async () => "m-parked",
			cardAnswer: async () => ({ args: { path: "notes.txt" }, decision: "allow" }),
			now: () => clock,
			sleep: async (ms: number) => void (clock += ms),
		});
		const inner = d.generationStatus;
		d.generationStatus = async (id) => (id === "g-parked" ? "in_flight" : inner(id));
		await runLongTask("t1", d);
		expect(posted).toHaveLength(1);
		expect(clock).toBeGreaterThanOrEqual(2 * 60_000);
		expect(clock).toBeLessThan(3 * 60_000);
	});

	it("a run whose card another run already took posts no resumed call", async () => {
		queued({ generationId: "g-parked" });
		Object.assign(db.rows.get("t1")!, { confirmId: "card-1", confirmCall: "gated__delete_file" });
		const { d, posted } = deps({
			cutTurn: async () => "m-parked",
			cardAnswer: async () => {
				db.rows.get("t1")!.confirmId = null;
				return { args: { path: "notes.txt" }, decision: "allow" };
			},
		});
		await runLongTask("t1", d);
		expect(posted.every((p) => p.locals.backgroundTask?.resume === undefined)).toBe(true);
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
		expect(db.rows.get("t1")).toMatchObject({ state: "failed", reason: "refused" });

		queued();
		const errored = deps();
		errored.d.post = async (event) => {
			const data = JSON.parse(String((await event.request.formData()).get("data")));
			errored.statuses.set(data.generationId, "error");
			return new Response("{}\n", { status: 200 });
		};
		expect(await runLongTask("t1", errored.d)).toBe("failed");
		expect(db.rows.get("t1")?.reason).toBe("error");
	});

	it("a task the person canceled while it waited on the turn that started it posts nothing and stays canceled", async () => {
		queued({ originGenerationId: "g-origin" });
		const { d, posted } = deps();
		d.generationStatus = async () => "complete";
		d.target = async () => {
			throw new Error("a canceled task must not look its conversation up");
		};
		const inner = d.generationStatus;
		d.generationStatus = async (id) => {
			db.rows.get("t1")!.state = "canceled";
			return inner(id);
		};
		await runLongTask("t1", d);
		expect(posted).toHaveLength(0);
		expect(db.rows.get("t1")?.state).toBe("canceled");
	});

	it("a task canceled while its turn ran stays canceled when the turn ends", async () => {
		queued();
		const { d, statuses } = deps();
		d.post = async (event) => {
			const data = JSON.parse(String((await event.request.formData()).get("data")));
			db.rows.get("t1")!.state = "canceled";
			statuses.set(data.generationId, "complete");
			return new Response("{}\n", { status: 200 });
		};
		await runLongTask("t1", d);
		expect(db.rows.get("t1")?.state).toBe("canceled");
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
		expect(db.rows.get("t1")?.reason).toBe("gone");
	});
});

describe("a worker that is told to stop hands its running tasks to the next worker", () => {
	it("stops the running turn as the stop button does, and leaves the task interrupted with its turn named", async () => {
		queued();
		const stopped: string[] = [];
		let endTurn!: () => void;
		const { d, statuses } = deps({ stopTurn: (id) => void (stopped.push(id), endTurn()) });
		let posted!: () => void;
		const turnPosted = new Promise<void>((r) => (posted = r));
		d.post = async (event) => {
			const data = JSON.parse(String((await event.request.formData()).get("data")));
			posted();
			// The handler saves the answer so far as interrupted and ends its generation complete.
			await new Promise<void>((r) => (endTurn = r));
			statuses.set(data.generationId, "complete");
			return new Response("{}\n", { status: 200 });
		};
		const run = runLongTask("t1", d);
		await turnPosted;
		expect(stopLongTasksForRestart()).toBe(1);
		expect(await run).toBe("restart");
		expect(stopped).toEqual(["c1"]);
		expect(db.rows.get("t1")).toMatchObject({ state: "interrupted", generationId: "g-task" });
		expect(stopLongTasksForRestart()).toBe(0);
	});

	it("a task still waiting on the turn that started it stops waiting and posts nothing", async () => {
		queued({ originGenerationId: "g-origin" });
		const { d, posted } = deps();
		d.generationStatus = async () => "in_flight";
		d.sleep = async () => void stopLongTasksForRestart();
		expect(await runLongTask("t1", d)).toBe("restart");
		expect(posted).toHaveLength(0);
		expect(db.rows.get("t1")?.state).toBe("interrupted");
	});

	it("the next run continues the cut answer instead of asking the task again", async () => {
		queued({ generationId: "g-cut", state: "interrupted" });
		const { d, posted } = deps({ cutTurn: async (_c, g) => (g === "g-cut" ? "m-cut" : null) });
		expect(await runLongTask("t1", d)).toBe("done");
		expect(posted).toHaveLength(1);
		expect(posted[0].data).toMatchObject({ id: "m-cut", is_continue: true, generationId: "g-task" });
		expect(posted[0].data.inputs).toBeUndefined();
	});

	it("an answer stopped before it had any text, which continue refuses, is retried beside the cut one", async () => {
		queued({ generationId: "g-cut", state: "interrupted" });
		const { d, posted, statuses } = deps({ cutTurn: async () => "m-cut" });
		d.post = async (event) => {
			const data = JSON.parse(String((await event.request.formData()).get("data")));
			posted.push({ data, locals: event.locals, id: event.params.id });
			if (data.is_continue) return new Response(null, { status: 409 });
			statuses.set(data.generationId, "complete");
			return new Response("{}\n", { status: 200 });
		};
		expect(await runLongTask("t1", d)).toBe("done");
		expect(posted.map((p) => p.data)).toMatchObject([
			{ id: "m-cut", is_continue: true },
			{ id: "m-cut", is_retry: true },
		]);
		expect(posted.every((p) => p.data.inputs === undefined)).toBe(true);
	});

	it("a task whose earlier turn never saved an answer asks the task as it first did", async () => {
		queued({ generationId: "g-lost", state: "interrupted" });
		const { d, posted } = deps({ cutTurn: async () => null });
		expect(await runLongTask("t1", d)).toBe("done");
		expect(posted[0].data).toMatchObject({ inputs: "build the package", id: "m-assistant" });
	});
});

describe("each long task run reports what became of it, with no browser attached", () => {
	it("a finished task sends one long_task_finished event with its outcome, time, rounds and tokens", async () => {
		queued();
		const reports: unknown[] = [];
		let t = 1_000;
		const { d } = deps({ now: () => t, turnTotals: () => ((t += 4_000), { rounds: 3, tokens: 1_200 }), report: (p) => reports.push(p) });
		expect(await runLongTask("t1", d)).toBe("done");
		expect(reports).toEqual([{ task_id: "t1", outcome: "done", reason: undefined, ms: 4_000, rounds: 3, tokens: 1_200 }]);
	});

	it("a picked-up turn that posts twice reports the rounds and tokens of both posts", async () => {
		queued({ generationId: "g-cut", state: "interrupted" });
		const reports: Array<{ rounds: number; tokens: number }> = [];
		const { d, posted, statuses } = deps({ cutTurn: async () => "m-cut", turnTotals: () => ({ rounds: 1, tokens: 100 }), report: (p) => reports.push(p) });
		d.post = async (event) => {
			const data = JSON.parse(String((await event.request.formData()).get("data")));
			posted.push({ data, locals: event.locals, id: event.params.id });
			if (data.is_continue) return new Response("", { status: 409 });
			statuses.set(data.generationId, "complete");
			return new Response("{}\n", { status: 200 });
		};
		expect(await runLongTask("t1", d)).toBe("done");
		expect(reports).toMatchObject([{ outcome: "done", rounds: 2, tokens: 200 }]);
	});

	it("a turn the handler refuses reports failed with the reason the task is marked with", async () => {
		queued();
		const reports: unknown[] = [];
		const { d } = deps({ post: async () => new Response(null, { status: 429 }), report: (p) => reports.push(p) });
		expect(await runLongTask("t1", d)).toBe("failed");
		expect(reports).toMatchObject([{ task_id: "t1", outcome: "failed", reason: "refused" }]);
	});

	it("an exception in the run goes to error tracking with the task's id, and the run reports failed", async () => {
		queued();
		const reports: unknown[] = [];
		const errors: Array<{ err: unknown; taskId: string }> = [];
		const boom = new Error("the conversation store is down");
		const { d } = deps({
			target: async () => {
				throw boom;
			},
			report: (p) => reports.push(p),
			reportError: (err, taskId) => errors.push({ err, taskId }),
		});
		expect(await runLongTask("t1", d)).toBe("failed");
		expect(errors).toEqual([{ err: boom, taskId: "t1" }]);
		expect(reports).toMatchObject([{ outcome: "failed", reason: "error" }]);
		expect(db.rows.get("t1")?.state).toBe("failed");
	});

	it("a turn the handler refuses, or one that ends without an answer, goes to error tracking with the task's id", async () => {
		queued();
		const errors: Array<{ err: unknown; taskId: string }> = [];
		const refused = deps({ post: async () => new Response(null, { status: 500 }), reportError: (err, taskId) => errors.push({ err, taskId }) });
		expect(await runLongTask("t1", refused.d)).toBe("failed");

		queued();
		const errored = deps({ reportError: (err, taskId) => errors.push({ err, taskId }) });
		errored.d.post = async (event) => {
			const data = JSON.parse(String((await event.request.formData()).get("data")));
			errored.statuses.set(data.generationId, "error");
			return new Response("{}\n", { status: 200 });
		};
		expect(await runLongTask("t1", errored.d)).toBe("failed");

		expect(errors.map((e) => e.taskId)).toEqual(["t1", "t1"]);
		expect(errors.map((e) => (e.err as LongTaskTurnFailed).reason)).toEqual(["refused", "error"]);
		expect(errors[0].err).toBeInstanceOf(LongTaskTurnFailed);
		expect(String((errors[0].err as Error).message)).toContain("500");
	});

	it("a task the person canceled while its turn ran sends nothing to error tracking", async () => {
		queued();
		const errors: unknown[] = [];
		const { d, statuses } = deps({ reportError: (err) => errors.push(err) });
		d.post = async (event) => {
			const data = JSON.parse(String((await event.request.formData()).get("data")));
			db.rows.get("t1")!.state = "canceled";
			statuses.set(data.generationId, "error");
			return new Response("{}\n", { status: 200 });
		};
		await runLongTask("t1", d);
		expect(errors).toEqual([]);
		expect(db.rows.get("t1")?.state).toBe("canceled");
	});

	it("a broken reporter never fails the task", async () => {
		queued();
		const { d } = deps({
			report: () => {
				throw new Error("analytics down");
			},
		});
		expect(await runLongTask("t1", d)).toBe("done");
		expect(db.rows.get("t1")?.state).toBe("done");
	});

	it("a run that finds the task already taken reports nothing", async () => {
		queued({ state: "running" });
		const reports: unknown[] = [];
		const { d } = deps({ report: (p) => reports.push(p) });
		expect(await runLongTask("t1", d)).toBe("skipped");
		expect(reports).toEqual([]);
	});
});

describe("the minute sweep", () => {
	it("fails queued tasks no worker took within the hour as expired", async () => {
		db.expireCutoffs.length = 0;
		await interruptStaleTasks(() => 10 * 60 * 60_000);
		expect(QUEUED_EXPIRE_MS).toBe(60 * 60_000);
		expect(db.expireCutoffs).toEqual([new Date(9 * 60 * 60_000)]);
	});
});
