// Which plugins' apps this person has as pills, and opening one.
//
// A pill's click is held to the rules a model's call is (serversKit.ts), here on the server where the page
// cannot skip them: only servers this person's turns can reach, never a tool they turned off, and a yes on the
// confirmation card first for a tool that may change something.
import type { ObjectId } from "bson";
import { logger } from "$lib/chat/server/logger";
import { defaultModel } from "$lib/chat/server/models";
import { servingFor } from "$lib/chat/server/serving";
import { GOOGLE_SERVER_NAME, googleServerFor } from "$lib/chat/server/connectors/google";
import type { FaultInjectionName } from "$lib/chat/server/textGeneration/faultInjection";
import type { McpAppOpenResponse, McpAppPillInfo } from "$lib/chat/mcpApps/payload";
import { METER_SERVER_NAME, mustAsk, pillAction, pillChosen, type McpAppResult } from "$lib/chat/mcpApps/pillRules";
import { mcpToolPolicyFor, type McpToolPolicy } from "$lib/chat/mcpToolPolicy";
import { CONFIRM_WINDOW_MS, dbConfirmStore, takeAppOpenYes } from "../confirm";
import { configuredServerOpenTo, mcpServersEnabled, type McpServerConfig } from "../servers";
import { connectServer, isReadOnly, listServerTools, type Connect, type ServerTool } from "../serverTools";
import { readMcpToolPolicies, serversForRequest } from "../turnKit";
import { userMcpServersFor } from "../userServers";
import { fieldsFor, readMcpAppChoices, type McpAppChoices } from "./choices";
import { mcpAppsFor } from "./config";
import { cleanCsp } from "./csp";
import { inlineIcon } from "./icon";
import { sessionMeterServer } from "./meterServer";
import { sandboxUrl } from "./sandboxPage";

const APP_MIME = "text/html;profile=mcp-app";
const OPEN_TIMEOUT_MS = 20_000;
/** The largest app page passed on. A bundled app is well under this; a larger one is refused, not cut. */
const MAX_HTML_CHARS = 5_000_000;

/** Every server whose app may have a pill for this person: Alpha's own, then the ones their turns reach. The
 *  code sandbox is left out, since a click must not start a machine. */
export async function appServersFor(
	locals: App.Locals,
	faultInjection: FaultInjectionName | null | undefined
): Promise<McpServerConfig[]> {
	const [general, google] = await Promise.all([
		mcpServersEnabled()
			? userMcpServersFor(locals, faultInjection).then((own) => serversForRequest(faultInjection, own))
			: [],
		googleServerFor(locals, {}, faultInjection),
	]);
	const reachable = general.filter((s) => s.operator !== true || configuredServerOpenTo(s, locals));
	const plugins = [...reachable.filter((s) => !google || s.name !== GOOGLE_SERVER_NAME), ...(google ? [google] : [])];
	// Alpha's own name is reserved: a plugin using it would take over its pill and its grant.
	return [
		sessionMeterServer({ namesSwitzerland: servingFor(defaultModel, defaultModel?.id).namesSwitzerland }),
		...plugins.filter((s) => s.name !== METER_SERVER_NAME),
	];
}

const isBuiltIn = (server: string): boolean => server === METER_SERVER_NAME;

type Policies = Readonly<Record<string, McpToolPolicy>>;

/** The tools the person has as pills: those with a UI, that they chose and have not turned off. */
export function pillsFrom(tools: readonly ServerTool[], choices: McpAppChoices, policies: Policies): McpAppPillInfo[] {
	return tools.flatMap((t) => {
		const builtIn = isBuiltIn(t.server);
		// Alpha's own app has no tool choice in Settings, only its pill.
		const policy = builtIn ? "ask" : mcpToolPolicyFor(policies, t.fnName);
		if (!t.app?.resourceUri || policy === "block" || !pillChosen(choices.pills, t.fnName, builtIn)) return [];
		return [
			{
				fnName: t.fnName,
				server: t.server,
				tool: t.tool,
				title: t.app.title,
				plugin: builtIn ? t.app.title : (t.app.plugin ?? t.server),
				needsInput: t.app.needsInput,
				asks: !isReadOnly(t),
				policy,
				builtIn,
			},
		];
	});
}

export async function listPills(
	locals: App.Locals,
	faultInjection?: FaultInjectionName | null
): Promise<McpAppPillInfo[]> {
	const [servers, choices, policies] = await Promise.all([
		appServersFor(locals, faultInjection),
		readMcpAppChoices(locals),
		readMcpToolPolicies(locals),
	]);
	const tools = await listServerTools(servers);
	return Promise.all(
		pillsFrom(tools, choices, policies).map(async (pill) => {
			const server = servers.find((s) => s.name === pill.server);
			const icon = server && (await inlineIcon(server, tools.find((t) => t.fnName === pill.fnName)?.app?.icon));
			return icon ? { ...pill, icon } : pill;
		})
	);
}

/** Why an app did not open. The route turns each into a status; the page has words for each. */
export type OpenRefusal = "unavailable" | "needs_conversation" | "not_allowed" | "failed";
export type OpenOutcome = { ok: true; response: McpAppOpenResponse } | { ok: false; reason: OpenRefusal };

export interface OpenDeps {
	servers: McpServerConfig[];
	choices: McpAppChoices;
	policies: Policies;
	sandboxOrigin: string;
	connect?: Connect;
	/** The confirmation card's row, in the person's own conversation. Absent with no conversation. */
	confirm?: {
		open(req: { server: string; tool: string; args: Record<string, unknown>; message: string }): Promise<string>;
		/** True once, for a yes to this very call that is still fresh. */
		take(id: string, call: { server: string; tool: string }): Promise<boolean>;
	};
	now?: () => number;
}

/** Opens the app behind one pill, or asks first. `confirmId` is the card the person has just said yes to. */
export async function openPill(
	req: { fnName: string; confirmId?: string },
	deps: OpenDeps
): Promise<OpenOutcome> {
	const connect = deps.connect ?? connectServer;
	const tools = await listServerTools(deps.servers, { connect });
	const pill = pillsFrom(tools, deps.choices, deps.policies).find((p) => p.fnName === req.fnName);
	const tool = tools.find((t) => t.fnName === req.fnName);
	const server = deps.servers.find((s) => s.name === tool?.server);
	if (!pill || !server || !tool?.app?.resourceUri) return { ok: false, reason: "unavailable" };

	// The page holds the result a tool with inputs opens on, so here it only needs the app itself.
	const action = pillAction(pill, {
		chosen: true,
		policy: pill.policy,
		hasResult: true,
		hasConversation: deps.confirm !== undefined,
	});
	if (action === null) return { ok: false, reason: "needs_conversation" };
	if (action === "call" && mustAsk(pill, pill.policy)) {
		// pillAction gives no "call" to a tool that asks without a conversation to ask in.
		const confirm = deps.confirm as NonNullable<OpenDeps["confirm"]>;
		if (!req.confirmId) {
			const title = `run ${tool.tool} on ${server.name}`;
			const summary = `This tool may change something${tool.annotations?.destructiveHint === true ? ", and the server marks it destructive" : ""}. It will be called with no inputs.`;
			const deadlineAt = (deps.now ?? Date.now)() + CONFIRM_WINDOW_MS;
			const confirmId = await confirm.open({ server: server.name, tool: tool.tool, args: {}, message: `${title}. ${summary}` });
			return { ok: true, response: { status: "confirm", confirmId, title, summary, deadlineAt } };
		}
		if (!(await confirm.take(req.confirmId, { server: server.name, tool: tool.tool }))) {
			return { ok: false, reason: "not_allowed" };
		}
	}

	const startedAt = Date.now();
	const conn = await connect(server, OPEN_TIMEOUT_MS).catch((e: unknown) => {
		logger.warn({ leg: "mcp-apps", server: server.name, err: String(e) }, "[mcp-apps] could not reach an app's server");
		return null;
	});
	if (!conn) return { ok: false, reason: "failed" };
	try {
		// The page first: a tool that changes something must not run for an app that cannot be shown.
		const page = (await conn.readResource(tool.app.resourceUri, { timeoutMs: OPEN_TIMEOUT_MS })).find(
			(c) => c.uri === tool.app?.resourceUri
		);
		const html = page?.text ?? (page?.blob ? Buffer.from(page.blob, "base64").toString("utf8") : undefined);
		if (!html || page?.mimeType !== APP_MIME || html.length > MAX_HTML_CHARS) {
			logger.warn(
				{ leg: "mcp-apps", server: server.name, tool: tool.tool, mimeType: page?.mimeType, chars: html?.length },
				"[mcp-apps] an app's resource is missing, too large or not an MCP App page"
			);
			return { ok: false, reason: "failed" };
		}
		let result: McpAppResult | undefined;
		if (action === "call") {
			const outcome = await conn.call(tool.tool, {}, { timeoutMs: OPEN_TIMEOUT_MS, onResult: (r) => (result = r) });
			// A tool that asks for more input has no result, and a pill has nowhere to ask for it.
			if (outcome.kind === "input_required" || !result) return { ok: false, reason: "failed" };
		}
		const csp = cleanCsp((page._meta?.ui as { csp?: unknown } | undefined)?.csp);
		logger.info(
			{ leg: "mcp-apps", server: server.name, tool: tool.tool, action, ms: Date.now() - startedAt },
			"[mcp-apps] opened an app"
		);
		return {
			ok: true,
			response: {
				status: "open",
				html,
				csp,
				sandboxUrl: sandboxUrl(deps.sandboxOrigin, csp),
				toolName: tool.tool,
				...(result ? { call: { arguments: {}, result } } : {}),
				fields: fieldsFor(tool.app, server, isBuiltIn(server.name), deps.choices.grants),
			},
		};
	} catch (e) {
		logger.warn({ leg: "mcp-apps", server: server.name, tool: tool.tool, err: String(e) }, "[mcp-apps] an app did not open");
		return { ok: false, reason: "failed" };
	} finally {
		await conn.close();
	}
}

/** `openPill` for a request, with the person's own servers, choices and conversation. */
export async function openPillFor(
	locals: App.Locals,
	req: { fnName: string; confirmId?: string; conversationId?: ObjectId },
	faultInjection?: FaultInjectionName | null
): Promise<OpenOutcome> {
	const apps = mcpAppsFor();
	if (!apps) return { ok: false, reason: "unavailable" };
	const [servers, choices, policies] = await Promise.all([
		appServersFor(locals, faultInjection),
		readMcpAppChoices(locals),
		readMcpToolPolicies(locals),
	]);
	const conversationId = req.conversationId;
	return openPill(req, {
		servers,
		choices,
		policies,
		sandboxOrigin: apps.sandboxOrigin,
		...(conversationId
			? {
					confirm: {
						open: dbConfirmStore(conversationId, "open-app").open,
						take: (id, call) => takeAppOpenYes(id, conversationId, call),
					},
				}
			: {}),
	});
}
