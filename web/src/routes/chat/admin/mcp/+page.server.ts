// /admin → MCP servers: the deployment's own MCP servers, offered on every signed-in person's turn and, where
// marked, on guests' too. MCP_SERVERS seeds the list on a fresh database; after that this page edits it, and a
// change reaches the next turn with no restart (operatorServerList.ts). Reading it needs `config: read`;
// changing it needs `config: write`, which only the admin role holds (adminRoles.ts).
import { fail, redirect } from "@sveltejs/kit";
import { config } from "$lib/chat/server/config";
import { adminActor, isAdminPermitted, requireAdminPermission } from "$lib/chat/server/adminAuth";
import { logAdminActionSafe } from "$lib/chat/server/db/adminAudit";
import { base } from "$lib/chat/paths";
import {
	addOperatorServer,
	OperatorListConflictError,
	readOperatorServerList,
	removeOperatorServer,
} from "$lib/chat/server/mcp/operatorServerList";
import { checkOperatorServer } from "$lib/chat/server/mcp/operatorServerCheck";
import { DATASETTE_SERVER_NAME } from "$lib/chat/server/mcp/servers";
import type { Actions, PageServerLoad } from "./$types";

const datasetteFromEnv = () => Boolean((Reflect.get(config, "DATASETTE_MCP_URL") as string | undefined)?.trim());

export const load: PageServerLoad = async ({ locals, cookies }) => {
	if (!(await isAdminPermitted({ cookies, locals }, { config: "read" }))) redirect(303, `${base}/admin`);
	const list = await readOperatorServerList();
	return {
		servers: list.servers.map((s) => ({
			name: String(s?.name ?? ""),
			url: String(s?.url ?? ""),
			guests: s?.guests === true,
			// Names only: a header's value lives in the env var the entry names.
			headers: s?.headers && typeof s.headers === "object" ? Object.keys(s.headers) : [],
			pinned: Boolean(s?.pins && typeof s.pins === "object" && Object.keys(s.pins).length),
		})),
		editedBy: list.editedBy,
		editedAt: list.editedAt,
		datasetteFromEnv: datasetteFromEnv(),
		canEdit: await isAdminPermitted({ cookies, locals }, { config: "write" }),
	};
};

export const actions: Actions = {
	add: async ({ request, locals, cookies, getClientAddress }) => {
		await requireAdminPermission({ cookies, locals }, { config: "write" });
		const form = await request.formData();
		const list = await readOperatorServerList();
		const taken = [
			...list.servers.map((s) => String(s?.name ?? "")),
			...(datasetteFromEnv() ? [DATASETTE_SERVER_NAME] : []),
		];
		const checked = await checkOperatorServer(
			{ name: form.get("name"), url: form.get("url"), guests: form.get("guests") },
			taken
		);
		if (!checked.ok) return fail(400, { error: checked.error, name: String(form.get("name") ?? ""), url: String(form.get("url") ?? "") });
		const actor = await adminActor(cookies, locals);
		try {
			await addOperatorServer(checked.entry, actor, String(form.get("editedAt") ?? ""));
		} catch (e) {
			if (e instanceof OperatorListConflictError) return fail(409, { error: e.message });
			throw e;
		}
		logAdminActionSafe({
			actor,
			action: "mcp.add",
			target: checked.entry.name,
			summary: checked.entry.guests ? "added, offered to guests" : "added, signed-in people only",
			ip: getClientAddress(),
		});
		return { added: checked.entry.name };
	},
	remove: async ({ request, locals, cookies, getClientAddress }) => {
		await requireAdminPermission({ cookies, locals }, { config: "write" });
		const form = await request.formData();
		const name = String(form.get("name") ?? "");
		const actor = await adminActor(cookies, locals);
		let removed;
		try {
			removed = await removeOperatorServer(name, actor, String(form.get("editedAt") ?? ""));
		} catch (e) {
			if (e instanceof OperatorListConflictError) return fail(409, { error: e.message });
			throw e;
		}
		if (!removed) return fail(404, { error: `There is no server named ${name}.` });
		logAdminActionSafe({ actor, action: "mcp.remove", target: name, summary: "removed", ip: getClientAddress() });
		return { removed: name };
	},
};
