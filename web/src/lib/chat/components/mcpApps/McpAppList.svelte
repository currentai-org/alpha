<script lang="ts" module>
	import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';

	/** One app of the list, as it stands in this chat. */
	export interface ListedApp {
		pill: McpAppPillInfo;
		name: string;
		pinned: boolean;
		/** Why it cannot be opened here, in a few words. Absent when it can. */
		why?: string;
	}
</script>

<script lang="ts">
	// Every plugin app the person has: open one, or pin it to the row above the message box. The same list in the
	// popover and in the phone's sheet. Knows nothing about any one plugin.
	import { Button, Input } from '@aipotluck/alpha-ds';
	import RiPushpin2Fill from '~icons/ri/pushpin-2-fill';
	import RiPushpin2Line from '~icons/ri/pushpin-2-line';
	import { base } from '$lib/chat/paths';
	import { m } from '$lib/paraglide/messages.js';
	import McpAppIcon from './McpAppIcon.svelte';

	interface Props {
		apps: ListedApp[];
		onopen: (fnName: string) => void;
		/** False when the choice was not saved. */
		onpin: (fnName: string, pinned: boolean) => Promise<boolean>;
	}
	let { apps, onopen, onpin }: Props = $props();

	/** Up to this many are read at a glance. */
	const SEARCH_PAST = 8;
	const uid = $props.id();
	let query = $state('');
	let unsaved = $state(false);
	const searchable = $derived(apps.length > SEARCH_PAST);
	const found = $derived.by(() => {
		const words = searchable ? query.trim().toLocaleLowerCase() : '';
		return words ? apps.filter((a) => a.name.toLocaleLowerCase().includes(words)) : apps;
	});

	async function pin(app: ListedApp) {
		unsaved = false;
		unsaved = !(await onpin(app.pill.fnName, !app.pinned));
	}
</script>

<div class="flex min-h-0 flex-col gap-2" data-mcp-app-list>
	<p class="m-0 type-caption text-fg-3">{m.product_mcpAppsPinWhat()}</p>
	{#if searchable}
		<Input
			type="search"
			aria-label={m.product_mcpAppsSearch()}
			placeholder={m.product_mcpAppsSearch()}
			autocomplete="off"
			bind:value={query}
		/>
	{/if}
	<ul class="m-0 flex min-h-0 list-none scroll-py-2 flex-col overflow-y-auto overscroll-contain p-0" aria-label={m.product_mcpAppsPill()}>
		{#each found as app, i (app.pill.fnName)}
			<li class="flex items-center gap-1" data-mcp-app-item={app.pill.fnName}>
				<!-- An app that cannot open yet stays reachable, so a keyboard or screen reader gets to the reason. -->
				<button
					type="button"
					class="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 px-2 py-1.5 text-left type-body text-fg-1 rounded-sharp hover:bg-tint-hover aria-disabled:cursor-default aria-disabled:text-fg-3 aria-disabled:hover:bg-transparent"
					aria-disabled={app.why !== undefined}
					aria-describedby={app.why ? `${uid}-why-${i}` : undefined}
					onclick={() => app.why === undefined && onopen(app.pill.fnName)}
				>
					<McpAppIcon src={app.pill.icon} />
					<span class="min-w-0 flex-1">
						<span class="block truncate">{app.name}</span>
						{#if app.why}<span id="{uid}-why-{i}" class="block type-caption text-fg-3">{app.why}</span>{/if}
					</span>
				</button>
				<Button
					variant="ghost"
					size="icon"
					class={app.pinned ? 'text-fg-1' : 'text-fg-3'}
					aria-label={app.pinned ? m.product_mcpAppUnpin({ title: app.name }) : m.product_mcpAppPin({ title: app.name })}
					title={app.pinned ? m.product_mcpAppUnpin({ title: app.name }) : m.product_mcpAppPin({ title: app.name })}
					data-mcp-app-pin={app.pinned}
					onclick={() => void pin(app)}
				>
					{#if app.pinned}<RiPushpin2Fill aria-hidden="true" />{:else}<RiPushpin2Line aria-hidden="true" />{/if}
				</Button>
			</li>
		{:else}
			<li class="px-2 py-3 type-body text-fg-2" role="status">{m.product_mcpAppsNone({ query })}</li>
		{/each}
	</ul>
	<p class="m-0 type-caption text-fg-2 empty:hidden" role="status">{#if unsaved}{m.product_mcpAppPinFailed()}{/if}</p>
	<a class="self-start type-caption text-fg-3 underline" href="{base}/settings/connectors">{m.product_mcpAppsManage()}</a>
</div>
