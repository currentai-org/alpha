// The skill one turn runs: a message that starts with /name loads the person's skill of that name into
// the system prompt, its SKILL.md instructions and its text files with it, so a model with no file
// tool can still fill the template the skill points at. Both turn paths (native.ts and the pipeline
// turn in index.ts) call this, and the input screen reads the same text (routes/chat/conversation/[id]),
// since a skill's instructions are the person's own system text, like Personalization.

import { flagEnabledOr } from "$lib/chat/server/flags";
import { logger } from "$lib/chat/server/logger";
import type { LoadedSkill } from "$lib/chat/types/Message";
import { invokedSkillName } from "$lib/chat/shared/skillBundle";

export const SKILLS_FLAG = "skills";

/** Whether skills exist on this deployment: the Settings page, its nav entry and the turn. */
export function skillsEnabled(): boolean {
	return flagEnabledOr(SKILLS_FLAG, () => false);
}

/** Characters of a skill one turn carries, SKILL.md and its text files together. */
export const SKILL_CHARS_PER_TURN = 20_000;

export type SkillForTurn = LoadedSkill & { text: string };

type Skill = { id: string; name: string; description: string; source: string; plugin?: string | null };
type File = { path: string; data: Buffer };

export type SkillDeps = {
	skillByName(userId: string, name: string): Promise<Skill | null>;
	skillFilesOf(userId: string, skillId: string): Promise<File[]>;
};

const defaultDeps: SkillDeps = {
	skillByName: async (u, n) => (await import("$lib/chat/server/db/skills")).skillByName(u, n),
	skillFilesOf: async (u, id) => (await import("$lib/chat/server/db/skills")).skillFilesOf(u, id),
};

/** A file is carried as text when it decodes as UTF-8 and holds no NUL; anything else is named only. */
function asText(data: Buffer): string | null {
	if (data.includes(0)) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch {
		return null;
	}
}

/**
 * The skill as the model reads it: in the system prompt after a leading /name, or as load_skill's result
 * when the model picked it by its description (catalog.ts). A closing tag inside the skill cannot end the
 * fence early.
 */
export function skillMessage(skill: Skill, files: readonly File[], how: "slash" | "description" = "slash"): string {
	const inert = (t: string) => t.replace(/<(\/?)(skill|skill_file)\b/gi, "&lt;$1$2");
	const attr = (t: string) => inert(t).replace(/"/g, "'");
	const lead =
		how === "slash"
			? `The person started this message with /${skill.name}, which runs their skill "${skill.name}".`
			: `This is the person's skill "${skill.name}", loaded because their message asks for what it does.`;
	const out = [
		`${lead} Follow its instructions for this message; where they point at one of the skill's files, use that file's text below.`,
		`<skill name="${attr(skill.name)}" description="${attr(skill.description)}">`,
	];
	// SKILL.md counts against the cap too: one longer than it is cut, and the model is told so.
	const source = inert(skill.source);
	const cut = source.length > SKILL_CHARS_PER_TURN;
	out.push(cut ? source.slice(0, SKILL_CHARS_PER_TURN) : source, "</skill>");
	if (cut) out.push(`SKILL.md is longer than ${SKILL_CHARS_PER_TURN} characters, so only its start is shown.`);
	let chars = Math.min(source.length, SKILL_CHARS_PER_TURN);
	const named: string[] = [];
	for (const f of files) {
		const raw = asText(f.data);
		const text = raw === null ? null : inert(raw);
		if (text === null || chars + text.length > SKILL_CHARS_PER_TURN) {
			named.push(f.path);
			continue;
		}
		chars += text.length;
		out.push(`<skill_file path="${attr(f.path)}">`, text, "</skill_file>");
	}
	if (named.length) out.push(`The skill also holds these files, not shown here: ${named.join(", ")}.`);
	return out.join("\n");
}

/**
 * The skill `message` invokes, for a signed-in person with skills on. Null when the message names no
 * skill or names one they don't have, so "/something" that isn't a skill goes through as typed. A
 * failed read leaves the turn without the skill rather than failing it, and is logged.
 */
export async function skillForTurn(locals: App.Locals | undefined, message: string, deps: SkillDeps = defaultDeps): Promise<SkillForTurn | null> {
	const user = locals?.user?._id?.toString();
	const name = invokedSkillName(message);
	if (!user || !name || !skillsEnabled()) return null;
	try {
		const skill = await deps.skillByName(user, name);
		if (!skill) return null;
		return { ...loadedSkill(skill), text: skillMessage(skill, await deps.skillFilesOf(user, skill.id)) };
	} catch (err) {
		logger.warn({ leg: "skills", err: err instanceof Error ? err.message : String(err) }, "[skills] read failed; the turn goes on without the skill");
		return null;
	}
}

/** How the note under the answer names this skill, with the plugin that added it when one did. */
export function loadedSkill(skill: Pick<Skill, "name" | "plugin">): LoadedSkill {
	return { name: skill.name, ...(skill.plugin ? { plugin: skill.plugin } : {}) };
}

/** The system prompt with the invoked skill after it, or unchanged when none. */
export function withSkill(prompt: string, skill: SkillForTurn | null): string {
	return skill ? `${prompt}\n\n${skill.text}` : prompt;
}
