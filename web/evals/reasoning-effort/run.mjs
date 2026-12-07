#!/usr/bin/env node
// A/B of one model's reasoning effort on ordinary, search-needing chat turns, through a running
// deployment's own chat API. Arm "default" chooses nothing, so its turns send whatever the
// deployment's ordinary row sends; the other arm chooses an effort in its settings. Two guest
// sessions, one new conversation per prompt (deleted afterwards), web search on. Writes one JSON
// line per turn, answer text included.
//
//   node web/evals/reasoning-effort/run.mjs <base-url> [out.jsonl] [rounds] [model] [effort]
import { writeFileSync, appendFileSync } from "node:fs";

const BASE = process.argv[2];
if (!BASE) throw new Error("usage: run.mjs <base-url> [out.jsonl] [rounds] [model] [effort]");
const OUT = process.argv[3] ?? "results.jsonl";
const ROUNDS = Number(process.argv[4] ?? 1);
const MODEL = process.argv[5] ?? "mistral-large-2610";
const EFFORT = process.argv[6] ?? "low";
const ORIGIN = new URL(BASE).origin;
const CONCURRENCY = 4;

const PROMPTS = [
	"What is the latest stable release of PostgreSQL, and when did it come out?",
	"Who won the most recent Tour de France, and by what margin?",
	"What is the current population estimate for Lyon, and which source gives it?",
	"What are the opening hours of the Musée d'Orsay this week?",
	"What did the European Central Bank decide at its most recent rate meeting?",
	"What is the latest version of the Rust compiler, and name one notable change in it.",
	"How much does a Raspberry Pi 5 with 8 GB cost right now from two different retailers?",
	"How many people attended the most recent FOSDEM?",
	"What is the weather forecast for Paris tomorrow?",
	"Which countries have ratified the Council of Europe framework convention on AI so far?",
	"What is Mistral AI's most recent model release, and what is it for?",
	"What are the current direct train options from Paris to Geneva, and how long do they take?",
];

function jar() {
	let cookie = "";
	return {
		remember(res) {
			// A cookie's value may itself hold "=" (base64 padding), so split on the first one only.
			const pair = (c) => {
				const at = c.indexOf("=");
				return at < 0 ? [c, ""] : [c.slice(0, at), c.slice(at + 1)];
			};
			const map = new Map(cookie ? cookie.split("; ").map(pair) : []);
			for (const c of res.headers.getSetCookie?.() ?? []) {
				const [k, v] = pair(c.split(";")[0]);
				if (k) map.set(k, v);
			}
			cookie = [...map].map(([k, v]) => `${k}=${v}`).join("; ");
		},
		headers(extra = {}) {
			return { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...extra };
		},
	};
}

async function session(arm) {
	const j = jar();
	j.remember(await fetch(`${BASE}/chat/api/models`, { headers: j.headers() }));
	// A first conversation establishes the guest session cookie.
	const c = await fetch(`${BASE}/chat/conversation`, {
		method: "POST",
		headers: j.headers({ "content-type": "application/json" }),
		body: JSON.stringify({ model: MODEL }),
	});
	j.remember(c);
	if (!c.ok) throw new Error(`${arm}: create -> ${c.status}`);
	const { conversationId } = await c.json();
	await fetch(`${BASE}/chat/conversation/${conversationId}`, { method: "DELETE", headers: j.headers() });
	if (arm !== "default") {
		const s = await fetch(`${BASE}/chat/api/v2/user/settings`, {
			method: "POST",
			headers: j.headers({ "content-type": "application/json" }),
			body: JSON.stringify({ reasoningEffortOverrides: { [MODEL]: arm } }),
		});
		if (!s.ok) throw new Error(`${arm}: settings -> ${s.status} ${await s.text()}`);
	}
	const g = await fetch(`${BASE}/chat/api/v2/user/settings`, { headers: j.headers() });
	const body = await g.text();
	const effort = /"reasoningEffortOverrides":\{([^}]*)\}/.exec(body)?.[1] ?? "?";
	console.error(`${arm}: settings reasoningEffortOverrides {${effort}}`);
	return j;
}

async function turn(j, arm, i, round) {
	const rec = { arm, prompt: i, round, wallMs: 0, firstTokenMs: null, answerChars: 0, reasoningChars: 0, types: {}, declined: null, error: null };
	const started = Date.now();
	let conversationId;
	try {
		const c = await fetch(`${BASE}/chat/conversation`, {
			method: "POST",
			headers: j.headers({ "content-type": "application/json" }),
			body: JSON.stringify({ model: MODEL }),
		});
		j.remember(c);
		if (!c.ok) throw new Error(`create -> ${c.status}`);
		({ conversationId } = await c.json());
		const t0 = Date.now();
		const form = new FormData();
		form.set("data", JSON.stringify({ inputs: PROMPTS[i], id: crypto.randomUUID(), is_retry: false, webSearchMode: "auto" }));
		const res = await fetch(`${BASE}/chat/conversation/${conversationId}`, {
			method: "POST",
			headers: j.headers(),
			body: form,
			signal: AbortSignal.timeout(260_000),
		});
		if (!res.ok) throw new Error(`turn -> ${res.status}`);
		const dec = new TextDecoder();
		let buf = "";
		let text = "";
		for await (const chunk of res.body) {
			buf += dec.decode(chunk, { stream: true });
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
				const key = ev.type === "status" ? `status:${ev.status}` : ev.type;
				rec.types[key] = (rec.types[key] ?? 0) + 1;
				if (ev.type === "stream" && typeof ev.token === "string") {
					if (rec.firstTokenMs === null && ev.token.trim()) rec.firstTokenMs = Date.now() - t0;
					text += ev.token;
				} else if (ev.type === "reasoning" && typeof ev.token === "string") rec.reasoningChars += ev.token.length;
				else if (ev.type === "finalAnswer" && typeof ev.text === "string" && !text) text = ev.text;
				else if (ev.type === "fixedReply") rec.declined = `fixedReply:${ev.kind}`;
				else if (ev.type === "status" && ev.status === "error") rec.declined = `error ${ev.statusCode ?? ""} ${ev.message ?? ""}`.trim();
			}
		}
		rec.answerChars = text.trim().length;
		rec.text = text.trim();
		rec.wallMs = Date.now() - t0;
	} catch (e) {
		rec.error = String(e.message ?? e);
		rec.wallMs = Date.now() - started;
	} finally {
		if (conversationId)
			await fetch(`${BASE}/chat/conversation/${conversationId}`, { method: "DELETE", headers: j.headers() }).catch(() => {});
	}
	rec.answered = !rec.error && !rec.declined && rec.answerChars > 0;
	appendFileSync(OUT, JSON.stringify(rec) + "\n");
	console.error(`${arm} p${i} r${round}: ${rec.answered ? "answered" : "NO ANSWER"} ${(rec.wallMs / 1000).toFixed(1)}s ${rec.error ?? rec.declined ?? ""}`);
	return rec;
}

const arms = { default: await session("default"), [EFFORT]: await session(EFFORT) };
writeFileSync(OUT, "");
const jobs = [];
for (let r = 0; r < ROUNDS; r++)
	for (let i = 0; i < PROMPTS.length; i++) {
		const order = (i + r) % 2 ? [EFFORT, "default"] : ["default", EFFORT];
		for (const arm of order) jobs.push(() => turn(arms[arm], arm, i, r));
	}
let next = 0;
await Promise.all(
	Array.from({ length: CONCURRENCY }, async () => {
		while (next < jobs.length) await jobs[next++]();
	})
);
console.error("done");
