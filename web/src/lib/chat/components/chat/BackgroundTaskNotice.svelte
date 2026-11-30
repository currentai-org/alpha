<script lang="ts">
	import { invalidate } from '$app/navigation';
	import { page } from '$app/state';
	import { m } from '$lib/paraglide/messages.js';
	import { base } from '$lib/chat/paths';
	import { UrlDependency } from '$lib/chat/types/UrlDependency';
	import { Button, ComposerAccessory } from '@aipotluck/alpha-ds';
	import RiLoader from '~icons/ri/loader-line';
	import RiPauseCircleLine from '~icons/ri/pause-circle-line';

	// A long task this conversation queued (run_in_background) runs on the worker as the next turn.
	// While it is queued or running this says its answer is on the way; once it finishes, the
	// conversation reloads so the answer shows. A task whose worker died is interrupted, and never runs
	// again on its own (its turn may already have run tools), so this offers Resume.

	type TaskState = 'queued' | 'running' | 'interrupted' | 'done' | 'failed';
	type Task = { id: string; state: TaskState };

	let { conversationId }: { conversationId: string } = $props();

	/** How often to look again while a task is on its way. The worker touches it every 30 s. */
	const POLL_MS = 15_000;

	let tasks = $state<Task[]>([]);
	let busy = $state(false);
	let errorText = $state('');

	const shown = $derived(
		[...tasks].reverse().find((t) => t.state === 'queued' || t.state === 'running' || t.state === 'interrupted')
	);

	async function load(id: string): Promise<Task[] | undefined> {
		const r = await fetch(`${base}/conversation/${id}/background-tasks`).catch(() => undefined);
		if (!r?.ok) return undefined;
		return ((await r.json()) as { tasks: Task[] }).tasks;
	}

	async function refresh(id: string) {
		const next = await load(id);
		if (!next || id !== conversationId) return;
		// A task that was on its way and has now finished wrote its turn: reload to show it.
		const finished = tasks.some(
			(t) => (t.state === 'queued' || t.state === 'running') && next.find((n) => n.id === t.id && (n.state === 'done' || n.state === 'failed'))
		);
		tasks = next;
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
		const timer = setInterval(() => void refresh(id), POLL_MS);
		return () => clearInterval(timer);
	});

	async function resume(taskId: string) {
		busy = true;
		errorText = '';
		try {
			const r = await fetch(`${base}/conversation/${conversationId}/background-tasks`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ taskId, action: 'resume' })
			});
			// 409: another tab resumed it, or it finished. Either way the reload below shows where it is.
			if (!r.ok && r.status !== 409) errorText = m.chat_backgroundTaskResumeFailed();
		} catch {
			errorText = m.chat_backgroundTaskResumeFailed();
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
				<Button variant="secondary" size="sm" casing="sentence" disabled={busy} onclick={() => resume(task.id)}
					>{busy ? m.chat_backgroundTaskResuming() : m.chat_backgroundTaskResume()}</Button
				>
			{/snippet}
		</ComposerAccessory.Notice>
	{:else}
		<ComposerAccessory.Notice icon={RiLoader} data-testid="background-task-notice" data-state={task.state}>
			{m.chat_backgroundTaskRunning()}
		</ComposerAccessory.Notice>
	{/if}
{/if}
