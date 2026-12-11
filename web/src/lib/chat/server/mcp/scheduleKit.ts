// `schedule_run`: a person asks chat for a recurring run ("every weekday at 9, summarise yesterday's issues").
// The call opens a card with the prompt, when it runs in the person's timezone, and the next runs; only a yes
// stores it (worker/userSchedules.ts createUserSchedule). Each run is then a long task in this conversation,
// queued by the worker at each firing, until the person stops it in Settings → Scheduled runs.
//
// Offered beside run_in_background, so only where a worker runs, and only to a signed-in account: a schedule
// belongs to an account, and a guest's session ends.
import { logger } from "$lib/chat/server/logger";
import type { NativeToolKit, NativeToolResult, StreamedToolCall } from "$lib/chat/server/endpoints/types";
import { parseToolArgs } from "./schema";
import { awaitConfirmation, CONFIRM_WINDOW_MS, type ConfirmDecision, type ConfirmStore } from "./confirm";
import { BACKGROUND_TASK_SERVER } from "./backgroundTaskKit";

export const SCHEDULE_RUN_TOOL = "schedule_run";
const SERVER = BACKGROUND_TASK_SERVER;
/** The longest prompt kept: each run reads it as its message. */
const MAX_PROMPT_CHARS = 8_000;

export const SCHEDULE_RUN_CLAUSE = `Call ${SCHEDULE_RUN_TOOL} when the person asks for something to run again and again on a schedule ("every morning", "each Monday at 9"), with a five-field cron for when, the person's IANA timezone when they name one, a few words saying when in plain language, and the prompt each run will answer. Calling it shows the person a card to confirm, so call it rather than asking first. Each run is a background task in this conversation, and its answer appears here. Say they can stop it in Settings → Scheduled runs. A one-off task for now is run_in_background, not a schedule.`;

const definitions: NativeToolKit["definitions"] = [
	{
		type: "function",
		function: {
			name: SCHEDULE_RUN_TOOL,
			description:
				"Set up a recurring run: the prompt runs as a background task in this conversation at each time the cron names, until the person stops it. Calling it shows the person a card to confirm, so call it instead of asking first.",
			parameters: {
				type: "object",
				properties: {
					cron: { type: "string", description: "Five-field cron: minute hour day-of-month month day-of-week. Example: 0 9 * * 1-5 for weekdays at 9:00." },
					timezone: { type: "string", description: "IANA timezone the cron is read in, such as Europe/Paris. Leave out to use the person's own." },
					when: { type: "string", description: "When it runs, in a few plain words, for the card: 'weekdays at 9:00'." },
					prompt: { type: "string", description: "What each run does, self-contained, as the person would ask it." },
				},
				required: ["cron", "when", "prompt"],
			},
		},
	},
];

export type ScheduleCheck = { ok: true; next: Date[] } | { ok: false; text: string };

export interface ScheduleKitDeps {
	/** The person's timezone, for a call that names none. */
	defaultTz: string;
	/** Refuses a cron or timezone the worker would not run, or one too frequent; otherwise the next runs. */
	check(cron: string, tz: string): Promise<ScheduleCheck>;
	/** Stores the schedule and puts it in place. Throws ScheduleRefused-like errors with words for the person. */
	create(s: { cron: string; tz: string; prompt: string }): Promise<{ id: string } | { refused: string }>;
	confirm?: ConfirmStore;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	confirmWindowMs?: number;
	signal?: AbortSignal;
}

type Args = { cron: string; tz: string; when: string; prompt: string };

function argsOf(c: StreamedToolCall, defaultTz: string): Args {
	const a = parseToolArgs(c.arguments);
	const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
	return { cron: s(a.cron), tz: s(a.timezone) || defaultTz, when: s(a.when), prompt: s(a.prompt).slice(0, MAX_PROMPT_CHARS) };
}

function fmtRun(d: Date, tz: string): string {
	return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);
}

export function scheduleKit(deps: ScheduleKitDeps): NativeToolKit {
	const now = deps.now ?? Date.now;
	const decisions = new Map<string, ConfirmDecision>();
	const refused = new Map<string, string>();

	const beforeRun: NonNullable<NativeToolKit["beforeRun"]> = async function* (calls) {
		for (const c of calls) {
			if (c.name !== SCHEDULE_RUN_TOOL) continue;
			if (!deps.confirm) {
				decisions.set(c.id, "deny");
				continue;
			}
			const a = argsOf(c, deps.defaultTz);
			if (!a.prompt || !a.cron) {
				refused.set(c.id, "the call needs both a cron and a prompt.");
				decisions.set(c.id, "deny");
				continue;
			}
			// Checked before the card, so the person is never asked to approve a schedule that would be refused.
			const checked = await deps.check(a.cron, a.tz);
			if (!checked.ok) {
				refused.set(c.id, checked.text);
				decisions.set(c.id, "deny");
				continue;
			}
			const title = "run this on a schedule";
			const next = checked.next.slice(0, 3).map((d) => fmtRun(d, a.tz)).join(", ");
			const summary =
				`${a.when || a.cron} (${a.tz}), next: ${next}. Each run is a background task in this conversation, for up to 15 minutes, with the same limits and budget as one you start yourself, and its answer appears here. ` +
				`It keeps running until you stop it in Settings → Scheduled runs. A tool you set to ask in Settings → Connectors still waits for your yes, and a run nobody answers goes on without it. ` +
				`The prompt: ${a.prompt.length > 400 ? `${a.prompt.slice(0, 400)}…` : a.prompt}`;
			const deadlineAt = now() + (deps.confirmWindowMs ?? CONFIRM_WINDOW_MS);
			let confirmId: string;
			try {
				confirmId = await deps.confirm.open({ server: SERVER, tool: SCHEDULE_RUN_TOOL, args: { cron: a.cron, timezone: a.tz, prompt: a.prompt }, message: title });
			} catch (e) {
				logger.warn({ leg: "schedule", err: e instanceof Error ? e.message : String(e) }, "[schedule] could not open a confirmation; nothing stored");
				decisions.set(c.id, "deny");
				continue;
			}
			yield { agentConfirm: { taskId: "", confirmId, kind: "mcp", title, summary, deadlineAt, channel: "mcp" } };
			const decision = await awaitConfirmation(deps.confirm, confirmId, deadlineAt, {
				now,
				...(deps.sleep ? { sleep: deps.sleep } : {}),
				...(deps.signal ? { signal: deps.signal } : {}),
			});
			decisions.set(c.id, decision);
			yield { agentConfirmResult: { confirmId, decision: decision === "allow" ? "allow" : "deny", reason: decision } };
		}
	};

	async function run(c: StreamedToolCall): Promise<NativeToolResult> {
		const started = now();
		const done = (outcome: string, content: string): NativeToolResult => {
			const ms = now() - started;
			logger.info({ leg: "schedule", tool: c.name, outcome, ms }, "[schedule] call");
			return { content, mcpCall: { server: SERVER, tool: c.name, outcome, ms } };
		};
		if (c.name !== SCHEDULE_RUN_TOOL) return done("unknown_tool", `error: there is no tool named "${c.name}"`);
		const why = refused.get(c.id);
		if (why !== undefined) return done("refused", `not scheduled: ${why} Tell the person, and offer a schedule that fits.`);
		const decision = decisions.get(c.id) ?? "deny";
		if (decision === "timeout") return done("timeout", "not scheduled: the person did not confirm in time. Say so.");
		if (decision !== "allow") return done("declined", "not scheduled: the person declined. Say so.");
		const a = argsOf(c, deps.defaultTz);
		try {
			const made = await deps.create({ cron: a.cron, tz: a.tz, prompt: a.prompt });
			if ("refused" in made) return done("refused", `not scheduled: ${made.refused} Tell the person.`);
			return done(
				"scheduled",
				`Scheduled (${made.id}): ${a.when || a.cron}, ${a.tz}. Tell the person in a sentence when it first runs, that each run's answer appears in this conversation, and that Settings → Scheduled runs lists it with a Stop. Do not run the prompt yourself now.`
			);
		} catch (e) {
			logger.warn({ leg: "schedule", err: e instanceof Error ? e.message : String(e) }, "[schedule] could not store the schedule");
			return done("failed", "error: the schedule could not be stored. Say so.");
		}
	}

	return { label: "schedule", definitions, run, beforeRun, sequentialTools: [SCHEDULE_RUN_TOOL] };
}
