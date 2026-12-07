import { SvelteSet } from "svelte/reactivity";

/**
 * Which conversations have a long task parked on a card, waiting for the person.
 *
 * A parked task holds its card for hours (worker/longTask.ts), but the notice above the composer
 * (BackgroundTaskNotice) only shows in its own conversation. This store reads the person's live tasks
 * across every conversation (GET /api/v2/background-tasks) so the sidebar can mark each waiting one, and
 * so an open tab can tell the person a task waits on them.
 *
 * It looks once when the sidebar mounts, again whenever something says a task may have changed
 * (`refresh()`), and every POLL_MS while any task is still on its way. With nothing open it stops, so an
 * account that never runs a long task pays one request per page load.
 */

export type WaitingTasks = { waiting: { taskId: string; conversationId: string }[]; open: number };

/** How often to look while a task is on its way. The worker touches a running task every 30 s. */
export const POLL_MS = 15_000;

/** The task ids in `next` that were not parked in `prev`: the ones that parked since the last look. */
export function newlyParked(prev: WaitingTasks["waiting"], next: WaitingTasks["waiting"]): WaitingTasks["waiting"] {
	return next.filter((t) => !prev.some((p) => p.taskId === t.taskId));
}

type Deps = {
	fetchTasks: () => Promise<WaitingTasks | undefined>;
	/** Called once per parked task this store sees, those already parked at its first look included: a tab
	 *  opened after a task parked is how a person who closed every tab hears of it. The notifier keeps its own
	 *  record so another tab, or a reload, never says it twice. */
	onParked: (task: WaitingTasks["waiting"][number]) => void;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (t: unknown) => void;
};

export class WaitingTasksStore {
	#conversations = new SvelteSet<string>();
	#last: WaitingTasks | undefined;
	#timer: unknown;
	#inFlight: Promise<void> | undefined;
	#deps: Deps | undefined;

	/** True while a task in this conversation is parked on its card. */
	isWaiting(conversationId: string): boolean {
		return this.#conversations.has(conversationId);
	}

	get count(): number {
		return this.#conversations.size;
	}

	start(deps: Deps): void {
		this.#deps = deps;
		void this.refresh();
	}

	/** Stops looking and forgets what it saw (a sign-out, or the sidebar going away). */
	stop(): void {
		this.#clear();
		this.#deps = undefined;
		this.#last = undefined;
		this.#conversations.clear();
	}

	/** Looks now. Calls made while a look is on its way share it. */
	refresh(): Promise<void> {
		if (!this.#deps) return Promise.resolve();
		this.#inFlight ??= this.#look().finally(() => (this.#inFlight = undefined));
		return this.#inFlight;
	}

	async #look(): Promise<void> {
		const deps = this.#deps;
		if (!deps) return;
		const next = await deps.fetchTasks().catch(() => undefined);
		if (this.#deps !== deps) return;
		if (next) {
			for (const t of newlyParked(this.#last?.waiting ?? [], next.waiting)) deps.onParked(t);
			this.#last = next;
			const ids = next.waiting.map((t) => t.conversationId);
			for (const id of [...this.#conversations]) if (!ids.includes(id)) this.#conversations.delete(id);
			for (const id of ids) this.#conversations.add(id);
		}
		this.#clear();
		// A failed look keeps looking only if the last good one said something was open.
		if ((next ?? this.#last)?.open) {
			const set = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
			this.#timer = set(() => void this.refresh(), POLL_MS);
		}
	}

	#clear(): void {
		if (this.#timer === undefined) return;
		(this.#deps?.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.#timer);
		this.#timer = undefined;
	}
}

export const waitingTasks = new WaitingTasksStore();
