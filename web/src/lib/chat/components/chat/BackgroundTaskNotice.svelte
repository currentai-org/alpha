<script lang="ts">
	import { untrack } from 'svelte';
	import { invalidate } from '$app/navigation';
	import { page } from '$app/state';
	import { m } from '$lib/paraglide/messages.js';
	import { base } from '$lib/chat/paths';
	import { UrlDependency } from '$lib/chat/types/UrlDependency';
	import { addBackgroundGeneration, removeBackgroundGeneration } from '$lib/chat/stores/backgroundGenerations';
	import { canceledCards } from '$lib/chat/stores/canceledCards.svelte';
	import { Button, ComposerAccessory } from '@aipotluck/alpha-ds';
	import RiLoader from '~icons/ri/loader-line';
	import RiPauseCircleLine from '~icons/ri/pause-circle-line';
	import RiErrorWarningLine from '~icons/ri/error-warning-line';

	// A long task this conversation queued (run_in_background) runs on the worker as the next turn.
	// While it is queued or running this says its answer is on the way; once it finishes, the
	// conversation reloads so the answer shows, and Cancel stops it. A task whose worker died is interrupted
	// and offers Resume. One that failed says why until the person dismisses it.

	type TaskState = 'queued' | 'running' | 'parked' | 'interrupted' | 'done' | 'failed' | 'canceled';
	type Task = {
		id: string;
		state: TaskState;
		reason?: 'refused' | 'error' | 'gone' | 'expired' | null;
		dismissed?: boolean;
		/** The card a canceled task was waiting on, which the page then shows as canceled. */
		cardId?: string | null;
	};

	let { conversationId }: { conversationId: string } = $props();

	/** How often to look again while a task is on its way. The worker touches it every 30 s. */
	const POLL_MS = 15_000;

	let tasks = $state<Task[]>([]);
	let busy = $state(false);
	let errorText = $state('');

	// The newest task, while it is on its way, interrupted, or failed and not dismissed. A failed one whose
	// conversation is gone never reaches a page.
	const shown = $derived.by(() => {
		const t = tasks.at(-1);
		if (!t) return undefined;
		if (t.state === 'queued' || t.state === 'running' || t.state === 'parked' || t.state === 'interrupted') return t;
		if (t.state === 'failed' && !t.dismissed) return t;
		return undefined;
	});

	function failedText(reason: Task['reason']): string {
		if (reason === 'refused') return m.chat_backgroundTaskFailedRefused();
		if (reason === 'expired') return m.chat_backgroundTaskFailedExpired();
		return m.chat_backgroundTaskFailedError();
	}

	async function load(id: string): Promise<Task[] | undefined> {
		const r = await fetch(`${base}/conversation/${id}/background-tasks`).catch(() => undefined);
		if (!r?.ok) return undefined;
		return ((await r.json()) as { tasks: Task[] }).tasks;
	}

	async function refresh(id: string) {
		const next = await load(id);
		if (!next || id !== conversationId) return;
		// A task that was on its way and has now ended wrote its turn (a canceled one, its answer so far): reload
		// to show it.
		const ended = (s: TaskState) => s === 'done' || s === 'failed' || s === 'canceled';
		const onItsWay = (s: TaskState) => s === 'queued' || s === 'running' || s === 'parked';
		const finished = tasks.some((t) => onItsWay(t.state) && next.find((n) => n.id === t.id && ended(n.state)));
		tasks = next;
		for (const t of next) if (t.cardId) canceledCards.add(t.cardId);
		if (finished) void invalidate(UrlDependency.Conversation);
	}

	// Again whenever the conversation reloads (a turn ended, possibly the one that queued a task).
	$effect(() => {
		void page.data.updatedAt;
		const id = conversationId;
		void refresh(id);
	});

	$effect(() => {
		if (shown?.state !== 'queued' && shown?.state !== 'running') return;
		const id = conversationId;
		// The worker saves the task's turn as each step starts and ends. Tracked as a background generation, the
		// conversation reloads on each save (BackgroundGenerationPoller), so a page opened while the task runs
		// shows its steps as they happen. Tracking starts again on every look, since the poller lets an entry go
		// after a browser turn's lifetime and a long task runs longer.
		// Untracked: adding an entry reads the entries, which would make this effect rerun on its own write.
		const track = () => untrack(() => addBackgroundGeneration({ id, startedAt: Date.now() }));
		track();
		const timer = setInterval(() => {
			track();
			void refresh(id);
		}, POLL_MS);
		return () => {
			clearInterval(timer);
			untrack(() => removeBackgroundGeneration(id));
		};
	});

	// A parked task waits on the card above for as long as the person takes. Only its state is read meanwhile,
	// so the notice moves on once they answer, without reloading the conversation on every poll.
	$effect(() => {
		if (shown?.state !== 'parked') return;
		const id = conversationId;
		const timer = setInterval(() => void refresh(id), POLL_MS);
		return () => clearInterval(timer);
	});

	async function act(taskId: string, action: 'resume' | 'cancel' | 'dismiss', failed: () => string) {
		busy = true;
		errorText = '';
		try {
			const r = await fetch(`${base}/conversation/${conversationId}/background-tasks`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ taskId, action })
			});
			// 409: another tab got there first, or the task moved on. Either way the reload below shows where it is.
			if (!r.ok && r.status !== 409) errorText = failed();
		} catch {
			errorText = failed();
		} finally {
			busy = false;
			await refresh(conversationId);
		}
	}
</script>

{#if shown}
	{@const task = shown}
	{#if task.state === 'interrupted'}
		<ComposerAccessory.Notice icon={RiPauseCircleLine} data-testid="background-task-notice" data-state="interrupted">
			{m.chat_backgroundTaskInterrupted()}
			{#if errorText}<span class="block text-fg-2" role="alert">{errorText}</span>{/if}
			{#snippet action()}
				<Button
					variant="secondary"
					size="sm"
					casing="sentence"
					disabled={busy}
					onclick={() => act(task.id, 'resume', m.chat_backgroundTaskResumeFailed)}
					>{busy ? m.chat_backgroundTaskResuming() : m.chat_backgroundTaskResume()}</Button
				>
			{/snippet}
		</ComposerAccessory.Notice>
	{:else if task.state === 'failed'}
		<ComposerAccessory.Notice icon={RiErrorWarningLine} data-testid="background-task-notice" data-state="failed" data-reason={task.reason}>
			{failedText(task.reason)}
			{#if errorText}<span class="block text-fg-2" role="alert">{errorText}</span>{/if}
			{#snippet action()}
				<Button variant="secondary" size="sm" casing="sentence" disabled={busy} onclick={() => act(task.id, 'dismiss', m.chat_backgroundTaskDismissFailed)}
					>{m.chat_backgroundTaskDismiss()}</Button
				>
			{/snippet}
		</ComposerAccessory.Notice>
	{:else}
		<ComposerAccessory.Notice icon={RiLoader} data-testid="background-task-notice" data-state={task.state}>
			{task.state === 'parked' ? m.chat_backgroundTaskParked() : m.chat_backgroundTaskRunning()}
			{#if errorText}<span class="block text-fg-2" role="alert">{errorText}</span>{/if}
			{#snippet action()}
				<Button variant="secondary" size="sm" casing="sentence" disabled={busy} onclick={() => act(task.id, 'cancel', m.chat_backgroundTaskCancelFailed)}
					>{busy ? m.chat_backgroundTaskCanceling() : m.chat_backgroundTaskCancel()}</Button
				>
			{/snippet}
		</ComposerAccessory.Notice>
	{/if}
{/if}
