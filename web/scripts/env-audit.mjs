#!/usr/bin/env node
// env-audit.mjs: every env key code under src/ reads must be declared in config/env-manifest.mjs.
//
// SvelteKit 3 exposes only the variables src/env.ts declares, and env.ts declares exactly the
// manifest's keys. A key the code reads but the manifest lacks therefore reads undefined at runtime,
// and the app quietly takes its fallback. This check fails on such a read before it merges.
//
// A read is one of the shapes the code uses: process.env.X, env.X, config.X, publicEnv.X/serverEnv.X,
// Reflect.get(config, "X"), config.get("X"), and a call to a local reader helper with a literal key
// (read("X"), readKey("X"), readNumber("X"), env("X"), cfg("X")). Keys seen only in *.spec.ts files are
// test toggles, and keys config/platform-noise.mjs names come from the platform; neither must be declared.
//
// Run:  node scripts/env-audit.mjs              fail (exit 1) on an undeclared read
//       node scripts/env-audit.mjs --self-test  prove the scan goes red on an undeclared read
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "([A-Z][A-Z0-9_]*)";
const QUOTED = `["'\`]${KEY}["'\`]`;
const READS = [
	new RegExp(`\\bprocess\\.env\\.${KEY}\\b`, "g"),
	new RegExp(`(?<![.\\w])env\\.${KEY}\\b`, "g"),
	new RegExp(`\\bconfig\\.${KEY}\\b`, "g"),
	new RegExp(`\\b(?:publicEnv|serverEnv)\\.${KEY}\\b`, "g"),
	new RegExp(`\\bReflect\\.get\\(\\s*config\\s*,\\s*${QUOTED}\\s*\\)`, "g"),
	new RegExp(`\\bconfig\\.get\\(\\s*${QUOTED}\\s*\\)`, "g"),
	new RegExp(`\\b(?:read[A-Za-z]*|env|cfg)\\(\\s*${QUOTED}(?:\\s*,\\s*${QUOTED})?\\s*[,)]`, "g"),
];

/** Keys `text` reads, skipping any match after a `//` on its line. Pure: the self-test calls it. */
export function readsIn(text) {
	const keys = new Set();
	for (const re of READS) {
		re.lastIndex = 0;
		for (let m = re.exec(text); m; m = re.exec(text)) {
			const lineStart = text.lastIndexOf("\n", m.index) + 1;
			if (text.slice(lineStart, m.index).includes("//")) continue;
			for (const key of m.slice(1).filter(Boolean)) if (key.length > 1) keys.add(key);
		}
	}
	return keys;
}

/** key → files reading it, for every key read outside *.spec.ts that is neither declared nor noise. */
export function undeclaredReads(files, declared, isNoise) {
	const found = new Map();
	for (const { path, text } of files) {
		if (/\.spec\.ts$/.test(path)) continue;
		for (const key of readsIn(text)) {
			if (declared.has(key) || isNoise(key)) continue;
			found.set(key, [...(found.get(key) ?? []), path]);
		}
	}
	return found;
}

function sourceFiles(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) {
			if (name !== "node_modules" && name !== ".svelte-kit") out.push(...sourceFiles(path));
		} else if (/\.(ts|js|mjs|svelte)$/.test(name)) {
			out.push({ path: relative(root, path), text: readFileSync(path, "utf8") });
		}
	}
	return out;
}

if (process.argv.includes("--self-test")) {
	const files = [
		{ path: "src/a.ts", text: 'const v = Reflect.get(config, "SELF_TEST_UNDECLARED");\nenv.SELF_TEST_DECLARED;' },
		{ path: "src/b.ts", text: '// Reflect.get(config, "SELF_TEST_COMMENTED")\nenv("SELF_TEST_HELPER");' },
		{ path: "src/a.spec.ts", text: "process.env.SELF_TEST_SPEC_ONLY;" },
	];
	const got = [...undeclaredReads(files, new Set(["SELF_TEST_DECLARED"]), () => false).keys()].sort();
	const want = ["SELF_TEST_HELPER", "SELF_TEST_UNDECLARED"];
	if (JSON.stringify(got) !== JSON.stringify(want)) {
		console.error(`env-audit self-test FAILED: wanted ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
		process.exit(1);
	}
	console.log("env-audit self-test ok: an undeclared read fails, a declared, commented or spec-only one does not");
	process.exit(0);
}

const { allKeys } = await import(resolve(root, "config/env-manifest.mjs"));
const { isPlatformNoise } = await import(resolve(root, "config/platform-noise.mjs"));
const declared = new Set(allKeys());
const files = sourceFiles(join(root, "src"));
const undeclared = undeclaredReads(files, declared, isPlatformNoise);

if (undeclared.size) {
	console.error(
		`env-audit: ${undeclared.size} key(s) read under web/src that web/config/env-manifest.mjs does not declare.\n` +
			"SvelteKit exposes only declared keys, so each reads undefined at runtime. Declare each in the manifest:"
	);
	for (const [key, paths] of [...undeclared].sort()) console.error(`  ${key}  (${[...new Set(paths)].join(", ")})`);
	process.exit(1);
}
console.log(`env-audit ok: every env key read in ${files.length} files under web/src is among the manifest's ${declared.size}`);
