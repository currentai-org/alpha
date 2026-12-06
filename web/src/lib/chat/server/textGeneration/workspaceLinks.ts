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

/** The file a workspace link means: the same path, else the only file with that name. `files` is in order of
 *  preference (this turn's first, then earlier turns' newest first), so a path saved twice means its first. */
function fileFor(path: string, files: readonly TurnFile[]): TurnFile | undefined {
	const exact = files.find((f) => f.agentPath === path);
	if (exact) return exact;
	const named = new Map<string, TurnFile>();
	for (const f of files) if (basename(f.agentPath) === basename(path) && !named.has(f.agentPath)) named.set(f.agentPath, f);
	return named.size === 1 ? [...named.values()][0] : undefined;
}

export function artifactHref(conversationId: string, file: TurnFile): string {
	const encoded = file.agentPath.split("/").map(encodeURIComponent).join("/");
	return `/conversation/${conversationId}/agent-artifact/${encoded}?saved=${file.sha}`;
}

/** The answer with every workspace link pointed at its saved file, or unlinked and marked as not made in
 *  `language`, and the paths it unlinked. */
export function correctWorkspaceLinks(
	text: string,
	files: readonly TurnFile[],
	conversationId: string,
	language: DeclineLanguage = "en"
): { text: string; unlinked: string[] } {
	const unlinked: string[] = [];
	const out = text.replace(LINK, (whole, bang: string, label: string, target: string) => {
		const path = workspacePath(target);
		if (!path) return whole;
		const file = fileFor(path, files);
		if (file) return `${bang}[${label}](${artifactHref(conversationId, file)})`;
		unlinked.push(path);
		return `${label.trim() ? label : `\`${path}\``} ${NOT_MADE[language]}`;
	});
	return { text: out, unlinked };
}

/**
 * Points the FinalAnswer's workspace links at the files this turn handed back (the `File` updates that
 * carry an `agentPath`), else at a file an earlier turn saved (`earlier`, newest first: "send me the link
 * again" names one), or unlinks them and says they were not made. Every other event passes through
 * unchanged. A decline is copy we wrote and is left alone. `language` is awaited only for an answer with a
 * link to unlink, so an ordinary turn never waits on language detection. `onUnlinked` hears the paths it
 * unlinked, once per answer that had any.
 */
export async function* workspaceLinksStage(
	source: AsyncIterable<MessageUpdate>,
	opts: {
		conversationId: string;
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
			const known = [...files, ...(opts.earlier ?? [])];
			let links = correctWorkspaceLinks(event.text, known, opts.conversationId);
			if (links.unlinked.length) {
				const language = (await opts.language?.().catch(() => undefined)) ?? "en";
				if (language !== "en") links = correctWorkspaceLinks(event.text, known, opts.conversationId, language);
				opts.onUnlinked?.(links.unlinked, files.length);
			}
			yield { ...event, text: links.text };
			continue;
		}
		yield event;
	}
}
