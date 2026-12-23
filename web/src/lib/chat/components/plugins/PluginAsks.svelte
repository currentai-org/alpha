<!--
  @component
  What a plugin would be allowed to do, in words. The same list on its page and in the review before an
  install, so what a person agrees to is what they read.
-->
<script lang="ts">
	import type { PluginView } from '$lib/chat/server/plugins/view';
	import RiChatQuoteLine from '~icons/ri/chat-quote-line';
	import RiGlobalLine from '~icons/ri/global-line';
	import RiUserLine from '~icons/ri/user-line';

	let { adds }: { adds: NonNullable<PluginView['adds']> } = $props();
	const ICON = { instructions: RiChatQuoteLine, network: RiGlobalLine, account: RiUserLine };
</script>

<ul class="flex flex-col gap-3" data-testid="plugin-permissions">
	{#each adds.permissions as p, i (i)}
		{@const Glyph = ICON[p.id]}
		<li class="flex gap-3" data-permission={p.id}>
			<Glyph aria-hidden="true" class="mt-0.5 size-4 shrink-0 text-fg-1" />
			<span class="flex min-w-0 flex-col gap-0.5">
				<span class="type-body break-words text-fg-1">
					{#if p.id === 'network'}Connect to {p.hosts.join(', ')}{:else if p.id === 'account'}Use an account you sign in to{:else}Give the model instructions{/if}
				</span>
				<span class="type-caption text-fg-2">{p.reason}</span>
			</span>
		</li>
	{/each}
</ul>
{#if adds.services.length}
	<p class="type-caption text-fg-2">
		Chat sends the service what its tools need, and what comes back goes to the model answering you. A tool that can
		change something asks you before it runs.
	</p>
{/if}
{#if adds.skills.length}
	<p class="type-caption text-fg-2">
		A skill runs when you start a message with its name. The model may also pick it when you ask for what it does.
	</p>
{/if}
