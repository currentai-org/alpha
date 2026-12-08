import { error, fail, redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import { deleteSkill, listSkills, MAX_SKILLS, saveSkill, SkillStoreRefused } from "$lib/chat/server/db/skills";
import { skillsEnabled } from "$lib/chat/server/skills/forTurn";
import { checkSkill } from "$lib/chat/server/skills/importCheck";
import { MAX_SKILL_BUNDLE_BYTES, readSkillBundle, SkillRefused, type SkillFile } from "$lib/chat/shared/skillBundle";
import type { Actions, PageServerLoad } from "./$types";

// Settings → Skills: the person's Agent Skills bundles, which a message starting with /name runs
// (skills/forTurn.ts). The same gate as the nav entry, so a visitor who has the URL anyway lands on Settings.
function owner(locals: App.Locals): string {
	const id = locals.user?._id?.toString();
	if (!id || !skillsEnabled()) redirect(302, `${base}/settings`);
	return id;
}

export const load: PageServerLoad = async ({ locals }) => {
	const skills = await listSkills(owner(locals));
	return {
		skills: skills.map((s) => ({ id: s.id, name: s.name, description: s.description, updatedAt: s.updatedAt.toISOString() })),
		limits: { skills: MAX_SKILLS },
	};
};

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
		try {
			const bundle = readSkillBundle(files);
			// The import check (skills/importCheck.ts): anything that blocks refuses the upload; warnings
			// hold it until the person ticks that they read them and uploads again.
			const findings = await checkSkill(bundle);
			if (findings.some((f) => f.level === "block"))
				return fail(400, { message: `/${bundle.name} was not added. Fix what is listed below and upload it again.`, findings });
			if (findings.length && form.get("confirmed") !== "on")
				return fail(400, { message: `Check /${bundle.name} before adding it. Tick the box and upload again to add it anyway.`, findings, needsConfirm: true });
			const { skill, replaced } = await saveSkill(userId, bundle);
			return { saved: { name: skill.name, replaced } };
		} catch (err) {
			if (err instanceof SkillRefused || err instanceof SkillStoreRefused) return fail(400, { message: err.message });
			throw err;
		}
	},
	delete: async ({ locals, request }) => {
		const userId = owner(locals);
		const id = (await request.formData()).get("id");
		if (typeof id !== "string" || !(await deleteSkill(userId, id))) error(404, "No such skill");
		return { deleted: id };
	},
};
