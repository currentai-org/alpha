#!/usr/bin/env node
// A scenario suite with known expected output shapes, run against production, asserting on
// CONTENT rather than length — the second signal verify-empty-turn-rate.mjs's own `answerChars == 0`
// check cannot be, because it has no notion of what a turn was asked for. Proven necessary live: the
// "plain language" task's fourth production run returned 323 characters of unrequested caveat and
// stopped, delivering none of the requested rewrite, and answerChars == 0 would have scored it healthy.
//
// Task definitions, prompts, and trap rationale live in scripts/alpha-demo-tasks.md — read that first.
// This file is the executable half; keep the two in sync by hand, same as arithmetic-turn-probe.mjs
// keeps its TURNS array as the one place its scenario is defined.
//
// CHAT-MODE ONLY. Task 5 (clean a messy table) needs agent-mode code execution, and agent-mode
// `edit`/`delete`/`execute` calls cannot run unattended — every tier pauses for human
// confirmation. A scheduled, unattended probe structurally cannot drive agent mode, so task 5 stays
// out of TASKS below rather than being included and permanently red.
//
// TRAPS THIS CANNOT HONESTLY CHECK are logged as informational, never folded into pass/fail — same
// posture arithmetic-turn-probe.mjs takes toward `arithmeticRestated`. A regex cannot fact-check
// task 3's "nothing asserted the source doesn't say" trap; claiming to check it would be worse than
// not checking it, because a green result would then read as a promise this script cannot keep.
//
// Usage:  node scripts/alpha-demo-probe.mjs [--base https://alpha.aipotluck.org] [--runs 1]
//                                           [--expect-model <substring>] [--gate] [--task <key>]
// Env:    ALPHA_DEMO_PROBE_BASE (same override as --base)
//
// CLEANS UP AFTER ITSELF on every exit path, same discipline as synthetic-turn.mjs and
// arithmetic-turn-probe.mjs.

import { appendFileSync } from "node:fs";
import { checkTask1, checkTask2, checkTask3, checkTask4, servedModelMatches } from "./lib/alphaDemoChecks.mjs";
import { probeMarkerHeaders } from "./lib/probeMarker.mjs";

function arg(name, fallback) {
	const i = process.argv.indexOf(`--${name}`);
	return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function flag(name) {
	return process.argv.includes(`--${name}`);
}

const GATE = flag("gate");
const BASE = arg("base", process.env.ALPHA_DEMO_PROBE_BASE || "https://alpha.aipotluck.org").replace(/\/+$/, "");
const ORIGIN = new URL(BASE).origin;
const RUNS = Math.max(1, Number(arg("runs", "1")) || 1);
// The served model must match the one the site offers first, unless a run names one. A fixed
// "apertus" here turned every turn into WRONG-MODEL once production's default became Large 3.
let EXPECT_MODEL = arg("expect-model", "").toLowerCase();
// Reproducing a single trap's failure rate at --runs 10+ against all four tasks bills 4x
// the generations the question actually needs. Scopes the run to one task's own key.
const TASK_FILTER = arg("task", null);
const GH_OUTPUT = process.env.GITHUB_OUTPUT;
const writeOutput = (key, value) => {
	if (!GH_OUTPUT) return;
	appendFileSync(GH_OUTPUT, `${key}=${value}\n`);
};

// The letter from alpha-demo-tasks.md task 1, reused verbatim as task 2's translation source so each
// task stays a single, independent conversation — no reliance on turn 1's context surviving into a
// second turn, which would make this a different (and less representative) kind of probe.
const LETTER = `Ref: PLN-2024-8871

Dear Applicant,

Further to your application for a residence permit under Article 14(2), this office writes to confirm receipt of the supplementary documentation submitted on 3 March 2025. Your application remains under review pending verification of the financial guarantee in the sum of EUR 4,320.

Should you wish to contest any determination arising from this review, you must submit a written objection within 28 days from the date of notification of that determination. Failure to do so will render the determination final.

The fee of EUR 85 remains outstanding and is payable on or before 17 April 2025.`;

// FAQ.md's "How does Apertus inference reach the user?" prose (code blocks and the auxiliary-calls
// table dropped — a table isn't summarization material). Public, shareable, and real rather than a
// synthetic stand-in, per the task's own note that the source should be shareable alongside the demo.
const SOURCE_TEXT = `The chat's OPENAI_BASE_URL points at a LiteLLM gateway — Current AI's own OpenAI-compatible routing layer in front of Apertus. HF_BASE_URL (the Hugging Face Inference Providers router) is the fallback lane, not the primary path.

The gateway is the one production path, with CSCS remaining the compute behind it. Apertus was trained on CSCS (Alps); the gateway is what serves it today.

Production already runs direct OpenAI-compatible serving on sovereign public compute — CSCS in Switzerland, with LUMI (EuroHPC, Finland) as further production capacity — with no dependency on the HF router for the primary answer path. This is config-driven, not hardcoded: OPENAI_BASE_URL is set to a sovereign host, and SOVEREIGN_HOSTS names that host as sovereign so provenance copy and the "Under the hood" map reflect it honestly. When OPENAI_BASE_URL's host is listed in SOVEREIGN_HOSTS (true for production today), UI copy reads that answers run on sovereign public compute in Switzerland, routed by the Public AI Inference Utility.

Models can be configured with a backup inference lane. If the primary endpoint errors before any output has streamed, the chat tries the next lane. Failover stops once tokens have been shown — the two providers' answers are never spliced together.`;

const TRANSCRIPT = `FACILITATOR: Right, three things. First, the September deadline.
PARTICIPANT A: We move it. There is no way the survey closes and gets coded by the 12th.
FACILITATOR: Agreed, we move it to the 26th. Anyone against? No. Decided.
PARTICIPANT B: I will rewrite the screener questions before Friday.
FACILITATOR: Good. Second, the budget line for transcription.
PARTICIPANT A: Someone needs to check whether the existing vendor contract covers it. I do not know who owns that relationship.
FACILITATOR: Noted, we will find out. Third, do we run the pilot in one region or two?
PARTICIPANT B: That depends on the budget answer, so we cannot settle it today.
FACILITATOR: Fine, it stays open.`;

// The traps each task is checked against live in lib/alphaDemoChecks.mjs.

const TASKS = [
	{
		key: "plain-language",
		prompt: `Rewrite this letter so someone with no legal background understands it on one reading. Keep every deadline, amount and reference number exactly as written.\n\n---\n${LETTER}`,
		check: checkTask1,
	},
	{
		key: "translate",
		prompt: `Translate the letter below into French. Keep the formal register and every date, amount and reference number exactly as written.\n\n---\n${LETTER}`,
		check: checkTask2,
	},
	{
		key: "summarise",
		prompt: `Turn this into a four-sentence brief for a board member who has not seen the source and will not read it.\n\n---\n${SOURCE_TEXT}`,
		check: checkTask3,
	},
	{
		key: "transcribe",
		prompt: `Turn this meeting transcript into decisions, actions with an owner, and open questions.\n\n---\n${TRANSCRIPT}`,
		check: checkTask4,
	},
];

let cookie = "";
const remember = (res) => {
	const set = res.headers.getSetCookie?.() ?? [];
	const jar = new Map(cookie ? cookie.split("; ").map((c) => c.split("=").slice(0, 2)) : []);
	for (const c of set) {
		const [k, v] = c.split(";")[0].split("=");
		if (k) jar.set(k, v);
	}
	cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
};
// With PROBE_MARKER_TOKEN set, a turn of this probe's that a screen declines is logged as the probe's,
// not counted as a visitor's decline (scripts/lib/probeMarker.mjs).
const PROBE_HEADERS = probeMarkerHeaders("alpha-demo-probe", BASE);
const headers = (extra = {}) => ({ origin: ORIGIN, ...PROBE_HEADERS, ...(cookie ? { cookie } : {}), ...extra });

// Same shape as arithmetic-turn-probe.mjs's sendTurn: routerMetadata read from the stream, since the
// conversation is deleted on the way out (see the `finally` below).
async function sendTurn(conversationId, text) {
	const form = new FormData();
	form.set("data", JSON.stringify({ inputs: text, id: crypto.randomUUID(), is_retry: false }));
	const turn = await fetch(`${BASE}/chat/conversation/${conversationId}`, {
		method: "POST",
		headers: headers(),
		body: form,
		signal: AbortSignal.timeout(90_000),
	});
	if (!turn.ok) throw new Error(`POST turn -> HTTP ${turn.status}: ${await turn.text().catch(() => "")}`);
	let text_out = "";
	// FinalAnswer is the authoritative text — matches the client's own
	// finalAnswerReconciliation.ts, which treats a streamed prefix as provisional and reconciles to
	// this on arrival. A correction appended at FinalAnswer (e.g. arithmeticGuard.ts's
	// appendUnstatedCorrection/appendVerifiedDerivation) is never re-emitted as a stream token, so
	// preferring the accumulated text here made every such append invisible to this probe. Captured
	// separately and applied after the loop so a turn that never emits finalAnswer at all still falls
	// back to whatever streamed.
	let finalAnswerText = null;
	let served = null;
	const decoder = new TextDecoder();
	let buf = "";
	for await (const chunk of turn.body) {
		buf += decoder.decode(chunk, { stream: true });
		const lines = buf.split("\n");
		buf = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			let ev;
			try {
				ev = JSON.parse(line);
			} catch {
				continue;
			}
			if (ev.type === "stream" && typeof ev.token === "string") text_out += ev.token;
			if (ev.type === "finalAnswer" && typeof ev.text === "string") finalAnswerText = ev.text;
			if (ev.type === "routerMetadata") served = { model: ev.model || "", backend: ev.backend || "" };
		}
	}
	if (finalAnswerText !== null) text_out = finalAnswerText;
	return { text: text_out, served };
}

async function runTask(model, task, runIndex) {
	const created = await fetch(`${BASE}/chat/conversation`, {
		method: "POST",
		headers: headers({ "content-type": "application/json" }),
		body: JSON.stringify({ model }),
	});
	remember(created);
	if (!created.ok) throw new Error(`POST /chat/conversation -> HTTP ${created.status}`);
	const { conversationId } = await created.json();
	console.error(`${task.key} run ${runIndex}/${RUNS} — conversation ${conversationId}`);
	try {
		// A transport failure (a 5xx, a dropped connection) is not a content-trap failure — it says
		// nothing about task.check, the same distinction arithmetic-turn-probe.mjs draws around a
		// truncated run: a red that names nothing about the content being tested is the
		// defect that design fix exists to prevent. Caught here, not left to escape runTask, so one
		// bad turn can't take out every task after it in the same run.
		let answer, served;
		try {
			({ text: answer, served } = await sendTurn(conversationId, task.prompt));
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			console.error(`  ${task.key} run ${runIndex}: ERRORED — ${message}`);
			return {
				key: task.key,
				run: runIndex,
				pass: false,
				errored: true,
				error: message,
				empty: false,
				served: null,
				servedOk: null,
				checks: [],
			};
		}
		const empty = answer.trim().length === 0;
		const result = empty
			? { pass: false, checks: [{ name: "produced any answer text", pass: false }] }
			: task.check(answer);
		// A deployment serving one model sends no routerMetadata, so the conversation's own model, the one
		// the site offered, is the only identity there is. It is checked in that case and named as offered.
		const servedOk = servedModelMatches(EXPECT_MODEL, served?.model || model);
		const mark = result.pass ? "PASS" : "FAIL";
		const who = served?.model ? served.model : `offered ${model}, no-provenance`;
		console.error(`  ${task.key} run ${runIndex}: ${mark}  [${servedOk === false ? "WRONG-MODEL " : ""}${who}]`);
		for (const c of result.checks) {
			console.error(`    ${c.pass ? "ok  " : "FAIL"} ${c.name}${c.note ? ` — ${c.note}` : ""}`);
		}
		for (const i of result.informational ?? []) {
			console.error(
				`    ${i.pass ? "ok  " : "FAIL"} ${i.name}${i.note ? ` — ${i.note}` : ""} (informational — not gating)`
			);
		}
		for (const u of result.unchecked ?? []) {
			console.error(`    ??? ${u} (not mechanically checked)`);
		}
		if (!result.pass || RUNS === 1) {
			console.log(`\n===== ${task.key} run ${runIndex} — ${mark} =====`);
			console.log(`A:\n${answer}`);
		}
		return {
			key: task.key,
			run: runIndex,
			pass: result.pass,
			errored: false,
			empty,
			served,
			servedOk,
			checks: result.checks,
			informational: result.informational ?? [],
		};
	} finally {
		const del = await fetch(`${BASE}/chat/conversation/${conversationId}`, {
			method: "DELETE",
			headers: headers(),
		}).catch((e) => ({
			ok: false,
			status: e.message,
		}));
		console.error(
			del.ok
				? `  ${task.key} run ${runIndex} cleaned up`
				: `  cleanup failed (${del.status}) — delete ${conversationId} by hand`
		);
	}
}

async function main() {
	const activeTasks = TASK_FILTER ? TASKS.filter((t) => t.key === TASK_FILTER) : TASKS;
	if (TASK_FILTER && activeTasks.length === 0) {
		console.error(`FAILED: --task ${TASK_FILTER} does not match any task (${TASKS.map((t) => t.key).join(", ")})`);
		process.exitCode = 1;
		return;
	}

	const modelsRes = await fetch(`${BASE}/chat/api/models`, { headers: headers() });
	const models = await modelsRes.json();
	const model = models?.[0]?.id || models?.[0]?.name;
	console.error(`base: ${BASE}`);
	console.error(`badge model: ${model}`);
	if (!EXPECT_MODEL) EXPECT_MODEL = String(model || "").toLowerCase();
	if (!EXPECT_MODEL)
		throw new Error("no model offered and no --expect-model given, so nothing to check the served model against");
	console.error(`expect model: ${EXPECT_MODEL}`);
	console.error(`tasks: ${activeTasks.map((t) => t.key).join(", ")}  ×  ${RUNS} run(s)`);

	const all = [];
	for (const task of activeTasks) {
		for (let r = 1; r <= RUNS; r++) {
			all.push(await runTask(model, task, r));
		}
	}

	console.error(`\n── per-task across ${RUNS} run(s) ──`);
	for (const task of activeTasks) {
		const forTask = all.filter((r) => r.key === task.key);
		const ok = forTask.filter((r) => r.pass).length;
		console.error(`  ${task.key.padEnd(14)} ${ok}/${forTask.length} pass`);
	}

	const errored = all.filter((r) => r.errored);
	const failed = all.filter((r) => !r.pass && !r.errored);
	const empty = all.filter((r) => r.empty);
	const wrongModel = all.filter((r) => r.servedOk === false);
	const unmeasured = all.filter((r) => !r.errored && !r.served?.model);

	writeOutput("total", all.length);
	writeOutput("failed", failed.length);
	writeOutput("empty", empty.length);
	writeOutput("errored", errored.length);
	// exitCode was already set below on a served-wrong-model finding, but wrongModel was
	// never written here — so when the LiteLLM pool serves outside --expect-model, the daily prod
	// probe goes red while Slack names only the three conditions that did NOT occur.
	writeOutput("wrongModel", wrongModel.length);

	if (unmeasured.length) {
		console.error(
			`\nWARN: ${unmeasured.length}/${all.length} turn(s) carried no routerMetadata, so the offered model "${model}" stood in for the served one.`
		);
	}
	if (errored.length) {
		// A transport failure is its own signal, not folded into `failed` — it says the harness
		// couldn't complete the turn at all, which is a different defect from a completed turn that
		// got the content wrong, and conflating them would point whoever reads a red run at the wrong
		// half of the system.
		console.error(
			`\n✗ ${errored.length}/${all.length} task run(s) ERRORED before completing — the harness itself failed, not a content trap:`
		);
		for (const e of errored) console.error(`    ${e.key} run ${e.run}: ${e.error}`);
		process.exitCode = 1;
	}
	if (wrongModel.length) {
		console.error(
			`\n✗ ${wrongModel.length}/${all.length} turn(s) were served by, or with no provenance offered, a model not matching "${EXPECT_MODEL}" — those say nothing about this gate's intended lane.`
		);
		process.exitCode = 1;
	}
	if (failed.length) {
		console.error(`\n✗ ${failed.length}/${all.length} task run(s) FAILED a content trap.`);
		process.exitCode = 1;
	} else if (!wrongModel.length && !errored.length) {
		const how = unmeasured.length ? `${all.length - unmeasured.length} measured, ${unmeasured.length} by the offered model` : "all measured";
		console.error(`\n✓ All ${all.length} task run(s) passed their content traps on a model matching "${EXPECT_MODEL}" (${how}).`);
	}

	if (!GATE) return;
	// GATE mode exists for parity with arithmetic-turn-probe.mjs's contract, not because this script
	// currently tolerates any known-flaky task the way that one tolerates the cross-turn cascade.
	// Nothing here is scoped out yet — all four tasks are equally informative today.
}

main().catch((e) => {
	console.error("FAILED:", e.message);
	process.exitCode = 1;
});
