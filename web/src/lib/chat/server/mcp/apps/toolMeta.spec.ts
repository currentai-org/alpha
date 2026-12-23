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
	it("reads the app, its title and that it needs an input", () => {
		const app = appToolOf(tool({ title: "Card", _meta: { ui: { resourceUri: "ui://notes/card.html" } }, inputSchema: { type: "object", properties: { id: {} }, required: ["id"] } }));
		expect(app).toMatchObject({ resourceUri: "ui://notes/card.html", title: "Card", takesInput: true, forModel: true, forPerson: true, requests: [] });
		expect(app).not.toHaveProperty("coldArguments");
	});
	it("reads the deprecated spelling, from a server written before the address moved", () => {
		expect(appToolOf(tool({ _meta: { "ui/resourceUri": "ui://notes/card.html" } }))).toMatchObject({ resourceUri: "ui://notes/card.html", forPerson: true });
	});
	it("takes a title from the tool, then its annotations, then its name", () => {
		const ui = { _meta: { ui: { resourceUri: "ui://notes/card.html" } } };
		expect(appToolOf(tool({ ...ui, title: "Card", annotations: { title: "Older" } }))?.title).toBe("Card");
		expect(appToolOf(tool({ ...ui, title: " ", annotations: { title: "Older" } }))?.title).toBe("Older");
		expect(appToolOf(tool(ui))?.title).toBe("show card");
	});
	it("marks a tool its server keeps for the app, with or without a UI of its own", () => {
		expect(appToolOf(tool({ _meta: { ui: { visibility: ["app"] } } }))).toMatchObject({ forModel: false });
		expect(appToolOf(tool({ _meta: { ui: { resourceUri: "ui://a/b", visibility: ["model", "app"] } } }))).toMatchObject({ forModel: true });
	});
	it("marks a tool its server keeps from apps, with or without a UI of its own", () => {
		expect(appToolOf(tool({ _meta: { ui: { visibility: ["model"] } } }))).toMatchObject({ forApp: false, forModel: true });
		expect(appToolOf(tool({ _meta: { ui: { resourceUri: "ui://a/b" } } }))).toMatchObject({ forApp: true });
		expect(appToolOf(tool({ _meta: { ui: { visibility: ["app"] } } }))).toMatchObject({ forApp: true });
	});
	it("keeps an app's own helper from a person too, unless its server says a person may open it", () => {
		const app = (ui: object) => appToolOf(tool({ _meta: { ui: { resourceUri: "ui://a/b", ...ui } } }));
		expect(app({ visibility: ["app"] })?.forPerson).toBe(false);
		expect(app({ visibility: ["model"] })?.forPerson).toBe(true);
		expect(app({ visibility: ["app"], entrypoints: [null, "global", { type: "file" }] })?.forPerson).toBe(false);
		expect(app({ visibility: ["app"], entrypoints: [{ type: "global" }] })).toMatchObject({ forPerson: true, forModel: false });
	});
	it("takes the plugin's name and icon from its server, and the tool's own icon first", () => {
		const own = "data:image/png;base64,AAAA";
		const about = { title: " Maps ", icons: [{ src: "https://maps.example/i.png" }] };
		const ui = { _meta: { ui: { resourceUri: "ui://a/b" } } };
		expect(appToolOf(tool(ui), about)).toMatchObject({ plugin: "Maps", icon: "https://maps.example/i.png" });
		expect(appToolOf(tool({ ...ui, icons: [{ src: own }] }), about)).toMatchObject({ icon: own });
		expect(appToolOf(tool(ui), { title: 7 })).not.toHaveProperty("plugin");
		expect(appToolOf(tool(ui), { name: "Excalidraw" })?.plugin).toBe("Excalidraw");
		expect(appToolOf(tool(ui), { title: "Maps", name: "maps-mcp" })?.plugin).toBe("Maps");
	});
});

describe("what a click can call the tool with, from its input schema", () => {
	const cold = (inputSchema: object | undefined) =>
		appToolOf(tool({ inputSchema, _meta: { ui: { resourceUri: "ui://a/b" } } }))?.coldArguments;
	const properties = { place: { type: "string" }, zoom: { type: "number", default: 4 } };

	it("is nothing for a tool with no inputs, or none it requires", () => {
		expect(cold(undefined)).toEqual({});
		expect(cold({ type: "object" })).toEqual({});
		expect(cold({ type: "object", properties })).toEqual({});
	});
	it("is a required input's own default", () => {
		expect(cold({ type: "object", properties, required: ["zoom"] })).toEqual({ zoom: 4 });
	});
	it("is not known when a required input has no default", () => {
		expect(cold({ type: "object", properties, required: ["zoom", "place"] })).toBeUndefined();
		expect(cold({ type: "object", required: ["constructor"] })).toBeUndefined();
	});
	it("counts inputs required by every alternative, and not those of only some", () => {
		const place = { required: ["place"] };
		expect(cold({ type: "object", properties, anyOf: [place, place] })).toBeUndefined();
		expect(cold({ type: "object", properties, oneOf: [place, { required: ["zoom"] }] })).toEqual({ zoom: 4 });
		expect(cold({ type: "object", properties, allOf: [{}, place] })).toBeUndefined();
	});
	it("says whether there are inputs a held result may have been given", () => {
		const takes = (inputSchema: object) => appToolOf(tool({ inputSchema, _meta: { ui: { resourceUri: "ui://a/b" } } }))?.takesInput;
		expect(takes({ type: "object", properties: {} })).toBe(false);
		expect(takes({ type: "object", properties })).toBe(true);
	});
});
