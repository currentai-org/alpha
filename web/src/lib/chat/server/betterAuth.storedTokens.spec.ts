/**
 * The tokens a sign-in provider returns are never readable in the `account` table: the access and refresh
 * tokens are encrypted and the ID token is not kept. A row written before that, or under another auth secret,
 * still signs its person in, and that sign-in replaces what the row held.
 *
 * The app's own auth options and real Postgres, driven through Better Auth's sign-in decision
 * (handleOAuthUserInfo), since no provider credentials exist here.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

const SECRET = vi.hoisted(() => "test-only-secret-never-used-outside-this-spec-file-32ch");
vi.mock("$lib/chat/server/config", async (importOriginal) => {
	const real = await importOriginal<typeof import("$lib/chat/server/config")>();
	return {
		...real,
		config: new Proxy(real.config, {
			get: (target, prop, receiver) =>
				prop === "BETTER_AUTH_SECRET" ? SECRET : Reflect.get(target, prop, receiver),
		}),
	};
});

import { betterAuth } from "better-auth";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { getAuth } from "./betterAuth";
import { getDb } from "$lib/chat/server/db/client";
import { account, user } from "$lib/chat/server/db/schema";
import { newId } from "$lib/chat/server/db/ids";

type Tokens = { accessToken: string; refreshToken: string; idToken: string };
const tokens = (n: number): Tokens => ({
	accessToken: `readable-access-${n}`,
	refreshToken: `readable-refresh-${n}`,
	idToken: `readable-id-${n}`,
});

const emails: string[] = [];
afterEach(async () => {
	while (emails.length) await getDb().delete(user).where(eq(user.email, emails.pop()!));
});

/** One person at one provider. `signIn` answers the user it signed in, `row` what `account` holds for them. */
function person() {
	const accountId = `google-sub-${newId()}`;
	const email = `stored-tokens-${newId()}@example.org`;
	emails.push(email);
	const mine = eq(account.accountId, accountId);
	return {
		async signIn(given: Tokens) {
			// The address check (validateUserInfo) needs a request in scope and is not what this is about.
			const context = await betterAuth({ ...getAuth().options, user: {} }).$context;
			const result = await handleOAuthUserInfo(
				{ context } as unknown as Parameters<typeof handleOAuthUserInfo>[0],
				{
					userInfo: { id: accountId, email, emailVerified: true, name: "Ada Lovelace" },
					account: { providerId: "google", accountId, ...given },
					callbackURL: "/",
				}
			);
			expect(result.error).toBeNull();
			return result.data?.user.id;
		},
		async row() {
			const [found] = await getDb()
				.select({ accessToken: account.accessToken, refreshToken: account.refreshToken, idToken: account.idToken })
				.from(account)
				.where(mine);
			return found;
		},
		store: (held: Tokens) => getDb().update(account).set(held).where(mine),
	};
}

/** The row holds exactly these tokens, encrypted under the app's secret, and no ID token. */
async function expectEncrypted(row: Awaited<ReturnType<ReturnType<typeof person>["row"]>>, given: Tokens) {
	expect(JSON.stringify(row)).not.toContain("readable-");
	expect(row.idToken).toBeNull();
	expect(await symmetricDecrypt({ key: SECRET, data: row.accessToken! })).toBe(given.accessToken);
	expect(await symmetricDecrypt({ key: SECRET, data: row.refreshToken! })).toBe(given.refreshToken);
}

describe.sequential("the tokens kept from a provider sign-in", () => {
	it("are not readable in a new account's row", async () => {
		const ada = person();
		expect(await ada.signIn(tokens(1))).toBeTruthy();
		await expectEncrypted(await ada.row(), tokens(1));
	});

	it("leave out the ID token, at the first sign-in and at a later one", async () => {
		const ada = person();
		await ada.signIn(tokens(1));
		expect((await ada.row()).idToken).toBeNull();
		await ada.store(tokens(2));
		await ada.signIn(tokens(3));
		expect((await ada.row()).idToken).toBeNull();
	});

	it("in a row that holds readable ones: the person signs in, and the row's are replaced", async () => {
		const ada = person();
		const id = await ada.signIn(tokens(1));
		await ada.store(tokens(2));
		expect((await ada.row()).idToken).toBe("readable-id-2");
		expect(await ada.signIn(tokens(3))).toBe(id);
		await expectEncrypted(await ada.row(), tokens(3));
	});

	it("in a row encrypted under another auth secret: the person signs in, and the row's are replaced", async () => {
		const ada = person();
		const id = await ada.signIn(tokens(1));
		const under = (data: string) => symmetricEncrypt({ key: "another-test-only-secret-of-32-characters", data });
		await ada.store({ ...tokens(2), accessToken: await under("old"), refreshToken: await under("old") });
		await expect(symmetricDecrypt({ key: SECRET, data: (await ada.row()).accessToken! })).rejects.toThrow();
		expect(await ada.signIn(tokens(3))).toBe(id);
		await expectEncrypted(await ada.row(), tokens(3));
	});
});
