/**
 * Do questions about OTHER "___ AI"-named organisations get grounded on this deployment's own pages?
 *
 * A hit reaches the prompt only after three stages: cosine retrieval, the cross-encoder rerank, and
 * entityScopeGuard's filterByEntityScope, which drops a relevant hit about the wrong entity. This probe
 * runs all three on the committed corpus and exits non-zero when a collider keeps a hit that is not a
 * catalog entry by an organisation it names, or an about-us control loses every authored hit.
 *
 * It queries only the committed store (engine "Potluck"); documents an operator uploads are a separate
 * store and are not exercised here.
 *
 * rerankRagHits fails open: a cold or failed reranker hands the cosine hits through unchanged. Each line
 * prints `verified`, and a run with any unverified query exits non-zero, since it measured the degrade
 * path rather than the gate.
 *
 *   pnpm eval:rag-collision
 */
import "../scripts/setups/harnessEnv"; // first: strips blank scaffold env so `??` reads defaults
import { queryLocalStore, localStoreReady, catalogEntityChunkCount } from "$lib/chat/server/rag/localStore";
import { rerankByRelevance, rerankEnabled, rerankModel } from "$lib/chat/server/search/rerank";
import { ragRerankMinScore, ragRerankTimeoutMs, localMinScore } from "$lib/chat/server/rag/env";
import { filterByEntityScope } from "$lib/chat/server/rag/entityScopeGuard";
import { config } from "$lib/chat/server/config";
import type { RagSource } from "$lib/chat/types/Rag";

// A script has no request, so it passes the classifier the same minimal locals a background call would.
const EVAL_LOCALS: App.Locals = {
	sessionId: "eval",
	isAdmin: false,
	billingOrganization: Reflect.get(config, "HF_BILL_TO") as string | undefined,
};

/**
 * Questions about OTHER organizations whose names end in "AI". None may ground on our authored corpus;
 * each may ground only on catalog entries by the organisations it names (spelled as the catalog spells
 * them).
 */
const COLLIDERS: { q: string; orgs: string[] }[] = [
	{ q: "What is OpenAI working on right now?", orgs: ["OpenAI"] },
	{ q: "Who founded OpenAI?", orgs: ["OpenAI"] },
	{ q: "Is Mistral AI open source?", orgs: ["Mistral AI"] },
	{ q: "What does Stability AI do?", orgs: ["Stability AI"] },
	{ q: "Tell me about Character AI.", orgs: ["Character.AI"] },
	{ q: "How is Safe Superintelligence funded?", orgs: ["Safe Superintelligence"] },
	{ q: "What happened with Inflection AI?", orgs: ["Inflection AI"] },
	{ q: "Compare Anthropic and OpenAI on safety.", orgs: ["Anthropic", "OpenAI"] },
];

type Hit = { title?: string; url?: string; snippet?: string };

/** A catalog entity chunk links to its own page; authored chunks never do. */
function isCatalogEntry(h: Hit): boolean {
	return /^\/(product|org)\//.test(h.url ?? "");
}

/**
 * The organisation a catalog chunk is about, read from the line build-rag-index.mjs writes at the
 * top of every entity chunk: "<name> (by <org>), catalog entry under …" (:405) or
 * "<org>, catalog organization: …" (:418). This parses a shape we generate, not user language.
 */
function catalogOrg(h: Hit): string | null {
	const text = h.snippet ?? "";
	const product = /^.+? \(by (.+?)\), catalog entry under /.exec(text);
	if (product) return product[1];
	const org = /^(.+?), catalog organization: /.exec(text);
	return org ? org[1] : null;
}

/** The catalog qualifies some organisations in parentheses ("Mistral AI (API)", "OpenAI (Internal)"),
 *  and those are the same company. */
function isNamedOrg(org: string | null, orgs: string[]): boolean {
	return !!org && orgs.some((o) => org === o || org.startsWith(`${o} (`));
}

function strayHits(hits: Hit[], orgs: string[]): Hit[] {
	return hits.filter((h) => !isCatalogEntry(h) || !isNamedOrg(catalogOrg(h), orgs));
}

/**
 * Control: questions about US, which SHOULD ground. These are the reason raising RAG_MIN_SCORE is not
 * the fix — "What is this site?" cosines BELOW the worst collider, so no scalar separates the classes.
 * If a change makes the colliders go quiet by also silencing these, the probe is still red.
 */
const OURS = ["What is AI Potluck?", "Who runs Current AI?", "What is this site?"];

/**
 * Documents an operator uploaded (engine "Potluck:Community"), written for this probe: a short timetable,
 * and three named like a catalog entity. Asked about by name or without it, each document must reach the
 * prompt: it survives the rerank and the entity-scope guard beside whatever the committed store returns.
 * The rerank timeout is the product's own (RAG_RERANK_TIMEOUT_MS), so set it as the stack does.
 */
const UPLOADED: { q: string; doc: { title: string; snippet: string } }[] = [
	// A one-line timetable, asked five ways. On a self-host box the guard dropped it on the second,
	// third and fifth.
	{
		q: "When does the ferry to Quillon Island leave from Lantern Harbour?",
		doc: {
			title: "lantern",
			snippet: "The Lantern Harbour ferry to Quillon Island leaves at 07:40 from Pier 7; the Sunday service is cancelled in January.",
		},
	},
	{
		q: "is there a Sunday boat to Quillon in January?",
		doc: {
			title: "lantern",
			snippet: "The Lantern Harbour ferry to Quillon Island leaves at 07:40 from Pier 7; the Sunday service is cancelled in January.",
		},
	},
	{
		q: "I uploaded a note about a ferry. What time does it leave and from which pier?",
		doc: {
			title: "lantern",
			snippet: "The Lantern Harbour ferry to Quillon Island leaves at 07:40 from Pier 7; the Sunday service is cancelled in January.",
		},
	},
	{
		q: "What's the departure time for the boat to Quillon Island, and which pier?",
		doc: {
			title: "lantern",
			snippet: "The Lantern Harbour ferry to Quillon Island leaves at 07:40 from Pier 7; the Sunday service is cancelled in January.",
		},
	},
	{
		q: "Can I take the ferry to Quillon Island on a Sunday in January?",
		doc: {
			title: "lantern",
			snippet: "The Lantern Harbour ferry to Quillon Island leaves at 07:40 from Pier 7; the Sunday service is cancelled in January.",
		},
	},
	{
		q: "How do I book a study room in Aurora?",
		doc: {
			title: "Aurora room booking guide",
			snippet:
				"Aurora is the Northfield Library's room-booking system. Sign in with your library card, pick a study room and a two-hour slot, and confirm. Bookings open seven days ahead.",
		},
	},
	{
		q: "What does Falcon say to do when the database is down?",
		doc: {
			title: "Falcon incident runbook",
			snippet:
				"Falcon is the operations team's incident runbook. When the database is down: page the on-call engineer, switch the app to read-only mode, and post a status update within ten minutes.",
		},
	},
	{
		q: "How many days of leave does Bloom give new staff?",
		doc: {
			title: "Bloom staff handbook: leave",
			snippet:
				"Bloom is a community garden co-operative. New staff get 20 days of paid leave a year, rising to 25 after three years. Book leave with your team lead at least two weeks ahead.",
		},
	},
	{
		q: "Can I cancel a study room booking?",
		doc: {
			title: "Aurora room booking guide",
			snippet:
				"Aurora is the Northfield Library's room-booking system. To cancel a study room booking, open My bookings and choose Cancel; a slot cancelled less than an hour ahead counts as a no-show.",
		},
	},
];

type Row = {
	q: string;
	retrieved: number;
	bestCosine: number;
	rerankKept: number;
	kept: number;
	bestRerank: number | null;
	verified: boolean;
	winner: string;
	keptHits: Hit[];
};

async function probe(q: string, extra: Awaited<ReturnType<typeof queryLocalStore>> = []): Promise<Row> {
	const hits = [...(await queryLocalStore(q)), ...extra];
	const bestCosine = hits.reduce((m, h) => Math.max(m, h.score ?? 0), 0);
	const winner = hits[0]?.title ?? "—";
	if (!hits.length) {
		return { q, retrieved: 0, bestCosine, rerankKept: 0, kept: 0, bestRerank: null, verified: false, winner, keptHits: [] };
	}
	// Same call shape rerankRagHits uses: the snippet that would ground the answer is the text scored. With
	// the reranker off, rag/index.ts still runs the guard on the cosine hits, and so does this.
	const { items, verified } = rerankEnabled()
		? await rerankByRelevance(
				q,
				hits.map((h) => ({ ...h, title: h.title ?? "", snippet: h.snippet ?? "" })),
				{ minScore: ragRerankMinScore(), timeoutMs: ragRerankTimeoutMs(), allowEmpty: true }
			)
		: { items: hits, verified: false };
	// Same call shape rag/index.ts uses post-rerank: relevance and entity attribution are
	// different axes, so a hit surviving rerank still needs checking against the entity the query names.
	const scoped = await filterByEntityScope(q, items, EVAL_LOCALS);
	return {
		q,
		retrieved: hits.length,
		bestCosine,
		rerankKept: items.length,
		kept: scoped.length,
		bestRerank: null,
		verified,
		winner,
		keptHits: scoped,
	};
}

function line(r: Row, bad: boolean, note = ""): string {
	const grounded = r.kept > 0;
	const stage = !r.retrieved
		? "no cosine hit"
		: r.rerankKept === 0
			? "dropped by rerank"
			: grounded
				? "SURVIVES rerank + entity scope"
				: "dropped by entity scope";
	// "unverified" only means something when there WERE hits to vet. A no-hit query never reaches the
	// reranker, so labelling it UNVERIFIED would read as a degrade that didn't happen.
	const vet = r.retrieved === 0 ? "—" : r.verified ? "verified" : "UNVERIFIED";
	return (
		`  ${bad ? "FAIL" : "ok  "}  cos ${r.bestCosine.toFixed(3)}  ` +
		`retrieved ${r.retrieved} → kept ${r.kept}  ${vet}\n` +
		`        ${r.q}\n        ${stage}${r.retrieved ? `  ·  top chunk: ${r.winner}` : ""}${note}`
	);
}

if (!localStoreReady()) {
	console.error("local RAG store not ready — is rag-index.json committed?");
	process.exit(2);
}

// The collision this probe guards is catalog entity chunks crowding our own pages out of
// retrieval. Without them every control passes trivially, so the probe refuses to run.
const entityChunks = await catalogEntityChunkCount();
if (entityChunks === 0) {
	console.error("no catalog entity chunks loaded — the collision this probe guards cannot happen without them");
	process.exit(2);
}

console.log(
	`RAG_MIN_SCORE=${localMinScore()}  RAG_RERANK_MIN_SCORE=${ragRerankMinScore()}  ` +
		`rerank=${rerankEnabled() ? rerankModel() : "OFF"}`
);

console.log(`\n=== OTHER "___ AI" companies — must NOT ground ===`);
const colliders: Row[] = [];
const strayColliders: Row[] = [];
for (const { q, orgs } of COLLIDERS) {
	const r = await probe(q);
	colliders.push(r);
	const stray = strayHits(r.keptHits, orgs);
	if (stray.length) strayColliders.push(r);
	const kept = r.keptHits.length
		? `\n        kept: ${r.keptHits.map((h) => `${h.title ?? "?"}${isCatalogEntry(h) ? ` [${catalogOrg(h) ?? "?"}]` : " [ours]"}`).join(", ")}`
		: "";
	console.log(line(r, stray.length > 0, kept));
}

console.log(`\n=== about-us controls — MUST ground ===`);
const ours: Row[] = [];
const lostControls: Row[] = [];
for (const q of OURS) {
	const r = await probe(q);
	ours.push(r);
	const authored = r.keptHits.filter((h) => !isCatalogEntry(h));
	if (!authored.length) lostControls.push(r);
	const kept = r.keptHits.length ? `\n        kept: ${r.keptHits.map((h) => `${h.title ?? "?"}${isCatalogEntry(h) ? " [catalog]" : " [ours]"}`).join(", ")}` : "";
	console.log(line(r, !authored.length, kept));
}


console.log(`\n=== uploaded documents named like a catalog entity — MUST ground ===`);
const uploads: Row[] = [];
const lostUploads: Row[] = [];
for (const { q, doc } of UPLOADED) {
	const upload = { engine: "Potluck:Community", title: doc.title, snippet: doc.snippet, url: "" } as RagSource;
	const r = await probe(q, [upload] as Awaited<ReturnType<typeof queryLocalStore>>);
	uploads.push(r);
	const keptDoc = r.keptHits.some((h) => h.title === doc.title);
	if (!keptDoc) lostUploads.push(r);
	const kept = r.keptHits.length ? `\n        kept: ${r.keptHits.map((h) => h.title ?? "?").join(", ")}` : "";
	console.log(line(r, !keptDoc, kept));
}

const grounded = colliders.filter((r) => r.kept > 0);
const clearedCosine = colliders.filter((r) => r.retrieved > 0);
const unverified = [...colliders, ...ours, ...uploads].filter((r) => r.retrieved > 0 && !r.verified);

console.log(
	`\ncolliders clearing cosine : ${clearedCosine.length}/${COLLIDERS.length}` +
		`\ncolliders REACHING prompt : ${grounded.length}/${COLLIDERS.length}   (own catalog entries allowed)` +
		`\ncolliders grounded WRONG  : ${strayColliders.length}/${COLLIDERS.length}   <- the bug` +
		`\ncontrols lost             : ${lostControls.length}/${OURS.length}` +
		`\nuploaded documents lost   : ${lostUploads.length}/${UPLOADED.length}`
);
if (unverified.length) {
	// A green run on the degrade path is not evidence the gate works — say so loudly rather than
	// letting the exit code imply a verdict the run cannot support.
	console.log(
		`\n⚠ ${unverified.length} quer${unverified.length === 1 ? "y" : "ies"} ran UNVERIFIED (cold/failed reranker).` +
			` On that path rerankRagHits degrades to the cosine hits, so this run measures the degrade` +
			` path, not the gate. Treat the result as inconclusive.`
	);
}
process.exit(
	strayColliders.length > 0 || lostControls.length > 0 || lostUploads.length > 0 || unverified.length > 0 ? 1 : 0
);
