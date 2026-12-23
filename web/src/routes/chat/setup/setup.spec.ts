import { describe, expect, it } from "vitest";
import { load } from "./+page.server";
import * as builtin from "./local/+server";
import * as ollama from "./ollama/+server";
import * as save from "./save/+server";
import * as service from "./service/+server";

// The specs run with an ordinary build's constants, as a deployment does.
describe("the desktop app's model page on a deployment", () => {
	const event = () => ({ request: new Request("http://alpha.example/setup", { method: "POST", body: "{}" }) }) as never;

	it.each([
		["the page", () => load(event())],
		["Ollama's state", () => ollama.GET()],
		["the models it can run", () => builtin.GET()],
		["downloading or deleting one", () => builtin.POST(event())],
		["listing a service's models", () => service.POST(event())],
		["saving", () => save.POST(event())],
	])("answers 404 for %s", async (_name, call) => {
		await expect((async () => call())()).rejects.toMatchObject({ status: 404 });
	});
});
