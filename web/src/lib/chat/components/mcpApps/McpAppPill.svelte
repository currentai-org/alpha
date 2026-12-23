<script lang="ts">
	// One plugin app's pill: a button that opens and closes its panel, in the look of the composer's own pills.
	// Knows nothing about any one plugin.
	import type { Snippet } from 'svelte';
	import { cn, pillRecipe } from '@aipotluck/alpha-ds';
	import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';
	import McpAppIcon from './McpAppIcon.svelte';

	interface Props {
		pill: McpAppPillInfo;
		/** What it says: the plugin's name, with the app's title when the plugin has several. */
		text: string;
		/** What it opens, in full. Starts with `text`, so the name a person sees is the name they can say. */
		name: string;
		open: boolean;
		/** The id of the panel it opens. */
		controls: string;
		onclick: () => void;
		/** Drawn in place of the icon and text. For Alpha's own apps: McpAppPills never passes one for a
		 *  plugin, whose pill says its name and nothing that changes. */
		label?: Snippet;
	}
	let { pill, text, name, open, controls, onclick, label }: Props = $props();
</script>

<button
	type="button"
	class={cn(pillRecipe(), 'max-w-56 shrink-0 aria-expanded:bg-tint-active', label && 'max-w-none')}
	aria-label={name}
	aria-expanded={open}
	aria-controls={open ? controls : undefined}
	data-mcp-app-pill={pill.fnName}
	{onclick}
>
	{#if label}
		{@render label()}
	{:else}
		<McpAppIcon src={pill.icon} />
		<span class="min-w-0 truncate">{text}</span>
	{/if}
</button>
