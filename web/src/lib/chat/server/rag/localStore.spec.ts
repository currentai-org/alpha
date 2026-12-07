import { describe, it, expect, vi, beforeEach } from "vitest";

const logError = vi.fn();
const logWarn = vi.fn();
const logInfo = vi.fn();
vi.mock("$lib/chat/server/logger", () => ({
	logger: { error: logError, warn: logWarn, info: logInfo },
}));

// Every test dynamically imports localStore AFTER its own vi.doMock calls, with modules reset in
// between — the model-identity/empty-index/dim-mismatch cases each need a DIFFERENT env/data shape,
// and a single top-level vi.mock would apply file-wide and make the other branches unreachable. This
// also gives each test a fresh copy of the module-level warnedEmptyIndex flag and re-embedded catalog
// (the warn-once-per-process state), which a shared module instance would leak across tests.
beforeEach(() => {
	logError.mockClear();
	logWarn.mockClear();
	logInfo.mockClear();
	// vi.doMock registrations OUTLIVE vi.resetModules() — it only clears the cached module instances,
	// not which mock factory the next import of a given specifier resolves to. Without unmocking here,
	// one test's vi.doMock("./env", ...) silently keeps applying to every later test's fresh import.
	vi.doUnmock("./env");
	vi.doUnmock("./data/rag-index.json");
	vi.doUnmock("./catalogEntitiesFile");
	vi.doUnmock("./embed");
	vi.resetModules();
});

describe("localStore — model-identity guard", () => {
	it("the committed index is non-empty (sanity)", async () => {
		const { localStoreReady } = await import("./localStore");
		expect(localStoreReady()).toBe(true);
	});

	// The committed index was built with all-MiniLM-L6-v2. Under another active model (a self-host's own
	// embedder) the catalog's chunk text is re-embedded once through that embedder, and queries rank
	// against those vectors only, never against the index's.
	type Entity = { id: string; source: string; title: string; url?: string; text: string; vector: number[] };
	function otherModel(embedTexts: ReturnType<typeof vi.fn>, query: number[], entities: Entity[] = []) {
		vi.doMock("./catalogEntitiesFile", () => ({
			readCatalogEntities: async () => ({ model: "m", dim: 3, builtAt: "", publishedAt: null, chunks: entities }),
		}));
		vi.doMock("./env", async (importOriginal) => {
			const actual = await importOriginal<typeof import("./env")>();
			return { ...actual, embeddingModel: () => "some/other-embedding-model", localMinScore: () => 0.1, localTopK: () => 5, ragEnabled: () => true };
		});
		vi.doMock("./data/rag-index.json", () => ({
			default: {
				model: "m",
				dim: 3,
				builtAt: "2026-01-01T00:00:00Z",
				chunks: [
					{ id: "a", source: "project", title: "A", text: "alpha", vector: [1, 0, 0] },
					{ id: "b", source: "project", title: "B", text: "beta", vector: [0, 1, 0] },
				],
			},
		}));
		vi.doMock("./embed", async (importOriginal) => ({
			...(await importOriginal<typeof import("./embed")>()),
			embedText: vi.fn().mockResolvedValue(query),
			embedTexts,
		}));
	}

	it("re-embeds the catalog once under another active model and ranks queries against the new vectors", async () => {
		// The new vectors swap the two chunks' positions: a query at [1,0] must find B, which the
		// index's own vectors would never return for it.
		const embedTexts = vi.fn().mockResolvedValue([[0, 1], [1, 0]]);
		otherModel(embedTexts, [1, 0]);
		const { queryLocalStore, listLocalCatalog } = await import("./localStore");

		const [top] = await queryLocalStore("first question");
		expect(top).toMatchObject({ title: "B" });
		expect(embedTexts).toHaveBeenCalledWith(["alpha", "beta"]);
		expect(logInfo).toHaveBeenCalledWith(
			expect.objectContaining({ chunks: 2, indexModel: "m", activeModel: "some/other-embedding-model", dim: 2 }),
			expect.stringMatching(/re-embedded/)
		);
		expect(logError).not.toHaveBeenCalled();

		await queryLocalStore("second question");
		expect(embedTexts).toHaveBeenCalledTimes(1);
		expect(listLocalCatalog().served).toBe(true);
	});

	it("skips the catalog for the turn and tries again next turn when re-embedding fails", async () => {
		const embedTexts = vi.fn().mockResolvedValueOnce(null).mockResolvedValue([[1, 0], [0, 1]]);
		otherModel(embedTexts, [1, 0]);
		const { queryLocalStore, listLocalCatalog } = await import("./localStore");

		await expect(queryLocalStore("while the embedder loads")).resolves.toEqual([]);
		expect(logWarn).toHaveBeenCalledWith(expect.objectContaining({ chunks: 2 }), expect.stringMatching(/failed/));
		expect(listLocalCatalog().served).toBe(false);

		const [top] = await queryLocalStore("once it is up");
		expect(top).toMatchObject({ title: "A" });
		expect(embedTexts).toHaveBeenCalledTimes(2);
	});

	it("re-embeds at boot, so the first question finds the vectors ready", async () => {
		const embedTexts = vi.fn().mockResolvedValue([[1, 0], [0, 1]]);
		otherModel(embedTexts, [1, 0]);
		const { prepareLocalCatalog, queryLocalStore } = await import("./localStore");

		prepareLocalCatalog();
		expect(embedTexts).toHaveBeenCalledTimes(1);
		await queryLocalStore("first question");
		expect(embedTexts).toHaveBeenCalledTimes(1);
	});
});

describe("localStore — catalog entity chunks under another active model", () => {
	// A product page the authored chunks know nothing about: under the index's model it is ranked from the
	// file's vectors; under a self-host's own embedder it is re-embedded in the background, in batches.
	const entities = Array.from({ length: 70 }, (_, i) => ({
		id: `product:p${i}`,
		source: "catalog",
		title: `Product ${i}`,
		url: `/product/p${i}`,
		text: `product ${i}`,
		vector: [0, 0, 1],
	}));
	function setUp(embedTexts: ReturnType<typeof vi.fn>) {
		vi.doMock("./env", async (importOriginal) => {
			const actual = await importOriginal<typeof import("./env")>();
			return { ...actual, embeddingModel: () => "some/other-embedding-model", localMinScore: () => 0.1, localTopK: () => 5, ragEnabled: () => true };
		});
		vi.doMock("./data/rag-index.json", () => ({
			default: {
				model: "m",
				dim: 3,
				builtAt: "2026-01-01T00:00:00Z",
				chunks: [{ id: "a", source: "project", title: "A", text: "alpha", vector: [1, 0, 0] }],
			},
		}));
		vi.doMock("./catalogEntitiesFile", () => ({
			readCatalogEntities: async () => ({ model: "m", dim: 3, builtAt: "", publishedAt: null, chunks: entities }),
		}));
		vi.doMock("$lib/chat/server/chat/generationGate", () => ({ turnActive }));
		vi.doMock("./embed", async (importOriginal) => ({
			...(await importOriginal<typeof import("./embed")>()),
			// The query lands on product 42 in the new space; everything else points away from it.
			embedText: vi.fn().mockResolvedValue([0, 1]),
			embedTexts,
		}));
	}
	let turnActive = vi.fn(() => false);
	beforeEach(() => {
		turnActive = vi.fn(() => false);
		vi.doUnmock("$lib/chat/server/chat/generationGate");
	});
	const vectorsFor = async (texts: string[]) => texts.map((t) => (t === "product 42" ? [0, 1] : [1, 0]));
	const settle = () => new Promise((r) => setTimeout(r, 0));

	it("re-embeds the entity chunks after the catalog, one batch of 32 at a time, and then ranks a product question onto its page", async () => {
		let inFlight = 0;
		let most = 0;
		const embedTexts = vi.fn(async (texts: string[]) => {
			most = Math.max(most, ++inFlight);
			await settle();
			inFlight--;
			return vectorsFor(texts);
		});
		setUp(embedTexts);
		const { prepareLocalCatalog, queryLocalStore } = await import("./localStore");

		prepareLocalCatalog();
		await vi.waitFor(() =>
			expect(logInfo).toHaveBeenCalledWith(
				expect.objectContaining({ chunks: 70, activeModel: "some/other-embedding-model", dim: 2 }),
				expect.stringMatching(/entity chunks re-embedded/)
			)
		);
		const sizes = embedTexts.mock.calls.slice(1).map(([texts]) => texts.length);
		expect(sizes).toEqual([32, 32, 6]);
		expect(most).toBe(1);

		const sources = await queryLocalStore("what is product 42?");
		expect(sources[0]).toMatchObject({ title: "Product 42", url: "/product/p42" });
	});

	it("answers from the authored chunks alone while the entities are still being re-embedded", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const embedTexts = vi.fn(async (texts: string[]) => {
			if (texts[0] !== "alpha") await gate;
			return vectorsFor(texts);
		});
		setUp(embedTexts);
		const { prepareLocalCatalog, queryLocalStore } = await import("./localStore");

		prepareLocalCatalog();
		await vi.waitFor(() => expect(embedTexts).toHaveBeenCalledTimes(2));
		const sources = await queryLocalStore("what is product 42?");
		expect(sources.map((s) => s.title)).not.toContain("Product 42");
		release();
	});

	it("starts no entity batch while a turn is running, and goes on once it ends", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] });
		try {
			let busy = true;
			turnActive = vi.fn(() => busy);
			const embedTexts = vi.fn(vectorsFor);
			setUp(embedTexts);
			const { prepareLocalCatalog } = await import("./localStore");

			prepareLocalCatalog();
			await vi.advanceTimersByTimeAsync(5_000);
			expect(embedTexts).toHaveBeenCalledTimes(1); // the 63 authored chunks only
			busy = false;
			await vi.advanceTimersByTimeAsync(1_000);
			await vi.waitFor(() =>
				expect(logInfo).toHaveBeenCalledWith(
					expect.objectContaining({ chunks: 70, waitedForTurnsMs: expect.any(Number) }),
					expect.stringMatching(/entity chunks re-embedded/)
				)
			);
			expect(embedTexts).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it("drops a failed attempt and starts again on the next retrieval", async () => {
		const embedTexts = vi
			.fn()
			.mockImplementationOnce(vectorsFor)
			.mockResolvedValueOnce(null)
			.mockImplementation(vectorsFor);
		setUp(embedTexts);
		const { prepareLocalCatalog, queryLocalStore } = await import("./localStore");

		prepareLocalCatalog();
		await vi.waitFor(() =>
			expect(logWarn).toHaveBeenCalledWith(expect.objectContaining({ done: 0, chunks: 70 }), expect.stringMatching(/entity chunks .* failed/))
		);
		await queryLocalStore("first");
		await vi.waitFor(() => expect(logInfo).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/entity chunks re-embedded/)));
		const [top] = await queryLocalStore("what is product 42?");
		expect(top).toMatchObject({ url: "/product/p42" });
	});
});

describe("localStore — empty index", () => {
	it("returns [] and logs once per process when the committed index has no chunks", async () => {
		vi.doMock("./data/rag-index.json", () => ({
			default: { model: "m", dim: 3, builtAt: "2026-01-01T00:00:00Z", chunks: [] },
		}));
		const { queryLocalStore } = await import("./localStore");

		await expect(queryLocalStore("anything")).resolves.toEqual([]);
		expect(logError).toHaveBeenCalledTimes(1);
		expect(logError.mock.calls[0][1]).toMatch(/index is empty/i);

		await queryLocalStore("something else");
		expect(logError).toHaveBeenCalledTimes(1); // warn-once, same as the model-mismatch branch
	});
});

describe("localStore — per-query embedding failures", () => {
	it("warns (not error — a live per-call event, not a static config fact) when the query embedding call fails", async () => {
		vi.doMock("./embed", () => ({ embedText: vi.fn().mockResolvedValue(null) }));
		const { queryLocalStore } = await import("./localStore");

		await expect(queryLocalStore("anything")).resolves.toEqual([]);
		expect(logWarn).toHaveBeenCalledTimes(1);
		expect(String(logWarn.mock.calls[0][0])).toMatch(/embedding failed/i);
	});

	it("warns when the query embedding's dimension does not match the index", async () => {
		vi.doMock("./embed", () => ({ embedText: vi.fn().mockResolvedValue([0.1, 0.2]) }));
		const { queryLocalStore } = await import("./localStore");

		await expect(queryLocalStore("anything")).resolves.toEqual([]);
		expect(logWarn).toHaveBeenCalledTimes(1);
		expect(logWarn.mock.calls[0][1]).toMatch(/dimension does not match/i);
		expect(logWarn.mock.calls[0][0]).toMatchObject({ queryDim: 2 });
	});
});

describe("localStore — catalog entity chunks", () => {
	// A three-dimension index with one category chunk and an entity file with one product, so the
	// query vector decides which one ranks first.
	function mockStore(entityModel: string) {
		vi.doMock("./env", async (importOriginal) => {
			const actual = await importOriginal<typeof import("./env")>();
			return { ...actual, embeddingModel: () => "m", localMinScore: () => 0.1, localTopK: () => 5 };
		});
		vi.doMock("./data/rag-index.json", () => ({
			default: {
				model: "m",
				dim: 3,
				builtAt: "2026-01-01T00:00:00Z",
				chunks: [{ id: "category:x", source: "categories", title: "A category", text: "c", vector: [0, 1, 0] }],
			},
		}));
		vi.doMock("./catalogEntitiesFile", () => ({
			readCatalogEntities: async () => ({
				model: entityModel,
				dim: 3,
				builtAt: "2026-01-01T00:00:00Z",
				publishedAt: null,
				chunks: [
					{
						id: "product:apertus",
						source: "catalog",
						title: "Apertus",
						url: "/product/apertus",
						text: "Apertus (by Swiss AI Initiative), catalog entry under Base models: an open LLM.",
						vector: [1, 0, 0],
					},
				],
			}),
		}));
		vi.doMock("./embed", async (importOriginal) => ({
			...(await importOriginal<typeof import("./embed")>()),
			embedText: vi.fn().mockResolvedValue([1, 0, 0]),
		}));
	}

	it("cites the catalog product a query is nearest with a link to that product's page", async () => {
		mockStore("m");
		const { queryLocalStore } = await import("./localStore");

		const [top] = await queryLocalStore("what is apertus");
		expect(top).toMatchObject({ title: "Apertus", url: "/product/apertus" });
	});

	it("leaves entity chunks out of the ranking, and says so, when they were embedded with another model", async () => {
		mockStore("some/other-embedding-model");
		const { queryLocalStore } = await import("./localStore");

		const results = await queryLocalStore("what is apertus");
		expect(results.map((r) => r.url)).not.toContain("/product/apertus");
		expect(logInfo).toHaveBeenCalledWith(expect.objectContaining({ usable: false }), expect.any(String));
	});
});

describe("localStore — authored and catalog chunks rank in separate top-Ks", () => {
	// Six catalog entities all nearer the query than the one authored chunk. Ranked as one pool with
	// K=5, the authored chunk is sixth and never returned.
	it("returns the nearest authored chunk even when more than K catalog entities outscore it", async () => {
		vi.doMock("./env", async (importOriginal) => {
			const actual = await importOriginal<typeof import("./env")>();
			return { ...actual, embeddingModel: () => "m", localMinScore: () => 0.1, localTopK: () => 5 };
		});
		vi.doMock("./data/rag-index.json", () => ({
			default: {
				model: "m",
				dim: 2,
				builtAt: "2026-01-01T00:00:00Z",
				chunks: [{ id: "project:about", source: "project", title: "AI Potluck", text: "about us", vector: [0.6, 0.8] }],
			},
		}));
		vi.doMock("./catalogEntitiesFile", () => ({
			readCatalogEntities: async () => ({
				model: "m",
				dim: 2,
				builtAt: "2026-01-01T00:00:00Z",
				publishedAt: null,
				chunks: Array.from({ length: 6 }, (_, i) => ({
					id: `product:p${i}`,
					source: "catalog",
					title: `Product ${i}`,
					url: `/product/p${i}`,
					text: `Product ${i} (by Someone), catalog entry under X: a product.`,
					vector: [1, 0.01 * i],
				})),
			}),
		}));
		vi.doMock("./embed", async (importOriginal) => ({
			...(await importOriginal<typeof import("./embed")>()),
			embedText: vi.fn().mockResolvedValue([1, 0]),
		}));
		const { queryLocalStore } = await import("./localStore");

		const results = await queryLocalStore("who runs this");
		expect(results.map((r) => r.title)).toContain("AI Potluck");
		// Five catalog entities still come back alongside it, ordered by score with it.
		expect(results.filter((r) => r.url?.startsWith("/product/"))).toHaveLength(5);
		expect(results.map((r) => r.score)).toEqual([...results.map((r) => r.score)].sort((a, b) => (b ?? 0) - (a ?? 0)));
	});
});
