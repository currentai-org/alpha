// Watches what a model host sends back for something shaped like a login (loginShapes.ts).
//
// A model host has no reason to return a cloud key, a private key or an API token. When one does,
// something is wrong with the host or with our own masking. This only tells: the answer and the error
// pass through unchanged, a log line and one alert name the shape, and neither holds the text.

import { logger } from "$lib/chat/server/logger";
import { findLogins } from "$lib/chat/server/loginShapes";

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Every string under `node`, added to the text already seen at the same path. A streamed field
 *  arrives in pieces at one path, so a login split across chunks is whole again here. */
function collect(node: unknown, path: string, into: Map<string, string>): void {
	if (typeof node === "string") into.set(path, (into.get(path) ?? "") + node);
	else if (Array.isArray(node)) node.forEach((item, i) => collect(item, `${path}.${i}`, into));
	else if (node && typeof node === "object") {
		for (const [key, value] of Object.entries(node)) collect(value, `${path}.${key}`, into);
	}
}

/** The text of a server-sent-events body, rebuilt from its chunks. */
function streamedText(body: string): string {
	const fields = new Map<string, string>();
	for (const line of body.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const data = line.slice(5).trim();
		try {
			collect(JSON.parse(data), "", fields);
		} catch {
			// Not JSON, or cut off by a dropped connection: read as it stands.
			collect(data, "raw", fields);
		}
	}
	return [...fields.values()].join("\n\n");
}

/** Text with the whitespace out, real or JSON-escaped, so a login the model wrapped differently from
 *  the request still compares equal. */
const squash = (text: string) => text.replace(/\\+[nrt]|\s/g, "");

/** Report the logins in one response. One that was in the request is the model repeating what a
 *  person, a file or a page said, so it does not count. */
async function report(body: string, response: Response, sent: unknown, host: string): Promise<void> {
	try {
		const streamed = response.headers.get("content-type")?.includes("text/event-stream");
		const matches = findLogins(streamed ? streamedText(body) : body);
		if (matches.length === 0) return;
		const request = typeof sent === "string" ? squash(sent) : "";
		const counts: Record<string, number> = {};
		for (const { shape, value } of matches) {
			if (!request.includes(squash(value))) counts[shape] = (counts[shape] ?? 0) + 1;
		}
		if (Object.keys(counts).length === 0) return;
		logger.warn({ shapes: counts, host, status: response.status }, "[model-login] a model host returned login-shaped text");
		// Loaded on a match only: every model call goes through this file, and alerting brings the database.
		const { recordModelLogin } = await import("$lib/chat/server/alerting");
		await recordModelLogin(Object.keys(counts), host);
	} catch (e) {
		logger.warn({ err: e instanceof Error ? e.name : "unknown" }, "[model-login] check failed (the answer is unaffected)");
	}
}

function hostOf(input: string | URL | Request): string {
	try {
		return new URL(input instanceof Request ? input.url : input).host;
	} catch {
		return "unknown";
	}
}

/**
 * `send`, with each response read as it passes. The body streams through untouched and nothing waits:
 * the check runs once the body has ended, failed or been abandoned.
 */
export function watchForLogins(send: Fetch): Fetch {
	return async (input, init) => {
		const response = await send(input, init);
		if (!response.body) return response;
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let seen = "";
		let reported = false;
		const finish = () => {
			if (reported) return;
			reported = true;
			void report(seen, response, init?.body, hostOf(input));
		};
		const passed = new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					const { done, value } = await reader.read();
					if (done) {
						finish();
						controller.close();
						return;
					}
					seen += decoder.decode(value, { stream: true });
					controller.enqueue(value);
				} catch (e) {
					finish();
					controller.error(e);
				}
			},
			cancel(reason) {
				finish();
				return reader.cancel(reason);
			},
		});
		const { status, statusText, headers } = response;
		return new Response(passed, { status, statusText, headers });
	};
}
