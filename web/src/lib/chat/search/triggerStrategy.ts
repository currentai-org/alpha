// How the app decides a chat turn needs open-web grounding. Three strategies, each with a model
// deciding; there is no regex-only strategy:
//
//   "model"     — a server-side classifier (searchDecision.ts) lets the MODEL
//                 decide; the recency regex decides only when the classifier
//                 gives no verdict. This is "the model doing it" without the
//                 unreliable mid-stream tool-call parsing.
//   "tool"      — real OpenAI tool-calling: searchDecision.decideSearchViaTool offers
//                 the model the web_search tool ($lib/chat/server/search/toolSearch.ts),
//                 and the model decides whether to search and writes the query.
//   "margin"    — the EMBEDDING gate (searchIntent.ts): cosine
//                 distance to labelled fresh vs evergreen exemplars, no completions call at all.
//                 Unlike model/tool no regex is consulted at all. When the gate gives no
//                 verdict the turn searches, and every such turn is a logged
//                 `failopen: search-decision` departure. The name "margin" is
//                 inherited from an earlier gate that read a yes/no classifier's first-token
//                 LOGPROB margin; its eval parser lives in evals/search-decision/margin.ts, and
//                 evals/search-decision/FINDINGS.md holds that gate's measurements, which do not
//                 describe the embedding gate.
//
//                 The explicit-lookup early return in shouldRunSearch applies to the other
//                 strategies only; here the gate decides explicit asks too.
//
//                 What it buys over the incumbent (isRecencyQueryDenoised) is recall on
//                 recency_unworded questions: they need a search and contain no recency word,
//                 so there is nothing for a regex to match and no threshold recovers them
//                 (the incumbent scores 0/20 on that bucket of the labelled sets).
//                 The win is ONE-directional. The !isTechnicalContext term already suppresses
//                 "current"/"latest" in a coding context, so margin is not rescuing that class,
//                 and a claim that it is measures bare isRecencyQuery instead of the function
//                 that runs. The coding questions the regex still misreads are not a tuning
//                 problem either: TECHNICAL_RE is a hand-written alternation carrying
//                 bash/git/docker but not react/helm/mercurial/zig, and a hand-maintained
//                 vocabulary of tool names cannot cover a space that grows new tool names.
//                 See recency.ts.
//
// Every deployment, hosted or self-hosted, decides with a model. An unset, empty or unknown
// PUBLIC_SEARCH_TRIGGER (a self-host .env sets none) means "model", the classifier hosted Alpha runs.
// There is no regex-only strategy: the recency regex cannot read a question it has no word for, and
// its technical-context filter takes "the latest Linux kernel release" for a coding question. A
// retired "heuristic" value resolves to "model".
export type SearchTriggerStrategy = "model" | "tool" | "margin";

export const SEARCH_TRIGGER_STRATEGY: SearchTriggerStrategy = "model";

/**
 * Resolve a raw env value (PUBLIC_SEARCH_TRIGGER) into a valid strategy, falling back to the code
 * default for unset/unknown values. Pure + exported so the client (via layout data) and the server
 * endpoint resolve it identically.
 */
export function resolveTriggerStrategy(raw?: string | null): SearchTriggerStrategy {
	const v = (raw ?? "").trim().toLowerCase();
	return v === "model" || v === "tool" || v === "margin" ? v : SEARCH_TRIGGER_STRATEGY;
}

/**
 * Pure composition of the signals + strategy. The classifier result is passed in (resolved by the
 * caller, since it needs a server round-trip) so this stays pure and unit-testable. Under model/tool
 * the classifier's verdict decides and the recency regex stands in only when the classifier gave none.
 */
export function shouldRunSearch(opts: {
	heuristicHit: boolean;
	classifierHit?: boolean;
	classifierOk?: boolean;
	strategy?: SearchTriggerStrategy;
	// The user's OWN explicit ask to search/look up/fact-check (isExplicitLookupRequest) — see
	// recency.ts for why this is kept separate from heuristicHit (the topic-based recency regex
	// that's deliberately NOT OR'd into margin below). Checked first for model/tool: an
	// explicit ask should never be swallowed by a classifier that only saw a decontextualized
	// follow-up ("why not look online to find out?" carries no topic on its own). Margin ignores it:
	// the embedding gate matches those phrasings against its exemplars itself.
	explicitLookupHit?: boolean;
}): boolean {
	const strategy = opts.strategy ?? SEARCH_TRIGGER_STRATEGY;
	if (strategy === "margin") {
		// The embedding gate is the only decider; neither regex is consulted. On the holdout
		// the gate alone gets every bucket the regexes cover, explicit asks included, and the recency
		// regex adds false positives on coding questions it has no vocabulary for.
		// No verdict means SEARCH: Alpha is reported to search too little, so a missed search costs more
		// than an extra one. The caller logs every such turn as a departure.
		return opts.classifierOk === false ? true : !!opts.classifierHit;
	}
	if (opts.explicitLookupHit) return true;
	// The classifier read the whole question, so its verdict stands; the recency regex decides only
	// when there is none. OR'd ahead of a "no", a bare "now" in "does the chat I'm having now carry
	// over at sign-in?" would send an app question to the web.
	const verdict = opts.classifierOk !== false && opts.classifierHit !== undefined;
	return verdict ? !!opts.classifierHit : opts.heuristicHit;
}
