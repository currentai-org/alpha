<script lang="ts">
	import { enhance } from "$app/forms";
	import { Button, Field, Stack, Textarea } from "@aipotluck/alpha-ds";
	import type { ActionData, PageData } from "./$types";

	let { data, form }: { data: PageData; form: ActionData } = $props();

	/** The note open for editing, by id; null shows every note read-only. */
	let editing = $state<string | null>(null);
	let busy = $state(false);
	const refused = $derived(form && "message" in form ? form.message : undefined);
	const imported = $derived(form && "imported" in form ? form.imported : undefined);
	const full = $derived(data.notes.length >= data.limits.notes);

	// Every form here reloads the list when it lands, so the page always shows what the next turn reads.
	const submit = () => {
		busy = true;
		return async ({ update }: { update: () => Promise<void> }) => {
			await update();
			busy = false;
			editing = null;
		};
	};
</script>

<div class="flex flex-col gap-8" data-testid="memory-page">
	<section class="flex flex-col gap-1">
		<h1 class="type-subhead text-fg-1">Memory</h1>
		<p class="type-caption text-fg-2">
			Notes you write for Alpha to remember. A note marked "Use in every conversation" is read on every message; any other
			note is read only when your message mentions what it is about. Each answer that used a note names it underneath.
			Only you can see these notes, and deleting one takes it out of the next answer.
		</p>
	</section>

	{#if refused}
		<p class="m-0 type-body text-fg-1" role="alert" data-testid="memory-refused">{refused}</p>
	{/if}

	<section class="flex flex-col gap-3" aria-labelledby="memory-new">
		<h2 id="memory-new" class="type-label text-fg-1">New note</h2>
		{#if full}
			<p class="type-caption text-fg-2">You have {data.limits.notes} notes, the most you can keep. Delete one to add another.</p>
		{:else}
			<form method="POST" action="?/create" use:enhance={submit} data-testid="memory-new-form">
				<Stack gap="3">
					<Field.Root>
						<Field.Label>Title</Field.Label>
						<Field.Control name="title" maxlength={data.limits.title} autocomplete="off" placeholder="About me" required />
					</Field.Root>
					<Field.Root>
						<Field.Label>Note</Field.Label>
						<Textarea name="body" minRows={3} maxRows={12} maxlength={data.limits.body} placeholder="I'm vegetarian and I cook for two." />
					</Field.Root>
					<label class="flex items-center gap-2 type-body text-fg-1">
						<input type="checkbox" name="everyConversation" checked />
						Use in every conversation
					</label>
					<div><Button type="submit" variant="secondary" size="sm" disabled={busy}>Save note</Button></div>
				</Stack>
			</form>
		{/if}
	</section>

	<section class="flex flex-col gap-3" aria-labelledby="memory-import">
		<h2 id="memory-import" class="type-label text-fg-1">Import notes</h2>
		<p class="type-caption text-fg-2">
			Add the notes from another Alpha: choose the <code>memory-notes.json</code> file in its account export. Notes you already have are
			not added twice.
		</p>
		<form method="POST" action="?/import" enctype="multipart/form-data" use:enhance={submit} class="flex flex-wrap items-center gap-2">
			<input type="file" name="file" accept="application/json,.json" required class="type-caption text-fg-2" data-testid="memory-import-file" />
			<Button type="submit" variant="secondary" size="sm" disabled={busy}>Import</Button>
		</form>
		{#if imported}
			<p class="m-0 type-caption text-fg-2" role="status" data-testid="memory-imported">
				Added {imported.added} note{imported.added === 1 ? "" : "s"}{imported.skipped ? `; ${imported.skipped} already here, too long, or past the limit` : ""}.
			</p>
		{/if}
	</section>

	<section class="flex flex-col gap-3" aria-labelledby="memory-list">
		<h2 id="memory-list" class="type-label text-fg-1">Your notes</h2>
		{#if data.notes.length === 0}
			<p class="type-caption text-fg-2" data-testid="memory-empty">No notes yet.</p>
		{:else}
			<ul data-surface="2" class="flex flex-col divide-y divide-line-surface border border-line-2 bg-surface-2 px-4 rounded-card">
				{#each data.notes as note (note.id)}
					<li class="flex flex-col gap-2 py-4" data-testid="memory-note" data-note-id={note.id}>
						{#if editing === note.id}
							<form method="POST" action="?/update" use:enhance={submit}>
								<input type="hidden" name="id" value={note.id} />
								<input type="hidden" name="hasToggle" value="1" />
								<Stack gap="3">
									<Field.Root>
										<Field.Label>Title</Field.Label>
										<Field.Control name="title" value={note.title} maxlength={data.limits.title} required />
									</Field.Root>
									<Field.Root>
										<Field.Label>Note</Field.Label>
										<Textarea name="body" value={note.body} minRows={3} maxRows={12} maxlength={data.limits.body} />
									</Field.Root>
									<label class="flex items-center gap-2 type-body text-fg-1">
										<input type="checkbox" name="everyConversation" checked={note.everyConversation} />
										Use in every conversation
									</label>
									<div class="flex gap-2">
										<Button type="submit" variant="secondary" size="sm" disabled={busy}>Save</Button>
										<Button type="button" variant="ghost" size="sm" onclick={() => (editing = null)}>Cancel</Button>
									</div>
								</Stack>
							</form>
						{:else}
							<div class="flex items-start justify-between gap-4">
								<div class="flex min-w-0 flex-col gap-0.5">
									<span class="type-body text-fg-1" data-testid="memory-note-title">{note.title}</span>
									<span class="type-caption text-fg-3">
										{note.everyConversation ? "Used in every conversation" : "Used when your message is about it"}
									</span>
								</div>
								<div class="flex shrink-0 gap-2">
									<Button variant="ghost" size="sm" onclick={() => (editing = note.id)} aria-label={`Edit ${note.title}`}>Edit</Button>
									<form method="POST" action="?/delete" use:enhance={submit}>
										<input type="hidden" name="id" value={note.id} />
										<Button type="submit" variant="destructive" size="sm" disabled={busy} aria-label={`Delete ${note.title}`}>Delete</Button>
									</form>
								</div>
							</div>
							{#if note.body}
								<p class="type-caption whitespace-pre-wrap break-words text-fg-2">{note.body}</p>
							{/if}
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</section>
</div>
