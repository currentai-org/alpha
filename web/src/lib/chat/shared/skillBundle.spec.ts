import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { invokedSkillName, parseSkillMd, readSkillBundle, SkillRefused } from "./skillBundle";

const SKILL_MD = `---
name: meeting-notes
description: Turns a pasted transcript into meeting notes. Use when someone pastes a call transcript.
license: Apache-2.0
---

# Meeting notes

Fill assets/template.md with the decisions and owners.
`;
const TEMPLATE = "## Decisions\n\n## Owners\n";

describe("parseSkillMd reads the Agent Skills frontmatter", () => {
	it("keeps name, description, extra fields and the body, and SKILL.md byte for byte", () => {
		const s = parseSkillMd(SKILL_MD);
		expect(s.name).toBe("meeting-notes");
		expect(s.description).toMatch(/^Turns a pasted transcript/);
		expect(s.frontmatter.license).toBe("Apache-2.0");
		expect(s.body).toBe("# Meeting notes\n\nFill assets/template.md with the decisions and owners.");
		expect(s.source).toBe(SKILL_MD);
	});

	it("refuses a name that can't be typed as a slash command", () => {
		expect(() => parseSkillMd(SKILL_MD.replace("meeting-notes", "Meeting Notes"))).toThrow(SkillRefused);
	});

	it("refuses a file with no description or no frontmatter", () => {
		expect(() => parseSkillMd(SKILL_MD.replace(/description:.*\n/, ""))).toThrow(/description/);
		expect(() => parseSkillMd("# just markdown")).toThrow(/frontmatter/);
	});
});

describe("readSkillBundle takes a folder, a ZIP or a lone SKILL.md", () => {
	it("reads a folder's files with SKILL.md and a template inside one top folder", () => {
		const b = readSkillBundle([
			{ path: "meeting-notes/SKILL.md", bytes: strToU8(SKILL_MD) },
			{ path: "meeting-notes/assets/template.md", bytes: strToU8(TEMPLATE) },
		]);
		expect(b.name).toBe("meeting-notes");
		expect(b.files.map((f) => f.path)).toEqual(["assets/template.md"]);
	});

	it("reads the same folder zipped, ignoring macOS clutter", () => {
		const zip = zipSync({
			"meeting-notes/SKILL.md": strToU8(SKILL_MD),
			"meeting-notes/assets/template.md": strToU8(TEMPLATE),
			"__MACOSX/meeting-notes/._SKILL.md": strToU8("x"),
		});
		const b = readSkillBundle([{ path: "meeting-notes.skill", bytes: zip }]);
		expect(b.files.map((f) => [f.path, new TextDecoder().decode(f.bytes)])).toEqual([["assets/template.md", TEMPLATE]]);
	});

	it("reads a lone SKILL.md whatever the upload was called", () => {
		expect(readSkillBundle([{ path: "skill (1).md", bytes: strToU8(SKILL_MD) }]).files).toEqual([]);
	});

	it("refuses a path that climbs out of the folder, and an upload with no SKILL.md", () => {
		expect(() =>
			readSkillBundle([
				{ path: "SKILL.md", bytes: strToU8(SKILL_MD) },
				{ path: "../etc/passwd", bytes: strToU8("x") },
			])
		).toThrow(/outside/);
		expect(() => readSkillBundle([{ path: "a/README.md", bytes: strToU8("x") }, { path: "a/b.md", bytes: strToU8("y") }])).toThrow(/No SKILL.md/);
	});
});

describe("invokedSkillName reads a leading /name", () => {
	it("finds the command at the start of the message only", () => {
		expect(invokedSkillName("/meeting-notes here is the transcript")).toBe("meeting-notes");
		expect(invokedSkillName("/meeting-notes")).toBe("meeting-notes");
		expect(invokedSkillName("please /meeting-notes")).toBeNull();
		expect(invokedSkillName("/usr/bin is a path")).toBeNull();
	});
});
