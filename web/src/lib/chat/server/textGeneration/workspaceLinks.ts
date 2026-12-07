// An answer names the files its sandbox calls wrote by their workspace path ("[note.pdf](sandbox/note.pdf)").
// That path is not a URL the browser can open, and the model sometimes names a file no call wrote at all.
// Before the final answer is stored, each such link is pointed at the file saved with the conversation
// (the agent-artifact route the file chip uses), or, when no file of that name was handed back this turn,
// unlinked and marked as not made, in the language the person wrote in, so the answer never offers a
// download that does not exist or says it made a file it did not. The link is the root form
// `/conversation/<id>/agent-artifact/...`, which marked.ts treats as the conversation's own file (a
// `/chat/...` form 308s to it).
//
// The correction runs as a stage on the composed FinalAnswer, after the output screen and the honesty
// stream (workspaceLinksStage). Those stages rebuild the FinalAnswer from the tokens that streamed and
// append only what ran past the streamed length, so a correction made inside generation is discarded and
// a longer corrected link comes back as its tail spliced onto the uncorrected one.
import type { DeclineLanguage } from "$lib/chat/server/declineCopy";
import { type MessageUpdate, MessageUpdateType } from "$lib/chat/types/MessageUpdate";

/** What follows an unlinked file's name, in each language a decline is translated into (declineCopy.ts),
 *  so a sentence that offered the file now says it was not made. A whole clause, so the words agree with
 *  "file" whatever the model called it. @internal exported for its unit tests */
export const NOT_MADE: Record<DeclineLanguage, string> = {
	en: "(this file was not created)",
	es: "(este archivo no se creó)",
	fr: "(ce fichier n'a pas été créé)",
	pt: "(este arquivo não foi criado)",
	de: "(diese Datei wurde nicht erstellt)",
	it: "(questo file non è stato creato)",
	ca: "(aquest fitxer no s'ha creat)",
	ta: "(இந்தக் கோப்பு உருவாக்கப்படவில்லை)",
};

/** What follows a link that opens a copy an earlier message saved, not one this answer wrote, so an answer
 *  that says it updated a file it failed to write never passes the old copy off as the new one. Accurate for
 *  "send me the link again" too. @internal exported for its unit tests */
export const EARLIER_COPY: Record<DeclineLanguage, string> = {
	en: "(the copy saved earlier in this conversation)",
	es: "(la copia guardada antes en esta conversación)",
	fr: "(la copie enregistrée plus tôt dans cette conversation)",
	pt: "(a cópia guardada antes nesta conversa)",
	de: "(die Kopie, die früher in diesem Gespräch gespeichert wurde)",
	it: "(la copia salvata prima in questa conversazione)",
	ca: "(la còpia desada abans en aquesta conversa)",
	ta: "(இந்த உரையாடலில் முன்பு சேமிக்கப்பட்ட நகல்)",
};

/** A file an agent turn's calls wrote and the turn saved with the conversation. */
export type TurnFile = { sha: string; agentPath: string };

// `[label](target)` or `![label](target)`, target without spaces or a title. Code spans are not excluded:
// a workspace path inside backticks is not a markdown link and does not match.
const LINK = /(!?)\[([^\]\n]*)\]\(([^)\s]+)\)/g;

/** A relative path with a file extension, bare or behind a `sandbox:` scheme: what a model writes for a
 *  workspace file. Other URLs, absolute paths and anchors are left alone. */
function workspacePath(target: string): string | undefined {
	// `sandbox:x`, `sandbox:/x` and `sandbox://x` name a workspace file too; models write all three.
	const bare = target.replace(/^sandbox:\/*/i, "");
	if (/^[a-z][a-z0-9+.-]*:/i.test(bare) || bare.startsWith("/") || bare.startsWith("#")) return undefined;
	const path = bare.replace(/^\.\//, "");
	return /\.[A-Za-z0-9]{1,8}$/.test(path) ? path : undefined;
}

const basename = (p: string) => p.split("/").pop() ?? p;

/** The file a workspace link means: the same path, else the only file with that name; "ambiguous" when two
 *  paths share that name. `files` is newest first, so a path saved twice means its newest copy. */
function fileFor(path: string, files: readonly TurnFile[]): TurnFile | "ambiguous" | undefined {
	const exact = files.find((f) => f.agentPath === path);
	if (exact) return exact;
	const named = new Map<string, TurnFile>();
	for (const f of files) if (basename(f.agentPath) === basename(path) && !named.has(f.agentPath)) named.set(f.agentPath, f);
	if (named.size > 1) return "ambiguous";
	return named.size === 1 ? [...named.values()][0] : undefined;
}

/** The agent files a message holds, as the turn files a link can open, newest first. */
export function savedTurnFiles(files: readonly { value?: string; agentPath?: string }[] | undefined): TurnFile[] {
	return (files ?? []).flatMap((f) => (f.agentPath && f.value ? [{ sha: f.value, agentPath: f.agentPath }] : [])).reverse();
}

export function artifactHref(conversationId: string, file: TurnFile): string {
	const encoded = file.agentPath.split("/").map(encodeURIComponent).join("/");
	return `/conversation/${conversationId}/agent-artifact/${encoded}?saved=${file.sha}`;
}

/** The answer with every workspace link pointed at the file this answer wrote; else at the copy an earlier
 *  message saved, marked as that; else unlinked and marked as not made. Marks are in `language`. Returns the
 *  paths it unlinked and the paths it pointed at an earlier copy. */
export function correctWorkspaceLinks(
	text: string,
	files: readonly TurnFile[],
	conversationId: string,
	language: DeclineLanguage = "en",
	earlier: readonly TurnFile[] = []
): { text: string; unlinked: string[]; earlierCopies: string[] } {
	const unlinked: string[] = [];
	const earlierCopies: string[] = [];
	const out = text.replace(LINK, (whole, bang: string, label: string, target: string) => {
		const path = workspacePath(target);
		if (!path) return whole;
		const plain = label.trim() ? label : `\`${path}\``;
		const file = fileFor(path, files);
		// Two files share the name: which one is meant can't be told, but both exist, so no mark says otherwise.
		if (file === "ambiguous") return plain;
		if (file) return `${bang}[${label}](${artifactHref(conversationId, file)})`;
		const old = fileFor(path, earlier);
		if (old === "ambiguous") return plain;
		if (old) {
			earlierCopies.push(path);
			return `${bang}[${label}](${artifactHref(conversationId, old)}) ${EARLIER_COPY[language]}`;
		}
		unlinked.push(path);
		return `${plain} ${NOT_MADE[language]}`;
	});
	return { text: out, unlinked, earlierCopies };
}

/**
 * Points the FinalAnswer's workspace links at the files this answer wrote: the `File` updates that carry an
 * `agentPath`, and `saved`, what this message already holds (a resumed turn's earlier rounds). Else at a copy
 * an earlier message saved (`earlier`, newest first), marked as that copy; else unlinks them and says they
 * were not made. Every other event passes through unchanged. A decline is copy we wrote and is left alone.
 * `language` is awaited only for an answer with a mark to write, so an ordinary turn never waits on language
 * detection. `onUnlinked` hears the paths it unlinked, once per answer that had any.
 */
export async function* workspaceLinksStage(
	source: AsyncIterable<MessageUpdate>,
	opts: {
		conversationId: string;
		saved?: readonly TurnFile[];
		earlier?: readonly TurnFile[];
		language?: () => Promise<DeclineLanguage>;
		onUnlinked?: (paths: string[], files: number) => void;
	}
): AsyncGenerator<MessageUpdate> {
	const files: TurnFile[] = [];
	for await (const event of source) {
		if (event.type === MessageUpdateType.File && event.agentPath) {
			files.push({ sha: event.sha, agentPath: event.agentPath });
		} else if (event.type === MessageUpdateType.FinalAnswer && event.text && !event.declineText) {
			const mine = [...[...files].reverse(), ...(opts.saved ?? [])];
			const earlier = opts.earlier ?? [];
			let links = correctWorkspaceLinks(event.text, mine, opts.conversationId, "en", earlier);
			if (links.unlinked.length || links.earlierCopies.length) {
				const language = (await opts.language?.().catch(() => undefined)) ?? "en";
				if (language !== "en") links = correctWorkspaceLinks(event.text, mine, opts.conversationId, language, earlier);
				if (links.unlinked.length) opts.onUnlinked?.(links.unlinked, files.length);
			}
			yield { ...event, text: links.text };
			continue;
		}
		yield event;
	}
}
