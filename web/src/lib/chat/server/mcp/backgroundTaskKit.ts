// Chat moves a long task to the worker. A native turn with the sandbox runs six tool rounds, enough for a
// short write-and-run task but not for a multi-file package. `run_in_background` queues the task, after the
// person confirms on a card, and the worker runs it as the conversation's next turn once this answer ends
// (worker/longTask.ts): the same handler, the same guards, 15 minutes and 30 sandbox rounds, in the same
// workdir, with the tab open or closed.
//
// It is offered only where a worker runs (WORKER_LONG_TASKS, which compose sets on web beside its worker
// service): a task queued with no worker to take it would sit queued forever.
import { logger } from "$lib/chat/server/logger";
import { agentServiceUrl } from "$lib/chat/server/agentService";
import { selfHostEdition } from "$lib/chat/server/edition";
import type { NativeToolKit, NativeToolResult, StreamedToolCall } from "$lib/chat/server/endpoints/types";
import { parseToolArgs } from "./schema";
import { awaitConfirmation, CONFIRM_WINDOW_MS, type ConfirmDecision, type ConfirmStore } from "./confirm";

export const RUN_IN_BACKGROUND_TOOL = "run_in_background";
/** The server name a long task's own card is stored under. Its tool asks every time, whatever the person's
 *  Settings → Connectors choices say, so its card offers no "always allow". */
export const BACKGROUND_TASK_SERVER = "worker";
const SERVER = BACKGROUND_TASK_SERVER;
/** The longest task text kept: the person reads it on the card, and the next turn reads it as its message. */
const MAX_TASK_CHARS = 8_000;

/** Whether a worker runs beside this web, to take what the tool queues. */
export function longTasksAvailable(env: Record<string, string | undefined> = process.env): boolean {
	return ["1", "on", "true"].includes((env.WORKER_LONG_TASKS ?? "").trim().toLowerCase());
}

/** Called once from server init on a self-host: says whether long tasks are available, and what turns
 *  them on when they are not, so an operator learns it from the boot log rather than from a person told
 *  "this chat has no shell or file access". A long task needs both the chat sandbox (the agent service)
 *  and a worker beside this web. Silent on a hosted edition. */
export function logLongTaskPostureAtBoot(
	log: Pick<typeof logger, "info"> = logger,
	deps: { selfHost?: () => boolean; agentUrl?: () => string; env?: Record<string, string | undefined> } = {}
): void {
	if (!(deps.selfHost ?? selfHostEdition)()) return;
	const agent = (deps.agentUrl ?? agentServiceUrl)() !== "";
	const worker = longTasksAvailable(deps.env ?? process.env);
	const msg =
		agent && worker
			? "[long-task] self-host: long tasks are on: chat has the agent service's sandbox, and the worker runs a long task after the person confirms it"
			: !agent
				? `[long-task] self-host: long tasks are off, and chat can't run code or read or write files: there is no agent service (SANDBOX_URL is unset). Re-run deploy/setup.sh with ALPHA_PICK=agent=docker, or start the stack with --profile sandbox (selfhost/README.md, "Code sandbox")`
				: "[long-task] self-host: long tasks are off: chat has the sandbox, but WORKER_LONG_TASKS is not on, so nothing would run a queued task. Compose sets it on beside its worker service";
	log.info({ longTasks: agent && worker, agentService: agent, worker }, msg);
}

/** What the model is told when the tool is offered. Calling the tool shows the person a confirmation card,
 *  so the call itself is the question: a model that asks in its reply instead leaves no card to answer.
 *  A reply can also announce the hand-off and end without the call, which queues nothing, so the closing
 *  sentence says the call is made in the same reply. */
export const RUN_IN_BACKGROUND_CLAUSE = `Call ${RUN_IN_BACKGROUND_TOOL} with the whole task when the person asks for a background task, or when a task is too long for a few sandbox steps, such as building a package of several files, a migration or a long debugging loop. A request for a background task comes before every rule about the sandbox above: call ${RUN_IN_BACKGROUND_TOOL} first and call no sandbox tool in this reply, even when the person names one (run_code, run_command) or asks you to analyse an attached file. Put what they named in the task text instead, because the task runs it, with the same tools and the same attachments/ folder. Calling it is how you ask: the person gets a card with the task and a yes or no, and nothing runs until they say yes, so call it rather than asking in your reply. After a yes the task runs as the next turn of this conversation, for up to 15 minutes, in the same workspace with the files written so far, whether or not the person keeps the page open. Keep other short tasks, ones you can finish in a few steps, in the sandbox. Saying you will hand a task off is not handing it off: make the call in the same reply, because a reply that ends without it leaves nothing queued and no card to answer.`;

const definitions: NativeToolKit["definitions"] = [
	{
		type: "function",
		function: {
			name: RUN_IN_BACKGROUND_TOOL,
			description:
				"Queue a task to run as this conversation's next turn, with more time and sandbox steps. Calling it shows the person a card to confirm the task, so it is itself the question: call it instead of asking first. Use it when the person asks for a background task, or when the task needs more steps than a few sandbox calls. When the person asks for a background task, call this first and no sandbox tool: the sandbox tools and attached files they name belong in the task text, since the task runs them.",
			parameters: {
				type: "object",
				properties: {
					task: {
						type: "string",
						description: "The whole task, self-contained: what to build or change, and how to check it is done.",
					},
				},
				required: ["task"],
			},
		},
	},
];

export interface BackgroundTaskDeps {
	conversationId: string;
	/** This turn's generation: the task's turn waits for it to end before it starts. */
	originGenerationId?: string;
	webSearchMode?: "off" | "auto" | "always";
	/** Whether the account has long-task budget left today (db/longTaskTokenAllowance.ts
	 *  longTaskBudgetRoom). Asked before the card opens: with none left, no card opens and the task is not
	 *  queued. Omitted: no budget to check. */
	budgetRoom?: () => Promise<{ ok: true } | { ok: false; text: string }>;
	/** Records the task and queues it (longTaskQueue.ts enqueueLongTask). */
	enqueue(task: {
		id: string;
		conversationId: string;
		originGenerationId?: string;
		task: string;
		webSearchMode?: "off" | "auto" | "always";
	}): Promise<void>;
	confirm?: ConfirmStore;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	newId?: () => string;
	confirmWindowMs?: number;
	signal?: AbortSignal;
}

type Confirm = NonNullable<NativeToolKit["beforeRun"]>;

export function backgroundTaskKit(deps: BackgroundTaskDeps): NativeToolKit {
	const now = deps.now ?? Date.now;
	const decisions = new Map<string, ConfirmDecision>();
	// Calls refused by the queue gate (the day's long-task budget spent, or the account's most unfinished
	// tasks already queued), with what to tell the person.
	const overBudget = new Map<string, string>();
	// One task per turn: a second call would queue a turn behind a turn the person has not seen yet.
	let queued: string | undefined;

	const beforeRun: Confirm = async function* (calls) {
		for (const c of calls) {
			if (c.name !== RUN_IN_BACKGROUND_TOOL) continue;
			if (!deps.confirm) {
				decisions.set(c.id, "deny");
				continue;
			}
			const room = deps.budgetRoom ? await deps.budgetRoom() : { ok: true as const };
			if (!room.ok) {
				overBudget.set(c.id, room.text);
				decisions.set(c.id, "deny");
				continue;
			}
			const task = String(parseToolArgs(c.arguments).task ?? "").slice(0, MAX_TASK_CHARS);
			const title = "run this task in the background";
			const summary = `It runs after this answer as the next turn in this conversation, for up to 15 minutes, in this conversation's workspace with the files written so far. You can close the page; its answer appears here. Saying yes also lets it write files and run code there; it has no internet. The task: ${task.length > 400 ? `${task.slice(0, 400)}…` : task}`;
			const deadlineAt = now() + (deps.confirmWindowMs ?? CONFIRM_WINDOW_MS);
			let confirmId: string;
			try {
				confirmId = await deps.confirm.open({ server: SERVER, tool: RUN_IN_BACKGROUND_TOOL, args: { task }, message: title });
			} catch (e) {
				logger.warn(
					{ leg: "long-task", err: e instanceof Error ? e.message : String(e) },
					"[long-task] could not open a confirmation; the task is not queued"
				);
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
			yield {
				agentConfirmResult: { confirmId, decision: decision === "allow" ? "allow" : "deny", reason: decision },
			};
		}
	};

	async function run(c: StreamedToolCall): Promise<NativeToolResult> {
		const started = now();
		const done = (outcome: string, content: string, extra: Record<string, unknown> = {}): NativeToolResult => {
			const ms = now() - started;
			logger.info({ leg: "long-task", tool: c.name, outcome, ms, ...extra }, "[long-task] call");
			return { content, mcpCall: { server: SERVER, tool: c.name, outcome, ms } };
		};
		if (c.name !== RUN_IN_BACKGROUND_TOOL) return done("unknown_tool", `error: there is no tool named "${c.name}"`);
		const spent = overBudget.get(c.id);
		if (spent !== undefined)
			return done("over_budget", `not queued: ${spent} Tell the person what it says, and offer to keep going here.`);
		const decision = decisions.get(c.id) ?? "deny";
		if (decision === "timeout") return done("timeout", "not queued: the person did not confirm in time. Say so.");
		if (decision !== "allow")
			return done("declined", "not queued: the person declined, so the task will not run. Say so, and offer to keep going here.");
		if (queued) return done("already_queued", `not queued: task ${queued} is already queued from this turn. One task per turn.`);
		const task = String(parseToolArgs(c.arguments).task ?? "")
			.trim()
			.slice(0, MAX_TASK_CHARS);
		if (!task) return done("failed", "error: the call needs the task to run.");
		const id = (deps.newId ?? (() => crypto.randomUUID()))();
		try {
			await deps.enqueue({
				id,
				conversationId: deps.conversationId,
				...(deps.originGenerationId ? { originGenerationId: deps.originGenerationId } : {}),
				task,
				...(deps.webSearchMode ? { webSearchMode: deps.webSearchMode } : {}),
			});
		} catch (e) {
			return done("failed", "error: the task could not be queued. Say so.", { err: e instanceof Error ? e.message : "unknown" });
		}
		queued = id;
		return done(
			"queued",
			`Queued task ${id}. It starts as the next turn of this conversation once this answer ends, and its answer appears there. Tell the person in a sentence that it is queued and that they may close the page. Do not start the task yourself in this answer.`,
			{ taskChars: task.length }
		);
	}

	return { label: "long-task", definitions, run, beforeRun, sequentialTools: definitions.map((d) => d.function.name) };
}
