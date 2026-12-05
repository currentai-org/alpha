// A long task's turn belongs to the conversation's owner. The worker finds the owner from the stored
// conversation (defaultLongTaskDeps().target) and hands the conversation handler that person's locals, so the
// connectors the turn gets (googleServerFor, the way turnKit.ts calls it) are the owner's and never another
// signed-in person's, even when that other person also connected an account.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "bson";
import * as oidc from "openid-client";
import { collections } from "$lib/chat/server/database";
import { defaultLongTaskDeps, runLongTask } from "./longTask";
import { googleServerFor, sealRefreshToken } from "$lib/chat/server/connectors/google";

const db = vi.hoisted(() => ({ rows: new Map<string, Record<string, unknown>>() }));
vi.mock("$lib/chat/server/db/backgroundTasks", () => ({
	startBackgroundTask: async (id: string) => {
		const r = db.rows.get(id);
		if (!r || r.state !== "queued") return null;
		r.state = "running";
		return { ...r };
	},
	touchBackgroundTask: async () => {},
	finishBackgroundTask: async (id: string, state: string) => {
		db.rows.get(id)!.state = state;
	},
	readBackgroundTask: async (id: string) => db.rows.get(id) ?? null,
	interruptStaleBackgroundTasks: async () => [],
}));

const SECRET = "b".repeat(64);
const app = {
	clientId: "client-1.apps.googleusercontent.com",
	clientSecret: "client-secret",
	redirectUri: "http://localhost:3000/chat/api/connectors/google/callback",
	connectorUrl: "http://google:8000/mcp",
};
/** Google's token endpoint offline: each refresh token gets back the access token named after it. */
function offline() {
	const cfg = new oidc.Configuration(
		{ issuer: "https://accounts.google.com", token_endpoint: "https://oauth2.googleapis.com/token" },
		app.clientId,
		app.clientSecret
	);
	cfg[oidc.customFetch] = async (_url, init) => {
		const refresh = new URLSearchParams(String(init.body)).get("refresh_token");
		return new Response(JSON.stringify({ access_token: `access-for-${refresh}`, token_type: "bearer", expires_in: 3600 }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
	return async () => cfg;
}

const owner = new ObjectId();
const other = new ObjectId();
const conversationId = new ObjectId();

afterEach(async () => {
	db.rows.clear();
	await collections.conversations.deleteOne({ _id: conversationId });
	await collections.users.deleteMany({ _id: { $in: [owner, other] } });
});

describe("a long task's turn runs as the conversation's owner", () => {
	it("hands the handler the owner's locals, so only the owner's connector reaches the turn, never another person's", async () => {
		await collections.users.insertMany([
			{ _id: owner, username: "owner", name: "Owner", createdAt: new Date(), updatedAt: new Date() },
			{ _id: other, username: "other", name: "Other", createdAt: new Date(), updatedAt: new Date() },
		] as never);
		await collections.conversations.insertOne({
			_id: conversationId,
			userId: owner,
			sessionId: "owner-session",
			title: "a long task",
			model: "m",
			messages: [{ id: "m-assistant", from: "assistant", content: "queued" }],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		db.rows.set("t1", { id: "t1", conversationId: conversationId.toString(), originGenerationId: null, generationId: null, task: "build it", webSearchMode: "auto", state: "queued" });

		// Both people connected Google; each one's refresh token opens only their own access token.
		const connections = new Map([
			[owner.toString(), sealRefreshToken("owner-refresh", SECRET)],
			[other.toString(), sealRefreshToken("other-refresh", SECRET)],
		]);
		const read = async (userId: string) => {
			const credential = connections.get(userId);
			return credential ? { userId, email: `${userId}@example.org`, scopes: "openid", credential, createdAt: new Date() } : null;
		};

		const { target } = await defaultLongTaskDeps();
		const seen: Array<{ user?: string; bearer?: string }> = [];
		const done = await runLongTask("t1", {
			target,
			asOwner: (_locals, fn) => fn(),
			cutTurn: async () => null,
			cardAnswer: async () => null,
			expireCard: async () => true,
			stopTurn: () => {},
			keepAlive: async () => {},
			sleep: async () => {},
			newId: () => "g-owner",
			generationStatus: async () => "complete",
			post: async (event) => {
				const google = await googleServerFor(event.locals, { app, secret: SECRET, discover: offline(), read, enabled: () => true });
				seen.push({ user: event.locals.user?._id?.toString(), bearer: google?.headers?.Authorization });
				return new Response("{}\n", { status: 200 });
			},
		});

		expect(done).toBe("done");
		expect(seen).toEqual([{ user: owner.toString(), bearer: "Bearer access-for-owner-refresh" }]);
	});
});
