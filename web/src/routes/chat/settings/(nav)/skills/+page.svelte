<script lang="ts">
	import { enhance } from "$app/forms";
	import { Button } from "@aipotluck/alpha-ds";
	import type { SubmitFunction } from "@sveltejs/kit";
	import type { ActionData, PageData } from "./$types";

	let { data, form }: { data: PageData; form: ActionData } = $props();

	let busy = $state(false);
	const refused = $derived(form && "message" in form ? form.message : undefined);
	const saved = $derived(form && "saved" in form ? form.saved : undefined);
	const full = $derived(data.skills.length >= data.limits.skills);

	// A folder's files arrive with only their own names, so each one's path inside the folder goes
	// beside it; the server reads SKILL.md's folder from them.
	const upload: SubmitFunction = ({ formData }) => {
		busy = true;
		const files = formData.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
		formData.delete("files");
		formData.delete("paths");
		for (const f of files) {
			formData.append("files", f);
			formData.append("paths", f.webkitRelativePath || f.name);
		}
		return async ({ update }) => {
			await update();
			busy = false;
		};
	};
	const submit: SubmitFunction = () => {
		busy = true;
		return async ({ update }) => {
			await update();
			busy = false;
		};
	};
</script>

<div class="flex flex-col gap-8" data-testid="skills-page">
	<section class="flex flex-col gap-1">
		<h1 class="type-subhead text-fg-1">Skills</h1>
		<p class="type-caption text-fg-2">
			A skill is a folder with a <code>SKILL.md</code> that tells Alpha how to do one job, and any files it uses, such as a
			template. It is the same format other assistants use, so a skill made elsewhere works here. Start a message with
			<code>/</code> and the skill's name to run it. Only you can see your skills.
		</p>
	</section>

	{#if refused}
		<p class="m-0 type-body text-fg-1" role="alert" data-testid="skills-refused">{refused}</p>
	{/if}

	<section class="flex flex-col gap-3" aria-labelledby="skills-add">
		<h2 id="skills-add" class="type-label text-fg-1">Add a skill</h2>
		{#if full}
			<p class="type-caption text-fg-2">You have {data.limits.skills} skills, the most you can keep. Delete one to add another.</p>
		{:else}
			<p class="type-caption text-fg-2">Uploading a skill with the name of one you have replaces it.</p>
			<form method="POST" action="?/upload" enctype="multipart/form-data" use:enhance={upload} class="flex flex-wrap items-center gap-2">
				<label class="type-caption text-fg-2">
					Folder
					<input type="file" name="files" webkitdirectory multiple class="type-caption text-fg-2" data-testid="skills-folder" />
				</label>
				<Button type="submit" variant="secondary" size="sm" disabled={busy}>Upload folder</Button>
			</form>
			<form method="POST" action="?/upload" enctype="multipart/form-data" use:enhance={upload} class="flex flex-wrap items-center gap-2">
				<label class="type-caption text-fg-2">
					Or a file
					<input type="file" name="files" accept=".zip,.skill,.md,application/zip" class="type-caption text-fg-2" data-testid="skills-file" />
				</label>
				<Button type="submit" variant="secondary" size="sm" disabled={busy}>Upload file</Button>
			</form>
		{/if}
		{#if saved}
			<p class="m-0 type-caption text-fg-2" role="status" data-testid="skills-saved">
				{saved.replaced ? "Replaced" : "Added"} /{saved.name}. Start a message with /{saved.name} to run it.
			</p>
		{/if}
	</section>

	<section class="flex flex-col gap-3" aria-labelledby="skills-list">
		<h2 id="skills-list" class="type-label text-fg-1">Your skills</h2>
		{#if data.skills.length === 0}
			<p class="type-caption text-fg-2" data-testid="skills-empty">No skills yet.</p>
		{:else}
			<ul data-surface="2" class="flex flex-col divide-y divide-line-surface border border-line-2 bg-surface-2 px-4 rounded-card">
				{#each data.skills as skill (skill.id)}
					<li class="flex items-start justify-between gap-4 py-4" data-testid="skill" data-skill-name={skill.name}>
						<div class="flex min-w-0 flex-col gap-0.5">
							<span class="type-body text-fg-1"><code>/{skill.name}</code></span>
							<span class="type-caption break-words text-fg-2">{skill.description}</span>
						</div>
						<form method="POST" action="?/delete" use:enhance={submit} class="shrink-0">
							<input type="hidden" name="id" value={skill.id} />
							<Button type="submit" variant="destructive" size="sm" disabled={busy} aria-label={`Delete ${skill.name}`}>Delete</Button>
						</form>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
</div>
