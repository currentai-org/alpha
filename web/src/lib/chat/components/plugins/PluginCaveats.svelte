<!--
  @component
  What to know before getting a plugin: that its sign-in may fail here, and what of it doesn't work here.
  The same words on its page and in the review before an install.
-->
<script lang="ts">
	import { caveatsOf, type PluginListing } from '$lib/chat/plugins/listing';

	let { plugin }: { plugin: PluginListing } = $props();
	const caveats = $derived(caveatsOf(plugin));
</script>

{#if caveats.signIn}
	<div class="flex flex-col gap-1 border-l-2 border-caution pl-3" data-testid="plugin-sign-in-blocked">
		<p class="type-body text-fg-1">Signing in may not work in Alpha yet</p>
		<p class="max-w-prose type-body text-fg-2">{caveats.signIn} You can still install it and try.</p>
	</div>
{/if}
{#if caveats.partial}
	<div class="flex flex-col gap-1 border-l-2 border-caution pl-3" data-testid="plugin-partial">
		<p class="type-body text-fg-1">Part of it doesn’t work here</p>
		{#each caveats.notes as text, i (i)}<p class="max-w-prose type-body text-fg-2">{text}</p>{/each}
	</div>
{/if}
