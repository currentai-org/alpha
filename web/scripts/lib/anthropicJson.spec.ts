import { describe, expect, it } from "vitest";
import { createJsonCall } from "./anthropicJson.mjs";

type Body = {
	output_config: { effort?: string; format: { type: string } };
	system: { cache_control?: { type: string } }[];
};

// Captures the request body createJsonCall posts, answering with a minimal valid reply.
async function bodyFor(opts: { effort?: string }): Promise<Body> {
	let sent!: Body;
	const fetchImpl = (async (_url: string, init: { body: string }) => {
		sent = JSON.parse(init.body);
		return new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" }));
	}) as unknown as typeof fetch;
	await createJsonCall({ apiKey: "k", model: "m", system: "s", schema: { type: "object" }, fetchImpl, ...opts })("u");
	return sent;
}

describe("createJsonCall request body", () => {
	it("sends output_config.effort when an effort is given, beside the format", async () => {
		const body = await bodyFor({ effort: "medium" });
		expect(body.output_config.effort).toBe("medium");
		expect(body.output_config.format.type).toBe("json_schema");
	});

	it("leaves effort out when none is given, so other callers keep the model default", async () => {
		const body = await bodyFor({});
		expect("effort" in body.output_config).toBe(false);
	});

	it("keeps cache_control on the system prompt", async () => {
		const body = await bodyFor({ effort: "medium" });
		expect(body.system[0].cache_control).toEqual({ type: "ephemeral" });
	});
});
