import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { strToU8 } from "fflate";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { deleteSkill, listSkills, saveSkill, skillByName, skillFilesOf } from "$lib/chat/server/db/skills";
import { readSkillBundle } from "$lib/chat/shared/skillBundle";

const tag = Date.now().toString(16).slice(-8);
const alice = `ska${tag}`.padEnd(24, "0");
const bob = `skb${tag}`.padEnd(24, "0");

const bundle = (instructions: string, template: string) =>
	readSkillBundle([
		{ path: "SKILL.md", bytes: strToU8(`---\nname: meeting-notes\ndescription: Notes from a transcript.\n---\n${instructions}\n`) },
		{ path: "assets/template.md", bytes: strToU8(template) },
	]);

beforeEach(async () => {
	await getDb().insert(schema.users).values([{ id: alice, doc: {} }, { id: bob, doc: {} }]).onConflictDoNothing();
});
afterEach(async () => {
	// Skills and their files go with the account rows (on delete cascade).
	await getDb().delete(schema.users).where(inArray(schema.users.id, [alice, bob]));
});

describe("a person's skills are theirs alone", () => {
	it("another account can neither find, read the files of, nor delete a skill", async () => {
		const { skill } = await saveSkill(alice, bundle("Use the template.", "## Decisions"));
		expect(await skillByName(bob, "meeting-notes")).toBeNull();
		expect(await skillFilesOf(bob, skill.id)).toEqual([]);
		expect(await deleteSkill(bob, skill.id)).toBe(false);
		expect((await listSkills(alice)).map((s) => s.name)).toEqual(["meeting-notes"]);
	});

	it("uploading a skill again under its name replaces its text and its files", async () => {
		await saveSkill(alice, bundle("v1", "old"));
		const { skill, replaced } = await saveSkill(alice, bundle("v2", "new"));
		expect(replaced).toBe(true);
		expect((await listSkills(alice)).length).toBe(1);
		expect((await skillByName(alice, "meeting-notes"))?.source).toContain("v2");
		expect((await skillFilesOf(alice, skill.id)).map((f) => [f.path, f.data.toString()])).toEqual([["assets/template.md", "new"]]);
	});
});
