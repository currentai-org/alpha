import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { claimAcpSession, deleteAcpSession, getAcpSession, listAcpSessions, touchAcpSession } from "$lib/chat/server/db/acpSessions";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";

const tag = Date.now().toString(16).slice(-8);
const alice = `aca${tag}`.padEnd(24, "0");
const bob = `acb${tag}`.padEnd(24, "0");
const agent = `agent-${tag}`;

beforeEach(async () => {
	await getDb().insert(schema.users).values([{ id: alice, doc: {} }, { id: bob, doc: {} }]).onConflictDoNothing();
});
afterEach(async () => {
	// Sessions go with the account rows (on delete cascade).
	await getDb().delete(schema.users).where(inArray(schema.users.id, [alice, bob]));
});

const claim = (userId: string, sessionId: string) => claimAcpSession({ userId, agent, sessionId, sharedServers: [] });

describe("a person's agent sessions are theirs alone", () => {
	it("another account can neither find, change nor delete one", async () => {
		expect(await claim(alice, "s1")).toBe(true);
		expect(await getAcpSession(bob, agent, "s1")).toBeNull();
		expect(await listAcpSessions(bob, agent)).toEqual([]);
		await touchAcpSession(bob, agent, "s1", "taken");
		await deleteAcpSession(bob, agent, "s1");
		expect(await getAcpSession(alice, agent, "s1")).toMatchObject({ title: null });
	});

	it("an id one person holds cannot be claimed by another, even if the agent hands it out twice", async () => {
		expect(await claim(alice, "s1")).toBe(true);
		expect(await claim(bob, "s1")).toBe(false);
		expect(await getAcpSession(bob, agent, "s1")).toBeNull();
	});

	it("lists the most recently used first, and keeps a title a later touch leaves out", async () => {
		await claim(alice, "s1");
		await claim(alice, "s2");
		await touchAcpSession(alice, agent, "s1", "Plan");
		await touchAcpSession(alice, agent, "s1");
		expect((await listAcpSessions(alice, agent)).map((r) => [r.sessionId, r.title])).toEqual([
			["s1", "Plan"],
			["s2", null],
		]);
	});
});
