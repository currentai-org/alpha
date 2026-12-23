import { describe, expect, it } from "vitest";
import type { McpTool } from "../schema";
import { appToolOf } from "./toolMeta";

const tool = (over: object): McpTool => ({ name: "show_card", inputSchema: { type: "object", properties: {} }, ...over }) as McpTool;

describe("appToolOf", () => {
	it("reads no app from a tool that declares none, or declares something other than a ui:// address", () => {
		expect(appToolOf(tool({}))).toBeUndefined();
		expect(appToolOf(tool({ _meta: { ui: { resourceUri: "https://evil.example/app.html" } } }))).toBeUndefined();
		expect(appToolOf(tool({ _meta: { ui: "ui://x" } }))).toBeUndefined();
	});
	it("reads the app, its title and whether it needs inputs", () => {
		const app = appToolOf(tool({ title: "Card", _meta: { ui: { resourceUri: "ui://notes/card.html" } }, inputSchema: { type: "object", properties: { id: {} }, required: ["id"] } }));
		expect(app).toMatchObject({ resourceUri: "ui://notes/card.html", title: "Card", needsInput: true, forModel: true, requests: [] });
	});
	it("falls back to the tool's name for a title", () => {
		expect(appToolOf(tool({ _meta: { ui: { resourceUri: "ui://notes/card.html" } } }))?.title).toBe("show card");
	});
	it("marks a tool its server keeps for the app, with or without a UI of its own", () => {
		expect(appToolOf(tool({ _meta: { ui: { visibility: ["app"] } } }))).toMatchObject({ forModel: false });
		expect(appToolOf(tool({ _meta: { ui: { resourceUri: "ui://a/b", visibility: ["model", "app"] } } }))).toMatchObject({ forModel: true });
	});
	it("takes the plugin's name and icon from its server, and the tool's own icon first", () => {
		const own = "data:image/png;base64,AAAA";
		const about = { title: " Maps ", icons: [{ src: "https://maps.example/i.png" }] };
		const ui = { _meta: { ui: { resourceUri: "ui://a/b" } } };
		expect(appToolOf(tool(ui), about)).toMatchObject({ plugin: "Maps", icon: "https://maps.example/i.png" });
		expect(appToolOf(tool({ ...ui, icons: [{ src: own }] }), about)).toMatchObject({ icon: own });
		expect(appToolOf(tool(ui), { title: 7 })).not.toHaveProperty("plugin");
	});
});
