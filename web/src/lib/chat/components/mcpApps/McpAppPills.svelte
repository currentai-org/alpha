<script lang="ts">
	// Plugin apps in the chat: one line directly above the message box, with a Plugins pill that lists every app of
	// every connected plugin, and a pill for each one the person pinned. The only place app pills appear. Whose app
	// it is makes no difference here. Apps known with the page are there from its first paint, and the rest join
	// after them once their servers have answered, so nothing already there moves. With no app at all, nothing is
	// drawn.
	//
	// The open app sits between the thread and the line, as X-ray and the composer's other panels do, at the
	// message box's width and only as tall as leaves the box where it is. On a phone it is in a sheet instead.
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { on } from 'svelte/events';
	import { MediaQuery } from 'svelte/reactivity';
	import { slide } from 'svelte/transition';
	import { prefersReducedMotion } from 'svelte/motion';
	import { page } from '$app/state';
	import { Popover, Sheet, cn, pillRecipe, useCompact } from '@aipotluck/alpha-ds';
	import RiPuzzle2Line from '~icons/ri/puzzle-2-line';
	import { m } from '$lib/paraglide/messages.js';
	import { CHAT_API_PATH } from '$lib/chat/paths';
	import { chooseApp, isPinned } from '$lib/chat/mcpApps/appChoices.svelte';
	import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';
	import { floatingDrop, panelRoom } from '$lib/chat/mcpApps/panelRoom';
	import { pillName } from '$lib/chat/mcpApps/pillNames';
	import { latestAppCall, pillAction, waitsFor } from '$lib/chat/mcpApps/pillRules';
	import type { Message } from '$lib/chat/types/Message';
	import { answerFooterDelta } from '../stack/xrayScroll';
	import ScrollRow from '../ScrollRow.svelte';
	import McpAppList from './McpAppList.svelte';
	import McpAppPanel from './McpAppPanel.svelte';
	import McpAppPill from './McpAppPill.svelte';
	import { useLiveLabels } from './liveLabels';

	interface Props {
		messages: Pick<Message, 'mcpCalls'>[];
		/** The apps known with the page. */
		known?: McpAppPillInfo[];
		/** Someone else's chat: only the apps known with the page, since the rest are this person's own plugins
		 *  and nothing here is theirs to act on. */
		shared?: boolean;
		/** The composer's one open panel, shared with its other pills, so opening one closes the rest. */
		panel?: string | null;
		/** The chat's scroller, whose height the open app borrows. */
		thread?: HTMLElement;
		/** The new-chat page, where the message box sits mid-page: the app floats up over the greeting, since
		 *  taking its height in the page would push the box down. */
		floating?: boolean;
	}
	let { messages, known = [], shared = false, panel = $bindable(null), thread, floating = false }: Props = $props();

	/** Clear of the fade at the thread's bottom edge. */
	const CLEAR_OF_FADE_PX = 40;
	/** By when a closing sheet has gone, should it never say so. */
	const SHEET_GONE_MS = 600;

	const uid = $props.id();
	const liveLabels = useLiveLabels();
	const conversationId = $derived(
		page.route.id?.includes('/conversation/[id]') && !shared ? page.params.id : undefined
	);

	/** Every app in the person's list, those known with the page among them, once their servers have answered. */
	let listed = $state<McpAppPillInfo[]>();
	const pills = $derived(listed ?? known);

	onMount(async () => {
		if (shared) return;
		try {
			const res = await fetch(`${CHAT_API_PATH}/mcp-apps/pills`);
			if (!res.ok) return;
			listed = ((await res.json()) as { pills: McpAppPillInfo[] }).pills;
		} catch {
			// No more of them this time; the chat itself is unaffected.
		}
	});

	const WHY = { result: m.product_mcpAppNeedsResult, chat: m.product_mcpAppNeedsChat };
	const apps = $derived(
		pills.map((pill) => {
			const held = pill.takesInput ? latestAppCall(messages, pill) : undefined;
			const action = pillAction(pill, {
				policy: pill.policy,
				hasResult: held !== undefined,
				hasConversation: conversationId !== undefined
			});
			const why = action ? undefined : WHY[waitsFor(pill)]();
			return { pill, held, pinned: isPinned(pill), ...pillName(pill, pills), ...(why ? { why } : {}) };
		})
	);

	// The app a click opened. `panel` alone opens nothing: it outlives this component (the first message moves
	// the composer), and an app must never run its tool because the page redrew.
	let openFn = $state<string | null>(null);
	const open = $derived(apps.find((a) => a.pill.fnName === openFn && !a.why));
	/** The row: what the person pinned, dimmed while it cannot open here, then an open app they did not pin, so an
	 *  app on screen always has its toggle. Last, so no pill moves as it comes and goes. */
	const row = $derived([
		...apps.filter((a) => a.pinned),
		...(open && !open.pinned ? [open] : [])
	]);
	let listOpen = $state(false);
	const panelKey = (fnName: string) => `app:${fnName}`;
	let surface = $state<{ teardown: () => Promise<void>; restart: () => void }>();
	let root = $state<HTMLDivElement>();
	let line = $state<HTMLDivElement>();
	let pluginsEl = $state<HTMLElement | null>(null);
	let room = $state(0);
	/** How far the message box has moved down for an app on the new-chat page of a small screen. */
	let drop = $state(0);

	// On a phone the list and the open app are each shown in a sheet, one after the other in the same one. The app
	// is drawn once and moved between the sheet and its place above the row as the screen crosses the breakpoint, so
	// turning the phone does not start it again: `moveBefore` keeps a frame's page through a move. Where a browser
	// has no such thing the frame reloads, and the app is started again on the data it already had.
	const compact = useCompact();
	/** A phone on its side: wide, but with no room to speak of above the message box. */
	const short = new MediaQuery('(max-height: 480px)');
	/** Follows the screen a step behind: an app leaves the sheet before the sheet goes. */
	let inSheet = $state(false);
	/** The app is being put away. Its sheet slides off with the app still in it. */
	let leaving = $state(false);
	const sheetOpen = $derived(inSheet && (listOpen || (open !== undefined && !leaving)));
	/** Where the open app sits above the row, and where in the sheet. */
	let slot = $state<HTMLDivElement>();
	let sheetSlot = $state<HTMLDivElement>();
	let stage = $state<HTMLDivElement>();
	let sheetGone: (() => void) | undefined;

	function place(target: HTMLElement) {
		if (!stage || stage.parentElement === target) return;
		const mover = target as HTMLElement & { moveBefore?: (node: Node, before: Node | null) => void };
		try {
			if (!mover.moveBefore) throw new Error('moveBefore is not supported');
			mover.moveBefore(stage, null);
		} catch {
			target.append(stage);
			surface?.restart();
		}
	}
	$effect(() => {
		const now = compact.current || short.current;
		untrack(() => {
			if (!now && inSheet && slot) place(slot);
			inSheet = now;
		});
	});
	$effect(() => {
		if (inSheet && sheetSlot && stage) place(sheetSlot);
	});

	const pillEl = (fnName: string) => root?.querySelector<HTMLElement>(`[data-mcp-app-pill="${CSS.escape(fnName)}"]`);

	async function close(fnName: string) {
		if (openFn !== fnName || leaving) return;
		// Focus inside the app, or on a pill that goes with it, would be lost.
		const focused = document.activeElement;
		const holdsFocus = inSheet || stage?.contains(focused) || pillEl(fnName) === focused;
		leaving = true;
		const slid = inSheet
			? Promise.race([new Promise<void>((done) => (sheetGone = done)), new Promise((done) => setTimeout(done, SHEET_GONE_MS))])
			: undefined;
		await Promise.all([surface?.teardown(), slid]);
		leaving = false;
		if (openFn !== fnName) return;
		openFn = null;
		drop = 0;
		if (panel === panelKey(fnName)) panel = null;
		if (!holdsFocus) return;
		await tick();
		(pillEl(fnName) ?? pluginsEl)?.focus({ preventScroll: true });
	}

	async function toggle(fnName: string) {
		const was = openFn;
		if (was) await close(was);
		if (was === fnName) return;
		if (floating && !inSheet) drop = floatingDrop(spaceAround());
		measure();
		keepAnswer = !inSheet && newestInView() ? newest() : undefined;
		openFn = fnName;
		panel = panelKey(fnName);
		await tick();
		pillEl(fnName)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}

	/** From the list, which gives way to the app. */
	async function pick(fnName: string) {
		const opening = openFn === fnName ? undefined : toggle(fnName);
		listOpen = false;
		await opening;
		// The list's button is gone with the list; a sheet says its new name when it is focused.
		if (inSheet) sheetSlot?.closest<HTMLElement>('[data-sheet]')?.focus({ preventScroll: true });
	}

	function dismissSheet() {
		listOpen = false;
		if (openFn) void close(openFn);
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
			listOpen = false;
		};
	});
	// Nor does one that can no longer open (its result is in another version of the answer): if it can again,
	// it waits for a click.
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
	/** The newest answer's end was on screen as the app opened, so it stays there while the thread gives up
	 *  height: past the opening too, since an app grows as it loads, until the reader scrolls for themselves. */
	let keepAnswer: Element | undefined;
	/** What a reader does to scroll. Where the thread is says less: the browser moves it too as its height changes. */
	const READER_SCROLLS = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;
	function newestInView(): boolean {
		const end = newest()?.getBoundingClientRect().bottom;
		return end !== undefined && end <= viewOf().bottom + 1;
	}

	/** What the sheet leaves an app, under its handle and header and above the phone's own bar. */
	function sheetRoom(): number {
		const sheet = sheetSlot?.closest<HTMLElement>('[data-sheet]');
		if (!sheet || !sheetSlot) return 0;
		const style = getComputedStyle(sheet);
		return Math.floor(parseFloat(style.maxHeight) - sheetSlot.offsetTop - parseFloat(style.paddingBottom) - 1);
	}

	function measure() {
		if (!root) return;
		if (inSheet) {
			room = sheetRoom();
			return;
		}
		const view = viewOf();
		room = panelRoom(
			floating
				? { floating, above: (line?.getBoundingClientRect() ?? view).top - view.top }
				: { floating, shared: view.height + (slot?.offsetHeight ?? 0) }
		);
	}
	// The message box growing a line, a file being attached, a phone turning: the open app gives the height back.
	$effect(() => {
		if (!openFn || !root || inSheet) return;
		const observer = new ResizeObserver(() => {
			measure();
			// The same rule X-ray's panel opens by: the end of the answer stays readable above it.
			if (thread && keepAnswer && keepAnswer === newest())
				thread.scrollBy({ top: answerFooterDelta(viewOf(), keepAnswer.getBoundingClientRect(), CLEAR_OF_FADE_PX) });
		});
		for (const el of [root, root.parentElement, thread]) if (el) observer.observe(el);
		const scroller = thread;
		const letGo = () => (keepAnswer = undefined);
		const off = scroller ? READER_SCROLLS.map((what) => on(scroller, what, letGo, { passive: true })) : [];
		return () => {
			observer.disconnect();
			for (const stop of off) stop();
		};
	});
	// The sheet's own room, as the phone turns and its keyboard comes and goes.
	$effect(() => {
		const sheet = inSheet && sheetSlot?.closest('[data-sheet]');
		if (!sheet) return;
		const observer = new ResizeObserver(measure);
		observer.observe(sheet);
		const view = window.visualViewport;
		// After the sheet itself has moved for the keyboard.
		const later = () => requestAnimationFrame(measure);
		const off = view ? on(view, 'resize', later) : undefined;
		return () => {
			observer.disconnect();
			off?.();
		};
	});
	const motion = $derived({ duration: prefersReducedMotion.current || inSheet ? 0 : 200 });
</script>

{#snippet list()}
	<McpAppList {apps} onopen={(fnName) => void pick(fnName)} onpin={(fnName, on) => chooseApp(fnName, on ? 'pinned' : 'listed')} />
{/snippet}

{#if apps.length > 0}
	<!-- Escape closes the app from whatever has focus in here. -->
	<div bind:this={root} role="presentation" class="w-full pb-2" {onkeydown} data-mcp-apps>
		{#if floating}
			<div class="drop" style:--drop="{drop}px"></div>
		{/if}
		<!-- flow-root: the row's own negative margin stays inside, so the app's gap to it is the same everywhere. -->
		<div bind:this={line} class="relative flow-root">
			<div class={floating ? 'absolute inset-x-0 bottom-full z-raised' : undefined} data-mcp-app-slot>
				{#if open}
					<!-- The app comes back from a sheet to an element of this block's own. Svelte clears a block from its first
					     node to its last, so an app put back after those, not inside them, would outlive being closed. -->
					<div bind:this={slot}>
						{#key open.pill.fnName}
							<div bind:this={stage} transition:slide={motion}>
								<McpAppPanel
									bind:this={surface}
									id="{uid}-app"
									pill={open.pill}
									name={open.name}
									held={open.held}
									{conversationId}
									maxHeight={room}
									sheet={inSheet}
									onclose={() => void close(open.pill.fnName)}
								/>
							</div>
						{/key}
					</div>
				{/if}
			</div>
			<div class="flex items-center gap-1.5">
				<!-- First, and outside what scrolls, so it is always there. -->
				<Popover.Root bind:open={() => listOpen && !inSheet, (on) => (listOpen = on)}>
					<Popover.Trigger>
						{#snippet child({ props })}
							<button
								{...props}
								bind:this={pluginsEl}
								type="button"
								class={cn(pillRecipe(), 'shrink-0 aria-expanded:bg-tint-active')}
								aria-expanded={listOpen}
								data-mcp-apps-list-pill
							>
								<RiPuzzle2Line aria-hidden="true" />{m.product_mcpAppsPill()}
							</button>
						{/snippet}
					</Popover.Trigger>
					<Popover.Portal>
						<Popover.Positioner side="top" align="start" sideOffset={8}>
							<Popover.Popup class="flex w-96 flex-col gap-1" aria-label={m.product_mcpAppsPill()}>
								<Popover.Title>{m.product_mcpAppsPill()}</Popover.Title>
								<div class="list-room flex min-h-0 flex-col">{@render list()}</div>
							</Popover.Popup>
						</Popover.Positioner>
					</Popover.Portal>
				</Popover.Root>
				{#if row.length > 0}
					<ScrollRow class="min-w-0 flex-1" role="group" aria-label={m.product_mcpAppsLabel()} data-mcp-app-pills>
						{#each row as { pill, name, text, why } (pill.fnName)}
							<McpAppPill
								{pill}
								{text}
								{name}
								open={openFn === pill.fnName}
								controls="{uid}-app"
								{why}
								onclick={() => (why ? (listOpen = true) : void toggle(pill.fnName))}
								live={pill.house?.live && liveLabels[pill.house.live]}
							/>
						{/each}
					</ScrollRow>
				{/if}
			</div>
		</div>
	</div>
	<Sheet.Root bind:open={() => sheetOpen, (on) => !on && dismissSheet()} onOpenChangeComplete={(on) => !on && sheetGone?.()}>
		<Sheet.Portal>
			<Sheet.Backdrop />
			<!-- Focus goes back where close() puts it, or to the Plugins pill from the list. -->
			<Sheet.Popup
				onCloseAutoFocus={(e) => {
					e.preventDefault();
					if (!openFn && !listOpen) pluginsEl?.focus({ preventScroll: true });
				}}
			>
				{#if open}
					<Sheet.Header title={open.name} />
					<div bind:this={sheetSlot} class="min-h-0" data-mcp-app-sheet></div>
				{:else}
					<Sheet.Header title={m.product_mcpAppsPill()} />
					<div class="flex min-h-0 flex-col p-4 pt-3">{@render list()}</div>
				{/if}
			</Sheet.Popup>
		</Sheet.Portal>
	</Sheet.Root>
{/if}

<style>
	/* About eight apps, or what there is above the pill once the popover's title and padding are out of it. */
	.list-room {
		max-height: min(26rem, calc(var(--bits-popover-content-available-height) - 4.5rem));
	}
	.drop {
		height: var(--drop);
		transition: height var(--ds-duration-base) var(--ds-ease-standard);
	}
</style>
