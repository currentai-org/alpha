<script lang="ts">
	// The header's app pills: one per plugin app the person chose to show, where this chat has something for it
	// to open. Alpha's own meter is drawn from the first paint; plugins' join once their servers have answered.
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { m } from '$lib/paraglide/messages.js';
	import { CHAT_API_PATH } from '$lib/chat/paths';
	import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';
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
	import SessionFootprintFigures from '../SessionFootprintFigures.svelte';
	import McpAppPill from './McpAppPill.svelte';

	interface Props {
		messages: Pick<Message, 'mcpCalls'>[];
		/** Alpha's own meter shows here as an app, in place of the header's. */
		meter: boolean;
		/** Someone else's chat: only Alpha's own app, since nothing here is this person's to act on. */
		shared?: boolean;
		compact?: boolean;
	}
	let { messages, meter, shared = false, compact = false }: Props = $props();

	const usage = useSessionFootprintStore();
	const conversationId = $derived(
		page.route.id?.includes('/conversation/[id]') && !shared ? page.params.id : undefined
	);

	const meterPill: McpAppPillInfo = {
		fnName: METER_FN_NAME,
		server: METER_SERVER_NAME,
		tool: METER_TOOL,
		title: m.product_mcpAppMeterTitle(),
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
		[...plugins, ...(meter ? [meterPill] : [])].flatMap((pill) => {
			const held = pill.needsInput ? latestAppCall(messages, pill) : undefined;
			const action = pillAction(pill, {
				chosen: true,
				policy: pill.policy,
				hasResult: held !== undefined,
				hasConversation: conversationId !== undefined
			});
			return action ? [{ pill, held }] : [];
		})
	);
</script>

{#snippet figures()}<SessionFootprintFigures />{/snippet}

{#if shown.length > 0}
	<!-- Several pills on a narrow screen scroll sideways inside their own row, never under the title. One alone is
	     not held to that width, so the meter's brief note after a reply is not cut off. -->
	<div
		class={[
			'flex items-center gap-1.5 md:flex-wrap',
			shown.length > 1 && 'max-w-52 overflow-x-auto md:max-w-none md:overflow-visible'
		]}
		role="group"
		aria-label={m.product_mcpAppsLabel()}
		data-mcp-app-pills
	>
		{#each shown as { pill, held } (pill.fnName)}
			<!-- Live figures belong to the one pill made here, by identity: nothing a server lists can be it. -->
			{@const own = pill === meterPill}
			<McpAppPill
				{pill}
				{held}
				{conversationId}
				{usage}
				{compact}
				label={own ? figures : undefined}
				labelText={own ? m.chat_footprintTrigger(footprintShort(usage)) : undefined}
			/>
		{/each}
	</div>
{/if}
