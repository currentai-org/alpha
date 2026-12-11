import { describe, expect, it } from "vitest";
import { promptName, promptSkillMd } from "./promptSkill";
import { readSkillBundle } from "./skillBundle";

const read = (md: string) => readSkillBundle([{ path: "SKILL.md", bytes: new TextEncoder().encode(md) }]);

describe("a written prompt saved as a skill", () => {
	it("turns a typed title into the /name a message types", () => {
		expect(promptName("Tidy email")).toBe("tidy-email");
		expect(promptName("  Résumé: review!! ")).toBe("resume-review");
		expect(promptName("¿?")).toBe("");
		expect(promptName("x".repeat(70) + " y")).toHaveLength(64);
	});

	it("reads back as a skill whose instructions are the prompt's text", () => {
		const bundle = read(promptSkillMd({ name: "Tidy email", description: "", text: "Rewrite this warmly.\r\nKeep every date." }));
		expect(bundle.name).toBe("tidy-email");
		expect(bundle.body).toBe("Rewrite this warmly.\nKeep every date.");
		expect(bundle.description).toBe("Rewrite this warmly.");
		expect(bundle.files).toEqual([]);
	});

	it("keeps a description holding YAML's own characters as text", () => {
		const description = "Use when: a reply needs # tidying --- or 'quotes'";
		const bundle = read(promptSkillMd({ name: "quote", description, text: "Body" }));
		expect(bundle.description).toBe(description);
		expect(bundle.body).toBe("Body");
	});
});
