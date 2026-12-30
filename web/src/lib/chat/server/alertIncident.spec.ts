import { describe, expect, it } from "vitest";
import { ANSWERS_INCIDENT, decideIncident, type AlertVals } from "./alertIncident";

const MIN = 60_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");

/** Feeds readings through the decision against an in-memory alert_state, collecting what posts. */
function run() {
	const rows = new Map<string, AlertVals>();
	const posts: string[] = [];
	return {
		rows,
		posts,
		read(minute: number, key: string, healthy: boolean) {
			const d = decideIncident(rows, key, healthy, new Date(T0 + minute * MIN));
			for (const [k, vals] of d.writes) rows.set(k, vals);
			if (d.post) posts.push(`${minute} ${d.post} ${key}`);
		},
	};
}

describe("one gateway fault posts once", () => {
	it("a two-hour fault that three probes see posts one message and one recovery", () => {
		const r = run();
		for (let m = 0; m < 120; m++) {
			r.read(m, "model:warm", false);
			if (m > 10) r.read(m, "turn:upstream-rate", false);
			if (m > 10) r.read(m, "turn:harm-rate", false);
		}
		for (let m = 120; m < 200; m++) {
			r.read(m, "model:warm", true);
			// The rates still hold the failed turns for half an hour after the gateway is back.
			r.read(m, "turn:upstream-rate", m >= 150);
			r.read(m, "turn:harm-rate", m >= 150);
		}
		expect(r.posts.map((p) => p.split(" ")[1])).toEqual(["fire", "recover"]);
		expect(r.posts[0]).toBe("2 fire model:warm");
	});

	it("reminds every six hours while the fault lasts, and not in between", () => {
		const r = run();
		for (let m = 0; m <= 13 * 60; m++) {
			r.read(m, "turn:harm-rate", false);
			r.read(m, "model:warm", false);
		}
		expect(r.posts.map((p) => Number(p.split(" ")[0]))).toEqual([2, 362, 722]);
	});

	it("the reminder comes from the model probe, whose message names the cause", () => {
		const r = run();
		for (let m = 0; m <= 7 * 60; m++) {
			r.read(m, "turn:harm-rate", false);
			r.read(m, "model:warm", false);
		}
		expect(r.posts.at(-1)).toBe("362 fire model:warm");
	});

	it("a gateway that answers now and then during the fault is still one fault", () => {
		const r = run();
		for (let m = 0; m < 90; m++) r.read(m, "model:warm", m % 10 === 9);
		expect(r.posts).toEqual(["2 fire model:warm"]);
	});

	it("a second fault an hour after the first ended posts again, though few turns arrived in between", () => {
		const r = run();
		for (let m = 0; m < 60; m++) {
			r.read(m, "model:warm", false);
			r.read(m, "turn:harm-rate", false);
		}
		for (let m = 60; m < 120; m++) r.read(m, "model:warm", true);
		for (let m = 120; m < 130; m++) r.read(m, "model:warm", false);
		expect(r.posts).toEqual(["2 fire model:warm", "74 recover model:warm", "122 fire model:warm"]);
	});

	it("a model host only visitors' turns see failing posts, and a quiet half hour is not its recovery", () => {
		const r = run();
		for (let m = 0; m < 10; m++) {
			r.read(m, "model:warm", true);
			r.read(m, "turn:upstream-rate", false);
		}
		for (let m = 10; m < 40; m++) r.read(m, "model:warm", true);
		for (let m = 40; m < 50; m++) r.read(m, "turn:upstream-rate", false);
		expect(r.posts).toEqual(["2 fire turn:upstream-rate"]);
	});

	it("two failed probes and then a healthy one post nothing", () => {
		const r = run();
		r.read(0, "model:warm", false);
		r.read(1, "model:warm", false);
		r.read(2, "model:warm", true);
		r.read(3, "model:warm", false);
		expect(r.posts).toEqual([]);
		expect(r.rows.has(ANSWERS_INCIDENT)).toBe(false);
	});
});
