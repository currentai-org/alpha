import { describe, expect, it } from "vitest";
import { adoptAgentToken } from "../lib/agentToken.mjs";

const KEY = "test-agent-key";

async function adopt(env: Record<string, string | undefined>, io: { file?: string; agentResolves: boolean }) {
	const lines: string[] = [];
	await adoptAgentToken(env, (m) => lines.push(m), {
		read: () => {
			if (io.file === undefined) throw new Error("ENOENT");
			return io.file;
		},
		resolve: async () => {
			if (!io.agentResolves) throw new Error("ENOTFOUND");
		},
	});
	return lines;
}

describe("web and the worker take the agent profile's signing key the same way", () => {
	it("with the key file and an agent host, both the key and the agent's address are set, and the log never shows the key", async () => {
		const env: Record<string, string | undefined> = {};
		const lines = await adopt(env, { file: `${KEY}\n`, agentResolves: true });
		expect(env.AGENT_SERVICE_KEY).toBe(KEY);
		expect(env.AGENT_SERVICE_TOKEN).toBeUndefined();
		expect(env.SANDBOX_URL).toBe("http://agent:8731");
		expect(lines.join("\n")).not.toContain(KEY);
	});

	it("a key file left from a profile no longer running is not taken", async () => {
		const env: Record<string, string | undefined> = {};
		await adopt(env, { file: KEY, agentResolves: false });
		expect(env.AGENT_SERVICE_KEY).toBeUndefined();
	});

	it("an operator's own token and address win over the volume", async () => {
		const env: Record<string, string | undefined> = { AGENT_SERVICE_TOKEN: "theirs", SANDBOX_URL: "http://elsewhere" };
		await adopt(env, { file: KEY, agentResolves: true });
		expect(env).toEqual({ AGENT_SERVICE_TOKEN: "theirs", SANDBOX_URL: "http://elsewhere" });
	});

	it("no file is no agent mode", async () => {
		const env: Record<string, string | undefined> = {};
		await adopt(env, { agentResolves: true });
		expect(env.AGENT_SERVICE_KEY).toBeUndefined();
	});
});
