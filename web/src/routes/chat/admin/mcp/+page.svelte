<script lang="ts">
	import { enhance } from "$app/forms";
	import { base } from "$lib/chat/paths";
	import type { ActionData, PageData } from "./$types";

	let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<svelte:head><title>MCP servers · admin</title></svelte:head>

<div class="mx-auto w-full max-w-3xl px-4 py-8">
	<header class="mb-6 flex items-center justify-between gap-3">
		<h1 class="text-heading font-semibold">MCP servers</h1>
		<a href="{base}/admin" class="text-small text-fg-2 underline hover:text-fg-1">← Admin</a>
	</header>

	<p class="mb-4 text-small text-fg-2">
		Servers whose tools chat offers on every signed-in person's turn, and on guests' turns where marked. A
		change here reaches the next turn; nothing restarts. <code>MCP_SERVERS</code> filled this list when the
		database was new; this page decides from then on. A server that needs a header is added through
		<code>MCP_SERVERS</code> on a fresh database.
	</p>

	{#if form?.error}
		<p role="alert" class="mb-4 border border-line-2 bg-surface-2 px-3 py-2 text-small text-fg-1">{form.error}</p>
	{:else if form?.added}
		<p role="status" class="mb-4 border border-line-2 bg-surface-2 px-3 py-2 text-small text-fg-1">Added {form.added}.</p>
	{:else if form?.removed}
		<p role="status" class="mb-4 border border-line-2 bg-surface-2 px-3 py-2 text-small text-fg-1">Removed {form.removed}.</p>
	{/if}

	{#if data.servers.length === 0}
		<p class="mb-6 text-small text-fg-2" data-testid="mcp-servers-empty">No servers yet.</p>
	{:else}
		<ul class="mb-6 divide-y divide-line-2 border border-line-2" aria-label="MCP servers">
			{#each data.servers as s (s.name)}
				<li class="flex items-center justify-between gap-3 p-3 text-small" data-mcp-server={s.name}>
					<div class="min-w-0">
						<div class="font-medium">{s.name}</div>
						<div class="truncate text-fg-2">{s.url}</div>
						<div class="text-micro text-fg-3">
							{s.guests ? "Guests too" : "Signed-in people only"}{s.headers.length
								? ` · header ${s.headers.join(", ")}`
								: ""}{s.pinned ? " · tools pinned" : ""}
						</div>
					</div>
					{#if data.canEdit}
						<form method="POST" action="?/remove" use:enhance>
							<input type="hidden" name="name" value={s.name} />
							<input type="hidden" name="editedAt" value={data.editedAt} />
							<button type="submit" class="border border-line-2 px-2 py-1 text-micro hover:bg-surface-2">Remove {s.name}</button>
						</form>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
	{#if data.datasetteFromEnv}
		<p class="mb-6 text-micro text-fg-3">
			<code>DATASETTE_MCP_URL</code> adds the server <code>datasette</code> beside these; change it in <code>.env</code>.
		</p>
	{/if}

	{#if data.canEdit}
		<form method="POST" action="?/add" use:enhance class="flex flex-col gap-3 border border-line-2 p-4 text-small">
			<h2 class="font-semibold">Add a server</h2>
			<input type="hidden" name="editedAt" value={data.editedAt} />
			<label class="flex flex-col gap-1">
				Name (the prefix of its tools' names)
				<input name="name" required class="border border-line-2 px-2 py-1" value={form && "name" in form ? form.name : ""} />
			</label>
			<label class="flex flex-col gap-1">
				URL
				<input name="url" type="url" required placeholder="https://" class="border border-line-2 px-2 py-1" value={form && "url" in form ? form.url : ""} />
			</label>
			<label class="flex items-center gap-2">
				<input name="guests" type="checkbox" />
				Offer its tools to guests too
			</label>
			<button type="submit" class="self-start bg-fg-1 px-3 py-1.5 text-fg-inverse">Add server</button>
		</form>
	{:else}
		<p class="text-small text-fg-2">Your role can see this list but not change it.</p>
	{/if}
</div>
