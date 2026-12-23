import { afterEach, describe, expect, it } from "vitest";
import type { RemoteAgent } from "./agents";
import { closeAllLinks, linkFor } from "./manager";
import { startTestAgent, streamPair } from "./testAgent";
import type { AgentTransport } from "./transports";

const helper: RemoteAgent = { kind: "remote", name: "helper", title: "Helper", cwd: "/", url: "https://agent.example.org", headers: {} };
const reachable = (): AgentTransport => {
	const { ours, theirs } = streamPair();
	startTestAgent(theirs);
	return { stream: ours, close: () => {} };
};
const unreachable = (): AgentTransport => {
	throw new Error("could not start");
};

afterEach(closeAllLinks);

describe("a person's connection to an agent", () => {
	it("is opened afresh after a try that failed before it began", async () => {
		await expect(linkFor("ada", helper, unreachable)).rejects.toThrow("could not start");
		expect((await linkFor("ada", helper, reachable)).info.reportedName).toBe("Test agent");
	});

	it("takes up no room when it never opened", async () => {
		// More than one process holds at once, so a failure that kept its place would turn the last person away.
		for (let i = 0; i < 60; i++) await expect(linkFor(`person-${i}`, helper, unreachable)).rejects.toThrow("could not start");
		expect((await linkFor("ada", helper, reachable)).isClosed).toBe(false);
	});

	it("is one connection for everything that person does, and never another person's", async () => {
		const ada = linkFor("ada", helper, reachable);
		expect(await linkFor("ada", helper, unreachable)).toBe(await ada);
		expect(await linkFor("bob", helper, reachable)).not.toBe(await ada);
	});
});
