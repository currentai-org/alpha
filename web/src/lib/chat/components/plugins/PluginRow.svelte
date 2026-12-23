<!--
  @component
  A plugin in a list: icon, name, one line on what it does, and its button. The whole row opens the
  plugin; the button acts without leaving.
-->
<script lang="ts">
	import { cn } from '@aipotluck/alpha-ds';
	import { base } from '$lib/chat/paths';
	import { caveatsOf, marketplaceName, providesLine, type PluginListing } from '$lib/chat/plugins/listing';
	import PluginAction from './PluginAction.svelte';
	import PluginIcon from './PluginIcon.svelte';

	let {
		plugin,
		meta = false,
		boxed = false,
		eager = false
	}: {
		plugin: PluginListing;
		/** Says what kind it is and where it is listed, in lists that mix them. */
		meta?: boolean;
		boxed?: boolean;
		eager?: boolean;
	} = $props();
	const caveats = $derived(caveatsOf(plugin));
	const caveat = $derived(caveats.signIn ? 'Sign-in may not work' : caveats.partial ? 'Partly works here' : null);
</script>

<div
	class={cn('group relative flex min-w-0 items-center gap-3', boxed ? 'h-full border border-line-1 bg-surface-2 p-3 transition-control rounded-card hover:border-line-3' : 'py-3')}
	data-surface={boxed ? '2' : undefined}
	data-testid="plugin"
	data-plugin-id={plugin.id}
>
	<PluginIcon {plugin} {eager} />
	<div class="flex min-w-0 flex-1 flex-col">
		<a
			href="{base}/settings/plugins/{encodeURIComponent(plugin.id)}"
			class="truncate type-body font-medium text-fg-1 after:absolute after:inset-0 group-hover:underline"
			title={plugin.displayName}>{plugin.displayName}</a
		>
		<span class="line-clamp-2 type-caption break-words text-fg-2">{plugin.description}</span>
		{#if meta}
			<!-- What may not work comes first, so a narrow card never cuts it off. -->
			<span class="truncate type-caption text-fg-3"
				>{#if caveat}<span class="text-fg-1">{caveat}</span>{/if}{caveat ? ' · ' : ''}{[providesLine(plugin), plugin.source && marketplaceName(plugin.source.marketplace)].filter(Boolean).join(' · ')}</span
			>
		{/if}
	</div>
	<div class="relative z-raised shrink-0"><PluginAction {plugin} /></div>
</div>
