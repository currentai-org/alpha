// A saved prompt is a skill: a person writes a name and the text in Settings → Skills, and this turns
// them into the SKILL.md an upload would carry, so one store, one check and one /name serve both.

import { dump } from "js-yaml";
import { MAX_SKILL_DESCRIPTION_CHARS, MAX_SKILL_NAME_CHARS } from "./skillBundle";

export type WrittenPrompt = { name: string; description: string; text: string };

/** The /name a typed title becomes: lowercase words joined by single hyphens ("Tidy email" → tidy-email). */
export function promptName(title: string): string {
	return title
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_SKILL_NAME_CHARS)
		.replace(/-+$/, "");
}

/** The SKILL.md for a written prompt. With no description, the text's first line stands in for one. */
export function promptSkillMd({ name, description, text }: WrittenPrompt): string {
	const body = text.replace(/\r\n?/g, "\n").trim();
	const firstLine = body.split("\n").find((l) => l.trim())?.trim() ?? "";
	const summary = (description.trim() || firstLine).replace(/\s+/g, " ").slice(0, MAX_SKILL_DESCRIPTION_CHARS);
	return `---\n${dump({ name: promptName(name), description: summary }, { lineWidth: -1 })}---\n\n${body}\n`;
}
