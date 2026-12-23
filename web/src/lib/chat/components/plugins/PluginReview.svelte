<!--
  @component
  The review before an install: what the plugin adds here, what it would be allowed to do, and anything
  that differs for this person. Installing starts only from its button.
-->
<script lang="ts">
	import { AlertDialog, Button, Spinner } from '@aipotluck/alpha-ds';
	import { getInstaller } from './installer.svelte';
	import PluginAsks from './PluginAsks.svelte';
	import PluginIcon from './PluginIcon.svelte';

	const installer = getInstaller();
	const view = $derived(installer.review);
	const review = $derived(view?.review);
	const busy = $derived(installer.installing !== null);
	const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
	const adds = $derived(
		review ? [review.skills.length && plural(review.skills.length, 'skill'), review.services.length && plural(review.services.length, 'connected service')].filter(Boolean).join(' and ') : ''
	);
</script>

<AlertDialog.Root bind:open={installer.reviewOpen}>
	<AlertDialog.Portal>
		<AlertDialog.Backdrop />
		<AlertDialog.Popup class="max-h-dvh overflow-y-auto" data-testid="plugin-install-dialog">
			{#if view}
				<div class="flex items-center gap-3">
					<PluginIcon plugin={view.listing} eager />
					<div class="min-w-0">
						<AlertDialog.Title>Install {view.listing.displayName}?</AlertDialog.Title>
						<p class="truncate type-caption text-fg-2">By {view.listing.publisher.name}. Alpha hasn’t checked who that is.</p>
					</div>
				</div>
				{#if review}
					<AlertDialog.Description>It adds {adds || 'nothing'}, and will be able to:</AlertDialog.Description>
					<PluginAsks adds={review} />
					{#if view.listing.signIn?.state === 'likely-blocked'}
<div class="flex flex-col gap-1 border-l-2 border-caution pl-3" data-testid="plugin-sign-in-blocked">
	<p class="type-body text-fg-1">Signing in may not work in Alpha yet</p>
	<p class="type-caption text-fg-2">{view.listing.signIn.note ?? 'This service may only let in apps it has approved. You can still install the plugin and try.'}</p>
</div>
{/if}
{#if view.listing.compatibility === 'partial'}
						<div class="flex flex-col gap-1 border-l-2 border-caution pl-3">
							<p class="type-body text-fg-1">Part of it doesn’t work here</p>
							{#each view.listing.compatibilityNotes as note, i (i)}<p class="type-caption text-fg-2">{note}</p>{/each}
						</div>
					{/if}
					{#if review.notes.length}
						<ul class="flex flex-col gap-1 border-l-2 border-line-2 pl-3" data-testid="plugin-notes">
							{#each review.notes as note, i (i)}<li class="type-caption break-words text-fg-1">{note}</li>{/each}
						</ul>
					{/if}
					{#if review.findings.length}
						<ul class="flex flex-col gap-1" data-testid="plugin-findings">
							{#each review.findings.slice(0, 5) as f, i (i)}
								<li class="type-caption break-words text-fg-2">{f.level === 'block' ? 'Refused' : 'Warning'}: a skill, line {f.line}, {f.why}. <code>{f.excerpt}</code></li>
							{/each}
							{#if review.findings.length > 5}<li class="type-caption text-fg-2">And {review.findings.length - 5} more like these.</li>{/if}
						</ul>
					{/if}
					{#if review.blockers.length}
						<ul class="flex flex-col gap-1" role="status" data-testid="plugin-blockers">
							{#each review.blockers as b, i (i)}<li class="type-body text-fg-1">{b}</li>{/each}
						</ul>
					{/if}
				{:else}
					<AlertDialog.Description>{view.error ?? 'This plugin can’t be installed now.'}</AlertDialog.Description>
				{/if}
				{#if installer.error}<p class="m-0 type-body text-fg-1" role="alert" data-testid="plugin-refused">{installer.error}</p>{/if}
				<div class="flex flex-wrap justify-end gap-2">
					<AlertDialog.Close disabled={busy}>{review && !review.blockers.length ? 'Cancel' : 'Close'}</AlertDialog.Close>
					{#if review && !review.blockers.length}
						<Button variant="primary" disabled={busy} onclick={() => installer.install()}>
							{#if busy}<Spinner size="sm" label="" />Installing{:else}Allow and install{/if}
						</Button>
					{/if}
				</div>
			{/if}
		</AlertDialog.Popup>
	</AlertDialog.Portal>
</AlertDialog.Root>

<p class="sr-only" role="status">{installer.announcement}</p>
{#if installer.error && !installer.reviewOpen}
	<div class="error border border-line-2 bg-surface-3 p-3 shadow-popover" role="alert" data-surface="3" data-testid="plugins-action-error">
		<p class="type-body text-fg-1">{installer.error}</p>
		<Button variant="ghost" size="sm" onclick={() => (installer.error = null)}>Dismiss</Button>
	</div>
{/if}

<style>
	.error {
		position: fixed;
		z-index: var(--ds-z-toast);
		inset: auto 1rem 1rem;
		margin-inline: auto;
		max-width: 28rem;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
	}
</style>
