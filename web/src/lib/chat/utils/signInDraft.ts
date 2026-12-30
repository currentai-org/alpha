/**
 * What a person had typed when they left a chat for the sign-in page, put back when they return.
 *
 * The composer's text lives in its component, and going to sign-in removes that component, so a guest
 * who typed a question and then chose Attach files or Log in used to come back to an empty box. The
 * text waits here meanwhile, with any long paste the composer had turned into a "Pasted Content" chip.
 * A real file is not kept: a guest can't attach one.
 *
 * Kept in sessionStorage, so it belongs to this tab and survives the full page loads of a sign-in. It
 * goes back once, only to the page it came from, and is dropped after SIGN_IN_DRAFT_MAX_MS or when
 * someone signs out (authClient.ts), so on a shared computer it does not wait for the next person.
 * Every access is guarded: storage can throw in a private window or when full, and then the draft is
 * lost as it was before.
 */
import { CLIPBOARD_MIME } from "$lib/chat/constants/mime";

/** How long a draft waits for its writer to come back from sign-in. */
export const SIGN_IN_DRAFT_MAX_MS = 30 * 60_000;

const KEY = "signInDraft";

interface SignInDraft {
	path: string;
	text: string;
	/** The texts of the draft's "Pasted Content" chips. */
	pasted: string[];
	at: number;
}

const samePage = (path: string) => path.replace(/\/+$/, "") || "/";

function read(): SignInDraft | undefined {
	try {
		return (JSON.parse(sessionStorage.getItem(KEY) ?? "null") as SignInDraft | null) ?? undefined;
	} catch {
		return undefined;
	}
}

function write(draft: SignInDraft) {
	try {
		sessionStorage.setItem(KEY, JSON.stringify(draft));
	} catch {
		/* storage unavailable or full: whatever was stored before stays */
	}
}

export function clearSignInDraft() {
	try {
		sessionStorage.removeItem(KEY);
	} catch {
		/* nothing to clear */
	}
}

/**
 * Keeps the draft of the page at `path`. The text is stored before this returns, so a caller about to
 * leave the page need not wait; the pasted chips are files, whose text can only be read a moment later.
 */
export async function keepSignInDraft(
	path: string,
	text: string,
	files: readonly File[],
	now = Date.now()
): Promise<void> {
	clearSignInDraft();
	const chips = files.filter((file) => file.type === CLIPBOARD_MIME);
	if (!text.trim() && chips.length === 0) return;
	const draft: SignInDraft = { path: samePage(path), text, pasted: [], at: now };
	write(draft);
	if (chips.length === 0) return;
	const pasted = await Promise.all(chips.map((file) => file.text())).catch(() => []);
	// Restored, cleared or replaced while the chips were read: that outcome stands.
	if (read()?.at === now) write({ ...draft, pasted });
}

/** The draft kept for the page at `path`, once: it is gone from storage when this returns it. */
export function takeSignInDraft(
	path: string,
	now = Date.now()
): { text: string; files: File[] } | undefined {
	const draft = read();
	if (!draft) return undefined;
	if (now - draft.at > SIGN_IN_DRAFT_MAX_MS) {
		clearSignInDraft();
		return undefined;
	}
	if (draft.path !== samePage(path)) return undefined;
	clearSignInDraft();
	return {
		text: draft.text,
		files: draft.pasted.map((text) => new File([text], "Pasted Content", { type: CLIPBOARD_MIME })),
	};
}
