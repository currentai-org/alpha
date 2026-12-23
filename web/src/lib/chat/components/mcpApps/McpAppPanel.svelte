<script lang="ts">
	// One plugin's app, open above its pill: the call the person's click makes, the question first if the tool
	// may change something, then the app's own UI. Being drawn is the click, so it is only ever drawn for one.
	import { onMount } from 'svelte';
	import { Button, Spinner, cn, panelRecipe } from '@aipotluck/alpha-ds';
	import RiCloseLine from '~icons/ri/close-line';
	import { m } from '$lib/paraglide/messages.js';
	import { CHAT_API_PATH } from '$lib/chat/paths';
	import type { McpAppConfirm, McpAppOpenResponse, McpAppPayload, McpAppPillInfo } from '$lib/chat/mcpApps/payload';
	import type { McpAppCall } from '$lib/chat/mcpApps/pillRules';
	import { useSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
	import AgentConfirmPrompt from '../chat/AgentConfirmPrompt.svelte';
	import McpAppFrame from './McpAppFrame.svelte';
	import McpAppIcon from './McpAppIcon.svelte';

	interface Props {
		id: string;
		pill: McpAppPillInfo;
		name: string;
		/** The result to open on, the newest in this chat, for a tool that takes inputs. Without one it is called. */
		held?: McpAppCall;
		/** The open conversation, where a tool that may change something asks first. */
		conversationId?: string;
		/** The tallest it may be and still leave the message box in place. */
		maxHeight: number;
		onclose: () => void;
	}
	let { id, pill, name, held, conversationId, maxHeight, onclose }: Props = $props();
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
	// Closed before the answer came: it changes nothing.
	let gone = false;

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
		await frame?.teardown();
	}

	function answered(allowed: boolean) {
		if (view.is !== 'confirm') return;
		if (allowed) void load(view.card.confirmId);
		else onclose();
	}
</script>

<section
	{id}
	aria-label={name}
	class={cn(panelRecipe(), 'app-surface gap-0 overflow-hidden p-0')}
	style:--app-room="{maxHeight}px"
	data-mcp-app-surface
>
	<div bind:offsetHeight={headHeight} class="flex shrink-0 items-center gap-2 py-2 pr-2 pl-4 text-fg-2">
		{#if !pill.house}<McpAppIcon src={pill.icon} />{/if}
		<h2 class="m-0 min-w-0 flex-1 truncate type-label">{name}</h2>
		<Button variant="ghost" size="icon-sm" aria-label={m.product_mcpAppClose({ title: name })} onclick={onclose}>
			<RiCloseLine aria-hidden="true" />
		</Button>
	</div>
	<div class="min-h-0 overflow-y-auto" data-mcp-app-body={view.is}>
		{#if view.is === 'loading'}
			<div class="grid h-16 place-items-center"><Spinner label={m.product_mcpAppLoading()} /></div>
		{:else if view.is === 'error'}
			<p class="m-0 px-4 pb-4 type-body text-fg-2" role="alert">{view.text}</p>
		{:else if view.is === 'confirm'}
			<div class="px-4 pb-4">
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
			<McpAppFrame
				bind:this={frame}
				app={view.app}
				call={view.call}
				title={name}
				{usage}
				maxHeight={maxHeight - headHeight - footHeight - 2}
				houseLook={pill.house !== undefined}
				{onclose}
			/>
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
</style>
