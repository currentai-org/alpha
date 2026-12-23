<script lang="ts">
	// The session's energy and time at a glance, live from the page's own store: what the closed meter shows,
	// whether that is the header's own trigger (SessionFootprint) or an app's pill above the message box (mcpApps/liveLabels.ts).
	import { untrack } from 'svelte';
	import { Badge } from '@aipotluck/alpha-ds';
	import RiFlashlightLine from '~icons/ri/flashlight-line';
	import RiTimeLine from '~icons/ri/time-line';
	import RiLightbulbFlashLine from '~icons/ri/lightbulb-flash-line';
	import { useSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
	import { localizedBulbShort } from '$lib/chat/utils/energyCopy';
	import { footprintShort } from '$lib/chat/utils/footprintShort';

	const footprint = useSessionFootprintStore();
	const short = $derived(footprintShort(footprint));
	const energyShort = $derived(short.energy);
	const timeShort = $derived(short.time);

	// First reply of the session: a brief accent pulse on the trigger, so the figures are noticed
	// without a permanent billboard. Skipped when the session already had activity at mount.
	const startedWithActivity = footprint.hasActivity;
	let hasRevealed = false;
	let revealing = $state(false);
	$effect(() => {
		if (footprint.hasActivity && !startedWithActivity && !hasRevealed) {
			hasRevealed = true;
			revealing = true;
			setTimeout(() => (revealing = false), 3000);
		}
	});

	// Each time a figure moves after the first reading (a reply's energy, another minute online), the
	// new value rolls in and its icon glints, so the numbers read as live without a constant animation.
	// The counters key the figures, so each change remounts them and replays the CSS animation once.
	let energyTick = $state(0);
	let timeTick = $state(0);
	let lastEnergy: string | undefined;
	let lastTime: string | undefined;
	// The figures alone go unnoticed. After each reply the trigger says, for a few seconds,
	// what that reply cost in everyday terms ("a light bulb for 3 s"). It grows inside the trigger rather
	// than floating over the thread: a card floating over the messages would cover the Edit box.
	let lastEnergyWh: number | undefined;
	let replyNote = $state<string | null>(null);
	let replyNoteTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => {
		if (!footprint.started) return;
		if (lastEnergy !== undefined && energyShort !== lastEnergy) energyTick = untrack(() => energyTick) + 1;
		lastEnergy = energyShort;
		const wh = footprint.energyWh;
		if (lastEnergyWh !== undefined && wh > lastEnergyWh) {
			replyNote = localizedBulbShort(wh - lastEnergyWh);
			clearTimeout(replyNoteTimer);
			replyNoteTimer = setTimeout(() => (replyNote = null), 5000);
		}
		lastEnergyWh = wh;
	});
	$effect(() => () => clearTimeout(replyNoteTimer));
	$effect(() => {
		if (!footprint.started) return;
		if (lastTime !== undefined && timeShort !== lastTime) timeTick = untrack(() => timeTick) + 1;
		lastTime = timeShort;
	});
</script>

<!-- The server has no sessionStorage, so its store reads zero: the figures stay hidden until the
     browser's store has loaded, or a reload flashes "0Wh" over a session that used energy. -->
<span
	class="flex items-center gap-1 tabular-nums"
	class:text-fg-1={footprint.hasActivity && !revealing}
	class:text-accent-1-text={revealing}
	class:invisible={!footprint.started}
	data-footprint-figures
>
	{#key energyTick}
		<span class="flex items-center gap-1" class:footprint-glint={energyTick > 0}>
			<RiFlashlightLine
				aria-hidden="true"
				class={revealing
					? 'text-accent-1 motion-safe:animate-pulse'
					: footprint.hasActivity
						? 'text-accent-1'
						: 'text-fg-3'}
			/>
			<span class:footprint-roll={energyTick > 0}>{energyShort}</span>
		</span>
	{/key}
</span>
{#if replyNote}
	<!-- The trigger's aria-label carries the figures; the note is a visual flourish on top of them. -->
	<span class="footprint-note flex" aria-hidden="true" data-footprint-reply-note>
		<Badge tone="accent"><RiLightbulbFlashLine aria-hidden="true" />{replyNote}</Badge>
	</span>
{/if}
<span class="flex items-center gap-1 tabular-nums" class:invisible={!footprint.started}>
	{#key timeTick}
		<span class="flex" class:footprint-tock={timeTick > 0}><RiTimeLine aria-hidden="true" class="text-fg-3" /></span>
		<span class:footprint-roll={timeTick > 0}>{timeShort}</span>
	{/key}
</span>

<style>
	/* A changed figure rises into place; its icon glints in the accent. Once per change, never looped. */
	@media (prefers-reduced-motion: no-preference) {
		.footprint-roll {
			display: inline-block;
			animation: footprint-roll 360ms var(--ds-ease-standard) both;
		}
		.footprint-glint :global(svg) {
			animation: footprint-glint 1200ms var(--ds-ease-standard) both;
		}
		.footprint-note {
			animation: footprint-note 360ms var(--ds-ease-standard) both;
		}
		.footprint-tock :global(svg) {
			animation: footprint-tock 600ms var(--ds-ease-standard) both;
		}
	}
	@keyframes footprint-roll {
		from {
			opacity: 0;
			transform: translateY(45%);
		}
		to {
			opacity: 1;
			transform: none;
		}
	}
	@keyframes footprint-note {
		from {
			opacity: 0;
			transform: scale(0.85);
		}
		to {
			opacity: 1;
			transform: none;
		}
	}
	@keyframes footprint-glint {
		0% {
			transform: scale(1);
			filter: drop-shadow(0 0 0 transparent);
		}
		25% {
			transform: scale(1.25);
			filter: drop-shadow(0 0 4px var(--ds-accent-1));
		}
		100% {
			transform: scale(1);
			filter: drop-shadow(0 0 0 transparent);
		}
	}
	@keyframes footprint-tock {
		0% {
			transform: rotate(0deg);
		}
		40% {
			transform: rotate(30deg);
		}
		100% {
			transform: rotate(0deg);
		}
	}
</style>
