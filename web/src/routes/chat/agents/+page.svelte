<script lang="ts">
	import { untrack } from 'svelte';
	import { page } from '$app/state';
	import { replaceState } from '$app/navigation';
	import { m } from '$lib/paraglide/messages.js';
	import { Badge, Button, Tabs } from '@aipotluck/alpha-ds';
	import { brandOf } from '$lib/chat/brand';
	import { AgentClient, AgentRequestError } from '$lib/chat/acp/agentClient.svelte';
	import AgentHome from '$lib/chat/components/agents/AgentHome.svelte';
	import AgentThread from '$lib/chat/components/agents/AgentThread.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const product = $derived(brandOf(page.data).product);

	let name = $state(untrack(() => data.agents.find((a) => a.name === page.url.searchParams.get('agent'))?.name ?? data.agents[0]?.name));
	let sessionId = $state<string | null>(null);
	let problem = $state('');
	let needsSignIn = $state(false);
	const agent = $derived(data.agents.find((a) => a.name === name));
	const client = $derived(name ? new AgentClient(name) : null);
	const view = $derived(sessionId && client ? client.views[sessionId] : undefined);

	$effect(() => {
		const current = client;
		if (!current) return;
		untrack(() => current.connect());
		return () => current.disconnect();
	});

	async function attempt(run: () => Promise<unknown>): Promise<boolean> {
		problem = '';
		try {
			await run();
			return true;
		} catch (e) {
			if (e instanceof AgentRequestError && e.code === 'auth_required') needsSignIn = true;
			else problem = (e instanceof AgentRequestError && e.message) || m.product_agentsFailed();
			return false;
		}
	}

	function choose(next: string) {
		if (next === name) return;
		name = next;
		sessionId = null;
		needsSignIn = false;
		problem = '';
		replaceState(`?agent=${encodeURIComponent(next)}`, {});
	}

	async function start(share: string[]) {
		await attempt(async () => {
			sessionId = (await client?.create(share)) ?? null;
			needsSignIn = false;
		});
	}

	async function signIn(methodId: string) {
		// Most agents never report whether anyone is signed in, so a sign-in that worked is what ends the ask.
		if (await attempt(() => client?.authenticate(methodId) ?? Promise.resolve())) needsSignIn = false;
	}

	async function open(session: { id: string }) {
		if (await attempt(() => client?.open(session.id) ?? Promise.resolve())) sessionId = session.id;
	}

	function back() {
		sessionId = null;
		void attempt(() => client?.refresh() ?? Promise.resolve());
	}
</script>

<svelte:head>
	<title>{m.product_agents()} — {product}</title>
</svelte:head>

<div class="flex h-full min-h-0 flex-col" data-agents-page>
	{#if problem}<p class="m-0 border-b border-line-1 px-4 py-2 type-caption text-caution-text" role="alert">{problem}</p>{/if}
	{#if client && agent && view && client.status !== 'closed'}
		<AgentThread agent={agent.title} {client} {view} pictures={data.pictures && client.info?.can.image === true} {back} {attempt} />
	{:else}
		<div class="min-h-0 flex-1 overflow-y-auto">
			<div class="mx-auto flex w-full max-w-thread flex-col gap-6 px-4 py-8">
				<header class="flex flex-col gap-1">
					<h1 class="m-0 type-subhead text-fg-1">{m.product_agents()}</h1>
					<p class="m-0 type-caption text-fg-2">{m.product_agentsIntro({ product })}</p>
				</header>
				{#if !agent || !client}
					<p class="m-0 type-body text-fg-2">{m.product_agentsNone()}</p>
				{:else}
					<div class="flex flex-wrap items-center gap-2">
						{#if data.agents.length > 1}
							<Tabs.Root value={agent.name} onValueChange={(v: unknown) => choose(String(v))}>
								<Tabs.List>
									{#each data.agents as a (a.name)}<Tabs.Tab value={a.name}>{a.title}</Tabs.Tab>{/each}
								</Tabs.List>
							</Tabs.Root>
						{:else}
							<h2 class="m-0 type-label text-fg-1">{agent.title}</h2>
						{/if}
						{#if agent.local}<Badge>{m.product_agentsLocal()}</Badge>{/if}
					</div>
					{#if client.status === 'closed'}
						<div class="flex flex-col gap-2" role="alert">
							<p class="m-0 type-body text-fg-1">{client.reason || m.product_agentsClosed({ agent: agent.title })}</p>
							<Button variant="secondary" size="sm" class="self-start" onclick={() => client.connect()}>{m.product_agentsReconnect()}</Button>
						</div>
					{:else if client.info}
						<AgentHome agent={agent.title} {client} info={client.info} shareable={data.shareable} {needsSignIn} {signIn} {start} {open} {attempt} />
					{:else}
						<p class="m-0 type-body text-fg-2" role="status">{m.product_agentsConnecting({ agent: agent.title })}</p>
					{/if}
				{/if}
			</div>
		</div>
	{/if}
</div>
