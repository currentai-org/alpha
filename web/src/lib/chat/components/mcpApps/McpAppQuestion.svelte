<script lang="ts">
	// A question an open app raises: a call that may change something, or a link to open. Drawn by Alpha over the
	// app's own frame, in the same panel or sheet, so it is never behind either.
	import { onMount } from 'svelte';
	import { Button } from '@aipotluck/alpha-ds';
	import RiExternalLinkLine from '~icons/ri/external-link-line';
	import { m } from '$lib/paraglide/messages.js';
	import type { AppQuestion } from '$lib/chat/mcpApps/appRequests';
	import AgentConfirmPrompt from '../chat/AgentConfirmPrompt.svelte';

	interface Props {
		question: AppQuestion;
		/** The app that asks. */
		name: string;
		conversationId?: string;
		onanswer: (yes: boolean) => void;
	}
	let { question, name, conversationId, onanswer }: Props = $props();

	/** An app chooses when its question appears, so a click already on its way must not be the answer. */
	const SETTLE_MS = 500;
	let settled = $state(false);
	let el = $state<HTMLElement>();
	/** Taken back. An answer still on its way to the server then is not one to the question that came after. */
	let gone = false;
	const answer = (yes: boolean) => {
		if (!gone) onanswer(yes);
	};

	onMount(() => {
		const from = document.activeElement;
		// Someone using the app is brought to its question; someone typing a message is left where they are.
		const inApp = el?.closest('[data-mcp-app-surface]')?.contains(from) ?? false;
		const timer = setTimeout(() => {
			settled = true;
			if (inApp) requestAnimationFrame(() => el?.focus({ preventScroll: true }));
		}, SETTLE_MS);
		return () => {
			gone = true;
			clearTimeout(timer);
			if (inApp && from instanceof HTMLElement && from.isConnected) from.focus({ preventScroll: true });
		};
	});
</script>

<div
	bind:this={el}
	role="group"
	tabindex="-1"
	aria-label={question.kind === 'link' ? m.product_mcpAppLinkAsk({ title: name }) : m.product_mcpAppCallLead({ title: name })}
	aria-live="polite"
	inert={!settled}
	class="outline-none"
	data-mcp-app-question={question.kind}
>
	{#if question.kind === 'call'}
		<AgentConfirmPrompt
			conversationId={conversationId ?? ''}
			confirmId={question.card.confirmId}
			kind="mcp"
			title={question.card.title}
			summary={question.card.summary}
			deadlineAt={question.card.deadlineAt}
			channel="mcp"
			alwaysAllow
			lead={m.product_mcpAppCallLead({ title: name })}
			onanswered={answer}
		/>
	{:else}
		<div class="flex flex-col gap-2 border border-line-2 bg-surface-raised px-3 py-2 rounded-card">
			<p class="m-0 type-body text-fg-1">{m.product_mcpAppLinkAsk({ title: name })}</p>
			<p class="m-0 max-h-32 overflow-y-auto type-body break-all text-fg-2" data-mcp-app-link>{question.url}</p>
			<div class="flex flex-wrap items-center gap-1.5">
				<!-- A real link, so the browser opens it as the person's own click. The answer waits for that click to finish. -->
				<Button
					href={question.url}
					target="_blank"
					rel="noopener noreferrer"
					referrerpolicy="no-referrer"
					variant="secondary"
					size="sm"
					onclick={() => setTimeout(() => answer(true))}
				>
					<RiExternalLinkLine aria-hidden="true" />{m.product_mcpAppLinkOpen()}
				</Button>
				<Button variant="ghost" size="sm" onclick={() => answer(false)}>{m.product_mcpAppLinkCancel()}</Button>
			</div>
		</div>
	{/if}
</div>
