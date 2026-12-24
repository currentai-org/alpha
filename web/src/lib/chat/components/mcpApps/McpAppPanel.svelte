<script lang="ts">
	// One plugin's app, open: the call the person's click makes, the question first if the tool may change
	// something, then the app's own UI, with any question the app raises above it. Being drawn is the click, so it is
	// only ever drawn for one. It sits above its pill, or in a phone's sheet, which has the name and close button.
	import { onDestroy, onMount } from 'svelte';
	import { Button, Spinner, cn, panelRecipe } from '@aipotluck/alpha-ds';
	import RiCloseLine from '~icons/ri/close-line';
	import { m } from '$lib/paraglide/messages.js';
	import { CHAT_API_PATH } from '$lib/chat/paths';
	import type { McpAppConfirm, McpAppOpenResponse, McpAppPayload, McpAppPillInfo } from '$lib/chat/mcpApps/payload';
	import { appRequests, withdraw, type AppAnswer, type AppQuestion } from '$lib/chat/mcpApps/appRequests';
	import type { McpAppCall } from '$lib/chat/mcpApps/pillRules';
	import { useSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
	import AgentConfirmPrompt from '../chat/AgentConfirmPrompt.svelte';
	import McpAppFrame from './McpAppFrame.svelte';
	import McpAppIcon from './McpAppIcon.svelte';
	import McpAppQuestion from './McpAppQuestion.svelte';

	interface Props {
		id: string;
		pill: McpAppPillInfo;
		name: string;
		/** The result to open on, the newest in this chat, for a tool that takes inputs. Without one it is called. */
		held?: McpAppCall;
		/** The open conversation, where a tool that may change something asks first. */
		conversationId?: string;
		/** The tallest it may be: what leaves the message box in place, or what the sheet has. */
		maxHeight: number;
		/** Drawn in a sheet, whose header has its name and close button. */
		sheet?: boolean;
		onclose: () => void;
	}
	let { id, pill, name, held, conversationId, maxHeight, sheet = false, onclose }: Props = $props();
	/** Where the figures an app may have been granted come from (mcpApps/chatData.ts). */
	const usage = useSessionFootprintStore();

	let view = $state<
		| { is: 'loading' }
		| { is: 'confirm'; card: McpAppConfirm }
		| { is: 'app'; app: McpAppPayload; call: McpAppCall }
		| { is: 'error'; text: string }
	>({ is: 'loading' });
	let frame = $state<{ teardown: () => Promise<void> }>();
	let headHeight = $state(0);
	let footHeight = $state(0);
	let askHeight = $state(0);
	// Closed before the answer came: it changes nothing.
	let gone = false;

	/** What the app is waiting for the person to decide, and who hears the answer. */
	let asked = $state<{ question: AppQuestion; answer: (said: AppAnswer) => void }>();
	// svelte-ignore state_referenced_locally
	const requests = appRequests({
		fnName: pill.fnName,
		...(conversationId ? { conversationId } : {}),
		ask: (question) => new Promise((answer) => (asked = { question, answer }))
	});
	function answerApp(said: AppAnswer) {
		const was = asked;
		asked = undefined;
		was?.answer(said);
	}
	/** Nobody will answer it now, which is a no. */
	function drop() {
		if (asked?.question.kind === 'call') void withdraw(conversationId, asked.question.card);
		answerApp(false);
	}
	$effect(() => {
		if (asked?.question.kind !== 'call') return;
		const timer = setTimeout(drop, asked.question.card.deadlineAt - Date.now());
		return () => clearTimeout(timer);
	});

	/** Counts the frames drawn, so a new one starts the app again on the data it already has. */
	let started = $state(0);
	/** The frame was moved in a way that reloaded it (a browser without `moveBefore`): starts the app again. Calls
	 *  nothing. The app that asked is gone, so its question is taken back, which is neither a yes nor a no: the one
	 *  started in its place may ask again. */
	export function restart(): void {
		if (view.is !== 'app') return;
		answerApp(null);
		requests.restart();
		started++;
	}

	const connects = $derived(
		view.is === 'app'
			? [...new Set([view.app.csp.connectDomains, view.app.csp.resourceDomains, view.app.csp.frameDomains].flatMap((d) => d ?? []))]
			: []
	);

	async function load(confirmId?: string) {
		const show = (next: typeof view) => {
			if (!gone) view = next;
		};
		view = { is: 'loading' };
		const onResult = held;
		try {
			const res = await fetch(`${CHAT_API_PATH}/mcp-apps/open`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					fnName: pill.fnName,
					...(conversationId ? { conversationId } : {}),
					...(confirmId ? { confirmId } : {}),
					...(onResult ? { held: true } : {})
				})
			});
			if (!res.ok) {
				const { reason } = (await res.json().catch(() => ({}))) as { reason?: string };
				show({
					is: 'error',
					text: reason === 'not_allowed' ? m.product_mcpAppNotAllowed() : m.product_mcpAppFailed()
				});
				return;
			}
			const body = (await res.json()) as McpAppOpenResponse;
			if (body.status === 'confirm') return show({ is: 'confirm', card: body });
			const call = body.call ?? onResult;
			show(call ? { is: 'app', app: body, call } : { is: 'error', text: m.product_mcpAppFailed() });
		} catch {
			show({ is: 'error', text: m.product_mcpAppFailed() });
		}
	}

	onMount(() => {
		void load();
		return () => (gone = true);
	});

	/** Lets the app put itself away before its frame goes. */
	export async function teardown(): Promise<void> {
		gone = true;
		stop();
		await frame?.teardown();
	}
	/** An app that is closed asks for nothing more, however it was closed. */
	function stop() {
		requests.close();
		drop();
	}
	onDestroy(stop);

	function answered(allowed: boolean) {
		if (view.is !== 'confirm') return;
		if (allowed) void load(view.card.confirmId);
		else onclose();
	}
</script>

<section
	{id}
	aria-label={name}
	class={cn(sheet ? 'flex w-full flex-col' : panelRecipe(), 'app-surface gap-0 overflow-hidden p-0')}
	style:--app-room="{maxHeight}px"
	data-mcp-app-surface
>
	<!-- Kept in the sheet too, with nothing in it, so its height is known wherever it is drawn. -->
	<div bind:offsetHeight={headHeight} class="shrink-0">
		{#if !sheet}
			<div class="flex items-center gap-2 py-2 pr-2 pl-4 text-fg-2">
				{#if !pill.house}<McpAppIcon src={pill.icon} />{/if}
				<h2 class="m-0 min-w-0 flex-1 truncate type-label">{name}</h2>
				<Button variant="ghost" size="icon-sm" aria-label={m.product_mcpAppClose({ title: name })} onclick={onclose}>
					<RiCloseLine aria-hidden="true" />
				</Button>
			</div>
		{/if}
	</div>
	<div bind:offsetHeight={askHeight} class="app-question shrink-0 overflow-y-auto" style:--head="{headHeight}px">
		{#if asked}
			{#key asked}
				<div class={['px-4 pb-3', sheet && 'pt-3']}>
					<McpAppQuestion question={asked.question} {name} {conversationId} onanswer={answerApp} />
				</div>
			{/key}
		{/if}
	</div>
	<div class="min-h-0 overflow-y-auto" data-mcp-app-body={view.is}>
		{#if view.is === 'loading'}
			<div class="grid h-16 place-items-center"><Spinner label={m.product_mcpAppLoading()} /></div>
		{:else if view.is === 'error'}
			<p class={['m-0 px-4 pb-4 type-body text-fg-2', sheet && 'pt-4']} role="alert">{view.text}</p>
		{:else if view.is === 'confirm'}
			<div class={['px-4 pb-4', sheet && 'pt-3']}>
				<AgentConfirmPrompt
					conversationId={conversationId ?? ''}
					confirmId={view.card.confirmId}
					kind="mcp"
					title={view.card.title}
					summary={view.card.summary}
					deadlineAt={view.card.deadlineAt}
					channel="mcp"
					lead={m.product_mcpAppConfirmLead()}
					onanswered={answered}
				/>
			</div>
		{:else}
			<!-- 2px: the panel's own border. -->
			{#key started}
				<McpAppFrame
					bind:this={frame}
					app={view.app}
					call={view.call}
					title={name}
					{usage}
					{requests}
					maxHeight={maxHeight - headHeight - askHeight - footHeight - 2}
					houseLook={pill.house !== undefined}
					{onclose}
				/>
			{/key}
		{/if}
	</div>
	<div bind:offsetHeight={footHeight} class="shrink-0">
		{#if !pill.house}
			<!-- Whose UI this is, always in Alpha's own frame, where the app cannot draw over it. -->
			<p class="m-0 border-t border-line-1 px-4 py-2 type-caption text-fg-3 wrap-anywhere" data-mcp-app-source>
				{m.product_mcpAppFrom({ server: pill.server })}
				{#if connects.length > 0}{m.product_mcpAppConnects({ hosts: connects.join(', ') })}{/if}
			</p>
		{/if}
	</div>
</section>

<style>
	.app-surface {
		max-height: var(--app-room);
	}
	/* A question is always whole or scrolls: the app's frame gives up its room first. */
	.app-question {
		max-height: calc(var(--app-room) - var(--head) - 2px);
	}
</style>
