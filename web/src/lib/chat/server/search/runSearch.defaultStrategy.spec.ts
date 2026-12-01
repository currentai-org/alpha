import { describe, it, expect, vi, beforeEach } from "vitest";

// decideWebSearch on a deployment that sets no PUBLIC_SEARCH_TRIGGER, which is every self-host .env.
// The completion classifier (classifySearchNeed) and generateFromDefaultEndpoint run for real; only
// the task model's endpoint, the provider, is faked. On a scaffolded turn the answering model is
// never offered web_search, so this decision is the only way the turn searches at all.
const h = vi.hoisted(() => ({ endpoint: vi.fn() }));

vi.mock("$lib/chat/server/models", () => {
	const task = { id: "task-model", name: "task-model", getEndpoint: async () => h.endpoint };
	return { models: [task], defaultModel: task, taskModel: task };
});
vi.mock("$lib/chat/server/tuning", () => ({ getTuning: async () => ({}) }));
// The engines and the query rewrite are not under test: nothing here runs a search, only decides one.
vi.mock("./openSearch", () => ({ retrieveWeb: vi.fn(), numberWebSources: vi.fn() }));
vi.mock("./queryRewrite", () => ({ contextualizeQuery: vi.fn(async (q: string) => q) }));

import { decideWebSearch } from "./runSearch";

function providerAnswers(text: string) {
	return async function* () {
		yield { token: { text }, generated_text: text };
	};
}

describe("with no search strategy configured, a model decides whether an Auto turn searches", () => {
	beforeEach(() => h.endpoint.mockReset());

	it("searches a current-events question the classifier says needs the web, though the recency regex reads it as a coding question", async () => {
		h.endpoint.mockImplementation(providerAnswers("yes"));
		const d = await decideWebSearch("What changed in the latest Linux kernel release? Cite sources.", undefined);
		expect(d).toMatchObject({ search: true, decider: "completion", fallback: undefined });
		expect(h.endpoint).toHaveBeenCalledTimes(1);
	});

	it("searches the same question asked in French, which no English word list matches", async () => {
		h.endpoint.mockImplementation(providerAnswers("yes"));
		const d = await decideWebSearch(
			"Qu'est-ce qui a changé dans la dernière version du noyau Linux ? Cite tes sources.",
			undefined
		);
		expect(d).toMatchObject({ search: true, decider: "completion" });
		expect(h.endpoint).toHaveBeenCalledTimes(1);
	});

	it("does not search when the classifier says the question needs nothing current", async () => {
		h.endpoint.mockImplementation(providerAnswers("no"));
		const d = await decideWebSearch("Explain what an operating system kernel does.", undefined);
		expect(d).toMatchObject({ search: false, decider: "completion", fallback: undefined });
	});
});
