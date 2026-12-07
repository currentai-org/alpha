// Local Tier-A vector store: in-memory cosine search over the committed,
// pre-embedded catalog index (scripts/build-rag-index.mjs). Tier A is small
// (~60 chunks of gap-map categories, exemplar repos, the stack-map narrative,
// and the project-context blurb), so a brute-force cosine scan is plenty — no
// pgvector/sqlite needed.
//
// FAIL-OPEN: an empty/missing index, a dimension mismatch, or a failed query
// embedding all return [] so the chat answers normally without local grounding.

import ragIndex from "./data/rag-index.json";
import type { RagSource } from "$lib/chat/types/Rag";
import { embedText, embedTexts } from "./embed";
import { rankByCosine, toSnippet, stripRecallTail, CURATED_SNIPPET_CAP } from "./rank";
import { embeddingModel, localMinScore, localTopK, ragEnabled } from "./env";
import { logger } from "$lib/chat/server/logger";
import { readCatalogEntities } from "./catalogEntitiesFile";
import { inThisInstall } from "$lib/chat/server/serverBrand";
import { turnActive } from "$lib/chat/server/chat/generationGate";

type IndexChunk = {
	id: string;
	source: string;
	title: string;
	url?: string;
	text: string;
	vector: number[];
};

type RagIndex = {
	model: string;
	dim: number;
	builtAt: string;
	chunks: IndexChunk[];
};

const index = ragIndex as RagIndex;

// Both of these are STATIC facts once the process is up (the index is a static import; the active
// embedding model doesn't change turn to turn), so each warns once per process rather than on every
// query — the same posture openSearch.ts's warnedNoRerankerGrounding uses for the same reason: an
// unconditional per-turn warn would spam the log forever once either condition trips, without adding
// any new information after the first line. Without either warning, a broken index would read as
// "the catalog has nothing relevant" turn after turn.
let warnedEmptyIndex = false;

// The committed index was embedded with index.model. A self-host that runs its own embedder under
// another model (selfhost/compose.yaml's rag profile) gets the same chunks re-embedded through that
// embedder: once, at boot or on the first retrieval, and kept for the life of the process. A vector
// from one model never meets a query from another, so the identity guard's purpose still holds.
// A failed attempt is dropped so the next retrieval tries again: at boot the embedder may still be
// loading its model.
let activeChunks: Promise<IndexChunk[] | null> | undefined;
let reembedded = false;

/** The catalog chunks with vectors in the active embedding model's space, or null when re-embedding
 *  failed this time. */
function catalogChunks(): Promise<IndexChunk[] | null> {
	if (index.model === embeddingModel()) return Promise.resolve(index.chunks);
	activeChunks ??= (async () => {
		const started = performance.now();
		const vectors = await embedTexts(index.chunks.map((c) => c.text));
		const fields = {
			chunks: index.chunks.length,
			indexModel: index.model,
			activeModel: embeddingModel(),
			ms: Math.round(performance.now() - started),
		};
		if (!vectors) {
			activeChunks = undefined;
			logger.warn(fields, "[rag] re-embedding the local catalog with the active embedding model failed; retrieval skips it and tries again next turn");
			return null;
		}
		reembedded = true;
		logger.info(
			{ ...fields, dim: vectors[0]?.length },
			"[rag] local catalog re-embedded with the active embedding model"
		);
		return index.chunks.map((c, i) => ({ ...c, vector: vectors[i] }));
	})();
	return activeChunks;
}

/** Re-embed the catalog at boot when the active embedding model is not the one it was built with, so
 *  the first document question does not pay for it, then start on the entity chunks behind it. Does
 *  nothing otherwise. */
export function prepareLocalCatalog(): void {
	if (!ragEnabled() || !localStoreReady() || index.model === embeddingModel()) return;
	void catalogChunks().then((chunks) => {
		if (chunks) reembedEntities();
	});
}

// Catalog products and organizations, one chunk each with its page url. The file runs to
// megabytes, so it is read from disk on the first retrieval rather than imported: a cold start that
// never retrieves never pays for it, and the build never parses it. Built by
// `build-rag-index.mjs --entities` from the gap-map database, so it can trail the live catalog until
// the next rebuild.
let entityChunks: Promise<IndexChunk[]> | undefined;
function loadEntityChunks(): Promise<IndexChunk[]> {
	entityChunks ??= (async () => {
		const started = performance.now();
		try {
			const entities = (await readCatalogEntities()) as RagIndex & {
				publishedAt: string | null;
			};
			const usable = entities.model === index.model && entities.dim === index.dim;
			logger.info(
				{
					ms: Math.round(performance.now() - started),
					chunks: entities.chunks.length,
					publishedAt: entities.publishedAt,
					usable
				},
				usable
					? "[rag] catalog entity chunks loaded"
					: "[rag] catalog entity chunks were embedded with a different model or dimension than the index — skipped until rebuilt"
			);
			return usable ? entities.chunks : [];
		} catch (err) {
			logger.error({ err }, "[rag] catalog entity chunks failed to load — retrieval continues without them");
			return [];
		}
	})();
	return entityChunks;
}

// Under another active model the entity chunks are re-embedded too, in the background and never inside a
// turn: about 3,000 chunks is some 90 requests, two minutes on a 2-core embedder. That work takes the
// cores a self-host's guard and model need, so no batch starts while a turn is running or arrived in the
// last 30 s (`turnActive`): a turn's safety screen timed out at its 25 s deadline when they overlapped on
// a 2-core runner. One batch already under way when a turn arrives finishes, about 1.3 s.
// Retrieval ranks the entities only once every batch is in; until then turns use the authored chunks
// alone, as they did before. A failed batch drops the attempt, and the next retrieval starts it again.
// The result lives for the life of the process, so a restart pays for it once more.
const ENTITY_BATCH = 32;
const ENTITY_BATCH_TIMEOUT_MS = 60_000;
const TURN_POLL_MS = 1_000;
let reembeddedEntities: IndexChunk[] | undefined;
let entityReembed: Promise<void> | undefined;

function reembedEntities(): void {
	if (reembeddedEntities) return;
	entityReembed ??= (async () => {
		const source = await loadEntityChunks();
		const started = performance.now();
		const out: IndexChunk[] = [];
		let waitedMs = 0;
		for (let i = 0; i < source.length; i += ENTITY_BATCH) {
			while (turnActive()) {
				await new Promise((r) => setTimeout(r, TURN_POLL_MS));
				waitedMs += TURN_POLL_MS;
			}
			const batch = source.slice(i, i + ENTITY_BATCH);
			const vectors = await embedTexts(
				batch.map((c) => c.text),
				ENTITY_BATCH_TIMEOUT_MS
			);
			if (!vectors) {
				entityReembed = undefined;
				logger.warn(
					{ done: i, chunks: source.length, ms: Math.round(performance.now() - started) },
					"[rag] re-embedding the catalog entity chunks with the active embedding model failed; retrieval goes on without them and the next turn starts again"
				);
				return;
			}
			batch.forEach((c, j) => out.push({ ...c, vector: vectors[j] }));
		}
		reembeddedEntities = out;
		logger.info(
			{
				chunks: out.length,
				activeModel: embeddingModel(),
				dim: out[0]?.vector.length,
				ms: Math.round(performance.now() - started),
				waitedForTurnsMs: waitedMs,
			},
			"[rag] catalog entity chunks re-embedded with the active embedding model"
		);
	})();
}

/** The entity chunks in the active model's space, or none yet while they are being re-embedded. */
async function activeEntityChunks(): Promise<IndexChunk[]> {
	if (index.model === embeddingModel()) return loadEntityChunks();
	reembedEntities();
	return reembeddedEntities ?? [];
}

/** How many catalog entity chunks retrieval ranks, loading them on first call; 0 when they failed. */
export async function catalogEntityChunkCount(): Promise<number> {
	return (await loadEntityChunks()).length;
}

/**
 * Retrieve the top catalog chunks for a query as citable sources (without
 * citation numbers — the orchestrator assigns those when merging stores).
 */
export async function queryLocalStore(query: string): Promise<Omit<RagSource, "n">[]> {
	if (!index.chunks?.length) {
		if (!warnedEmptyIndex) {
			warnedEmptyIndex = true;
			logger.error(
				{ builtAt: index.builtAt },
				"[rag] local catalog index is empty — every turn silently skips local grounding until it's rebuilt"
			);
		}
		return [];
	}
	// Model-identity guard: query vectors are compared only with chunk vectors from the same model,
	// re-embedded above when the active model is not the index's.
	const chunks = await catalogChunks();
	if (!chunks) return [];
	const qv = await embedText(query);
	if (!qv) {
		// Per-query, not warn-once: an embed-call failure is a live operational event that can resolve
		// and recur, unlike the two static config facts above. No query text in the log (house rule).
		logger.warn("[rag] query embedding failed — this turn skips local grounding");
		return [];
	}
	const dim = chunks[0].vector.length;
	if (qv.length !== dim) {
		logger.warn(
			{ queryDim: qv.length, indexDim: dim },
			"[rag] query embedding dimension does not match the index — this turn skips local grounding"
		);
		return [];
	}
	// The authored corpus and the catalog entities each get their own top-K. Ranked as one pool, the
	// far more numerous entity chunks would fill all five slots for "Who runs Current AI?", the
	// entity-scope guard would drop all five, and the about-us chunk that answers it would never reach
	// the reranker. The reranker orders the merged list, so at most 2×K candidates reach it.
	const entities = await activeEntityChunks();
	const scored = [
		...rankByCosine(qv, chunks, localMinScore(), localTopK()),
		...(entities.length ? rankByCosine(qv, entities, localMinScore(), localTopK()) : []),
	].sort((a, b) => b.score - a.score);

	return scored.map(({ chunk, score }) => catalogSource(chunk, score));
}

/** One ranked catalog chunk as a citable source. The policy docs describe this app, so they carry the
 *  install's own name; every other chunk describes the public catalog and keeps the project's. */
export function catalogSource(chunk: Pick<IndexChunk, "source" | "title" | "url" | "text">, score: number) {
	const named = chunk.source === "policy" ? inThisInstall : (t: string) => t;
	return {
		title: named(chunk.title),
		url: chunk.url,
		// Authored corpus: show the whole chunk (CURATED_SNIPPET_CAP), minus the synonym tail the build
		// appends for embedding recall. The 480 default is the federated defense and does not belong
		// here — it would truncate committed chunks mid-sentence (see parseDoc.ts).
		snippet: named(toSnippet(stripRecallTail(chunk.text), CURATED_SNIPPET_CAP)),
		engine: "Potluck" as const,
		score,
	};
}

/** Whether the committed index actually has content (gates the local store). */
export function localStoreReady(): boolean {
	return (index.chunks?.length ?? 0) > 0;
}

export type LocalCatalogChunk = {
	id: string;
	source: string;
	title: string;
	url?: string;
	text: string;
};
export type LocalCatalog = {
	model: string;
	dim: number;
	builtAt: string;
	/** True only when the index is non-empty AND its vectors are in the active model's space: built
	 * with it, or re-embedded with it in this process (mirrors queryLocalStore's identity guard). */
	served: boolean;
	chunks: LocalCatalogChunk[];
};

/**
 * Read-only view of the committed Tier-A chunks (vectors stripped) for the admin console. The
 * catalog is built offline (scripts/build-rag-index.mjs) and served from a static import, so it
 * can't be edited here — this just makes the gap-map categories/exemplars/stack-map visible
 * alongside the editable DB store.
 */
export function listLocalCatalog(): LocalCatalog {
	const chunks: LocalCatalogChunk[] = (index.chunks ?? []).map(
		({ id, source, title, url, text }) => ({
			id,
			source,
			title,
			url,
			text,
		})
	);
	return {
		model: index.model,
		dim: index.dim,
		builtAt: index.builtAt,
		served: localStoreReady() && (index.model === embeddingModel() || reembedded),
		chunks,
	};
}
