import { error, type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "$lib/chat/server/api/utils/superjsonResponse";
import { requireAuth } from "$lib/chat/server/api/utils/requireAuth";
import { workspaceScopeFor } from "$lib/chat/server/currentWorkspace";
import {
	canAddFolderIn,
	createFolder,
	folderSpace,
	FolderError,
	listFolders,
	SIGN_IN_FOR_FOLDERS,
} from "$lib/chat/server/db/conversationFolders";

/**
 * GET /chat/api/v2/folders: the caller's folders in the workspace the sidebar shows, a flat list by
 * name with each one's parent, for the sidebar's folder tree and the chat menu's Move to folder. A guest has no folders, so gets an empty
 * list rather than an error the sidebar would have to handle. Superjson, like every route the
 * APIClient reads through handleResponse.
 */
export const GET: RequestHandler = async ({ locals, request }) => {
	requireAuth(locals);
	const folders = locals.user?._id
		? await listFolders(locals.user._id.toString(), folderSpace(await workspaceScopeFor(locals, request?.headers)))
		: [];
	return superjsonResponse({ folders }, { headers: { "Cache-Control": "private, no-store" } });
};

/** POST /chat/api/v2/folders `{ name, parentId? }`: a new folder in the current workspace, at the top or
 *  inside one of the caller's there. A workspace the person only looks back at takes no new folder. */
export const POST: RequestHandler = async ({ locals, request }) => {
	requireAuth(locals);
	if (!locals.user?._id) error(403, SIGN_IN_FOR_FOLDERS);
	const body = await request.json().catch(() => null);
	const parentId = body?.parentId ?? null;
	if (parentId !== null && typeof parentId !== "string") error(400, "parentId must be a folder id or null");
	const scope = await workspaceScopeFor(locals, request?.headers);
	if (!canAddFolderIn(scope)) error(400, "A former workspace takes no new folders");
	try {
		const folder = await createFolder(locals.user._id.toString(), folderSpace(scope), body?.name, parentId);
		return superjsonResponse({ folder }, { status: 201 });
	} catch (e) {
		if (e instanceof FolderError) error(e.status, e.message);
		throw e;
	}
};
