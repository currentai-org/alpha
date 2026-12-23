<script lang="ts">
	// A plugin's own icon, or a plain mark when it has none. Always an inline image (server/mcp/apps/icon.ts).
	import RiPuzzle2Line from '~icons/ri/puzzle-2-line';

	let { src }: { src?: string } = $props();
	let broken = $state<string>();
</script>

{#if src?.startsWith('data:image/') && broken !== src}
	<img {src} alt="" class="size-4 shrink-0 object-contain rounded-sharp" draggable="false" onerror={() => (broken = src)} />
{:else}
	<RiPuzzle2Line aria-hidden="true" class="size-4 shrink-0" />
{/if}
