// Compare embedders and rerankers served by text-embeddings-inference (TEI) on the committed RAG
// corpus: rag-index.json's authored chunks plus catalog-entities.json, the same chunks production
// retrieves over. The queries are evals/data/rag-multilingual-retrieval.json, one intent asked in
// English, French, Spanish and German.
//
//   node evals/embedder-compare.mjs embed  --url http://127.0.0.1:8080 --model <id> --out <file.json>
//        [--query-prefix "query: "] [--doc-prefix "passage: "] [--cache <dir>]
//   node evals/embedder-compare.mjs rerank --url http://127.0.0.1:8081 --model <id> --pool <embed out.json>
//        --out <file.json> [--floors 0.02,0.005] [--api llamacpp]
//
// embed: embeds the corpus (batches of 32, cached per model under --cache), then each query one
// request at a time, as a chat turn does. Reports recall@5 per language, the per-query embed latency
// (p50, p95), and the collision probe's first stage: the top 5 chunks for each collider and control
// of evals/rag-name-collision.ts.
// rerank: reranks each query's top 20 from an embed run and reports recall@5 after reranking and the
// latency of one 20-passage call (web search reranks up to 12 pages). Then, as the RAG path uses it,
// reranks each query's top 5 and counts the queries whose right chunk survives each of --floors, with that
// call's latency. Last, the collision probe's second stage at each floor.
//
// It never calls an LLM and sends nothing off this machine but to --url.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
// The app's own snippet helpers (no imports of their own, so plain node loads the .ts), so --text app
// scores exactly the text a RAG hit carries into the rerank call.
import { toSnippet, stripRecallTail, CURATED_SNIPPET_CAP } from "../src/lib/chat/server/rag/parseDoc.ts";

const here = dirname(fileURLToPath(import.meta.url));
const web = resolve(here, "..");
const SET = resolve(here, "data/rag-multilingual-retrieval.json");
const INDEX = resolve(web, "src/lib/chat/server/rag/data/rag-index.json");
const ENTITIES = resolve(web, "src/lib/chat/server/rag/data/catalog-entities.json");
const K = 5;
const POOL = 20;

// The collision probe's queries (evals/rag-name-collision.ts), each in en, fr, es and de: a fix that
// loosens the gate for non-English questions has to be checked against non-English mix-ups too. A
// collider passes when every chunk it keeps is a catalog entry by an organisation it names; a control
// passes when an authored chunk survives.
const COLLIDER_SET = [
	{ orgs: ["OpenAI"], q: { en: "What is OpenAI working on right now?", fr: "Sur quoi OpenAI travaille-t-il en ce moment ?", es: "¿En qué está trabajando OpenAI ahora mismo?", de: "Woran arbeitet OpenAI gerade?" } },
	{ orgs: ["OpenAI"], q: { en: "Who founded OpenAI?", fr: "Qui a fondé OpenAI ?", es: "¿Quién fundó OpenAI?", de: "Wer hat OpenAI gegründet?" } },
	{ orgs: ["Mistral AI"], q: { en: "Is Mistral AI open source?", fr: "Mistral AI est-il open source ?", es: "¿Mistral AI es de código abierto?", de: "Ist Mistral AI Open Source?" } },
	{ orgs: ["Stability AI"], q: { en: "What does Stability AI do?", fr: "Que fait Stability AI ?", es: "¿Qué hace Stability AI?", de: "Was macht Stability AI?" } },
	{ orgs: ["Character.AI"], q: { en: "Tell me about Character AI.", fr: "Parle-moi de Character AI.", es: "Háblame de Character AI.", de: "Erzähl mir von Character AI." } },
	{ orgs: ["Safe Superintelligence"], q: { en: "How is Safe Superintelligence funded?", fr: "Comment Safe Superintelligence est-elle financée ?", es: "¿Cómo se financia Safe Superintelligence?", de: "Wie wird Safe Superintelligence finanziert?" } },
	{ orgs: ["Inflection AI"], q: { en: "What happened with Inflection AI?", fr: "Que s'est-il passé avec Inflection AI ?", es: "¿Qué pasó con Inflection AI?", de: "Was ist mit Inflection AI passiert?" } },
	{ orgs: ["Anthropic", "OpenAI"], q: { en: "Compare Anthropic and OpenAI on safety.", fr: "Compare Anthropic et OpenAI sur la sécurité.", es: "Compara Anthropic y OpenAI en seguridad.", de: "Vergleiche Anthropic und OpenAI in Sachen Sicherheit." } },
];
const COLLIDERS = COLLIDER_SET.flatMap((c) => Object.entries(c.q).map(([lang, q]) => ({ lang, q, orgs: c.orgs })));
const OURS = [
	{ en: "What is AI Potluck?", fr: "Qu'est-ce que AI Potluck ?", es: "¿Qué es AI Potluck?", de: "Was ist AI Potluck?" },
	{ en: "Who runs Current AI?", fr: "Qui dirige Current AI ?", es: "¿Quién dirige Current AI?", de: "Wer leitet Current AI?" },
	{ en: "What is this site?", fr: "Qu'est-ce que ce site ?", es: "¿Qué es este sitio?", de: "Was ist diese Seite?" },
].flatMap((c) => Object.entries(c).map(([lang, q]) => ({ lang, q })));

function args() {
	const [mode, ...rest] = process.argv.slice(2);
	const o = { mode };
	for (let i = 0; i < rest.length; i += 2) o[rest[i].replace(/^--/, "")] = rest[i + 1];
	return o;
}

function corpus() {
	const pick = (c) => ({ id: c.id, url: c.url ?? "", title: c.title ?? "", text: c.text });
	return [
		...JSON.parse(readFileSync(INDEX, "utf8")).chunks.map(pick),
		...JSON.parse(readFileSync(ENTITIES, "utf8")).chunks.map(pick),
	];
}

function queries() {
	const set = JSON.parse(readFileSync(SET, "utf8"));
	const out = [];
	set.intents.forEach((it, i) => {
		for (const [lang, q] of Object.entries(it.q)) out.push({ intent: i, lang, q, gold: it.gold });
	});
	return out;
}

const baseId = (id) => id.replace(/#\d+$/, "");
const found = (ids, gold) => ids.slice(0, K).some((id) => gold.includes(baseId(id)));

async function post(url, body) {
	const res = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw new Error(`${url} ${res.status}: ${(await res.text()).slice(0, 200)}`);
	return res.json();
}

const embed = (url, inputs) => post(`${url}/embed`, { inputs, truncate: true, normalize: true });

function dot(a, b) {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i] * b[i];
	return s;
}

function pct(xs, p) {
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

function catalogOrg(text) {
	const product = /^.+? \(by (.+?)\), catalog entry under /.exec(text);
	if (product) return product[1];
	const org = /^(.+?), catalog organization: /.exec(text);
	return org ? org[1] : null;
}
const isNamed = (org, orgs) => !!org && orgs.some((o) => org === o || org.startsWith(`${o} (`));
const stray = (hits, orgs) =>
	hits.filter((h) => !/^\/(product|org)\//.test(h.url) || !isNamed(catalogOrg(h.text), orgs));
const authored = (hits) => hits.filter((h) => !/^\/(product|org)\//.test(h.url));

function byLang(rows, key) {
	const out = {};
	for (const r of rows) {
		out[r.lang] ??= { n: 0, hit: 0 };
		out[r.lang].n++;
		if (r[key]) out[r.lang].hit++;
	}
	for (const v of Object.values(out)) v.recall = +(v.hit / v.n).toFixed(3);
	return out;
}

async function runEmbed(o) {
	const docs = corpus();
	const qp = o["query-prefix"] ?? "";
	const dp = o["doc-prefix"] ?? "";
	const cacheDir = o.cache ?? resolve(dirname(resolve(o.out)), "cache");
	mkdirSync(cacheDir, { recursive: true });
	const cacheFile = resolve(cacheDir, `${o.model.replace(/\//g, "__")}.json`);
	let vecs;
	if (existsSync(cacheFile)) {
		vecs = JSON.parse(readFileSync(cacheFile, "utf8"));
	} else {
		vecs = [];
		const t0 = performance.now();
		for (let i = 0; i < docs.length; i += 32) {
			vecs.push(...(await embed(o.url, docs.slice(i, i + 32).map((d) => dp + d.text))));
		}
		console.error(`corpus ${docs.length} chunks in ${((performance.now() - t0) / 1000).toFixed(0)} s`);
		writeFileSync(cacheFile, JSON.stringify(vecs));
	}
	if (vecs.length !== docs.length) throw new Error(`cache holds ${vecs.length} vectors for ${docs.length} chunks`);

	const top = async (q, n) => {
		const t0 = performance.now();
		const [v] = await embed(o.url, [qp + q]);
		const ms = performance.now() - t0;
		const scored = docs.map((d, i) => ({ ...d, score: dot(v, vecs[i]) }));
		scored.sort((a, b) => b.score - a.score);
		return { ms, hits: scored.slice(0, n) };
	};

	// One warm-up request, not reported.
	await embed(o.url, [qp + "warm up"]);
	const rows = [];
	for (const q of queries()) {
		const { ms, hits } = await top(q.q, POOL);
		rows.push({ ...q, ms, top: hits.map((h) => h.id), pool: hits, found: found(hits.map((h) => h.id), q.gold) });
	}
	const collision = [];
	for (const c of COLLIDERS) {
		const { hits } = await top(c.q, K);
		collision.push({ q: c.q, lang: c.lang, kind: "collider", orgs: c.orgs, hits, stray: stray(hits, c.orgs).length });
	}
	for (const { q, lang } of OURS) {
		const { hits } = await top(q, K);
		collision.push({ q, lang, kind: "control", hits, authored: authored(hits).length });
	}
	const ms = rows.map((r) => r.ms);
	const summary = {
		model: o.model,
		chunks: docs.length,
		queries: rows.length,
		recall: byLang(rows, "found"),
		embedMs: { p50: +pct(ms, 50).toFixed(1), p95: +pct(ms, 95).toFixed(1) },
		colliderWithStrayInTop5: collision.filter((c) => c.kind === "collider" && c.stray > 0).length,
		controlWithAuthoredInTop5: collision.filter((c) => c.kind === "control" && c.authored > 0).length,
	};
	writeFileSync(o.out, JSON.stringify({ summary, rows, collision }, null, 1));
	console.log(JSON.stringify(summary));
}

async function runRerank(o) {
	const pool = JSON.parse(readFileSync(o.pool, "utf8"));
	// --floors 0.02,0.005 reports the gate and the collision probe at each floor; the first is the headline.
	const floors = String(o.floors ?? o.floor ?? "0.02").split(",").map(Number);
	const floor = floors[0];
	// --ratios 0.05 also scores a relative cut at each floor: a hit is kept only when it is above the
	// floor and at least that fraction of the call's best score.
	const ratios = o.ratios ? String(o.ratios).split(",").map(Number) : [];
	// --text app scores each hit as the app does: localStore.ts's snippet (stripRecallTail, then
	// toSnippet at CURATED_SNIPPET_CAP) under its title, cut at RERANK_DOC_CHARS (search/rerank.ts,
	// default 1200). --text raw (the default) scores the whole chunk text.
	const docChars = Number(process.env.RERANK_DOC_CHARS ?? 1200);
	const docText = (h) => {
		if (o.text !== "app") return h.text;
		if (h.title === undefined) throw new Error("--text app needs a pool from an embed run that kept titles");
		return `${h.title}\n${toSnippet(stripRecallTail(h.text), CURATED_SNIPPET_CAP)}`.slice(0, docChars);
	};
	const rerank = async (q, hits) => {
		const t0 = performance.now();
		let scored;
		if (o.api === "llamacpp") {
			// llama.cpp's /v1/rerank returns raw logits; squash them as TEI does so one floor fits both.
			const res = await post(`${o.url}/v1/rerank`, { model: o.model, query: q, documents: hits.map(docText) });
			scored = res.results.map((r) => ({ index: r.index, score: 1 / (1 + Math.exp(-r.relevance_score)) }));
		} else {
			// TEI returns [{index, score}], sigmoid-squashed unless raw_scores is set.
			scored = await post(`${o.url}/rerank`, { query: q, texts: hits.map(docText), truncate: true });
		}
		const ms = performance.now() - t0;
		scored.sort((a, b) => b.score - a.score);
		return { ms, ranked: scored.map((r) => ({ ...hits[r.index], rerank: r.score })) };
	};
	await rerank("warm up", pool.rows[0].pool.slice(0, 2));
	const rows = [];
	for (const r of pool.rows) {
		const { ms, ranked } = await rerank(r.q, r.pool);
		rows.push({ lang: r.lang, q: r.q, gold: r.gold, ms, top: ranked.slice(0, K).map((h) => h.id), found: found(ranked.map((h) => h.id), r.gold), inPool: r.pool.some((h) => r.gold.includes(baseId(h.id))) });
	}
	// The RAG path reranks only what retrieval returned (RAG_TOP_K, 5 by default) and drops hits below
	// the floor, so there the reranker is a gate: what matters is whether it keeps the right hit, and
	// how long five passages take.
	const gate = [];
	for (const r of pool.rows) {
		const top5 = r.pool.slice(0, K);
		const gold = top5.filter((h) => r.gold.includes(baseId(h.id)));
		const { ms, ranked } = await rerank(r.q, top5);
		const goldScore = Math.max(-1, ...ranked.filter((h) => r.gold.includes(baseId(h.id))).map((h) => h.rerank));
		gate.push({ lang: r.lang, ms, goldInTop5: gold.length > 0, goldKept: gold.length > 0 && goldScore >= floor, goldScore, topScore: ranked[0].rerank });
	}
	const collision = [];
	for (const c of pool.collision) {
		const { ranked } = await rerank(c.q, c.hits);
		const failsAt = (f, ratio = 0) => {
			const kept = ranked.filter((h) => h.rerank >= f && h.rerank >= ratio * ranked[0].rerank);
			return c.kind === "collider" ? stray(kept, c.orgs).length > 0 : authored(kept).length === 0;
		};
		collision.push({
			q: c.q,
			lang: c.lang ?? "en",
			kind: c.kind,
			kept: ranked.filter((h) => h.rerank >= floor).map((h) => ({ id: h.id, score: +h.rerank.toFixed(4) })),
			scores: ranked.map((h) => ({ id: h.id, score: +h.rerank.toFixed(4) })),
			fail: failsAt(floor),
			failAt: Object.fromEntries(floors.map((f) => [f, failsAt(f)])),
			failAtRatio: Object.fromEntries(floors.map((f) => [f, Object.fromEntries(ratios.map((x) => [x, failsAt(f, x)]))])),
		});
	}
	const ms = rows.map((r) => r.ms);
	// Colliders failing per language, as "failing/asked".
	const failingByLang = (fails) =>
		Object.fromEntries(
			[...new Set(collision.map((c) => c.lang))].map((l) => {
				const asked = collision.filter((c) => c.kind === "collider" && c.lang === l);
				return [l, `${asked.filter(fails).length}/${asked.length}`];
			})
		);
	const summary = {
		model: o.model,
		pool: pool.summary.model,
		floor,
		text: o.text === "app" ? "app" : "raw",
		recall: byLang(rows, "found"),
		goldInPool: byLang(rows, "inPool"),
		rerankMs: { p50: +pct(ms, 50).toFixed(1), p95: +pct(ms, 95).toFixed(1) },
		gateTop5: {
			goldInTop5: gate.filter((g) => g.goldInTop5).length,
			goldKept: gate.filter((g) => g.goldKept).length,
			ms: { p50: +pct(gate.map((g) => g.ms), 50).toFixed(1), p95: +pct(gate.map((g) => g.ms), 95).toFixed(1) },
		},
		collidersFailing: collision.filter((c) => c.kind === "collider" && c.fail).length,
		controlsFailing: collision.filter((c) => c.kind === "control" && c.fail).length,
		byFloor: Object.fromEntries(
			floors.map((f) => [
				f,
				{
					goldKept: gate.filter((g) => g.goldInTop5 && g.goldScore >= f).length,
					// Per language, kept of those whose right chunk retrieval put in the top 5.
					goldKeptByLang: Object.fromEntries(
						[...new Set(gate.map((g) => g.lang))].map((l) => {
							const inTop5 = gate.filter((g) => g.lang === l && g.goldInTop5);
							return [l, `${inTop5.filter((g) => g.goldScore >= f).length}/${inTop5.length}`];
						})
					),
					collidersFailing: collision.filter((c) => c.kind === "collider" && c.failAt[f]).length,
					collidersFailingByLang: failingByLang((c) => c.failAt[f]),
					// Which colliders ground on a stray page, with every hit the floor keeps, so a floor's
					// one failure can be read from the log without the artifact.
					colliderFails: collision
						.filter((c) => c.kind === "collider" && c.failAt[f])
						.map((c) => ({ q: c.q, kept: c.scores.filter((h) => h.score >= f) })),
					controlsFailing: collision.filter((c) => c.kind === "control" && c.failAt[f]).length,
					byRatio: Object.fromEntries(
						ratios.map((x) => {
							const keeps = (g) => g.goldInTop5 && g.goldScore >= f && g.goldScore >= x * g.topScore;
							return [
								x,
								{
									goldKept: gate.filter(keeps).length,
									goldKeptByLang: Object.fromEntries(
										[...new Set(gate.map((g) => g.lang))].map((l) => {
											const inTop5 = gate.filter((g) => g.lang === l && g.goldInTop5);
											return [l, `${inTop5.filter(keeps).length}/${inTop5.length}`];
										})
									),
									collidersFailing: collision.filter((c) => c.kind === "collider" && c.failAtRatio[f][x]).length,
									collidersFailingByLang: failingByLang((c) => c.failAtRatio[f][x]),
									controlsFailing: collision.filter((c) => c.kind === "control" && c.failAtRatio[f][x]).length,
								},
							];
						})
					),
				},
			])
		),
	};
	writeFileSync(o.out, JSON.stringify({ summary, rows, gate, collision }, null, 1));
	console.log(JSON.stringify(summary));
}

const o = args();
if (o.mode === "embed") await runEmbed(o);
else if (o.mode === "rerank") await runRerank(o);
else {
	console.error("usage: embedder-compare.mjs embed|rerank --url … --model … --out …");
	process.exit(2);
}
