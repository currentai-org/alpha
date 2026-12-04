// One structured Anthropic call for the scripts that ask a model for a verdict. The reply's shape is
// enforced by output_config.format, since Opus and Sonnet 5.5 refuse a forced tool_choice (HTTP 400). The system prompt carries cache_control: it is the same on every call in a run.

/**
 * A `call(user)` bound to one system prompt and one JSON schema, resolving to the parsed object.
 * Logs time to first byte, total time and token use through `log`. A 429, a 5xx or a network error is
 * tried again up to `retries` times, waiting 5 s, then 10 s.
 * `effort` ("low" | "medium" | "high" | "xhigh" | "max") is sent as output_config.effort; left unset, the
 * field is omitted and the model's own default applies.
 * @param {{apiKey: string, model: string, system: string, schema: object, maxTokens?: number, effort?: string,
 *          timeoutMs?: number, retries?: number, fetchImpl?: typeof fetch, log?: (line: string) => void}} opts
 */
export function createJsonCall({
	apiKey,
	model,
	system,
	schema,
	maxTokens = 800,
	effort,
	timeoutMs = 90000,
	retries = 0,
	fetchImpl = fetch,
	log = () => {},
}) {
	if (!apiKey) throw new Error("createJsonCall needs an Anthropic API key");
	async function call(user, label = "") {
		const started = performance.now();
		const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
			body: JSON.stringify({
				model,
				max_tokens: maxTokens,
				system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
				output_config: { format: { type: "json_schema", schema }, ...(effort ? { effort } : {}) },
				messages: [{ role: "user", content: user }],
			}),
			signal: AbortSignal.timeout(timeoutMs),
		});
		const ttfb = performance.now() - started;
		const text = await res.text();
		if (!res.ok) throw Object.assign(new Error(`Anthropic API ${res.status}: ${text}`), { status: res.status });
		const body = JSON.parse(text);
		const u = body.usage ?? {};
		log(
			`${label || model}: ttfb ${Math.round(ttfb)}ms, total ${Math.round(performance.now() - started)}ms, in ${u.input_tokens ?? "?"} (cache read ${u.cache_read_input_tokens ?? 0}), out ${u.output_tokens ?? "?"}`
		);
		const reply = (body.content ?? []).find((b) => b.type === "text");
		if (!reply) throw new Error(`${label || model}: the model returned no text (stop_reason ${body.stop_reason})`);
		if (body.stop_reason === "max_tokens") throw new Error(`${label || model}: hit max_tokens (${maxTokens})`);
		return JSON.parse(reply.text);
	}
	return async function callWithRetry(user, label = "") {
		for (let attempt = 0; ; attempt++) {
			try {
				return await call(user, label);
			} catch (err) {
				const transient =
					err.status === undefined
						? err.name === "TypeError" || err.name === "TimeoutError"
						: err.status === 429 || err.status >= 500;
				if (!transient || attempt >= retries) throw err;
				log(`${label || model}: ${err.message}; retrying`);
				await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
			}
		}
	};
}
