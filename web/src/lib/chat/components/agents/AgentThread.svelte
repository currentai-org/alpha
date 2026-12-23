<script lang="ts">
	// One session with an agent: what was said and done, what it is asking, its settings, and the composer.
	import { m } from '$lib/paraglide/messages.js';
	import { Button, Select, Switch } from '@aipotluck/alpha-ds';
	import RiArrowLeftLine from '~icons/ri/arrow-left-line';
	import { snapScrollToBottom } from '$lib/chat/actions/snapScrollToBottom';
	import { revealHidden } from '$lib/chat/acp/reveal';
	import type { AgentClient } from '$lib/chat/acp/agentClient.svelte';
	import type { AgentAttachment, AgentSessionView } from '$lib/chat/acp/types';
	import AgentComposer from './AgentComposer.svelte';
	import AgentParts from './AgentParts.svelte';
	import AgentToolCall from './AgentToolCall.svelte';
	import InputCard from './InputCard.svelte';
	import PermissionCard from './PermissionCard.svelte';

	let {
		agent,
		client,
		view,
		pictures,
		back,
		attempt
	}: {
		agent: string;
		client: AgentClient;
		view: AgentSessionView;
		pictures: boolean;
		back: () => void;
		/** Runs a request, shows what went wrong, and says whether it worked. */
		attempt: (run: () => Promise<unknown>) => Promise<boolean>;
	} = $props();

	const STOPS: Record<string, () => string> = {
		cancelled: m.product_agentsStopCancelled,
		max_tokens: m.product_agentsStopLimit,
		max_turn_requests: m.product_agentsStopLimit,
		refusal: m.product_agentsStopRefusal,
		error: m.product_agentsStopError
	};
	const asking = $derived(view.permissions.length + view.inputs.length > 0);
	const asked = $derived(new Set(view.permissions.map((p) => p.toolId)));
	const percent = $derived(view.usage && view.usage.size > 0 && view.usage.used > 0 ? Math.min(100, Math.round((view.usage.used / view.usage.size) * 100)) : null);
	const toolOf = (id: string) => view.entries.flatMap((e) => (e.type === 'tool' && e.tool.id === id ? [e.tool] : [])).at(-1);
	let scroller: HTMLElement | undefined = $state();
	// Counts messages sent, so sending one brings a scrolled-up thread back to its end.
	let sent = $state(0);
	const send = (text: string, files: AgentAttachment[]) => attempt(() => client.prompt(view.id, text, files).then(() => sent++));
	const showQuestion = () => scroller?.querySelector('[data-agent-permission], [data-agent-question]')?.scrollIntoView({ block: 'nearest' });
	// Until the agent names the session, it goes by the first thing the person wrote.
	const title = $derived.by(() => {
		const first = view.dropped ? undefined : view.entries.find((e) => e.type === 'message' && e.role === 'user');
		const said = first?.type === 'message' ? first.parts.find((p) => p.kind === 'text')?.text.trim().split('\n')[0].slice(0, 80) : '';
		return view.title || said || m.product_agentsUntitled();
	});
	const cost = $derived(view.usage?.cost && view.usage.cost.amount > 0 ? `${view.usage.cost.amount.toFixed(2)} ${view.usage.cost.currency}` : '');
	const MARK = { pending: '○', in_progress: '◐', completed: '●' };
</script>

<div class="flex min-h-0 flex-1 flex-col">
	<header class="flex items-center gap-2 border-b border-line-1 px-4 py-2">
		<Button variant="ghost" size="icon-sm" aria-label={m.product_agentsBack()} onclick={back}><RiArrowLeftLine /></Button>
		<h1 class="m-0 min-w-0 flex-1 truncate type-label text-fg-1">{revealHidden(title)}</h1>
		{#if percent !== null}
			<span class="type-caption text-fg-3" data-agent-usage>
				{[m.product_agentsUsage({ percent }), cost].filter(Boolean).join(' · ')}
			</span>
		{/if}
	</header>

	<div class="min-h-0 flex-1 overflow-y-auto px-4 py-4" bind:this={scroller} use:snapScrollToBottom={{ forceReattach: sent }}>
		<div class="mx-auto flex w-full max-w-thread flex-col gap-3" data-agent-thread>
			{#if view.dropped}<p class="m-0 type-caption text-fg-3">{m.product_agentsEarlier({ count: view.dropped })}</p>{/if}
			{#each view.entries as entry, i (view.dropped + i)}
				{#if entry.type === 'message' && entry.role === 'user'}
					<div class="ml-auto flex max-w-4/5 flex-col gap-2 border border-line-1 bg-surface-2 px-3 py-2 rounded-card" data-agent-entry="user">
						<AgentParts parts={entry.parts} markdown={false} />
					</div>
				{:else if entry.type === 'message' && entry.role === 'agent'}
					<div class="flex flex-col gap-2" data-agent-entry="agent">
						<AgentParts parts={entry.parts} streaming={view.running && i === view.entries.length - 1} />
					</div>
				{:else if entry.type === 'message'}
					<details class="type-caption text-fg-3" data-agent-entry="thought">
						<summary class="cursor-pointer">{m.product_agentsThinking()}</summary>
						<AgentParts parts={entry.parts} markdown={false} />
					</details>
				{:else if entry.type === 'tool'}
					<!-- While the agent asks about a call, the question below shows it. -->
					{#if !asked.has(entry.tool.id)}<AgentToolCall tool={entry.tool} />{/if}
				{:else if entry.type === 'notice'}
					<div class="border-l-2 border-line-2 pl-3" role={entry.severity === 'info' ? 'status' : 'alert'} data-agent-notice={entry.severity}>
						<p class={['m-0 type-label', entry.severity === 'info' ? 'text-fg-2' : 'text-caution-text']}>{revealHidden(entry.title)}</p>
						{#if entry.description}<p class="m-0 type-caption whitespace-pre-wrap text-fg-3">{revealHidden(entry.description)}</p>{/if}
					</div>
				{:else if STOPS[entry.reason]}
					<p class="m-0 type-caption text-fg-3" data-agent-stop={entry.reason}>{STOPS[entry.reason]()}</p>
				{/if}
			{/each}

			{#each view.plans as plan (plan.id)}
				<section class="flex flex-col gap-1 border border-line-2 px-3 py-2 rounded-card" aria-label={m.product_agentsPlan()} data-agent-plan>
					<h2 class="m-0 type-label text-fg-1">{m.product_agentsPlan()}</h2>
					{#if plan.markdown}
						<AgentParts parts={[{ kind: 'text', text: plan.markdown }]} />
					{:else}
						<ul class="m-0 flex list-none flex-col gap-1 p-0">
							{#each plan.items as item, i (i)}
								<li class={['flex gap-2 type-caption', item.status === 'completed' ? 'text-fg-3' : 'text-fg-1']}>
									<span aria-hidden="true">{MARK[item.status]}</span>{revealHidden(item.text)}
								</li>
							{/each}
						</ul>
					{/if}
				</section>
			{/each}
			{#each view.permissions as ask (ask.id)}
				<PermissionCard {agent} {ask} tool={toolOf(ask.toolId)} choose={async (id) => void (await attempt(() => client.permit(view.id, ask.id, id)))} />
			{/each}
			{#each view.inputs as ask (ask.id)}
				<InputCard {agent} {ask} answer={async (a) => void (await attempt(() => client.answer(view.id, ask.id, a)))} />
			{/each}
		</div>
	</div>

	<div class="mx-auto flex w-full max-w-thread flex-col gap-2 px-4 pb-4">
		<!-- Outside the scroll, so a question is never out of sight and out of mind. -->
		{#if view.running}
			<div class="flex min-h-8 items-center gap-2 type-caption text-fg-3">
				<p class="m-0" role="status">{asking ? m.product_agentsWaiting({ agent }) : m.product_agentsWorking({ agent })}</p>
				{#if asking}<Button variant="link" size="sm" onclick={showQuestion}>{m.product_agentsShowQuestion()}</Button>{/if}
			</div>
		{/if}
		{#if view.options.length}
			<div class="flex flex-wrap items-center gap-2" data-agent-options>
				{#each view.options as option (option.id)}
					{#if option.kind === 'boolean'}
						<label class="flex items-center gap-2 type-caption text-fg-2" title={option.description}>
							{revealHidden(option.name)}
							<Switch.Root checked={option.value} onCheckedChange={(on: boolean) => void attempt(() => client.setOption(view.id, option.id, on))}><Switch.Thumb /></Switch.Root>
						</label>
					{:else}
						{@const items = option.choices.map((c) => ({ value: c.value, label: revealHidden(c.group ? `${c.group}: ${c.name}` : c.name) }))}
						<div class="flex items-center gap-1 type-caption text-fg-3" title={option.description}>
							<span class="whitespace-nowrap">{revealHidden(option.name)}</span>
							<Select.Root value={option.value} {items} onValueChange={(v: unknown) => void attempt(() => client.setOption(view.id, option.id, String(v)))}>
								<Select.Trigger size="sm" aria-label={revealHidden(option.name)}><Select.Value /><Select.Icon /></Select.Trigger>
								<Select.Portal>
									<Select.Positioner>
										<Select.Popup>
											{#each items as c (c.value)}<Select.Item value={c.value} label={c.label}>{c.label}</Select.Item>{/each}
										</Select.Popup>
									</Select.Positioner>
								</Select.Portal>
							</Select.Root>
						</div>
					{/if}
				{/each}
			</div>
		{/if}
		<AgentComposer {agent} {view} {pictures} {send} stop={async () => void (await attempt(() => client.cancel(view.id)))} />
	</div>
</div>
