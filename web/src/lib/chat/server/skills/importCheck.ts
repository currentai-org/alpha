// The check every uploaded skill passes before it is saved (Settings → Skills). It looks for what a
// person reading the skill could not see or would not expect to carry: characters that hide or reorder
// text, keys, and shell lines that would do damage if someone ran them. Each finding names the file,
// the line and an excerpt with hidden characters shown, so the person sees what was found.
//
// It is a hygiene check: a determined author can write a harmful skill this passes. Two
// things carry the real weight. Nothing in a skill is ever run (scripts and `allowed-tools` stay
// text), and the turn's input screen reads an invoked skill like any other input (withInvokedSkill).
// So there is no list of override phrasings here: that would be an English-only guess at intent.
//
// Keys are found by secretlint's recommended rules (MIT), the maintained scanner with a string API.

import { lintSource } from "@secretlint/core";
import { creator as recommendedSecretRules } from "@secretlint/secretlint-rule-preset-recommend";
import { SKILL_FILE, type SkillBundle } from "$lib/chat/shared/skillBundle";

type FindingLevel = "block" | "warn";
export type Finding = { level: FindingLevel; rule: string; file: string; line: number; excerpt: string; why: string };

/** Unicode tag characters: invisible, and read by models as text. */
const TAG = /[\u{E0000}-\u{E007F}]/u;
/** Embedding, override and isolate controls, which reorder how a line reads on screen. */
const BIDI = /[\u202A-\u202E\u2066-\u2069]/;
/** Other format characters. ZWJ and ZWNJ are left out: emoji sequences and Persian or Indic words need them. */
const FORMAT = /(?![\u200C\u200D])[\p{Cf}]/u;

/** Shell lines that would do damage or run code fetched from elsewhere, if anyone ran them. */
const RISKY_SHELL: { rule: string; re: RegExp; why: string }[] = [
	{ rule: "fetch-and-run", re: /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, why: "runs a script downloaded from the internet" },
	{ rule: "fetch-and-run", re: /\b(ba|z)?sh\s+<\(\s*(curl|wget)\b/, why: "runs a script downloaded from the internet" },
	{ rule: "decode-and-run", re: /\bbase64\s+(-d|--decode)\b[^\n]*\|\s*(ba|z)?sh\b/, why: "runs hidden, encoded commands" },
	{ rule: "recursive-delete", re: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b/, why: "deletes files recursively without asking" },
	{ rule: "sudo", re: /(^|[\s;&|(])sudo\s/, why: "runs a command with administrator rights" },
	{ rule: "world-writable", re: /\bchmod\s+(-R\s+)?0?777\b/, why: "lets anyone change the files" },
];

/** The line with hidden characters written out (⟦U+E0041⟧), cut to a readable length around `at`. */
function excerpt(line: string, at = 0): string {
	const visible = (s: string) =>
		[...s].map((c) => (TAG.test(c) || BIDI.test(c) || FORMAT.test(c) ? `⟦U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧` : c)).join("");
	const start = Math.max(0, at - 40);
	const cut = line.slice(start, start + 120);
	return `${start > 0 ? "…" : ""}${visible(cut)}${start + 120 < line.length ? "…" : ""}`;
}

function textFiles(bundle: SkillBundle): { path: string; text: string }[] {
	const out = [{ path: SKILL_FILE, text: bundle.source }];
	for (const f of bundle.files) {
		if (f.bytes.includes(0)) continue;
		try {
			out.push({ path: f.path, text: new TextDecoder("utf-8", { fatal: true }).decode(f.bytes) });
		} catch {
			// Not text: nothing here reads it, and the turn names it without carrying it.
		}
	}
	return out;
}

function characterFindings(path: string, text: string): Finding[] {
	const out: Finding[] = [];
	text.split("\n").forEach((line, i) => {
		const body = i === 0 ? line.replace(/^\uFEFF/, "") : line;
		const tag = body.search(TAG);
		const bidi = body.search(BIDI);
		const format = body.search(FORMAT);
		if (tag >= 0) out.push({ level: "block", rule: "hidden-tag-characters", file: path, line: i + 1, excerpt: excerpt(body, tag), why: "holds invisible tag characters, which a model reads as text you can't see" });
		if (bidi >= 0) out.push({ level: "block", rule: "bidi-control", file: path, line: i + 1, excerpt: excerpt(body, bidi), why: "holds a direction control that makes the line read differently from what it says" });
		if (format >= 0 && tag < 0 && bidi < 0) out.push({ level: "warn", rule: "invisible-character", file: path, line: i + 1, excerpt: excerpt(body, format), why: "holds an invisible character" });
	});
	return out;
}

function shellFindings(path: string, text: string): Finding[] {
	const out: Finding[] = [];
	text.split("\n").forEach((line, i) => {
		const hit = RISKY_SHELL.find((r) => r.re.test(line));
		if (hit) out.push({ level: "warn", rule: hit.rule, file: path, line: i + 1, excerpt: excerpt(line, line.search(hit.re)), why: hit.why });
	});
	return out;
}

async function keyFindings(path: string, text: string): Promise<Finding[]> {
	const result = await lintSource({
		source: { filePath: path, content: text, contentType: "text" },
		options: { config: { rules: [{ id: "@secretlint/secretlint-rule-preset-recommend", rule: recommendedSecretRules }] } },
	});
	const lines = text.split("\n");
	return result.messages.map((m) => {
		const line = m.loc.start.line;
		// The key itself is never echoed back: the excerpt keeps its first four characters.
		const raw = lines[line - 1] ?? "";
		const col = m.loc.start.column;
		const masked = raw.slice(0, col + 4) + "…";
		return { level: "block", rule: "key", file: path, line, excerpt: excerpt(masked, col), why: `looks like a live key (${m.ruleId.replace("@secretlint/secretlint-rule-", "")}); take it out before sharing the skill` };
	});
}

/** Every finding in the bundle, SKILL.md first, then its files in path order. */
export async function checkSkill(bundle: SkillBundle): Promise<Finding[]> {
	const out: Finding[] = [];
	for (const { path, text } of textFiles(bundle)) {
		out.push(...characterFindings(path, text), ...(await keyFindings(path, text)), ...shellFindings(path, text));
	}
	return out;
}
