<script lang="ts">
	import { Badge, Field } from "@aipotluck/alpha-ds";
	import { base } from "$lib/chat/paths";
	import type { PageData } from "./$types";

	let { data }: { data: PageData } = $props();

	let query = $state("");
	const words = $derived(query.toLowerCase().split(/\s+/).filter(Boolean));
	const shown = $derived(
		data.plugins.filter((p) => {
			const text = [p.displayName, p.description, p.publisher, ...p.categories].join(" ").toLowerCase();
			return words.every((w) => text.includes(w));
		})
	);
</script>

<div class="flex flex-col gap-6" data-testid="plugins-page">
	<p class="type-body text-fg-2">
		A plugin adds skills, connected services or both to your chats. You see what it adds and what it asks for before you
		install it, and uninstalling it takes away only what it added. A plugin never runs code of its own here.
	</p>

	{#if data.error}
		<p class="m-0 type-body text-fg-1" role="alert" data-testid="plugins-error">{data.error}</p>
	{/if}

	{#if data.plugins.length}
		<Field.Root>
			<Field.Label>Search plugins</Field.Label>
			<Field.Control type="search" bind:value={query} autocomplete="off" placeholder="Name, category or publisher" />
		</Field.Root>
	{/if}

	<section class="flex flex-col gap-3" aria-labelledby="plugins-catalog">
		<h2 id="plugins-catalog" class="type-label text-fg-1">{data.catalog?.displayName ?? "Installed"}</h2>
		{#if data.catalog?.description}
			<p class="type-caption text-fg-2">{data.catalog.description}</p>
		{/if}
		{#if shown.length}
			<ul data-surface="2" class="flex flex-col divide-y divide-line-surface border border-line-2 bg-surface-2 px-4 rounded-card">
				{#each shown as plugin (plugin.id)}
					<li class="flex flex-col gap-1 py-4" data-testid="plugin" data-plugin-id={plugin.id}>
						<div class="flex flex-wrap items-center justify-between gap-2">
							<a class="type-body text-fg-1 underline" href="{base}/settings/plugins/{plugin.id}">{plugin.displayName}</a>
							{#if plugin.needsSignIn}
								<Badge tone="caution">Installed · not signed in</Badge>
							{:else if plugin.installed}
								<Badge tone="positive">Installed</Badge>
							{/if}
						</div>
						<span class="type-caption break-words text-fg-2">{plugin.description}</span>
						<span class="type-caption text-fg-2">{[plugin.publisher, ...plugin.categories].join(" · ")}</span>
					</li>
				{/each}
			</ul>
		{:else if data.plugins.length}
			<p class="type-caption text-fg-2" role="status" data-testid="plugins-none">No plugin matches “{query}”.</p>
		{:else if !data.error}
			<p class="type-caption text-fg-2">This catalog has no plugins yet.</p>
		{/if}
	</section>

	{#if data.catalog?.skipped.length}
		<section class="flex flex-col gap-2" aria-labelledby="plugins-skipped" data-testid="plugins-skipped">
			<h2 id="plugins-skipped" class="type-label text-fg-1">Left out of this catalog</h2>
			<ul class="flex flex-col gap-1">
				{#each data.catalog.skipped as s, i (i)}
					<li class="type-caption break-words text-fg-2"><code>{s.id}</code>: {s.reason}</li>
				{/each}
			</ul>
		</section>
	{/if}
</div>
