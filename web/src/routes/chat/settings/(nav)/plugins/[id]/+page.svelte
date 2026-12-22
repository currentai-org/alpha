<script lang="ts">
	import { enhance, type SubmitFunction } from "$app/forms";
	import { AlertDialog, Badge, Button, Collapsible, Inline } from "@aipotluck/alpha-ds";
	import { base } from "$lib/chat/paths";
	import { settingsSubpage } from "$lib/chat/settingsSections";
	import type { ActionData, PageData } from "./$types";

	let { data, form }: { data: PageData; form: ActionData } = $props();

	const plugin = $derived(data.plugin);
	const installed = $derived(data.installed);
	const signIns = $derived(installed?.servers.filter((s) => s.signIn) ?? []);
	const blockers = $derived(data.review?.blockers ?? []);
	const refused = $derived(form && "message" in form ? form.message : undefined);

	let installOpen = $state(false);
	let uninstallOpen = $state(false);
	let busy = $state(false);

	$effect(() => {
		settingsSubpage.set({ label: plugin.displayName, parentHref: `${base}/settings/plugins` });
		return () => settingsSubpage.set(undefined);
	});

	const submit: SubmitFunction = () => {
		busy = true;
		return async ({ update }) => {
			await update();
			busy = false;
			installOpen = uninstallOpen = false;
		};
	};
</script>

{#snippet permissions()}
	<ul class="flex flex-col gap-3" data-testid="plugin-permissions">
		{#each plugin.permissions as p, i (i)}
			<li class="flex flex-col gap-0.5" data-permission={p.id}>
				<span class="type-body text-fg-1">
					{#if p.id === "network"}Connect to {p.hosts.join(", ")}{:else if p.id === "account"}Use an account you sign in to{:else}Give the model instructions{/if}
				</span>
				<span class="type-caption text-fg-2">{p.reason}</span>
			</li>
		{/each}
	</ul>
	{#if plugin.mcpServers.length}
		<p class="type-caption text-fg-2">
			Chat sends the service what its tools need, and what comes back goes to the model answering you. A tool that can
			change something asks you before it runs.
		</p>
	{/if}
	{#if plugin.skills.length}
		<p class="type-caption text-fg-2">
			A skill runs when you start a message with its name. The model may also pick it when you ask for what it does.
		</p>
	{/if}
{/snippet}

<div class="flex flex-col gap-6" data-testid="plugin-detail" data-plugin-id={plugin.id}>
	<section class="flex flex-col gap-2">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<p class="type-body text-fg-1">{plugin.description}</p>
			<span data-testid="plugin-status">
				{#if signIns.length}
					<Badge tone="caution">Installed · not signed in</Badge>
				{:else if installed?.missing.length}
					<Badge tone="caution">Installed · parts removed</Badge>
				{:else if installed}
					<Badge tone="positive">Installed</Badge>
				{:else}
					<Badge>Not installed</Badge>
				{/if}
			</span>
		</div>
		<p class="type-caption text-fg-2">
			By {#if plugin.publisher.url}<a class="underline" href={plugin.publisher.url} target="_blank" rel="noopener noreferrer">{plugin.publisher.name}</a
				>{:else}{plugin.publisher.name}{/if} · Version {plugin.version}{#if plugin.license}&nbsp;· {plugin.license} licence{/if}{#if plugin.categories.length}&nbsp;· {plugin.categories.join(", ")}{/if}
		</p>
	</section>

	{#if refused}
		<p class="m-0 type-body text-fg-1" role="alert" data-testid="plugin-refused">{refused}</p>
	{/if}

	{#if installed}
		<section class="flex flex-col gap-3" aria-labelledby="plugin-use" data-testid="plugin-installed">
			<h2 id="plugin-use" class="type-label text-fg-1">Use it</h2>
			{#each signIns as s (s.id)}
				<div class="flex flex-wrap items-center justify-between gap-2" data-testid="plugin-sign-in">
					<span class="type-body text-fg-2">
						{s.signIn === "connect"
							? `Sign in to ${s.displayName} to let chat use its tools. Until then they're left out of chat.`
							: `Your sign-in to ${s.displayName} stopped working, so its tools are left out of chat.`}
					</span>
					<!-- A full page load: the connect route sends the browser on to the service's own sign-in page. -->
					<Button href={s.connectHref} variant="primary" size="sm" data-sveltekit-reload>
						{s.signIn === "connect" ? "Sign in to" : "Sign in again to"} {s.displayName}
					</Button>
				</div>
			{/each}
			{#each installed.servers.filter((s) => !s.signIn) as s (s.id)}
				<p class="type-body text-fg-2">
					{s.displayName} is connected. Choose what each of its tools may do in
					<a class="underline" href="{base}/settings/connectors">Connectors</a>.
				</p>
			{/each}
			{#each installed.skills as name (name)}
				<p class="type-body text-fg-2">Start a message with <code>/{name}</code> to use it in a chat.</p>
			{/each}
			{#if installed.missing.length}
				<p class="type-body text-fg-2" data-testid="plugin-missing">
					You removed or replaced {installed.missing.join(" and ")}. To bring it back, uninstall this plugin and install it again.
				</p>
			{/if}
			{#if installed.newVersion}
				<p class="type-body text-fg-2">The catalog has version {installed.newVersion}. To move to it, uninstall this plugin and install it again.</p>
			{/if}
		</section>
	{/if}

	<section class="flex flex-col gap-3" aria-labelledby="plugin-adds" data-testid="plugin-adds">
		<h2 id="plugin-adds" class="type-label text-fg-1">What it adds</h2>
		{#each plugin.skills as s (s.name)}
			<div class="flex flex-col gap-1">
				<span class="type-body text-fg-1">Skill <code>/{s.name}</code></span>
				<span class="type-caption text-fg-2">{s.description}</span>
				<Collapsible.Root>
					<Collapsible.Trigger>Read its instructions</Collapsible.Trigger>
					<Collapsible.Panel>
						<p class="border-l-2 border-line-2 py-2 pl-3 type-caption whitespace-pre-wrap text-fg-2">{s.instructions}</p>
					</Collapsible.Panel>
				</Collapsible.Root>
			</div>
		{/each}
		{#each plugin.mcpServers as s (s.name)}
			<div class="flex flex-col gap-1">
				<span class="type-body text-fg-1">Connected service: {s.displayName}</span>
				<span class="type-caption text-fg-2">{s.host}{s.auth === "oauth" ? " · you sign in after installing" : ""}</span>
			</div>
		{/each}
	</section>

	<section class="flex flex-col gap-3" aria-labelledby="plugin-asks">
		<h2 id="plugin-asks" class="type-label text-fg-1">What it asks for</h2>
		{@render permissions()}
	</section>

	{#if data.review?.findings.length}
		<ul class="flex flex-col gap-2" data-testid="plugin-findings">
			{#each data.review.findings as f, i (i)}
				<li class="type-caption text-fg-2">{f.level === "block" ? "Refused" : "Warning"}: a skill, line {f.line}, {f.why}. <code>{f.excerpt}</code></li>
			{/each}
		</ul>
	{/if}
	{#if blockers.length}
		<ul class="flex flex-col gap-1" role="status" data-testid="plugin-blockers">
			{#each blockers as b, i (i)}<li class="type-body text-fg-1">{b}</li>{/each}
		</ul>
	{/if}

	<Inline justify="start">
		{#if installed}
			<Button variant="destructive" onclick={() => (uninstallOpen = true)}>Uninstall</Button>
		{:else}
			<Button variant="primary" disabled={blockers.length > 0} onclick={() => (installOpen = true)}>Install</Button>
		{/if}
	</Inline>
</div>

<AlertDialog.Root bind:open={installOpen}>
	<AlertDialog.Portal>
		<AlertDialog.Backdrop />
		<AlertDialog.Popup class="max-h-dvh overflow-y-auto" data-testid="plugin-install-dialog">
			<AlertDialog.Title>Install {plugin.displayName}?</AlertDialog.Title>
			<AlertDialog.Description>{plugin.publisher.name}’s plugin will be able to:</AlertDialog.Description>
			{@render permissions()}
			<form method="POST" action="?/install" use:enhance={submit}>
				<input type="hidden" name="digest" value={data.digest} />
				<Inline justify="end" gap="2">
					<AlertDialog.Close>Cancel</AlertDialog.Close>
					<Button type="submit" variant="primary" disabled={busy}>{busy ? "Installing…" : "Allow and install"}</Button>
				</Inline>
			</form>
		</AlertDialog.Popup>
	</AlertDialog.Portal>
</AlertDialog.Root>

<AlertDialog.Root bind:open={uninstallOpen}>
	<AlertDialog.Portal>
		<AlertDialog.Backdrop />
		<AlertDialog.Popup data-testid="plugin-uninstall-dialog">
			<AlertDialog.Title>Uninstall {plugin.displayName}?</AlertDialog.Title>
			<AlertDialog.Description>
				This removes only what the plugin added{installed?.servers.length ? ", and deletes Alpha’s copy of your sign-in. To end the access itself, also remove Alpha in your account at the service" : ""}.
				Skills and servers you added yourself stay.
			</AlertDialog.Description>
			<form method="POST" action="?/uninstall" use:enhance={submit}>
				<Inline justify="end" gap="2">
					<AlertDialog.Close>Cancel</AlertDialog.Close>
					<Button type="submit" variant="destructive" disabled={busy}>{busy ? "Uninstalling…" : "Uninstall"}</Button>
				</Inline>
			</form>
		</AlertDialog.Popup>
	</AlertDialog.Portal>
</AlertDialog.Root>
