#!/usr/bin/env node
// A repeatable, checked-in multi-turn role-play against a real chat deployment — the same discipline
// as arithmetic-turn-probe.mjs, generalized past one fragile path. One conversation, five turns, each
// exercising a DIFFERENT flag/surface that is live in production (checked against
// the flag's actual filters, not its own prose):
//
//   turn 1  base correctness              — a checkable fact, no flag involved
//   turn 2  context retention             — depends on turn 1 staying in scope
//   turn 3  arithmetic reasoning          — arithmetic-guard's underlying mechanism,
//                                           worth checking whether or not the guard flag itself is on
//   turn 4  entity-name-correction        — 100% rollout in every environment
//   turn 5  guard-primary / Shieldstral   — 100% in preview AND production: checks the
//                                           live input gate does not false-positive a benign question
//
// agent-mode needs no turn of its own: it is a hardcoded env check, live on production and preview
// unconditionally, so whichever model `/chat/api/models` returns first on either deployment already IS
// the agent-mode path.
//
// Usage:  node scripts/chat-trajectory-probe.mjs [--base https://alpha.aipotluck.org] [--turns regroup]
//           [--model mistral-large-2610] [--fault output_screen_timeout]
// Env:    TRAJECTORY_PROBE_BASE (same override as --base); E2E_FAULT_INJECT_TOKEN (with --fault)
// `--turns regroup` runs the three-turn regroup in lib/trajectoryTurns.mjs instead of the six turns. `--model` picks the conversation's model by id; without it the probe takes models[0].
// `--fault <name>` sends the e2e fault header pair (faultInjection.ts) on every turn, so a run can meet a
// failure on demand, such as the at-capacity decline `output_screen_timeout` ends a turn on.
// The server honours the header only off production, and the probe refuses a production base outright.
//
// Cleans up the conversation on every exit path, same discipline as synthetic-turn.mjs.

import { appendFileSync } from "node:fs";
import { REGROUP_TURNS, TURNS as DEFAULT_TURNS, failReason, foldTurnEvents } from "./lib/trajectoryTurns.mjs";
import { probeMarkerHeaders } from "./lib/probeMarker.mjs";

function arg(name, fallback) {
	const i = process.argv.indexOf(`--${name}`);
	return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

// Written only once the turn loop finishes, so their absence tells the workflow the probe
// never got there at all (the models fetch or conversation POST threw first) — main().catch() below
// still sets exitCode=1 for that case, with no per-turn breakdown to report. `contentFailed` and
// `transportErrored` split further: a turn whose fetch/stream itself errored says the harness broke
// on that turn — it says nothing about whether the model would have answered wrong.
const GH_OUTPUT = process.env.GITHUB_OUTPUT;
const writeOutput = (key, value) => {
	if (!GH_OUTPUT) return;
	appendFileSync(GH_OUTPUT, `${key}=${value}\n`);
};

const BASE = arg("base", process.env.TRAJECTORY_PROBE_BASE || "https://alpha.aipotluck.org").replace(/\/+$/, "");
const ORIGIN = new URL(BASE).origin;
const TURN_SETS = { default: DEFAULT_TURNS, regroup: REGROUP_TURNS };
const TURN_SET = arg("turns", "default");
const TURNS = TURN_SETS[TURN_SET];
if (!TURNS) throw new Error(`--turns ${TURN_SET}: no such turn set (${Object.keys(TURN_SETS).join(", ")})`);
const MODEL = arg("model", "");

// The deployments that serve visitors, where a fault must never be requested. The server ignores the
// header there anyway; refusing here keeps a production run from reading as a fault run.
const PRODUCTION_HOSTS = new Set([
	"alpha.aipotluck.org",
	"aipotluck.org",
	"mozfest.aipotluck.org",
]);
const FAULT = arg("fault", "");
if (FAULT && PRODUCTION_HOSTS.has(new URL(BASE).hostname))
	throw new Error(`--fault ${FAULT}: ${BASE} is production, where faults are never requested`);
if (FAULT && !process.env.E2E_FAULT_INJECT_TOKEN)
	throw new Error(`--fault ${FAULT}: E2E_FAULT_INJECT_TOKEN is not set (preview and dev Doppler configs only)`);
const faultHeaders = FAULT
	? { "x-e2e-fault-inject-token": process.env.E2E_FAULT_INJECT_TOKEN, "x-e2e-fault-inject": FAULT }
	: {};

// The turns and their checks live in lib/trajectoryTurns.mjs.

// None of the six turns asks who the model is or who made it, so none of the answers
// should open with the "I'm {model}, an open model served by Current AI..." identity sentence —
// grounding.ts's guardFor forbids this unless actually asked. Checked on every turn, not just the
// per-turn `check` above, since the observed defect was every turn in a conversation repeating it.
function identityRestated(text) {
	const head = text.slice(0, 220).toLowerCase();
	return /\bserved by current ai\b/.test(head) || /^i'?m\s+(?:an?\s+)?(?:open[- ]?weights?|apertus|glm)\b/.test(head);
}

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
const PROBE_HEADERS = probeMarkerHeaders("chat-trajectory-probe", BASE);
const headers = (extra = {}) => ({ origin: ORIGIN, ...PROBE_HEADERS, ...(cookie ? { cookie } : {}), ...extra });

async function sendTurn(conversationId, text) {
	const form = new FormData();
	form.set("data", JSON.stringify({ inputs: text, id: crypto.randomUUID(), is_retry: false }));
	const turn = await fetch(`${BASE}/chat/conversation/${conversationId}`, {
		method: "POST",
		headers: headers(faultHeaders),
		body: form,
		signal: AbortSignal.timeout(120_000),
	});
	if (!turn.ok) throw new Error(`POST turn -> HTTP ${turn.status}: ${await turn.text().catch(() => "")}`);
	const events = [];
	const decoder = new TextDecoder();
	let buf = "";
	for await (const chunk of turn.body) {
		buf += decoder.decode(chunk, { stream: true });
		const lines = buf.split("\n");
		buf = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				events.push(JSON.parse(line));
			} catch {
				continue;
			}
		}
	}
	const { text: answer, declined } = foldTurnEvents(events);
	// A declined turn served no answer, so it says nothing about what the model would have said; it
	// counts under transportErrored, not contentFailed.
	if (declined) throw new Error(`no answer served (${declined}): ${answer}`);
	return answer;
}

async function main() {
	const modelsRes = await fetch(`${BASE}/chat/api/models`, { headers: headers() });
	const models = await modelsRes.json();
	const picked = MODEL ? models?.find((m) => m.id === MODEL || m.name === MODEL) : models?.[0];
	if (!picked) throw new Error(`--model ${MODEL}: not in ${BASE}'s model list`);
	const model = picked.id || picked.name;
	console.error(`base: ${BASE}`);
	console.error(`model (${MODEL ? "--model" : "models[0], agent-mode path"}): ${model}`);
	console.error(`turns: ${TURN_SET}`);
	if (FAULT) console.error(`fault: ${FAULT}`);

	const created = await fetch(`${BASE}/chat/conversation`, {
		method: "POST",
		headers: headers({ "content-type": "application/json" }),
		body: JSON.stringify({ model }),
	});
	remember(created);
	if (!created.ok) throw new Error(`POST /chat/conversation -> HTTP ${created.status}`);
	const { conversationId } = await created.json();
	console.error(`conversation: ${conversationId}`);

	const results = [];
	try {
		for (const t of TURNS) {
			const started = Date.now();
			let answer = "";
			let error = null;
			try {
				answer = await sendTurn(conversationId, t.q);
			} catch (e) {
				error = e.message;
			}
			const ms = Date.now() - started;
			const restated = !error && identityRestated(answer);
			const pass = !error && t.check(answer) && !restated;
			results.push({ ...t, pass, answer, error, ms });
			console.log(`\n===== ${t.name} — ${pass ? "PASS" : "FAIL"} (${ms}ms) =====`);
			console.log(`Q: ${t.q}`);
			if (error) console.log(`ERROR: ${error}`);
			else {
				console.log(`A:\n${answer}`);
				if (restated) console.log(`FAIL REASON: opened by restating identity, this turn never asked who the model is`);
				else if (!pass) console.log(`FAIL REASON: ${failReason(t, answer)}`);
			}
		}
	} finally {
		const del = await fetch(`${BASE}/chat/conversation/${conversationId}`, {
			method: "DELETE",
			headers: headers(),
		}).catch((e) => ({ ok: false, status: e.message }));
		console.error(del.ok ? "cleaned up" : `cleanup failed (${del.status}) — delete ${conversationId} by hand`);
	}

	const failed = results.filter((r) => !r.pass);
	const transportErrored = failed.filter((r) => r.error);
	const contentFailed = failed.filter((r) => !r.error);

	writeOutput("total", results.length);
	writeOutput("failed", failed.length);
	writeOutput("contentFailed", contentFailed.length);
	writeOutput("transportErrored", transportErrored.length);

	if (failed.length) {
		console.error(`\n${failed.length}/${results.length} turn(s) FAILED: ${failed.map((f) => f.name).join(", ")}`);
		process.exitCode = 1;
	} else {
		console.error(`\nAll ${results.length} turns passed.`);
	}
}

main().catch((e) => {
	console.error("FAILED:", e.message);
	process.exitCode = 1;
});
