#!/usr/bin/env node
// Loads the stored answers for human evaluation (A2) that
// evals/inspect_tasks/refresh_eval_answers.py (nightly, evaluation-answer-refresh.yml) or
// eval_answers.py write as JSONL into `human_eval_runs`.
//
//   DATABASE_URL=postgres://... node scripts/import-eval-runs.mjs eval-runs.jsonl
//   node scripts/import-eval-runs.mjs eval-runs.jsonl --dry-run
//
// In one transaction: every current answer and check item the file brings replaces the current one
// for the same task set, task, language and model (set to current = false), then the file's rows are
// inserted. A stored current row the file now carries as not current (its model left the registry, a
// new version replaced it, its check item was dropped) is retired: set current = false. A stored
// row the file carries as current is set back to current when a run had retired it (a run that saw
// one model retired its siblings' answers, and nothing restored them). The replace step runs first,
// so one row per task set, task, language, model and kind stays current. A file that carries two
// current rows for one such key keeps both current: the file is the exporter's account, and the
// importer does not pick between rows the exporter marked current. A stored row's prompt and
// response are never rewritten. Rows are never deleted, so ratings stay attached to the answers
// they were given on. Importing a file twice is the same as once.
import { readFileSync } from "node:fs";
import postgres from "postgres";

const EVAL_DIR = new URL("../src/lib/chat/shared/data/eval/", import.meta.url);
const REQUIRED = ["id", "taskSetVersion", "taskId", "language", "modelId", "prompt", "response", "current", "isCheck"];

/** Parses and checks every line against the task set and languages in data/eval. Throws on the first bad line. */
export function parseRuns(text, { languages, taskSetVersion, taskIds }) {
	return text
		.split("\n")
		.filter((l) => l.trim())
		.map((line, i) => {
			const at = `line ${i + 1}`;
			const r = JSON.parse(line);
			for (const f of REQUIRED) {
				// An empty answer is stored for the record as not current (eval_answers.py), never rated.
				if (f === "response" && r.current === false && typeof r.response === "string") continue;
				if (r[f] === undefined || r[f] === null || r[f] === "") throw new Error(`${at} is missing "${f}"`);
			}
			if (typeof r.current !== "boolean" || typeof r.isCheck !== "boolean")
				throw new Error(`${at}: current and isCheck must be booleans`);
			if (!languages.has(r.language)) throw new Error(`${at}: unknown language "${r.language}"`);
			if (r.taskSetVersion !== taskSetVersion)
				throw new Error(`${at}: task set "${r.taskSetVersion}", the repo has "${taskSetVersion}"`);
			if (!taskIds.has(r.taskId)) throw new Error(`${at}: unknown task "${r.taskId}"`);
			if (r.isCheck && !languages.has(r.checkSourceLanguage))
				throw new Error(`${at}: a check item needs checkSourceLanguage`);
			return r;
		});
}

/**
 * Postgres text and jsonb refuse U+0000, and one NUL in a model's answer failed the whole import.
 * Returns the rows with every U+0000 removed from every string, and one entry per row it
 * changed, naming the fields, so the summary says which model emitted it instead of dropping it silently.
 */
export function stripNul(runs) {
	const stripped = [];
	const clean = (v, path, fields) => {
		if (typeof v === "string") {
			if (!v.includes("\u0000")) return v;
			fields.push(path);
			return v.replaceAll("\u0000", "");
		}
		if (Array.isArray(v)) return v.map((x, i) => clean(x, `${path}[${i}]`, fields));
		if (v && typeof v === "object")
			return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x, path ? `${path}.${k}` : k, fields)]));
		return v;
	};
	const rows = runs.map((r) => {
		const fields = [];
		const out = clean(r, "", fields);
		if (fields.length) stripped.push({ id: r.id, modelId: r.modelId, language: r.language, taskId: r.taskId, fields });
		return out;
	});
	return { runs: rows, stripped };
}

/**
 * Plans the three updates one import makes, from the file alone. `replaceKeys` is each distinct key
 * (task set, task, language, model, kind) the file brings a current row for: stored current rows with
 * that key and an id outside the file are retired. `retireIds` are the file's not-current ids: stored
 * current rows with those ids are retired. `reviveIds` are the file's current ids: stored not-current
 * rows with those ids are set back to current. The replace step must run before the revive step.
 */
export function planRuns(runs) {
	const current = runs.filter((r) => r.current);
	const keys = new Map();
	for (const r of current) {
		const key = [r.taskSetVersion, r.taskId, r.language, r.modelId, r.isCheck].join("\u0000");
		if (!keys.has(key)) keys.set(key, r);
	}
	return {
		allIds: runs.map((r) => r.id),
		replaceKeys: [...keys.values()].map((r) => ({
			taskSetVersion: r.taskSetVersion,
			taskId: r.taskId,
			language: r.language,
			modelId: r.modelId,
			isCheck: r.isCheck,
		})),
		retireIds: runs.filter((r) => !r.current).map((r) => r.id),
		reviveIds: current.map((r) => r.id),
	};
}

function loadConfig() {
	const read = (p) => JSON.parse(readFileSync(new URL(p, EVAL_DIR), "utf8"));
	const taskSet = read("taskset-v1/tasks.json");
	return {
		languages: new Set(read("languages.json").languages.map((l) => l.id)),
		taskSetVersion: taskSet.version,
		taskIds: new Set(taskSet.tasks.map((t) => t.id)),
	};
}

async function main() {
	const [file, ...flags] = process.argv.slice(2);
	if (!file) {
		console.error("usage: import-eval-runs.mjs <file.jsonl> [--dry-run]");
		process.exit(2);
	}
	const { runs, stripped } = stripNul(parseRuns(readFileSync(file, "utf8"), loadConfig()));
	const replacing = runs.filter((r) => r.current);
	console.log(
		`${runs.length} rows: ${replacing.filter((r) => !r.isCheck).length} answers to rate, ` +
			`${replacing.filter((r) => r.isCheck).length} check items, ${runs.filter((r) => !r.current).length} not current, ` +
			`${stripped.length} with U+0000 stripped`
	);
	for (const s of stripped)
		console.log(`stripped U+0000: ${s.modelId} / ${s.language} / ${s.taskId} (row ${s.id}) in ${s.fields.join(", ")}`);
	if (flags.includes("--dry-run")) return;
	if (!process.env.DATABASE_URL) {
		console.error("DATABASE_URL is not set");
		process.exit(2);
	}
	const sql = postgres(process.env.DATABASE_URL, { max: 1 });
	try {
		const counts = await sql.begin(async (tx) => {
			let replaced = 0;
			let inserted = 0;
			let revived = 0;
			// Importing the same file again changes nothing: a row already stored keeps its response, and
			// only rows the file does not carry are replaced.
			const { allIds: ids, replaceKeys, retireIds: retiring, reviveIds } = planRuns(runs);
			for (const r of replaceKeys) {
				const done = await tx`update human_eval_runs set current = false
					where task_set_version = ${r.taskSetVersion} and task_id = ${r.taskId}
					and language = ${r.language} and model_id = ${r.modelId}
					and is_check = ${r.isCheck} and current = true and id <> all(${ids})`;
				replaced += done.count;
			}
			const retired = retiring.length
				? await tx`update human_eval_runs set current = false
					where current = true and id = any(${retiring})`
				: { count: 0 };
			for (const r of runs) {
				const added = await tx`insert into human_eval_runs ${tx({
					id: r.id,
					task_set_version: r.taskSetVersion,
					task_id: r.taskId,
					language: r.language,
					model_id: r.modelId,
					model_revision: r.modelRevision ?? null,
					provider: r.provider ?? null,
					served_model: r.servedModel ?? null,
					app_build: r.appBuild ?? null,
					generation_params: tx.json(r.generationParams ?? {}),
					prompt: r.prompt,
					response: r.response,
					auto_checks: tx.json(r.autoChecks ?? {}),
					is_check: r.isCheck,
					check_source_language: r.checkSourceLanguage ?? null,
					current: r.current,
				})} on conflict (id) do nothing`;
				inserted += added.count;
			}
			// After the replace step, so a revived row is the only current one for its key. Rows just
			// inserted as current are already current and are not counted.
			if (reviveIds.length) {
				const back = await tx`update human_eval_runs set current = true
					where current = false and id = any(${reviveIds})`;
				revived = back.count;
			}
			return { inserted, replaced, retired: retired.count, revived };
		});
		console.log(
			`imported: ${counts.inserted} new rows, ${counts.retired} retired as the file says, ` +
				`${counts.replaced} replaced by a newer answer, ${counts.revived} set back to current`
		);
	} finally {
		await sql.end();
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((e) => {
		console.error(e.message);
		process.exit(1);
	});
}
