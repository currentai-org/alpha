<script lang="ts">
	// One agent before a session is open: who it says it is, signing in to it, and the person's sessions.
	import { m } from '$lib/paraglide/messages.js';
	import { Button, Input } from '@aipotluck/alpha-ds';
	import { revealHidden } from '$lib/chat/acp/reveal';
	import type { AgentClient } from '$lib/chat/acp/agentClient.svelte';
	import type { AgentInfo, AgentSessionSummary } from '$lib/chat/acp/types';
	import InputCard from './InputCard.svelte';

	let {
		agent,
		client,
		info,
		shareable,
		needsSignIn,
		signIn,
		start,
		open,
		attempt
	}: {
		agent: string;
		client: AgentClient;
		info: AgentInfo;
		/** Names of the person's own connectors that can be handed to an agent. */
		shareable: string[];
		needsSignIn: boolean;
		signIn: (methodId: string) => Promise<void>;
		start: (share: string[]) => Promise<void>;
		open: (session: AgentSessionSummary) => Promise<void>;
		attempt: (run: () => Promise<unknown>) => Promise<boolean>;
	} = $props();

	let share = $state<string[]>([]);
	let busy = $state(false);
	let renaming = $state<string | null>(null);
	let deleting = $state<string | null>(null);
	let title = $state('');
	let kept = $state(false);

	const signInFirst = $derived(needsSignIn || info.signedIn === false);

	async function during(run: () => Promise<unknown>) {
		busy = true;
		await run().finally(() => (busy = false));
	}
	const rename = (id: string) =>
		during(async () => {
			if (await attempt(() => client.rename(id, title))) renaming = null;
			await attempt(() => client.refresh());
		});
	const remove = (id: string) =>
		during(async () => {
			kept = false;
			await attempt(async () => void (kept = !(await client.remove(id)).agentDeleted));
			deleting = null;
			await attempt(() => client.refresh());
		});
</script>

<div class="flex flex-col gap-6" data-agent-home>
	<div class="flex flex-col gap-1 type-caption text-fg-3">
		{#if info.reportedName}
			<p class="m-0">{m.product_agentsReports({ name: revealHidden([info.reportedName, info.reportedVersion].filter(Boolean).join(' ')) })}</p>
		{/if}
		{#each info.accounts as account (account)}<p class="m-0">{m.product_agentsSignedInAs({ agent, account: revealHidden(account) })}</p>{/each}
	</div>

	{#each client.inputs as ask (ask.id)}
		<InputCard {agent} {ask} answer={async (a) => void (await attempt(() => client.answer(null, ask.id, a)))} />
	{/each}

	{#if signInFirst}
		<section class="flex flex-col gap-2" data-agent-sign-in>
			<p class="m-0 type-body text-fg-1">
				{#if !info.managesSignIn}{m.product_agentsAskAdmin({ agent })}
				{:else}{info.authMethods.length ? m.product_agentsSignIn({ agent }) : m.product_agentsNoSignIn({ agent })}{/if}
			</p>
			{#each info.authMethods as method (method.id)}
				<div class="flex flex-col gap-1">
					<Button variant="secondary" size="sm" class="self-start" disabled={busy} onclick={() => during(() => signIn(method.id))}>
						{m.product_agentsSignInWith({ method: revealHidden(method.name) })}
					</Button>
					{#if method.description}<span class="type-caption text-fg-3">{revealHidden(method.description)}</span>{/if}
				</div>
			{/each}
		</section>
	{/if}

	<section class="flex flex-col gap-3">
		{#if shareable.length && info.can.mcpHttp}
			<fieldset class="m-0 flex flex-col gap-2 border-0 p-0" data-agent-share>
				<legend class="p-0 type-label text-fg-1">{m.product_agentsShare()}</legend>
				<p class="m-0 type-caption text-fg-3">{m.product_agentsShareHelp({ agent })}</p>
				{#each shareable as name (name)}
					<label class="flex items-center gap-2 type-body text-fg-1"><input type="checkbox" value={name} bind:group={share} />{name}</label>
				{/each}
			</fieldset>
		{/if}
		<Button variant="primary" size="md" class="self-start" disabled={busy} onclick={() => during(() => start(share))}>{m.product_agentsNew()}</Button>
	</section>

	<section class="flex flex-col gap-2" aria-labelledby="agent-sessions">
		<h2 id="agent-sessions" class="m-0 type-label text-fg-1">{m.product_agentsSessions()}</h2>
		{#if kept}<p class="m-0 type-caption text-fg-2" role="status">{m.product_agentsKeepsCopy({ agent })}</p>{/if}
		{#if !client.sessions.length}
			<p class="m-0 type-caption text-fg-3">{m.product_agentsNoSessions({ agent })}</p>
		{:else}
			{#if client.sessions.some((s) => !s.canOpen)}<p class="m-0 type-caption text-fg-3">{m.product_agentsCannotOpen({ agent })}</p>{/if}
			<ul class="m-0 flex list-none flex-col divide-y divide-line-surface border border-line-2 p-0 px-3 rounded-card">
				{#each client.sessions as session (session.id)}
					<li class="flex flex-wrap items-center gap-2 py-2" data-agent-session>
						{#if renaming === session.id}
							<form class="flex flex-1 gap-2" onsubmit={(e) => (e.preventDefault(), void rename(session.id))}>
								<Input size="sm" bind:value={title} maxlength={200} required aria-label={m.product_agentsRename()} />
								<Button type="submit" variant="secondary" size="sm" disabled={busy}>{m.product_agentsSave()}</Button>
								<Button variant="ghost" size="sm" onclick={() => (renaming = null)}>{m.product_agentsCancel()}</Button>
							</form>
						{:else if deleting === session.id}
							<span class="flex-1 type-body text-fg-1">{m.product_agentsDeleteAsk()}</span>
							<Button variant="destructive" size="sm" disabled={busy} onclick={() => remove(session.id)}>{m.product_agentsDelete()}</Button>
							<Button variant="ghost" size="sm" onclick={() => (deleting = null)}>{m.product_agentsCancel()}</Button>
						{:else}
							<span class="flex min-w-0 flex-1 flex-col">
								<span class="truncate type-body text-fg-1">{revealHidden(session.title ?? m.product_agentsUntitled())}</span>
								<span class="type-caption text-fg-3">{new Date(session.updatedAt).toLocaleString()}</span>
							</span>
							<Button variant="secondary" size="sm" disabled={busy || !session.canOpen} onclick={() => during(() => open(session))}>{m.product_agentsOpen()}</Button>
							{#if info.can.rename}
								<Button variant="ghost" size="sm" disabled={busy} onclick={() => ((renaming = session.id), (title = session.title ?? ''))}>{m.product_agentsRename()}</Button>
							{/if}
							<Button variant="ghost" size="sm" disabled={busy} onclick={() => (deleting = session.id)}>{m.product_agentsDelete()}</Button>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</section>

	{#if info.can.signOut && info.signedIn}
		<Button variant="ghost" size="sm" class="self-start" disabled={busy} onclick={() => during(() => attempt(() => client.signOut()))}>{m.product_agentsSignOut({ agent })}</Button>
	{/if}
</div>
