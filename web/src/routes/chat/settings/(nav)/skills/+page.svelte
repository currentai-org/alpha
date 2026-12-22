<script lang="ts">
	import { enhance, type SubmitFunction } from "$app/forms";
	import { Button } from "@aipotluck/alpha-ds";
	import { base } from "$lib/chat/paths";
	import type { Finding } from "$lib/chat/server/skills/importCheck";
	import type { ActionData, PageData } from "./$types";

	let { data, form }: { data: PageData; form: ActionData } = $props();

	let busy = $state(false);
	const refused = $derived(form && "message" in form ? form.message : undefined);
	const saved = $derived(form && "saved" in form ? form.saved : undefined);
	const findings = $derived((form && "findings" in form ? form.findings : undefined) as Finding[] | undefined);
	const needsConfirm = $derived(Boolean(form && "needsConfirm" in form && form.needsConfirm));
	// What was typed into the prompt form, handed back when it was refused so nothing is lost.
	const written = $derived(form && "written" in form ? form.written : undefined);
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
			A skill is a prompt you use again and again, or a folder with a <code>SKILL.md</code> that tells Alpha how to do one
			job and any files it uses, such as a template. Folders use the same format other assistants use, so a skill made
			elsewhere works here. Type <code>/</code> in a message to pick one, or start the message with <code>/</code> and the
			skill's name. Only you can see your skills.
		</p>
	</section>

	{#if refused}
		<p class="m-0 type-body text-fg-1" role="alert" data-testid="skills-refused">{refused}</p>
	{/if}
	{#if findings?.length}
		<ul class="flex flex-col gap-2" data-testid="skills-findings">
			{#each findings as f, i (i)}
				<li class="flex flex-col gap-0.5" data-testid="skills-finding" data-level={f.level} data-rule={f.rule}>
					<span class="type-body text-fg-1">
						{f.level === "block" ? "Refused" : "Warning"}: <code>{f.file}</code> line {f.line} {f.why}.
					</span>
					<code class="type-caption whitespace-pre-wrap break-words text-fg-2">{f.excerpt}</code>
				</li>
			{/each}
		</ul>
		<p class="type-caption text-fg-3">
			This check looks for hidden characters, keys and risky commands. It can't promise a skill is safe, so read a skill from
			someone you don't know before you use it. Nothing in a skill is ever run.
		</p>
	{/if}

	<section class="flex flex-col gap-3" aria-labelledby="skills-write">
		<h2 id="skills-write" class="type-label text-fg-1">Write a prompt</h2>
		{#if full}
			<p class="type-caption text-fg-2">You have {data.limits.skills} skills, the most you can keep. Delete one to add another.</p>
		{:else}
			<p class="type-caption text-fg-2">
				Save text you send often. A prompt with the name of a skill you have replaces it.
			</p>
			<form method="POST" action="?/write" use:enhance={submit} class="flex flex-col gap-2" data-testid="prompt-form">
				<label class="flex flex-col gap-1 type-caption text-fg-2">
					Name
					<input
						name="name"
						required
						maxlength="64"
						autocomplete="off"
						value={written?.name ?? ""}
						placeholder="Tidy email"
						class="rounded-sharp border border-line-2 bg-surface-1 px-2 py-1.5 type-body text-fg-1"
						data-testid="prompt-name"
					/>
				</label>
				<label class="flex flex-col gap-1 type-caption text-fg-2">
					What it does (optional)
					<input
						name="description"
						maxlength="1024"
						autocomplete="off"
						value={written?.description ?? ""}
						class="rounded-sharp border border-line-2 bg-surface-1 px-2 py-1.5 type-body text-fg-1"
						data-testid="prompt-description"
					/>
				</label>
				<label class="flex flex-col gap-1 type-caption text-fg-2">
					Prompt
					<textarea
						name="text"
						required
						rows="5"
						value={written?.text ?? ""}
						placeholder="Rewrite the text I send so it is short, warm and clear. Keep every date and name."
						class="rounded-sharp border border-line-2 bg-surface-1 px-2 py-1.5 type-body text-fg-1"
						data-testid="prompt-text"
					></textarea>
				</label>
				{#if needsConfirm && written}
					<label class="flex items-center gap-2 type-caption text-fg-1">
						<input type="checkbox" name="confirmed" />
						I've read the warnings; add it anyway
					</label>
				{/if}
				<div>
					<Button type="submit" variant="secondary" size="sm" disabled={busy}>Save prompt</Button>
				</div>
			</form>
		{/if}
	</section>

	<section class="flex flex-col gap-3" aria-labelledby="skills-add">
		<h2 id="skills-add" class="type-label text-fg-1">Upload a skill</h2>
		{#if full}
			<p class="type-caption text-fg-2">You have {data.limits.skills} skills, the most you can keep. Delete one to add another.</p>
		{:else}
			<p class="type-caption text-fg-2">Uploading a skill with the name of one you have replaces it.</p>
			<form method="POST" action="?/upload" enctype="multipart/form-data" use:enhance={upload} class="flex flex-wrap items-center gap-2">
				<label class="type-caption text-fg-2">
					Folder
					<input type="file" name="files" webkitdirectory multiple class="type-caption text-fg-2" data-testid="skills-folder" />
				</label>
				{#if needsConfirm && !written}
					<label class="flex items-center gap-2 type-caption text-fg-1">
						<input type="checkbox" name="confirmed" data-testid="skills-confirm" />
						I've read the warnings; add it anyway
					</label>
				{/if}
				<Button type="submit" variant="secondary" size="sm" disabled={busy}>Upload folder</Button>
			</form>
			<form method="POST" action="?/upload" enctype="multipart/form-data" use:enhance={upload} class="flex flex-wrap items-center gap-2">
				<label class="type-caption text-fg-2">
					Or a file
					<input type="file" name="files" accept=".zip,.skill,.md,application/zip" class="type-caption text-fg-2" data-testid="skills-file" />
				</label>
				{#if needsConfirm && !written}
					<label class="flex items-center gap-2 type-caption text-fg-1">
						<input type="checkbox" name="confirmed" />
						I've read the warnings; add it anyway
					</label>
				{/if}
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
							{#if skill.plugin}
								<span class="type-caption text-fg-2" data-testid="skill-plugin">
									Added by the <a class="underline" href={`${base}/settings/plugins/${skill.plugin.id}`}>{skill.plugin.name}</a> plugin.
								</span>
							{/if}
						</div>
						<div class="flex shrink-0 items-center gap-2">
							<a
								href={`${base}/settings/skills/${skill.name}/download`}
								download={`${skill.name}.skill`}
								class="type-caption text-fg-1 underline"
								aria-label={`Download ${skill.name}`}
								data-testid="skill-download">Download</a
							>
							<form method="POST" action="?/delete" use:enhance={submit}>
								<input type="hidden" name="id" value={skill.id} />
								<Button type="submit" variant="destructive" size="sm" disabled={busy} aria-label={`Delete ${skill.name}`}>Delete</Button>
							</form>
						</div>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
</div>
