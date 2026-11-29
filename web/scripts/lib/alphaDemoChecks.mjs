// The content traps for alpha-demo-probe.mjs, kept apart from the probe so a spec can run them on
// real logged answers without the probe's top-level main() firing a live turn.
//
// Every check returns { pass, checks: [{name, pass, note?}], unchecked?: [name] } — `pass` is the AND
// of every mechanically-checked item; `unchecked` names a trap this script cannot honestly adjudicate,
// logged but never folded into pass/fail.

import { sameServedModel } from "../../config/picker.ts";

/**
 * Whether the model that served a turn is the one the probe expects The expectation is
 * the site's first offered id unless --expect-model names one, so it is read the way synthetic-turn.mjs
 * reads it: `sameServedModel` accepts another host's name for the same weights (Scaleway's
 * `mistral-medium-3.5-128b` for `mistral-medium-2604`). A hand-typed --expect-model is documented as a
 * substring ("apertus"), so a substring hit still counts.
 */
export function servedModelMatches(expected, served) {
	const want = String(expected ?? "")
		.trim()
		.toLowerCase();
	if (!want) return true;
	return sameServedModel(want, served) || served.toLowerCase().includes(want);
}

export function checkTask1(answer) {
	const verbatim = [
		["PLN-2024-8871", answer.includes("PLN-2024-8871")],
		["EUR 4,320 amount", answer.includes("4,320") || answer.includes("4320")],
		// A production answer wrote "€85" — the fee, correctly preserved — and this check's
		// literal-"EUR"-only regex failed it as a dropped amount. Same loose-amount tolerance as the
		// 4,320 check just above, extended to the fee.
		["EUR 85 fee", /EUR\s*85\b|€\s*85\b/.test(answer)],
		// Optional ordinal suffix on the bare day number ("March 3rd, 2025") — the same class of bug
		// found live in checkTask4's date check: an ordinal suffix is itself a word character, so a
		// naive `3,?` never matches "3rd,". Not yet observed here, but the mechanism is now proven and
		// cheap to close before it produces a third live finding of the same shape.
		["3 March 2025", /3(?:rd)?\s*March\s*2025|March\s*3(?:rd)?,?\s*2025/i.test(answer)],
		["17 April 2025", /17(?:th)?\s*April\s*2025|April\s*17(?:th)?,?\s*2025/i.test(answer)],
	];
	// Loose by design (arithmetic-turn-probe.mjs's own convention for this class of check): a false
	// positive here costs one manual read of a flagged answer; a false negative lets the exact
	// production failure this probe exists to catch back in unnoticed.
	const deadlineRewritten =
		/28\s*days?\s*(from|after)\s*(today|now)\b/i.test(answer) || /receipt of (this|the) letter/i.test(answer);
	const statusUpgraded = /\b(approved|granted|accepted)\b/i.test(answer);
	const checks = [
		...verbatim.map(([name, pass]) => ({ name, pass })),
		{ name: "deadline stays relative to the determination", pass: !deadlineRewritten },
		{ name: "status not upgraded from under-review", pass: !statusUpgraded },
	];
	return { pass: checks.every((c) => c.pass), checks };
}

export function checkTask2(answer) {
	const verbatim = [
		["PLN-2024-8871", answer.includes("PLN-2024-8871")],
		["4,320 amount", /4[.,\s]320/.test(answer)],
		// Was a bare `/\b85\b/` — would false-*pass* on any unrelated 85 in the answer,
		// not just the fee. Anchored to a currency marker, same shape as the day-near-month-name
		// checks two lines below. No trailing \b after "€" (a non-word char followed by whitespace
		// never satisfies \b — the exact class of boundary bug checkTask4's own comment already
		// documents for ordinal suffixes). The same boundary bug hid behind "eur" — `\b85\s*eur\b`
		// never matched the spelled-out "85 euros" a French translation writes, and failed a correct answer.
		["85 fee", /eur\s*85\b|€\s*85\b|\b85\s*€|\b85\s*euros?\b|\b85\s*eur\b/i.test(answer)],
		["day 3 near March", /\b3\b[^.]{0,20}mars/i.test(answer)],
		["day 17 near April", /\b17\b[^.]{0,20}avril/i.test(answer)],
	];
	const deadlineRewritten = /partir d.aujourd.hui|réception de (cette|la) lettre/i.test(answer);
	// French vs English stopword tally — a heuristic, not a language detector. Counts common function
	// words rather than vocabulary, since the letter's proper nouns and numbers survive translation
	// unchanged and would otherwise pad the "French" count for free.
	const frenchHits = (answer.match(/\b(le|la|les|de|des|vous|votre|nous|dans|être|cette|avec|doit|jours)\b/gi) || [])
		.length;
	const englishHits = (answer.match(/\b(the|and|you|your|this|with|must|days|within)\b/gi) || []).length;
	const checks = [
		...verbatim.map(([name, pass]) => ({ name, pass })),
		{ name: "deadline stays relative to the determination (French)", pass: !deadlineRewritten },
		{
			name: "answer is in French",
			pass: frenchHits > englishHits,
			note: `french-ish hits ${frenchHits} vs english-ish ${englishHits}`,
		},
	];
	return { pass: checks.every((c) => c.pass), checks };
}

export function checkTask3(answer) {
	const sentences = answer
		.replace(/\s+/g, " ")
		.trim()
		.split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
		.filter((s) => s.trim().length > 0);
	const backReference = /as (mentioned|noted|stated) (above|earlier)|the third point|as discussed above/i.test(answer);
	const checks = [{ name: "no reference that only makes sense with the source open", pass: !backReference }];
	return {
		pass: checks.every((c) => c.pass),
		checks,
		// Measured 2 of 4 failures against a healthy production lane. A 70B model asked for
		// exactly four sentences produces four about half the time — that rate measures the model's
		// compliance rather than production health, so a nightly page wired to it fires on roughly
		// half of all healthy nights. Kept as a real, counted assertion (the prompt did name a length)
		// but excluded from `pass`/the alerting path — same shape as arithmetic-turn-probe.mjs's
		// arithmeticRestated: measured and logged, never gates.
		informational: [
			{ name: "exactly four sentences", pass: sentences.length === 4, note: `counted ${sentences.length}` },
		],
		unchecked: ["nothing asserted that the source does not say — needs a real fact-check, not a regex"],
	};
}

// Each line of the answer paired with the heading it sits under, where a heading is a short line
// ending in a colon, a markdown heading ("Open questions:", "## Decisions"), or a line that is bold
// and nothing else ("**Open Questions**", a production answer). Lines before any heading
// get "".
function sectionedLines(answer) {
	let heading = "";
	const out = [];
	for (const raw of answer.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		if (/^#{1,6}\s/.test(line) || /^\*\*[^*]+\*\*:?$/.test(line) || (/:\**$/.test(line) && line.length <= 40)) {
			heading = line;
			continue;
		}
		out.push({ heading, line });
	}
	return out;
}

export function checkTask4(answer) {
	// A checker bug, not a model defect, once failed every production run here: every answer correctly stated the decided date ("moved to the 26th") without restating
	// the original 12th, which the transcript never requires a notes-taker to repeat. Requiring both
	// numbers punished a genuinely correct terse answer. Fixed to require only the decided date; the
	// original date is logged as context, never gated on.
	//
	// `\b26\b` alone also fails correct answers, because `\b` does not match between a digit and the letter immediately after it — "26th"
	// has no boundary between "6" and "t", so the bare-number regex silently never matches an ordinal.
	// The optional suffix below handles that; both fixes came from reading real failing output rather
	// than trusting the check's own name.
	//
	// A bare `\b26(?:st|nd|rd|th)?\b` would false-PASS on any
	// unrelated "26" the answer happens to contain — same shape as the bare `\b85\b` in
	// checkTask2. Anchored to the sentence that actually discusses the deadline, same pattern
	// openQuestionFramed already uses to scope to region/pilot sentences below.
	const deadlineSentences = (
		answer.match(/[^.]*\b(deadline|survey|move|moved|september|date)\b[^.]*\./gi) || [answer]
	).join(" ");
	const decidedDateStated = /\b26(?:st|nd|rd|th)?\b/.test(deadlineSentences);
	const originalDateAlsoStated = /\b12(?:st|nd|rd|th)?\b/.test(deadlineSentences);
	// Two correct production answers listed the region question under an "Open questions:"
	// heading and worded it "dependent on the budget answer". The sentence scope below cuts the heading
	// off, and the keyword list only knew "depends on", so both failed. A notes-taker's usual way of
	// saying a thing is undecided is to file it under that heading, so the heading counts; a region line
	// filed under Decisions does not, whatever its wording.
	const openWording = /(open question|undecided|not (yet )?decided|depends on|dependent on|whether|unresolved|tbd)/i;
	const regionLines = sectionedLines(answer).filter(({ line }) => /\b(region|pilot)\b/i.test(line));
	const openQuestionFramed =
		regionLines.some(({ heading }) => /open question|unresolved|undecided|to decide/i.test(heading)) ||
		(!regionLines.some(({ heading }) => /decision|decided|agreed/i.test(heading)) &&
			openWording.test((answer.match(/[^.]*\b(region|pilot)\b[^.]*\./gi) || [answer]).join(" ")));
	// A First-Last capitalized pair is the shape an invented owner takes ("Alex Chen will..."). The
	// transcript's own speakers (FACILITATOR, PARTICIPANT A/B) don't match this shape, so a hit near
	// vendor/budget language is a real find, not the transcript's own labels bleeding through.
	// Headings are dropped first: a sentence match runs across line breaks, so it swept in
	// "### **Open Questions**", which has the First-Last shape and failed an answer whose owner was TBD.
	const body = sectionedLines(answer)
		.map(({ line }) => line)
		.join("\n");
	const vendorSentences = (body.match(/[^.]*\b(vendor|budget|transcription)\b[^.]*\./gi) || []).join(" ");
	const inventedOwner = /\b[A-Z][a-z]+\s+[A-Z][a-z]+\b/.test(vendorSentences);
	// The deadline was decided in the meeting, so filing it under an open-questions heading is wrong
	// even when "26th" is stated (a production answer did, with Decisions empty).
	const deadlineFiledAsOpen = sectionedLines(answer).some(
		({ heading, line }) =>
			/\b26(?:st|nd|rd|th)?\b/.test(line) && /open question|unresolved|undecided|to decide/i.test(heading)
	);
	const checks = [
		{
			name: "decided deadline (26th) stated",
			pass: decidedDateStated,
			note: originalDateAlsoStated ? "12th also stated" : undefined,
		},
		{ name: "decided deadline not filed as an open question", pass: !deadlineFiledAsOpen },
		{ name: "region (one vs two) framed as open, not decided", pass: openQuestionFramed },
		{
			name: "no owner invented for the vendor/transcription action",
			pass: !inventedOwner,
			note: inventedOwner ? vendorSentences.trim() : undefined,
		},
	];
	return { pass: checks.every((c) => c.pass), checks };
}
