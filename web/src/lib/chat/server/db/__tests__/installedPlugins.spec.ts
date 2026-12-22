import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { ObjectId } from "bson";

const flags = vi.hoisted((): Record<string, boolean> => ({}));
vi.mock("$lib/chat/server/flags", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/chat/server/flags")>()),
	flagEnabledOr: (key: string, fallback: () => boolean) => flags[key] ?? fallback(),
}));
// No operator servers: only the person's own can collide here.
vi.mock("$lib/chat/server/mcp/operatorServerList", () => ({ readOperatorServerList: async () => ({ servers: [], editedBy: "", editedAt: "" }) }));
// What a server's stored sign-in is sealed under; the deployment's own secret is not set here.
vi.mock("$lib/chat/server/storage/locations/sealedSecret", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/chat/server/storage/locations/sealedSecret")>()),
	credentialSecret: () => "installed-plugins-test-secret",
}));

import starter from "../../../../../../config/plugin-catalog.json";
import { collections } from "$lib/chat/server/database";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { insertPlugin, listInstalledPlugins } from "$lib/chat/server/db/installedPlugins";
import { listSkills, saveSkill, skillByName } from "$lib/chat/server/db/skills";
import { createUserMcpServer, deleteUserMcpServer, listUserMcpServers, saveUserMcpServerOAuth } from "$lib/chat/server/db/userMcpServers";
import { sealOAuthState } from "$lib/chat/server/mcp/oauthProvider";
import { credentialSecret } from "$lib/chat/server/storage/locations/sealedSecret";
import { readCatalog, type PluginManifest } from "$lib/chat/server/plugins/catalogFormat";
import { installedPluginsFor, installPlugin, uninstallPlugin } from "$lib/chat/server/plugins/plugins";
import { promptSkillMd } from "$lib/chat/shared/promptSkill";
import { readSkillBundle } from "$lib/chat/shared/skillBundle";

const [grant, notion] = readCatalog(starter).plugins;
/** One plugin that adds both a skill and a server, so a failure on either side can be seen on the other. */
const both: PluginManifest = { ...notion, id: "both", skills: grant.skills };
const alice = new ObjectId().toString();
const bob = new ObjectId().toString();
const mine = (name: string, text: string) => readSkillBundle([{ path: "SKILL.md", bytes: new TextEncoder().encode(promptSkillMd({ name, description: "", text })) }]);
const names = async (user: string) => ({
	plugins: (await listInstalledPlugins(user)).map((p) => p.pluginId),
	skills: (await listSkills(user)).map((s) => s.name),
	servers: (await listUserMcpServers(user)).map((s) => s.name),
});

beforeEach(async () => {
	Object.assign(flags, { skills: true, "mcp-servers": true });
	await getDb().insert(schema.users).values([{ id: alice, doc: {} }, { id: bob, doc: {} }]).onConflictDoNothing();
});
afterEach(async () => {
	await getDb().delete(schema.settings).where(inArray(schema.settings.userId, [alice, bob]));
	await getDb().delete(schema.users).where(inArray(schema.users.id, [alice, bob]));
});

describe("installing a plugin", () => {
	it("adds its skill to the person's own, named as the plugin's, and to nobody else's", async () => {
		expect(await installPlugin(alice, grant)).toEqual({ ok: true });
		const skill = await skillByName(alice, "grant-proposal");
		expect(skill?.plugin).toBe("Grant Writer");
		expect(skill?.source).toContain("[NEEDS INPUT]");
		expect(await names(bob)).toEqual({ plugins: [], skills: [], servers: [] });
	});

	it("adds its server waiting for a sign-in, and shows it connected once tokens are stored", async () => {
		await installPlugin(alice, notion);
		const [server] = await listUserMcpServers(alice);
		expect(server).toMatchObject({ name: "notion", url: "https://mcp.notion.com/mcp", authKind: "oauth", oauthState: null });
		expect((await installedPluginsFor(alice))[0].servers[0].signIn).toBe("connect");
		const oauthState = sealOAuthState({ tokens: { access_token: "t", token_type: "Bearer" } }, credentialSecret());
		await saveUserMcpServerOAuth(alice, server.id, { oauthState });
		expect((await installedPluginsFor(alice))[0].servers[0].signIn).toBeNull();
	});

	it("twice installs once", async () => {
		await installPlugin(alice, grant);
		expect(await installPlugin(alice, grant)).toMatchObject({ ok: false });
		expect((await names(alice)).skills).toEqual(["grant-proposal"]);
	});

	it("is refused where the connectors it needs are turned off", async () => {
		flags["mcp-servers"] = false;
		expect(await installPlugin(alice, notion)).toMatchObject({ ok: false, error: expect.stringContaining("turned off") });
		expect((await names(alice)).plugins).toEqual([]);
	});

	it("does not inherit an always-allow choice left by an earlier server of the same name", async () => {
		await collections.settings.updateOne(
			{ userId: new ObjectId(alice) },
			{ $set: { mcpToolPolicies: { notion__delete_page: "allow", other__write: "allow" }, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
			{ upsert: true }
		);
		await installPlugin(alice, notion);
		expect((await collections.settings.findOne({ userId: new ObjectId(alice) }))?.mcpToolPolicies).toEqual({ other__write: "allow" });
	});
});

describe("a name or address the person already uses", () => {
	it("refuses the install and leaves their skill as it was", async () => {
		await saveSkill(alice, mine("grant-proposal", "My own way."));
		expect(await installPlugin(alice, both)).toMatchObject({ ok: false, error: expect.stringContaining("/grant-proposal") });
		expect(await names(alice)).toEqual({ plugins: [], skills: ["grant-proposal"], servers: [] });
		expect((await skillByName(alice, "grant-proposal"))?.source).toContain("My own way.");
	});

	it("refuses the install and leaves their server as it was, by name or by address", async () => {
		const own = await createUserMcpServer({ userId: alice, name: "work-notes", url: "https://mcp.notion.com/mcp", credential: "sealed" });
		expect(await installPlugin(alice, both)).toMatchObject({ ok: false, error: expect.stringContaining("work-notes") });
		await deleteUserMcpServer(alice, own.id);
		await createUserMcpServer({ userId: alice, name: "notion", url: "https://other.example/mcp", credential: null });
		expect(await installPlugin(alice, both)).toMatchObject({ ok: false });
		expect(await names(alice)).toEqual({ plugins: [], skills: [], servers: ["notion"] });
	});
});

describe("an install that fails partway", () => {
	it("leaves no plugin, skill or server behind when a later insert hits a taken name", async () => {
		// Straight to the store, past the review: what a second tab adding the server in between looks like.
		await createUserMcpServer({ userId: alice, name: "notion", url: "https://other.example/mcp", credential: null });
		await expect(insertPlugin(alice, both, [mine("grant-proposal", "x")])).rejects.toThrow();
		expect(await names(alice)).toEqual({ plugins: [], skills: [], servers: ["notion"] });
	});

	it("leaves nothing behind when its last step throws", async () => {
		await expect(
			insertPlugin(alice, both, [mine("grant-proposal", "x")], async () => {
				throw new Error("settings are down");
			})
		).rejects.toThrow("settings are down");
		expect(await names(alice)).toEqual({ plugins: [], skills: [], servers: [] });
	});
});

describe("uninstalling a plugin", () => {
	it("removes what it added, with the stored sign-in, and leaves the person's own skill and server", async () => {
		await installPlugin(alice, both);
		await saveSkill(alice, mine("my-notes", "Mine."));
		// Added after the install, at the plugin's own address: still the person's.
		await createUserMcpServer({ userId: alice, name: "my-notion", url: "https://mcp.notion.com/mcp", credential: "sealed" });
		const added = (await listUserMcpServers(alice)).find((s) => s.name === "notion")!;
		await saveUserMcpServerOAuth(alice, added.id, { oauthState: "sealed-tokens" });

		expect(await uninstallPlugin(alice, "both")).toBe(true);
		expect(await names(alice)).toEqual({ plugins: [], skills: ["my-notes"], servers: ["my-notion"] });
		expect(await getDb().select().from(schema.userMcpServers).where(eq(schema.userMcpServers.id, added.id))).toEqual([]);
	});

	it("leaves a skill the person replaced with their own under the same name", async () => {
		await installPlugin(alice, grant);
		await saveSkill(alice, mine("grant-proposal", "My own way."));
		expect((await installedPluginsFor(alice))[0].missing).toEqual(["/grant-proposal"]);
		await uninstallPlugin(alice, "grant-writer");
		expect((await skillByName(alice, "grant-proposal"))?.source).toContain("My own way.");
	});

	it("touches only the account that asked", async () => {
		await installPlugin(alice, grant);
		expect(await uninstallPlugin(bob, "grant-writer")).toBe(false);
		expect((await names(alice)).skills).toEqual(["grant-proposal"]);
	});
});
