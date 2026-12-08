// The one HTTP call a scan provider makes, with the retry rule every provider shares.

import { CsamScannerUnreachableError } from "./csamScan";

// Long enough for a real scan round trip, short enough that an unreachable scanner doesn't stall an
// upload response indefinitely.
export const SCAN_TIMEOUT_MS = 15_000;

// A gateway status or a dropped connection can be a moment's restart or a busy worker, which should not
// tell a person to "try again in a minute". One retry after a short pause clears that. A timeout is not
// retried (the scanner is already slow and a second wait doubles the upload), nor a 4xx or a 500, which
// the same bytes get again (a HEIC is a 500). After the retry the upload still fails closed.
const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const RETRY_DELAY_MS = 400;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A failure to reach the scanner at all (refused, reset, DNS), as opposed to our own timeout firing. */
function isConnectionError(e: unknown): boolean {
	const name = e instanceof Error ? e.name : "";
	return name !== "TimeoutError" && name !== "AbortError";
}

/**
 * Send `request` (called afresh for each attempt, so a body is never reused) and return the response,
 * retrying once on a gateway status or a connection failure. Throws CsamScannerUnreachableError when no
 * response comes back.
 */
export async function scanRequest(request: () => Promise<Response>, retryDelayMs?: number): Promise<Response> {
	const attempt = async (last: boolean): Promise<Response | "retry"> => {
		try {
			const r = await request();
			return !last && TRANSIENT_STATUSES.has(r.status) ? "retry" : r;
		} catch (e) {
			if (last || !isConnectionError(e)) throw new CsamScannerUnreachableError(e);
			return "retry";
		}
	};
	const first = await attempt(false);
	if (first !== "retry") return first;
	await sleep(retryDelayMs ?? RETRY_DELAY_MS);
	return (await attempt(true)) as Response;
}
