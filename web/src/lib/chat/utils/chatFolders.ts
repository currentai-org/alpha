/**
 * Chat folder names and the folder tree, shared by the server and the browser so both read a typed
 * name, and lay the tree out, the same way.
 */

/** Longest folder name kept. */
export const FOLDER_NAME_MAX = 100;
/**
 * Deepest a folder may sit: a top-level folder is depth 1. The side rail indents each level, so past
 * a handful the names have no room left in a narrow rail, and the Move to folder menu lists every
 * folder at its depth. Open WebUI sets no limit; an import deeper than this is kept, only new nesting
 * is refused.
 */
export const FOLDER_DEPTH_MAX = 6;

export interface ChatFolder {
	id: string;
	/** The folder this one sits in, or null at the top. */
	parentId: string | null;
	name: string;
}

/** The name as typed, trimmed; null when it is empty or longer than {@link FOLDER_NAME_MAX}. */
export function cleanFolderName(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const name = raw.trim();
	return name && name.length <= FOLDER_NAME_MAX ? name : null;
}

/**
 * The folders in tree order (each followed by the folders under it, siblings in the order given) with
 * their depth, 1 at the top. A folder whose parent is missing from the list is placed at the top
 * rather than lost.
 */
export function folderTree(folders: readonly ChatFolder[]): { folder: ChatFolder; depth: number }[] {
	const ids = new Set(folders.map((f) => f.id));
	const children = new Map<string | null, ChatFolder[]>();
	for (const f of folders) {
		const parent = f.parentId && ids.has(f.parentId) ? f.parentId : null;
		children.set(parent, [...(children.get(parent) ?? []), f]);
	}
	const out: { folder: ChatFolder; depth: number }[] = [];
	const seen = new Set<string>();
	const walk = (parent: string | null, depth: number) => {
		for (const f of children.get(parent) ?? []) {
			if (seen.has(f.id)) continue;
			seen.add(f.id);
			out.push({ folder: f, depth });
			walk(f.id, depth + 1);
		}
	};
	walk(null, 1);
	return out;
}
