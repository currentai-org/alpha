<!--
	"On this computer" on the desktop app's model page: the model Alpha suggests for this hardware, its
	download, and the ones already here. Nothing is downloaded before the person presses the button.
	The download runs in the server (desktop/server/local/), so this only asks how it is going.
-->
<script lang="ts">
	import type { LocalModelChoice, LocalModelJob, LocalModelsState } from '$lib/chat/server/localRuntime';
	import { onMount } from 'svelte';
	import { AlertDialog, Badge, Button, Inline, Progress, Radio, RadioGroup, Spinner } from '@aipotluck/alpha-ds';
	import { m } from '$lib/paraglide/messages.js';
	import { getLocale } from '$lib/paraglide/runtime.js';
	import RiDeleteBinLine from '~icons/ri/delete-bin-line';

	let {
		api,
		inUse,
		busy,
		use
	}: {
		/** The endpoint, `/setup/local`. */
		api: string;
		/** The downloaded model Alpha answers with now. */
		inUse: string | null;
		busy: boolean;
		/** Answer with this downloaded model from now on, which restarts the server. */
		use: (id: string) => void;
	} = $props();

	let here = $state<LocalModelsState | null>(null);
	let picked = $state<string | null>(null);
	let showOthers = $state(false);
	let refused = $state<'memory' | 'disk' | null>(null);
	let asking = $state(false);
	let restarting = $state(false);
	/** The model whose button was pressed on this visit. Only that one is put to use without asking again. */
	let wanted = $state<string | null>(null);

	const job = $derived(here?.job ?? null);
	const going = $derived(!!job && ['engine', 'unpacking', 'model', 'preparing'].includes(job.phase));
	const halted = $derived(!!job && ['stopped', 'failed'].includes(job.phase));
	const offered = $derived(here?.choices.filter((one) => !here?.installed.some(({ id }) => id === one.id)) ?? []);
	const choice = $derived(offered.find(({ id }) => id === (picked ?? here?.suggested)) ?? null);
	const nameOf = (id: string) => here?.choices.find((one) => one.id === id)?.name ?? id;

	const number = new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 });
	const gb = (bytes: number) => number.format(bytes / 1e9);
	const percent = ({ done, total }: LocalModelJob) => (total ? Math.min(100, Math.floor((100 * done) / total)) : 0);

	const speed: Record<LocalModelChoice['speed'], () => string> = {
		fast: m.desktop_speed_fast,
		steady: m.desktop_speed_steady,
		slow: m.desktop_speed_slow,
		verySlow: m.desktop_speed_verySlow
	};
	const quality: Record<LocalModelChoice['quality'], () => string> = {
		small: m.desktop_quality_small,
		medium: m.desktop_quality_medium,
		large: m.desktop_quality_large
	};
	const problem: Record<NonNullable<LocalModelJob['problem']>, () => string> = {
		network: m.desktop_downloadFailed,
		disk: m.desktop_problem_disk,
		damaged: m.desktop_problem_damaged,
		memory: m.desktop_problem_memory,
		engine: m.desktop_problem_engine
	};

	async function look() {
		try {
			const res = await fetch(api);
			if (!res.ok) return;
			here = (await res.json()) as LocalModelsState;
			if (here.job?.phase === 'ready' && here.job.model === wanted && !busy) {
				wanted = null;
				use(here.job.model);
			}
		} catch {
			// The server is restarting, or the window is closing.
		}
	}

	async function ask(body: { do: 'download' | 'delete'; model: string } | { do: 'stop' }) {
		asking = true;
		try {
			const res = await fetch(api, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
			const answer = (res.ok ? await res.json() : {}) as { refused?: 'memory' | 'disk' | null; restarting?: boolean };
			refused = answer.refused ?? null;
			restarting = answer.restarting ?? false;
			await look();
		} catch {
			// As above. What happened shows once the server answers again.
		} finally {
			asking = false;
		}
	}
	function download(model: string) {
		wanted = model;
		void ask({ do: 'download', model });
	}

	onMount(() => {
		void look();
		const timer = setInterval(() => !asking && !restarting && look(), 1000);
		return () => clearInterval(timer);
	});
</script>

{#snippet bar(value: number, label: string)}
	<Progress.Root {value} aria-label={label}>
		<Progress.Track><Progress.Indicator /></Progress.Track>
	</Progress.Root>
{/snippet}

{#snippet remove(model: { id: string; name: string; bytes: number })}
	<AlertDialog.Root>
		<AlertDialog.Trigger variant="ghost" size="lg" casing="sentence" disabled={asking || going} aria-label={m.desktop_deleteModel({ name: model.name })}>
			<RiDeleteBinLine aria-hidden="true" />
			{m.desktop_delete()}
		</AlertDialog.Trigger>
		<AlertDialog.Portal>
			<AlertDialog.Backdrop />
			<AlertDialog.Popup>
				<AlertDialog.Title>{m.desktop_deleteTitle({ name: model.name })}</AlertDialog.Title>
				<AlertDialog.Description>
					{m.desktop_deleteHelp({ size: gb(model.bytes) })}
					{#if model.id === inUse}{m.desktop_deleteInUse()}{/if}
				</AlertDialog.Description>
				<Inline justify="end" gap="2">
					<AlertDialog.Close>{m.desktop_keep()}</AlertDialog.Close>
					<AlertDialog.Action variant="destructive" onclick={() => ask({ do: 'delete', model: model.id })}>{m.desktop_delete()}</AlertDialog.Action>
				</Inline>
			</AlertDialog.Popup>
		</AlertDialog.Portal>
	</AlertDialog.Root>
{/snippet}

{#if !here || restarting}
	<p class="flex items-center gap-2 type-caption text-fg-2" role="status"><Spinner /> {restarting ? m.desktop_restarting() : m.desktop_checking()}</p>
{:else}
	{#each here.installed as model (model.id)}
		<div class="flex flex-wrap items-center gap-2" data-testid="local-installed">
			<p class="mr-auto type-caption text-fg-1">{model.name} <span class="text-fg-2">· {m.desktop_gigabytes({ size: gb(model.bytes) })}</span></p>
			{#if model.id === inUse}
				<Badge>{m.desktop_inUse()}</Badge>
			{:else if !going && job?.model !== model.id}
				<Button variant="secondary" size="lg" casing="sentence" disabled={busy || asking} onclick={() => download(model.id)}>{m.desktop_useModel()}</Button>
			{/if}
			{@render remove(model)}
		</div>
	{/each}

	{#if job && going}
		{@const name = nameOf(job.model)}
		<div class="flex flex-col gap-3" data-testid="local-progress">
			<div class="flex flex-col gap-2">
				{#if job.phase === 'engine' || job.phase === 'model'}
					{@const label = job.phase === 'engine' ? m.desktop_gettingEngine() : m.desktop_downloadingModel({ name })}
					<p class="type-caption text-fg-1">{label}</p>
					{@render bar(percent(job), label)}
					<p class="type-caption text-fg-2">{m.desktop_sofar({ done: gb(job.done), total: gb(job.total), percent: String(percent(job)) })}</p>
				{:else}
					<p class="flex items-center gap-2 type-caption text-fg-1" role="status">
						<Spinner />
						{job.phase === 'unpacking' ? m.desktop_unpacking() : m.desktop_preparing({ name })}
					</p>
				{/if}
			</div>
			<div><Button variant="secondary" size="lg" casing="sentence" disabled={asking} onclick={() => ask({ do: 'stop' })}>{m.desktop_stop()}</Button></div>
		</div>
	{:else if job && halted}
		<div class="flex flex-col gap-3" data-testid="local-halted">
			{#if job.phase === 'failed'}
				<p role="alert" class="type-caption text-fg-1">{problem[job.problem ?? 'engine']()}</p>
			{:else}
				<p class="type-caption text-fg-1">{m.desktop_stopped({ name: nameOf(job.model) })}</p>
				{#if job.total > 1}<p class="type-caption text-fg-2">{m.desktop_sofar({ done: gb(job.done), total: gb(job.total), percent: String(percent(job)) })}</p>{/if}
			{/if}
			<div class="flex flex-wrap gap-2">
				<Button variant="primary" size="lg" casing="sentence" disabled={asking} onclick={() => job && download(job.model)}>
					{job.phase === 'failed' ? m.desktop_tryAgain() : m.desktop_carryOn()}
				</Button>
				<Button variant="ghost" size="lg" casing="sentence" disabled={asking} onclick={() => job && ask({ do: 'delete', model: job.model })}>{m.desktop_deleteDownload()}</Button>
			</div>
		</div>
	{:else if offered.length || here.reason}
		{#if here.reason && !here.installed.length}
			<p class="type-caption text-fg-1" data-testid="local-reason">
				{#if here.reason === 'disk'}
					{m.desktop_reason_disk({ free: gb(here.freeDisk), space: gb(Math.min(...here.choices.map((one) => one.space))) })}
				{:else}
					{here.reason === 'memory' ? m.desktop_reason_memory() : m.desktop_reason_system()}
				{/if}
			</p>
		{/if}
		{#if choice}
			<div class="flex flex-col gap-3 border border-line-2 p-4 rounded-card" data-testid="local-choice">
				<div class="flex flex-col items-start gap-1.5">
					{#if choice.id === here.suggested}<Badge>{m.desktop_suggested()}</Badge>{/if}
					<h3 class="type-title text-fg-1">{choice.name}</h3>
					<p class="type-caption text-fg-2">
						{m.desktop_madeBy({ maker: choice.maker })}
						<a class="underline" href={choice.page} target="_blank" rel="noreferrer">{m.desktop_aboutModel()}</a>
					</p>
				</div>
				<p class="type-caption text-fg-1">{m.desktop_sizes({ download: gb(choice.download), disk: gb(choice.disk), free: gb(here.freeDisk) })}</p>
				<p class="type-caption text-fg-1">{speed[choice.speed]()} {quality[choice.quality]()}</p>
				{#if !choice.room || refused}
					<p role="alert" class="type-caption text-fg-1">{refused === 'memory' ? m.desktop_problem_memory() : m.desktop_noRoom({ space: gb(choice.space) })}</p>
				{/if}
				<div>
					<Button variant="primary" size="lg" casing="sentence" disabled={asking || busy || !choice.room} onclick={() => choice && download(choice.id)}>
						{m.desktop_download({ name: choice.name })}
					</Button>
				</div>
				<p class="type-caption text-fg-2">{m.desktop_nothingYet()}</p>
			</div>
		{/if}
		{#if offered.length > (choice ? 1 : 0)}
			<div class="flex flex-col items-start gap-2">
				<Button variant="ghost" size="sm" casing="sentence" aria-expanded={showOthers} onclick={() => (showOthers = !showOthers)}>{m.desktop_otherModels()}</Button>
				{#if showOthers}
					<RadioGroup bind:value={() => choice?.id ?? '', (id) => ((picked = id), (refused = null))} aria-label={m.desktop_otherModels()}>
						{#each offered as one (one.id)}
							<label class="flex items-start gap-2 type-caption text-fg-1">
								<Radio.Root value={one.id}><Radio.Indicator /></Radio.Root>
								<span>{one.name} · {m.desktop_gigabytes({ size: gb(one.download) })}<br /><span class="text-fg-2">{speed[one.speed]()}</span></span>
							</label>
						{/each}
					</RadioGroup>
				{/if}
			</div>
		{/if}
	{/if}
{/if}
