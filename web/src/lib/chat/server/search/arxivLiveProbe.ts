// The arXiv live contract check (searchEngines.live.spec.ts), split out so its outcomes can be
// tested without arXiv. arXiv's export API throttles by origin: now and then it answers 429, or holds
// the call past its timeout, with the contract intact. Those two skip with a note naming arXiv and the
// status. Everything else is graded, and a 200 must yield entries parseArxivAtom (what openSearch.ts
// uses) can read: a 200 that parses to nothing is the silent-zero failure the check exists for.

import { fetchRetryOnce } from "../fetchRetryOnce";
import { parseArxivAtom } from "./arxivAtom";
import type { SearchCandidate } from "./openSearch";

export type ArxivProbe = { skip: string } | { entries: SearchCandidate[] };

export async function probeArxiv(
	attempt: () => Promise<Response>,
	opts: { timeoutMs: number; retryDelayMs?: number }
): Promise<ArxivProbe> {
	try {
		const res = await fetchRetryOnce(attempt, {
			retryableStatuses: [429],
			delayMs: opts.retryDelayMs ?? 5_000,
		});
		if (res.status === 429) return { skip: "arXiv answered 429 twice (its rate limit), so the contract was not checked" };
		if (res.status !== 200) throw new Error(`arXiv answered ${res.status}, not 200`);
		const entries = parseArxivAtom(await res.text());
		if (entries.length === 0) {
			throw new Error(
				"arXiv answered 200 but parseArxivAtom read no entry with a title, id and summary: search would silently lose the engine"
			);
		}
		return { entries };
	} catch (err) {
		if ((err as { name?: unknown } | null)?.name === "TimeoutError") {
			return { skip: `arXiv timed out after ${opts.timeoutMs / 1000} s, so the contract was not checked` };
		}
		throw err;
	}
}
