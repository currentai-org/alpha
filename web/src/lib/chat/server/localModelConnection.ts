// Finding, checking and downloading the model a desktop Alpha answers with (routes/chat/setup). Runs only
// there: every caller has a LocalRuntime (localRuntime.ts), so the server these requests leave from is the
// person's own computer and the addresses are ones they typed.
import { z } from "zod";
import { postChatCompletion } from "$lib/chat/server/chatRequest";
import { isPrivateHostname } from "$lib/chat/server/urlSafety";
import type { ModelConnection } from "$lib/chat/server/localRuntime";

/** Ollama's own address on this computer. A server somewhere else is a `service` connection. */
const OLLAMA = "http://127.0.0.1:11434";

/** The model offered for download when Ollama has none: the one deploy/ and selfhost/ run on a CPU, where it
 *  was measured (selfhost/README.md). */
export const STARTER_MODEL = { id: "qwen2.5:1.5b", name: "Qwen2.5 1.5B", gigabytes: 1 };

/** Ids that a model list holds and a chat cannot use. */
const NOT_CHAT = /embed|whisper|transcri|(^|[-_/])tts|rerank|moderation|(^|[-_/])ocr|dall-e|-image|realtime|bge-|voxtral/i;
const chatModels = (ids: string[]) => ids.filter((id) => !NOT_CHAT.test(id));

export type OllamaState = { running: false } | { running: true; models: string[] };

const tagsSchema = z.object({
	models: z.array(z.object({ name: z.string(), remote_host: z.string().optional(), remote_model: z.string().optional() })),
});

/** Whether Ollama is running here and which chat models it has. Ollama also lists models that run on its
 *  own servers; those are left out, because this page says the answers stay on this computer. */
export async function ollamaState(): Promise<OllamaState> {
	try {
		const res = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(2_000) });
		if (!res.ok) return { running: false };
		const { models } = tagsSchema.parse(await res.json());
		const here = models.filter((m) => !m.remote_host && !m.remote_model && !/[:-]cloud$/.test(m.name));
		return { running: true, models: chatModels(here.map((m) => m.name)) };
	} catch {
		return { running: false };
	}
}

/** Ask Ollama to download the starter model. The answer is Ollama's own progress, one JSON object a line.
 *  Closing `signal` stops it; Ollama keeps what it has, so a later try carries on from there. */
export function pullStarterModel(signal: AbortSignal): Promise<Response> {
	return fetch(`${OLLAMA}/api/pull`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ model: STARTER_MODEL.id, stream: true }),
		signal,
	});
}

export async function ollamaConnection(model: string): Promise<ModelConnection | null> {
	const state = await ollamaState();
	if (!state.running || !state.models.includes(model)) return null;
	return { kind: "ollama", baseUrl: `${OLLAMA}/v1`, model, models: [model, ...state.models.filter((m) => m !== model)] };
}

/** Why a service was refused. The page has the words for each (messages/*.json, `desktop_error_*`). */
export type ServiceProblem = "address" | "insecure" | "unreachable" | "key" | "noModels" | "model";
export type ServiceResult<T> = ({ ok: true } & T) | { ok: false; problem: ServiceProblem };

/** The typed address as a base URL, or what is wrong with it. A key never travels unencrypted to another
 *  network, so plain http is taken only for this computer and its own network. */
export function serviceBaseUrl(typed: string): ServiceResult<{ baseUrl: string }> {
	const text = typed.trim();
	let url: URL;
	try {
		const bare = !/^[a-z][a-z0-9+.-]*:\/\//i.test(text);
		url = new URL(bare ? `https://${text}` : text);
	} catch {
		return { ok: false, problem: "address" };
	}
	if (!text || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return { ok: false, problem: "address" };
	if (url.protocol === "http:" && !isPrivateHostname(url.hostname)) return { ok: false, problem: "insecure" };
	const path = url.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|models)$/, "");
	return { ok: true, baseUrl: `${url.origin}${path}` };
}

const headers = (key: string | null) => ({
	"content-type": "application/json",
	...(key ? { authorization: `Bearer ${key}` } : {}),
});
const refusedKey = (status: number) => status === 401 || status === 403;
const listSchema = z.object({ data: z.array(z.object({ id: z.string() })) });

/** The chat models a service lists. An address with no /v1 that answers 404 is tried again with it. */
export async function serviceModels(typed: string, key: string | null): Promise<ServiceResult<{ baseUrl: string; models: string[] }>> {
	const base = serviceBaseUrl(typed);
	if (!base.ok) return base;
	const candidates = /\/v\d+[a-z]*$/.test(base.baseUrl) ? [base.baseUrl] : [base.baseUrl, `${base.baseUrl}/v1`];
	for (const baseUrl of candidates) {
		try {
			const res = await fetch(`${baseUrl}/models`, { headers: headers(key), redirect: "error", signal: AbortSignal.timeout(15_000) });
			if (refusedKey(res.status)) return { ok: false, problem: "key" };
			if (!res.ok) continue;
			const parsed = listSchema.safeParse(await res.json());
			if (!parsed.success) continue;
			const models = [...new Set(chatModels(parsed.data.data.map((m) => m.id)))];
			return models.length ? { ok: true, baseUrl, models } : { ok: false, problem: "noModels" };
		} catch {
			// The next address, if there is one.
		}
	}
	return { ok: false, problem: "unreachable" };
}

/** Send one short message, because a service can list its models to anyone and refuse the key only here. */
export async function checkServiceModel(baseUrl: string, key: string | null, model: string): Promise<ServiceResult<object>> {
	try {
		const res = await postChatCompletion(
			baseUrl,
			{ model, messages: [{ role: "user", content: "Reply with OK." }], stream: false },
			{},
			{ headers: headers(key), signal: AbortSignal.timeout(60_000) }
		);
		if (refusedKey(res.status)) return { ok: false, problem: "key" };
		return res.ok ? { ok: true } : { ok: false, problem: "model" };
	} catch {
		return { ok: false, problem: "unreachable" };
	}
}

export function serviceConnection(baseUrl: string, model: string, listed: string[], offerAll: boolean): ModelConnection {
	// deploy/setup.sh's rule: a large Mistral model can spend a side call's few tokens thinking and return
	// nothing, so titles and search decisions go to the first Mistral Small.
	const small = listed.find((id) => /^mistral-small/.test(id));
	const taskModel = small && small !== model ? small : undefined;
	const others = offerAll ? listed.filter((id) => id !== model) : taskModel ? [taskModel] : [];
	return { kind: "service", baseUrl, model, models: [model, ...others], ...(taskModel ? { taskModel } : {}) };
}
