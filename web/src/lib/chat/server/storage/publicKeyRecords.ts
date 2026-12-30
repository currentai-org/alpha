// Each owner's public keys as this deployment last made or saw them, kept in Postgres. The key files
// themselves are in the file store, so a write to that store alone cannot change which key a person's new
// files and chats are sealed to: the key found there is compared with the one kept here first.
//
// It is only a check. Sealing and opening still use the file store's own objects, and an owner with no
// row (every owner from before the table) gets one the next time something is sealed to them.
import { and, eq } from "drizzle-orm";
import { getDb } from "$lib/chat/server/db/client";
import { ownerPublicKeys } from "$lib/chat/server/db/schema";
import type { Grant, OwnerLock } from "./custodialCrypto";

/** `file` is the key the server makes for an owner's files; `history` the one their browser makes for chats. */
export type PublicKeyPurpose = "file" | "history";

/** Where the records live. Tests pass a map; everything else passes `databasePublicKeys`. */
export type PublicKeyRecords = {
	read(grant: Grant, purpose: PublicKeyPurpose): Promise<string | null>;
	/** Keep `publicKey` in place of any earlier one: for a key this deployment has just stored. */
	write(grant: Grant, purpose: PublicKeyPurpose, publicKey: string): Promise<void>;
	/** For a wipe, so the owner's next key is not held to the destroyed one. */
	forget(grant: Grant, purpose: PublicKeyPurpose): Promise<void>;
};

const ownerOf = (grant: Grant) => `${grant.root}:${grant.id}`;
const rowOf = (grant: Grant, purpose: PublicKeyPurpose) => and(eq(ownerPublicKeys.owner, ownerOf(grant)), eq(ownerPublicKeys.purpose, purpose));

/** Inside an owner's advisory lock these run in the lock's own transaction, on its connection. */
export const databasePublicKeys: PublicKeyRecords = {
	async read(grant, purpose) {
		const [row] = await getDb().select({ publicKey: ownerPublicKeys.publicKey }).from(ownerPublicKeys).where(rowOf(grant, purpose)).limit(1);
		return row?.publicKey ?? null;
	},
	async write(grant, purpose, publicKey) {
		await getDb()
			.insert(ownerPublicKeys)
			.values({ owner: ownerOf(grant), purpose, publicKey })
			.onConflictDoUpdate({ target: [ownerPublicKeys.owner, ownerPublicKeys.purpose], set: { publicKey, recordedAt: new Date() } });
	},
	async forget(grant, purpose) {
		await getDb().delete(ownerPublicKeys).where(rowOf(grant, purpose));
	},
};

/**
 * Compare the key the file store gave with the one recorded, recording it when there is none.
 *
 * Anything but a plain match is settled under the owner's lock, where the key is read from the store
 * again: a wipe changes the store and the record together, so outside the lock the two can differ for a
 * moment with nothing wrong.
 *
 * @param reread - the owner's public key in the file store now, null when there is none.
 * @returns `same`; `different` when the store's key is not the recorded one; `moved` when the store no
 * longer holds `found`, so the caller should start again from what it holds now.
 */
export async function confirmPublicKey(
	records: PublicKeyRecords,
	lock: OwnerLock,
	lockName: string,
	grant: Grant,
	purpose: PublicKeyPurpose,
	found: string | null,
	reread: () => Promise<string | null>
): Promise<"same" | "different" | "moved"> {
	if ((await records.read(grant, purpose)) === found) return "same";
	return lock(lockName, async () => {
		if ((await reread()) !== found) return "moved";
		const recorded = await records.read(grant, purpose);
		if (recorded === found) return "same";
		if (recorded !== null || found === null) return "different";
		await records.write(grant, purpose, found);
		return "same";
	});
}
