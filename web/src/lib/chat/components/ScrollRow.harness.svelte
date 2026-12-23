<!-- Test harness: a row of `count` buttons, each 100px wide, in a box of `width`. -->
<script lang="ts">
	import ScrollRow from './ScrollRow.svelte';
	let { count, width = 300, onpress }: { count: number; width?: number; onpress?: (n: number) => void } = $props();
</script>

<div class="box" style:--width="{width}px">
	<ScrollRow data-testid="row">
		{#each { length: count } as _, i (i)}
			<button type="button" onclick={() => onpress?.(i)}>B{i}</button>
		{/each}
	</ScrollRow>
</div>

<style>
	.box {
		width: var(--width);
	}
	button {
		flex: none;
		width: 100px;
		height: 28px;
	}
</style>
