<script lang="ts">
	import { Button, Collapsible, Meter, Popover, Sheet, useCompact } from '@aipotluck/alpha-ds';
	import RiFlashlightLine from '~icons/ri/flashlight-line';
	import RiTimeLine from '~icons/ri/time-line';
	import RiDropLine from '~icons/ri/drop-line';
	import RiDeleteBinFill from '~icons/ri/delete-bin-fill';
	import RiArrowRightSLine from '~icons/ri/arrow-right-s-line';
	import RiCheckLine from '~icons/ri/check-line';
	import RiCloseLine from '~icons/ri/close-line';
	import { page } from '$app/state';
	import { m } from '$lib/paraglide/messages.js';
	import { resolveServing } from '$lib/chat/servingProvenance';
	import { useSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
	import {
		formatEnergy,
		estimateEnergyBandWh,
		estimateEnergyWh,
		energyBreakdown,
		TYPICAL_AI_PROMPT_WH
	} from '$lib/chat/utils/energyEstimate';
	import { footprintShort } from '$lib/chat/utils/footprintShort';
	import { formatWater } from '$lib/chat/utils/footprintTotals';
	import { localizedAnchor, localizedComparison, localizedElapsed } from '$lib/chat/utils/energyCopy';
	import { trackEvent } from '$lib/analytics';
	import SessionFootprintFigures from './SessionFootprintFigures.svelte';
	import { deleteAllOpen, deleteAllAnchor, deleteAllMode } from '$lib/chat/stores/deleteAll';

	/**
	 * This session's footprint: the energy your replies cost and the time you've spent, shown on
	 * purpose (Alpha doesn't optimise to keep you here). The trigger is just two icon + value pairs;
	 * the popover leads with the one-line summary, then the two figures, the energy scale, why we show
	 * this, and — one tap deeper — how it's estimated.
	 */
	interface Props {
		/** Mobile row under the header: smaller trigger. */
		compact?: boolean;
		/** Show "Forget everything" beside the stats. Off in the chat (it lives in Settings → Data & privacy). */
		forget?: boolean;
	}

	let { compact = false, forget = true }: Props = $props();

	const footprint = useSessionFootprintStore();
	// The datacenter clause below must not claim "several Swiss backends" unless the serving
	// config says so — derived from the one flag every "may this surface name Switzerland" reads.
	const serving = $derived(page.data.servingProvenance ?? resolveServing());

	let open = $state(false);
	const phone = useCompact();
	let methodOpen = $state(false);
	let sheetEl = $state<HTMLDivElement | null>(null);
	let forgetBtnEl = $state<HTMLElement | null>(null);

	const elapsed = $derived(localizedElapsed(footprint.elapsedMs));
	const comparison = $derived(localizedComparison(footprint.energyWh));
	const band = $derived(estimateEnergyBandWh(footprint.outputTokens));
	const short = $derived(footprintShort(footprint));
	const energyShort = $derived(short.energy);
	const timeShort = $derived(short.time);
	// Server figures arrive as ranges; the text-length guess has its own band, used by the method section.
	const guessWh = $derived(estimateEnergyWh(footprint.outputTokens));
	const energyRange = $derived(footprint.energyRangeWh);
	const waterRange = $derived(footprint.waterRangeL);
	// The meter fills toward an everyday amount (a phone charge, a laptop charge, a kettle boil).
	const anchor = $derived(localizedAnchor(footprint.energyWh));
	const anchorShare = $derived(footprint.energyWh / anchor.wh);

	// Methodology visuals — all derived from energyEstimate's constants and this session's figures.
	const shares = energyBreakdown();
	const parts = $derived([
		{ key: 'compute', label: m.chat_energyPartCompute(), what: m.chat_energyPartComputeWhat(), share: shares.compute, cls: 'bg-accent-1' },
		{ key: 'idle', label: m.chat_energyPartIdle(), what: m.chat_energyPartIdleWhat(), share: shares.idle, cls: 'bg-accent-1/55' },
		{ key: 'overhead', label: m.chat_energyPartOverhead(), what: m.chat_energyPartOverheadWhat(), share: shares.overhead, cls: 'bg-accent-1/25' }
	]);
	const partsLabel = $derived(parts.map((p) => `${p.label} ${Math.round(p.share * 100)}%`).join(', '));
	// Log-scale positions for the uncertainty band (it spans ~10×).
	const rangePos = $derived.by(() => {
		const lo = Math.max(band.lo, 1e-6);
		const hi = Math.max(band.hi, lo * 1.0001);
		const min = Math.log10(lo) - 0.3;
		const max = Math.log10(hi) + 0.3;
		const pos = (v: number) => ((Math.log10(Math.max(v, 1e-6)) - min) / (max - min)) * 100;
		return { lo: pos(lo), hi: pos(hi), mid: pos(guessWh) };
	});
	const spread = $derived(Math.round(band.hi / Math.max(band.lo, 1e-9)));
	const scaleRows = $derived([
		{ label: m.chat_energyScaleSession(), wh: footprint.energyWh, cls: 'bg-accent-1' },
		{ label: m.chat_energyScaleTypical(), wh: TYPICAL_AI_PROMPT_WH, cls: 'bg-fg-3' }
	]);
	const scaleMax = $derived(Math.max(...scaleRows.map((r) => r.wh), 1e-6));
	const counted = $derived([
		m.chat_energyCountedModel(),
		m.chat_energyCountedIdle(),
		m.chat_energyCountedCooling(),
		m.chat_energyCountedSecondOpinion()
	]);
	const notCounted = $derived([
		m.chat_energyNotCountedHardware(),
		m.chat_energyNotCountedTraining(),
		m.chat_energyNotCountedSearch(),
		m.chat_energyNotCountedVoice()
	]);

	$effect(() => {
		if (open) trackEvent('session_timer_clicked', {});
	});

	function openDeleteAll() {
		deleteAllAnchor.set(forgetBtnEl ?? undefined);
		deleteAllMode.set('data');
		deleteAllOpen.set(true);
	}
</script>

{#snippet breakdown()}
						<header class="flex flex-col gap-1">
							<span class="type-label text-fg-3 max-md:hidden">{m.chat_thisSession()}</span>
							<h2 class="type-heading text-fg-1">{m.chat_footprintHeading({ elapsed })}</h2>
						</header>

						<div class="grid grid-cols-2 gap-2">
							<div class="flex flex-col gap-1 border border-line-2 p-3 rounded-card">
								<span class="flex items-center gap-1.5 type-caption text-fg-2">
									<RiFlashlightLine aria-hidden="true" class="size-3.5 text-accent-1" /> {m.chat_energy()}
								</span>
								<span class="type-title text-fg-1 tabular-nums">{energyShort}</span>
								<span class="type-caption text-fg-3" data-footprint-energy-range>
									{#if !footprint.hasEnergy}
										{footprint.hasActivity ? m.chat_notEstimated() : m.chat_estimated()}
									{:else if footprint.serverTurns > 0}
										{m.chat_footprintRange({ low: formatEnergy(energyRange.min), high: formatEnergy(energyRange.max) })}
									{:else}
										{m.chat_estimated()}
									{/if}
								</span>
							</div>
							<div class="flex flex-col gap-1 border border-line-2 p-3 rounded-card" data-footprint-water>
								<span class="flex items-center gap-1.5 type-caption text-fg-2">
									<RiDropLine aria-hidden="true" class="size-3.5 text-accent-1" /> {m.chat_water()}
								</span>
								<span class="type-title text-fg-1 tabular-nums" data-footprint-water-value>
									{#if waterRange}
										{formatWater((waterRange.min + waterRange.max) / 2)}
									{:else}
										{footprint.hasActivity ? m.chat_notEstimated() : '–'}
									{/if}
								</span>
								<span class="type-caption text-fg-3">
									{#if waterRange}
										{m.chat_footprintRange({ low: formatWater(waterRange.min), high: formatWater(waterRange.max) })} · {m.chat_footprintWaterNote()}
									{:else}
										{m.chat_estimated()}
									{/if}
								</span>
							</div>
							<div class="col-span-2 flex flex-col gap-1 border border-line-2 p-3 rounded-card">
								<span class="flex items-center gap-1.5 type-caption text-fg-2">
									<RiTimeLine aria-hidden="true" class="size-3.5 text-accent-1" /> {m.chat_timeOnline()}
								</span>
								<span class="type-title text-fg-1 tabular-nums">{timeShort}</span>
								<span class="type-caption text-fg-3">{m.chat_thisSessionLower()}</span>
							</div>
						</div>

						{#if footprint.unpricedTurns > 0}
							<p class="type-caption text-fg-2" data-footprint-unpriced>
								{m.chat_footprintUnpriced({ count: footprint.unpricedTurns })}
							</p>
						{/if}

						{#if footprint.hasEnergy}
							<p class="type-body text-fg-1">{comparison}</p>
							<Meter.Root value={footprint.energyWh} max={anchor.wh} format={() => energyShort}>
								<Meter.Label>{m.chat_comparedWith({ anchor: anchor.label })}</Meter.Label>
								<Meter.Value />
								<Meter.Track><Meter.Indicator tone="accent" /></Meter.Track>
							</Meter.Root>
							<div class="-mt-3 flex justify-between type-caption text-fg-3">
								<span>0</span><span>{anchor.short} (≈{anchor.wh} Wh)</span>
							</div>
							<p class="-mt-2 type-caption text-fg-2" data-energy-anchor>
								{anchorShare < 0.01
									? m.chat_anchorShareTiny({ anchor: anchor.label })
									: m.chat_anchorShare({ percent: Math.round(anchorShare * 100), anchor: anchor.label })}
							</p>
						{/if}

						<p class="border-l-2 border-accent-1 pl-3 type-body text-fg-2">
							{m.chat_footprintWhy()}
						</p>

						{#if footprint.hasEnergy}
							<Collapsible.Root bind:open={methodOpen}>
								<Collapsible.Trigger>
									<RiArrowRightSLine class={methodOpen ? 'rotate-90' : ''} aria-hidden="true" /> {m.chat_howEstimated()}
								</Collapsible.Trigger>
								<Collapsible.Panel>
									<!-- Sources (for fact-check):
									     - CSCS lake-water cooling fact sheet:
									       https://www.cscs.ch/fileadmin/user_upload/contents_publications/factsheets/lake_water/20150630_Lake_water_cool_supercomputers_EN.pdf
									     - Per-token energy ballpark + CSCS hydro/carbon-neutral/waste-heat-reuse, and the
									       "Google median text prompt ~0.24 Wh" comparison: Xiaozhe Yao (SwissAI Serving),
									       https://about.yao.sh/posts/swissai-serving/ ("Energy Consumption" section). -->
									<div class="flex flex-col gap-5 pt-3" data-energy-method>
										{#if footprint.serverTurns > 0}
											<section class="flex flex-col gap-2" data-footprint-source>
												<p class="type-caption text-fg-2">{m.chat_methodEcologitsIntro()}</p>
												<p class="type-caption text-fg-2">{m.chat_methodEcologitsRange()}</p>
											</section>
										{/if}

										{#if footprint.outputTokens > 0}
										<p class="type-caption text-fg-2">
											{m.chat_methodIntro()}
										</p>

										<!-- 1. What the number is made of — shares from the same constants as the estimate. -->
										<section class="flex flex-col gap-2" aria-labelledby="energy-parts">
											<h3 id="energy-parts" class="type-label text-fg-3">{m.chat_methodParts()}</h3>
											<div class="flex h-3 w-full overflow-hidden rounded-pill" role="img" aria-label={partsLabel}>
												{#each parts as part (part.key)}
													<span class="h-full bar-width {part.cls}" style:--bar-width="{part.share * 100}%"></span>
												{/each}
											</div>
											<ul class="flex flex-col gap-1.5">
												{#each parts as part (part.key)}
													<li class="flex items-start gap-2 type-caption">
														<span class="mt-1 size-2.5 shrink-0 rounded-sharp {part.cls}" aria-hidden="true"></span>
														<span class="flex-1 text-fg-2"><span class="text-fg-1">{part.label}</span> — {part.what}</span>
														<span class="shrink-0 text-fg-3 tabular-nums">{Math.round(part.share * 100)}%</span>
													</li>
												{/each}
											</ul>
										</section>

										<!-- 2. How sure we are — the plausible band on a log scale, the estimate marked. -->
										<section class="flex flex-col gap-2" aria-labelledby="energy-range">
											<h3 id="energy-range" class="type-label text-fg-3">{m.chat_methodRange()}</h3>
											<div class="relative h-3 w-full rounded-pill bg-tint-subtle" role="img" aria-label={m.chat_methodRangeLabel({ low: formatEnergy(band.lo), high: formatEnergy(band.hi), estimate: formatEnergy(guessWh) })}>
												<span class="absolute inset-y-0 bar-offset bar-width bg-accent-1/30 rounded-pill" style:--bar-offset="{rangePos.lo}%" style:--bar-width="{rangePos.hi - rangePos.lo}%"></span>
												<span class="absolute -inset-y-0.5 w-0.5 bar-offset bg-accent-1" style:--bar-offset="{rangePos.mid}%"></span>
											</div>
											<div class="flex justify-between type-caption text-fg-3 tabular-nums">
												<span>{formatEnergy(band.lo)}</span>
												<span class="text-fg-1">≈ {formatEnergy(guessWh)}</span>
												<span>{formatEnergy(band.hi)}</span>
											</div>
											<p class="type-caption text-fg-2">
												{m.chat_methodRangeNote({ spread })}
											</p>
										</section>
										{/if}

										<!-- 3. For scale -->
										<section class="flex flex-col gap-2" aria-labelledby="energy-scale">
											<h3 id="energy-scale" class="type-label text-fg-3">{m.chat_methodScale()}</h3>
											{#each scaleRows as row (row.label)}
												<div class="flex flex-col gap-1">
													<div class="flex justify-between type-caption">
														<span class="text-fg-2">{row.label}</span><span class="text-fg-1 tabular-nums">{formatEnergy(row.wh)}</span>
													</div>
													<div class="h-2 w-full rounded-pill bg-tint-subtle">
														<span class="block h-full bar-width rounded-pill {row.cls}" style:--bar-width="{Math.max(2, (row.wh / scaleMax) * 100)}%"></span>
													</div>
												</div>
											{/each}
										</section>

										<!-- 4. What's in, what's out -->
										<section class="grid grid-cols-2 gap-3" aria-label={m.chat_methodCountedLabel()}>
											<div class="flex flex-col gap-1.5">
												<h3 class="type-label text-fg-3">{m.chat_methodCounted()}</h3>
												{#each counted as item (item)}
													<p class="flex items-start gap-1.5 type-caption text-fg-2">
														<RiCheckLine aria-hidden="true" class="mt-0.5 size-3.5 shrink-0 text-positive" />{item}
													</p>
												{/each}
											</div>
											<div class="flex flex-col gap-1.5">
												<h3 class="type-label text-fg-3">{m.chat_methodNotCounted()}</h3>
												{#each notCounted as item (item)}
													<p class="flex items-start gap-1.5 type-caption text-fg-2">
														<RiCloseLine aria-hidden="true" class="mt-0.5 size-3.5 shrink-0 text-fg-3" />{item}
													</p>
												{/each}
											</div>
										</section>

										{#if footprint.outputTokens > 0}
											<p class="type-caption text-fg-3">
												{serving.namesSwitzerland ? m.chat_methodCalibrationSwiss() : m.chat_methodCalibration()}
											</p>
										{/if}
									</div>
								</Collapsible.Panel>
							</Collapsible.Root>
						{/if}
{/snippet}

<div class="flex w-fit max-w-full items-center gap-1.5" data-session-footprint>
	<!-- Phones: a bottom sheet with the shared header. Larger screens: a popover under the trigger. -->
	{#if phone.current}
		<Button
			variant="ghost"
			size={compact ? 'xs' : 'sm'}
			casing="sentence"
			aria-label={m.chat_footprintTrigger({ energy: energyShort, time: timeShort })}
			data-footprint-trigger
			onclick={() => (open = true)}
		>
			<SessionFootprintFigures />
		</Button>
		<Sheet.Root bind:open>
			<Sheet.Portal>
				<Sheet.Backdrop />
				<Sheet.Popup data-footprint-sheet>
					<Sheet.Header title={m.chat_thisSession()} />
					<Sheet.Body class="gap-5">{@render breakdown()}</Sheet.Body>
				</Sheet.Popup>
			</Sheet.Portal>
		</Sheet.Root>
	{:else}
		<Popover.Root bind:open>
			<Popover.Trigger
			variant="ghost"
			size={compact ? 'xs' : 'sm'}
			casing="sentence"
			aria-label={m.chat_footprintTrigger({ energy: energyShort, time: timeShort })}
			data-footprint-trigger
			>
				<SessionFootprintFigures />
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner side="bottom" align="end">
					<!-- Don't auto-focus the first control: that's the "How is this estimated?" toggle at the
					     bottom, and focusing it scrolled the sheet to the end on open. Start at the top. -->
					<Popover.Popup
						size="lg"
						padded={false}
						onOpenAutoFocus={(e) => {
							e.preventDefault();
							sheetEl?.scrollTo({ top: 0 });
							sheetEl?.focus({ preventScroll: true });
						}}
					>
						<div
							bind:this={sheetEl}
							tabindex="-1"
							class="scroll-fade-y flex max-h-112 flex-col gap-5 overflow-y-auto p-5 outline-none"
							data-footprint-sheet
						>
							{@render breakdown()}
						</div>
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	{/if}

	{#if forget}
		<Button
			bind:ref={forgetBtnEl}
			variant="destructive"
			size={compact ? 'xs' : 'sm'}
			casing="sentence"
			onclick={openDeleteAll}
			aria-label={m.chat_forgetEverythingLabel()}
		>
			<RiDeleteBinFill aria-hidden="true" /> {m.chat_forgetEverything()}
		</Button>
	{/if}
</div>
