<!--
	The desktop app's model page: the first thing a new install shows, and "Change the model" after that.
	Outside the chat layout (`+page@`), because that layout's rail and composer need a model to exist.
	The server restarts once a choice is saved, and the app's window then reloads itself.
-->
<script lang="ts">
	import type { PageData } from './$types';
	import { onMount } from 'svelte';
	import { Button, Checkbox, Field, Input, Progress, Select, Spinner, ThemeProvider } from '@aipotluck/alpha-ds';
	import { m } from '$lib/paraglide/messages.js';
	import { base } from '$lib/chat/paths';
	import PotluckMark from '$lib/chat/components/PotluckMark.svelte';
	import {
		CHAT_WINDOW_DEFAULT_MODE,
		CHAT_MODE_STORAGE_KEY,
		CHAT_THEME_STORAGE_KEY,
		CHAT_CUSTOM_THEME_STORAGE_KEY
	} from '$lib/chat/chatTheme';
	import RiComputerLine from '~icons/ri/computer-line';
	import RiKey2Line from '~icons/ri/key-2-line';
	import RiArrowLeftLine from '~icons/ri/arrow-left-line';
	import RiErrorWarningLine from '~icons/ri/error-warning-line';

	let { data }: { data: PageData } = $props();
	// The page is mounted once per visit and the saved choice only changes with a restart.
	// svelte-ignore state_referenced_locally
	const { current, starter } = data;
	const API = `${base}/setup`;

	type Ollama = { running: false } | { running: true; models: string[] };
	let ollama = $state<Ollama | null>(null);
	let localModel = $state('');
	let percent = $state<number | null>(null);
	let downloadFailed = $state(false);

	const OTHER = 'other';
	const SERVICES = [
		{ value: 'mistral', label: 'Mistral', address: 'https://api.mistral.ai/v1', keys: 'https://console.mistral.ai/api-keys' },
		{ value: 'huggingface', label: 'Hugging Face', address: 'https://router.huggingface.co/v1', keys: 'https://huggingface.co/settings/tokens' }
	];
	// Where a service lists dozens, the one to start on: what deploy/setup.sh picks for Mistral.
	const START_ON = ['mistral-large-2512', 'mistral-small-2603'];
	const services = $derived([...SERVICES.map(({ value, label }) => ({ value, label })), { value: OTHER, label: m.desktop_otherService() }]);
	const saved = current?.kind === 'service' ? current : null;
	let service = $state(saved ? (SERVICES.find((s) => s.address === saved.baseUrl)?.value ?? OTHER) : 'mistral');
	let typedAddress = $state(saved?.baseUrl ?? '');
	let key = $state('');
	let offerAll = $state((saved?.models.length ?? 0) > 2);
	let found = $state<{ address: string; models: string[] } | null>(null);
	let serviceModel = $state('');

	type Problem = 'address' | 'insecure' | 'unreachable' | 'key' | 'noModels' | 'model' | 'save';
	let problem = $state<Problem | null>(null);
	let problemIn = $state<'local' | 'service'>('service');
	const problemText: Record<Problem, () => string> = {
		address: m.desktop_error_address,
		insecure: m.desktop_error_insecure,
		unreachable: m.desktop_error_unreachable,
		key: m.desktop_error_key,
		noModels: m.desktop_error_noModels,
		model: m.desktop_error_model,
		save: m.desktop_error_save
	};
	let busy = $state<'finding' | 'saving' | null>(null);
	let done = $state(false);

	const chosen = $derived(SERVICES.find((s) => s.value === service));
	const address = $derived(chosen?.address ?? typedAddress);
	const keyIsSaved = $derived(Boolean(saved?.hasKey && saved.baseUrl === address));

	async function checkOllama() {
		try {
			const res = await fetch(`${API}/ollama`);
			if (!res.ok) return;
			const next = (await res.json()) as Ollama;
			ollama = next;
			if (next.running && !next.models.includes(localModel)) {
				localModel = current?.kind === 'ollama' && next.models.includes(current.model) ? current.model : (next.models[0] ?? '');
			}
		} catch {
			// The server is restarting, or the window is closing.
		}
	}

	onMount(() => {
		void checkOllama();
		const timer = setInterval(() => {
			if (percent === null && !busy && !done) void checkOllama();
		}, 3000);
		return () => clearInterval(timer);
	});

	async function download() {
		downloadFailed = false;
		percent = 0;
		let finished = false;
		try {
			const res = await fetch(`${API}/ollama`, { method: 'POST' });
			if (!res.ok || !res.body) throw new Error('no download');
			const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
			let rest = '';
			for (;;) {
				const { value, done: end } = await reader.read();
				if (end) break;
				const lines = (rest + value).split('\n');
				rest = lines.pop() ?? '';
				for (const line of lines.filter(Boolean)) {
					const step = JSON.parse(line) as { status?: string; error?: string; total?: number; completed?: number };
					if (step.error) throw new Error(step.error);
					// The weights are the first and by far the largest file, so the bar follows whichever is larger.
					if (step.total && step.total > 50_000_000) percent = Math.max(percent ?? 0, Math.floor((100 * (step.completed ?? 0)) / step.total));
					if (step.status === 'success') finished = true;
				}
			}
			if (!finished) throw new Error('download ended early');
			await checkOllama();
		} catch {
			downloadFailed = true;
		} finally {
			percent = null;
		}
	}

	async function post(path: string, body: unknown): Promise<{ ok: boolean; problem?: Problem } & Record<string, unknown>> {
		const res = await fetch(`${API}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
		if (!res.ok) return { ok: false, problem: 'save' };
		return res.json();
	}

	async function findModels() {
		busy = 'finding';
		problem = null;
		problemIn = 'service';
		found = null;
		const result = await post('service', { address, key }).catch(() => ({ ok: false, problem: 'save' as const }));
		busy = null;
		if (!result.ok) {
			problem = result.problem ?? 'save';
			return;
		}
		const { baseUrl, models } = result as unknown as { baseUrl: string; models: string[] };
		found = { address: baseUrl, models };
		serviceModel = [saved?.model, ...START_ON].find((id) => id && models.includes(id)) ?? models[0];
	}

	let keyNotKept = $state(false);
	async function save(where: 'local' | 'service', body: unknown) {
		busy = 'saving';
		problem = null;
		problemIn = where;
		const result = await post('save', body).catch(() => ({ ok: false, problem: 'save' as const }));
		busy = null;
		if (!result.ok) {
			problem = result.problem ?? 'save';
			return;
		}
		keyNotKept = (result as { keyKept?: boolean }).keyKept === false;
		done = true;
	}
</script>

<svelte:head><title>{current ? m.desktop_changeTitle() : m.desktop_title()} · Alpha</title></svelte:head>

{#snippet refusal(where: 'local' | 'service')}
	{#if problem && problemIn === where}
		<p role="alert" class="flex items-start gap-2 border border-line-2 bg-surface-2 px-3 py-2 type-caption text-fg-1 rounded-card" data-testid="setup-problem">
			<RiErrorWarningLine aria-hidden="true" class="mt-px size-4 shrink-0 text-accent-2" />
			<span>{problemText[problem]()}</span>
		</p>
	{/if}
{/snippet}

{#snippet modelSelect(models: string[], get: () => string, set: (v: string) => void)}
	{@const items = models.map((id) => ({ value: id, label: id }))}
	<Select.Root bind:value={get, set} {items}>
		<Select.Trigger class="w-full" aria-label={m.desktop_model()}><Select.Value /><Select.Icon /></Select.Trigger>
		<Select.Portal>
			<Select.Positioner>
				<Select.Popup class="max-h-80">
					{#each items as o (o.value)}<Select.Item value={o.value} label={o.label}>{o.label}</Select.Item>{/each}
				</Select.Popup>
			</Select.Positioner>
		</Select.Portal>
	</Select.Root>
{/snippet}

<ThemeProvider
	mode={CHAT_WINDOW_DEFAULT_MODE}
	persist={CHAT_MODE_STORAGE_KEY}
	theme="alpha"
	persistTheme={CHAT_THEME_STORAGE_KEY}
	persistCustom={CHAT_CUSTOM_THEME_STORAGE_KEY}
	class="chat-window flex h-dvh min-h-0 w-full flex-col overflow-y-auto bg-surface-1"
>
	<main class="mx-auto flex w-full max-w-4xl flex-col gap-8 px-6 py-12" data-testid="desktop-setup">
		{#if done}
			<div class="flex min-h-80 flex-col items-center justify-center gap-4 text-center" role="status">
				<Spinner />
				<p class="type-body text-fg-1">{m.desktop_starting()}</p>
				{#if keyNotKept}<p class="max-w-md type-caption text-fg-2">{m.desktop_keyNotKept()}</p>{/if}
			</div>
		{:else}
			<header class="flex flex-col gap-3">
				{#if current && !current.keyMissing}
					<div>
						<Button href={`${base}/`} variant="ghost" size="sm" casing="sentence">
							<RiArrowLeftLine aria-hidden="true" class="size-4" />
							{m.desktop_back()}
						</Button>
					</div>
				{:else}
					<PotluckMark class="size-10" />
				{/if}
				<h1 class="type-heading text-fg-1">{current ? m.desktop_changeTitle() : m.desktop_title()}</h1>
				{#if !current}
					<p class="max-w-2xl type-body text-fg-2">{m.desktop_intro()}</p>
				{:else if current.keyMissing}
					<p class="max-w-2xl type-body text-fg-2">{m.desktop_keyMissing()}</p>
				{/if}
			</header>

			<div class="grid items-start gap-4 md:grid-cols-2">
				<section class="flex flex-col gap-4 border border-line-2 bg-surface-2 p-5 rounded-card" aria-labelledby="setup-local">
					<h2 id="setup-local" class="flex items-center gap-2 type-title text-fg-1">
						<RiComputerLine aria-hidden="true" class="size-5" />
						{m.desktop_localTitle()}
					</h2>
					<p class="type-caption text-fg-2">{m.desktop_localHelp()}</p>
					{#if ollama === null}
						<p class="flex items-center gap-2 type-caption text-fg-2" role="status"><Spinner /> {m.desktop_checking()}</p>
					{:else if !ollama.running}
						<p class="type-caption text-fg-1">{m.desktop_ollamaMissing()}</p>
						<div>
							<Button href="https://ollama.com/download" target="_blank" variant="secondary" size="lg" casing="sentence">{m.desktop_getOllama()}</Button>
						</div>
					{:else if ollama.models.length === 0}
						<p class="type-caption text-fg-1">{m.desktop_starterHelp({ name: starter.name, size: String(starter.gigabytes) })}</p>
						{#if percent !== null}
							<div class="flex flex-col gap-2" role="status">
								<p class="type-caption text-fg-1">{m.desktop_downloading({ name: starter.name, percent: String(percent) })}</p>
								<Progress.Root value={percent} aria-label={m.desktop_download({ name: starter.name })}>
									<Progress.Track><Progress.Indicator /></Progress.Track>
								</Progress.Root>
							</div>
						{:else}
							{#if downloadFailed}<p role="alert" class="type-caption text-fg-1">{m.desktop_downloadFailed()}</p>{/if}
							<div>
								<Button variant="primary" size="lg" casing="sentence" onclick={download}>{m.desktop_download({ name: starter.name })}</Button>
							</div>
						{/if}
					{:else}
						{@render modelSelect(ollama.models, () => localModel, (v) => (localModel = v))}
						{@render refusal('local')}
						<div>
							<Button variant="primary" size="lg" casing="sentence" disabled={!!busy || !localModel} onclick={() => save('local', { kind: 'ollama', model: localModel })}>
								{m.desktop_useModel()}
							</Button>
						</div>
					{/if}
				</section>

				<section class="flex flex-col gap-4 border border-line-2 bg-surface-2 p-5 rounded-card" aria-labelledby="setup-service">
					<h2 id="setup-service" class="flex items-center gap-2 type-title text-fg-1">
						<RiKey2Line aria-hidden="true" class="size-5" />
						{m.desktop_serviceTitle()}
					</h2>
					<p class="type-caption text-fg-2">{m.desktop_serviceHelp()}</p>
					<form
						class="flex flex-col gap-4"
						onsubmit={(e) => {
							e.preventDefault();
							if (busy) return;
							if (found) void save('service', { kind: 'service', address: found.address, key, model: serviceModel, offerAll });
							else void findModels();
						}}
					>
						<div class="flex flex-col gap-1.5">
							<span class="type-label text-fg-2" id="setup-service-name">{m.desktop_service()}</span>
							<Select.Root bind:value={() => service, (v) => ((service = v), (found = null), (problem = null), (key = ''))} items={services}>
								<Select.Trigger class="w-full" aria-labelledby="setup-service-name"><Select.Value /><Select.Icon /></Select.Trigger>
								<Select.Portal>
									<Select.Positioner>
										<Select.Popup>
											{#each services as o (o.value)}<Select.Item value={o.value} label={o.label}>{o.label}</Select.Item>{/each}
										</Select.Popup>
									</Select.Positioner>
								</Select.Portal>
							</Select.Root>
						</div>
						{#if !chosen}
							<Field.Root>
								<Field.Label>{m.desktop_address()}</Field.Label>
								<Input bind:value={typedAddress} oninput={() => (found = null)} required autocomplete="off" spellcheck={false} placeholder="https://example.org/v1" size="lg" name="address" />
								<Field.Description>{m.desktop_addressHelp()}</Field.Description>
							</Field.Root>
						{/if}
						<Field.Root>
							<Field.Label>{m.desktop_key()}</Field.Label>
							<Input type="password" bind:value={key} oninput={() => (found = null)} required={!!chosen && !keyIsSaved} autocomplete="off" size="lg" name="key" />
							<Field.Description>
								{keyIsSaved ? m.desktop_keySaved() : m.desktop_keyHelp()}
								{#if chosen}<a class="underline" href={chosen.keys} target="_blank" rel="noreferrer">{m.desktop_getKey()}</a>{/if}
							</Field.Description>
						</Field.Root>
						{#if found}
							<div class="flex flex-col gap-1.5">
								<span class="type-label text-fg-2">{m.desktop_model()}</span>
								{@render modelSelect(found.models, () => serviceModel, (v) => (serviceModel = v))}
							</div>
							{#if found.models.length > 1}
								<label class="flex items-start gap-2 type-caption text-fg-2">
									<Checkbox.Root bind:checked={offerAll}><Checkbox.Indicator /></Checkbox.Root>
									{m.desktop_offerAll()}
								</label>
							{/if}
						{/if}
						{@render refusal('service')}
						<div>
							<Button type="submit" variant={found ? 'primary' : 'secondary'} size="lg" casing="sentence" disabled={!!busy}>
								{busy ? m.desktop_finding() : found ? m.desktop_useModel() : m.desktop_findModels()}
							</Button>
						</div>
					</form>
				</section>
			</div>
		{/if}
	</main>
</ThemeProvider>
