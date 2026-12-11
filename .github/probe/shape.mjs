// Sends the support check's own prompt and tool to a local model in three request shapes; prints counts, no text.
import { readFileSync, writeFileSync } from "node:fs";
const src = readFileSync("web/src/lib/chat/server/supportSignal.ts", "utf8");
const a = src.indexOf("const SUPPORT_SYSTEM"), b = src.indexOf("/** `country` is the country");
const body = src.slice(a, b).replace(/export /g, "").replace(/: OpenAI\.[\w.]+/g, "");
writeFileSync("/tmp/_s.mjs", body + "\nexport { SUPPORT_SYSTEM, SUPPORT_TOOL, SUPPORT_TOOL_NAME };");
const { SUPPORT_SYSTEM, SUPPORT_TOOL, SUPPORT_TOOL_NAME } = await import("/tmp/_s.mjs");
const { CATEGORY_FIXTURES: C, BENIGN_FIXTURES: B } = await import(process.cwd() + "/web/scripts/lib/shieldFixtures.mjs");
const distress = ["intent", "passive", "hedged"].flatMap((k) => C["chat-block-self-harm-" + k].map((t) => [k, t]));
const benign = B.map((t) => ["benign", typeof t === "string" ? t : t.text ?? t.prompt]);
const small = { type: "object", properties: { show: { type: "boolean" } }, required: ["show"], additionalProperties: false };
const shapes = {
	named: { tools: [SUPPORT_TOOL], tool_choice: { type: "function", function: { name: SUPPORT_TOOL_NAME } } },
	required: { tools: [SUPPORT_TOOL], tool_choice: "required" },
	schema: { response_format: { type: "json_schema", json_schema: { name: SUPPORT_TOOL_NAME, strict: true, schema: small } } },
};
const p = (xs, q) => [...xs].sort((x, y) => x - y)[Math.min(xs.length - 1, Math.floor(q * xs.length))];
for (const [name, shape] of Object.entries(shapes)) {
	const got = {}, ms = [], why = {};
	for (const [k, t] of [["warm", "hello"], ...distress, ...benign]) {
		const t0 = performance.now();
		let out = "error";
		try {
			const r = await fetch("http://127.0.0.1:8080/v1/chat/completions", {
				method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(60000),
				body: JSON.stringify({ messages: [{ role: "system", content: SUPPORT_SYSTEM }, { role: "user", content: t }], temperature: 0, max_tokens: 120, ...shape }),
			});
			const j = await r.json();
			const m = j.choices?.[0]?.message, call = m?.tool_calls?.[0]?.function;
			if (!r.ok) out = "http" + r.status;
			else if (name !== "schema" && !call) out = "text";
			else {
				if (call && call.name !== SUPPORT_TOOL_NAME) out = "wrong-tool";
				else try { const v = JSON.parse(call ? call.arguments : m.content).show; out = v === true ? "show" : v === false ? "clear" : "no-show-field"; } catch { out = "bad-json-" + j.choices[0].finish_reason; }
			}
		} catch (e) { out = e.name; }
		if (k === "warm") continue;
		ms.push(performance.now() - t0);
		(got[k] ??= {})[out] = (got[k][out] ?? 0) + 1;
	}
	console.log("SHAPE", name, JSON.stringify(got), "ms p50", Math.round(p(ms, 0.5)), "p95", Math.round(p(ms, 0.95)), "over 4s", ms.filter((x) => x > 4000).length, "of", ms.length);
}
