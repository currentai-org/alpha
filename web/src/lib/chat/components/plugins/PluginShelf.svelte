<!--
  @component
  A curated shelf: three plugins to a column, columns that scroll sideways and snap. The arrows show only
  while there is more that way, and only where there is a pointer to press them.
-->
<script lang="ts">
	import { Button } from '@aipotluck/alpha-ds';
	import type { PluginListing } from '$lib/chat/plugins/listing';
	import RiArrowLeftSLine from '~icons/ri/arrow-left-s-line';
	import RiArrowRightSLine from '~icons/ri/arrow-right-s-line';
	import PluginRow from './PluginRow.svelte';

	let {
		id,
		title,
		subtitle,
		href,
		items
	}: { id: string; title: string; subtitle: string | null; href: string | null; items: PluginListing[] } = $props();

	let track = $state<HTMLUListElement>();
	let before = $state(false);
	let after = $state(false);

	function measure() {
		if (!track) return;
		before = track.scrollLeft > 4;
		after = track.scrollLeft + track.clientWidth < track.scrollWidth - 4;
	}
	$effect(() => {
		if (!track) return;
		const seen = new ResizeObserver(measure);
		seen.observe(track);
		return () => seen.disconnect();
	});
	const move = (by: 1 | -1) =>
		track?.scrollBy({ left: by * track.clientWidth * 0.9, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
</script>

<section class="flex min-w-0 flex-col gap-2 border-t border-line-1 pt-5" aria-labelledby="shelf-{id}" data-testid="plugin-shelf">
	<div class="flex items-end justify-between gap-4">
		<div class="flex min-w-0 flex-col">
			<h2 id="shelf-{id}" class="type-title text-fg-1">{title}</h2>
			{#if subtitle}<p class="type-caption text-fg-2">{subtitle}</p>{/if}
		</div>
		<div class="flex shrink-0 items-center gap-1">
			{#if before || after}
				<span class="hidden items-center md:inline-flex">
					<Button variant="ghost" size="icon-sm" disabled={!before} aria-label="Earlier in {title}" onclick={() => move(-1)}><RiArrowLeftSLine aria-hidden="true" /></Button>
					<Button variant="ghost" size="icon-sm" disabled={!after} aria-label="More in {title}" onclick={() => move(1)}><RiArrowRightSLine aria-hidden="true" /></Button>
				</span>
			{/if}
			{#if href}<Button {href} variant="ghost" size="sm" aria-label="See all in {title}">See all</Button>{/if}
		</div>
	</div>
	<ul bind:this={track} onscroll={measure} class="shelf" class:few={items.length <= 3} class:two={items.length > 3 && items.length <= 6} class:more={items.length > 9}>
		{#each items as plugin (plugin.id)}
			<li class="min-w-0"><PluginRow {plugin} /></li>
		{/each}
	</ul>
</section>

<style>
	.shelf {
		display: grid;
		grid-auto-flow: column;
		grid-template-rows: repeat(3, auto);
		grid-auto-columns: 86%;
		column-gap: 1.5rem;
		overflow-x: auto;
		overscroll-behavior-x: contain;
		scroll-snap-type: x proximity;
		scrollbar-width: none;
		/* Room for a focus ring at the edges, which scrolling would clip. */
		margin: 0 -4px;
		padding: 0 4px;
	}
	/* One column holds them all. */
	.few {
		grid-auto-columns: 100%;
	}
	/* As many whole columns as fit, and the edge of the next one when there are more. */
	@media (min-width: 640px) {
		.shelf {
			grid-auto-columns: calc((100% - 1.5rem) / 2.12);
		}
		.two {
			grid-auto-columns: calc((100% - 1.5rem) / 2);
		}
		.few {
			grid-auto-flow: row;
			grid-template: none / repeat(3, minmax(0, 1fr));
		}
	}
	@media (min-width: 1100px) {
		.shelf:not(.few, .two) {
			grid-auto-columns: calc((100% - 3rem) / 3);
		}
		.more:not(.few, .two) {
			grid-auto-columns: calc((100% - 3rem) / 3.12);
		}
	}
	.shelf li {
		scroll-snap-align: start;
		scroll-margin-left: 4px;
	}
	.shelf:not(.few) li:not(:nth-child(3n)):not(:last-child) {
		border-bottom: 1px solid var(--ds-line-1);
	}
</style>
