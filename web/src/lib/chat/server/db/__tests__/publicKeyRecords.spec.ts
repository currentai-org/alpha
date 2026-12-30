// The records against the real table: one key per owner and purpose, replaced by a later one.
import { afterEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { withAdvisoryLock } from "$lib/chat/server/db/advisoryLock";
import { getDb } from "$lib/chat/server/db/client";
import { ownerGrant } from "$lib/chat/server/storage/custodialCrypto";
import { databasePublicKeys as records } from "$lib/chat/server/storage/publicKeyRecords";

const user = ownerGrant("users", "public-key-records");
const guest = ownerGrant("guests", "public-key-records");

describe("databasePublicKeys", () => {
	afterEach(async () => {
		await getDb().execute(sql`delete from owner_public_keys where owner like '%:public-key-records'`);
	});

	it("keeps one key per owner and purpose, and a later write replaces it", async () => {
		expect(await records.read(user, "file")).toBeNull();
		await records.write(user, "file", "age1pq1first");
		await records.write(user, "history", "age1pq1chats");
		await records.write(guest, "file", "age1pq1guest");
		await records.write(user, "file", "age1pq1second");
		expect(await records.read(user, "file")).toBe("age1pq1second");
		expect(await records.read(user, "history")).toBe("age1pq1chats");
		expect(await records.read(guest, "file")).toBe("age1pq1guest");
	});

	it("forgets only the purpose asked for", async () => {
		await records.write(user, "file", "age1pq1first");
		await records.write(user, "history", "age1pq1chats");
		await records.forget(user, "file");
		expect(await records.read(user, "file")).toBeNull();
		expect(await records.read(user, "history")).toBe("age1pq1chats");
	});

	it("rolls a write back when the work under the owner's lock fails", async () => {
		await expect(
			withAdvisoryLock("custodial-key:users:public-key-records", async () => {
				await records.write(user, "file", "age1pq1first");
				throw new Error("the store refused");
			})
		).rejects.toThrow("the store refused");
		expect(await records.read(user, "file")).toBeNull();
	});
});
