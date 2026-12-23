<script lang="ts">
	// One plugin app's pill: a button that opens and closes its panel, in the look of the composer's own pills.
	// Knows nothing about any one plugin.
	import { cn, pillRecipe } from '@aipotluck/alpha-ds';
	import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';
	import McpAppIcon from './McpAppIcon.svelte';
	import type { PillLabel } from './liveLabels';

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
		/** Why it cannot open here, in a few words. A click then goes to the list, which says so. */
		why?: string;
		/** An extra a pill may have: text that changes, drawn in place of the icon and name. */
		live?: PillLabel;
	}
	let { pill, text, name, open, controls, onclick, why, live }: Props = $props();
</script>

<button
	type="button"
	class={cn(pillRecipe(), 'max-w-56 shrink-0 aria-expanded:bg-tint-active', live && 'max-w-none', why && 'text-fg-3')}
	aria-label={live ? `${name}. ${live.words()}` : name}
	aria-expanded={why ? undefined : open}
	title={why}
	aria-controls={open ? controls : undefined}
	data-mcp-app-pill={pill.fnName}
	{onclick}
>
	{#if live}
		<live.figures />
	{:else}
		<McpAppIcon src={pill.icon} />
		<span class="min-w-0 truncate">{text}</span>
	{/if}
</button>
