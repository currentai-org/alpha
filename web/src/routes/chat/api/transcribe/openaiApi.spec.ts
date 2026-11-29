import { describe, it, expect, vi, beforeEach } from "vitest";

const configValues: Record<string, string> = {};
vi.mock("$lib/chat/server/config", () => ({
	config: new Proxy(
		{ get: (k: string) => configValues[k] },
		{ get: (target, k: string) => (k === "get" ? target.get : configValues[k]) }
	),
}));

const firstKeyMock = vi.fn(() => "hf-token");
vi.mock("$lib/chat/server/env/firstKey", () => ({ firstKey: firstKeyMock }));
vi.mock("$lib/chat/server/logger", () => ({
	logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("$lib/chat/server/dictationMode", () => ({ dictationEnabled: vi.fn(() => true) }));
vi.mock("$lib/chat/server/chat/rateLimit", () => ({ enforceRequestRateLimits: vi.fn(async () => {}) }));

const audio = new Uint8Array([1, 2, 3, 4, 5]);

async function post(contentType = "audio/webm;codecs=opus") {
	const { POST } = await import("./+server");
	return POST({
		request: new Request("http://localhost/chat/api/transcribe", {
			method: "POST",
			headers: { "content-type": contentType },
			body: audio,
		}),
		locals: { sessionId: "sess-1" } as App.Locals,
		getClientAddress: () => "203.0.113.7",
	} as Parameters<typeof POST>[0]);
}

function stubUpstream(text = "hello there") {
	const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
		new Response(JSON.stringify({ text }), { status: 200 })
	);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

beforeEach(() => {
	vi.resetModules();
	vi.unstubAllGlobals();
	firstKeyMock.mockClear();
	for (const k of Object.keys(configValues)) delete configValues[k];
	Object.assign(configValues, {
		TRANSCRIPTION_API: "openai",
		TRANSCRIPTION_BASE_URL: "http://transcribe:8080/v1/",
		TRANSCRIPTION_MODEL: "whisper-1",
		HF_BILL_TO: "some-org",
	});
});

// A self-host's whisper.cpp server speaks the OpenAI shape: the recording as a multipart `file`,
// the model as a form field, and `{text}` back. It needs no Hugging Face token.
describe("POST /chat/api/transcribe with TRANSCRIPTION_API=openai", () => {
	it("posts the recording as a multipart file to TRANSCRIPTION_BASE_URL/audio/transcriptions and returns its text", async () => {
		const fetchMock = stubUpstream("hello there");
		const res = await post();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ text: "hello there" });

		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("http://transcribe:8080/v1/audio/transcriptions");
		const form = init.body as FormData;
		expect(form).toBeInstanceOf(FormData);
		expect(form.get("model")).toBe("whisper-1");
		expect(form.get("response_format")).toBe("json");
		const file = form.get("file") as File;
		expect(file.name).toBe("recording.webm");
		expect(new Uint8Array(await file.arrayBuffer())).toEqual(audio);
	});

	it("sends no Authorization or bill-to header and never resolves the Hugging Face token when TRANSCRIPTION_API_KEY is unset", async () => {
		const fetchMock = stubUpstream();
		await post();
		const headers = new Headers(fetchMock.mock.calls[0][1].headers);
		expect(headers.has("authorization")).toBe(false);
		expect(headers.has("x-hf-bill-to")).toBe(false);
		expect(firstKeyMock).not.toHaveBeenCalled();
	});

	it("sends TRANSCRIPTION_API_KEY as the bearer when it is set", async () => {
		configValues.TRANSCRIPTION_API_KEY = "local-key";
		const fetchMock = stubUpstream();
		await post();
		expect(new Headers(fetchMock.mock.calls[0][1].headers).get("authorization")).toBe("Bearer local-key");
	});

	it("refuses with 503 and calls no server when TRANSCRIPTION_BASE_URL is unset", async () => {
		delete configValues.TRANSCRIPTION_BASE_URL;
		const fetchMock = stubUpstream();
		await expect(post()).rejects.toMatchObject({ status: 503 });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("names a WAV upload recording.wav", async () => {
		const fetchMock = stubUpstream();
		await post("audio/wav");
		expect(((fetchMock.mock.calls[0][1].body as FormData).get("file") as File).name).toBe("recording.wav");
	});
});

describe("POST /chat/api/transcribe with TRANSCRIPTION_API unset", () => {
	it("keeps Hugging Face's shape: raw audio to TRANSCRIPTION_BASE_URL/TRANSCRIPTION_MODEL with the HF bearer", async () => {
		delete configValues.TRANSCRIPTION_API;
		configValues.TRANSCRIPTION_BASE_URL = "https://router.huggingface.co/hf-inference/models";
		configValues.TRANSCRIPTION_MODEL = "openai/whisper-large-v3";
		const fetchMock = stubUpstream();
		await post();
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://router.huggingface.co/hf-inference/models/openai/whisper-large-v3");
		expect(init.body).toBeInstanceOf(ArrayBuffer);
		expect(new Headers(init.headers).get("authorization")).toBe("Bearer hf-token");
	});
});

// SvelteKit exposes only the variables web/config/env-manifest.mjs declares (src/env.ts), so a key the
// route reads but the manifest lacks reads unset in a built image, while these mocked specs still pass.
describe("the transcribe route's settings in the env manifest", () => {
	it("declares TRANSCRIPTION_API and TRANSCRIPTION_API_KEY, so a built image can read them", async () => {
		const { allKeys } = await import("../../../../../config/env-manifest.mjs");
		const keys = allKeys() as string[];
		for (const key of ["TRANSCRIPTION_API", "TRANSCRIPTION_API_KEY", "TRANSCRIPTION_BASE_URL", "TRANSCRIPTION_MODEL"]) {
			expect(keys, key).toContain(key);
		}
	});
});
