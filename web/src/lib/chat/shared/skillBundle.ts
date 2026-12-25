// A skill bundle in the published Agent Skills format (agentskills.io/specification): a folder whose
// SKILL.md opens with YAML frontmatter (`name`, `description`) and whose body is the instructions,
// beside any supporting files (templates, references). Other assistants read and write the same
// folder, which is what lets a person bring a skill in and take it away again.
//
// This reads a bundle from a ZIP (`.zip` or `.skill`), from a folder's files, or from a lone SKILL.md,
// and keeps SKILL.md's text exactly as uploaded, so the export can hand back the same file. It runs in
// the browser and on the server: js-yaml and fflate, nothing from Node.
//
// Loading is lenient where the spec says to be: a name that does not match its folder still loads.
// It is strict where Alpha depends on the field: the name is the slash command, so it must be one
// word of lowercase letters, digits and hyphens.

import { load as loadYaml } from "js-yaml";
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";

export const SKILL_FILE = "SKILL.md";
/** The spec's own limits for the two required fields. */
export const MAX_SKILL_NAME_CHARS = 64;
export const MAX_SKILL_DESCRIPTION_CHARS = 1024;
/** Files one skill may carry beside SKILL.md, the count another assistant's skills allow. */
export const MAX_SKILL_FILES = 200;
/** SKILL.md itself: the spec recommends under 500 lines, so this is far past any real one. */
export const MAX_SKILL_MD_BYTES = 256 * 1024;
/** One supporting file, and all of them together. */
export const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SKILL_BUNDLE_BYTES = 10 * 1024 * 1024;

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export type SkillFile = { path: string; bytes: Uint8Array };

export type ParsedSkill = {
	name: string;
	description: string;
	/** The instructions: SKILL.md after its frontmatter. */
	body: string;
	/** Every frontmatter field, `name` and `description` included, as the file had them. */
	frontmatter: Record<string, unknown>;
	/** SKILL.md exactly as uploaded. */
	source: string;
};

export type SkillBundle = ParsedSkill & { files: SkillFile[] };

/** Why a bundle was refused, in words the Skills page shows as they are. */
export class SkillRefused extends Error {}

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Reads SKILL.md's text. Refuses one without frontmatter, a name Alpha can't use as a command, or no description. */
export function parseSkillMd(source: string): ParsedSkill {
	const match = FRONTMATTER.exec(source);
	if (!match) throw new SkillRefused("SKILL.md has to start with a --- frontmatter block holding name and description.");
	let data: unknown;
	try {
		data = loadYaml(match[1]);
	} catch (err) {
		throw new SkillRefused(`SKILL.md's frontmatter is not valid YAML: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) throw new SkillRefused("SKILL.md's frontmatter has to be a list of fields such as name: and description:.");
	const frontmatter = data as Record<string, unknown>;
	const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
	const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
	if (!name) throw new SkillRefused("SKILL.md needs a name: field.");
	if (name.length > MAX_SKILL_NAME_CHARS || !NAME.test(name))
		throw new SkillRefused(`The name "${name.slice(0, MAX_SKILL_NAME_CHARS)}" has to be lowercase letters, digits and single hyphens, at most ${MAX_SKILL_NAME_CHARS} characters, since you type it as /${name}.`);
	if (!description) throw new SkillRefused("SKILL.md needs a description: field saying what the skill does and when to use it.");
	if (description.length > MAX_SKILL_DESCRIPTION_CHARS) throw new SkillRefused(`The description can be at most ${MAX_SKILL_DESCRIPTION_CHARS} characters.`);
	return { name, description, body: source.slice(match[0].length).trim(), frontmatter, source };
}

/** A bundle path made relative and checked: no absolute path, no `..`, no empty part. Null when unsafe. */
function cleanPath(raw: string): string | null {
	const parts = raw.replace(/\\/g, "/").split("/");
	if (parts[0] === "") return null;
	if (parts.some((p) => p === ".." || p === "")) return null;
	return parts.filter((p) => p !== ".").join("/") || null;
}

const isZip = (b: Uint8Array) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/** The files inside a ZIP, refusing one that would unpack past the limits. Folders and OS clutter are dropped. */
export function unzipSkill(bytes: Uint8Array): SkillFile[] {
	let total = 0;
	let refusal: string | undefined;
	let entries: Record<string, Uint8Array>;
	try {
		entries = unzipSync(bytes, {
			filter: (f) => {
				if (refusal || f.name.endsWith("/") || f.name.startsWith("__MACOSX/") || f.name.split("/").pop() === ".DS_Store") return false;
				total += f.originalSize;
				if (f.originalSize > MAX_SKILL_FILE_BYTES && !f.name.endsWith(SKILL_FILE)) refusal = `${f.name} is larger than ${MAX_SKILL_FILE_BYTES / 1024 / 1024} MB.`;
				else if (total > MAX_SKILL_BUNDLE_BYTES) refusal = `The skill unpacks to more than ${MAX_SKILL_BUNDLE_BYTES / 1024 / 1024} MB.`;
				return !refusal;
			},
		});
	} catch {
		throw new SkillRefused("That ZIP could not be read.");
	}
	if (refusal) throw new SkillRefused(refusal);
	return Object.entries(entries).map(([path, b]) => ({ path, bytes: b }));
}

/**
 * The skill in a set of uploaded files: a ZIP or `.skill` (one file), a lone SKILL.md, or a folder's
 * files with their paths. SKILL.md may sit at the top or inside one folder (how a zipped folder
 * arrives); its folder becomes the root, and files outside it are not part of the skill.
 */
export function readSkillBundle(uploaded: readonly SkillFile[]): SkillBundle {
	let files = uploaded.length === 1 && isZip(uploaded[0].bytes) ? unzipSkill(uploaded[0].bytes) : [...uploaded];
	if (files.length === 1 && !files[0].path.includes("/") && files[0].path !== SKILL_FILE) files = [{ path: SKILL_FILE, bytes: files[0].bytes }];
	const clean: SkillFile[] = [];
	for (const f of files) {
		const path = cleanPath(f.path);
		if (!path) throw new SkillRefused(`The path "${f.path}" points outside the skill's folder.`);
		clean.push({ path, bytes: f.bytes });
	}
	const candidates = clean.filter((f) => f.path === SKILL_FILE || f.path.endsWith(`/${SKILL_FILE}`)).sort((a, b) => a.path.split("/").length - b.path.split("/").length);
	const skillMd = candidates[0];
	if (!skillMd) throw new SkillRefused("No SKILL.md in that upload. A skill is a folder with a SKILL.md at its top.");
	if (skillMd.path.split("/").length > 2) throw new SkillRefused("SKILL.md has to be at the top of the skill's folder.");
	if (skillMd.bytes.length > MAX_SKILL_MD_BYTES) throw new SkillRefused(`SKILL.md is larger than ${MAX_SKILL_MD_BYTES / 1024} KB.`);
	const root = skillMd.path.slice(0, -SKILL_FILE.length);
	const rest = clean.filter((f) => f !== skillMd && f.path.startsWith(root)).map((f) => ({ path: f.path.slice(root.length), bytes: f.bytes }));
	if (rest.length > MAX_SKILL_FILES) throw new SkillRefused(`A skill can carry at most ${MAX_SKILL_FILES} files beside SKILL.md.`);
	let total = skillMd.bytes.length;
	for (const f of rest) {
		if (f.bytes.length > MAX_SKILL_FILE_BYTES) throw new SkillRefused(`${f.path} is larger than ${MAX_SKILL_FILE_BYTES / 1024 / 1024} MB.`);
		total += f.bytes.length;
	}
	if (total > MAX_SKILL_BUNDLE_BYTES) throw new SkillRefused(`The skill is larger than ${MAX_SKILL_BUNDLE_BYTES / 1024 / 1024} MB.`);
	return { ...parseSkillMd(strFromU8(skillMd.bytes)), files: rest.sort((a, b) => a.path.localeCompare(b.path)) };
}

/**
 * The skill as a `.skill` file: a ZIP holding one folder named for the skill, with SKILL.md exactly as
 * it was uploaded and every file beside it. readSkillBundle reads it back to the same skill, and other
 * assistants that take a zipped skill folder read it as well. Every entry carries the same fixed date,
 * so one skill always zips to the same bytes.
 */
export function zipSkill(skill: { name: string; source: string; files: readonly SkillFile[] }): Uint8Array {
	const mtime = new Date(Date.UTC(2000, 0, 1));
	const entries: Zippable = { [`${skill.name}/${SKILL_FILE}`]: [strToU8(skill.source), { mtime }] };
	for (const f of skill.files) entries[`${skill.name}/${f.path}`] = [f.bytes, { mtime }];
	return zipSync(entries, { level: 6 });
}

/** `/name rest` at the start of a message: the skill it invokes, or null. */
export function invokedSkillName(message: string): string | null {
	const m = /^\s*\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/.exec(message);
	return m && m[1].length <= MAX_SKILL_NAME_CHARS ? m[1] : null;
}
