// Open-knowledge web search for the chat — called directly over HTTPS from the
// SvelteKit server route (no self-hosted service). Engines:
//   • Wikipedia — open public knowledge; queried in English AND, when the query
//     is in another language, that language's edition (multilingual reference).
//   • Wikinews — CC-BY open-content news (the article text itself is openly
//     licensed, not just an open index over closed publisher copy); same Wikimedia
//     API as Wikipedia. Genuinely-open but thin and skews old; no reliable publish
//     date via the API, so it carries no `asOf` (see searchWikinews).
//   • Firecrawl — general open-web search (broader reach than the encyclopedic/
//     scholarly engines below; requires FIRECRAWL_API_KEY, unlike the others).
//   • SearXNG — a self-hoster's own metasearch, in Firecrawl's place when there is no
//     FIRECRAWL_API_KEY and SEARXNG_URL names an instance (searchSearxng).
//   • OpenAlex — open scholarly index (academic/research, with real publication
//     dates + source language; no key, polite pool via mailto).
// A Google-scale open web index still does not exist — that stays an honest GAP
// on the map, not something we fake.

import { DEPLOYMENT } from "$lib/deployment";
import { SELF_HOST_URL } from "$lib/chat/constants/retention";
import { distillQuery } from "./distill";
import { correctEntityQuery } from "./entityCorrection";
import { entityNameCorrectionEnabled } from "$lib/chat/server/entityCorrectionGate";
import { decodeHTML } from "entities";
import { parseArxivAtom } from "./arxivAtom";
import { rerankByRelevance, rerankEnabled, rerankMaxDocs, rerankTimeoutMs } from "./rerank";
import { reconstructAbstract, detectWikiLang } from "./searchUtil";
import { config } from "$lib/chat/server/config";
import { captureServerException } from "$lib/chat/server/errorTracking";
import { logger } from "$lib/chat/server/logger";
import { MetricsServer } from "$lib/chat/server/metrics";
import { replayAwareFetch } from "$lib/chat/server/openaiClient";
import { getRequestContext } from "$lib/chat/server/requestContext";
import { failOpenDeparture } from "$lib/chat/server/failOpen";
import {
	classifyQueryIntent,
	unionSignals,
	type SearchIntent,
} from "$lib/chat/search/queryIntent";
import {
	capEngineBudgets,
	resolveEngineBudgets,
	NO_RERANK_DEFAULTS,
} from "$lib/chat/search/engineBudgets";
import { sourcePrior } from "$lib/chat/search/sourcePrior";
import {
	classifyHost,
	screenSources,
	thinEvidenceNote,
	SOURCE_CREDIBILITY_FLAG,
	type CredibilityScreen,
} from "$lib/chat/search/sourceCredibility";
import { flagEnabledOr } from "$lib/chat/server/flags";
import { shapeQueryForEngine } from "$lib/chat/search/shapeQuery";
import type { OpenSearchResult, SearchEngine, SearchSource } from "$lib/chat/types/Search";
import type { AssistedBy } from "$lib/chat/types/Message";
import { buildWebEvidence } from "./webEvidence";
import { parseExternalUrl } from "$lib/chat/utils/externalLink";
import { isoDay, pageDateFromMetadata } from "./pageDate";
import { extractReadableHtml } from "$lib/chat/server/rag/readableExtract";
import { readBoundedText } from "$lib/chat/server/rag/adminIngest";
import { isValidUrlStrict, ssrfStrictFetch } from "$lib/chat/server/urlSafety";

export type { OpenSearchResult, SearchSource };
export { buildWebEvidence };

// SERVER-LOCAL candidate shape carried through retrieval + rerank, before citation numbering.
// Adds `rerankText` — a richer reranker-only document for metadata-thin engines (HF/OpenAlex), whose
// title+snippet alone under-serves the cross-encoder — on top of the wire SearchSource fields (minus
// `n`, assigned at numbering time). `rerankText` must NEVER reach the client or the model: it exists
// only so rerankByRelevance (rerank.ts) has more to score than title+snippet. numberWebSources below
// builds the final wire SearchSource explicitly, field by field, so this structurally cannot leak —
// a future field added here needs no vigilance to keep it off the wire, the no-spread build already
// drops anything it doesn't name.
export type SearchCandidate = Omit<SearchSource, "n"> & { rerankText?: string };

/** Latches the "searched, but there is no reranker so nothing can be grounded" warn to once per
 *  process. See the emit site for why that condition needs its own line at all. */
let warnedNoRerankerGrounding = false;

/** SERVER-LOCAL search result carrying the grounding gate. `relevanceVerified` is true ONLY when the
 *  cross-encoder reranker actually vetted the sources (not on any fail-closed path). It must NEVER cross
 *  the client boundary: OpenSearchResult and SearchContext are both wire types (/api/search serializes
 *  OpenSearchResult raw; SearchContext is the zod-validated client payload), so a verification bit on
 *  either would let a client *claim* it. It rides this distinct type instead — the chat route reads it
 *  for the groundedWeb gate, then builds the persisted searchContext / message.webSearch from the wire
 *  fields only. */
export type WebSearchOutcome = OpenSearchResult & {
	relevanceVerified: boolean;
	timings?: WebTimings;
	/** The query-rewrite model's entry, from its own response, when it answered. */
	rewriteAssist?: AssistedBy;
};

/** Where a web retrieval spent its time. Server-local, like relevanceVerified: the chat route
 *  spreads it onto the `[retrieval] timing` log line and it never reaches a wire type. `engineMs` is
 *  each engine's own settle time measured from the fan-out start, so the slowest one is `enginesMs`. */
type WebTimings = {
	rewriteMs?: number;
	enginesMs: number;
	engineMs: Record<string, number>;
	/** Engines aborted by the post-Firecrawl grace window, not failures. */
	cutEngines?: string[];
	/** Engines SEARCH_LOCAL_ONLY never started, since each would have sent the question off the machine. */
	skippedEngines?: string[];
	rerankMs: number;
	enrichMs: number;
};

/** Reflect.get reader for non-committed env flags (GROUND_RELATIVE_*, GROUND_SCORE_PRIOR). */
function readFlag(key: string): string {
	return ((Reflect.get(config, key) as string | undefined) || "").trim();
}
function flagOn(key: string): boolean {
	return /^(1|true|on|yes)$/i.test(readFlag(key));
}
function clamp01(v: number): number {
	if (!Number.isFinite(v) || v <= 0) return 0.25;
	return v > 1 ? 1 : v;
}

/**
 * The User-Agent every engine call sends. Wikimedia's User-Agent policy asks every script for a way to
 * reach its operator and may block one that gives none, so the agent always names a contact: SEARCH_CONTACT (an address or page a self-hoster sets), else the deployment's own contact,
 * else this project's repository, which at least names the software.
 */
export function searchUserAgent(): string {
	const contact = (config.SEARCH_CONTACT ?? "").trim() || DEPLOYMENT.contactEmail || SELF_HOST_URL;
	return `${DEPLOYMENT.crawlerAgent} (open-knowledge search; ${contact})`;
}

/**
 * arXiv's API terms ask for at most one request every three seconds, on one connection. Each process keeps
 * to that without a queue: a search that comes sooner than three seconds after the last arXiv call skips
 * arXiv and is answered by the other engines. A queue would hold searches whose deadline had already
 * passed, and under load every later search would wait behind them.
 */
export const ARXIV_INTERVAL_MS = 3_000;
let arxivOpensAt = 0;
/** True when this call may ask arXiv now, and closes the window for the next three seconds. */
function takeArxivTurn(now = Date.now()): boolean {
	if (now < arxivOpensAt) return false;
	arxivOpensAt = now + ARXIV_INTERVAL_MS;
	return true;
}
/** Forgets when arXiv was last asked, so each spec starts with an open window. */
export function resetArxivPacing(): void {
	arxivOpensAt = 0;
}

/** The User-Agent for reading a page a person linked: the deployment's own contact, never SEARCH_CONTACT,
 *  which is for the search engines and may be a personal address. */
function pageUserAgent(): string {
	return `${DEPLOYMENT.crawlerAgent} (open-knowledge search${DEPLOYMENT.contactEmail ? `; ${DEPLOYMENT.contactEmail}` : ""})`;
}

// An engine's refusal (402 out of credit, 403 key revoked, 429 rate-limited) carries its
// status as a field, so the "engine failed" line logs it and a log alert can count refusals per
// engine. The message keeps a `<url> → <status>` shape for anyone reading it by hand.
/** A request URL minus its query string and fragment. OpenAlex and others put the visitor's search
 *  terms in `?search=`, and an Error message reaches the logs and error tracking, so it must never carry them. */
function withoutQuery(url: string): string {
	const cut = url.search(/[?#]/);
	return cut === -1 ? url : url.slice(0, cut);
}

class EngineHttpError extends Error {
	constructor(
		url: string,
		readonly status: number
	) {
		super(`${withoutQuery(url)} → ${status}`);
		this.name = "EngineHttpError";
	}
}

/** What an engine failure may put in a log line: the error's name, never `err` or its message,
 *  which can carry the request URL and with it the visitor's query. */
function engineErrorFields(err: unknown): { errName: string; status?: number } {
	const status = httpStatusOf(err);
	return {
		errName: err instanceof Error ? err.name : typeof err,
		...(status !== undefined ? { status } : {}),
	};
}

function httpStatusOf(err: unknown): number | undefined {
	return err instanceof EngineHttpError ? err.status : undefined;
}

async function getJSON(
	url: string,
	signal?: AbortSignal,
	headers?: Record<string, string>
): Promise<unknown> {
	const res = await replayAwareFetch(url, { headers: { "User-Agent": searchUserAgent(), ...headers }, signal }, { liveOnMiss: true });
	if (!res.ok) {
		throw new EngineHttpError(url, res.status);
	}
	return res.json();
}

async function getText(url: string, signal?: AbortSignal): Promise<string> {
	const res = await replayAwareFetch(url, { headers: { "User-Agent": searchUserAgent() }, signal }, { liveOnMiss: true });
	if (!res.ok) {
		throw new EngineHttpError(url, res.status);
	}
	return res.text();
}

async function postJSON(
	url: string,
	body: unknown,
	signal?: AbortSignal,
	headers?: Record<string, string>
): Promise<unknown> {
	// Firecrawl is the only caller, and it bills per call. In a scenario run this replays a
	// recording like a model call does; anywhere else it is plain fetch.
	const res = await replayAwareFetch(url, {
		method: "POST",
		headers: { "User-Agent": searchUserAgent(), "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
		signal,
	});
	if (!res.ok) {
		throw new EngineHttpError(url, res.status);
	}
	return res.json();
}

// MediaWiki generator-search core, shared by Wikipedia and Wikinews — they speak
// the IDENTICAL `w/api.php` surface, differing only by host + engine label. `site`
// is the bare domain ("wikipedia.org" | "wikinews.org"); `lang` selects the
// language edition (default English); non-English sources are tagged so the
// citation can show a language chip.
async function searchMediaWiki(
	site: "wikipedia.org" | "wikinews.org",
	engine: SearchEngine,
	query: string,
	limit: number,
	lang = "en",
	signal?: AbortSignal,
	// Emit `asOf` from the page's `touched` (last-edit) timestamp. True for Wikipedia, where
	// "as of last edit" is honest. FALSE for Wikinews: there, `touched` is a maintenance-edit
	// timestamp (bots re-touch decade-old articles), so surfacing it as the news "as of" would
	// dishonestly stamp an old story as current. The real Wikinews date lives in the article
	// dateline (prose), not the API — so we omit the date rather than assert a false one.
	emitAsOf = true
): Promise<SearchCandidate[]> {
	const u = new URL(`https://${lang}.${site}/w/api.php`);
	u.search = new URLSearchParams({
		action: "query",
		generator: "search",
		gsrsearch: query,
		gsrlimit: String(limit),
		// pageimages → a small thumbnail per page, so the citation strip can show an image where the
		// page has one (the open web returning images, per the spec). UI-only (never injected into the
		// model turn — the model shouldn't reason about images it can't see).
		prop: "extracts|info|pageimages",
		piprop: "thumbnail",
		pithumbsize: "160",
		exintro: "1",
		explaintext: "1",
		exchars: "500",
		inprop: "url",
		format: "json",
		origin: "*",
	}).toString();
	const data = (await getJSON(u.toString(), signal)) as {
		query?: {
			pages?: Record<
				string,
				{
					title: string;
					extract?: string;
					fullurl?: string;
					touched?: string;
					index?: number;
					thumbnail?: { source?: string };
				}
			>;
		};
	};
	const pages = Object.values(data.query?.pages ?? {});
	pages.sort((a, b) => (a.index ?? 99) - (b.index ?? 99));
	return pages
		.filter((p) => p.extract?.trim())
		.map((p) => ({
			title: p.title,
			url: p.fullurl ?? `https://${lang}.${site}/wiki/${encodeURIComponent(p.title)}`,
			snippet: (p.extract ?? "").replace(/\s+/g, " ").trim().slice(0, 480),
			engine,
			...(emitAsOf && p.touched ? { asOf: p.touched } : {}), // last-edit; see emitAsOf note
			// Only Wikimedia-hosted thumbnails (upload.wikimedia.org) — a known, privacy-respecting host.
			...(p.thumbnail?.source ? { imageUrl: p.thumbnail.source } : {}),
			...(lang !== "en" ? { lang } : {}),
		}));
}

// Wikipedia: top search hits WITH intro extracts in a single generator query. With KIWIX_URL set, a Wikipedia
// ZIM archive on the self-hoster's own kiwix-serve (searchKiwix) can answer the same slot, so it keeps
// working with no internet. WIKIPEDIA_CHAIN orders the two.
function searchWikipedia(
	query: string,
	limit: number,
	lang = "en",
	signal?: AbortSignal
): Promise<SearchCandidate[]> {
	if (!(config.KIWIX_URL ?? "").trim()) return searchMediaWiki("wikipedia.org", "Wikipedia", query, limit, lang, signal);
	return runWikipediaChain(wikipediaChain(), query, limit, lang, signal);
}

/** SEARCH_LOCAL_ONLY=true keeps every search on the machine: the fan-out starts only engines that
 *  answer from a local source, and Wikipedia search asks only the Kiwix archive. */
export function searchLocalOnly(): boolean {
	return /^(1|true|yes)$/i.test((config.SEARCH_LOCAL_ONLY ?? "").trim());
}

/** Engines that answer without leaving the machine. Today only English Wikipedia, and only when a Kiwix
 *  archive serves it; any engine not named here is skipped under SEARCH_LOCAL_ONLY, new ones included. */
function isLocalEngine(name: string): boolean {
	return name === "wikipedia-en" && !!(config.KIWIX_URL ?? "").trim();
}

export type WikipediaStep = "kiwix" | "wikipedia";
const WIKIPEDIA_STEPS: readonly WikipediaStep[] = ["kiwix", "wikipedia"];
/** Steps that send the question off the machine, which SEARCH_LOCAL_ONLY drops from any chain. */
const LEAVES_THE_MACHINE: ReadonlySet<WikipediaStep> = new Set(["wikipedia"]);

/** The Wikipedia lookup order, for a machine with KIWIX_URL set. WIKIPEDIA_CHAIN is a comma-separated
 *  order of `kiwix` and `wikipedia`; unknown names and repeats are ignored. Unset, KIWIX_MODE decides as it
 *  always has: `only` is kiwix alone, anything else is wikipedia,kiwix (live first). SEARCH_LOCAL_ONLY is the
 *  ceiling over either: it drops every step that leaves the machine. */
export function wikipediaChain(): WikipediaStep[] {
	const named = (config.WIKIPEDIA_CHAIN ?? "")
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter((s): s is WikipediaStep => (WIKIPEDIA_STEPS as readonly string[]).includes(s));
	let chain = [...new Set(named)];
	if (chain.length === 0) chain = (config.KIWIX_MODE ?? "").trim() === "only" ? ["kiwix"] : ["wikipedia", "kiwix"];
	return searchLocalOnly() ? chain.filter((s) => !LEAVES_THE_MACHINE.has(s)) : chain;
}

/** How long a step gets before the next one answers instead, for every step but the last. */
const CHAIN_STEP_TIMEOUT_MS = 2000;

export type FallThroughReason = "unreachable" | "timeout" | "error" | "no-results";

function fallThroughReason(err: unknown): FallThroughReason {
	if (err instanceof EngineHttpError) return "error";
	if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) return "timeout";
	return "unreachable";
}

// Each step answers, or the next one is asked, on a signal code can check: it could not be reached, it
// timed out, it answered with an error, or it found nothing. A model's judgement never moves the chain.
// The last step's answer stands, errors included, so a chain that runs out gives the turn the same
// no-results or error path a single engine would, never a wider source.
async function runWikipediaChain(
	chain: WikipediaStep[],
	query: string,
	limit: number,
	lang: string,
	signal?: AbortSignal
): Promise<SearchCandidate[]> {
	for (let i = 0; i < chain.length; i++) {
		const step = chain[i];
		const last = i === chain.length - 1;
		const stepSignal = last
			? signal
			: signal
				? AbortSignal.any([signal, AbortSignal.timeout(CHAIN_STEP_TIMEOUT_MS)])
				: AbortSignal.timeout(CHAIN_STEP_TIMEOUT_MS);
		const run = () =>
			step === "kiwix"
				? searchKiwix(query, limit, stepSignal)
				: searchMediaWiki("wikipedia.org", "Wikipedia", query, limit, lang, stepSignal);
		if (last) return run();
		let reason: FallThroughReason;
		let errFields: Record<string, unknown> = {};
		try {
			const hits = await run();
			if (hits.length > 0) return hits;
			reason = "no-results";
		} catch (err) {
			if (signal?.aborted) throw err;
			reason = fallThroughReason(err);
			errFields = engineErrorFields(err);
		}
		logger.info(
			{ piece: "wikipedia", step, next: chain[i + 1], reason, ...errFields },
			"[search] wikipedia lookup fell through to the next step"
		);
		MetricsServer.getMetrics().search.fallThroughTotal.inc({ piece: "wikipedia", step, reason });
	}
	return [];
}

// kiwix-serve (kiwix-tools, GPL-3.0, run as its own service) serves ZIM archives, offline copies of
// Wikipedia and other references, and full-text searches one through GET /search?books.name=<zim>
// &pattern=<q>&format=xml. Its answer is an OpenSearch RSS feed: one <item> per article, with <title>,
// <link> (a path on the server) and <description> (a snippet with the matched words in <b>). KIWIX_BOOK
// names the archive (its file name without .zim); KIWIX_PUBLIC_URL is where a person's browser reaches
// the same server, so a citation opens the archived article; it defaults to KIWIX_URL.
/** What a ZIM archive says about itself (kiwix-serve GET /raw/<book>/meta/<key>): the site it copies and
 *  the day it was made. Read once per archive and kept, since an archive never changes under its name. */
export type KiwixArchiveMeta = { source?: string; date?: string; scraper?: string };
const kiwixMetaCache = new Map<string, Promise<KiwixArchiveMeta>>();
function kiwixArchiveMeta(base: string, book: string, signal?: AbortSignal): Promise<KiwixArchiveMeta> {
	const key = `${base}\n${book}`;
	let hit = kiwixMetaCache.get(key);
	if (!hit) {
		const read = (k: string) =>
			getText(`${base}/raw/${encodeURIComponent(book)}/meta/${k}`, signal).then(
				(t) => t.trim().slice(0, 200) || undefined,
				() => undefined
			);
		hit = Promise.all([read("Source"), read("Date"), read("Scraper")]).then(([source, date, scraper]) => ({
			source,
			date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined,
			scraper,
		}));
		// A failed read is not kept, so the next search asks again. hit never rejects: each read settles to
		// undefined on failure.
		void hit.then((m) => m.source === undefined && m.date === undefined && kiwixMetaCache.delete(key));
		kiwixMetaCache.set(key, hit);
	}
	return hit;
}

/** Forget every archive's metadata (tests only). */
export function resetKiwixArchiveMeta(): void {
	kiwixMetaCache.clear();
}

/** The public page an archived article copies. mwoffliner, which makes the Wikimedia ZIMs, names each
 *  article by its wiki title under /content/<book>/ and records the wiki's host as Source, so the page is
 *  https://<Source>/wiki/<title>. Any other archive gets none rather than a guess. */
export function kiwixCanonicalUrl(link: string, book: string, meta: KiwixArchiveMeta): string | undefined {
	if (!meta.source || !/^mwoffliner\b/.test(meta.scraper ?? "")) return undefined;
	if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(meta.source)) return undefined;
	const prefix = `/content/${book}/`;
	const path = link.startsWith(prefix) ? link.slice(prefix.length) : undefined;
	if (!path || path.includes("..")) return undefined;
	return `https://${meta.source}/wiki/${path}`;
}

/** At most this many shorter Kiwix searches follow one that matched nothing: every run of two or more words
 *  of a ten-word question. Each is a local index lookup, a few milliseconds on kiwix-serve. */
const KIWIX_MAX_RETRIES = 40;
async function searchKiwix(query: string, limit: number, signal?: AbortSignal): Promise<SearchCandidate[]> {
	const base = (config.KIWIX_URL ?? "").trim().replace(/\/+$/, "");
	const book = (config.KIWIX_BOOK ?? "").trim();
	if (!book) throw new Error("KIWIX_BOOK not configured");
	const publicBase = ((config.KIWIX_PUBLIC_URL ?? "").trim() || base).replace(/\/+$/, "");
	const startedAt = Date.now();
	const meta = await kiwixArchiveMeta(base, book, signal);
	const ask = async (pattern: string): Promise<{ items: number; out: SearchCandidate[] }> => {
		const xml = await getText(
			`${base}/search?${new URLSearchParams({ "books.name": book, pattern, format: "xml", pageLength: String(limit) })}`,
			signal
		);
		return { items: (xml.match(/<item>/g) ?? []).length, out: parseKiwixSearch(xml, publicBase, meta) };
	};
	try {
		let { items, out } = await ask(query);
		// libzim's full-text search requires every word to match (Xapian OP_AND), so a word the archive never
		// pairs with the rest, like "search" in "search the web: where is X", empties the answer. Then runs of
		// consecutive words are asked instead, longest first and down to two words. A long run matches only
		// pages that happen to mention every word, so it stops once an article's whole title is words of the
		// question, and otherwise ranks what came back by how many title words the question shares. Neither
		// step needs a word list for any one language.
		let retries = 0;
		if (out.length === 0) {
			const norm = (w: string) => w.toLocaleLowerCase();
			const words = query.split(/[\s\p{P}]+/u).filter(Boolean);
			const asked = new Set(words.map(norm));
			const titleWords = (t: string) => t.split(/[\s\p{P}]+/u).filter(Boolean).map(norm);
			const covered = (c: SearchCandidate) => titleWords(c.title).every((w) => asked.has(w));
			const overlap = (c: SearchCandidate) => titleWords(c.title).filter((w) => asked.has(w)).length;
			const found = new Map<string, { c: SearchCandidate; len: number }>();
			for (let len = words.length - 1; len >= 2 && retries < KIWIX_MAX_RETRIES; len--) {
				const windows = Array.from({ length: words.length - len + 1 }, (_, i) => words.slice(i, i + len).join(" ")).slice(
					0,
					KIWIX_MAX_RETRIES - retries
				);
				retries += windows.length;
				for (const a of await Promise.all(windows.map(ask))) {
					items += a.items;
					for (const c of a.out) if (!found.has(c.url)) found.set(c.url, { c, len });
				}
				if ([...found.values()].some(({ c }) => covered(c))) break;
			}
			out = [...found.values()]
				.sort((x, y) => Number(covered(y.c)) - Number(covered(x.c)) || overlap(y.c) - overlap(x.c) || y.len - x.len)
				.map(({ c }) => c);
		}
		out = out.slice(0, limit);
		// Counts only, never the query text (see searchFirecrawl).
		logger.info(
			{ items, kept: out.length, retries, queryLength: query.length, limit, elapsedMs: Date.now() - startedAt },
			"[search] Kiwix search answered"
		);
		return out;
	} catch (err) {
		// Length only, never the query text (see searchFirecrawl).
		logger.warn(
			{ ...engineErrorFields(err), queryLength: query.length, elapsedMs: Date.now() - startedAt, limit },
			"[search] Kiwix search call failed"
		);
		throw err;
	}
}

/** kiwix-serve's search feed → candidates. The snippet arrives as HTML inside <description>, so tags
 *  are dropped, entities decoded and any angle bracket that decoding produced removed; a relative <link> is made absolute on publicBase. */
export function parseKiwixSearch(xml: string, publicBase: string, meta: KiwixArchiveMeta = {}): SearchCandidate[] {
	const text = (s: string | undefined) =>
		decodeHTML((s ?? "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]*>/g, " "))
			// An encoded "&lt;b&gt;" decodes into a tag again; the snippet is plain text, so no angle bracket stays.
			.replace(/[<>]/g, "")
			.replace(/\s+/g, " ")
			.trim();
	const seen = new Set<string>();
	const out: SearchCandidate[] = [];
	for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
		const title = text(/<title>([\s\S]*?)<\/title>/.exec(item)?.[1]);
		const link = text(/<link>([\s\S]*?)<\/link>/.exec(item)?.[1]);
		if (!title || !link) continue;
		const url = /^https?:\/\//.test(link) ? link : `${publicBase}${link.startsWith("/") ? "" : "/"}${link}`;
		if (seen.has(url)) continue;
		seen.add(url);
		const snippet = text(/<description>([\s\S]*?)<\/description>/.exec(item)?.[1]).replace(/\s*\.\.\.$/, "");
		const book = /^\/content\/([^/]+)\//.exec(link)?.[1];
		const canonicalUrl = book ? kiwixCanonicalUrl(link, book, meta) : undefined;
		out.push({
			title,
			url,
			snippet: snippet.slice(0, 480),
			engine: "Wikipedia" as const,
			...(meta.date ? { asOf: meta.date } : {}),
			...(canonicalUrl ? { canonicalUrl } : {}),
		});
	}
	return out;
}

// Wikinews: the MOST-open news source we have — article TEXT itself is CC-BY 2.5
// (reusable open content), not just an open index over closed-copyright publisher
// articles (the GDELT/MediaCloud trap). Same Wikimedia API we already speak, so no
// new dependency or key. Coverage is thin and skews old (volunteer-written); the API's `touched` field is a
// maintenance-edit timestamp, NOT the publish date — so we pass emitAsOf=false to avoid stamping an old story as current
// (the real date is in the article dateline, which the API doesn't cheaply expose).
export function searchWikinews(
	query: string,
	limit: number,
	signal?: AbortSignal
): Promise<SearchCandidate[]> {
	return searchMediaWiki("wikinews.org", "Wikinews", query, limit, "en", signal, false);
}

// Obvious conspiracy/junk domains to drop. A general open-web search engine has
// no editorial curation, so it can surface fringe sites on some queries (the
// filter is engine-agnostic and applies to any broad web index). Not exhaustive
// — these results are also labeled "broader open web" so they're never treated
// as authoritative alone.
const FRINGE = [
	"bibliotecapleyades",
	"naturalnews",
	"infowars",
	"rumormillnews",
	"abovetopsecret",
	"godlikeproductions",
	"davidicke",
	"veteranstoday",
	"globalresearch.ca",
	"zerohedge",
];
function isFringe(url: string): boolean {
	const h = url.toLowerCase();
	return FRINGE.some((d) => h.includes(d));
}

/** The date filter for the past-year half of a "latest" search. A year, because the latest
 *  of a thing that happens every few weeks or months (a central bank meeting, a race) is often more than
 *  a month old: for "the ECB's most recent rate meeting", qdr:y returns the latest decision where
 *  qdr:m returns an unrelated statement and no filter returns index pages. */
const RECENCY_TBS = "qdr:y";

/** Past-year hits first at each rank, then the unfiltered hit at that rank, deduped by URL and capped at
 *  `limit`. Interleaved rather than appended so an older "latest" survives the cap: for "the most recent
 *  total solar eclipse visible in the US", qdr:y leads with a recent eclipse that is not a US one and only
 *  the unfiltered search carries the right answer. */
function interleaveRecentFirst(
	recent: SearchCandidate[],
	unfiltered: SearchCandidate[],
	limit: number
): SearchCandidate[] {
	const out: SearchCandidate[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < Math.max(recent.length, unfiltered.length) && out.length < limit; i++) {
		for (const c of [recent[i], unfiltered[i]]) {
			if (c && !seen.has(c.url) && out.length < limit) {
				seen.add(c.url);
				out.push(c);
			}
		}
	}
	return out;
}

/** One Firecrawl search for this turn. FIRECRAWL_TBS, when set, filters every search. Otherwise
 *  a "latest" question runs a past-year and an unfiltered search side by side and interleaves them, so
 *  the date filter can lift recent pages without hiding the right older one. Either half failing leaves
 *  the other; both failing throws.
 *
 *  The past-year search is the slow half. It stops `FIRECRAWL_PAIR_HEADROOM_MS` before `capMs`, the cap
 *  the caller puts on the whole pair, so the pair settles before that cap and the unfiltered answer
 *  survives; waiting on a stalled past-year call would let the cap discard both halves. */
async function searchFirecrawlForTurn(
	query: string,
	limit: number,
	latest: boolean,
	signal: AbortSignal | undefined,
	capMs: number
): Promise<SearchCandidate[]> {
	if (config.FIRECRAWL_TBS || !latest)
		return searchFirecrawl(query, limit, signal, config.FIRECRAWL_TBS || undefined, "single");
	const recentStop = new AbortController();
	const stopRecent = () => recentStop.abort(signal?.reason);
	if (signal?.aborted) stopRecent();
	else signal?.addEventListener("abort", stopRecent, { once: true });
	const recentTimer = setTimeout(() => recentStop.abort(), Math.max(0, capMs - FIRECRAWL_PAIR_HEADROOM_MS));
	const [recent, unfiltered] = await Promise.allSettled([
		searchFirecrawl(query, limit, recentStop.signal, RECENCY_TBS, "latest-recent"),
		searchFirecrawl(query, limit, signal, undefined, "latest-unfiltered"),
	]).finally(() => {
		clearTimeout(recentTimer);
		signal?.removeEventListener("abort", stopRecent);
	});
	if (recent.status === "rejected" && unfiltered.status === "rejected") throw unfiltered.reason;
	return interleaveRecentFirst(
		recent.status === "fulfilled" ? recent.value : [],
		unfiltered.status === "fulfilled" ? unfiltered.value : [],
		limit
	);
}

// Firecrawl: general open-web search, JSON API (POST /v2/search, Bearer auth).
// Auth: FIRECRAWL_API_KEY (required — no keyless public fallback like the other
// engines here). When FIRECRAWL_TBS names a time-based search filter (e.g.
// "sbd:1,qdr:m" — sort-by-date within the last month; see docs.firecrawl.dev's
// `qdr:h|d|w|m|y` predefined ranges, combinable with `sbd:1`), it's applied to bias
// results by recency — the structural fix for stale-source drift, since Firecrawl's
// `web` results (like Marginalia's before it) never return a per-result publish date.
const FIRECRAWL_DEFAULT_BASE = "https://api.firecrawl.dev";

/** A Firecrawl v2 endpoint on `FIRECRAWL_BASE_URL` (a self-hosted Firecrawl), else on api.firecrawl.dev. */
function firecrawlUrl(endpoint: "search" | "scrape"): string {
	const base = (config.FIRECRAWL_BASE_URL ?? "").trim().replace(/\/+$/, "") || FIRECRAWL_DEFAULT_BASE;
	return `${base}/v2/${endpoint}`;
}

/** Which of a turn's Firecrawl calls this is: the only one, or one half of a "latest" pair. Logged with
 *  the call's elapsed time so a slow or aborted call can be told by shape. */
type FirecrawlCallShape = "single" | "latest-recent" | "latest-unfiltered";

/** A call that took this long is logged even when it answered, so the slow tail is readable from calls
 *  that finished and not only from the ones the cap cut. */
const FIRECRAWL_SLOW_CALL_MS = 6000;

/** How long before the pair's cap a latest search's past-year half is stopped, so the pair settles with
 *  the unfiltered half's answer before the cap discards both. */
const FIRECRAWL_PAIR_HEADROOM_MS = 1000;

async function searchFirecrawl(
	query: string,
	limit: number,
	signal?: AbortSignal,
	tbs?: string,
	shape: FirecrawlCallShape = "single"
): Promise<SearchCandidate[]> {
	const apiKey = config.FIRECRAWL_API_KEY;
	if (!apiKey) {
		throw new Error("FIRECRAWL_API_KEY not configured");
	}
	const startedAt = Date.now();
	try {
		const data = (await postJSON(
			firecrawlUrl("search"),
			{ query, limit, ...(tbs ? { tbs } : {}) },
			signal,
			{ Authorization: `Bearer ${apiKey}` }
		)) as { data?: { web?: { url: string; title: string; description?: string }[] } };
		const elapsedMs = Date.now() - startedAt;
		if (elapsedMs >= FIRECRAWL_SLOW_CALL_MS)
			logger.info(
				{ elapsedMs, shape, limit, tbs: tbs ?? null, hits: data.data?.web?.length ?? 0, queryLength: query.length },
				"[search] Firecrawl search call was slow"
			);
		return (data.data?.web ?? [])
			.filter((r) => r.url && !isFringe(r.url))
			.map((r) => ({
				title: r.title?.trim() || r.url,
				url: r.url,
				// 500, not 300: a SERP description's disambiguating clause can sit right after an
				// ambiguous opening clause (a headline like "CEO X replaced by Y at an event" reads as a
				// title change unless the event context that follows survives the cut). 500 is still a
				// snippet, not a full-page excerpt, just wide enough to usually keep a description's second
				// clause intact. A description can be raw page markdown (a release list arriving as
				// logo-image links), which leads the model to pair one row's company with the next row's
				// model, so it is flattened to text first.
				snippet: inlineMarkdownToText(r.description ?? "").slice(0, 500),
				engine: "Firecrawl" as const,
			}));
	} catch (err) {
		// Length only, never the query text itself: this logger ships to the log store, and
		// entityCorrection.ts and rag/localStore.ts follow the same rule.
		logger.warn(
			{
				...engineErrorFields(err),
				queryLength: query.length,
				// How long the call ran and what it asked for, so an abort at the cap can be told from a
				// fast failure and a past-year half from an unfiltered one.
				elapsedMs: Date.now() - startedAt,
				shape,
				limit,
				tbs: tbs ?? null,
			},
			"[search] Firecrawl search call failed"
		);
		throw err;
	}
}

// SearXNG: a self-hoster's own metasearch (AGPL-3.0), through its JSON API (GET /search?format=json).
// It fills the general-web slot Firecrawl holds, and only when no FIRECRAWL_API_KEY is set, so a
// deployment with a key searches exactly as before. The instance must list `json` under
// `search.formats` in its settings.yml, as selfhost/compose.yaml's `searxng` profile does; one that
// doesn't answers 403. SearXNG's own `limiter` refuses most server-to-server calls, so a public instance
// usually won't answer this either: point SEARXNG_URL at one you run.

/** Which engine answers the general-web half of a search: Firecrawl when it has a key, else SearXNG
 *  when SEARXNG_URL names an instance, else Firecrawl, which then throws "not configured" as before. */
function generalWebBackend(): "firecrawl" | "searxng" {
	if (config.FIRECRAWL_API_KEY) return "firecrawl";
	return (config.SEARXNG_URL ?? "").trim() ? "searxng" : "firecrawl";
}

type SearxngResult = { url?: string; title?: string; content?: string; publishedDate?: string | null };

/** Whether the link names a host. An engine that gives a path in place of a page's address reaches us as
 *  `http:///path`, which `new URL` accepts by reading the path's first part as the host, so this reads the text. */
const namesAHost = (url: string) => /^https?:\/\/[^/?#]/i.test(url);

async function searchSearxng(
	query: string,
	limit: number,
	signal?: AbortSignal
): Promise<SearchCandidate[]> {
	const base = (config.SEARXNG_URL ?? "").trim().replace(/\/+$/, "");
	if (!base) throw new Error("SEARXNG_URL not configured");
	const url = `${base}/search?${new URLSearchParams({ q: query, format: "json", safesearch: "1" })}`;
	const startedAt = Date.now();
	try {
		const data = (await getJSON(url, signal, { Accept: "application/json" })) as {
			results?: SearxngResult[];
		};
		const seen = new Set<string>();
		const out: SearchCandidate[] = [];
		for (const r of data.results ?? []) {
			if (!r.url || seen.has(r.url) || !namesAHost(r.url) || isFringe(r.url)) continue;
			seen.add(r.url);
			const asOf = r.publishedDate ? new Date(r.publishedDate) : undefined;
			out.push({
				title: r.title?.trim() || r.url,
				url: r.url,
				// The same 500-character cut as a Firecrawl description (see searchFirecrawl).
				snippet: inlineMarkdownToText(r.content ?? "").slice(0, 500),
				engine: "SearXNG" as const,
				...(asOf && !Number.isNaN(asOf.getTime()) ? { asOf: asOf.toISOString() } : {}),
			});
			if (out.length >= limit) break;
		}
		return out;
	} catch (err) {
		// Length only, never the query text (see searchFirecrawl).
		logger.warn(
			{ ...engineErrorFields(err), queryLength: query.length, elapsedMs: Date.now() - startedAt, limit },
			"[search] SearXNG search call failed"
		);
		throw err;
	}
}

/** Markdown syntax → the text a reader sees, on one line. Images go; a link becomes its text; links
 *  that sit back to back (a listing's rows, each one link) get "; " between them, so one row's
 *  trailing label ("Anthropic•6d ago") does not run into the next row's name. Bold
 *  markers (`**` only; `__` is too often a dunder name), backslash line breaks and heading markers
 *  go. Only markdown's own syntax is touched, never the words. */
function inlineMarkdownToText(text: string): string {
	return text
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "") // images, including a logo nested inside a link
		.replace(/(\]\([^)]*\))\s*(?=\[)/g, "$1; ") // back-to-back links: keep the rows apart
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // links → their visible text
		.replace(/\\(?=\s|$)/g, " ") // a backslash hard line break
		.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1") // bold; `__` stays, so `__init__` survives
		.replace(/(^|\s)#{1,6}\s+/g, "$1") // heading markers, at the start or mid-description
		.replace(/\s+/g, " ")
		.trim();
}

// Bounded enrichment: when a Firecrawl result's SERP-style description is too thin to
// cite meaningfully, or the overall kept set is sparse, spend a few extra /v2/scrape
// calls to replace the thin snippet with real per-page content.
// Cheap common case stays cheap (plain search, no scrape); this only pays for richer
// content on the minority of turns where the cheap tier would leave citations thin.
//
// Uses formats:["markdown"], NOT ["summary"]: `summary` runs an LLM call server-side and takes
// 8-11s per page, which blows any latency budget this bounded pass
// could afford (the enrichment timeout below would abort it EVERY time, paying the full timeout for
// zero benefit). `markdown` skips that step and returns well under 2.5s cold. We condense it
// ourselves in markdownToExcerpt below instead of relying on Firecrawl's LLM summary.
// `onlyMainContent` keeps a site's cookie consent banner, so a GOV.UK page's markdown opens on
// "Cookies on GOV.UK", which X-ray would quote as the source. These
// selectors name the banner by its markup, never by its wording, so they hold in any language: GOV.UK's
// design-system banner, the common class/id naming, and the OneTrust and Cookiebot consent managers.
// With them, a GOV.UK statistics page's markdown opens on the page's own title.
const FIRECRAWL_EXCLUDE_TAGS = [
	"#global-cookie-message",
	"[data-module=cookie-banner]",
	"[class*=cookie-banner]",
	"[id*=cookie-banner]",
	"[class*=cookie-consent]",
	"[id*=cookie-consent]",
	"#onetrust-consent-sdk",
	"#CybotCookiebotDialog",
];

const FIRECRAWL_SCRAPE = (url: string) => ({
	url,
	formats: ["markdown"],
	onlyMainContent: true,
	excludeTags: FIRECRAWL_EXCLUDE_TAGS,
});

export function markdownToExcerpt(markdown: string, maxChars: number): string {
	const lines = markdown
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith(">")) // drop blanks + blockquote asides (CTAs, pull-quotes)
		.map(inlineMarkdownToText)
		.filter((l) => l.length >= 30); // drop nav crumbs / labels / lone words

	let out = "";
	for (const line of lines) {
		out = out ? `${out} ${line}` : line;
		if (out.length >= maxChars) break;
	}
	return out.slice(0, maxChars).trim();
}

async function enrichFirecrawlSnippet(
	url: string,
	signal?: AbortSignal
): Promise<{ snippet: string; asOf?: string } | undefined> {
	try {
		const data = (await postJSON(
			firecrawlUrl("scrape"),
			FIRECRAWL_SCRAPE(url),
			signal,
			{ Authorization: `Bearer ${config.FIRECRAWL_API_KEY}` }
		)) as { data?: { markdown?: string | null; metadata?: Record<string, unknown> } };
		const markdown = data.data?.markdown;
		if (!markdown) return undefined;
		const excerpt = markdownToExcerpt(markdown, 900); // see the 500-char SERP snippet cap above for why
		if (!excerpt) return undefined;
		const asOf = pageDateFromMetadata(data.data?.metadata);
		return { snippet: excerpt, ...(asOf ? { asOf } : {}) };
	} catch (err) {
		// The status is logged beside the search call's, so one query counts Firecrawl 429s across both calls.
		// The host only: a result's full address can say what the person searched for.
		let host: string | undefined;
		try {
			host = new URL(url).hostname;
		} catch {
			host = undefined;
		}
		logger.warn(
			{ host, ...engineErrorFields(err) },
			"[search] Firecrawl enrichment scrape failed — keeping original snippet"
		);
		return undefined;
	}
}

// How much of a page the person linked the model gets to read. The 900-char enrichment
// excerpt above is sized for citing a search hit; a "summarise this article" turn needs the body, and a
// 500-char search snippet of that exact article leaves the model saying it can't read it.
// About 2k tokens: a long article's argument, bounded so one link can't crowd out the conversation.
const LINKED_PAGE_CHARS = 8000;
const LINKED_PAGE_TIMEOUT_MS = 8000;

/** Read the one page the person linked in their message (see linkedUrl.ts for which URLs qualify)
 *  and return it as a source candidate, or undefined when it can't be read — an error status, an empty
 *  page, a timeout, or no way to read it at all. Undefined never throws into the turn.
 *
 *  Firecrawl first. A page Firecrawl can't read, or any page when there is no Firecrawl key, is fetched from this deployment and run through Readability.
 *  `skipFirecrawl` is the `linked_page_firecrawl_down` fault (faultInjection.ts), which is the only way
 *  to exercise that path on a preview that holds a key. */
export async function fetchLinkedPage(
	url: string,
	opts: { skipFirecrawl?: boolean } = {}
): Promise<SearchCandidate | undefined> {
	// This logger ships to the log store, and a URL the person typed can carry a share
	// token or a signed query string, so only the host is ever logged.
	const host = new URL(url).hostname;
	// SEARCH_LOCAL_ONLY: the link is fetched from here, never handed to Firecrawl.
	if (config.FIRECRAWL_API_KEY && !opts.skipFirecrawl && !searchLocalOnly()) {
		const page = await scrapeLinkedPage(url, host);
		if (page) return page;
	}
	return fetchLinkedPageDirect(url, host);
}

async function scrapeLinkedPage(url: string, host: string): Promise<SearchCandidate | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), LINKED_PAGE_TIMEOUT_MS);
	try {
		const data = (await postJSON(
			firecrawlUrl("scrape"),
			FIRECRAWL_SCRAPE(url),
			controller.signal,
			{ Authorization: `Bearer ${config.FIRECRAWL_API_KEY}` }
		)) as { data?: { markdown?: string | null; metadata?: Record<string, unknown> & { title?: string; statusCode?: number } } };
		const status = data.data?.metadata?.statusCode;
		const excerpt = markdownToExcerpt(data.data?.markdown ?? "", LINKED_PAGE_CHARS);
		if ((status && status >= 400) || !excerpt) {
			logger.warn({ host, status, empty: !excerpt }, "[search] linked page unreadable");
			return undefined;
		}
		const title = decodeHTML(data.data?.metadata?.title?.trim() || host);
		const asOf = pageDateFromMetadata(data.data?.metadata);
		return { title: `Linked page: ${title}`, url, snippet: excerpt, engine: "Firecrawl", ...(asOf ? { asOf } : {}) };
	} catch (err) {
		logger.warn({ host, err: (err as Error)?.name }, "[search] linked page fetch failed");
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

// The direct read runs on THIS deployment's network, unlike Firecrawl's, so it goes through
// the same strict SSRF guard admin ingest uses (https only, no private or link-local address after DNS).
// Its own budget, shorter than Firecrawl's: it only runs after Firecrawl has already failed or is absent,
// and the turn is waiting on it.
const LINKED_PAGE_DIRECT_TIMEOUT_MS = 5000;
const LINKED_PAGE_DIRECT_MAX_BYTES = 2_000_000;

async function fetchLinkedPageDirect(url: string, host: string): Promise<SearchCandidate | undefined> {
	if (!isValidUrlStrict(url)) {
		logger.warn({ host, outcome: "refused" }, "[search] linked page direct read");
		return undefined;
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), LINKED_PAGE_DIRECT_TIMEOUT_MS);
	const t0 = Date.now();
	try {
		const res = await ssrfStrictFetch(url, {
			redirect: "follow",
			signal: controller.signal,
			headers: { "User-Agent": pageUserAgent(), accept: "text/html;q=1,*/*;q=0.1" },
		});
		const contentType = (res.headers.get("content-type") || "").toLowerCase();
		if (!res.ok || !contentType.includes("text/html")) {
			logger.warn(
				{ host, outcome: "unreadable", status: res.status, contentType: contentType.split(";")[0] },
				"[search] linked page direct read"
			);
			return undefined;
		}
		const html = await readBoundedText(res, LINKED_PAGE_DIRECT_MAX_BYTES);
		const { title, text, publishedTime } = await extractReadableHtml(html, "linked-page");
		const excerpt = text.replace(/\s+/g, " ").trim().slice(0, LINKED_PAGE_CHARS);
		if (!excerpt) {
			logger.warn({ host, outcome: "empty", ms: Date.now() - t0 }, "[search] linked page direct read");
			return undefined;
		}
		logger.info({ host, outcome: "read", ms: Date.now() - t0, chars: excerpt.length }, "[search] linked page direct read");
		// The extractor already decoded the title, so decoding it again would turn a literal "&amp;lt;" into "<".
		const asOf = isoDay(publishedTime);
		return { title: `Linked page: ${title || host}`, url, snippet: excerpt, engine: "Direct", ...(asOf ? { asOf } : {}) };
	} catch (err) {
		logger.warn({ host, outcome: "failed", err: (err as Error)?.name }, "[search] linked page direct read");
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

// OpenAlex: open scholarly index (works metadata). Without a key it answers about 100
// searches a day per address, then 429s until midnight UTC; OPENALEX_API_KEY, free, raises
// that tenfold. Each work carries a real publication_date and a
// language, so academic sources get honest dates (which Firecrawl's web results can't give).
interface OpenAlexWork {
	id: string;
	title?: string;
	doi?: string | null;
	publication_date?: string;
	language?: string;
	abstract_inverted_index?: Record<string, number[]> | null;
	primary_location?: {
		landing_page_url?: string | null;
		source?: { display_name?: string } | null;
	};
	open_access?: { oa_url?: string | null };
}
/** OpenAlex reads `?` and `*` in `search` as wildcards and answers 400 to them, so a
 * question-shaped query ("what is CRISPR?") would return nothing. Neither carries meaning for a
 * full-text search, so drop them. */
function openAlexSearchText(query: string): string {
	return query.replace(/[?*]/g, " ").replace(/\s+/g, " ").trim();
}

export async function searchOpenAlex(
	query: string,
	limit: number,
	signal?: AbortSignal
): Promise<SearchCandidate[]> {
	const text = openAlexSearchText(query);
	if (!text) return [];
	const u = new URL("https://api.openalex.org/works");
	u.searchParams.set("search", text);
	u.searchParams.set("per-page", String(limit));
	if (DEPLOYMENT.contactEmail) u.searchParams.set("mailto", DEPLOYMENT.contactEmail);
	// In a header, never the URL's ?api_key=, so the key can't reach a log or an error through the URL.
	const apiKey = (config.OPENALEX_API_KEY ?? "").trim();
	const data = (await getJSON(
		u.toString(),
		signal,
		apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined
	)) as { results?: OpenAlexWork[] };
	return (data.results ?? [])
		.filter((w) => w.title?.trim())
		.map((w) => {
			const venue = w.primary_location?.source?.display_name;
			const abstract = reconstructAbstract(w.abstract_inverted_index);
			const snippet = (
				abstract || [venue, w.publication_date?.slice(0, 4)].filter(Boolean).join(" · ")
			)
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 360);
			const url = w.doi || w.primary_location?.landing_page_url || w.open_access?.oa_url || w.id;
			// The snippet drops venue whenever an abstract exists (see snippet above) — the
			// reranker gets both, uncapped here (rerank.ts's own 1200-char cap applies at scoring time).
			const rerankText = [venue, abstract].filter(Boolean).join(" · ") || undefined;
			return {
				title: (w.title ?? "").trim(),
				url,
				snippet,
				engine: "OpenAlex" as const,
				...(w.publication_date ? { asOf: w.publication_date } : {}),
				...(w.language && w.language !== "en" ? { lang: w.language } : {}),
				...(rerankText ? { rerankText } : {}),
			};
		})
		.filter((s) => s.url && s.snippet);
}

// arXiv: open preprint server (cs/physics/math/…). The ONLY engine here that can be sorted by true
// recency — sortBy=submittedDate gives the newest papers first, which is exactly what the citation-ranked
// OpenAlex (oldest-most-cited) and the encyclopedic Wikipedia can't. Keyless. Returns Atom XML, which
// parseArxivAtom reads (arxivAtom.ts).
export async function searchArxiv(
	query: string,
	limit: number,
	signal?: AbortSignal
): Promise<SearchCandidate[]> {
	const u = new URL("https://export.arxiv.org/api/query");
	u.searchParams.set("search_query", `all:${query}`);
	// RELEVANCE, not submittedDate: date-sort returns the newest papers matching ANY term loosely (a
	// recent math paper that merely contains "model"), which the downstream rerank then drops as
	// off-topic. Relevance surfaces ON-topic preprints — and arXiv's preprints are far more current than
	// OpenAlex's citation-ranked classics, so this still broadens recency where it's relevant.
	u.searchParams.set("sortBy", "relevance");
	u.searchParams.set("max_results", String(limit));
	// A scenario run replays arXiv from a recording, so only a call that may reach arXiv takes a turn.
	if (!getRequestContext()?.replayMode && !takeArxivTurn()) {
		MetricsServer.getMetrics().search.engineSkippedTotal.inc({ engine: "arxiv", reason: "paced" });
		return [];
	}
	const xml = await getText(u.toString(), signal);
	return parseArxivAtom(xml);
}

// Hugging Face Hub: the open model/dataset registry — the only engine that knows what's actually been
// RELEASED (with a real createdAt date). Sorted by downloads (notable, not the createdAt firehose of junk
// fine-tunes), keyless for public listings. The basic listing has no description, so the snippet is
// synthesized from what it does return (task · popularity · age · tags) — thin, but the model NAME + date
// is the answer for "what open models exist / released" queries. Off-topic hits on a non-model query are
// dropped by the cross-encoder rerank downstream.
interface HFModel {
	id: string;
	downloads?: number;
	likes?: number;
	createdAt?: string;
	pipeline_tag?: string;
	tags?: string[];
}
async function searchHuggingFace(
	query: string,
	limit: number,
	signal?: AbortSignal
): Promise<SearchCandidate[]> {
	const u = new URL("https://huggingface.co/api/models");
	u.searchParams.set("search", query);
	u.searchParams.set("sort", "downloads");
	u.searchParams.set("direction", "-1");
	u.searchParams.set("limit", String(limit));
	const data = (await getJSON(u.toString(), signal)) as HFModel[];
	return (Array.isArray(data) ? data : [])
		.filter((m) => m.id)
		.map((m) => {
			const dl = typeof m.downloads === "number" ? m.downloads : 0;
			const dlStr =
				dl >= 1_000_000
					? `${(dl / 1_000_000).toFixed(1)}M`
					: dl >= 1_000
						? `${Math.round(dl / 1_000)}k`
						: String(dl);
			const libraryTags = (m.tags ?? [])
				.filter((t) => !t.includes(":") && t !== m.pipeline_tag)
				.slice(0, 4);
			const snippet = [
				m.pipeline_tag ? `Open model · ${m.pipeline_tag}` : "Open model",
				`${dlStr} downloads`,
				m.createdAt ? `released ${m.createdAt.slice(0, 10)}` : null,
				libraryTags.length ? libraryTags.join(", ") : null,
			]
				.filter(Boolean)
				.join(" · ");
			// The snippet caps library tags at 4 and never includes the id path — the id itself
			// carries query-relevant terms (org/model-name) the thin snippet doesn't. Full tag list here,
			// uncapped (rerank.ts's own 1200-char cap applies at scoring time).
			const rerankText =
				[m.id, m.pipeline_tag, (m.tags ?? []).join(", ")].filter(Boolean).join(" · ") || undefined;
			return {
				title: m.id,
				url: `https://huggingface.co/${m.id}`,
				snippet,
				engine: "Hugging Face" as const,
				...(m.createdAt ? { asOf: m.createdAt.slice(0, 10) } : {}),
				...(rerankText ? { rerankText } : {}),
			};
		});
}

function dedupe(items: SearchCandidate[]): SearchCandidate[] {
	const seen = new Set<string>();
	const out: SearchCandidate[] = [];
	for (const it of items) {
		const key = it.url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		out.push(it);
	}
	return out;
}

/** The web-retrieval result BEFORE citation numbering: reranked, enriched hits in final order, but
 *  not yet assigned `[n]`. numberWebSources turns this into a WebSearchOutcome once the
 *  community count is known (community-first). Kept as its own type so the chat route can run retrieval
 *  CONCURRENTLY with RAG and number ONCE at the join — never committing web to [1..m] that would collide
 *  with community [1..k] (TTFT plan §5.1). openSearch itself numbers immediately (startAt) for the
 *  manual /api/search + auto paths, where the offset is already known. */
export type WebRetrieval = {
	query: string;
	merged: SearchCandidate[];
	asOf: string;
	relevanceVerified: boolean;
	timings?: WebTimings;
	/** Set only when the source-credibility-filter flag is on: how many candidates the host
	 *  screen kept and dropped before the rerank. Server-local; numberWebSources reads it. */
	credibility?: CredibilityScreen;
	/** The query-rewrite model's entry, from its own response, when it answered. */
	rewriteAssist?: AssistedBy;
};

/** Options shared by retrieveWeb + openSearch (openSearch adds `startAt`). */
export type RetrieveWebOpts = {
	wikipedia?: number;
	wikinews?: number;
	firecrawl?: number;
	openalex?: number;
	arxiv?: number;
	huggingface?: number;
	keep?: number;
	timeoutMs?: number;
	perEngineTimeoutMs?: number;
	/** Firecrawl-specific cap, independent of perEngineTimeoutMs and NOT clamped to timeoutMs — see
	 *  DEFAULT_FIRECRAWL_TIMEOUT_MS below for why it needs its own, longer budget. */
	firecrawlTimeoutMs?: number;
	/** How long the other engines may keep running once primary Firecrawl has returned results.
	 *  See DEFAULT_AFTER_FIRECRAWL_GRACE_MS. */
	afterFirecrawlGraceMs?: number;
	recency?: boolean;
	/** The person wants the latest of something (asksForTheLatest): Firecrawl adds a past-year search. */
	latest?: boolean;
	rawSignals?: Set<SearchIntent>;
	preShaped?: boolean;
	/** Threaded through to the entity-name correction branch's model call — same
	 *  App.Locals every other side-call in this subtree takes. Undefined is fine; the correction
	 *  call degrades the same way any other side-call does without it. */
	locals?: App.Locals;
	/** Written as the leg moves, so a caller that gives up on it can say where it was. */
	progress?: WebProgress;
};

/** Where a web leg is: the stage it reached, and during the fan-out which engines have not settled. A
 *  caller's deadline reads it to name the stage that held the leg, which no log line inside says. */
export type WebProgress = {
	stage: "rewrite" | "engines" | "rerank" | "enrich" | "done";
	pending: Set<string>;
};

// Firecrawl is a live web crawl, not a fast static-index lookup like the other engines here, and
// routinely takes longer than the shared perEngineTimeoutMs meant to protect against a genuinely-
// stalled FAST engine (that cap's own comment at the call site names arXiv as the usual offender).
// Cold /v2/search calls can take several seconds, so a short shared budget would abort many of
// them. Firecrawl therefore gets its own longer cap and does not follow the master abort that
// bounds the fast engines (see followMaster in runEngine below). Promise.allSettled already waits for
// it regardless, and the retrieval heartbeat (conversation/[id]/+server.ts) keeps the client's
// first-token watchdog from firing during a legitimately-slow retrieval.
//
// 11s, because a Firecrawl call near the cap is usually a slow answer, not a lost one. The leg's own
// deadline is 15s (WEB_RETRIEVAL_DEADLINE_MS in runSearch.ts), and the rerank after the fan-out is
// short, so 11s leaves the rest of the leg its room.
const DEFAULT_FIRECRAWL_TIMEOUT_MS = 11_000;

// Once primary Firecrawl returns results, the other engines get this long to finish before the master
// controller cuts them. Firecrawl supplies nearly every source an answer cites, while the
// slowest fast engine (often arXiv) would otherwise set the whole fan-out's end. The entity-correction branch
// does not follow the master abort, so it still runs to firecrawlCap. An empty Firecrawl result arms
// nothing, and every engine runs to its own cap.
const DEFAULT_AFTER_FIRECRAWL_GRACE_MS = 300;

/** Assign community-first citation numbers (`startAt+1 …`) to reranked hits and build the matching
 *  evidence block. The SINGLE numbering authority: openSearch and the chat route's deferred-numbering
 *  join both route through it, so no code path can number sources and evidence differently. Pure. */
export function numberWebSources(
	merged: SearchCandidate[],
	startAt: number,
	/** WebRetrieval.credibility. When present the screen ran: label official and academic sources, and
	 *  warn the model when it left too few. */
	credibility?: CredibilityScreen
): { sources: SearchSource[]; evidence: string } {
	// Explicit no-spread build — names every wire field, so a server-local-only field on
	// SearchCandidate (rerankText today, whatever's added next) can never cross into the client- and
	// model-facing SearchSource just by riding along in a `{...s}` spread.
	// A source URL is third-party metadata and becomes a clickable citation, so anything but an
	// absolute http(s) URL without credentials is dropped before it can take a number.
	const sources: SearchSource[] = merged.filter((s) => parseExternalUrl(s.url) !== undefined).map((s, i) => ({
		n: startAt + i + 1,
		title: s.title,
		url: s.url,
		snippet: s.snippet,
		engine: s.engine,
		...(s.asOf ? { asOf: s.asOf } : {}),
		...(s.lang ? { lang: s.lang } : {}),
		...(s.imageUrl ? { imageUrl: s.imageUrl } : {}),
		...(s.canonicalUrl && parseExternalUrl(s.canonicalUrl) ? { canonicalUrl: s.canonicalUrl } : {}),
	}));
	if (!credibility) return { sources, evidence: buildWebEvidence(sources) };
	const evidence = buildWebEvidence(sources, {
		sourceType: (s) => {
			const type = classifyHost(s.url);
			return type === "official" || type === "academic" ? type : undefined;
		},
		note: thinEvidenceNote(credibility, sources.length),
	});
	return { sources, evidence };
}

/** Retrieve + rerank + enrich open-web hits WITHOUT assigning citation numbers.
 *  Returns the final-ordered `merged` list; the caller numbers it (numberWebSources) once the
 *  community-first offset is known. openSearch is this + immediate numbering (startAt). */
export async function retrieveWeb(query: string, opts: RetrieveWebOpts = {}): Promise<WebRetrieval> {
	// With a reranker configured, cast a WIDER net and let the cross-encoder pick
	// the best — recall from the wide retrieval, precision from the rerank. Without
	// one, keep the original tight limits (no extra latency, unchanged behavior).
	const reranking = rerankEnabled();
	const {
		keep = 8,
		timeoutMs = 4500,
		perEngineTimeoutMs = timeoutMs,
		recency = false,
		latest = false,
		rawSignals,
		preShaped = false,
	} = opts;
	const searchQuery = preShaped ? (query ?? "").trim() : distillQuery(query);
	const { intent, signals: finalizedSignals, confident } = classifyQueryIntent(searchQuery);
	const signals = unionSignals(rawSignals, finalizedSignals);
	// RERANK_MAX_DOCS shrinks the wide net for a reranker that can't score 32 in time (a CPU one).
	const base = reranking
		? capEngineBudgets(resolveEngineBudgets({ intent, confident, signals }), rerankMaxDocs())
		: NO_RERANK_DEFAULTS;
	const wikipedia = opts.wikipedia ?? base.wikipedia;
	const wikinews = opts.wikinews ?? base.wikinews;
	const firecrawl = opts.firecrawl ?? base.firecrawl;
	const openalex = opts.openalex ?? base.openalex;
	const arxiv = opts.arxiv ?? base.arxiv;
	const huggingface = opts.huggingface ?? base.huggingface;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const asOf = new Date().toISOString();
	const perCap = Math.min(perEngineTimeoutMs, timeoutMs);
	// followMaster=false (Firecrawl only) skips subscribing to the master controller's early abort, so
	// a fast-engine-sized master timeoutMs can't cut Firecrawl off before its own, longer capMs elapses.
	// Promise.allSettled below still waits for it either way — this only changes WHEN it gets aborted.
	const runEngine = (
		fn: (signal: AbortSignal) => Promise<SearchCandidate[]>,
		capMs: number = perCap,
		followMaster = true
	): Promise<SearchCandidate[]> => {
		const child = new AbortController();
		let onMasterAbort: (() => void) | undefined;
		if (followMaster) {
			onMasterAbort = () => child.abort(controller.signal.reason);
			if (controller.signal.aborted) child.abort(controller.signal.reason);
			else controller.signal.addEventListener("abort", onMasterAbort, { once: true });
		}
		const t = setTimeout(() => child.abort(), capMs);
		// The cap settles the engine itself rather than trusting the fetch to honour its abort: an
		// engine call can stay pending well past its cap and hold the fan-out until the leg deadline.
		// A fetch that does honour it rejects the same way, a moment earlier.
		const cut = new Promise<never>((_, reject) => {
			if (child.signal.aborted) reject(child.signal.reason);
			else child.signal.addEventListener("abort", () => reject(child.signal.reason), { once: true });
		});
		cut.catch(() => {});
		return Promise.race([fn(child.signal), cut]).finally(() => {
			clearTimeout(t);
			if (onMasterAbort) controller.signal.removeEventListener("abort", onMasterAbort);
		});
	};
	// Promise.allSettled below silently discards a rejection's reason — a missing API key, a network
	// error, and a genuine "engine ran, found nothing" all render identically as zero contributed
	// results, with NOTHING in the logs to tell them apart. With no
	// FIRECRAWL_API_KEY configured, every Firecrawl call throws "not configured", and the turn's own
	// trace reads "searched the open web, but no result cleared the relevance bar" — the same copy a
	// real empty search produces. Tag each engine's failure with its name and log it HERE,
	// at the source, so `allSettled` only ever sees fulfilled promises and nothing downstream can lose
	// the reason. A "not configured" message gets its own louder line — that class is an environment
	// bug, not the search having an off day, and the two need to read differently in the logs.
	let failedEngines = 0;
	const engineMs: Record<string, number> = {};
	const cutEngines: string[] = [];
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	let graceCut = false;
	const armGrace = () => {
		if (graceTimer || controller.signal.aborted) return;
		graceTimer = setTimeout(() => {
			graceCut = true;
			controller.abort();
		}, opts.afterFirecrawlGraceMs ?? DEFAULT_AFTER_FIRECRAWL_GRACE_MS);
	};
	const fanoutStart = Date.now();
	const skippedEngines: string[] = [];
	const progress = opts.progress;
	if (progress) progress.stage = "engines";
	const localOnly = searchLocalOnly();
	const namedEngine = (
		name: string,
		run: () => Promise<SearchCandidate[]>
	): Promise<SearchCandidate[]> => {
		// SEARCH_LOCAL_ONLY: an engine that would send the question off the machine is never started.
		if (localOnly && !isLocalEngine(name)) {
			skippedEngines.push(name);
			return Promise.resolve([]);
		}
		progress?.pending.add(name);
		return run().finally(() => {
			engineMs[name] = Date.now() - fanoutStart;
			progress?.pending.delete(name);
		}).catch((err) => {
			// Cut by the post-Firecrawl grace window: the turn already has its sources, so this is a
			// decision, not a failure, and it must not read as one in the logs. Only the abort itself counts;
			// an engine that fails for its own reason inside the window still logs as a failure.
			if (graceCut && (err as { name?: unknown } | null)?.name === "AbortError") {
				cutEngines.push(name);
				return [];
			}
			failedEngines++;
			const misconfigured = err instanceof Error && /not configured/i.test(err.message);
			if (misconfigured) {
				logger.error({ engine: name, ...engineErrorFields(err) }, "[search] engine unavailable — misconfigured, not empty");
				void captureServerException(new Error(`${name} engine unavailable (misconfigured)`), { routeId: `search-engine:${name}` });
			} else {
				logger.warn(
					{ engine: name, ...engineErrorFields(err) },
					"[search] engine failed — contributing zero results"
				);
			}
			return [];
		});
	};
	try {
		const wikiLang = detectWikiLang(searchQuery);
		const foldWiki = reranking && !!wikiLang;
		const enWiki = foldWiki ? Math.ceil(wikipedia / 2) : wikipedia;
		const nonEnWiki = wikiLang ? (reranking ? Math.floor(wikipedia / 2) : wikipedia) : 0;
		const wikiQuery = shapeQueryForEngine(searchQuery, "Wikipedia");
		const wikinewsQuery = shapeQueryForEngine(searchQuery, "Wikinews");
		const engines: Promise<SearchCandidate[]>[] = [];
		if (arxiv > 0)
			engines.push(namedEngine("arxiv", () => runEngine((s) => searchArxiv(searchQuery, arxiv, s))));
		if (huggingface > 0)
			engines.push(
				namedEngine("huggingface", () => runEngine((s) => searchHuggingFace(searchQuery, huggingface, s)))
			);
		if (enWiki > 0)
			engines.push(
				namedEngine("wikipedia-en", () => runEngine((s) => searchWikipedia(wikiQuery, enWiki, "en", s)))
			);
		if (wikinews > 0)
			engines.push(
				namedEngine("wikinews", () => runEngine((s) => searchWikinews(wikinewsQuery, wikinews, s)))
			);
		if (firecrawl > 0 && generalWebBackend() === "searxng") {
			// No Firecrawl key: SearXNG takes the general-web slot, with Firecrawl's budget and cap. Entity
			// correction and scrape enrichment stay Firecrawl's, since both call Firecrawl.
			engines.push(
				namedEngine(
					"searxng",
					() => runEngine(
						(s) => searchSearxng(searchQuery, firecrawl, s),
						opts.firecrawlTimeoutMs ?? DEFAULT_FIRECRAWL_TIMEOUT_MS,
						false
					).then((hits) => {
						if (hits.length > 0) armGrace();
						return hits;
					})
				)
			);
		} else if (firecrawl > 0) {
			const firecrawlCap = opts.firecrawlTimeoutMs ?? DEFAULT_FIRECRAWL_TIMEOUT_MS;
			engines.push(
				namedEngine(
					"firecrawl",
					() => runEngine((s) => searchFirecrawlForTurn(searchQuery, firecrawl, latest, s, firecrawlCap), firecrawlCap, false).then(
						(hits) => {
							if (hits.length > 0) armGrace();
							return hits;
						}
					)
				)
			);
			// Entity-name correction: fires ALONGSIDE the primary Firecrawl call, sharing its
			// budget and its followMaster=false exemption, rather than as a sequential pre-check that
			// would tax every search with its own model-call latency. Only worth attempting when
			// Firecrawl is actually configured — with no key, searchFirecrawl throws immediately
			// regardless of what a correction finds, so there is nothing for a correction to unlock, and
			// running the model call anyway would be pure waste (see entityCorrection.ts).
			//
			// Also gated on entityNameCorrectionEnabled() (default-on fallback, see
			// entityCorrectionGate.ts).
			if (config.FIRECRAWL_API_KEY && entityNameCorrectionEnabled()) {
				engines.push(
					namedEngine(
						"firecrawl-corrected",
						() => runEngine(
							async (s) => {
								const startedAt = Date.now();
								const corrected = await correctEntityQuery(searchQuery, opts.locals);
								// The correction's model call has already spent part of this engine's cap.
								const capLeft = firecrawlCap - (Date.now() - startedAt);
								return corrected ? searchFirecrawlForTurn(corrected, firecrawl, latest, s, capLeft) : [];
							},
							firecrawlCap,
							false
						)
					)
				);
			}
		}
		if (openalex > 0)
			engines.push(
				namedEngine("openalex", () => runEngine((s) => searchOpenAlex(searchQuery, openalex, s)))
			);
		if (wikiLang && nonEnWiki > 0)
			engines.push(
				namedEngine(
					`wikipedia-${wikiLang}`,
					() => runEngine((s) => searchWikipedia(wikiQuery, nonEnWiki, wikiLang, s))
				)
			);
		const settled = await Promise.allSettled(engines);
		const enginesMs = Date.now() - fanoutStart;
		// Engines that ran and found nothing are an empty search. Every engine throwing is a failure that
		// reads the same way to the user, so that one is the departure.
		if (engines.length > 0 && failedEngines === engines.length) {
			failOpenDeparture("search", "every-engine-failed", { engines: engines.length });
		}

		let merged = dedupe(settled.flatMap((r) => (r.status === "fulfilled" ? r.value : []))).filter(
			(s) => s.snippet
		);

		// The host screen runs BEFORE the rerank, so a removed forum or low-credibility page can
		// never be refilled into the top-K when too few good pages survive. Too few reaches the model as
		// a thin-evidence note (numberWebSources) and is never topped up.
		let credibility: CredibilityScreen | undefined;
		if (flagEnabledOr(SOURCE_CREDIBILITY_FLAG, () => false)) {
			const screened = screenSources(merged);
			merged = screened.kept;
			credibility = screened.screen;
		}

		// Cross-encoder rerank by true query-relevance, keeping the best `keep` and
		// dropping clearly off-topic hits (the failure mode that returned generic AI
		// pages for an "EU AI Act" query). On the GATE path (allowEmpty) it FAILS
		// CLOSED: a disabled/failed/unverified reranker yields [] (relevanceVerified
		// stays false → the turn answers ungrounded), NOT raw retrieval order — grounding
		// on unvetted junk is the failure. Without a reranker, still cap to `keep` below.
		//
		// GROUND_RELEVANCE_FLOOR is the citation-honesty gate (with allowEmpty): BGE
		// relevance scores are sharply BIMODAL, so a conservative floor drops garbage AND —
		// when the open engines genuinely have nothing on the query (e.g. "open source AI
		// funding last MONTH", which they can't serve) — returns ZERO sources. Empty sources
		// ⇒ the turn answers honestly ungrounded (no fabricated [n] citations on irrelevant
		// pages). Deliberately low so it never drops a real match.
		//
		// Measured with evals/rerank-floor-probe.mjs (BAAI/bge-reranker-v2-m3, funder + EU-AI-Act
		// queries): direct matches ~0.997–0.9996, off-topic junk
		// ~0.00002, tangential ~0.0017–0.004. So junk does NOT slip through at 0.02 (it's ~1000×
		// below) and strong matches are never near it — the "tune up if junk slips through"
		// condition is NOT met. Keep 0.02 rather than raise: the probe characterizes only the
		// STRONG-match and junk ends, not moderate matches in 0.02–0.5, so raising would gamble
		// on dropping an unmeasured real partial match — the exact risk this floor guards against.
		const GROUND_RELEVANCE_FLOOR = 0.02;
		const relativeFloor = flagOn("GROUND_RELATIVE_FLOOR")
			? {
					ratio: clamp01(Number(readFlag("GROUND_RELATIVE_RATIO")) || 0.25),
					minTop: Math.max(0, Number(readFlag("GROUND_RELATIVE_MINTOP")) || 0.5),
				}
			: undefined;
		const nowMs = Date.parse(asOf);
		const scoreAdjust = flagOn("GROUND_SCORE_PRIOR")
			? (c: SearchCandidate, raw: number) => sourcePrior(c, raw, { recency, nowMs })
			: undefined;
		let relevanceVerified = false;
		if (progress) progress.stage = "rerank";
		const rerankStart = Date.now();
		if (reranking) {
			const before = merged.length;
			const rr = await rerankByRelevance(searchQuery, merged, {
				topK: keep,
				minScore: GROUND_RELEVANCE_FLOOR,
				allowEmpty: true,
				...(relativeFloor ? { relativeFloor } : {}),
				...(scoreAdjust ? { scoreAdjust } : {}),
				timeoutMs: rerankTimeoutMs(),
			});
			merged = rr.items;
			relevanceVerified = rr.verified;
			if (merged.length === 0 && before > 0) {
				// Length only, never the query text -- see the note at the Firecrawl catch above.
				logger.info(
					{ queryLength: searchQuery.length, retrieved: before, verified: rr.verified },
					"[search] no sources survived reranking — answering ungrounded (no fabricated citations)"
				);
			}
		} else if (merged.length > 0 && !warnedNoRerankerGrounding) {
			// The counterpart of the log above, for the opposite cause and with no other trace.
			//
			// With no reranker, relevanceVerified stays false, so groundedWeb is false
			// (conversation/[id]/+server.ts) and evidence is fed to the model ONLY when groundedWeb.
			// These sources were retrieved and are about to be thrown away at that gate — the turn
			// answers ungrounded having paid for the search.
			//
			// rerankEnabled()'s warn (rerank.ts:49) fires only when RERANK_KIND
			// is set and RERANK_MODEL is not; with NEITHER set — the local default, since RERANK_MODEL
			// is set in production and preview but not local dev — it never fires. The only remaining signal is
			// groundedWeb:false in the [retrieval] line, whose own comment calls it "the smoking gun for
			// a cold/failed reranker in prod". Locally that names the wrong suspect: there is no
			// reranker to be cold.
			//
			// Warn-once per process, not per turn: this is a configuration fact that cannot change
			// between requests, and in an environment where it holds it would otherwise fire on every
			// searched turn.
			warnedNoRerankerGrounding = true;
			// Length only, never the query text -- see the note at the Firecrawl catch above.
			logger.warn(
				{ queryLength: searchQuery.length, retrieved: merged.length },
				"[search] no reranker configured (RERANK_MODEL unset) — retrieved sources cannot be relevance-verified, so this and every searched turn answers UNGROUNDED. Not a cold reranker; there isn't one."
			);
		}
		// Always cap to `keep` — OUTSIDE the rerank branch. A successful rerank already returns ≤keep, and
		// a failed/unverified rerank now returns [] on the gate path (fail-closed, above) — so this cap
		// mainly bounds the NON-reranker path, which retrieves the deliberately-wider net but stays
		// ungrounded (relevanceVerified=false): without the cap it would dump ~26 sources into the context.
		// A no-op for the reranking-on paths (≤keep or []); the allowEmpty [] result stays [].
		merged = merged.slice(0, keep);
		const rerankMs = Date.now() - rerankStart;
		if (progress) progress.stage = "enrich";
		const enrichStart = Date.now();

		// Bounded Firecrawl enrichment — MUST run before `sources`/`evidence` are built below, since
		// those are derived from `merged` right after this: mutating `merged` any later would be a
		// silent no-op (the richer summary would never reach the model or the citation strip).
		// Gated on relevanceVerified: only spend extra scrape credits on sources already trusted as
		// relevant (with reranking off, relevanceVerified is always false and this never fires — the
		// same fail-closed posture as the rest of this function, not a bug).
		if (reranking && relevanceVerified) {
			// Engineering judgment, not a measured threshold — revisit if it misfires in practice.
			const FIRECRAWL_ENRICH_MIN_SNIPPET = 80; // chars; below this too thin to cite meaningfully
			const FIRECRAWL_ENRICH_SPARSE_THRESHOLD = 2; // kept-source count that counts as "sparse"
			const FIRECRAWL_ENRICH_MAX = 3; // hard cap on scrape calls per turn, regardless of trigger
			// Against the live API (markdown format, cold pages) a scrape takes 0.5-2.5s. 3000ms is
			// real headroom, not a guaranteed-timeout — still bounded so an outlier-slow scrape can't hang the turn.
			const FIRECRAWL_ENRICH_TIMEOUT_MS = 3000;
			const sparse = merged.length <= FIRECRAWL_ENRICH_SPARSE_THRESHOLD;
			const candidateIdx = merged
				.map((s, i) => i)
				.filter(
					(i) =>
						merged[i].engine === "Firecrawl" &&
						(sparse || merged[i].snippet.length < FIRECRAWL_ENRICH_MIN_SNIPPET)
				)
				.slice(0, FIRECRAWL_ENRICH_MAX);
			if (candidateIdx.length) {
				const enrichController = new AbortController();
				const enrichTimer = setTimeout(() => enrichController.abort(), FIRECRAWL_ENRICH_TIMEOUT_MS);
				const results = await Promise.allSettled(
					candidateIdx.map((i) => enrichFirecrawlSnippet(merged[i].url, enrichController.signal))
				);
				clearTimeout(enrichTimer);
				results.forEach((r, j) => {
					if (r.status === "fulfilled" && r.value) {
						const idx = candidateIdx[j];
						const { snippet, asOf } = r.value;
						merged[idx] = { ...merged[idx], snippet: snippet.slice(0, 900), ...(asOf ? { asOf } : {}) };
					}
				});
			}

			// There is no prompt-injection classifier on retrieved content: the classifiers tried could not
			// reliably separate benign text from an attack. Retrieved content reaches the model only as
			// fenced, cited evidence (buildWebEvidence above), never as instructions.
		}

		if (progress) progress.stage = "done";
		const timings: WebTimings = {
			enginesMs,
			engineMs,
			...(cutEngines.length ? { cutEngines } : {}),
			...(skippedEngines.length ? { skippedEngines } : {}),
			rerankMs,
			enrichMs: Date.now() - enrichStart,
		};
		return {
			query: searchQuery,
			merged,
			asOf,
			relevanceVerified,
			timings,
			...(credibility ? { credibility } : {}),
		};
	} finally {
		clearTimeout(timer);
		clearTimeout(graceTimer);
	}
}

/** Open-web search with citation numbers assigned immediately. `startAt` offsets the numbers so web
 *  sources continue AFTER community/RAG sources already numbered for this turn (community-first: RAG is
 *  [1..k], web is [k+1..]); the evidence block is numbered with the same offset, so the model's `[n]`
 *  markers line up with the rendered source list. Defaults to 0 (web-only turn — /api/search, or the
 *  chat auto path where the community count is already known before search runs). */
export async function openSearch(
	query: string,
	opts: RetrieveWebOpts & { startAt?: number } = {}
): Promise<WebSearchOutcome> {
	const { startAt = 0, ...retrieveOpts } = opts;
	const r = await retrieveWeb(query, retrieveOpts);
	const { sources, evidence } = numberWebSources(r.merged, startAt, r.credibility);
	return { query: r.query, sources, evidence, asOf: r.asOf, relevanceVerified: r.relevanceVerified };
}
