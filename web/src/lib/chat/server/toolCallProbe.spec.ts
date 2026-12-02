// Alpha offers a chat model only when its provider returns real tool calls, and runs every model that
// does on the native tool path. The verdicts are the checked-in probe results
// (config/tool-call-probe.json, written by deploy/tool-call-probe.sh), so these read the real file.
import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/config", () => {
	const config = new Proxy({} as Record<string, string>, { get: () => "" });
	return { config, ready: Promise.resolve() };
});
vi.mock("./logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const { selectAllowedModels, toModelConfigs } = await import("./modelsCatalog");
const { resolveHarness } = await import("./harness");
type CatalogEntry = import("./models").CatalogEntry;

// A gateway's /models: ids only, no providers, so no tool field to read.
const listed = (...ids: string[]) => ids.map((id) => ({ id }) as CatalogEntry);
const offered = (spec: string, ...ids: string[]) => selectAllowedModels(listed(...ids), spec).map((m) => m.id);
const shape = (id: string) =>
	toModelConfigs(listed(id), { baseURL: "https://gateway.example/v1", isHFRouter: false, multimodalEnabled: false })[0];

// What a turn on this gateway model plans: its supportsTools as the registry shapes it.
const planFor = (id: string) => resolveHarness({ id, supportsTools: shape(id).supportsTools });

describe("a model whose provider returned tool calls on 5 of 5 probes runs the native tool path", () => {
	it("a passing model with no harness row reads supportsTools true and plans native", () => {
		expect(shape("mistralai/ministral-8b-2512").supportsTools).toBe(true);
		expect(planFor("mistralai/ministral-8b-2512")).toMatchObject({ kind: "native", retrieval: "tools" });
	});

	it("Qwen SEA-LION v4 32B, under the gateway's own casing, plans native", () => {
		expect(planFor("aisingapore/Qwen-SEA-LION-v4-32B-IT")).toMatchObject({ kind: "native", retrieval: "tools" });
	});

	it("Medium 3.5 under the gateway's name for it reads Medium's row and plans native", () => {
		expect(planFor("mistralai/mistral-medium-3-5")).toMatchObject({ kind: "native", retrieval: "tools" });
	});
});

describe("a model whose provider returned no tool call is offered by no deployment", () => {
	const gateway = [
		"mistralai/mistral-medium-3-5",
		"aisingapore/Gemma-SEA-LION-v4-27B-IT",
		"Qwen/Qwen3.5-122B-A10B",
		"Qwen/Qwen3.8-27B",
		"swiss-ai/apertus-8b-instruct",
	];

	it("a dropped model is not offered even when the provider lists it", () => {
		expect(offered("*", ...gateway)).toEqual(["mistralai/mistral-medium-3-5"]);
	});

	it("nor when an allowlist names it", () => {
		expect(offered("aisingapore/Gemma-SEA-LION-v4-27B-IT,mistralai/mistral-medium-3-5", ...gateway)).toEqual([
			"mistralai/mistral-medium-3-5",
		]);
	});
});

describe("a model excluded beside the tool-call rule is offered by no deployment", () => {
	it("Apertus 1.0 70B is not offered although it called the tool 5 of 5", () => {
		expect(offered("*", "swiss-ai/apertus-70b-instruct", "swiss-ai/apertus-v1.5-70b")).toEqual([
			"swiss-ai/apertus-v1.5-70b",
		]);
		expect(
			offered("swiss-ai/apertus-70b-instruct,swiss-ai/apertus-v1.5-70b", "swiss-ai/apertus-70b-instruct", "swiss-ai/apertus-v1.5-70b")
		).toEqual(["swiss-ai/apertus-v1.5-70b"]);
	});
});

describe("the two exceptions are offered as they are", () => {
	it("Apertus 1.5 and the self-host's CPU model are still offered", () => {
		const ids = [
			"swiss-ai/apertus-v1.5-70b",
			"swiss-ai/apertus-v1.5-70b-thinking",
			"swiss-ai/apertus-v1.5-8b",
			"qwen2.5-0.5b-instruct",
		];
		expect(offered("*", ...ids)).toEqual(ids);
	});

	it("Apertus 1.5 keeps its scaffold and reads no tool support from the probe", () => {
		expect(shape("swiss-ai/apertus-v1.5-70b").supportsTools).toBe(false);
		expect(planFor("swiss-ai/apertus-v1.5-70b")).toMatchObject({ kind: "scaffolded", retrieval: "pipeline" });
	});
});
