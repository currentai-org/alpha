import { describe, expect, it } from "vitest";
import { adoptAgentToken } from "../lib/agentToken.mjs";

const TOKEN = "test-agent-token";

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

describe("web and the worker take the agent profile's token the same way", () => {
	it("with the token file and an agent host, both the token and the agent's address are set, and the log never shows the token", async () => {
		const env: Record<string, string | undefined> = {};
		const lines = await adopt(env, { file: `${TOKEN}\n`, agentResolves: true });
		expect(env.AGENT_SERVICE_TOKEN).toBe(TOKEN);
		expect(env.AGENT_SERVICE_URL).toBe("http://agent:8731");
		expect(lines.join("\n")).not.toContain(TOKEN);
	});

	it("a token file left from a profile no longer running is not taken", async () => {
		const env: Record<string, string | undefined> = {};
		await adopt(env, { file: TOKEN, agentResolves: false });
		expect(env.AGENT_SERVICE_TOKEN).toBeUndefined();
	});

	it("an operator's own token and address win over the volume", async () => {
		const env: Record<string, string | undefined> = { AGENT_SERVICE_TOKEN: "theirs", AGENT_SERVICE_URL: "http://elsewhere" };
		await adopt(env, { file: TOKEN, agentResolves: true });
		expect(env).toEqual({ AGENT_SERVICE_TOKEN: "theirs", AGENT_SERVICE_URL: "http://elsewhere" });
	});

	it("no file is no agent mode", async () => {
		const env: Record<string, string | undefined> = {};
		await adopt(env, { agentResolves: true });
		expect(env.AGENT_SERVICE_TOKEN).toBeUndefined();
	});
});
