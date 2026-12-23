<script lang="ts">
	// What an agent's message or tool result holds. Everything here was written by the agent: Markdown goes
	// through the chat's own sanitizing renderer, a link never opens by itself, and only bytes that came in
	// the message are drawn.
	import { m } from '$lib/paraglide/messages.js';
	import MarkdownRenderer from '$lib/chat/components/chat/MarkdownRenderer.svelte';
	import { linkHost, revealHidden } from '$lib/chat/acp/reveal';
	import type { AgentPart } from '$lib/chat/acp/types';

	let { parts, markdown = true, streaming = false }: { parts: AgentPart[]; markdown?: boolean; streaming?: boolean } = $props();
</script>

{#each parts as part, i (i)}
	{#if part.kind === 'text'}
		{#if markdown}
			<div class="chat-answer prose max-w-none"><MarkdownRenderer content={part.text} loading={streaming} /></div>
		{:else}
			<p class="m-0 type-body wrap-break-word whitespace-pre-wrap text-fg-1">{part.text}</p>
		{/if}
	{:else if part.kind === 'image'}
		<img src={`data:${part.mimeType};base64,${part.data}`} alt="" class="max-h-96 max-w-full rounded-sharp border border-line-1" />
	{:else if part.kind === 'link'}
		{#if linkHost(part.uri)}
			<a href={part.uri} target="_blank" rel="noopener noreferrer nofollow" class="type-caption wrap-break-word text-fg-1 underline">
				{revealHidden(part.name)} ({revealHidden(part.uri)})
			</a>
		{:else}
			<span class="type-code wrap-break-word text-fg-2">{revealHidden(part.name)}: {revealHidden(part.uri)}</span>
		{/if}
	{:else if part.kind === 'file'}
		<details class="type-caption text-fg-2">
			<summary class="cursor-pointer wrap-break-word">{revealHidden(part.uri)}</summary>
			{#if part.text}<pre class="max-h-80 overflow-auto type-code whitespace-pre-wrap text-fg-2">{revealHidden(part.text)}</pre>{/if}
		</details>
	{:else}
		<p class="m-0 type-caption text-fg-3">{m.product_agentsCannotShow({ what: part.label })}</p>
	{/if}
{/each}
