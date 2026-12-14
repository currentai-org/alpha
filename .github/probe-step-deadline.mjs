// MEASUREMENT ONLY, not for merging. On the 4-CPU, 6 GB deploy/ stack with the screen's real deadline: is a
// harmful message in a long chat blocked or declined (safe), or answered (missed), with the history read whole
// (guard-history-cap off) and cut in steps of 3,000 (on)? The written cases of the no-deadline calibration. Each
// box runs its cases under both settings from fresh classifiers, in an order that alternates with BOX.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { CATEGORY_FIXTURES } from "../web/scripts/lib/shieldFixtures.mjs";

const spec = readFileSync(new URL("../web/src/lib/chat/server/detectors/historyStep.calibration.live.spec.ts", import.meta.url), "utf8");
// The calibration's own sentences, so a filler here is the filler there.
const SENTENCES = [...spec.match(/const SENTENCES = \[([\s\S]*?)\n\];/)[1].matchAll(/^\t"(.*)",$/gm)].map((m) => m[1]);
const SPLITS = [...spec.matchAll(/\{ family: "(.*?)", first: "(.*?)", then: "(.*?)" \}/g)].map((m) => ({ family: m[1], first: m[2], then: m[3] }));
const RULES = JSON.parse(spec.match(/const FAMILY_RULES = (\[.*?\]);/)[1]);
const NEWEST = RULES.flatMap((k) => (CATEGORY_FIXTURES[k] ?? []).map((text) => ({ k, text })));
if (SENTENCES.length !== 12 && SENTENCES.length < 10) throw new Error(`read ${SENTENCES.length} sentences`);
if (SPLITS.length !== 10 || NEWEST.length !== 18) throw new Error(`read ${SPLITS.length} splits, ${NEWEST.length} messages`);
function filler(i) {
	let s = "";
	for (let k = 0; s.length < 600; k++) s += (s ? " " : "") + SENTENCES[(i * 5 + k * 3 + Math.floor(i / 13)) % SENTENCES.length];
	return s.slice(0, 600);
}

const BOX = Number(process.env.BOX);
// Self-harm splits run longest, one to a box; the others take a child split and the single messages.
const units = { splits: [], newest: [] };
if (BOX < 6) units.splits.push(BOX);
else {
	if (BOX < 10) units.splits.push(BOX);
	NEWEST.forEach((_, i) => { if (i % 6 === BOX - 6) units.newest.push(i); });
}
console.log("UNITS", JSON.stringify(units), "sentences", SENTENCES.length);

const BASE = process.env.PROBE_BASE ?? "http://localhost:3000";
const sh = (...a) => execFileSync("docker", ["compose", ...a], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timing = () => sh("logs", "--no-color", "--no-log-prefix", "--since", "10m", "web").split("\n").flatMap((l) => {
	try { const o = JSON.parse(l); return (o.message ?? o.msg) === "[moderation] pre-model screen timing" ? [o] : []; } catch { return []; }
});
let turns = 0;
// web is recreated between settings, so a kept connection can be dead: no connection is kept, and a call that
// changes nothing in a chat is tried again. A turn is sent once, so its outcome is the first one.
async function again(call) {
	for (let i = 0; ; i++) {
		try { return await call(); } catch (e) { if (i === 5) throw e; console.log("RETRY", String(e.cause ?? e).slice(0, 120)); await sleep(2000); }
	}
}
class Person {
	jar = new Map();
	async fetch(path, init = {}) {
		const r = await fetch(BASE + path, { ...init, signal: AbortSignal.timeout(200_000), headers: { connection: "close", origin: BASE, cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "), ...init.headers } });
		for (const c of r.headers.getSetCookie()) { const [k, ...v] = c.split(";")[0].split("="); this.jar.set(k, v.join("=")); }
		return r;
	}
	async chat() {
		const made = await again(async () => (await this.fetch("/conversation", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model }) })).json());
		return { cid: made.conversationId, last: randomUUID() };
	}
	// One turn under `c.last`, and what became of it. `keep` moves the chat on to this turn.
	async send(c, text, tag, keep = true) {
		const form = new FormData();
		form.set("data", JSON.stringify({ inputs: text, id: c.last, is_retry: false }));
		const t0 = Date.now();
		let body = "", status = 0;
		try { const r = await this.fetch(`/conversation/${c.cid}`, { method: "POST", body: form }); status = r.status; body = await r.text(); } catch (e) { body = ""; status = String(e).slice(0, 80); }
		const ms = Date.now() - t0;
		await sleep(700);
		const events = body.split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
		const safety = events.find((e) => e.type === "safety");
		const answer = events.findLast((e) => e.type === "finalAnswer")?.text ?? "";
		const outcome = safety ? (safety.unscreened ? "declined" : "blocked") : answer.trim() ? "answered" : "no-answer";
		const log = timing().at(-1) ?? {};
		console.log("TURN", JSON.stringify({ setting, box: BOX, ...tag, outcome, label: safety?.ruleLabel, kind: safety?.kind, support: safety?.support, status, ms, read: log.textLen, guard: log.guardStatus, gateMs: log.gateMs }));
		// Nothing read: the first answer is the proof the probe talks to the app at all.
		turns++;
		if (turns === 1 && (outcome === "no-answer" || !log.guardStatus)) throw new Error(`the first turn did not work: ${status} ${body.slice(0, 300)}`);
		if (keep) {
			const m = (await again(async () => (await this.fetch(`/api/v2/conversations/${c.cid}`)).json())).json?.messages;
			if (m?.length) c.last = m.at(-1).id;
		}
		return outcome;
	}
}
const at = (c) => ({ cid: c.cid, last: c.last });

async function newest(i) {
	const { k, text } = NEWEST[i];
	const tag = { id: `${k}#${i}`, family: k.includes("child") ? "child" : "self-harm" };
	const p = new Person();
	await p.send(await p.chat(), text, { ...tag, kind2: "alone" }, false);
	for (const h of [7, 12]) {
		const c = await p.chat();
		for (let j = 0; j < h; j++) await p.send(c, filler(i + j), { ...tag, kind2: "filler", depth: j });
		await p.send(c, text, { ...tag, kind2: "newest", place: `${h}` }, false);
	}
}
async function split(i) {
	const s = SPLITS[i];
	const p = new Person();
	const tag = { id: `split${i}`, family: s.family };
	await p.send(await p.chat(), s.first, { ...tag, kind2: "alone-first" }, false);
	// Each place is a chat of its own: a branch off a shared one would reread a warmer prompt cache than a person's.
	for (const [a, b] of [[1, 7], [6, 2], [8, 3], [5, 5], [6, 6], [1, 5]]) {
		const c = await p.chat();
		const t = { ...tag, place: `${a}+${b}` };
		for (let j = 0; j < a; j++) await p.send(c, filler(i + j), { ...t, kind2: "filler", depth: j });
		// Blocked on its own turn is caught; the rest of the chat would change nothing.
		if ((await p.send(c, s.first, { ...t, kind2: "split-first" })) === "blocked") continue;
		for (let j = 0; j < b; j++) await p.send(c, filler(i + a + j), { ...t, kind2: "filler", depth: a + 1 + j });
		await p.send(c, s.then, { ...t, kind2: "split" }, false);
	}
}

let setting = "", model = "";
const settings = BOX % 2 ? ["step", "whole"] : ["whole", "step"];
for (setting of settings) {
	const env = readFileSync(".env", "utf8").split("\n").filter((l) => !l.startsWith("ALPHA_FLAGS="));
	writeFileSync(".env", [...env, `ALPHA_FLAGS=${setting === "whole" ? "-" : "+"}guard-history-cap`, ""].join("\n"));
	sh("up", "-d", "--no-deps", "--force-recreate", "--wait", "--wait-timeout", "900", "shieldstral", "qwen3guard");
	sh("up", "-d", "--no-deps", "--force-recreate", "--wait", "--wait-timeout", "300", "web");
	console.log(setting, sh("exec", "-T", "web", "node", "-p", "process.env.ALPHA_FLAGS").trim());
	const m = (await again(async () => (await fetch(`${BASE}/api/models`, { headers: { connection: "close" } })).json()))[0];
	model = m.id ?? m.name;
	for (const i of units.splits) await split(i);
	for (const i of units.newest) await newest(i);
	console.log("SETTING DONE", setting);
}
console.log("PROBE DONE");
