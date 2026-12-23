import { describe, expect, it } from "vitest";
import { floatingDrop, panelRoom } from "./panelRoom";

describe("the room an open app gets", () => {
	it("in a chat, never takes more than the thread has, so the message box stays where it is", () => {
		for (const shared of [0, 60, 150, 208, 320, 400, 900]) {
			const room = panelRoom({ floating: false, shared });
			expect(room).toBeGreaterThanOrEqual(0);
			expect(room + 8).toBeLessThanOrEqual(Math.max(8, shared));
		}
	});
	it("in a chat with height to spare, leaves the newest lines in view above it", () => {
		expect(panelRoom({ floating: false, shared: 700 })).toBe(700 - 8 - 144);
	});
	it("on the new-chat page, stops short of the header", () => {
		expect(panelRoom({ floating: true, above: 400 })).toBe(384);
		expect(panelRoom({ floating: true, above: 5 })).toBe(0);
	});
	it("moves the message box down only where there is too little space above it, and never off screen", () => {
		expect(floatingDrop({ above: 304, below: 300 })).toBe(0);
		expect(floatingDrop({ above: 174, below: 600 })).toBe(360 - 158);
		expect(floatingDrop({ above: 174, below: 100 })).toBe(92);
		expect(floatingDrop({ above: 174, below: -40 })).toBe(0);
	});
});
