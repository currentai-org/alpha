// Which plugins' apps this person has as pills, and opening one.
//
// A pill's click is held to the rules a model's call is (serversKit.ts), here on the server where the page
// cannot skip them: only servers this person's turns can reach, never a tool they turned off, and a yes on the
// confirmation card first for a tool that may change something.
import type { ObjectId } from "bson";
import { logger } from "$lib/chat/server/logger";
import { GOOGLE_SERVER_NAME, googleServerFor } from "$lib/chat/server/connectors/google";
import type { FaultInjectionName } from "$lib/chat/server/textGeneration/faultInjection";
import type { McpAppOpenResponse, McpAppPillInfo } from "$lib/chat/mcpApps/payload";
import { mustAsk, pillAction, pillShown, type McpAppResult } from "$lib/chat/mcpApps/pillRules";
import { mcpToolPolicyFor, type McpToolPolicy } from "$lib/chat/mcpToolPolicy";
import { CONFIRM_WINDOW_MS, dbConfirmStore, takeAppOpenYes } from "../confirm";
import { configuredServerOpenTo, mcpServersEnabled, type McpServerConfig } from "../servers";
import { connectServer, isReadOnly, listServerTools, type Connect, type ServerTool } from "../serverTools";
import { readMcpToolPolicies, serversForRequest } from "../turnKit";
import { userMcpServersFor } from "../userServers";
import { fieldsFor, readMcpAppChoices, type McpAppChoices } from "./choices";
import { mcpAppsFor } from "./config";
import { cleanCsp } from "./csp";
import { HOUSE_SERVER_NAMES, houseServers } from "./house";
import { inlineIcon } from "./icon";
import { sandboxUrl } from "./sandboxPage";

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
	return [...houseServers(), ...plugins.filter((s) => !HOUSE_SERVER_NAMES.includes(s.name))];
}

type Policies = Readonly<Record<string, McpToolPolicy>>;

/** Every app a person may open: each tool that declares a UI, but not one its server keeps for the app itself
 *  (`visibility: ["app"]`), which is no use on its own. Whose server it is changes nothing but the extras. */
export function appsFrom(
	tools: readonly ServerTool[],
	servers: readonly McpServerConfig[],
	policies: Policies
): McpAppPillInfo[] {
	return tools.flatMap((t) => {
		if (!t.app?.resourceUri || !t.app.forPerson) return [];
		const house = servers.find((s) => s.name === t.server)?.house;
		return [
			{
				fnName: t.fnName,
				server: t.server,
				tool: t.tool,
				title: t.app.title,
				plugin: t.app.plugin ?? t.server,
				needsInput: !t.app.coldArguments,
				takesInput: t.app.takesInput,
				asks: !isReadOnly(t),
				policy: mcpToolPolicyFor(policies, t.fnName),
				...(house ? { house } : {}),
			},
		];
	});
}

/** The apps the person has as pills: all of them but those they hid and the tools they turned off. */
export const pillsFrom = (apps: readonly McpAppPillInfo[], choices: McpAppChoices): McpAppPillInfo[] =>
	apps.filter((a) => a.policy !== "block" && pillShown(choices.pills, a.fnName));

/** The apps on `servers`, with their icons. Asks each server what tools it has, and calls none of them. */
export async function listApps(servers: McpServerConfig[], policies: Policies): Promise<McpAppPillInfo[]> {
	const tools = await listServerTools(servers);
	return Promise.all(
		appsFrom(tools, servers, policies).map(async (app) => {
			const server = servers.find((s) => s.name === app.server);
			const icon = server && (await inlineIcon(server, tools.find((t) => t.fnName === app.fnName)?.app?.icon));
			return icon ? { ...app, icon } : app;
		})
	);
}

const pillsOn = async (locals: App.Locals, servers: McpServerConfig[] | Promise<McpServerConfig[]>) => {
	const [from, choices, policies] = await Promise.all([servers, readMcpAppChoices(locals), readMcpToolPolicies(locals)]);
	return pillsFrom(await listApps(from, policies), choices);
};

export const listPills = (locals: App.Locals, faultInjection?: FaultInjectionName | null): Promise<McpAppPillInfo[]> =>
	pillsOn(locals, appServersFor(locals, faultInjection));

/** The pills whose servers are in this process, so a page can have them from its first paint. */
export const listHousePills = (locals: App.Locals): Promise<McpAppPillInfo[]> => pillsOn(locals, houseServers());

/** The spec's one type for an app's page, however its parameter is spaced or cased. */
export function isAppPage(mimeType: string | undefined): boolean {
	const [type, ...parameters] = (mimeType ?? "").toLowerCase().replace(/[\s"]/g, "").split(";");
	return type === "text/html" && parameters.includes("profile=mcp-app");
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

export interface OpenRequest {
	fnName: string;
	/** The card the person has just said yes to. */
	confirmId?: string;
	/** The page holds a result of this tool's to open on, so the tool need not run. */
	held?: boolean;
}

/** Opens the app behind one pill, or asks first. */
export async function openPill(
	req: OpenRequest,
	deps: OpenDeps
): Promise<OpenOutcome> {
	const connect = deps.connect ?? connectServer;
	const tools = await listServerTools(deps.servers, { connect });
	const pill = pillsFrom(appsFrom(tools, deps.servers, deps.policies), deps.choices).find((p) => p.fnName === req.fnName);
	const tool = tools.find((t) => t.fnName === req.fnName);
	const server = deps.servers.find((s) => s.name === tool?.server);
	if (!pill || !server || !tool?.app?.resourceUri) return { ok: false, reason: "unavailable" };

	const args = tool.app.coldArguments;
	if (!args && !req.held) return { ok: false, reason: "unavailable" };
	const action = pillAction(pill, {
		policy: pill.policy,
		hasResult: req.held === true,
		hasConversation: deps.confirm !== undefined,
	});
	if (action === null) return { ok: false, reason: "needs_conversation" };
	if (action === "call" && mustAsk(pill, pill.policy)) {
		// pillAction gives no "call" to a tool that asks without a conversation to ask in.
		const confirm = deps.confirm as NonNullable<OpenDeps["confirm"]>;
		if (!req.confirmId) {
			const title = `run ${tool.tool} on ${server.name}`;
			const summary = `This tool may change something${tool.annotations?.destructiveHint === true ? ", and the server marks it destructive" : ""}. ${Object.keys(args ?? {}).length ? `It will be called with its own default inputs: ${JSON.stringify(args).slice(0, 300)}` : "It will be called with no inputs."}`;
			const deadlineAt = (deps.now ?? Date.now)() + CONFIRM_WINDOW_MS;
			const confirmId = await confirm.open({ server: server.name, tool: tool.tool, args: args ?? {}, message: `${title}. ${summary}` });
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
		const uri = tool.app.resourceUri;
		const pages = (await conn.readResource(uri, { timeoutMs: OPEN_TIMEOUT_MS })).filter((c) => isAppPage(c.mimeType));
		// A server may answer with the address spelled its own way.
		const page = pages.find((c) => c.uri === uri) ?? pages[0];
		const html = page?.text ?? (page?.blob ? Buffer.from(page.blob, "base64").toString("utf8") : undefined);
		if (!page || !html || html.length > MAX_HTML_CHARS) {
			logger.warn(
				{ leg: "mcp-apps", server: server.name, tool: tool.tool, appPage: page !== undefined, chars: html?.length },
				"[mcp-apps] an app's resource is missing, too large or not an MCP App page"
			);
			return { ok: false, reason: "failed" };
		}
		// The spec has the domains an app needs on its page, or else on the page's entry in the resource list.
		const about =
			page._meta?.ui ?? (await conn.listedResourceMeta(uri, { timeoutMs: OPEN_TIMEOUT_MS }).catch(() => undefined))?.ui;
		let result: McpAppResult | undefined;
		if (action === "call") {
			const outcome = await conn.call(tool.tool, args ?? {}, { timeoutMs: OPEN_TIMEOUT_MS, onResult: (r) => (result = r) });
			// A tool that asks for more input has no result, and a pill has nowhere to ask for it.
			if (outcome.kind === "input_required" || !result) return { ok: false, reason: "failed" };
		}
		const csp = cleanCsp((about as { csp?: unknown } | undefined)?.csp);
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
				...(result ? { call: { arguments: args ?? {}, result } } : {}),
				fields: fieldsFor(tool.app, server, deps.choices.grants),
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
	req: OpenRequest & { conversationId?: ObjectId },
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
