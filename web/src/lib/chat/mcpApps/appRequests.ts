// What an open app may ask of the page: its own server's tools and resources, and opening a link. The server
// decides what a call may do (server/mcp/apps/appRequests.ts); this carries it there, puts its questions to the
// person one at a time, and gives the app every refusal as an ordinary error.
import { base, CHAT_API_PATH } from "$lib/chat/paths";
import type { McpAppConfirm, McpAppRequestRefusal, McpAppServerRequest, McpAppServerResponse } from "./payload";

/** Something only the person can decide. */
export type AppQuestion = { kind: "call"; card: McpAppConfirm } | { kind: "link"; url: string };

/** What came of a question: the person's yes or no, or null when it was taken back before they answered. */
export type AppAnswer = boolean | null;

/** More than this at once is a loop, not a page loading its data. */
const MAX_AT_ONCE = 20;
/** After a no to a link, an app that keeps asking is not heard for this long. */
const LINK_PAUSE_MS = 5_000;
const MAX_LINK_CHARS = 2_000;

/** What the app is told, in the language its author reads. */
const REFUSED: Record<McpAppRequestRefusal | "declined" | "withdrawn" | "too_many", string> = {
	unavailable: "This app is no longer available here.",
	not_offered: "This app's server offers it no such tool.",
	blocked: "The person has turned this tool off.",
	needs_conversation: "This call needs the person's approval, and there is no chat open to ask in.",
	busy: "This call needs the person's approval, and they are not being asked again now.",
	not_allowed: "The approval was already used or has run out.",
	declined: "The person did not allow this call.",
	withdrawn: "The question was taken back before the person answered it.",
	too_many: "Too many requests. Try again in a minute.",
	too_long: "The arguments are too long to show the person for approval.",
	too_large: "The server's answer is too large.",
	failed: "The server could not be reached or did not answer.",
};

/** The address to show and open, or null for one an app may not open: only https, and nothing before an `@`,
 *  which reads as the site's name. */
export function linkToOpen(raw: string): string | null {
	if (raw.length > MAX_LINK_CHARS || !URL.canParse(raw)) return null;
	const url = new URL(raw);
	return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
}

/** Withdraws a question nobody will answer now, so the next one is not held up by it. Outlives the page. */
export function withdraw(conversationId: string | undefined, card: McpAppConfirm): Promise<void> {
	return fetch(`${base}/conversation/${conversationId}/elicitation`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ elicitationId: card.confirmId, action: "cancel" }),
		keepalive: true,
	}).then(
		() => {},
		() => {}
	);
}

export type AppRequests = ReturnType<typeof appRequests>;

export function appRequests(opts: {
	/** The open app, which is what names its server. */
	fnName: string;
	conversationId?: string;
	/** Puts one question to the person. */
	ask: (question: AppQuestion) => Promise<AppAnswer>;
}) {
	const closing = new AbortController();
	/** Tools the person said no to. They are not asked again until they open the app again. */
	const declined = new Set<string>();
	let asking = false;
	let atOnce = 0;
	let linksFrom = 0;
	/** Counts the app's starts. A call from before the last one has nobody left to ask for, or to answer. */
	let run = 0;
	/** The server hearing that a question was taken back. Until it has, it would refuse to open the next. */
	let takenBack: Promise<void> = Promise.resolve();

	const refuse = (why: keyof typeof REFUSED): never => {
		throw new Error(REFUSED[why]);
	};

	async function ask(question: AppQuestion): Promise<AppAnswer> {
		asking = true;
		try {
			return await opts.ask(question);
		} finally {
			asking = false;
		}
	}

	async function send(request: McpAppServerRequest): Promise<McpAppServerResponse> {
		if (closing.signal.aborted) refuse("unavailable");
		if (atOnce >= MAX_AT_ONCE) refuse("too_many");
		atOnce++;
		try {
			const res = await fetch(`${CHAT_API_PATH}/mcp-apps/request`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					fnName: opts.fnName,
					...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
					request,
				}),
				signal: closing.signal,
			}).catch(() => refuse("failed"));
			if (res.ok) return (await res.json()) as McpAppServerResponse;
			if (res.status === 429) refuse("too_many");
			const { reason } = (await res.json().catch(() => ({}))) as { reason?: McpAppRequestRefusal };
			return refuse(reason && reason in REFUSED ? reason : "failed");
		} finally {
			atOnce--;
		}
	}

	async function resource(request: McpAppServerRequest): Promise<Record<string, unknown>> {
		const answer = await send(request);
		return answer.status === "done" ? answer.result : refuse("failed");
	}

	return {
		async callTool(call: { name: string; arguments?: Record<string, unknown> }): Promise<Record<string, unknown>> {
			const mine = run;
			await takenBack;
			const request = { method: "tools/call" as const, name: call.name, arguments: call.arguments ?? {} };
			const answer = await send({ ...request, ...(asking || declined.has(call.name) ? { quiet: true } : {}) });
			if (answer.status === "done") return answer.result;
			if (asking || closing.signal.aborted || mine !== run) {
				takenBack = withdraw(opts.conversationId, answer);
				refuse("busy");
			}
			const said = await ask({ kind: "call", card: answer });
			if (said === null) {
				takenBack = withdraw(opts.conversationId, answer);
				refuse("withdrawn");
			}
			if (!said) {
				declined.add(call.name);
				refuse("declined");
			}
			const allowed = await send({ ...request, confirmId: answer.confirmId });
			return allowed.status === "done" ? allowed.result : refuse("not_allowed");
		},
		readResource: ({ uri }: { uri: string }) => resource({ method: "resources/read", uri }),
		listResources: (params?: { cursor?: string }) =>
			resource({ method: "resources/list", ...(params?.cursor ? { cursor: params.cursor } : {}) }),
		/** Whether the person opened it. */
		async openLink(raw: string): Promise<boolean> {
			const url = linkToOpen(raw);
			if (!url || asking || closing.signal.aborted || Date.now() < linksFrom) return false;
			const opened = await ask({ kind: "link", url });
			if (opened === false) linksFrom = Date.now() + LINK_PAUSE_MS;
			return opened === true;
		},
		/** The app was started again, by its frame moving and not by the person: what they said no to stands, and a
		 *  question still on its way to them from before is taken back when it comes. */
		restart: () => void run++,
		/** The app is closed: what it still waits for is dropped, and it can ask for nothing more. */
		close: () => closing.abort(),
	};
}
