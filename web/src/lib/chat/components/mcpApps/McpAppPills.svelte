<script lang="ts">
	// The app pills: one line directly above the message box, with one pill per plugin app the person chose to
	// show and this chat has something for it to open. The only place app pills appear. Alpha's own meter comes
	// first and is drawn from the first paint; plugins' join after it once their servers have answered, so
	// nothing already there moves. With no pill to show, nothing is drawn.
	//
	// The open app sits between the thread and the line, as X-ray and the composer's other panels do, at the
	// message box's width and only as tall as leaves the box where it is.
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { slide } from 'svelte/transition';
	import { prefersReducedMotion } from 'svelte/motion';
	import { page } from '$app/state';
	import { m } from '$lib/paraglide/messages.js';
	import { CHAT_API_PATH } from '$lib/chat/paths';
	import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';
	import { floatingDrop, panelRoom } from '$lib/chat/mcpApps/panelRoom';
	import {
		latestAppCall,
		METER_FN_NAME,
		METER_SERVER_NAME,
		METER_TOOL,
		pillAction
	} from '$lib/chat/mcpApps/pillRules';
	import { useSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
	import type { Message } from '$lib/chat/types/Message';
	import { footprintShort } from '$lib/chat/utils/footprintShort';
	import { answerFooterDelta } from '../stack/xrayScroll';
	import ScrollRow from '../ScrollRow.svelte';
	import SessionFootprintFigures from '../SessionFootprintFigures.svelte';
	import McpAppPanel from './McpAppPanel.svelte';
	import McpAppPill from './McpAppPill.svelte';

	interface Props {
		messages: Pick<Message, 'mcpCalls'>[];
		/** Alpha's own meter shows here as an app, in place of the header's. */
		meter: boolean;
		/** Someone else's chat: only Alpha's own app, since nothing here is this person's to act on. */
		shared?: boolean;
		/** The composer's one open panel, shared with its other pills, so opening one closes the rest. */
		panel?: string | null;
		/** The chat's scroller, whose height the open app borrows. */
		thread?: HTMLElement;
		/** The new-chat page, where the message box sits mid-page: the app floats up over the greeting, since
		 *  taking its height in the page would push the box down. */
		floating?: boolean;
	}
	let { messages, meter, shared = false, panel = $bindable(null), thread, floating = false }: Props = $props();

	/** Clear of the fade at the thread's bottom edge. */
	const CLEAR_OF_FADE_PX = 40;
	const OPENING_MS = 1000;

	const uid = $props.id();
	const usage = useSessionFootprintStore();
	const conversationId = $derived(
		page.route.id?.includes('/conversation/[id]') && !shared ? page.params.id : undefined
	);

	const meterPill: McpAppPillInfo = {
		fnName: METER_FN_NAME,
		server: METER_SERVER_NAME,
		tool: METER_TOOL,
		title: m.product_mcpAppMeterTitle(),
		plugin: m.product_mcpAppMeterTitle(),
		needsInput: false,
		asks: false,
		policy: 'ask',
		builtIn: true
	};
	let plugins = $state<McpAppPillInfo[]>([]);

	onMount(async () => {
		if (shared) return;
		try {
			const res = await fetch(`${CHAT_API_PATH}/mcp-apps/pills`);
			if (!res.ok) return;
			const { pills } = (await res.json()) as { pills: McpAppPillInfo[] };
			plugins = pills.filter((p) => !p.builtIn);
		} catch {
			// No plugin pills this time; the chat itself is unaffected.
		}
	});

	const shown = $derived(
		[...(meter ? [meterPill] : []), ...plugins].flatMap((pill) => {
			const held = pill.needsInput ? latestAppCall(messages, pill) : undefined;
			const action = pillAction(pill, {
				chosen: true,
				policy: pill.policy,
				hasResult: held !== undefined,
				hasConversation: conversationId !== undefined
			});
			if (!action) return [];
			const name = pill.plugin === pill.title ? pill.plugin : m.product_mcpAppPillName({ plugin: pill.plugin, title: pill.title });
			// Counted over every app the person chose, so a pill keeps its words when a neighbour joins it.
			const several = plugins.filter((p) => p.server === pill.server).length > 1;
			return [{ pill, held, name, text: several ? name : pill.plugin }];
		})
	);

	// The app a click opened. `panel` alone opens nothing: it outlives this component (the first message moves
	// the composer), and an app must never run its tool because the page redrew.
	let openFn = $state<string | null>(null);
	const open = $derived(shown.find((s) => s.pill.fnName === openFn));
	const panelKey = (fnName: string) => `app:${fnName}`;
	let surface = $state<{ teardown: () => Promise<void> }>();
	let root = $state<HTMLDivElement>();
	let slot = $state<HTMLDivElement>();
	let line = $state<HTMLDivElement>();
	let room = $state(0);
	/** How far the message box has moved down for an app on the new-chat page of a small screen. */
	let drop = $state(0);

	const pillEl = (fnName: string) => root?.querySelector<HTMLElement>(`[data-mcp-app-pill="${CSS.escape(fnName)}"]`);

	async function close(fnName: string) {
		if (openFn !== fnName) return;
		// Focus inside the app would be lost with it, so it goes back to the pill.
		const inside = slot?.contains(document.activeElement);
		await surface?.teardown();
		if (openFn !== fnName) return;
		openFn = null;
		drop = 0;
		if (panel === panelKey(fnName)) panel = null;
		if (inside) pillEl(fnName)?.focus({ preventScroll: true });
	}

	async function toggle(fnName: string) {
		const was = openFn;
		if (was) await close(was);
		if (was === fnName) return;
		if (floating) drop = floatingDrop(spaceAround());
		measure();
		keepAnswer = newestInView();
		openFn = fnName;
		panel = panelKey(fnName);
		await tick();
		pillEl(fnName)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}

	// Another of the composer's panels opened, or Escape in the message box closed this one.
	$effect(() => {
		const now = panel;
		untrack(() => {
			if (openFn && now !== panelKey(openFn)) void close(openFn);
		});
	});
	// An app opened in one chat says nothing about the next.
	$effect(() => {
		void conversationId;
		return () => {
			openFn = null;
		};
	});
	// Nor does one whose pill has gone (its result is in another version of the answer): if the pill comes
	// back, the app waits for a click again.
	$effect(() => {
		if (!openFn || open) return;
		if (panel === panelKey(openFn)) panel = null;
		openFn = null;
		drop = 0;
	});
	onDestroy(() => {
		if (panel?.startsWith('app:')) panel = null;
	});

	function onkeydown(e: KeyboardEvent) {
		if (e.key !== 'Escape' || e.defaultPrevented || !openFn) return;
		e.preventDefault();
		void close(openFn);
	}

	const viewOf = () => thread?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);

	/** On the new-chat page: the space over the pills, and under everything the composer draws. */
	function spaceAround(): { above: number; below: number } {
		if (!root) return { above: 0, below: 0 };
		const composer = root.closest('[data-composer-accessory]') ?? root.parentElement ?? root;
		const view = viewOf();
		return {
			above: root.getBoundingClientRect().top - view.top,
			below: view.bottom - composer.getBoundingClientRect().bottom
		};
	}

	const newest = () => [...(thread?.querySelectorAll('[data-message-id]') ?? [])].at(-1);
	/** The newest answer's end was on screen as the app opened, so it stays there while the thread gives up height. */
	let keepAnswer = false;
	function newestInView(): boolean {
		const end = newest()?.getBoundingClientRect().bottom;
		return end !== undefined && end <= viewOf().bottom + 1;
	}

	function measure() {
		if (!root) return;
		const view = viewOf();
		room = panelRoom(
			floating
				? { floating, above: (line?.getBoundingClientRect() ?? view).top - view.top }
				: { floating, shared: view.height + (slot?.offsetHeight ?? 0) }
		);
	}
	// The message box growing a line, a file being attached, a phone turning: the open app gives the height back.
	$effect(() => {
		if (!openFn || !root) return;
		const observer = new ResizeObserver(() => {
			measure();
			const answer = keepAnswer && newest();
			// The same rule X-ray's panel opens by: the end of the answer stays readable above it.
			if (answer && thread) thread.scrollBy({ top: answerFooterDelta(viewOf(), answer.getBoundingClientRect(), CLEAR_OF_FADE_PX) });
		});
		for (const el of [root, root.parentElement, thread]) if (el) observer.observe(el);
		// After the panel has opened the thread is the reader's again.
		const settled = setTimeout(() => (keepAnswer = false), OPENING_MS);
		return () => {
			clearTimeout(settled);
			observer.disconnect();
		};
	});
	const motion = $derived({ duration: prefersReducedMotion.current ? 0 : 200 });
</script>

{#snippet figures()}<SessionFootprintFigures />{/snippet}

{#if shown.length > 0}
	<!-- Escape closes the app from whatever has focus in here. -->
	<div bind:this={root} role="presentation" class="w-full pb-2" {onkeydown} data-mcp-apps>
		{#if floating}
			<div class="drop" style:--drop="{drop}px"></div>
		{/if}
		<!-- flow-root: the row's own negative margin stays inside, so the app's gap to it is the same everywhere. -->
		<div bind:this={line} class="relative flow-root">
			<div bind:this={slot} class={floating ? 'absolute inset-x-0 bottom-full z-raised' : undefined} data-mcp-app-slot>
				{#if open}
					{#key open.pill.fnName}
						<div transition:slide={motion}>
							<McpAppPanel
								bind:this={surface}
								id="{uid}-app"
								pill={open.pill}
								name={open.name}
								held={open.held}
								{conversationId}
								{usage}
								maxHeight={room}
								onclose={() => void close(open.pill.fnName)}
							/>
						</div>
					{/key}
				{/if}
			</div>
			<ScrollRow role="group" aria-label={m.product_mcpAppsLabel()} data-mcp-app-pills>
				{#each shown as { pill, name, text } (pill.fnName)}
					<!-- Live figures belong to the one pill made here, by identity: nothing a server lists can be it. -->
					{@const own = pill === meterPill}
					<McpAppPill
						{pill}
						{text}
						name={own ? `${name}. ${m.chat_footprintTrigger(footprintShort(usage))}` : name}
						open={openFn === pill.fnName}
						controls="{uid}-app"
						onclick={() => void toggle(pill.fnName)}
						label={own ? figures : undefined}
					/>
				{/each}
			</ScrollRow>
		</div>
	</div>
{/if}

<style>
	.drop {
		height: var(--drop);
		transition: height var(--ds-duration-base) var(--ds-ease-standard);
	}
</style>
