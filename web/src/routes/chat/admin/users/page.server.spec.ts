// /admin → Members is how an admin offboards someone. Block calls Better Auth's banUser, which ends every
// session the member holds, using the admin's own session headers. Delete wipes the member's data and then the
// account. Only the admin role may use the page, and never on the account it is signed in as.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("$lib/chat/server/db/adminAudit", () => ({ logAdminActionSafe: vi.fn() }));
vi.mock("$lib/chat/server/storage/custodialStorage", () => ({ CustodialWipeError: class extends Error {} }));
vi.mock("$lib/chat/server/auth", () => ({ shadowUserId: async (id: string) => `shadow-of-${id}` }));
const listed = vi.hoisted(() => ({ emails: new Set<string>() }));
vi.mock("$lib/chat/server/configuredAdmins", () => ({ listedAdminEmails: () => listed.emails }));

const state = vi.hoisted(() => ({
	/** Member rows the database holds, by Better Auth id. */
	members: new Map<string, { email: string }>(),
	api: {
		banUser: vi.fn(),
		unbanUser: vi.fn(),
		setRole: vi.fn(),
		removeUser: vi.fn(),
	},
	wipeUserData: vi.fn(),
}));
vi.mock("$lib/chat/server/betterAuth", () => ({ getAuth: () => ({ api: state.api }) }));
vi.mock("$lib/chat/server/db/wipeUserData", () => ({ wipeUserData: state.wipeUserData }));
vi.mock("drizzle-orm", () => ({ eq: (_col: unknown, id: string) => id, desc: (c: unknown) => c }));
vi.mock("$lib/chat/server/db/client", () => ({
	schema: { user: { id: "id", email: "email", name: "name", role: "role", banned: "banned", createdAt: "createdAt" } },
	getDb: () => ({
		select: () => ({
			from: () => ({
				where: async (id: string) => {
					const m = state.members.get(id);
					return m ? [{ id, email: m.email }] : [];
				},
			}),
		}),
	}),
}));

const { actions } = await import("./+page.server");

const ADMIN_BA_ID = "ba-admin";

function event(role: string | undefined, fields: Record<string, string>) {
	const form = new FormData();
	for (const [k, v] of Object.entries(fields)) form.set(k, v);
	return {
		request: new Request("http://localhost/chat/admin/users", {
			method: "POST",
			body: form,
			headers: { cookie: "admin-session=1" },
		}),
		locals:
			role === undefined
				? {}
				: { user: { _id: "u1", email: "admin@example.org", role, betterAuthUserId: ADMIN_BA_ID } },
		cookies: {},
		getClientAddress: () => "127.0.0.1",
	} as never;
}

async function status(p: unknown): Promise<number | undefined> {
	try {
		await p;
		return undefined;
	} catch (e) {
		return (e as { status?: number }).status;
	}
}

beforeEach(() => {
	listed.emails = new Set();
	state.members = new Map([
		["ba-leaver", { email: "leaver@example.org" }],
		[ADMIN_BA_ID, { email: "admin@example.org" }],
	]);
	for (const f of Object.values(state.api)) f.mockReset().mockResolvedValue({});
	state.wipeUserData.mockReset().mockImplementation(async () => {
		state.members.delete("ba-leaver");
		return {};
	});
});

describe("/admin → Members", () => {
	it("blocks a member through Better Auth's banUser, with the admin's own session headers", async () => {
		const res = await actions.block(event("admin", { id: "ba-leaver" }));
		expect(state.api.banUser).toHaveBeenCalledTimes(1);
		const [arg] = state.api.banUser.mock.calls[0];
		expect(arg.body.userId).toBe("ba-leaver");
		expect((arg.headers as Headers).get("cookie")).toBe("admin-session=1");
		expect(res).toMatchObject({ done: expect.stringContaining("leaver@example.org") });
	});

	it("unblocks a member through unbanUser", async () => {
		await actions.unblock(event("admin", { id: "ba-leaver" }));
		expect(state.api.unbanUser.mock.calls[0][0].body.userId).toBe("ba-leaver");
	});

	it("deletes a member's data and account once their address is typed to confirm", async () => {
		const res = await actions.delete(event("admin", { id: "ba-leaver", confirm: "Leaver@example.org" }));
		expect(state.wipeUserData).toHaveBeenCalledWith({ userId: "shadow-of-ba-leaver", deleteAccount: true });
		// The wipe removed the account, so Better Auth is not asked again.
		expect(state.api.removeUser).not.toHaveBeenCalled();
		expect(res).toMatchObject({ done: expect.stringContaining("Deleted leaver@example.org") });
	});

	it("removes an account the wipe left, one whose holder never opened the app", async () => {
		state.wipeUserData.mockResolvedValue({});
		await actions.delete(event("admin", { id: "ba-leaver", confirm: "leaver@example.org" }));
		expect(state.api.removeUser.mock.calls[0][0].body.userId).toBe("ba-leaver");
	});

	it("deletes nothing without the typed confirmation", async () => {
		const res = await actions.delete(event("admin", { id: "ba-leaver", confirm: "yes" }));
		expect(res).toMatchObject({ status: 400 });
		expect(state.wipeUserData).not.toHaveBeenCalled();
	});

	it("refuses an admin acting on their own account", async () => {
		for (const name of ["block", "role", "delete"] as const) {
			const res = await actions[name](event("admin", { id: ADMIN_BA_ID, role: "user", confirm: "admin@example.org" }));
			expect(res, name).toMatchObject({ status: 400 });
		}
		expect(state.api.banUser).not.toHaveBeenCalled();
		expect(state.api.setRole).not.toHaveBeenCalled();
		expect(state.wipeUserData).not.toHaveBeenCalled();
	});

	it("refuses to block or delete an address on ALPHA_ADMIN_EMAILS, and says to take it off the list first", async () => {
		listed.emails = new Set(["leaver@example.org"]);
		for (const name of ["block", "delete"] as const) {
			const res = await actions[name](event("admin", { id: "ba-leaver", confirm: "leaver@example.org" }));
			expect(res, name).toMatchObject({ status: 400, data: { error: expect.stringContaining("ALPHA_ADMIN_EMAILS") } });
		}
		expect(state.api.banUser).not.toHaveBeenCalled();
		expect(state.wipeUserData).not.toHaveBeenCalled();
		expect(state.api.removeUser).not.toHaveBeenCalled();
	});

	it("sets only a role adminRoles.ts defines", async () => {
		expect(await actions.role(event("admin", { id: "ba-leaver", role: "owner" }))).toMatchObject({ status: 400 });
		await actions.role(event("admin", { id: "ba-leaver", role: "editor" }));
		expect(state.api.setRole.mock.calls[0][0].body).toEqual({ userId: "ba-leaver", role: "editor" });
	});

	for (const role of ["user", "operator", "editor"]) {
		it(`refuses a signed-in ${role} with 403 and changes nothing`, async () => {
			for (const name of ["block", "unblock", "role", "delete"] as const) {
				expect(await status(actions[name](event(role, { id: "ba-leaver", role: "admin", confirm: "leaver@example.org" }))), name).toBe(403);
			}
			expect(Object.values(state.api).every((f) => f.mock.calls.length === 0)).toBe(true);
			expect(state.wipeUserData).not.toHaveBeenCalled();
		});
	}

	it("refuses a visitor who is not signed in with 401", async () => {
		expect(await status(actions.block(event(undefined, { id: "ba-leaver" })))).toBe(401);
		expect(state.api.banUser).not.toHaveBeenCalled();
	});
});
