// The MCP Apps sandbox proxy page, served on MCP_APPS_SANDBOX_ORIGIN's host and nowhere else
// (server/mcp/apps/sandboxPage.ts). hooks/handle.ts answers it before any session is read.
import { error, type RequestHandler } from "@sveltejs/kit";
import { appOrigin, mcpAppsSandboxOrigin } from "$lib/chat/server/mcp/apps/config";
import { sandboxPage } from "$lib/chat/server/mcp/apps/sandboxPage";

export const GET: RequestHandler = ({ request }) =>
	sandboxPage(request, { sandbox: mcpAppsSandboxOrigin(), app: appOrigin() }) ?? error(404, "Not found");
