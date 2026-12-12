/**
 * web/config/usageLimits.ts is the one place a self-hoster reads the limits from, so it has to be what the
 * code enforces. Each case drives a limit's own enforcing code: with nothing set it must enforce the index's
 * default (or its staff value for a team account), and where the index names an env override, setting it
 * must change what is enforced. A limit whose code keeps its own number fails here.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId } from "bson";
import * as limits from "../../../../config/usageLimits";
import type { User } from "$lib/chat/types/User";

const { cfg } = vi.hoisted(() => ({ cfg: {} as Record<string, string | undefined> }));
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));

const counts = new Map<string, number>();
const keyOf = (k: { type: string; userId: string }) => `${k.type}:${k.userId}`;
vi.mock("$lib/chat/server/db/eventWindow", () => ({
	underEventLimit: async (k: { type: string; userId: string }, max: number) => (counts.get(keyOf(k)) ?? 0) < max,
	recordEvent: async (k: { type: string; userId: string }) => {
		counts.set(keyOf(k), (counts.get(keyOf(k)) ?? 0) + 1);
	},
	allowanceRoom: vi.fn(),
}));

function signedIn(email: string): User {
	const now = new Date();
	return { _id: new ObjectId(), name: email, email, emailVerified: true, avatarUrl: undefined, createdAt: now, updatedAt: now };
}
const visitor = signedIn("someone@example.com");
const team = signedIn("someone@currentai.org");

beforeEach(() => {
	counts.clear();
	for (const k of Object.keys(cfg)) delete cfg[k];
	vi.resetModules();
});

describe("every usage limit enforces the number web/config/usageLimits.ts gives it", () => {
	it("chat turns a day: the index's number for a visitor, the staff tier's for a team account", async () => {
		const { chatTurnsPerDay } = await import("$lib/chat/server/db/chatTurnAllowance");
		expect(chatTurnsPerDay(visitor)).toBe(limits.CHAT_TURNS_PER_DAY);
		expect(chatTurnsPerDay(team)).toBe(limits.STAFF_TIER.chatTurnsPerDay);
	});

	it("long-task tokens a day: the index's number for a visitor, the staff tier's for a team account", async () => {
		const { longTaskTokensPerDay } = await import("$lib/chat/server/db/longTaskTokenAllowance");
		expect(longTaskTokensPerDay(visitor)).toBe(limits.LONG_TASK_TOKENS_PER_DAY);
		expect(longTaskTokensPerDay(team)).toBe(limits.STAFF_TIER.longTaskTokensPerDay);
	});

	it("stored conversations: a team account gets the staff tier's number over the deployment's cap", async () => {
		const { conversationLimitFor } = await import("$lib/chat/server/usageLimits");
		expect(conversationLimitFor(visitor, 100)).toBe(100);
		expect(conversationLimitFor(team, 100)).toBe(limits.STAFF_TIER.conversations);
	});

	it("messages a minute: the index's default, and RATE_LIMIT changes it", async () => {
		expect((await import("$lib/chat/server/usageLimits")).usageLimits.messagesPerMinute).toBe(
			limits.MESSAGES_PER_MINUTE
		);
		vi.resetModules();
		cfg.RATE_LIMIT = String(limits.MESSAGES_PER_MINUTE + 7);
		expect((await import("$lib/chat/server/usageLimits")).usageLimits.messagesPerMinute).toBe(
			limits.MESSAGES_PER_MINUTE + 7
		);
	});

	it("per-IP ceiling: the index's multiple, and RATE_LIMIT_IP_MULTIPLIER changes it", async () => {
		const { ipMultiplierFrom } = await import("$lib/chat/server/chat/rateLimit");
		expect(ipMultiplierFrom(undefined)).toBe(limits.IP_CEILING_MULTIPLIER);
		expect(ipMultiplierFrom("50")).toBe(50);
		expect(ipMultiplierFrom("0")).toBe(0);
	});

	it("guest sessions an hour from one address: the index's number, and GUEST_SESSIONS_PER_HOUR_PER_IP changes it", async () => {
		const { guestSessionsPerHourFrom } = await import("$lib/chat/server/db/guestSessionMintAllowance");
		expect(guestSessionsPerHourFrom(undefined)).toBe(limits.GUEST_SESSIONS_PER_HOUR_PER_IP);
		expect(guestSessionsPerHourFrom("3000")).toBe(3000);
		expect(guestSessionsPerHourFrom("0")).toBe(0);
	});

	it("days a share link opens for: the index's number, and SHARE_LINK_DAYS changes it, an unusable value not", async () => {
		const { shareLinkDaysFrom } = await import("$lib/chat/server/share/sharedConversations");
		expect(shareLinkDaysFrom(undefined)).toBe(limits.SHARE_LINK_DAYS);
		expect(shareLinkDaysFrom("7")).toBe(7);
		expect(shareLinkDaysFrom("0")).toBe(0);
		for (const bad of ["", "-1", "1.5", "a week", "999999999"]) {
			expect(shareLinkDaysFrom(bad), bad).toBe(limits.SHARE_LINK_DAYS);
		}
	});

	it("requests a day across the deployment: the index's default, and GLOBAL_DAILY_REQUEST_CAP changes it", async () => {
		const { globalDailyCapFrom } = await import("$lib/chat/server/chat/rateLimit");
		expect(globalDailyCapFrom(undefined)).toBe(limits.GLOBAL_DAILY_REQUESTS);
		expect(globalDailyCapFrom("900")).toBe(900);
	});

	it("long tasks one worker runs at once: the index's default and ceiling, and WORKER_LONG_TASK_CONCURRENCY changes it", async () => {
		const { longTaskConcurrency } = await import("$lib/chat/server/worker/longTaskQueue");
		expect(longTaskConcurrency({})).toBe(limits.WORKER_LONG_TASKS_AT_ONCE);
		expect(longTaskConcurrency({ WORKER_LONG_TASK_CONCURRENCY: String(limits.WORKER_LONG_TASKS_AT_ONCE_MAX) })).toBe(
			limits.WORKER_LONG_TASKS_AT_ONCE_MAX
		);
		expect(
			longTaskConcurrency({ WORKER_LONG_TASK_CONCURRENCY: String(limits.WORKER_LONG_TASKS_AT_ONCE_MAX + 1) })
		).toBe(limits.WORKER_LONG_TASKS_AT_ONCE);
	});

	it("workspace invitations a day: the index's numbers for an account and a new account, and their env vars change them", async () => {
		const { maxInvitesPerDay } = await import("$lib/chat/server/db/workspaceInviteRate");
		const dayOld = new Date(Date.now() - 24 * 60 * 60_000);
		expect(maxInvitesPerDay()).toBe(limits.WORKSPACE_INVITES_PER_DAY);
		expect(maxInvitesPerDay(dayOld)).toBe(limits.WORKSPACE_INVITES_PER_DAY_NEW_ACCOUNT);
		cfg.WORKSPACE_INVITE_MAX_PER_DAY = "40";
		cfg.WORKSPACE_INVITE_NEW_ACCOUNT_MAX_PER_DAY = "9";
		expect(maxInvitesPerDay()).toBe(40);
		expect(maxInvitesPerDay(dayOld)).toBe(9);
	});

	it("workspace invitations across the site: established accounts are refused at the index's ceiling, and its env var changes it", async () => {
		const { siteInviteAllowed, recordSiteInviteSend } = await import("$lib/chat/server/db/workspaceInviteRate");
		const sendUntilRefused = async () => {
			let sent = 0;
			while ((await siteInviteAllowed()) && sent < 10_000) {
				await recordSiteInviteSend();
				sent++;
			}
			return sent;
		};
		expect(await sendUntilRefused()).toBe(limits.WORKSPACE_INVITES_PER_DAY_SITE);
		counts.clear();
		cfg.WORKSPACE_INVITE_SITE_MAX_PER_DAY = "30";
		expect(await sendUntilRefused()).toBe(30);
	});
});
