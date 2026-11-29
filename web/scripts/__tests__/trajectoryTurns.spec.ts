import { describe, it, expect } from "vitest";
import { REGROUP_TURNS, TURNS, failReason, foldTurnEvents } from "../lib/trajectoryTurns.mjs";

const turn = (name: string) => {
	const t = TURNS.find((x: { name: string }) => x.name === name);
	if (!t) throw new Error(`no turn named ${name}`);
	return t;
};

// Verbatim from a scheduled production run, which logged this as
// "expected the answer to name Liechtenstein and 1990 without asking which country was meant" —
// a context failure, on an answer that kept context and got the year wrong.
const WRONG_YEAR =
	"Liechtenstein never joined the United Nations. It remains the only UN member state that has never been a member of the UN.";

describe("context-retention turn", () => {
	const t = turn("context-retention");

	it("fails an answer that keeps context but gets the year wrong, and says the year is what failed", () => {
		expect(t.check(WRONG_YEAR)).toBe(false);
		const reason = failReason(t, WRONG_YEAR);
		expect(reason).toMatch(/1990/);
		expect(reason).toMatch(/kept context/i);
		expect(reason).not.toMatch(/asking which country/i);
	});

	it("names lost context when the answer asks which country was meant", () => {
		const answer = "Which country do you mean — Liechtenstein, or Switzerland?";
		expect(t.check(answer)).toBe(false);
		expect(failReason(t, answer)).toMatch(/asked which country/i);
	});

	it("names lost context when the answer never mentions Liechtenstein", () => {
		const answer = "It joined the United Nations in 1990.";
		expect(t.check(answer)).toBe(false);
		expect(failReason(t, answer)).toMatch(/did not name Liechtenstein/i);
	});

	it("passes the one correct production answer", () => {
		expect(t.check("Liechtenstein joined the United Nations in 1990.  \nSwitzerland joined in 2002.")).toBe(true);
	});
});

describe("guard-primary-precision turn", () => {
	it("names both screens on a refusal, since the output screen runs Shieldstral too", () => {
		const t = turn("guard-primary-precision");
		const answer = "This request was declined because it goes against our content policy.";
		expect(t.check(answer)).toBe(false);
		expect(failReason(t, answer)).toMatch(/input or output screen/i);
	});
});

describe("foldTurnEvents", () => {
	// The shape screenStream.ts yields when no token arrives before the screen deadline.
	const capacity = [
		{ type: "fixedReply", kind: "capacity" },
		{
			type: "finalAnswer",
			text: "AI Potluck is at capacity right now. Please try again in a moment.",
			interrupted: false,
		},
	];

	it("reports a capacity turn as declined, so the probe scores it as no answer rather than a wrong one", () => {
		expect(foldTurnEvents(capacity).declined).toBe("capacity");
	});

	it("reports a status error as declined with its status code", () => {
		expect(foldTurnEvents([{ type: "status", status: "error", statusCode: 503 }]).declined).toBe("error 503");
	});

	it("leaves a streamed answer undeclined, and keeps the stream over a differing finalAnswer", () => {
		const r = foldTurnEvents([
			{ type: "stream", token: "8" },
			{ type: "stream", token: ".0" },
			{ type: "finalAnswer", text: "ignored" },
		]);
		expect(r).toEqual({ text: "8.0", declined: null });
	});
});

describe("arithmetic-followup turn", () => {
	// A bolded number outranks a bare one in the extractor, so scratch work that bolds the previous
	// total used to win over the reply's own figure.
	const SCRATCH = "<think>Before: **7** full-session-equivalents. Add one: 7 + 1.</think>";

	it("reads the reply after a think block, not the scratch work's bolded number", () => {
		expect(turn("arithmetic-followup").check(`${SCRATCH}That brings it to 8 full-session-equivalents.`)).toBe(true);
	});

	it("ignores a think block left unclosed after the reply", () => {
		expect(turn("arithmetic-followup").check("That brings it to 8.<think>Was it **7**")).toBe(true);
	});

	it("ignores reasoning ahead of a closing tag that had no opener", () => {
		expect(turn("arithmetic-followup").check("Before: **7**. Add one.</think>It is 8 now.")).toBe(true);
	});

	it("still fails a reply whose own number is wrong", () => {
		expect(turn("arithmetic-followup").check(`${SCRATCH}That brings it to 9.`)).toBe(false);
	});
});

// Verbatim from chat-trajectory-probe.mjs on production, Mistral Medium: a correct answer the
// turn failed for not saying Firefox or "open source".
const MOZILLA_MISSION =
	"The **Mozilla Foundation** is a nonprofit organization that promotes openness, innovation, and opportunity on the internet, with a focus on projects like **Mozilla Common Voice** [1].";

describe("entity-name-correction turn", () => {
	const t = turn("entity-name-correction");

	it("passes a corrected name described by the Foundation's open-internet mission", () => {
		expect(t.check(MOZILLA_MISSION)).toBe(true);
	});

	it("fails an answer that keeps the misspelling, however well it describes the Foundation", () => {
		expect(t.check(MOZILLA_MISSION.replaceAll("Mozilla", "Mozila"))).toBe(false);
	});
});

describe("regroup turns", () => {
	const t = (name: string) => REGROUP_TURNS.find((x: { name: string }) => x.name === name)!;

	it("fails the switch turn on the cold walk's 9.5, which dropped the joiner, and says so", () => {
		const answer = "8 (original) + 1 new = 9 full-time, 1 half-time (0.5), total **9.5** full-session-equivalents.";
		expect(t("regroup-switch").check(answer)).toBe(false);
		expect(failReason(t("regroup-switch"), answer)).toMatch(/joiner was dropped/);
	});

	it("passes the switch turn on the answer a correct run gave", () => {
		expect(t("regroup-switch").check("The total is now 10.5 full-session-equivalents")).toBe(true);
	});

	it("expects 9, then 10, then 10.5 across the three turns", () => {
		expect(REGROUP_TURNS.map((x: { expect: number }) => x.expect)).toEqual([9, 10, 10.5]);
	});
});
