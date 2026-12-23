<script lang="ts">
	import { onMount } from 'svelte';
	import { afterNavigate, goto } from '$app/navigation';
	import { Button, Collapsible, Input, Select } from '@aipotluck/alpha-ds';
	import { base, CHAT_API_PATH } from '$lib/chat/paths';
	import { marketplaceName, NO_FILTERS, PLUGINS_PER_PAGE, PROVIDES_LABEL, searchListings, type PluginFilters, type PluginListing } from '$lib/chat/plugins/listing';
	import { setInstaller } from '$lib/chat/components/plugins/installer.svelte';
	import PluginHero from '$lib/chat/components/plugins/PluginHero.svelte';
	import PluginReview from '$lib/chat/components/plugins/PluginReview.svelte';
	import PluginRow from '$lib/chat/components/plugins/PluginRow.svelte';
	import PluginShelf from '$lib/chat/components/plugins/PluginShelf.svelte';
	import RiSearchLine from '~icons/ri/search-line';
	import RiWifiOffLine from '~icons/ri/wifi-off-line';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	setInstaller(() => data.installed);

	const HOME = `${base}/settings/plugins`;

	// The filters as they stand on screen. They run ahead of the address, which catches up once typing
	// pauses, so a list can be shared and the back button returns to it.
	// svelte-ignore state_referenced_locally
	let filters = $state<PluginFilters>({ ...data.filters });
	let catchingUp = false;
	afterNavigate(() => {
		if (!catchingUp) filters = { ...data.filters };
		catchingUp = false;
	});

	let index = $state.raw<PluginListing[] | null>(null);
	let offline = $state(false);
	async function loadIndex() {
		if (index || !data.catalog) return;
		try {
			const res = await fetch(`${CHAT_API_PATH}/plugins`);
			if (res.ok) index = ((await res.json()) as { plugins: PluginListing[] }).plugins;
		} catch {
			// The server still answers each search; typing is only slower to show.
		}
	}
	onMount(() => {
		offline = !navigator.onLine;
		void loadIndex();
	});

	const filtering = $derived(Object.values(filters).some(Boolean));
	const section = $derived(data.list?.section && !filtering ? data.list.section : null);
	const view = $derived(filtering ? 'list' : data.view === 'list' && !section && Object.values(data.filters).some(Boolean) ? 'home' : data.view);
	const searched = $derived(filtering && index ? searchListings(index, filters) : null);
	const matches = $derived(searched ?? (view === 'list' && !section && !filtering && index ? searchListings(index, NO_FILTERS) : (data.list?.first ?? [])));
	const total = $derived(searched?.length ?? data.list?.total ?? 0);
	/** Typed ahead of both the index and the server's answer. */
	const waiting = $derived(filtering && !index && JSON.stringify(filters) !== JSON.stringify(data.filters));

	/** How many screens of rows are drawn; back to one whenever the list becomes another. */
	let pages = $derived.by(() => {
		void [filters.q, filters.category, filters.type, filters.source, data.view];
		return 1;
	});
	const shown = $derived(matches.slice(0, pages * PLUGINS_PER_PAGE));
	/** Adds the next rows when the end of the list comes near. */
	function more(node: HTMLElement) {
		const seen = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && (pages += 1), { rootMargin: '600px' });
		seen.observe(node);
		return () => seen.disconnect();
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	function changed(next: Partial<PluginFilters>, wait = 0) {
		filters = { ...filters, ...next };
		clearTimeout(timer);
		timer = setTimeout(() => {
			const params = new URLSearchParams(Object.entries(filters).filter(([, v]) => v.trim()));
			catchingUp = true;
			void goto(params.size ? `${HOME}?${params}` : HOME, { replace: data.view === 'list', reset: false });
		}, wait);
	}

	const categoryTitle = $derived(data.categories.find((c) => c.id === filters.category)?.title);
	const heading = $derived(section?.title ?? (filters.q.trim() ? `Results for “${filters.q.trim()}”` : (categoryTitle ?? 'All plugins')));
	const needsYou = $derived(data.installedListings.filter((p) => ['sign-in', 'finish'].includes(data.installed.find((i) => i.id === p.id)?.next.kind ?? '')));
	const ready = $derived(data.installedListings.filter((p) => !needsYou.includes(p)));

	const ALL = 'all';
	const choices = $derived({
		category: [{ value: ALL, label: 'Any category' }, ...data.categories.map((c) => ({ value: c.id, label: c.title }))],
		type: [{ value: ALL, label: 'Any type' }, ...Object.entries(PROVIDES_LABEL).map(([value, label]) => ({ value, label }))],
		source: [{ value: ALL, label: 'Any source' }, ...data.sources.map((s) => ({ value: s, label: marketplaceName(s) }))]
	});
	const LABELS = { category: 'Category', type: 'What it adds', source: 'Marketplace' } as const;
	const FILTERS = ['category', 'type', 'source'] as const;

	/** A category keeps the words already typed, so it narrows a search rather than ending it. */
	const inCategory = (id: string) => `${HOME}?${new URLSearchParams({ category: id, ...(filters.q.trim() ? { q: filters.q.trim() } : {}) })}`;
	/** Brings the category being looked at into view where the row is wider than the screen. */
	function chosen(rail: HTMLElement) {
		const at = rail.querySelector<HTMLElement>('[aria-current]');
		if (at && at.offsetLeft + at.offsetWidth > rail.clientWidth) rail.scrollLeft = at.offsetLeft - rail.clientWidth / 2;
	}

	const chip =
		'inline-flex h-control-md shrink-0 items-center gap-1.5 border border-line-1 bg-surface-2 px-3 type-caption whitespace-nowrap text-fg-2 transition-control rounded-sharp hover:border-line-3 hover:text-fg-1 ui-selected:border-fg-1 ui-selected:text-fg-1';
</script>

<svelte:window ononline={() => { offline = false; void loadIndex(); }} onoffline={() => (offline = true)} />

<div class="flex min-w-0 flex-col gap-6" data-testid="plugins-page" data-view={view}>
	<div class="flex min-w-0 flex-col gap-3">
		<search class="relative block">
			<RiSearchLine aria-hidden="true" class="pointer-events-none absolute inset-y-0 left-3 my-auto size-5 text-fg-2" />
			<Input
				type="search"
				size="lg"
				class="pl-10"
				value={filters.q}
				oninput={(e) => changed({ q: e.currentTarget.value }, 300)}
				onfocus={loadIndex}
				autocomplete="off"
				enterkeyhint="search"
				placeholder="Search plugins, publishers and tasks"
				aria-label="Search plugins"
				disabled={!data.catalog}
			/>
		</search>
		<nav aria-label="Plugins" class="rail" {@attach chosen}>
			<a href={HOME} class={chip} aria-current={view === 'home' ? 'page' : undefined}>Discover</a>
			<a href="{HOME}?view=installed" class={chip} aria-current={view === 'installed' ? 'page' : undefined}
				>Installed{#if data.installed.length}<span class="text-fg-3">{data.installed.length}</span>{/if}</a
			>
			{#if data.categories.length}<span aria-hidden="true" class="my-1 w-px shrink-0 bg-line-2"></span>{/if}
			{#each data.categories as c (c.id)}
				<a href={inCategory(c.id)} class={chip} aria-current={view === 'list' && filters.category === c.id ? 'page' : undefined}>{c.title}</a>
			{/each}
		</nav>
	</div>

	{#if offline}
		<p class="m-0 flex items-center gap-2 type-body text-fg-1" role="status" data-testid="plugins-offline">
			<RiWifiOffLine aria-hidden="true" class="size-4 shrink-0" />You’re offline. You can look around, but not install.
		</p>
	{/if}
	{#if data.error}
		<div class="flex flex-wrap items-center justify-between gap-3 border border-line-2 bg-surface-2 p-4 rounded-card" role="alert" data-surface="2" data-testid="plugins-error">
			<div>
				<p class="type-body text-fg-1">{data.error}</p>
				<p class="type-caption text-fg-2">What you already installed still works.</p>
			</div>
			<Button size="sm" data-sveltekit-reload href={HOME}>Try again</Button>
		</div>
	{/if}

	{#if view === 'home'}
		{#if data.home}
			{#if data.home.hero?.items.length}<PluginHero title={data.home.hero.title} items={data.home.hero.items} />{/if}
			{#each data.home.shelves as shelf (shelf.id)}
				<PluginShelf {...shelf} href={shelf.href && `${HOME}${shelf.href}`} />
			{:else}
				{#if data.catalog && !data.home.hero}<p class="type-body text-fg-2">This catalog has no plugins yet.</p>{/if}
			{/each}
			{#if data.categories.length > 1 && (data.catalog?.total ?? 0) > 12}
				<section class="flex flex-col gap-3 border-t border-line-1 pt-5" aria-labelledby="plugins-categories">
					<h2 id="plugins-categories" class="type-title text-fg-1">Categories</h2>
					<ul class="categories">
						{#each data.categories as c (c.id)}
							<li>
								<a
									href="{HOME}?category={encodeURIComponent(c.id)}"
									class="flex min-h-control-lg items-center justify-between gap-2 border border-line-1 bg-surface-2 px-3 py-2 type-body text-fg-1 transition-control rounded-card hover:border-line-3"
								>
									<span class="min-w-0 truncate">{c.title}</span><span class="type-caption text-fg-2">{c.count}</span>
								</a>
							</li>
						{/each}
					</ul>
				</section>
			{/if}
		{:else}
			{@render loading()}
		{/if}
	{:else if view === 'list'}
		<section class="flex min-w-0 flex-col gap-4" aria-labelledby="plugins-list">
			<div class="flex flex-wrap items-end justify-between gap-3">
				<div class="min-w-0">
					<h2 id="plugins-list" class="type-heading break-words text-fg-1">{heading}</h2>
					<p class="type-caption text-fg-2" role="status" data-testid="plugins-count">
						{#if waiting}Searching…{:else}{total.toLocaleString('en')} {total === 1 ? 'plugin' : 'plugins'}{section?.subtitle ? ` · ${section.subtitle}` : ''}{/if}
					</p>
				</div>
				<div class="filters">
					{#each FILTERS as name (name)}
						{#if name === 'type' || choices[name].length > 2}
							<Select.Root value={filters[name] || ALL} items={choices[name]} onValueChange={(v: string) => changed({ [name]: v === ALL ? '' : v })}>
								<Select.Trigger size="sm" aria-label={LABELS[name]} data-filter={name}><Select.Value /><Select.Icon /></Select.Trigger>
								<Select.Portal>
									<Select.Positioner>
										<Select.Popup>
											{#each choices[name] as o (o.value)}<Select.Item value={o.value} label={o.label}>{o.label}</Select.Item>{/each}
										</Select.Popup>
									</Select.Positioner>
								</Select.Portal>
							</Select.Root>
						{/if}
					{/each}
				</div>
			</div>
			{#if waiting && !matches.length}
				{@render loading()}
			{:else if shown.length}
				<ul class="grid-list">
					{#each shown as plugin, i (plugin.id)}
						<li class="cell"><PluginRow {plugin} meta boxed eager={i < 12} /></li>
					{/each}
				</ul>
				{#if shown.length < matches.length}<div aria-hidden="true" {@attach more}></div>{/if}
			{:else}
				<div class="flex flex-col items-start gap-3 py-8" data-testid="plugins-none">
					<p class="type-body text-fg-1">Nothing here matches{filters.q.trim() ? ` “${filters.q.trim()}”` : ' those filters'}.</p>
					<Button size="sm" onclick={() => changed({ ...NO_FILTERS, q: filters.category || filters.type || filters.source ? filters.q : '' })}
						>{filters.category || filters.type || filters.source ? 'Clear the filters' : 'Clear the search'}</Button
					>
				</div>
			{/if}
		</section>
	{:else}
		{#each [{ id: 'needs-you', title: 'Finish setting up', items: needsYou }, { id: 'ready', title: 'Installed', items: ready }] as group (group.id)}
			{#if group.items.length}
				<section class="flex flex-col gap-3" aria-labelledby="installed-{group.id}" data-testid="installed-{group.id}">
					<h2 id="installed-{group.id}" class="type-title text-fg-1">{group.title}</h2>
					<ul class="grid-list">
						{#each group.items as plugin (plugin.id)}<li><PluginRow {plugin} meta boxed eager /></li>{/each}
					</ul>
				</section>
			{/if}
		{/each}
		{#if !data.installedListings.length}
			<div class="flex flex-col items-start gap-3 py-8" data-testid="plugins-installed-none">
				<p class="type-heading text-fg-1">Nothing installed yet</p>
				<p class="type-body text-fg-2">Plugins you get show up here, with anything they still need from you.</p>
				<Button variant="primary" href={HOME}>Discover plugins</Button>
			</div>
		{/if}
	{/if}

	{#if data.catalog && view === 'home'}
		<footer class="flex flex-col gap-2 border-t border-line-1 pt-5">
			<p class="max-w-prose type-caption text-fg-2">
				{data.catalog.total.toLocaleString('en')} plugins from {data.catalog.displayName}. Being listed isn’t an endorsement, by Alpha or by the marketplace a plugin comes from,
				and Alpha doesn’t check who a publisher is. A plugin never runs code of its own here.
			</p>
			{#if data.catalog.skipped.length}
				<div data-testid="plugins-skipped">
					<Collapsible.Root>
						<Collapsible.Trigger>{data.catalog.skipped.length} left out, and why</Collapsible.Trigger>
						<Collapsible.Panel>
							<ul class="flex flex-col gap-1 pt-2">
								{#each data.catalog.skipped.slice(0, 100) as s, i (i)}
									<li class="type-caption break-words text-fg-2"><code>{s.id}</code>: {s.reason}</li>
								{/each}
								{#if data.catalog.skipped.length > 100}<li class="type-caption text-fg-2">And {data.catalog.skipped.length - 100} more.</li>{/if}
							</ul>
						</Collapsible.Panel>
					</Collapsible.Root>
				</div>
			{/if}
		</footer>
	{/if}
</div>

{#snippet loading()}
	<div class="grid-list" role="status" aria-label="Loading plugins" data-testid="plugins-loading">
		{#each { length: 9 }, i (i)}<span class="bone border border-line-1 bg-surface-2 rounded-card"></span>{/each}
	</div>
{/snippet}

<PluginReview />

<style>
	.rail {
		position: relative;
		display: flex;
		gap: 0.375rem;
		overflow-x: auto;
		scrollbar-width: none;
		margin: -4px;
		padding: 4px;
	}
	.grid-list {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr));
		gap: 0.75rem;
	}
	/* Rows out of view cost no layout, and keep their height so the scrollbar holds still. */
	.cell {
		content-visibility: auto;
		contain-intrinsic-size: auto 6.25rem;
	}
	.bone {
		height: 6.25rem;
	}
	.categories {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 13rem), 1fr));
		gap: 0.5rem;
	}
	.filters {
		display: grid;
		grid-auto-flow: column;
		grid-auto-columns: minmax(0, 11rem);
		gap: 0.5rem;
	}
	@media (max-width: 639px) {
		.filters {
			width: 100%;
			grid-auto-columns: minmax(0, 1fr);
		}
		.categories {
			grid-template-columns: 1fr 1fr;
		}
	}
</style>
