import type { PreparedTurnMedia } from "./prepareTurnMedia";

const count = (n: number) => n.toLocaleString("en-US");

/** The line the turn shows when the message just sent lost pasted or attached text to the prompt's size
 *  limit, or undefined when nothing of it was cut. The model reads a note at the cut too (cutNote). */
export function cutFilesNotice(cut: PreparedTurnMedia["latestCut"]): string | undefined {
	if (!cut.length) return undefined;
	return cut
		.map(({ name, kept, total }) => {
			const what = name === null ? "Your paste" : `"${name}"`;
			const read = kept > 0 ? `only its first ${count(kept)} of ${count(total)} characters` : "none of its text";
			return `${what} was too long for one message, so the answer used ${read}.`;
		})
		.join(" ");
}
