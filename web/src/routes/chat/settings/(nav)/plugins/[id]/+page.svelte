<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { AlertDialog, Badge, Button, Collapsible, Field, Spinner } from '@aipotluck/alpha-ds';
	import { base } from '$lib/chat/paths';
	import { caveatsOf, listedIn, providesLine } from '$lib/chat/plugins/listing';
	import { setInstaller } from '$lib/chat/components/plugins/installer.svelte';
	import PluginAction from '$lib/chat/components/plugins/PluginAction.svelte';
	import PluginAsks from '$lib/chat/components/plugins/PluginAsks.svelte';
	import PluginCaveats from '$lib/chat/components/plugins/PluginCaveats.svelte';
	import PluginIcon from '$lib/chat/components/plugins/PluginIcon.svelte';
	import PluginReview from '$lib/chat/components/plugins/PluginReview.svelte';
	import PluginRow from '$lib/chat/components/plugins/PluginRow.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const installer = setInstaller(() => data.allInstalled);

	const plugin = $derived(data.listing);
	const installed = $derived(data.installed);
	const waiting = $derived(installed?.servers.filter((s) => s.signIn) ?? []);
	const connected = $derived(installed?.servers.filter((s) => !s.signIn) ?? []);

	/** Skills listed before "Show all". */
	const SKILLS_SHOWN = 6;
	let allSkills = $state(false);
	const skills = $derived(data.adds?.skills ?? []);

	let uninstallOpen = $state(false);
	let busy = $state<string | null>(null);
	let problem = $state<string | null>(null);

	async function run(action: 'token' | 'check' | 'uninstall', fields: Record<string, string>, key: string): Promise<boolean> {
		busy = key;
		problem = null;
		const done = await installer.act(plugin.id, action, fields);
		if (!done.ok) problem = done.error;
		busy = null;
		return done.ok;
	}
	async function uninstall() {
		const listed = !data.error && data.listing.source !== null;
		const done = await run('uninstall', {}, 'uninstall');
		uninstallOpen = false;
		if (done) installer.announcement = `${plugin.displayName} is uninstalled.`;
		// One the catalog dropped has no page once it is gone.
		if (done && !listed && !data.adds) await goto(`${base}/settings/plugins?view=installed`);
	}

	// What the service's sign-in page sent back (api/connectors/mcp/callback/+server.ts).
	const note = $derived.by(() => {
		const q = page.url.searchParams;
		if (q.get('mcp') === 'connected') return waiting.length ? null : `You’re signed in. ${plugin.displayName} is ready to use.`;
		const err = q.get('mcp_error');
		if (err === 'denied') return 'You cancelled on the sign-in page, so nothing was connected.';
		if (err === 'needs_app') return 'This service only lets in apps registered with it, and this Alpha has none registered there. Whoever runs this Alpha can add one (MCP_OAUTH_CLIENTS).';
		if (err) return 'That sign-in didn’t work just now. Try again.';
		return null;
	});

	const facts = $derived(
		[
			['Adds', providesLine(plugin)],
			['Included here', caveatsOf(plugin).partial ? 'Part of it' : 'All of it'],
			['Version', installed?.version ?? plugin.version],
			['Licence', plugin.license ?? 'Not stated'],
			['Category', plugin.categories.map((c) => data.categoryTitles[c] ?? c).join(', ') || 'None']
		].map(([label, value]) => ({ label, value }))
	);
	const useHref = (prompt: string) => `${base}/?prompt=${encodeURIComponent(prompt)}`;
</script>

<div class="flex min-w-0 flex-col gap-8" data-testid="plugin-detail" data-plugin-id={plugin.id}>
	<header class="flex flex-col gap-5 sm:flex-row sm:items-center">
		<PluginIcon {plugin} size="xl" eager />
		<div class="flex min-w-0 flex-1 flex-col gap-1">
			<h1 class="type-display break-words text-fg-1">{plugin.displayName}</h1>
			<p class="type-body text-fg-2">{plugin.description}</p>
			<p class="type-caption text-fg-2">
				By {#if plugin.publisher.url}<a class="underline" href={plugin.publisher.url} target="_blank" rel="noopener noreferrer">{plugin.publisher.name}</a>{:else}{plugin.publisher.name}{/if}
			</p>
			<div class="mt-3 flex flex-wrap items-center gap-3">
				{#if !data.error}<PluginAction {plugin} size="lg" prominent onpage />{/if}
				<span class="inline-flex" data-testid="plugin-status">
					{#if waiting.length}<Badge tone="caution">Installed · {waiting.some((s) => s.signIn === 'connect' || s.signIn === 'reconnect') ? 'not signed in' : 'not finished'}</Badge>
					{:else if installed?.missing.length}<Badge tone="caution">Installed · parts removed</Badge>
					{:else if installed}<Badge tone="positive">Installed</Badge>
					{:else}<span class="sr-only">Not installed</span>{/if}
				</span>
				{#if installed}<Button variant="ghost" size="lg" onclick={() => (uninstallOpen = true)}>Uninstall</Button>{/if}
			</div>
		</div>
	</header>

	{#if note}<p class="m-0 type-body text-fg-1" role="status" data-testid="plugin-note">{note}</p>{/if}
	{#if data.error}<p class="m-0 border-l-2 border-caution pl-3 type-body text-fg-1" role="alert" data-testid="plugin-error">{data.error}</p>{/if}
	{#if problem}<p class="m-0 type-body text-fg-1" role="alert" data-testid="plugin-problem">{problem}</p>{/if}

	{#if waiting.length}
		<section id="finish" class="flex flex-col gap-4 border border-line-2 bg-surface-2 p-5 rounded-card" data-surface="2" aria-labelledby="plugin-finish" data-testid="plugin-finish">
			<h2 id="plugin-finish" class="type-title text-fg-1">Finish setting up</h2>
			{#each waiting as s (s.id)}
				<div class="flex flex-col gap-2" data-testid="plugin-sign-in" data-needs={s.signIn}>
					{#if s.signIn === 'token'}
						<form
							class="flex flex-col items-start gap-3"
							onsubmit={(e) => {
								e.preventDefault();
								const form = e.currentTarget;
								void run('token', { server: s.id, token: String(new FormData(form).get('token') ?? '') }, s.id);
							}}
						>
							<Field.Root class="w-full max-w-prose">
								<Field.Label>{s.displayName} token</Field.Label>
								<Field.Control name="token" type="password" autocomplete="off" required />
								<Field.Description>Get one from your {s.displayName} account. It’s sent only to {s.displayName}, stored encrypted and never shown again.</Field.Description>
							</Field.Root>
							<Button type="submit" variant="primary" disabled={busy !== null}>{#if busy === s.id}<Spinner size="sm" label="" />Checking{:else}Save token{/if}</Button>
						</form>
					{:else}
						<div class="flex flex-wrap items-center justify-between gap-3">
							<p class="min-w-0 flex-1 type-body text-fg-2">
								{#if s.signIn === 'connect'}Sign in to {s.displayName} to let chat use its tools. Until then they’re left out of chat.
								{:else if s.signIn === 'reconnect'}Your sign-in to {s.displayName} stopped working, so its tools are left out of chat.
								{:else}{s.displayName} didn’t answer, so Alpha doesn’t know yet whether it needs a sign-in. Its tools are left out of chat.{/if}
							</p>
							{#if s.signIn === 'check'}
								<Button variant="primary" disabled={busy !== null} onclick={() => run('check', { server: s.id }, s.id)}>{busy === s.id ? 'Checking' : 'Check again'}</Button>
							{:else}
								<!-- A full page load: the connect route sends the browser on to the service's own sign-in page. -->
								<Button href={s.connectHref} variant="primary" data-sveltekit-reload>{s.signIn === 'connect' ? 'Sign in to' : 'Sign in again to'} {s.displayName}</Button>
							{/if}
						</div>
					{/if}
				</div>
			{/each}
		</section>
	{/if}

	<dl class="facts border-y border-line-1">
		{#each facts as f (f.label)}
			<div class="flex min-w-0 flex-col gap-1 py-3">
				<dt class="type-label text-fg-2">{f.label}</dt>
				<dd class="m-0 type-body break-words text-fg-1">{f.value}</dd>
			</div>
		{/each}
	</dl>

	<PluginCaveats {plugin} />

	<div class="columns">
		<div class="flex min-w-0 flex-col gap-8">
			{#if data.adds}
				<section class="flex flex-col gap-3" aria-labelledby="plugin-about">
					<h2 id="plugin-about" class="type-title text-fg-1">What you can do with it</h2>
					{#if data.longDescription}<p class="max-w-prose type-body whitespace-pre-wrap break-words text-fg-2">{data.longDescription}</p>{:else}
						{#if data.adds.services.length}
							<p class="max-w-prose type-body text-fg-2">
								Ask in any chat, and the model can use {data.adds.services.map((x) => x.displayName).join(' and ')} to answer you.
							</p>
						{/if}
						{#if skills.length}
							<p class="max-w-prose type-body text-fg-2">
								Start a message with <code class="type-code text-fg-1">/{skills[0].name}</code>, then say what you want in your own words.
							</p>
						{/if}
					{/if}
					{#each connected as s (s.id)}
						<p class="type-body text-fg-2">{s.displayName} is connected. Choose what each of its tools may do in <a class="underline" href="{base}/settings/connectors">Connectors</a>.</p>
					{/each}
				</section>
			{/if}

			{#if data.adds}
				<section class="flex flex-col gap-1" aria-labelledby="plugin-adds" data-testid="plugin-adds">
					<h2 id="plugin-adds" class="type-title text-fg-1">What it adds</h2>
					<ul class="flex flex-col divide-y divide-line-1">
						{#each data.adds.services as s (s.name)}
							<li class="flex flex-col gap-0.5 py-3">
								<span class="type-body text-fg-1">{s.displayName}</span>
								<span class="type-caption break-words text-fg-2">Connected service at {s.host} · {s.authNote}</span>
							</li>
						{/each}
						{#each allSkills ? skills : skills.slice(0, SKILLS_SHOWN) as s (s.name)}
							<li class="flex flex-col gap-1 py-3" data-skill={s.name}>
								<div class="flex items-start justify-between gap-3">
									<div class="min-w-0">
										<code class="type-code break-words text-fg-1">/{s.name}</code>
										<p class="line-clamp-3 type-caption break-words text-fg-2" title={s.description}>{s.description}</p>
									</div>
									{#if installed?.skills.includes(s.name) && skills.length > 1}
										<Button href={useHref(`/${s.name} `)} size="sm" aria-label="Use /{s.name} in a new chat">Use</Button>
									{/if}
								</div>
								<Collapsible.Root>
									<Collapsible.Trigger variant="link">Read its instructions</Collapsible.Trigger>
									<Collapsible.Panel>
										<p class="max-h-96 overflow-y-auto border-l-2 border-line-2 py-2 pl-3 type-caption break-words whitespace-pre-wrap text-fg-2">{s.instructions}</p>
									</Collapsible.Panel>
								</Collapsible.Root>
							</li>
						{/each}
					</ul>
					{#if skills.length > SKILLS_SHOWN && !allSkills}
						<div><Button size="sm" onclick={() => (allSkills = true)}>Show all {skills.length} skills</Button></div>
					{/if}
					{#if installed?.missing.length}
						<p class="type-body text-fg-2" data-testid="plugin-missing">You removed or replaced {installed.missing.join(' and ')}. To bring it back, uninstall this plugin and get it again.</p>
					{/if}
					{#if installed?.newVersion}
						<p class="type-body text-fg-2">The catalog has version {installed.newVersion}. To move to it, uninstall this plugin and get it again.</p>
					{/if}
				</section>
			{/if}
		</div>

		<aside class="flex min-w-0 flex-col gap-8">
			{#if data.adds}
				<section class="flex flex-col gap-3" aria-labelledby="plugin-asks">
					<h2 id="plugin-asks" class="type-title text-fg-1">What it asks for</h2>
					<PluginAsks adds={data.adds} />
				</section>
			{/if}
			<section class="flex flex-col gap-2" aria-labelledby="plugin-source" data-testid="plugin-source">
				<h2 id="plugin-source" class="type-title text-fg-1">Where it’s from</h2>
				{#if plugin.source}
					<p class="type-body text-fg-1">
						{#if plugin.source.url}<a class="underline" href={plugin.source.url} target="_blank" rel="noopener noreferrer">{listedIn(plugin.source)}</a>{:else}{listedIn(plugin.source)}{/if}
					</p>
					{#if plugin.source.repo}
						<p class="type-caption break-words text-fg-2"><code>{plugin.source.repo}</code>{#if plugin.source.commit}&nbsp;at <code>{plugin.source.commit.slice(0, 7)}</code>{/if}</p>
					{/if}
				{/if}
				<p class="type-caption text-fg-2">Being listed isn’t an endorsement, and Alpha doesn’t check who a publisher is.</p>
			</section>
			{#if data.credit}
				<section class="flex flex-col gap-2" aria-labelledby="plugin-credit" data-testid="plugin-credit">
					<h2 id="plugin-credit" class="type-title text-fg-1">Credit</h2>
					<p class="type-body break-words text-fg-2">{data.credit.text}</p>
					<ul class="flex flex-wrap gap-x-4 gap-y-1 type-body text-fg-1">
						{#if data.credit.sourceUrl}<li><a class="underline" href={data.credit.sourceUrl} target="_blank" rel="noopener noreferrer">See the original</a></li>{/if}
						{#each data.credit.licenses as href, i (href)}
							<li><a class="underline" {href} target="_blank" rel="noopener">Read the licence{data.credit.licenses.length > 1 ? ` (${i + 1} of ${data.credit.licenses.length})` : ''}</a></li>
						{/each}
					</ul>
				</section>
			{/if}
		</aside>
	</div>

	{#if data.related.length}
		<section class="flex flex-col gap-3 border-t border-line-1 pt-5" aria-labelledby="plugin-related" data-testid="plugin-related">
			<h2 id="plugin-related" class="type-title text-fg-1">You might also like</h2>
			<ul class="related">
				{#each data.related as p (p.id)}<li><PluginRow plugin={p} /></li>{/each}
			</ul>
		</section>
	{/if}
</div>

<PluginReview />

<AlertDialog.Root bind:open={uninstallOpen}>
	<AlertDialog.Portal>
		<AlertDialog.Backdrop />
		<AlertDialog.Popup data-testid="plugin-uninstall-dialog">
			<AlertDialog.Title>Uninstall {plugin.displayName}?</AlertDialog.Title>
			<AlertDialog.Description>
				This removes only what the plugin added{installed?.servers.length ? ', and deletes Alpha’s copy of your sign-in. To end the access itself, also remove Alpha in your account at the service' : ''}.
				Skills and servers you added yourself stay.
			</AlertDialog.Description>
			<div class="flex flex-wrap justify-end gap-2">
				<AlertDialog.Close>Cancel</AlertDialog.Close>
				<Button variant="destructive" disabled={busy !== null} onclick={uninstall}>{busy === 'uninstall' ? 'Uninstalling' : 'Uninstall'}</Button>
			</div>
		</AlertDialog.Popup>
	</AlertDialog.Portal>
</AlertDialog.Root>

<style>
	.facts {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(8.5rem, 1fr));
		column-gap: 1.5rem;
		margin: 0;
	}
	.columns {
		display: grid;
		gap: 2rem;
	}
	.related {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr));
		column-gap: 1.5rem;
	}
	@media (min-width: 1024px) {
		.columns {
			grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
			gap: 3.5rem;
		}
	}
</style>
