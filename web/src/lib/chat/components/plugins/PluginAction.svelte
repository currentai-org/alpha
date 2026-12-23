<!--
  @component
  The one button a plugin has, wherever it is shown. It says what comes next: Get, Installing, Sign in,
  Add token, Use, or Installed when there is nothing left to do.
-->
<script lang="ts">
	import { Button, Spinner, type ButtonSize } from '@aipotluck/alpha-ds';
	import { base } from '$lib/chat/paths';
	import type { PluginListing } from '$lib/chat/plugins/listing';
	import { getInstaller } from './installer.svelte';

	let {
		plugin,
		size = 'sm',
		prominent = false,
		onpage = false
	}: {
		plugin: Pick<PluginListing, 'id' | 'displayName'>;
		size?: ButtonSize;
		/** The screen's one main action, rather than one of a list of them. */
		prominent?: boolean;
		/** On the plugin's own page, where the parts that need finishing are already in view. */
		onpage?: boolean;
	} = $props();

	const installer = getInstaller();
	const next = $derived(installer.installed(plugin.id)?.next);
	const variant = $derived(prominent ? 'primary' : 'secondary');
	const page = $derived(`${base}/settings/plugins/${encodeURIComponent(plugin.id)}`);
</script>

<span class="inline-flex" data-plugin-action={installer.installing === plugin.id ? 'installing' : (next?.kind ?? 'get')}>
	{#if installer.installing === plugin.id}
		<Button {variant} {size} disabled><Spinner size="sm" label="" />Installing</Button>
	{:else if !next}
		<Button
			{variant}
			{size}
			aria-label="Get {plugin.displayName}"
			aria-busy={installer.opening === plugin.id}
			aria-haspopup="dialog"
			onclick={() => installer.get(plugin)}
		>
			{#if installer.opening === plugin.id}<Spinner size="sm" label="" />{/if}Get
		</Button>
	{:else if next.kind === 'sign-in'}
		<!-- A full page load: the connect route sends the browser on to the service's own sign-in page. -->
		<Button href={next.href} variant="primary" {size} data-sveltekit-reload aria-label="Sign in to {next.service}">Sign in</Button>
	{:else if next.kind === 'finish'}
		<Button href={onpage ? '#finish' : `${page}#finish`} variant="primary" {size} aria-label="{next.label}: {plugin.displayName}">{next.label}</Button>
	{:else if next.kind === 'use'}
		<Button href="{base}/?prompt={encodeURIComponent(next.prompt)}" {variant} {size} aria-label="Use {plugin.displayName} in a new chat">Use</Button>
	{:else if !onpage}
		<Button href={page} variant="ghost" {size} aria-label="{plugin.displayName} is installed">Installed</Button>
	{/if}
</span>
