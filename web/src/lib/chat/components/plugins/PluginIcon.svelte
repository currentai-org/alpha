<!--
  @component
  A plugin's icon in a tile of a fixed size, so a list never moves as its icons arrive. Icons are drawn
  for a white page, so the tile behind one is light in both modes. With no icon, or one that doesn't load,
  the tile holds the plugin's first letter. Decorative: the name is always beside it.
-->
<script lang="ts">
	import { cn } from '@aipotluck/alpha-ds';
	import { CHAT_API_PATH } from '$lib/chat/paths';
	import type { PluginListing } from '$lib/chat/plugins/listing';

	let {
		plugin,
		size = 'md',
		eager = false
	}: {
		plugin: Pick<PluginListing, 'id' | 'icon' | 'version' | 'displayName'>;
		size?: 'xs' | 'md' | 'lg' | 'xl';
		/** In view on arrival, so not worth waiting for. */
		eager?: boolean;
	} = $props();

	const src = $derived(plugin.icon ? `${CHAT_API_PATH}/plugins/${encodeURIComponent(plugin.id)}/icon?v=${encodeURIComponent(plugin.version)}` : null);
	let failed = $state<string | null>(null);
	const shown = $derived(src !== null && failed !== src);
	const letter = $derived(plugin.displayName.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() ?? '?');
	const px = $derived({ xs: 24, md: 48, lg: 64, xl: 112 }[size]);

	/** An icon that failed before this page took over fires no event any more; its size says so. */
	function check(img: HTMLImageElement) {
		if (img.complete && img.naturalWidth === 0) failed = src;
	}
</script>

<span
	aria-hidden="true"
	data-plugin-icon={shown ? 'image' : 'letter'}
	class={cn(
		'inline-flex shrink-0 items-center justify-center overflow-hidden border border-line-2 rounded-card',
		size === 'xs' && 'size-6',
		size === 'md' && 'size-12',
		size === 'lg' && 'size-16',
		size === 'xl' && 'size-28',
		shown ? 'plate' : 'bg-surface-3 text-fg-1'
	)}
>
	{#if shown}
		<img {src} alt="" width={px} height={px} loading={eager ? 'eager' : 'lazy'} decoding="async" class="size-full object-contain" onerror={() => (failed = src)} {@attach check} />
	{:else}
		<span class={size === 'xs' ? 'type-label' : size === 'xl' ? 'type-display' : 'type-heading'}>{letter}</span>
	{/if}
</span>

<style>
	.plate {
		background: light-dark(var(--ds-bg-3), var(--ds-bg-inverse)) padding-box;
	}
</style>
