<script lang="ts">
	import { base } from "$lib/chat/paths";
	import type { PageData } from "./$types";

	let { data }: { data: PageData } = $props();
</script>

<svelte:head><title>Features · admin</title></svelte:head>

<div class="mx-auto w-full max-w-4xl px-4 py-8">
	<header class="mb-6 flex items-center justify-between gap-3">
		<h1 class="text-heading font-semibold">Features</h1>
		<a href="{base}/admin" class="text-small text-fg-2 underline hover:text-fg-1">← Admin</a>
	</header>

	<p class="mb-4 text-small text-fg-2">
		The pieces <code class="font-mono">deploy/setup.sh</code> offers, from
		<code class="font-mono">deploy/features.json</code>, with the choice this deployment made.
		{#if !data.recorded}
			This deployment has no <code class="font-mono">ALPHA_PLACEMENTS</code> line, so no choice is
			recorded. Running <code class="font-mono">setup.sh</code> writes one.
		{/if}
	</p>

	<ul class="divide-y divide-line-2 rounded-sharp-sharp border border-line-2" data-testid="feature-boxes">
		{#each data.boxes as box (box.id)}
			<li class="p-4" data-feature={box.id} data-state={box.state}>
				<div class="flex items-baseline justify-between gap-3">
					<h2 class="font-medium">{box.name}</h2>
					<span
						class="rounded-sharp px-2 py-0.5 text-micro font-medium"
						class:bg-surface-2={box.state === "on"}
						class:text-positive-text={box.state === "on"}
						class:bg-surface-3={box.state !== "on"}
						class:text-fg-2={box.state !== "on"}>{box.state}</span
					>
				</div>
				{#if box.chosen}
					<p class="mt-1 text-small">{box.chosen.what}</p>
					<p class="mt-1 text-micro text-fg-2">
						Reached by {box.chosen.reachedBy}. {box.chosen.data}.
						{#if box.chosen.addByUrl}More of these can be added by URL.{/if}
					</p>
				{:else if box.state === "off"}
					<p class="mt-1 text-small text-fg-2">Off: {box.off}</p>
				{/if}
				<details class="mt-2 text-micro text-fg-2">
					<summary class="cursor-pointer">Choices</summary>
					<ul class="mt-1 list-disc pl-5">
						{#each box.choices as c (c.id)}
							<li>{c.what} <span class="text-fg-3">({c.reachedBy})</span></li>
						{/each}
					</ul>
				</details>
			</li>
		{/each}
	</ul>
</div>
