// A person's skills: SKILL.md bundles they upload in Settings → Skills (shared/skillBundle.ts reads
// them). Every read and write here is scoped to one owner, so no call can reach another account's
// skills by id or name alone.

import { and, asc, eq, getTableColumns, sql } from "drizzle-orm";
import { getDb } from "./client";
import { newId } from "./ids";
import { installedPlugins, skillFiles, skills, type SkillRow } from "./schema";
import type { SkillBundle } from "$lib/chat/shared/skillBundle";

export type { SkillRow };

/** Skills one account may keep. */
export const MAX_SKILLS = 100;

export type StoredSkillFile = { path: string; data: Buffer };

/** Why a skill was refused, in words the Skills page shows as they are. */
export class SkillStoreRefused extends Error {}

/** The owner's skills, oldest first. */
export async function listSkills(userId: string): Promise<SkillRow[]> {
	return getDb().select().from(skills).where(eq(skills.userId, userId)).orderBy(asc(skills.createdAt), asc(skills.id));
}

/** The owner's skill called `name`, with the name of the plugin that added it when one did, or null. */
export async function skillByName(userId: string, name: string): Promise<(SkillRow & { plugin: string | null }) | null> {
	const [row] = await getDb()
		.select({ ...getTableColumns(skills), plugin: sql<string | null>`${installedPlugins.manifest}->>'displayName'` })
		.from(skills)
		.leftJoin(installedPlugins, eq(installedPlugins.id, skills.installedPluginId))
		.where(and(eq(skills.userId, userId), eq(skills.name, name)))
		.limit(1);
	return row ?? null;
}

/** The files of a skill the owner holds, by path; empty when they hold no such skill. */
export async function skillFilesOf(userId: string, skillId: string): Promise<StoredSkillFile[]> {
	return getDb()
		.select({ path: skillFiles.path, data: skillFiles.data })
		.from(skillFiles)
		.innerJoin(skills, eq(skills.id, skillFiles.skillId))
		.where(and(eq(skills.id, skillId), eq(skills.userId, userId)))
		.orderBy(asc(skillFiles.path));
}

/**
 * Adds the bundle as the owner's skill, or replaces the one already called by its name, files and
 * all: uploading a skill again is how a person updates it. Says which it did.
 */
export async function saveSkill(userId: string, bundle: SkillBundle): Promise<{ skill: SkillRow; replaced: boolean }> {
	return getDb().transaction(async (tx) => {
		const [existing] = await tx
			.select({ id: skills.id })
			.from(skills)
			.where(and(eq(skills.userId, userId), eq(skills.name, bundle.name)))
			.limit(1);
		if (!existing) {
			const count = await tx.$count(skills, eq(skills.userId, userId));
			if (count >= MAX_SKILLS) throw new SkillStoreRefused(`You can keep at most ${MAX_SKILLS} skills. Delete one to add another.`);
		}
		const fields = { name: bundle.name, description: bundle.description, source: bundle.source };
		// Replacing a plugin's skill makes it the person's own, so uninstalling the plugin leaves it alone.
		// An upsert on (user, name), so two uploads of the same new skill at once both land as one skill.
		const [skill] = await tx
			.insert(skills)
			.values({ id: newId(), userId, ...fields })
			.onConflictDoUpdate({ target: [skills.userId, skills.name], set: { ...fields, installedPluginId: null, updatedAt: new Date() } })
			.returning();
		await tx.delete(skillFiles).where(eq(skillFiles.skillId, skill.id));
		if (bundle.files.length)
			await tx.insert(skillFiles).values(bundle.files.map((f) => ({ skillId: skill.id, path: f.path, data: Buffer.from(f.bytes) })));
		return { skill, replaced: Boolean(existing) };
	});
}

/** Deletes the owner's skill and its files; false when they have no skill with that id. */
export async function deleteSkill(userId: string, id: string): Promise<boolean> {
	const rows = await getDb()
		.delete(skills)
		.where(and(eq(skills.id, id), eq(skills.userId, userId)))
		.returning({ id: skills.id });
	return rows.length > 0;
}
