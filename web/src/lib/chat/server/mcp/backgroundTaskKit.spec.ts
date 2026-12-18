import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { backgroundTaskKit, logLongTaskPostureAtBoot, longTasksAvailable, RUN_IN_BACKGROUND_TOOL, type BackgroundTaskDeps } from "./backgroundTaskKit";
import type { ConfirmDecision, ConfirmStore } from "./confirm";

function confirmStore(answer: ConfirmDecision | undefined): ConfirmStore & { opened: unknown[] } {
	const opened: unknown[] = [];
	return {
		opened,
		open: async (card) => {
			opened.push(card);
			return "cf1";
		},
		// awaitConfirmation polls this; undefined keeps it waiting until the window ends.
		read: async () => (answer === "allow" ? "accept" : answer === "deny" ? "decline" : undefined),
		expire: async () => true,
	};
}

function kit(answer: ConfirmDecision | undefined, over: Partial<BackgroundTaskDeps> = {}) {
	const queued: Parameters<BackgroundTaskDeps["enqueue"]>[0][] = [];
	let t = 0;
	const k = backgroundTaskKit({
		conversationId: "c1",
		originGenerationId: "g-origin",
		webSearchMode: "auto",
		enqueue: async (task) => void queued.push(task),
		confirm: confirmStore(answer),
		now: () => t,
		sleep: async (ms) => void (t += ms),
		newId: () => "task-1",
		confirmWindowMs: 5_000,
		...over,
	});
	return { k, queued };
}

const call = (id: string, task = "build the package and run its tests") => ({
	id,
	name: RUN_IN_BACKGROUND_TOOL,
	arguments: JSON.stringify({ task }),
});

async function confirmAndRun(k: ReturnType<typeof kit>["k"], c: ReturnType<typeof call>) {
	const events: unknown[] = [];
	for await (const e of k.beforeRun!([c])) events.push(e);
	return { events, result: await k.run(c) };
}

describe("run_in_background queues a long task only after the person says yes", () => {
	it("a yes queues the task under this turn's generation, with its search setting, and the card came first", async () => {
		const { k, queued } = kit("allow");
		const { events, result } = await confirmAndRun(k, call("a"));
		expect(events[0]).toMatchObject({ agentConfirm: { confirmId: "cf1", title: "run this task in the background" } });
		expect(queued).toEqual([
			{ id: "task-1", conversationId: "c1", originGenerationId: "g-origin", task: "build the package and run its tests", webSearchMode: "auto" },
		]);
		expect(result.mcpCall?.outcome).toBe("queued");
		expect(result.content).toContain("task-1");
	});

	it("a no, or no answer in time, queues nothing and tells the model so", async () => {
		for (const [answer, outcome] of [
			["deny", "declined"],
			["timeout", "timeout"],
		] as const) {
			const { k, queued } = kit(answer);
			const { result } = await confirmAndRun(k, call("a"));
			expect(result.mcpCall?.outcome).toBe(outcome);
			expect(queued).toEqual([]);
		}
	});

	it("with the day's long-task budget spent, no card opens, nothing is queued, and the model is told when it comes back", async () => {
		const confirm = confirmStore("allow");
		const text = "Today's budget for long tasks on this account is used up. It starts coming back in 3 hours.";
		const { k, queued } = kit("allow", { confirm, budgetRoom: async () => ({ ok: false, text }) });
		const { events, result } = await confirmAndRun(k, call("a"));
		expect(confirm.opened).toEqual([]);
		expect(events).toEqual([]);
		expect(queued).toEqual([]);
		expect(result.mcpCall?.outcome).toBe("over_budget");
		expect(result.content).toContain(text);
	});

	it("with the account's most unfinished tasks already queued, no card opens and the model is told only what the gate said", async () => {
		const confirm = confirmStore("allow");
		const text = "This account already has 2 long tasks waiting or running, which is as many as it can have at once. Ask again once one of them finishes.";
		const { k, queued } = kit("allow", { confirm, budgetRoom: async () => ({ ok: false, text }) });
		const { result } = await confirmAndRun(k, call("a"));
		expect(confirm.opened).toEqual([]);
		expect(queued).toEqual([]);
		expect(result.content).toContain(text);
		expect(result.content).not.toMatch(/comes back/);
	});

	it("with budget left, the card opens and a yes queues the task", async () => {
		const { k, queued } = kit("allow", { budgetRoom: async () => ({ ok: true }) });
		const { result } = await confirmAndRun(k, call("a"));
		expect(result.mcpCall?.outcome).toBe("queued");
		expect(queued).toHaveLength(1);
	});

	it("without a card to show, nothing is queued", async () => {
		const { k, queued } = kit("allow", { confirm: undefined });
		const { result } = await confirmAndRun(k, call("a"));
		expect(result.mcpCall?.outcome).toBe("declined");
		expect(queued).toEqual([]);
	});

	it("queues one task per turn", async () => {
		const { k, queued } = kit("allow");
		await confirmAndRun(k, call("a"));
		const second = await confirmAndRun(k, call("b", "and another"));
		expect(second.result.mcpCall?.outcome).toBe("already_queued");
		expect(queued).toHaveLength(1);
	});

	it("a queue that refuses the task is reported as not queued", async () => {
		const { k } = kit("allow", { enqueue: async () => Promise.reject(new Error("queue long-task does not exist")) });
		const { result } = await confirmAndRun(k, call("a"));
		expect(result.mcpCall?.outcome).toBe("failed");
		expect(result.content).toContain("could not be queued");
	});
});

describe("longTasksAvailable", () => {
	it("is on only where WORKER_LONG_TASKS says a worker runs", () => {
		expect(longTasksAvailable({})).toBe(false);
		expect(longTasksAvailable({ WORKER_LONG_TASKS: "0" })).toBe(false);
		expect(longTasksAvailable({ WORKER_LONG_TASKS: "on" })).toBe(true);
		expect(longTasksAvailable({ WORKER_LONG_TASKS: "1" })).toBe(true);
	});
});

// The boot log is where a self-host's operator learns whether long tasks run, and what turns them on.
describe("logLongTaskPostureAtBoot", () => {
	const boot = (selfHost: boolean, agentUrl: string, worker: string) => {
		const info = vi.fn();
		logLongTaskPostureAtBoot({ info }, { selfHost: () => selfHost, agentUrl: () => agentUrl, env: { WORKER_LONG_TASKS: worker } });
		return info;
	};

	it("says long tasks are off, and how to turn them on, on a self-host with no agent service", () => {
		const info = boot(true, "", "on");
		expect(info).toHaveBeenCalledTimes(1);
		expect(info.mock.calls[0][0]).toMatchObject({ longTasks: false, agentService: false });
		expect(info.mock.calls[0][1]).toMatch(/long tasks are off[^]*no agent service[^]*ALPHA_PICK=agent=docker/);
	});

	it("names a profile deploy/compose.yaml has and a section selfhost/README.md has", () => {
		const repoFile = (path: string) => readFileSync(new URL(`../../../../../../${path}`, import.meta.url), "utf8");
		const [, profile, section] = /--profile (\S+) \(selfhost\/README\.md, "([^"]+)"\)/.exec(boot(true, "", "on").mock.calls[0][1]) ?? [];
		expect(repoFile("deploy/compose.yaml")).toMatch(new RegExp(`^ +profiles: \\[${profile}\\]$`, "m"));
		expect(repoFile("selfhost/README.md")).toMatch(new RegExp(`^## ${section}\\b`, "m"));
	});

	it("says long tasks are on with the agent service and the worker", () => {
		const info = boot(true, "http://agent:8731", "on");
		expect(info.mock.calls[0][0]).toMatchObject({ longTasks: true });
		expect(info.mock.calls[0][1]).toMatch(/long tasks are on/);
	});

	it("names the missing worker when only the sandbox is there", () => {
		expect(boot(true, "http://agent:8731", "").mock.calls[0][1]).toMatch(/long tasks are off[^]*WORKER_LONG_TASKS/);
	});

	it("logs nothing on a hosted edition", () => {
		expect(boot(false, "", "").mock.calls).toHaveLength(0);
	});
});
