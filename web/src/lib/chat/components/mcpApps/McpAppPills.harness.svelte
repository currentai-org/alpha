<!-- Test harness: a chat column of a fixed size, with a thread, the app pills and a message box, laid out as
     ChatWindow lays them out. The pills read the session's figures from the store the chat shell provides. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';
	import type { Message } from '$lib/chat/types/Message';
	import { createSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
	import McpAppPills from './McpAppPills.svelte';

	interface Props {
		onstore?: (s: ReturnType<typeof createSessionFootprintStore>) => void;
		known?: McpAppPillInfo[];
		messages?: Pick<Message, 'mcpCalls'>[];
		panel?: string | null;
		width?: number;
		/** The message box's height, as it grows with the text or an attachment. */
		box?: number;
		floating?: boolean;
		/** The height of the one answer in the thread. */
		answer?: number;
	}
	let { onstore, known = [], messages = [], panel = $bindable(null), width = 640, box = 80, floating = false, answer = 0 }: Props = $props();
	const store = createSessionFootprintStore();
	untrack(() => onstore?.(store));
	let thread = $state<HTMLElement>();
</script>

{#snippet composer()}
	<div data-testid="composer">
		<McpAppPills {messages} {known} bind:panel {thread} {floating} />
		<textarea aria-label="Message" style:--box="{box}px"></textarea>
	</div>
{/snippet}

<div class="column" style:--width="{width}px" data-testid="column">
	<div bind:this={thread} class="thread" data-testid="thread">
		{#if answer}<div class="answer" style:--answer="{answer}px" data-message-id="a1">An answer</div>{/if}
		{#if floating}<div class="landing">{@render composer()}</div>{/if}
	</div>
	{#if !floating}{@render composer()}{/if}
</div>
<output data-testid="panel">{panel ?? 'none'}</output>
<button type="button" onclick={() => (panel = 'xray')}>Another panel</button>

<style>
	.column {
		display: flex;
		flex-direction: column;
		width: var(--width);
		height: 600px;
	}
	.thread {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
	}
	.answer {
		height: var(--answer);
	}
	.landing {
		padding-top: 350px;
	}
	textarea {
		display: block;
		width: 100%;
		height: var(--box);
	}
</style>
