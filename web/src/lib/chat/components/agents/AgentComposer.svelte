<script lang="ts">
	// The message box for an agent session: text, files the agent can take, the agent's own slash commands,
	// and Stop while it works.
	import { m } from '$lib/paraglide/messages.js';
	import { Button, Textarea } from '@aipotluck/alpha-ds';
	import RiAttachmentLine from '~icons/ri/attachment-line';
	import RiCloseLine from '~icons/ri/close-line';
	import { revealHidden } from '$lib/chat/acp/reveal';
	import { formatBytes } from '$lib/chat/components/storage/formatBytes';
	import { CHAT_ATTACHMENTS_MAX_BYTES, CHAT_ATTACHMENTS_MAX_COUNT } from '$lib/chat/constants/uploadLimits';
	import type { AgentAttachment, AgentSessionView } from '$lib/chat/acp/types';

	let {
		agent,
		view,
		pictures,
		send,
		stop
	}: {
		agent: string;
		view: AgentSessionView;
		/** The agent takes pictures and this deployment accepts them. */
		pictures: boolean;
		send: (text: string, attachments: AgentAttachment[]) => Promise<boolean>;
		stop: () => Promise<void>;
	} = $props();

	const MAX_TEXT_BYTES = 200_000;
	const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

	let text = $state('');
	let attachments = $state.raw<(AgentAttachment & { size: number })[]>([]);
	let refused = $state('');
	let sending = $state(false);
	let picker: HTMLInputElement | undefined = $state();

	const canSend = $derived(!view.running && !sending && (text.trim() !== '' || attachments.length > 0));
	// The agent's commands, once the message is a slash and part of a name.
	const matches = $derived.by(() => {
		const typed = /^\/(\S*)$/.exec(text)?.[1];
		return typed === undefined ? [] : view.commands.filter((c) => c.name.toLowerCase().startsWith(typed.toLowerCase())).slice(0, 8);
	});

	function base64(bytes: Uint8Array): string {
		let out = '';
		for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		return btoa(out);
	}

	async function read(file: File): Promise<AgentAttachment | null> {
		const mimeType = IMAGE_TYPES.find((t) => t === file.type);
		if (mimeType) {
			if (!pictures) return null;
			return { kind: 'image', name: file.name, mimeType, data: base64(new Uint8Array(await file.arrayBuffer())) };
		}
		if (file.size > MAX_TEXT_BYTES) return null;
		try {
			// Bytes that are not text are refused rather than sent as noise.
			const words = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
			return words.includes('\0') ? null : { kind: 'text', name: file.name, text: words };
		} catch {
			return null;
		}
	}

	async function attach() {
		refused = '';
		for (const file of [...(picker?.files ?? [])]) {
			const total = attachments.reduce((sum, a) => sum + a.size, file.size);
			const fits = attachments.length < CHAT_ATTACHMENTS_MAX_COUNT && total <= CHAT_ATTACHMENTS_MAX_BYTES;
			const attachment = fits ? await read(file) : null;
			if (attachment) attachments = [...attachments, { ...attachment, size: file.size }];
			else refused = m.product_agentsFileRefused({ name: file.name, count: CHAT_ATTACHMENTS_MAX_COUNT, size: formatBytes(CHAT_ATTACHMENTS_MAX_BYTES) });
		}
		if (picker) picker.value = '';
	}

	async function submit() {
		if (!canSend) return;
		sending = true;
		// Kept in the box until the message is accepted, so a refusal loses nothing.
		if (await send(text, attachments).finally(() => (sending = false))) {
			text = '';
			attachments = [];
		}
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.key !== 'Enter' || e.shiftKey || e.isComposing || matchMedia('(pointer: coarse)').matches) return;
		e.preventDefault();
		void submit();
	}
</script>

<form class="flex flex-col gap-2" onsubmit={(e) => (e.preventDefault(), void submit())}>
	{#if matches.length}
		<ul class="m-0 flex list-none flex-col border border-line-2 bg-surface-3 p-1 rounded-card" aria-label={m.product_agentsCommands({ agent })} data-agent-commands>
			{#each matches as c (c.name)}
				<li>
					<button type="button" class="flex w-full gap-2 px-2 py-1 text-left rounded-sharp hover:bg-tint-hover" onclick={() => (text = `/${c.name} `)}>
						<span class="type-code shrink-0 text-fg-1">/{revealHidden(c.name)}{c.hint ? ` ${revealHidden(c.hint)}` : ''}</span>
						<span class="min-w-0 truncate type-caption text-fg-3">{revealHidden(c.description)}</span>
					</button>
				</li>
			{/each}
		</ul>
	{/if}
	{#if attachments.length}
		<ul class="m-0 flex list-none flex-wrap gap-2 p-0">
			{#each attachments as a, i (i)}
				<li class="flex items-center gap-1 border border-line-2 px-2 type-caption text-fg-2 rounded-sharp">
					{a.name}
					<Button variant="ghost" size="icon-xs" aria-label={m.product_agentsRemoveFile({ name: a.name })} onclick={() => (attachments = attachments.filter((_, n) => n !== i))}>
						<RiCloseLine />
					</Button>
				</li>
			{/each}
		</ul>
	{/if}
	{#if refused}<p class="m-0 type-caption text-caution-text" role="alert">{refused}</p>{/if}
	<Textarea bind:value={text} {onkeydown} minRows={2} maxRows={10} placeholder={m.product_agentsMessage({ agent })} aria-label={m.product_agentsMessage({ agent })} />
	<div class="flex items-center justify-between gap-2">
		<input bind:this={picker} type="file" multiple hidden onchange={attach} data-agent-files />
		<Button variant="ghost" size="icon-sm" aria-label={m.product_agentsAttach()} onclick={() => picker?.click()}><RiAttachmentLine /></Button>
		{#if view.running}
			<Button variant="secondary" size="sm" disabled={view.stopping} onclick={stop}>
				{view.stopping ? m.product_agentsStopping() : m.product_agentsStop()}
			</Button>
		{:else}
			<Button type="submit" variant="primary" size="sm" disabled={!canSend}>{m.product_agentsSend()}</Button>
		{/if}
	</div>
</form>
