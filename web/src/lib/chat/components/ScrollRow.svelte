<!--
  One line of controls that scrolls sideways when it runs out of room. An edge fades only while there is more
  beyond it: the design system's scroll-fade-x, whose static fade in browsers without scroll timelines is
  replaced here by the measured one. The fade is a mask, so it never takes a click.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import { cn } from '@aipotluck/alpha-ds';

	let { class: className, children, ...rest }: { children: Snippet } & HTMLAttributes<HTMLDivElement> = $props();

	let row = $state<HTMLDivElement>();
	let line = $state<HTMLDivElement>();
	let before = $state(false);
	let after = $state(false);

	function measure() {
		if (!row) return;
		const at = Math.abs(row.scrollLeft);
		before = at > 1;
		after = at < row.scrollWidth - row.clientWidth - 1;
	}

	$effect(() => {
		if (!row || !line) return;
		const observer = new ResizeObserver(measure);
		observer.observe(row);
		observer.observe(line);
		return () => observer.disconnect();
	});

	/** A control reached by keyboard is brought in whole, clear of the fade. Not on a press: the row moving
	 *  under the pointer would lose the click. */
	function onfocusin(e: FocusEvent) {
		const el = e.target as HTMLElement;
		if (el.matches(':focus-visible')) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}

	/** A plain mouse wheel only turns one way, so over the row it moves the row, until it reaches an end. */
	function onwheel(e: WheelEvent) {
		if (!row || e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
		if (e.deltaY > 0 ? !after : !before) return;
		e.preventDefault();
		row.scrollLeft += e.deltaY;
	}
</script>

<!-- The 4px of padding is room for a focus ring, given back by the margin so the row keeps its edges. -->
<div
	{...rest}
	bind:this={row}
	class={cn('-m-1 no-scrollbar scroll-fade-x scroll-px-8 overflow-x-auto overscroll-x-contain p-1', className)}
	style:--ds-fade-start={before ? '32px' : '0px'}
	style:--ds-fade-end={after ? '32px' : '0px'}
	data-more-before={before || undefined}
	data-more-after={after || undefined}
	onscroll={measure}
	{onfocusin}
	{onwheel}
>
	<div bind:this={line} class="flex w-max items-center gap-1.5">{@render children()}</div>
</div>
