import { error, type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "$lib/chat/server/api/utils/superjsonResponse";
import { requireAuth } from "$lib/chat/server/api/utils/requireAuth";
import { workspaceScopeFor } from "$lib/chat/server/currentWorkspace";
import {
	deleteFolder,
	folderSpace,
	FolderError,
	moveFolder,
	renameFolder,
	SIGN_IN_FOR_FOLDERS,
	type ConversationFolder,
} from "$lib/chat/server/db/conversationFolders";

/** The caller's account id; a guest is refused, having no folders to change. */
function ownerOf(locals: App.Locals): string {
	requireAuth(locals);
	if (!locals.user?._id) error(403, SIGN_IN_FOR_FOLDERS);
	return locals.user._id.toString();
}

/** Runs a folder store call, turning its refusal into the matching HTTP error. */
async function answering<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof FolderError) error(e.status, e.message);
		throw e;
	}
}

/**
 * PATCH /chat/api/v2/folders/:id `{ name?, parentId? }`: renames one of the caller's folders in the
 * workspace the sidebar shows, moves it (with everything under it) inside another of theirs there, or to
 * the top with `parentId: null`.
 */
export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	const userId = ownerOf(locals);
	const id = params.id ?? "";
	const body = await request.json().catch(() => null);
	const name = body?.name as unknown;
	const parentId = body?.parentId as unknown;
	if (name === undefined && parentId === undefined) error(400, "Nothing to change: send name or parentId");
	if (parentId !== undefined && parentId !== null && typeof parentId !== "string") {
		error(400, "parentId must be a folder id or null");
	}
	const space = folderSpace(await workspaceScopeFor(locals, request?.headers));
	let folder: ConversationFolder | undefined;
	if (parentId !== undefined) {
		folder = await answering(() => moveFolder(userId, space, id, parentId as string | null));
	}
	if (name !== undefined) folder = await answering(() => renameFolder(userId, space, id, name));
	return superjsonResponse({ folder });
};

/**
 * DELETE /chat/api/v2/folders/:id: deletes one of the caller's folders in the workspace the sidebar
 * shows, and every folder under it. No chat is deleted; the chats in any of them go back to the plain list.
 */
export const DELETE: RequestHandler = async ({ locals, params, request }) => {
	const userId = ownerOf(locals);
	const space = folderSpace(await workspaceScopeFor(locals, request?.headers));
	const removed = await answering(() => deleteFolder(userId, space, params.id ?? ""));
	return superjsonResponse({ success: true, ...removed });
};
