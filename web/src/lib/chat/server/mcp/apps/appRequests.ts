// What an open app may ask of its own server: calling a tool, and reading or listing resources (ext-apps
// 2026-01-26, "Standard MCP Messages"). Enforced here, where neither the app nor the page can skip it.
//
// The server is always the one whose app is open, found again from the person's own list on each request, so an
// app has no way to name another plugin or Alpha itself. A tool call follows the rules a model's call does: a
// tool its server keeps from apps, or the person turned off, never runs, and one that may change something waits
// for a yes to the exact arguments the app chose.
import type { ObjectId } from "bson";
import { logger } from "$lib/chat/server/logger";
import type { FaultInjectionName } from "$lib/chat/server/textGeneration/faultInjection";
import type { McpAppRequestRefusal, McpAppServerRequest, McpAppServerResponse } from "$lib/chat/mcpApps/payload";
import { mustAsk, type McpAppResult } from "$lib/chat/mcpApps/pillRules";
import { mcpToolPolicyFor } from "$lib/chat/mcpToolPolicy";
import { APP_CALL, CONFIRM_WINDOW_MS, openAppCallCard, takeAppYes, type AppCall } from "../confirm";
import { connectServer, isReadOnly } from "../serverTools";
import { mcpAppsFor } from "./config";
import { appDepsFor, findApp, type AppDeps } from "./pills";

const REQUEST_TIMEOUT_MS = 30_000;
/** The largest answer passed to an app. A larger one is refused, not cut: half an answer is a wrong one. */
export const MAX_ANSWER_CHARS = 1_000_000;
/** The longest arguments a card shows. What a person cannot read, they cannot agree to. */
const MAX_ASKED_CHARS = 10_000;

export type AppRequestOutcome = { ok: true; response: McpAppServerResponse } | { ok: false; reason: McpAppRequestRefusal };

export interface AppRequestDeps extends AppDeps {
	/** The question, in the person's own conversation. Absent with no conversation. */
	confirm?: {
		/** Null while another is open. */
		open(req: AppCall & { message: string }): Promise<string | null>;
		/** True once, for a yes to this very call, arguments included, that is still fresh. */
		take(id: string, call: AppCall): Promise<boolean>;
	};
	/** Ends the work when the app is closed. */
	signal?: AbortSignal;
}

/** Characters that draw nothing or turn the text around them, which could make a card read as something else. */
const UNSEEN = /[\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffc]|[\u{e0000}-\u{e0fff}]/gu;

/** The arguments as a card shows them: all of them, with anything unseen spelled out. */
export const shownArguments = (args: Record<string, unknown>): string =>
	JSON.stringify(args, null, 2).replace(UNSEEN, (c) => `\\u{${c.codePointAt(0)?.toString(16)}}`);

export async function appRequest(
	fnName: string,
	req: McpAppServerRequest,
	deps: AppRequestDeps
): Promise<AppRequestOutcome> {
	const refuse = (reason: McpAppRequestRefusal): AppRequestOutcome => ({ ok: false, reason });
	const found = await findApp(fnName, deps);
	if (!found) return refuse("unavailable");
	const { server } = found;

	if (req.method === "tools/call") {
		const tool = found.siblings.find((t) => t.tool === req.name);
		if (!tool || tool.app?.forApp === false) return refuse("not_offered");
		const policy = mcpToolPolicyFor(deps.policies, tool.fnName);
		if (policy === "block") return refuse("blocked");
		if (mustAsk({ asks: !isReadOnly(tool) }, policy)) {
			if (!deps.confirm) return refuse("needs_conversation");
			const call = { server: server.name, tool: tool.tool, args: req.arguments };
			if (!req.confirmId) {
				if (req.quiet) return refuse("busy");
				const shown = shownArguments(req.arguments);
				if (shown.length > MAX_ASKED_CHARS) return refuse("too_long");
				const title = `run ${tool.tool} on ${server.name}`;
				const warning = `This tool may change something${tool.annotations?.destructiveHint === true ? ", and the server marks it destructive" : ""}.`;
				const summary = `${warning} ${Object.keys(req.arguments).length ? `The app will send it:\n${shown}` : "The app will send it no inputs."}`;
				const deadlineAt = (deps.now ?? Date.now)() + CONFIRM_WINDOW_MS;
				const confirmId = await deps.confirm.open({ ...call, message: `${title}. ${summary}` });
				if (!confirmId) return refuse("busy");
				return { ok: true, response: { status: "confirm", confirmId, title, summary, deadlineAt } };
			}
			if (!(await deps.confirm.take(req.confirmId, call))) return refuse("not_allowed");
		}
	}

	const startedAt = Date.now();
	const about = { leg: "mcp-apps", server: server.name, method: req.method, ...(req.method === "tools/call" ? { tool: req.name } : {}) };
	const conn = await (deps.connect ?? connectServer)(server, REQUEST_TIMEOUT_MS).catch((e: unknown) => {
		logger.warn({ ...about, err: String(e) }, "[mcp-apps] could not reach an open app's server");
		return null;
	});
	if (!conn) return refuse("failed");
	try {
		if (deps.signal?.aborted) return refuse("failed");
		const timeoutMs = REQUEST_TIMEOUT_MS;
		let result: Record<string, unknown> | undefined;
		if (req.method === "tools/call") {
			let whole: McpAppResult | undefined;
			const outcome = await conn.call(req.name, req.arguments, {
				timeoutMs,
				onResult: (r) => (whole = r),
				...(deps.signal ? { signal: deps.signal } : {}),
			});
			// A tool that asks for more input has no result, and an app has no way to be asked for it.
			if (outcome.kind !== "input_required") result = whole;
		} else if (req.method === "resources/read") {
			result = { contents: await conn.readResource(req.uri, { timeoutMs }) };
		} else {
			result = { ...(await conn.listResources({ timeoutMs, ...(req.cursor ? { cursor: req.cursor } : {}) })) };
		}
		if (!result) return refuse("failed");
		const chars = JSON.stringify(result).length;
		logger.info({ ...about, chars, ms: Date.now() - startedAt }, "[mcp-apps] answered an open app");
		return chars > MAX_ANSWER_CHARS ? refuse("too_large") : { ok: true, response: { status: "done", result } };
	} catch (e) {
		logger.warn({ ...about, err: String(e) }, "[mcp-apps] an open app's request failed");
		return refuse("failed");
	} finally {
		await conn.close();
	}
}

/** `appRequest` for a request, with the person's own servers, choices and conversation. */
export async function appRequestFor(
	locals: App.Locals,
	fnName: string,
	req: McpAppServerRequest,
	opts: { conversationId?: ObjectId; signal?: AbortSignal; faultInjection?: FaultInjectionName | null }
): Promise<AppRequestOutcome> {
	if (!mcpAppsFor()) return { ok: false, reason: "unavailable" };
	const { conversationId, signal } = opts;
	return appRequest(fnName, req, {
		...(await appDepsFor(locals, opts.faultInjection)),
		...(signal ? { signal } : {}),
		...(conversationId
			? {
					confirm: {
						open: (call) => openAppCallCard(conversationId, call),
						take: (id, call) => takeAppYes(id, conversationId, APP_CALL, call),
					},
				}
			: {}),
	});
}
