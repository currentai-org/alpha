import { error, fail, redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import { deleteSkill, listSkills, MAX_SKILLS, saveSkill, SkillStoreRefused } from "$lib/chat/server/db/skills";
import { pluginNames } from "$lib/chat/server/plugins/plugins";
import { skillsEnabled } from "$lib/chat/server/skills/forTurn";
import { checkSkill } from "$lib/chat/server/skills/importCheck";
import { MAX_SKILL_BUNDLE_BYTES, readSkillBundle, SkillRefused, type SkillBundle, type SkillFile } from "$lib/chat/shared/skillBundle";
import { promptName, promptSkillMd } from "$lib/chat/shared/promptSkill";
import type { Actions, PageServerLoad } from "./$types";

// Settings → Skills: the person's Agent Skills bundles, which a message starting with /name runs
// (skills/forTurn.ts). The same gate as the nav entry, so a visitor who has the URL anyway lands on Settings.
function owner(locals: App.Locals): string {
	const id = locals.user?._id?.toString();
	if (!id || !skillsEnabled()) redirect(302, `${base}/settings`);
	return id;
}

export const load: PageServerLoad = async ({ locals }) => {
	const userId = owner(locals);
	const skills = await listSkills(userId);
	const plugins = await pluginNames(userId, skills);
	return {
		skills: skills.map((s) => ({
			id: s.id,
			name: s.name,
			description: s.description,
			updatedAt: s.updatedAt.toISOString(),
			// The plugin that added it (Settings → Plugins), or null for one the person added.
			plugin: plugins.get(s.installedPluginId ?? "") ?? null,
		})),
		limits: { skills: MAX_SKILLS },
	};
};

/**
 * Checks and saves one bundle: anything that blocks refuses it; warnings hold it until the person
 * confirms. A refusal carries `back`, such as the prompt that was typed, so the form can show it again.
 */
async function add<B extends object>(userId: string, read: () => SkillBundle, confirmed: boolean, back: B) {
	try {
		const bundle = read();
		// The import check (skills/importCheck.ts): anything that blocks refuses the skill; warnings
		// hold it until the person ticks that they read them and sends it again.
		const findings = await checkSkill(bundle);
		if (findings.some((f) => f.level === "block"))
			return fail(400, { ...back, message: `/${bundle.name} was not added. Fix what is listed below and try again.`, findings });
		if (findings.length && !confirmed)
			return fail(400, { ...back, message: `Check /${bundle.name} before adding it. Tick the box and send it again to add it anyway.`, findings, needsConfirm: true });
		const { skill, replaced } = await saveSkill(userId, bundle);
		return { saved: { name: skill.name, replaced } };
	} catch (err) {
		if (err instanceof SkillRefused || err instanceof SkillStoreRefused) return fail(400, { ...back, message: err.message });
		throw err;
	}
}

export const actions: Actions = {
	// One upload: a .zip or .skill, a lone SKILL.md, or a folder's files. A folder's paths come in
	// `paths`, one per file in the same order, since a multipart file name loses its folder.
	upload: async ({ locals, request }) => {
		const userId = owner(locals);
		const form = await request.formData();
		const uploads = form.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
		const paths = form.getAll("paths").map(String);
		if (!uploads.length) return fail(400, { message: "Choose a skill folder, or a .zip, .skill or SKILL.md file." });
		if (uploads.reduce((n, f) => n + f.size, 0) > MAX_SKILL_BUNDLE_BYTES) return fail(400, { message: `A skill can be at most ${MAX_SKILL_BUNDLE_BYTES / 1024 / 1024} MB.` });
		const files: SkillFile[] = await Promise.all(uploads.map(async (f, i) => ({ path: paths[i] || f.name, bytes: new Uint8Array(await f.arrayBuffer()) })));
		return add(userId, () => readSkillBundle(files), form.get("confirmed") === "on", {});
	},
	// A prompt written on the page: a name and the text, saved as a skill whose SKILL.md is that text,
	// so it runs, exports and is checked exactly like an uploaded one.
	write: async ({ locals, request }) => {
		const userId = owner(locals);
		const form = await request.formData();
		const fields = { name: String(form.get("name") ?? ""), description: String(form.get("description") ?? ""), text: String(form.get("text") ?? "") };
		if (!promptName(fields.name)) return fail(400, { message: "Give the prompt a name with at least one letter or digit. You type it after / to use the prompt.", written: fields });
		if (!fields.text.trim()) return fail(400, { message: "Write the prompt's text.", written: fields });
		// A refused prompt comes back with what was typed, so nothing has to be written again.
		return add(userId, () => readSkillBundle([{ path: "SKILL.md", bytes: new TextEncoder().encode(promptSkillMd(fields)) }]), form.get("confirmed") === "on", { written: fields });
	},
	delete: async ({ locals, request }) => {
		const userId = owner(locals);
		const id = (await request.formData()).get("id");
		if (typeof id !== "string" || !(await deleteSkill(userId, id))) error(404, "No such skill");
		return { deleted: id };
	},
};
