<script lang="ts">
	// One thing an agent did or wants to do. The line leads with what kind of action it is, which this page
	// words; the agent's own title comes after it. Commands, paths and diffs are shown whole, with
	// characters that would otherwise be invisible written out.
	import { m } from '$lib/paraglide/messages.js';
	import { Badge } from '@aipotluck/alpha-ds';
	import { diffLines } from '$lib/chat/acp/diff';
	import { revealHidden } from '$lib/chat/acp/reveal';
	import type { AgentTool } from '$lib/chat/acp/types';
	import AgentParts from './AgentParts.svelte';

	let { tool, expanded = false }: { tool: AgentTool; expanded?: boolean } = $props();

	const KINDS: Record<string, () => string> = {
		read: m.product_agentsToolRead,
		edit: m.product_agentsToolEdit,
		delete: m.product_agentsToolDelete,
		move: m.product_agentsToolMove,
		search: m.product_agentsToolSearch,
		execute: m.product_agentsToolExecute,
		think: m.product_agentsToolThink,
		fetch: m.product_agentsToolFetch
	};
	const STATUS = {
		pending: m.product_agentsStatusPending,
		in_progress: m.product_agentsStatusRunning,
		completed: m.product_agentsStatusDone,
		failed: m.product_agentsStatusFailed
	};
	const kind = $derived((KINDS[tool.kind] ?? m.product_agentsToolOther)());
	const hasDiff = $derived(tool.details.some((d) => d.kind === 'diff'));
	// A file already named above its diff is not named again, and neither is a title that is only a path.
	const diffed = $derived(new Set(tool.details.flatMap((d) => (d.kind === 'diff' ? [d.path] : []))));
	const places = $derived(tool.locations.filter((at) => at.line || !diffed.has(at.path)));
	const named = $derived(new Set([...diffed, ...places.map((at) => at.path)]));
</script>

<details open={expanded || hasDiff} class="border border-line-2 bg-surface-2 px-3 py-2 rounded-card" data-agent-tool={tool.id} data-tool-status={tool.status}>
	<summary class="flex cursor-pointer items-center gap-2">
		<span class="type-label shrink-0 text-fg-1">{kind}</span>
		<span class="min-w-0 flex-1 truncate type-caption text-fg-2">{revealHidden(tool.title)}</span>
		<Badge tone={tool.status === 'failed' ? 'destructive' : 'outline'}>{STATUS[tool.status]()}</Badge>
	</summary>
	<div class="flex flex-col gap-2 pt-2">
		{#if tool.title && !named.has(tool.title)}<p class="m-0 type-code wrap-break-word whitespace-pre-wrap text-fg-1">{revealHidden(tool.title)}</p>{/if}
		{#each places as at, i (i)}
			<p class="m-0 type-code wrap-break-word text-fg-2">{revealHidden(at.path)}{at.line ? `:${at.line}` : ''}</p>
		{/each}
		{#each tool.details as detail, i (i)}
			{#if detail.kind === 'diff'}
				<div class="flex flex-col border border-line-1 rounded-sharp" data-agent-diff>
					<p class="m-0 border-b border-line-1 px-2 py-1 type-code wrap-break-word text-fg-1">
						{revealHidden(detail.path)}{#if detail.oldText === null}<span class="text-fg-3"> · {m.product_agentsNewFile()}</span>{/if}
					</p>
					<pre class="m-0 max-h-96 overflow-auto type-code">{#each diffLines(detail.oldText ?? '', detail.newText) as line, n (n)}<span
								class={['block px-2', line.kind === 'add' && 'text-positive-text', line.kind === 'remove' && 'text-accent-2-text', (line.kind === 'same' || line.kind === 'gap') && 'text-fg-3']}
								>{line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '} {revealHidden(line.text)}</span
							>{/each}</pre>
				</div>
			{:else if detail.kind === 'part'}
				{#if detail.part.kind === 'text'}
					<pre class="m-0 max-h-80 overflow-auto type-code wrap-break-word whitespace-pre-wrap text-fg-2">{revealHidden(detail.part.text)}</pre>
				{:else}
					<AgentParts parts={[detail.part]} />
				{/if}
			{:else}
				<p class="m-0 type-caption text-fg-3">{m.product_agentsCannotShow({ what: detail.label })}</p>
			{/if}
		{/each}
		{#if tool.input}
			<!-- Beside a diff the input mostly repeats it, so it starts closed there. It still opens to all the agent sent. -->
			<details open={!hasDiff} data-agent-tool-input>
				<summary class="cursor-pointer type-caption text-fg-3">{hasDiff ? m.product_agentsInputFull() : m.product_agentsInput()}</summary>
				<pre class="m-0 mt-2 max-h-80 overflow-auto type-code wrap-break-word whitespace-pre-wrap text-fg-2">{revealHidden(tool.input)}</pre>
			</details>
		{/if}
		{#if tool.output && !tool.details.length}
			<p class="m-0 type-caption text-fg-3">{m.product_agentsOutput()}</p>
			<pre class="m-0 max-h-80 overflow-auto type-code wrap-break-word whitespace-pre-wrap text-fg-2">{revealHidden(tool.output)}</pre>
		{/if}
	</div>
</details>
