import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { scheduleKit, SCHEDULE_RUN_TOOL, type ScheduleKitDeps } from "./scheduleKit";
import type { ConfirmDecision, ConfirmStore } from "./confirm";

function confirmStore(answer: ConfirmDecision | undefined): ConfirmStore & { opened: unknown[] } {
	const opened: unknown[] = [];
	return {
		opened,
		open: async (card) => {
			opened.push(card);
			return "cf1";
		},
		read: async () => (answer === "allow" ? "accept" : answer === "deny" ? "decline" : undefined),
		expire: async () => true,
	};
}

const NEXT = [new Date("2027-01-04T08:00:00Z"), new Date("2027-01-05T08:00:00Z"), new Date("2027-01-06T08:00:00Z")];

function kit(answer: ConfirmDecision | undefined, over: Partial<ScheduleKitDeps> = {}) {
	const created: { cron: string; tz: string; prompt: string }[] = [];
	const checked: [string, string][] = [];
	let t = 0;
	const confirm = confirmStore(answer);
	const k = scheduleKit({
		defaultTz: "Europe/Paris",
		check: async (cron, tz) => {
			checked.push([cron, tz]);
			return { ok: true, next: NEXT };
		},
		create: async (s) => {
			created.push(s);
			return { id: "s1" };
		},
		confirm,
		now: () => t,
		sleep: async (ms) => void (t += ms),
		confirmWindowMs: 5_000,
		...over,
	});
	return { k, created, checked, confirm };
}

const call = (id: string, args: Record<string, unknown> = { cron: "0 9 * * 1-5", when: "weekdays at 9:00", prompt: "Summarise yesterday's issues" }) => ({
	id,
	name: SCHEDULE_RUN_TOOL,
	arguments: JSON.stringify(args),
});

async function confirmAndRun(k: ReturnType<typeof kit>["k"], c: ReturnType<typeof call>) {
	const events: unknown[] = [];
	for await (const e of k.beforeRun!([c])) events.push(e);
	return { events, result: await k.run(c) };
}

describe("schedule_run stores a recurring run only after the person says yes", () => {
	it("a yes stores it in the person's timezone, and the card showed when it runs and the prompt first", async () => {
		const { k, created, confirm } = kit("allow");
		const { events, result } = await confirmAndRun(k, call("a"));
		const card = (events[0] as { agentConfirm: { title: string; summary: string } }).agentConfirm;
		expect(card.title).toBe("run this on a schedule");
		expect(card.summary).toContain("weekdays at 9:00 (Europe/Paris)");
		expect(card.summary).toContain("Settings → Scheduled runs");
		expect(card.summary).toContain("Summarise yesterday's issues");
		expect(confirm.opened).toHaveLength(1);
		expect(created).toEqual([{ cron: "0 9 * * 1-5", tz: "Europe/Paris", prompt: "Summarise yesterday's issues" }]);
		expect(result.mcpCall?.outcome).toBe("scheduled");
	});

	it("a timezone the model names wins over the person's own", async () => {
		const { k, created, checked } = kit("allow");
		await confirmAndRun(k, call("a", { cron: "30 7 * * *", timezone: "Asia/Tokyo", when: "daily at 7:30", prompt: "news" }));
		expect(checked).toEqual([["30 7 * * *", "Asia/Tokyo"]]);
		expect(created[0].tz).toBe("Asia/Tokyo");
	});

	it("a no, or no answer in time, stores nothing", async () => {
		for (const [answer, outcome] of [
			["deny", "declined"],
			["timeout", "timeout"],
		] as const) {
			const { k, created } = kit(answer);
			const { result } = await confirmAndRun(k, call("a"));
			expect(result.mcpCall?.outcome).toBe(outcome);
			expect(created).toEqual([]);
		}
	});

	it("a schedule the check refuses opens no card, and the model is told why", async () => {
		const { k, created, confirm } = kit("allow", { check: async () => ({ ok: false, text: "A schedule may run at most once every 60 minutes." }) });
		const { events, result } = await confirmAndRun(k, call("a", { cron: "*/5 * * * *", when: "every 5 minutes", prompt: "ping" }));
		expect(events).toEqual([]);
		expect(confirm.opened).toEqual([]);
		expect(created).toEqual([]);
		expect(result.mcpCall?.outcome).toBe("refused");
		expect(result.content).toContain("at most once every 60 minutes");
	});

	it("a call with no prompt opens no card", async () => {
		const { k, confirm } = kit("allow");
		const { result } = await confirmAndRun(k, call("a", { cron: "0 9 * * *", when: "daily" }));
		expect(confirm.opened).toEqual([]);
		expect(result.mcpCall?.outcome).toBe("refused");
	});

	it("a refusal at store time (the account's limit) reaches the model as words, not a failure", async () => {
		const { k } = kit("allow", { create: async () => ({ refused: "You already have 10 schedules. Stop one in Settings first." }) });
		const { result } = await confirmAndRun(k, call("a"));
		expect(result.mcpCall?.outcome).toBe("refused");
		expect(result.content).toContain("10 schedules");
	});
});
