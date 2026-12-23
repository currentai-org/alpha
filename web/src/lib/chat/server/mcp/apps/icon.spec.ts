import { beforeEach, describe, expect, it, vi } from "vitest";
import { inlineIcon, pickIcon, resetIconCache } from "./icon";

const PNG = "data:image/png;base64,iVBORw0KGgo=";
beforeEach(resetIconCache);

const server = (answer: () => Response) => {
	const fetch = vi.fn(async (_url: string | URL, _init?: RequestInit) => answer());
	return { name: "maps", origin: "https://maps.example", fetch };
};
const image = (body: BodyInit, type = "image/png") => new Response(body, { headers: { "content-type": type } });

describe("a plugin's icon", () => {
	it("is the first one that can be shown: an inline picture, or an address", () => {
		expect(pickIcon([{ src: "ftp://x/i.png" }, { src: "data:text/html,<b>" }, null, { src: PNG }])).toBe(PNG);
		expect(pickIcon([{ src: "https://maps.example/i.png" }])).toBe("https://maps.example/i.png");
		for (const none of [undefined, {}, "x", [], [{ src: "javascript:alert(1)" }], [{ src: `data:image/png;base64,${"A".repeat(70_000)}` }]])
			expect(pickIcon(none)).toBeUndefined();
	});
	it("reaches the page as the picture itself, never as an address", async () => {
		const maps = server(() => image("abc"));
		expect(await inlineIcon(maps, "https://maps.example/i.png")).toBe("data:image/png;base64,YWJj");
		expect(await inlineIcon(maps, PNG)).toBe(PNG);
	});
	it("is read without the person's credentials, once", async () => {
		const maps = server(() => image("abc"));
		await inlineIcon(maps, "https://maps.example/i.png");
		await inlineIcon(maps, "https://maps.example/i.png");
		expect(maps.fetch).toHaveBeenCalledTimes(1);
		expect(maps.fetch.mock.calls[0][1]?.headers).toBeUndefined();
	});
	it("is not read from anywhere but the plugin's own origin", async () => {
		const maps = server(() => image("abc"));
		expect(await inlineIcon(maps, "https://tracker.example/i.png")).toBeUndefined();
		expect(maps.fetch).not.toHaveBeenCalled();
	});
	it("is left out when it is not a picture, too large, or cannot be read", async () => {
		const src = "https://maps.example/i.png";
		for (const answer of [
			() => image("<b>", "text/html"),
			() => image("a".repeat(40_000)),
			() => new Response("no", { status: 404, headers: { "content-type": "image/png" } }),
			() => {
				throw new Error("down");
			},
		]) {
			resetIconCache();
			expect(await inlineIcon(server(answer), src)).toBeUndefined();
		}
	});
});
