<!--
  @component
  The feature at the top of the storefront: one plugin large, and up to two more beside it. The large one
  sits in nested diamonds, Potluck's mark, drawn in hairlines.
-->
<script lang="ts">
	import { base } from '$lib/chat/paths';
	import { providesLine, type PluginListing } from '$lib/chat/plugins/listing';
	import PluginAction from './PluginAction.svelte';
	import PluginIcon from './PluginIcon.svelte';

	let { title, items }: { title: string; items: PluginListing[] } = $props();
	const lead = $derived(items[0]);
	const others = $derived(items.slice(1, 3));
	const page = (p: PluginListing) => `${base}/settings/plugins/${encodeURIComponent(p.id)}`;
</script>

{#if lead}
	<section class="hero" class:alone={!others.length} aria-labelledby="plugins-hero" data-testid="plugins-hero">
		<h2 id="plugins-hero" class="sr-only">{title}</h2>
		<article
			data-surface="2"
			class="lead group relative isolate flex min-w-0 flex-col-reverse justify-end overflow-hidden border border-line-2 bg-surface-2 transition-control rounded-card hover:border-line-3 sm:flex-row sm:items-stretch sm:justify-between"
			data-plugin-id={lead.id}
		>
			<div class="flex min-w-0 flex-1 flex-col justify-end gap-3 p-5 sm:p-8">
				<p class="type-label text-accent-1-text" aria-hidden="true">{title}</p>
				<div class="flex flex-col gap-1">
					<h3 class="type-display break-words text-fg-1">
						<a href={page(lead)} class="after:absolute after:inset-0">{lead.displayName}</a>
					</h3>
					<p class="line-clamp-3 max-w-prose type-body text-fg-2">{lead.description}</p>
				</div>
				<div class="flex flex-wrap items-center gap-3">
					<span class="relative z-raised"><PluginAction plugin={lead} size="md" prominent /></span>
					<span class="type-caption text-fg-2">{lead.publisher.name} · {providesLine(lead)}</span>
				</div>
			</div>
			<div class="art" aria-hidden="true">
				<span class="diamond border-line-1"></span>
				<span class="diamond border-line-1"></span>
				<span class="diamond border-line-2"></span>
				<PluginIcon plugin={lead} size="xl" eager />
			</div>
		</article>
		{#each others as plugin (plugin.id)}
			<article
				data-surface="2"
				class="group relative flex min-w-0 flex-col justify-between gap-4 border border-line-1 bg-surface-2 p-5 transition-control rounded-card hover:border-line-3"
				data-plugin-id={plugin.id}
			>
				<div class="flex items-start justify-between gap-3">
					<PluginIcon {plugin} size="lg" eager />
					<span class="relative z-raised"><PluginAction {plugin} /></span>
				</div>
				<div class="flex min-w-0 flex-col gap-0.5">
					<h3 class="truncate type-title text-fg-1"><a href={page(plugin)} class="after:absolute after:inset-0">{plugin.displayName}</a></h3>
					<p class="line-clamp-2 type-caption text-fg-2">{plugin.description}</p>
				</div>
			</article>
		{/each}
	</section>
{/if}

<style>
	.hero {
		display: grid;
		gap: 0.75rem;
	}
	.art {
		position: relative;
		flex: none;
		height: 12rem;
		overflow: hidden;
	}
	.art > :global(*) {
		position: absolute;
		inset: 0;
		margin: auto;
	}
	.diamond {
		width: 11rem;
		height: 11rem;
		border-width: 1px;
		border-style: solid;
		rotate: 45deg;
		transition: scale var(--ds-duration-slow) var(--ds-ease-standard);
	}
	.diamond:nth-child(1) {
		width: 25rem;
		height: 25rem;
		inset: -20rem;
	}
	.diamond:nth-child(2) {
		width: 18rem;
		height: 18rem;
		inset: -20rem;
	}
	@media (prefers-reduced-motion: no-preference) {
		.lead:hover .diamond:nth-child(1) {
			scale: 1.06;
		}
		.lead:hover .diamond:nth-child(2) {
			scale: 1.03;
		}
	}
	@media (min-width: 640px) {
		.hero {
			grid-template-columns: 1fr 1fr;
		}
		.lead {
			grid-column: 1 / -1;
			min-height: 19rem;
		}
		.art {
			width: 46%;
			mask-image: linear-gradient(to right, transparent, black 30%);
			height: auto;
		}
	}
	@media (min-width: 1100px) {
		.hero:not(.alone) {
			grid-template-columns: 2fr 1fr;
			grid-template-rows: 1fr 1fr;
		}
		.hero:not(.alone) .lead {
			grid-column: 1;
			grid-row: 1 / -1;
		}
	}
</style>
