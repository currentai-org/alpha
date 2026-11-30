#!/usr/bin/env node
// Writes README.md's "where each piece can run" table and deploy/features.tsv (what deploy/setup.sh
// reads, so it needs no JSON parser) from deploy/features.json, so neither can drift from the manifest.
//
//   node scripts/features-table.mjs --write   rewrite both
//   node scripts/features-table.mjs --check   exit 1 when either is stale or the manifest is malformed (default)
//
// It also refuses a measured number whose measured_by names no job in .github/workflows/selfhost.yml.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const at = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const MANIFEST = at("deploy/features.json");
const README = at("README.md");
const TSV = at("deploy/features.tsv");
const WORKFLOW = at(".github/workflows/selfhost.yml");
const BEGIN = "<!-- features-table:begin -->";
const END = "<!-- features-table:end -->";
const WHERE = { local: "this machine", cloud: "your cloud", saas: "a provider" };

const m = JSON.parse(readFileSync(MANIFEST, "utf8"));
const jobs = new Set([...readFileSync(WORKFLOW, "utf8").matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((x) => x[1]));

/** Every problem in the manifest, as sentences. */
function problems() {
	const out = [];
	const cite = (where, by) => {
		if (by === undefined) return out.push(`${where} states a number with no measured_by`);
		if (by === "unmeasured" || by === "in the base") return;
		const job = by.split(" ")[0];
		if (!jobs.has(job)) out.push(`${where}: measured_by names "${job}", which is no job in selfhost.yml`);
	};
	cite("base", m.base.measured_by);
	for (const b of m.boxes) cite(`box "${b.what}"`, b.measured_by);
	const ids = new Set();
	for (const f of m.features) {
		if (ids.has(f.id)) out.push(`feature ${f.id} appears twice`);
		ids.add(f.id);
		if (!f.off) out.push(`${f.id} has no off effect`);
		if (f.needs && !m.features.some((g) => g.id === f.needs)) out.push(`${f.id} needs unknown ${f.needs}`);
		for (const p of f.placements) {
			const where = `${f.id}/${p.id}`;
			if (!WHERE[p.where]) out.push(`${where}: where is local, cloud or saas`);
			for (const k of ["what", "money", "data", "open", "setup"]) if (!p[k]) out.push(`${where} has no ${k}`);
			for (const k of p.keys ?? []) if (!m.accounts[k]) out.push(`${where}: account "${k}" is not in accounts`);
			if (p.ram_gb !== undefined || p.cpus !== undefined || p.where === "local") cite(where, p.measured_by);
			if (/[\t\n]/.test(JSON.stringify(p))) out.push(`${where} holds a tab or newline`);
		}
	}
	return out;
}

const adds = (p) => {
	if (p.where !== "local") return "nothing here";
	if (p.measured_by === "in the base") return "in the base";
	const size = [p.ram_gb !== undefined && `${p.ram_gb} GB`, p.cpus && `${p.cpus} CPUs`].filter(Boolean).join(", ");
	const by = p.measured_by === "unmeasured" ? "unmeasured" : `\`${p.measured_by.split(" ")[0]}\``;
	return size ? `${size} (${by})` : by;
};
const needs = (p) => (p.keys?.length ? p.keys.map((k) => m.accounts[k]).join("; ") : "nothing");
const setup = (p) => (p.setup === "setup.sh" ? "`setup.sh`" : p.setup === "setup.sh, if chosen" ? "`setup.sh`, if chosen" : p.setup.replace(/\b([A-Z][A-Z0-9_]{2,})\b/g, "`$1`"));

function renderTable() {
	const rows = [
		`The base, ${m.base.what.toLowerCase()}, needs ${m.base.ram_gb} GB, ${m.base.cpus} CPUs and about ${m.base.disk_gb} GB of disk (\`${m.base.measured_by.split(" ")[0]}\`). Each choice below adds what its column says; a number names the CI job in \`.github/workflows/selfhost.yml\` that measures it.`,
		"",
		"| Piece | Where | Choice | Adds here | Needs | Costs | Your data | Openness | Set by |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
	];
	for (const f of m.features) {
		rows.push(`| **${f.name}** | off | | | | | ${f.required ? "required" : f.off} | | |`);
		for (const p of f.placements) {
			const data = p.short ? `${p.data}. ${p.short}` : p.data;
			rows.push(`| | ${WHERE[p.where]} | ${p.what} | ${adds(p)} | ${needs(p)} | ${p.money} | ${data} | ${p.open} | ${setup(p)} |`);
		}
		for (const [k, w] of [["no_local", "this machine"], ["no_saas", "a provider"]])
			if (f[k]) rows.push(`| | ${w} | none | | | | ${f[k]} | | |`);
	}
	rows.push("", "Measured together:", "");
	for (const b of m.boxes) rows.push(`- ${b.what} fit ${b.fits} (\`${b.measured_by.split(" ")[0]}\`).`);
	return rows.join("\n");
}

function renderTsv() {
	const cols = ["feature", "name", "required", "needs", "off", "placement", "where", "what", "ram_mb", "cpus", "keys", "accounts", "leaves", "money", "data", "open", "setup", "short"];
	const lines = [`# GENERATED from deploy/features.json by web/scripts/features-table.mjs; do not edit. ${cols.join(" ")}`];
	for (const f of m.features)
		for (const p of f.placements) {
			const leaves = p.where !== "local" || p.leaves === true ? 1 : 0;
			lines.push(
				[f.id, f.name, f.required ? 1 : 0, f.needs ?? "-", f.off, p.id, p.where, p.what,
					Math.round((p.ram_gb ?? 0) * 1024), p.cpus ?? 0, (p.keys ?? []).join(",") || "-", needs(p), leaves,
					p.money, p.data, p.open, p.setup, p.short ?? "-"].join("\t")
			);
		}
	return `${lines.join("\n")}\n`;
}

function withTable(readme, table) {
	const i = readme.indexOf(BEGIN);
	const j = readme.indexOf(END);
	if (i < 0 || j < i) throw new Error(`README.md needs ${BEGIN} and ${END} around the features table`);
	return `${readme.slice(0, i + BEGIN.length)}\n${table}\n${readme.slice(j)}`;
}

const bad = problems();
if (bad.length) {
	console.error(`deploy/features.json:\n- ${bad.join("\n- ")}`);
	process.exit(1);
}
const write = process.argv.includes("--write");
const want = [
	[README, withTable(readFileSync(README, "utf8"), renderTable())],
	[TSV, renderTsv()],
];
const stale = want.filter(([p, text]) => {
	let have = "";
	try {
		have = readFileSync(p, "utf8");
	} catch {}
	return have !== text;
});
if (!stale.length) console.log(`README.md and deploy/features.tsv match deploy/features.json (${m.features.length} pieces)`);
else if (write) {
	for (const [p, text] of stale) writeFileSync(p, text);
	console.log(`rewrote ${stale.map(([p]) => p.split("/").slice(-2).join("/")).join(" and ")}`);
} else {
	console.error("README.md's features table or deploy/features.tsv is stale: run `pnpm features:table:write` in web/ and commit the result");
	process.exit(1);
}
