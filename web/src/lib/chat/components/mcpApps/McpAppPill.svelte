<script lang="ts">
	// One plugin's app behind a pill: a click calls its tool and opens its UI, a second click closes it. Knows
	// nothing about any one plugin. Phones get a bottom sheet, larger screens a popover, as everything else in
	// the header does.
	import type { Snippet } from 'svelte';
	import { Button, Popover, Sheet, Spinner, useCompact } from '@aipotluck/alpha-ds';
	import RiCloseLine from '~icons/ri/close-line';
	import RiWindow2Line from '~icons/ri/window-2-line';
	import { m } from '$lib/paraglide/messages.js';
	import { CHAT_API_PATH } from '$lib/chat/paths';
	import type { UsageSource } from '$lib/chat/mcpApps/chatData';
	import type { McpAppConfirm, McpAppOpenResponse, McpAppPayload, McpAppPillInfo } from '$lib/chat/mcpApps/payload';
	import type { McpAppCall } from '$lib/chat/mcpApps/pillRules';
	import AgentConfirmPrompt from '../chat/AgentConfirmPrompt.svelte';
	import McpAppFrame from './McpAppFrame.svelte';

	interface Props {
		pill: McpAppPillInfo;
		/** The result a tool with inputs opens on: the newest in this chat. */
		held?: McpAppCall;
		/** The open conversation, where a tool that may change something asks first. */
		conversationId?: string;
		usage: UsageSource;
		/** The phone header: a smaller pill. */
		compact?: boolean;
		/** Drawn on the closed pill in place of its icon and title. For Alpha's own apps: McpAppPills never
		 *  passes one for a plugin, whose pill says its title and nothing that changes. */
		label?: Snippet;
		/** What `label` says, read out after the title, so the name always starts with what the pill opens. */
		labelText?: string;
	}
	let { pill, held, conversationId, usage, compact = false, label, labelText }: Props = $props();

	const phone = useCompact();
	const name = $derived(label ? [pill.title, labelText].filter(Boolean).join('. ') : undefined);
	let open = $state(false);
	let view = $state<
		| { is: 'loading' }
		| { is: 'confirm'; card: McpAppConfirm }
		| { is: 'app'; app: McpAppPayload; call: McpAppCall }
		| { is: 'error'; text: string }
	>({ is: 'loading' });
	let frame = $state<{ teardown: () => Promise<void> }>();
	// Each open is its own attempt, so an answer to one the person has closed changes nothing.
	let attempt = 0;

	const connects = $derived(
		view.is === 'app'
			? [...(view.app.csp.connectDomains ?? []), ...(view.app.csp.resourceDomains ?? []), ...(view.app.csp.frameDomains ?? [])]
			: []
	);

	async function load(confirmId?: string) {
		const mine = ++attempt;
		const show = (next: typeof view) => {
			if (mine === attempt && open) view = next;
		};
		view = { is: 'loading' };
		try {
			const res = await fetch(`${CHAT_API_PATH}/mcp-apps/open`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					fnName: pill.fnName,
					...(conversationId ? { conversationId } : {}),
					...(confirmId ? { confirmId } : {})
				})
			});
			if (!res.ok) {
				const { reason } = (await res.json().catch(() => ({}))) as { reason?: string };
				show({
					is: 'error',
					text: reason === 'not_allowed' ? m.product_mcpAppNotAllowed() : m.product_mcpAppFailed()
				});
				return;
			}
			const body = (await res.json()) as McpAppOpenResponse;
			if (body.status === 'confirm') return show({ is: 'confirm', card: body });
			const call = body.call ?? held;
			show(call ? { is: 'app', app: body, call } : { is: 'error', text: m.product_mcpAppFailed() });
		} catch {
			show({ is: 'error', text: m.product_mcpAppFailed() });
		}
	}

	async function set(next: boolean) {
		if (next === open) return;
		if (next) {
			open = true;
			void load();
			return;
		}
		await frame?.teardown();
		attempt++;
		open = false;
	}

	function answered(allowed: boolean) {
		if (view.is !== 'confirm') return;
		if (allowed) void load(view.card.confirmId);
		else void set(false);
	}
</script>

{#snippet face()}
	{#if label}
		{@render label()}
	{:else}
		<RiWindow2Line aria-hidden="true" />
		<span class="max-w-32 truncate">{pill.title}</span>
	{/if}
{/snippet}

{#snippet body()}
	<div class="flex flex-col" data-mcp-app-body={view.is}>
		{#if view.is === 'loading'}
			<div class="grid h-16 place-items-center"><Spinner label={m.product_mcpAppLoading()} /></div>
		{:else if view.is === 'error'}
			<p class="m-0 px-5 pb-5 type-body text-fg-2" role="alert">{view.text}</p>
		{:else if view.is === 'confirm'}
			<div class="px-5 pb-5">
				<AgentConfirmPrompt
					conversationId={conversationId ?? ''}
					confirmId={view.card.confirmId}
					kind="mcp"
					title={view.card.title}
					summary={view.card.summary}
					deadlineAt={view.card.deadlineAt}
					channel="mcp"
					lead={m.product_mcpAppConfirmLead()}
					onanswered={answered}
				/>
			</div>
		{:else}
			<McpAppFrame
				bind:this={frame}
				app={view.app}
				call={view.call}
				title={pill.title}
				{usage}
				builtIn={pill.builtIn}
				onclose={() => void set(false)}
			/>
		{/if}
		{#if !pill.builtIn}
			<!-- Whose UI this is, always in Alpha's own frame, where the app cannot draw over it. -->
			<p class="m-0 border-t border-line-1 px-5 py-2 type-caption text-fg-3 wrap-anywhere" data-mcp-app-source>
				{m.product_mcpAppFrom({ server: pill.server })}
				{#if connects.length > 0}{m.product_mcpAppConnects({ hosts: connects.join(', ') })}{/if}
			</p>
		{/if}
	</div>
{/snippet}

{#if phone.current}
	<Button
		variant="secondary"
		size={compact ? 'xs' : 'sm'}
		shape="pill"
		casing="sentence"
		aria-label={name}
		aria-haspopup="dialog"
		aria-expanded={open}
		data-mcp-app-pill={pill.fnName}
		onclick={() => void set(!open)}
	>
		{@render face()}
	</Button>
	<Sheet.Root bind:open={() => open, (next) => void set(next)}>
		<Sheet.Portal>
			<Sheet.Backdrop />
			<Sheet.Popup data-mcp-app-surface>
				<Sheet.Header title={pill.title} />
				<div class="min-h-0 flex-1 overflow-y-auto pt-4">{@render body()}</div>
			</Sheet.Popup>
		</Sheet.Portal>
	</Sheet.Root>
{:else}
	<Popover.Root bind:open={() => open, (next) => void set(next)}>
		<Popover.Trigger
			variant="secondary"
			size={compact ? 'xs' : 'sm'}
			shape="pill"
			casing="sentence"
			aria-label={name}
			data-mcp-app-pill={pill.fnName}
		>
			{@render face()}
		</Popover.Trigger>
		<Popover.Portal>
			<Popover.Positioner side="bottom" align="end">
				<Popover.Popup size="lg" padded={false} aria-label={pill.title} data-mcp-app-surface>
					<div class="flex items-center gap-2 px-5 pt-4 pb-3">
						<span class="min-w-0 flex-1 truncate type-label text-fg-3">{pill.title}</span>
						<Popover.Close variant="ghost" size="icon-sm" aria-label={m.product_mcpAppClose({ title: pill.title })}>
							<RiCloseLine aria-hidden="true" />
						</Popover.Close>
					</div>
					{@render body()}
				</Popover.Popup>
			</Popover.Positioner>
		</Popover.Portal>
	</Popover.Root>
{/if}
