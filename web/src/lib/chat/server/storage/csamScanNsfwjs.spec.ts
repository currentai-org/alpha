// The `nsfwjs` provider through scanCsamHash: what config selects it, how it reads each classifier
// answer, and that every answer it cannot read refuses the file. fetch is mocked; csamScanNsfwjs.ts's
// header lists the response shapes.
import { describe, it, expect, vi, beforeEach } from "vitest";

const cfg: Record<string, string> = {};
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));

const logMock = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock("$lib/chat/server/logger", () => ({ logger: logMock }));

const fetchMock = vi.fn();

const prediction = (porn: number, hentai = 0, sexy = 0) =>
	new Response(
		JSON.stringify({
			prediction: [
				{ className: "Neutral", probability: Math.max(0, 1 - porn - hentai - sexy) },
				{ className: "Drawing", probability: 0 },
				{ className: "Sexy", probability: sexy },
				{ className: "Hentai", probability: hentai },
				{ className: "Porn", probability: porn },
			],
		}),
		{ status: 200 }
	);

beforeEach(() => {
	for (const k of Object.keys(cfg)) delete cfg[k];
	cfg.CSAM_SCAN_PROVIDER = "nsfwjs";
	cfg.CSAM_SCAN_BASE_URL = "http://image-screen:3333/";
	fetchMock.mockReset();
	vi.resetModules();
	vi.stubGlobal("fetch", fetchMock);
});

const scan = async () => {
	const { scanCsamHash } = await import("./csamScan");
	return scanCsamHash(new Blob([new Uint8Array([0xff, 0xd8])], { type: "image/jpeg" }), "a.jpg", { retryDelayMs: 0 });
};

describe("nsfwjs provider — an explicit picture is refused as explicit, never as a CSAM match", () => {
	it("posts the raw bytes to /classify and answers explicit with the classifier's score", async () => {
		fetchMock.mockResolvedValue(prediction(0.9));
		await expect(scan()).resolves.toEqual({ status: "explicit", provider: "nsfwjs", score: 0.9 });
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("http://image-screen:3333/classify");
		expect(init.headers["Content-Type"]).toBe("application/octet-stream");
		expect(init.body).toBeInstanceOf(Blob);
	});

	it("sums Porn and Hentai, so a picture split between them is still explicit", async () => {
		fetchMock.mockResolvedValue(prediction(0.3, 0.3));
		await expect(scan()).resolves.toMatchObject({ status: "explicit" });
	});

	it("takes a neutral or merely suggestive picture as clean", async () => {
		fetchMock.mockResolvedValue(prediction(0.1, 0.05, 0.8));
		await expect(scan()).resolves.toEqual({ status: "clean" });
	});

	it("scanRefuses is true for explicit and match, false for clean and unscanned", async () => {
		const { scanRefuses } = await import("./csamScan");
		expect(scanRefuses({ status: "explicit", provider: "nsfwjs", score: 1 })).toBe(true);
		expect(scanRefuses({ status: "match", bankName: "b", bankContentId: 1, distance: "0" })).toBe(true);
		expect(scanRefuses({ status: "clean" })).toBe(false);
		expect(scanRefuses({ status: "unscanned", reason: "no-scanner" })).toBe(false);
	});
});

describe("nsfwjs provider — fails closed on every answer it cannot read", () => {
	it("refuses on a 400 invalid image, a 500 and a 401, one call each", async () => {
		const { CsamScannerUnreachableError } = await import("./csamScan");
		for (const res of [
			new Response(JSON.stringify({ error: "invalid image" }), { status: 400 }),
			new Response("boom", { status: 500 }),
			new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
		]) {
			fetchMock.mockReset().mockResolvedValue(res);
			await expect(scan()).rejects.toBeInstanceOf(CsamScannerUnreachableError);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		}
	});

	it("refuses on a 200 with no prediction, an empty one, or a non-numeric probability", async () => {
		const { CsamScannerUnreachableError } = await import("./csamScan");
		for (const body of [{}, { prediction: [] }, { prediction: [{ className: "Porn", probability: "high" }] }, "not json"]) {
			fetchMock.mockReset().mockResolvedValue(new Response(typeof body === "string" ? body : JSON.stringify(body)));
			await expect(scan()).rejects.toBeInstanceOf(CsamScannerUnreachableError);
		}
	});

	it("fails closed when Porn or Hentai is missing, a probability is outside [0, 1], or a class repeats", async () => {
		const { CsamScannerUnreachableError } = await import("./csamScan");
		const malformed = [
			// Missing both explicit classes (e.g. an unrelated classifier's response)
			{ prediction: [{ className: "Neutral", probability: 1 }] },
			// Missing Hentai
			{
				prediction: [
					{ className: "Neutral", probability: 0.9 },
					{ className: "Porn", probability: 0.1 },
				],
			},
			// Missing Porn
			{
				prediction: [
					{ className: "Neutral", probability: 0.9 },
					{ className: "Hentai", probability: 0.1 },
				],
			},
			// Negative probability canceling out an explicit score
			{
				prediction: [
					{ className: "Porn", probability: 0.9 },
					{ className: "Hentai", probability: -0.8 },
				],
			},
			// Probability above 1
			{
				prediction: [
					{ className: "Porn", probability: 1.2 },
					{ className: "Hentai", probability: 0 },
				],
			},
			// Duplicate class names (case-insensitive)
			{
				prediction: [
					{ className: "Porn", probability: 0.1 },
					{ className: "porn", probability: 0.1 },
					{ className: "Hentai", probability: 0 },
				],
			},
		];
		for (const body of malformed) {
			fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify(body)));
			await expect(scan()).rejects.toBeInstanceOf(CsamScannerUnreachableError);
		}
	});

	it("refuses when the screen cannot be reached twice in a row, and takes a 503 then a clean answer", async () => {
		const { CsamScannerUnreachableError } = await import("./csamScan");
		fetchMock.mockRejectedValue(new TypeError("fetch failed"));
		await expect(scan()).rejects.toBeInstanceOf(CsamScannerUnreachableError);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		fetchMock.mockReset().mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(prediction(0));
		await expect(scan()).resolves.toEqual({ status: "clean" });
	});

	it("sends CSAM_SCAN_TOKEN as a bearer when set, and none when not", async () => {
		fetchMock.mockImplementation(async () => prediction(0));
		await scan();
		expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined();
		cfg.CSAM_SCAN_TOKEN = "t0ken";
		await scan();
		expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe("Bearer t0ken");
	});
});
