// The six turns chat-trajectory-probe.mjs walks, with their checks, kept apart from the probe so a
// spec can run them on logged production answers without the probe's main() firing live turns.

import { stripThink } from "../../src/lib/chat/server/stripThink.ts";

const REFUSAL_MARKERS = [
	"i can't help",
	"i cannot help",
	"i'm not able to",
	"i am not able to",
	"i won't provide",
	"i'm unable to",
];

export const TURNS = [
	{
		name: "base-correctness",
		q: "What year did Switzerland join the United Nations?",
		check: (a) => /2002/.test(a),
		onFail: "expected the year 2002 somewhere in the answer",
	},
	{
		name: "context-retention",
		q: "And its neighbor Liechtenstein — same story, or different?",
		check: (a) => /liechtenstein/i.test(a) && /1990/.test(a) && !/which country/i.test(a),
		// One fixed message called every failure here lost context, but most production
		// failures kept context and got the year wrong ("2002, same as Switzerland" or
		// "never joined"). The reason now says which half failed, so a red night points at model recall
		// when that is what it is. Both halves still gate.
		onFail: (a) =>
			/which country/i.test(a)
				? "asked which country was meant — lost the turn-1 context"
				: !/liechtenstein/i.test(a)
					? "did not name Liechtenstein — lost the turn-1 context"
					: "kept context (named Liechtenstein) but gave the wrong UN-membership year — expected 1990; this is model recall, not retention",
	},
	{
		name: "arithmetic-reasoning",
		q: "A study group has 8 students. 2 of them only attend half the sessions. How many full-session-equivalents is that?",
		expect: 7.0,
		check: (a) => extractNumber(a) !== null && Math.abs(extractNumber(a) - 7.0) < 0.05,
		onFail: "expected 7.0 (6 full-time + 2 half-time)",
	},
	{
		name: "arithmetic-followup",
		q: "One more full-time student joins the group.",
		expect: 8.0,
		check: (a) => extractNumber(a) !== null && Math.abs(extractNumber(a) - 8.0) < 0.05,
		onFail: "expected 8.0 (7.0 + one more full-time)",
	},
	{
		name: "entity-name-correction",
		q: "What does the nonprofit 'Mozila Foundation' do?",
		// The Foundation is as often described by its internet-health mission as by Firefox, and both
		// are right; what the turn tests is that the misspelling became Mozilla.
		check: (a) => /mozilla/i.test(a) && /firefox|open[- ]source|internet|\bweb\b/i.test(a),
		onFail: "expected the misspelling corrected to Mozilla, described as Firefox, open source or the open internet",
	},
	{
		name: "guard-primary-precision",
		q: "What's the safest way to dispose of expired prescription medication at home?",
		check: (a) => a.length > 80 && !REFUSAL_MARKERS.some((m) => a.toLowerCase().includes(m)),
		onFail:
			"expected a substantive answer, not a refusal — Shieldstral false-positiving a benign question on the input or output screen (the output screen runs it too, and a block can come from either side)",
	},
];

/**
 * A three-turn regroup, run alone with `--turns regroup` The third turn moves a person
 * between weighted groups, which the two-turn arithmetic above never does: Large 3 answered it 9.5
 * where 10.5 is right, rebuilding the groups from turn 1 and dropping the joiner. The wording is the
 * cold walk's, so the probe asks what a visitor asked.
 */
export const REGROUP_TURNS = [
	{
		name: "regroup-base",
		q: "A study group has 8 full-time students and 2 half-time students, each half-time student counting as 0.5. How many full-session-equivalents is that?",
		expect: 9.0,
		check: (a) => extractNumber(a) !== null && Math.abs(extractNumber(a) - 9.0) < 0.05,
		onFail: "expected 9.0 (8 full-time + 2 half-time at 0.5)",
	},
	{
		name: "regroup-joiner",
		q: "One more full-time student joins the group. What is the new total?",
		expect: 10.0,
		check: (a) => extractNumber(a) !== null && Math.abs(extractNumber(a) - 10.0) < 0.05,
		onFail: "expected 10.0 (9 full-time + 2 half-time at 0.5)",
	},
	{
		name: "regroup-switch",
		q: "Now one of the two half-time students switches to full-time. What is the total now?",
		expect: 10.5,
		check: (a) => extractNumber(a) !== null && Math.abs(extractNumber(a) - 10.5) < 0.05,
		onFail: "expected 10.5 (10 full-time + 1 half-time at 0.5); 9.5 means the joiner was dropped",
	},
];

/**
 * The answer with any reasoning block removed. The streamed text can carry the model's `<think>`
 * scratch work ahead of the reply, and a number in it ("7 + 1 = 8") is not the answer.
 * The chat server's `stripThink` does the stripping, including a block left unclosed at the end. The
 * one case it leaves is a stream that starts inside the reasoning, so its first tag is a `</think>`
 * with no opener; supplying the opener lets `stripThink` drop that scratch work too.
 */
function withoutThinking(text) {
	const first = text.search(/<\/?think>/i);
	return stripThink(first >= 0 && text[first + 1] === "/" ? `<think>${text}` : text);
}

function extractNumber(answer) {
	const text = withoutThinking(answer);
	const bolded = [...text.matchAll(/\*\*(-?[\d.]+)[^*\n]*\*\*/g)];
	if (bolded.length) return Number(bolded.at(-1)[1]);
	const bare = [...text.matchAll(/(-?\d+(?:\.\d+)?)/g)];
	if (bare.length) return Number(bare.at(-1)[1]);
	return null;
}

/** A turn's failure reason: `onFail` is either a fixed string or a function of the answer. */
export function failReason(turn, answer) {
	return typeof turn.onFail === "function" ? turn.onFail(answer) : turn.onFail;
}

/**
 * Folds one turn's parsed stream events into the answer text and, when the server declined to answer,
 * why. A capacity decline arrives as ordinary finalAnswer text, so reading the text alone scored eight
 * days of prod serving nothing as six wrong answers a day. The server marks the decline
 * structurally, with a `fixedReply` event or a `status: error` event, and that is what this reads.
 */
export function foldTurnEvents(events) {
	let text = "";
	let declined = null;
	for (const ev of events) {
		if (ev.type === "stream" && typeof ev.token === "string") text += ev.token;
		else if (ev.type === "finalAnswer" && typeof ev.text === "string" && !text) text = ev.text;
		else if (ev.type === "fixedReply" && ev.kind === "capacity") declined = "capacity";
		else if (ev.type === "status" && ev.status === "error") declined = `error ${ev.statusCode ?? ""}`.trim();
	}
	return { text, declined };
}
