<script lang="ts">
	import { enhance, type SubmitFunction } from "$app/forms";
	import { Button } from "@aipotluck/alpha-ds";
	import { base } from "$lib/chat/paths";
	import type { PageData } from "./$types";

	let { data }: { data: PageData } = $props();

	let busy = $state(false);
	const submit: SubmitFunction = () => {
		busy = true;
		return async ({ update }) => {
			await update();
			busy = false;
		};
	};

	// What each run's state means to the person. A parked run waits on a card in its conversation.
	const RUN_STATE: Record<string, string> = {
		queued: "queued",
		running: "running",
		parked: "waiting for your answer",
		done: "done",
		failed: "failed",
		interrupted: "interrupted",
		canceled: "canceled",
	};
	// Why a firing queued nothing.
	const SKIP_REASON: Record<string, string> = {
		busy: "the run before it was still going",
		refused: "your daily budget or limit for background tasks was reached",
	};
	const fmt = (iso: string, tz?: string) =>
		new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", ...(tz ? { timeZone: tz } : {}) }).format(new Date(iso));
	const active = $derived(data.schedules.filter((s) => !s.stoppedAt));
	const stopped = $derived(data.schedules.filter((s) => s.stoppedAt));
</script>

<div class="flex flex-col gap-8" data-testid="schedules-page">
	<section class="flex flex-col gap-1">
		<h1 class="type-subhead text-fg-1">Scheduled runs</h1>
		<p class="type-caption text-fg-2">
			Ask in chat for something to run on a schedule, such as "every weekday at 9, summarise yesterday's issues", and confirm
			the card. Each run is a background task in that conversation, with the same limits as one you start yourself, and its
			answer appears there. A run due while the server was restarting comes once it is back. Stop a schedule here and it runs no more. Only you can see your schedules.
		</p>
	</section>

	<section class="flex flex-col gap-3" aria-labelledby="schedules-active">
		<h2 id="schedules-active" class="type-label text-fg-1">Running</h2>
		{#if active.length === 0}
			<p class="type-caption text-fg-2" data-testid="schedules-empty">No scheduled runs.</p>
		{:else}
			<ul data-surface="2" class="flex flex-col divide-y divide-line-surface border border-line-2 bg-surface-2 px-4 rounded-card">
				{#each active as s (s.id)}
					<li class="flex items-start justify-between gap-4 py-4" data-testid="schedule" data-schedule-id={s.id}>
						<div class="flex min-w-0 flex-col gap-1">
							<span class="type-body break-words text-fg-1">{s.prompt}</span>
							<span class="type-caption text-fg-2"><code>{s.cron}</code> · {s.tz} · <a class="underline" href={`${base}/conversation/${s.conversationId}`}>its conversation</a></span>
							{#if s.lastSkip}
								<span class="type-caption text-fg-2" data-testid="schedule-skipped">
									Skipped {fmt(s.lastSkip.at, s.tz)}: {SKIP_REASON[s.lastSkip.reason ?? ""] ?? "it could not run"}.
								</span>
							{/if}
							{#if s.runs.length}
								<ul class="flex flex-col type-caption text-fg-2" data-testid="schedule-runs">
									{#each s.runs as r (r.taskId)}
										<li data-state={r.state}>{fmt(r.at, s.tz)}: {RUN_STATE[r.state] ?? r.state}</li>
									{/each}
								</ul>
							{:else}
								<span class="type-caption text-fg-3">No runs yet.</span>
							{/if}
						</div>
						<form method="POST" action="?/stop" use:enhance={submit} class="shrink-0">
							<input type="hidden" name="id" value={s.id} />
							<Button type="submit" variant="destructive" size="sm" disabled={busy} aria-label={`Stop ${s.prompt.slice(0, 40)}`}>Stop</Button>
						</form>
					</li>
				{/each}
			</ul>
		{/if}
	</section>

	{#if stopped.length}
		<section class="flex flex-col gap-3" aria-labelledby="schedules-stopped">
			<h2 id="schedules-stopped" class="type-label text-fg-1">Stopped</h2>
			<ul class="flex flex-col gap-2">
				{#each stopped as s (s.id)}
					<li class="type-caption text-fg-2" data-testid="schedule-stopped" data-schedule-id={s.id}>
						{s.prompt.length > 80 ? `${s.prompt.slice(0, 80)}…` : s.prompt} · stopped {fmt(s.stoppedAt ?? s.createdAt)}
					</li>
				{/each}
			</ul>
		</section>
	{/if}
</div>
