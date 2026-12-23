<script lang="ts">
	// The agent has stopped and is asking. As in AgentConfirmPrompt, no answer carries the accent: a security
	// decision should not lean one way. The choices and their wording are the agent's own.
	import { tick } from 'svelte';
	import { m } from '$lib/paraglide/messages.js';
	import { Button } from '@aipotluck/alpha-ds';
	import RiCheckLine from '~icons/ri/check-line';
	import RiCloseLine from '~icons/ri/close-line';
	import { revealIfFollowing } from '$lib/chat/actions/snapScrollToBottom';
	import { revealHidden } from '$lib/chat/acp/reveal';
	import { pendingConfirm } from '$lib/chat/stores/pendingConfirm.svelte';
	import type { AgentTool, PermissionAsk } from '$lib/chat/acp/types';
	import AgentToolCall from './AgentToolCall.svelte';

	let { agent, ask, tool, choose }: { agent: string; ask: PermissionAsk; tool?: AgentTool; choose: (optionId: string) => Promise<void> } = $props();
	let sending = $state(false);
	let card: HTMLElement | undefined = $state();

	$effect(() => {
		const { id } = ask;
		pendingConfirm.open(id);
		void tick().then(() => card && revealIfFollowing(card));
		return () => pendingConfirm.resolve(id);
	});

	async function pick(optionId: string) {
		sending = true;
		await choose(optionId).finally(() => (sending = false));
	}
</script>

<section bind:this={card} class="flex flex-col gap-2 border border-line-3 bg-surface-2 p-3 rounded-card" aria-label={m.product_agentsAsk({ agent })} data-agent-permission>
	<h3 class="m-0 type-label text-fg-1">{m.product_agentsAsk({ agent })}</h3>
	{#if tool}<AgentToolCall {tool} expanded />{/if}
	<div class="flex flex-wrap gap-2">
		{#each ask.options as option (option.id)}
			<Button variant="secondary" size="sm" disabled={sending} onclick={() => pick(option.id)} data-permission-kind={option.kind}>
				{#if option.kind.startsWith('allow')}<RiCheckLine />{:else if option.kind.startsWith('reject')}<RiCloseLine />{/if}
				{revealHidden(option.name)}
			</Button>
		{/each}
	</div>
	<p class="m-0 type-caption text-fg-3">{m.product_agentsAskNote()}</p>
</section>
