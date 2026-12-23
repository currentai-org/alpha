<script lang="ts">
	// A question from the agent: a short form, or a link it wants opened for something that must not pass
	// through this page, such as a sign-in. The whole address shows before anything opens.
	import { m } from '$lib/paraglide/messages.js';
	import { Button, Input } from '@aipotluck/alpha-ds';
	import { linkHost, revealHidden } from '$lib/chat/acp/reveal';
	import type { ElicitationField, ElicitationValue } from '$lib/chat/types/McpElicitation';
	import type { InputAnswer, InputAsk } from '$lib/chat/acp/types';

	let { agent, ask, answer }: { agent: string; ask: InputAsk; answer: (a: InputAnswer) => Promise<void> } = $props();
	let sending = $state(false);
	let form: HTMLFormElement | undefined = $state();
	const host = $derived(ask.mode === 'url' ? linkHost(ask.url) : null);

	const HTML_TYPE: Record<string, string> = { email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' };

	function valueOf(field: ElicitationField, data: FormData): ElicitationValue | undefined {
		if (field.kind === 'boolean') return data.has(field.name);
		if (field.kind === 'select' && field.multiple) return data.getAll(field.name).map(String);
		const raw = String(data.get(field.name) ?? '');
		if (raw === '') return undefined;
		if (field.kind === 'number') return Number(raw);
		if (field.kind === 'string' && field.format === 'date-time') return new Date(raw).toISOString();
		return raw;
	}

	async function send(a: InputAnswer) {
		sending = true;
		await answer(a).finally(() => (sending = false));
	}

	function submit(e: SubmitEvent) {
		e.preventDefault();
		if (ask.mode !== 'form' || !form) return;
		const data = new FormData(form);
		const content: Record<string, ElicitationValue> = {};
		for (const field of ask.fields) {
			const value = valueOf(field, data);
			if (value !== undefined) content[field.name] = value;
		}
		void send({ action: 'accept', content });
	}

	function openLink() {
		if (ask.mode !== 'url') return;
		window.open(ask.url, '_blank', 'noopener,noreferrer');
		void send({ action: 'accept' });
	}
</script>

{#snippet label(field: ElicitationField)}
	<span class="type-label text-fg-1">{revealHidden(field.title ?? field.name)}{field.required ? ' *' : ''}</span>
	{#if field.description}<span class="type-caption text-fg-3">{revealHidden(field.description)}</span>{/if}
{/snippet}

<section class="flex flex-col gap-3 border border-line-3 bg-surface-2 p-3 rounded-card" data-agent-question>
	{#if ask.mode === 'url'}
		<h3 class="m-0 type-label text-fg-1">{m.product_agentsLinkAsk({ agent, host: host?.host ?? '' })}</h3>
		<p class="m-0 type-body wrap-break-word text-fg-2">{revealHidden(ask.message)}</p>
		<p class="m-0 type-code wrap-break-word text-fg-1">{revealHidden(ask.url)}</p>
		{#if host?.lookalike}<p class="m-0 type-caption text-caution-text">{m.product_agentsLinkLookalike()}</p>{/if}
		<div class="flex flex-wrap gap-2">
			<Button variant="secondary" size="sm" disabled={sending || !host} onclick={openLink}>{m.product_agentsLinkOpen()}</Button>
			<Button variant="secondary" size="sm" disabled={sending} onclick={() => send({ action: 'decline' })}>{m.product_agentsQuestionDecline()}</Button>
			<Button variant="ghost" size="sm" disabled={sending} onclick={() => send({ action: 'cancel' })}>{m.product_agentsCancel()}</Button>
		</div>
	{:else}
		<h3 class="m-0 type-label text-fg-1">{m.product_agentsQuestion({ agent })}</h3>
		<p class="m-0 type-body wrap-break-word text-fg-2">{revealHidden(ask.message)}</p>
		<form bind:this={form} onsubmit={submit} class="flex flex-col gap-3">
			{#each ask.fields as field (field.name)}
				{#if field.kind === 'boolean'}
					<label class="flex items-start gap-2">
						<input type="checkbox" name={field.name} checked={field.default ?? false} class="mt-1" />
						<span class="flex flex-col">{@render label(field)}</span>
					</label>
				{:else if field.kind === 'select' && field.multiple}
					<fieldset class="m-0 flex flex-col gap-1 border-0 p-0">
						<legend class="flex flex-col p-0">{@render label(field)}</legend>
						{#each field.options as o (o.value)}
							<label class="flex items-center gap-2 type-body text-fg-1">
								<input type="checkbox" name={field.name} value={o.value} checked={field.default?.includes(o.value) ?? false} />
								{revealHidden(o.label)}
							</label>
						{/each}
					</fieldset>
				{:else if field.kind === 'select'}
					<label class="flex flex-col gap-1">
						{@render label(field)}
						<select name={field.name} required={field.required} class="h-control-md border border-line-2 bg-surface-2 px-2 type-body text-fg-1 rounded-sharp">
							{#if !field.required || !field.default}<option value=""></option>{/if}
							{#each field.options as o (o.value)}
								<option value={o.value} selected={field.default === o.value}>{revealHidden(o.label)}</option>
							{/each}
						</select>
					</label>
				{:else if field.kind === 'number'}
					<label class="flex flex-col gap-1">
						{@render label(field)}
						<Input type="number" name={field.name} required={field.required} min={field.minimum} max={field.maximum} step={field.integer ? 1 : 'any'} value={field.default ?? ''} />
					</label>
				{:else}
					<label class="flex flex-col gap-1">
						{@render label(field)}
						<Input
							type={HTML_TYPE[field.format ?? ''] ?? 'text'}
							name={field.name}
							required={field.required}
							minlength={field.minLength}
							maxlength={field.maxLength}
							autocomplete="off"
							value={field.format === 'date-time' ? '' : (field.default ?? '')}
						/>
					</label>
				{/if}
			{/each}
			<p class="m-0 type-caption text-fg-3">{m.product_agentsQuestionSecret()}</p>
			<div class="flex flex-wrap gap-2">
				<Button type="submit" variant="secondary" size="sm" disabled={sending}>{m.product_agentsQuestionSubmit()}</Button>
				<Button variant="secondary" size="sm" disabled={sending} onclick={() => send({ action: 'decline' })}>{m.product_agentsQuestionDecline()}</Button>
				<Button variant="ghost" size="sm" disabled={sending} onclick={() => send({ action: 'cancel' })}>{m.product_agentsCancel()}</Button>
			</div>
		</form>
	{/if}
</section>
