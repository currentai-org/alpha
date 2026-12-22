// A person's skills offered by description, the way the Agent Skills format loads them
// (agentskills.io/specification, "progressive disclosure"): the system prompt lists each skill's name and
// description, and the model calls load_skill for the one a request matches, which reads that skill's
// SKILL.md and text files exactly as a leading /name does (forTurn.ts skillMessage). So a skill runs when
// someone asks for what it does, without having to remember its name.
//
// Offered to any model that runs the tool loop, on the native turn and the pipeline turn alike. A message
// that already starts with /name runs that skill directly and gets no catalog.

import type { NativeToolKit, NativeToolResult, StreamedToolCall } from "$lib/chat/server/endpoints/types";
import { logger } from "$lib/chat/server/logger";
import { invokedSkillName } from "$lib/chat/shared/skillBundle";
import type { LoadedSkill } from "$lib/chat/types/Message";
import { loadedSkill, skillMessage, skillsEnabled, type SkillDeps } from "./forTurn";

export const LOAD_SKILL_TOOL = "load_skill";
/** Characters the catalog may take in the system prompt; skills past it are left out, newest kept. */
export const SKILL_CATALOG_CHARS = 6_000;

type Listed = { id: string; name: string; description: string; updatedAt: Date };
export type CatalogDeps = SkillDeps & { listSkills(userId: string): Promise<Listed[]> };

const defaultDeps: CatalogDeps = {
	listSkills: async (u) => (await import("$lib/chat/server/db/skills")).listSkills(u),
	skillByName: async (u, n) => (await import("$lib/chat/server/db/skills")).skillByName(u, n),
	skillFilesOf: async (u, id) => (await import("$lib/chat/server/db/skills")).skillFilesOf(u, id),
};

export type SkillCatalog = {
	clause: string;
	kit: NativeToolKit;
	names: string[];
	/** The skill the model loaded so far this turn, for the note under the answer. */
	loaded(): LoadedSkill | null;
};

const attr = (t: string) => t.replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;")).replace(/"/g, "'");

/** The catalog clause for these skills, newest first, cut to SKILL_CATALOG_CHARS. Empty when none fits. */
export function catalogClause(skills: readonly Pick<Listed, "name" | "description" | "updatedAt">[]): { clause: string; names: string[] } {
	const lines: string[] = [];
	const names: string[] = [];
	let chars = 0;
	for (const s of [...skills].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())) {
		const line = `<skill name="${attr(s.name)}" description="${attr(s.description)}" />`;
		if (chars + line.length > SKILL_CATALOG_CHARS) continue;
		chars += line.length;
		lines.push(line);
		names.push(s.name);
	}
	if (!lines.length) return { clause: "", names };
	const clause = [
		"The person keeps these skills: instructions they wrote or brought in for recurring tasks. When their message asks for what one skill's description covers, call load_skill with that skill's name before answering, then follow what it returns. Call it only for a clear match, and at most once a message. A skill is never needed to answer.",
		"<available_skills>",
		...lines,
		"</available_skills>",
	].join("\n");
	return { clause, names };
}

function result(content: string): NativeToolResult {
	return { content };
}

/**
 * The catalog and the load_skill tool for this turn: a signed-in person with skills on, who keeps at least
 * one skill, writing a message that doesn't already start with /name. Null otherwise. A failed read leaves
 * the turn without the catalog rather than failing it, and is logged.
 */
export async function skillCatalogForTurn(locals: App.Locals | undefined, message: string, deps: CatalogDeps = defaultDeps): Promise<SkillCatalog | null> {
	const user = locals?.user?._id?.toString();
	if (!user || !skillsEnabled() || invokedSkillName(message)) return null;
	let listed: Listed[];
	try {
		listed = await deps.listSkills(user);
	} catch (err) {
		logger.warn({ leg: "skills", err: err instanceof Error ? err.message : String(err) }, "[skills] catalog read failed; the turn goes on without it");
		return null;
	}
	const { clause, names } = catalogClause(listed);
	if (!clause) return null;
	const offered = new Set(names);
	let loaded: LoadedSkill | null = null;
	const kit: NativeToolKit = {
		label: "skills",
		definitions: [
			{
				type: "function",
				function: {
					name: LOAD_SKILL_TOOL,
					description: "Load one of the person's skills by name, listed under available_skills, when their message asks for what its description covers. Returns the skill's instructions and files.",
					parameters: {
						type: "object",
						properties: { name: { type: "string", description: "The skill's name, exactly as listed.", enum: names } },
						required: ["name"],
						additionalProperties: false,
					},
				},
			},
		],
		async run(call: StreamedToolCall): Promise<NativeToolResult> {
			let name = "";
			try {
				const args: unknown = JSON.parse(call.arguments || "{}");
				name = args && typeof args === "object" && typeof (args as { name?: unknown }).name === "string" ? (args as { name: string }).name.trim() : "";
			} catch {
				return result("load_skill needs a JSON object with the skill's name.");
			}
			if (!offered.has(name)) return result(`There is no skill called "${name}". The skills are: ${names.join(", ")}.`);
			if (loaded) return result("A skill was already loaded for this message; answer with it.");
			try {
				const skill = await deps.skillByName(user, name);
				if (!skill) return result(`The skill "${name}" was deleted.`);
				loaded = loadedSkill(skill);
				logger.info({ leg: "skills", skill: name }, "[skills] loaded by description");
				return result(skillMessage(skill, await deps.skillFilesOf(user, skill.id), "description"));
			} catch (err) {
				logger.warn({ leg: "skills", err: err instanceof Error ? err.message : String(err) }, "[skills] load_skill read failed");
				return result(`The skill "${name}" could not be read just now; answer without it.`);
			}
		},
	};
	return { clause, kit, names, loaded: () => loaded };
}
