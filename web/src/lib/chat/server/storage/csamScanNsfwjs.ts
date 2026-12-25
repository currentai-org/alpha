// The `nsfwjs` scan provider: a local explicit-image classifier, for a deployment that holds no
// known-CSAM hash bank. It talks to an nsfwjs-docker instance (andresribeiro/nsfwjs-docker, MIT, around
// infinitered/nsfwjs) that the deployment runs itself, so no picture leaves it.
//
// It judges what a picture shows, which a hash check cannot, and it is not a hash check: a hit answers
// `explicit`, never `match`, so callers refuse the file without recording a CSAM match or reporting one.
//
// What POST /classify answers: `{"prediction":[{"className":"Porn","probability":0.97}, ...]}` over five
// classes (Neutral, Drawing, Sexy, Hentai, Porn); `400 {"error":"invalid image"}` for bytes it cannot
// decode; 500 for anything else. Every answer that is not a readable prediction fails closed: the file
// is refused as unscanned, never taken. For an animated GIF, /classify decodes only the first frame.

import { CsamScannerUnreachableError, type CsamScanProvider } from "./csamScan";
import { SCAN_TIMEOUT_MS, scanRequest } from "./csamScanFetch";

/** The classes counted as explicit. "Sexy" (suggestive, clothed) is left out: swimwear is not refused. */
const EXPLICIT_CLASSES = new Set(["porn", "hentai"]);

/** A picture is explicit when its explicit classes together reach this probability. */
export const EXPLICIT_THRESHOLD = 0.5;

/** The summed probability of the explicit classes, or undefined when `body` is not a valid prediction. */
export function explicitScore(body: unknown): number | undefined {
	const prediction = (body as { prediction?: unknown })?.prediction;
	if (!Array.isArray(prediction) || prediction.length === 0) return undefined;
	const seen = new Set<string>();
	let score = 0;
	for (const entry of prediction) {
		const { className, probability } = (entry ?? {}) as { className?: unknown; probability?: unknown };
		if (
			typeof className !== "string" ||
			typeof probability !== "number" ||
			!Number.isFinite(probability) ||
			probability < 0 ||
			probability > 1
		) {
			return undefined;
		}
		const key = className.toLowerCase();
		if (seen.has(key)) return undefined;
		seen.add(key);
		if (EXPLICIT_CLASSES.has(key)) score += probability;
	}
	for (const required of EXPLICIT_CLASSES) {
		if (!seen.has(required)) return undefined;
	}
	return score;
}

export const nsfwjsProvider: CsamScanProvider = {
	name: "nsfwjs",
	async scan(content, _filename, { baseUrl, token, retryDelayMs }) {
		const res = await scanRequest(
			() =>
				fetch(`${baseUrl}/classify`, {
					method: "POST",
					body: content,
					headers: {
						"Content-Type": "application/octet-stream",
						...(token ? { Authorization: `Bearer ${token}` } : {}),
					},
					signal: AbortSignal.timeout(SCAN_TIMEOUT_MS),
				}),
			retryDelayMs
		);
		if (!res.ok) throw new CsamScannerUnreachableError(`HTTP ${res.status}`);
		let body: unknown;
		try {
			body = await res.json();
		} catch (e) {
			throw new CsamScannerUnreachableError(e);
		}
		const score = explicitScore(body);
		if (score === undefined) throw new CsamScannerUnreachableError("no prediction in the classifier's answer");
		return score >= EXPLICIT_THRESHOLD ? { status: "explicit", provider: "nsfwjs", score } : { status: "clean" };
	},
};
