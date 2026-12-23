// The one person a desktop Alpha belongs to (localRuntime.ts). authenticateRequest answers every request
// with this owner; the launcher has already refused any request that did not come from the app's window.
import { ObjectId } from "bson";
import { collections } from "$lib/chat/server/database";
import { sha256 } from "$lib/chat/utils/sha256";
import type { LocalRuntime } from "$lib/chat/server/localRuntime";
import type { User } from "$lib/chat/types/User";

let loaded: { id: string; owner: Promise<User> } | undefined;

async function findOrCreate(id: string): Promise<User> {
	const _id = new ObjectId(id);
	const existing = await collections.users.findOne({ _id });
	if (existing) return existing;
	// No email and no name from the computer: both can end up in what a model is sent.
	const owner: User = {
		_id,
		name: "Personal space",
		avatarUrl: undefined,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
	await collections.users.insertOne(owner);
	return owner;
}

/** The owner's row, made on first use. A failed read is not remembered, so the next request tries again. */
export function localOwner(id: string): Promise<User> {
	if (loaded?.id !== id) {
		const owner = findOrCreate(id);
		loaded = { id, owner };
		owner.catch(() => {
			loaded = undefined;
		});
	}
	return loaded!.owner;
}

/**
 * What authenticateRequest returns in the desktop app. Never an admin: the admin pages run a shared
 * install. `guestRefused` keeps hooks/handle.ts from setting a session cookie, which nothing here reads.
 */
export async function localOwnerAuth(runtime: LocalRuntime) {
	return {
		user: await localOwner(runtime.ownerId),
		token: undefined,
		sessionId: await sha256(`local:${runtime.ownerId}`),
		secretSessionId: "",
		isAdmin: false,
		guestRefused: true,
	};
}
