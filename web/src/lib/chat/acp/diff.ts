// A line diff for showing an agent's file change: the common start and end are trimmed, and what is left
// is matched line by line. Past MAX_CELLS the middle is shown as removed then added, which is still true.
export type DiffLine = { kind: "same" | "add" | "remove" | "gap"; text: string };

const CONTEXT = 3;
const MAX_CELLS = 1_000_000;

function middle(a: string[], b: string[]): DiffLine[] {
	const removed = (t: string): DiffLine => ({ kind: "remove", text: t });
	const added = (t: string): DiffLine => ({ kind: "add", text: t });
	if (a.length * b.length > MAX_CELLS) return [...a.map(removed), ...b.map(added)];
	// Longest common subsequence, from the end, so the walk below reads forwards.
	const width = b.length + 1;
	const best = new Uint32Array((a.length + 1) * width);
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			best[i * width + j] = a[i] === b[j] ? best[(i + 1) * width + j + 1] + 1 : Math.max(best[(i + 1) * width + j], best[i * width + j + 1]);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			out.push({ kind: "same", text: a[i] });
			i++;
			j++;
		} else if (best[(i + 1) * width + j] >= best[i * width + j + 1]) out.push(removed(a[i++]));
		else out.push(added(b[j++]));
	}
	return [...out, ...a.slice(i).map(removed), ...b.slice(j).map(added)];
}

/** Changed lines with a little of what is around them; longer unchanged runs become one "gap" line. */
export function diffLines(before: string, after: string): DiffLine[] {
	const a = before ? before.split("\n") : [];
	const b = after ? after.split("\n") : [];
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let end = 0;
	while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
	const same = (t: string): DiffLine => ({ kind: "same", text: t });
	const all = [
		...a.slice(0, start).map(same),
		...middle(a.slice(start, a.length - end), b.slice(start, b.length - end)),
		...a.slice(a.length - end).map(same),
	];
	const near = all.map(() => false);
	all.forEach((line, at) => {
		if (line.kind === "same") return;
		for (let k = Math.max(0, at - CONTEXT); k <= Math.min(all.length - 1, at + CONTEXT); k++) near[k] = true;
	});
	return all.flatMap((line, at): DiffLine[] => (near[at] ? [line] : at === 0 || near[at - 1] ? [{ kind: "gap", text: "…" }] : []));
}
