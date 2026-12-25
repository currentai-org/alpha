<script lang="ts">
	import { enhance } from "$app/forms";
	import { base } from "$lib/chat/paths";
	import type { ActionData, PageData } from "./$types";

	let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<svelte:head><title>Members · admin</title></svelte:head>

<div class="mx-auto w-full max-w-3xl px-4 py-8">
	<header class="mb-6 flex items-center justify-between gap-3">
		<h1 class="text-heading font-semibold">Members</h1>
		<a href="{base}/admin" class="text-small text-fg-2 underline hover:text-fg-1">← Admin</a>
	</header>

	<p class="mb-4 text-small text-fg-2">
		When someone leaves, block them: every session they hold ends at once and no sign-in method lets them back,
		while their chats stay. Delete also erases their chats, files and settings and then the account, and cannot be
		undone. A role set here stands, except that <code>ALPHA_ADMIN_EMAILS</code> and an organisation login's admin
		claim still decide the admin role at each sign-in.
	</p>

	{#if form?.error}
		<p role="alert" class="mb-4 border border-line-2 bg-surface-2 px-3 py-2 text-small text-fg-1">{form.error}</p>
	{:else if form?.done}
		<p role="status" class="mb-4 border border-line-2 bg-surface-2 px-3 py-2 text-small text-fg-1">{form.done}</p>
	{/if}

	<ul class="divide-y divide-line-2 border border-line-2" aria-label="Members">
		{#each data.members as m (m.id)}
			<li class="flex flex-col gap-2 p-3 text-small" data-member={m.email}>
				<div class="flex items-baseline justify-between gap-3">
					<div class="min-w-0">
						<div class="truncate font-medium">{m.email}</div>
						<div class="text-micro text-fg-3">
							{m.name} · {m.role}{m.blocked ? " · blocked" : ""} · joined {m.joined.slice(0, 10)}
						</div>
					</div>
					{#if m.id === data.self}
						<span class="text-micro text-fg-3">you</span>
					{/if}
				</div>
				{#if m.id !== data.self}
					<div class="flex flex-wrap items-center gap-2">
						<form method="POST" action={m.blocked ? "?/unblock" : "?/block"} use:enhance>
							<input type="hidden" name="id" value={m.id} />
							<button type="submit" class="border border-line-2 px-2 py-1 text-micro hover:bg-surface-2">
								{m.blocked ? `Unblock ${m.email}` : `Block ${m.email}`}
							</button>
						</form>
						<form method="POST" action="?/role" use:enhance class="flex items-center gap-1">
							<input type="hidden" name="id" value={m.id} />
							<label class="text-micro text-fg-2">
								Role
								<select name="role" class="border border-line-2 px-1 py-0.5" value={m.role}>
									{#each data.roles as r (r)}
										<option value={r}>{r}</option>
									{/each}
								</select>
							</label>
							<button type="submit" class="border border-line-2 px-2 py-1 text-micro hover:bg-surface-2">Set role</button>
						</form>
						{#if data.canDelete}
							<details class="text-micro">
								<summary class="cursor-pointer text-fg-2">Delete…</summary>
								<form method="POST" action="?/delete" use:enhance class="mt-2 flex items-center gap-1">
									<input type="hidden" name="id" value={m.id} />
									<label class="flex items-center gap-1">
										Type {m.email} to confirm
										<input name="confirm" autocomplete="off" class="border border-line-2 px-1 py-0.5" />
									</label>
									<button type="submit" class="border border-line-2 px-2 py-1 hover:bg-surface-2">Delete {m.email}</button>
								</form>
							</details>
						{/if}
					</div>
				{/if}
			</li>
		{/each}
	</ul>
	{#if data.members.length >= data.limit}
		<p class="mt-3 text-micro text-fg-3">Showing the newest {data.limit}.</p>
	{/if}
</div>
