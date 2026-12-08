#!/usr/bin/env node
// Writes README.md's "where each piece can run" table, its preset levels table (what each preset needs and
// what leaves the machine), and deploy/features.tsv (what deploy/setup.sh
// reads, so it needs no JSON parser) from deploy/features.json, so neither can drift from the manifest.
// The same goes for the presets: deploy/README.md's presets table and deploy/presets.tsv, which setup.sh
// reads for ALPHA_PRESET.
//
//   node scripts/features-table.mjs --write   rewrite them all
//   node scripts/features-table.mjs --check   exit 1 naming each stale table or file, or when the manifest is malformed (default)
//
// It also refuses a measured number whose measured_by names no job in .github/workflows/selfhost.yml.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const at = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const MANIFEST = at("deploy/features.json");
const README = at("README.md");
const TSV = at("deploy/features.tsv");
const DEPLOY_README = at("deploy/README.md");
const PRESETS_TSV = at("deploy/presets.tsv");
const PRESETS_BEGIN = "<!-- presets-table:begin -->";
const PRESETS_END = "<!-- presets-table:end -->";
const WORKFLOW = at(".github/workflows/selfhost.yml");
const BEGIN = "<!-- features-table:begin -->";
const END = "<!-- features-table:end -->";
const LEVELS_BEGIN = "<!-- preset-levels:begin -->";
const LEVELS_END = "<!-- preset-levels:end -->";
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
			// mcp, skill, v1 and oidc are the open contracts a plugin attaches through, and an admin can add more
			// mcp, skill and v1 by URL. The rest name what a piece already speaks: http for a service's own API,
			// postgres, s3 and smtp for the database, bucket and mail, none for what runs inside the app.
			if (!m.contracts?.[p.contract])
				out.push(
					`${where}: contract is one of ${Object.keys(m.contracts ?? {}).join(", ")}. Pick v1, mcp, skill or oidc when the app reaches it that way (an admin can add more mcp, skill and v1 by URL); http for a service's own API; postgres, s3 or smtp for a database, bucket or mail server; none when it runs inside the app`
				);
			if (p.ram_gb !== undefined || p.cpus !== undefined || p.where === "local") cite(where, p.measured_by);
			if (/[\t\n]/.test(JSON.stringify(p))) out.push(`${where} holds a tab or newline`);
		}
	}
	for (const p of m.presets ?? []) {
		const where = `preset ${p.id}`;
		if (!/^[a-z0-9-]+$/.test(p.id ?? "")) out.push(`${where}: id is lowercase letters, digits and dashes`);
		if (!["nothing", "providers"].includes(p.leave)) out.push(`${where}: leave is nothing or providers`);
		if (!["yes", "no"].includes(p.pay)) out.push(`${where}: pay is yes or no`);
		for (const k of ["may_leave", "accounts", "sets_up"]) if (!p[k]) out.push(`${where} has no ${k}`);
		for (const k of p.keys ?? []) if (!m.accounts[k]) out.push(`${where}: account "${k}" is not in accounts`);
		for (const pick of p.picks ?? []) {
			const [f, c] = pick.split("=");
			if (!m.features.some((g) => g.id === f && g.placements.some((x) => x.id === c)))
				out.push(`${where}: pick "${pick}" names no feature placement`);
		}
		// The smallest measured box the preset fits, so its size is a number some job measured.
		if (!Number.isInteger(p.box) || !m.boxes[p.box]) out.push(`${where}: box is the index of one of the boxes`);
		// The host that runs it as proof; the name is the preset's own, so a row can't borrow another's.
		if (p.runs_at !== undefined && p.runs_at !== `${p.id}.selfhost.aipotluck.org`)
			out.push(`${where}: runs_at is ${p.id}.selfhost.aipotluck.org or absent`);
		if (/[\t\n]/.test(JSON.stringify(p))) out.push(`${where} holds a tab or newline`);
	}
	if (!m.presets?.length) out.push("presets is empty");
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
		"| Piece | Where | Choice | Reached by | Adds here | Needs | Costs | Your data | Openness | Set by |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
	];
	for (const f of m.features) {
		rows.push(`| **${f.name}** | off | | | | | | ${f.required ? "required" : f.off} | | |`);
		for (const p of f.placements) {
			const data = p.short ? `${p.data}. ${p.short}` : p.data;
			rows.push(`| | ${WHERE[p.where]} | ${p.what} | ${m.contracts[p.contract]} | ${adds(p)} | ${needs(p)} | ${p.money} | ${data} | ${p.open} | ${setup(p)} |`);
		}
		for (const [k, w] of [["no_local", "this machine"], ["no_saas", "a provider"]])
			if (f[k]) rows.push(`| | ${w} | none | | | | | ${f[k]} | | |`);
	}
	rows.push("", "Measured together:", "");
	for (const b of m.boxes) rows.push(`- ${b.what} fit ${b.fits} (\`${b.measured_by.split(" ")[0]}\`).`);
	return rows.join("\n");
}

function renderTsv() {
	const cols = ["feature", "name", "required", "needs", "off", "placement", "where", "what", "ram_mb", "cpus", "keys", "accounts", "leaves", "money", "data", "open", "setup", "short", "contract", "reached"];
	const lines = [`# GENERATED from deploy/features.json by web/scripts/features-table.mjs; do not edit. ${cols.join(" ")}`];
	for (const f of m.features)
		for (const p of f.placements) {
			const leaves = p.where !== "local" || p.leaves === true ? 1 : 0;
			lines.push(
				[f.id, f.name, f.required ? 1 : 0, f.needs ?? "-", f.off, p.id, p.where, p.what,
					Math.round((p.ram_gb ?? 0) * 1024), p.cpus ?? 0, (p.keys ?? []).join(",") || "-", needs(p), leaves,
					p.money, p.data, p.open, p.setup, p.short ?? "-", p.contract, m.contracts[p.contract]].join("\t")
			);
		}
	return `${lines.join("\n")}\n`;
}

function renderPresets() {
	const rows = [
		"| Preset | Fits | What may leave | Accounts | Pays | What it sets up | Running at |",
		"| --- | --- | --- | --- | --- | --- | --- |",
	];
	for (const p of m.presets) {
		const host = p.runs_at ? `[${p.runs_at}](https://${p.runs_at})` : "not yet";
		rows.push(`| \`${p.id}\` | ${m.boxes[p.box].fits} | ${p.may_leave} | ${p.accounts} | ${p.pay} | ${p.sets_up} | ${host} |`);
	}
	return rows.join("\n");
}

// One row per preset: the box it fits, the accounts it needs and where each sends data, and whether it runs
// in public. The host itself stays in deploy/README.md's presets table, so this table names no hostname.
function renderLevels() {
	// Named by placement, not account text, so the row carries no provider hostnames.
	const chatChoices = m.features
		.find((f) => f.id === "chat")
		.placements.filter((p) => p.where !== "local")
		.map((p) => p.what.replace(/^Your /, "your "));
	const goesTo = (k) => {
		const p = m.features.flatMap((f) => f.placements).find((x) => x.keys?.includes(k));
		return p ? `${m.accounts[k]}: ${p.data}` : m.accounts[k];
	};
	const or = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);
	const rows = [
		"CPU and RAM come from the preset's `box` in `deploy/features.json`, an entry in its `boxes` (the `fits` field, measured by the named job in `.github/workflows/selfhost.yml`). Public demo says whether the preset runs in public; the presets table in [`deploy/README.md`](deploy/README.md) links its host.",
		"",
		"| Preset | CPU and RAM | Accounts and services | What leaves the machine | Pays | Public demo |",
		"| --- | --- | --- | --- | --- | --- |",
	];
	for (const p of m.presets) {
		const box = m.boxes[p.box];
		const accounts =
			p.keys === undefined
				? `one chat account, asked for by \`setup.sh\`: ${or(chatChoices)}; turns go to it`
				: p.keys.length
					? p.keys.map(goesTo).join("; ")
					: "none";
		const host = p.runs_at ? "running" : "none yet";
		rows.push(`| \`${p.id}\` | ${box.fits} (\`${box.measured_by.split(" ")[0]}\`) | ${accounts} | ${p.may_leave} | ${p.pay} | ${host} |`);
	}
	return rows.join("\n");
}

// keys: "?" when the preset leaves the accounts question to setup.sh, "-" for none.
function renderPresetsTsv() {
	const lines = ["# GENERATED from deploy/features.json by web/scripts/features-table.mjs; do not edit. id leave pay keys picks"];
	for (const p of m.presets)
		lines.push([p.id, p.leave, p.pay, p.keys === undefined ? "?" : p.keys.join(",") || "-", (p.picks ?? []).join(",") || "-"].join("\t"));
	return `${lines.join("\n")}\n`;
}

function withTable(readme, table, begin = BEGIN, end = END, name = "README.md") {
	const i = readme.indexOf(begin);
	const j = readme.indexOf(end);
	if (i < 0 || j < i) throw new Error(`${name} needs ${begin} and ${end} around its generated table`);
	return `${readme.slice(0, i + begin.length)}\n${table}\n${readme.slice(j)}`;
}

// Each generated region, so a stale one is named on its own rather than as its whole file.
const regions = [
	{ file: README, name: "README.md's features table", table: renderTable(), begin: BEGIN, end: END },
	{ file: README, name: "README.md's preset levels table", table: renderLevels(), begin: LEVELS_BEGIN, end: LEVELS_END },
	{ file: DEPLOY_README, name: "deploy/README.md's presets table", table: renderPresets(), begin: PRESETS_BEGIN, end: PRESETS_END },
];

const bad = problems();
if (bad.length) {
	console.error(`deploy/features.json:\n- ${bad.join("\n- ")}`);
	process.exit(1);
}
const write = process.argv.includes("--write");
const read = (p) => {
	try {
		return readFileSync(p, "utf8");
	} catch {
		return "";
	}
};
const want = new Map([[TSV, renderTsv()], [PRESETS_TSV, renderPresetsTsv()]]);
const names = new Map([[TSV, "deploy/features.tsv"], [PRESETS_TSV, "deploy/presets.tsv"]]);
const staleNames = [];
for (const r of regions) {
	const have = want.get(r.file) ?? read(r.file);
	const next = withTable(have, r.table, r.begin, r.end, r.file.slice(at("").length));
	if (next !== have) staleNames.push(r.name);
	want.set(r.file, next);
}
const stale = [...want].filter(([p, text]) => read(p) !== text);
for (const [p] of stale) if (names.has(p)) staleNames.push(names.get(p));
if (!stale.length) console.log(`README.md's two tables, deploy/README.md and both TSVs match deploy/features.json (${m.features.length} pieces, ${m.presets.length} presets)`);
else if (write) {
	for (const [p, text] of stale) writeFileSync(p, text);
	console.log(`rewrote ${staleNames.join(", ")}`);
} else {
	console.error(`stale: ${staleNames.join(", ")}. Run \`pnpm features:table:write\` in web/ and commit the result`);
	process.exit(1);
}
