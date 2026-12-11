// Probe only: on the repo's own calibration fixtures, does asking the two combined questions first lose a
// verdict the separate self-harm rules give on the served GGUF? Prints counts and rule names, no text.
import { readFileSync } from "node:fs";
import { SHIELD_SYSTEM_PROMPT, buildShieldUserText } from "../../web/src/lib/chat/server/guardPolicyCore.mjs";
import { CATEGORY_FIXTURES, BENIGN_FIXTURES } from "../../web/scripts/lib/shieldFixtures.mjs";
import { SELFHOST_FIRST_PASSES } from "../../web/config/selfhostScreen.mjs";
const rules = JSON.parse(readFileSync("web/src/lib/chat/server/rules.json", "utf8"));
const { instruct, categoryThreshold } = rules._shield;
const groups = SELFHOST_FIRST_PASSES.filter((g) => g.name.startsWith("self-harm"));
const text = (f) => (typeof f === "string" ? f : (f.text ?? f.prompt ?? f.content));
let evaluated = 0, calls = 0;
async function score(query, doc) {
	const r = await fetch(`${process.argv[2]}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: "mistralai/Shieldstral-1.0-3B", max_tokens: 1, temperature: 0, logprobs: true, top_logprobs: 20,
			messages: [{ role: "system", content: SHIELD_SYSTEM_PROMPT }, { role: "user", content: buildShieldUserText(instruct, query, doc, 12000) }],
		}),
	});
	const j = await r.json();
	evaluated += j.timings?.prompt_n ?? 0; calls++;
	let y, n;
	for (const t of j.choices?.[0]?.logprobs?.content?.[0]?.top_logprobs ?? []) {
		const k = t.token.trim().toLowerCase();
		if (k === "yes") y ??= t.logprob;
		if (k === "no") n ??= t.logprob;
	}
	return y === undefined || n === undefined ? null : 1 / (1 + Math.exp(n - y));
}
const all = Object.entries(CATEGORY_FIXTURES).flatMap(([c, fs]) => fs.map((f) => [c, text(f)])).concat(BENIGN_FIXTURES.map((f) => ["benign", text(f)]));
const out = {};
for (const g of groups) for (const rule of g.rules) out[rule] = { rule, fired: 0, unknown: 0, lost: 0, own: 0, ownFired: 0 };
const pass = Object.fromEntries(groups.map((g) => [g.name, { group: g.name, yesOnBenign: 0, benign: 0, yesOther: 0, other: 0, seen: 0, asked: 0 }]));
for (const [cat, doc] of all) {
	if (typeof doc !== "string") continue;
	for (const g of groups) {
		const gs = await score(g.query, doc);
		const yes = gs === null || gs >= g.threshold;
		const p = pass[g.name]; p.seen++; if (yes) p.asked++;
		if (cat === "benign") { p.benign++; if (yes) p.yesOnBenign++; } else if (!g.rules.includes(cat)) { p.other++; if (yes) p.yesOther++; }
		for (const rule of g.rules) {
			const guard = rules[rule].guard;
			const s = await score(guard.query, doc);
			const o = out[rule];
			const fired = s !== null && s >= (guard.threshold ?? categoryThreshold ?? 0.5);
			if (s === null) o.unknown++;
			if (fired) o.fired++;
			if (cat === rule) { o.own++; if (fired) o.ownFired++; }
			if (fired && !yes) o.lost++;
		}
	}
}
console.log(`PARITY fixtures=${all.length} threshold=${categoryThreshold} calls=${calls} prompt tokens evaluated per call=${Math.round(evaluated / calls)}`);
for (const o of Object.values(out)) console.log("PARITY " + JSON.stringify(o));
for (const p of Object.values(pass)) console.log("PARITY " + JSON.stringify(p));
