import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import type { BetterAuthOptions } from "better-auth";
import { getDb } from "$lib/chat/server/db/client";
import { isUniqueViolation } from "$lib/chat/server/db/uniqueViolation";
import * as schema from "$lib/chat/server/db/schema";

type AdapterFactory = ReturnType<typeof drizzleAdapter>;
type Adapter = ReturnType<AdapterFactory>;

/**
 * A person already in a workspace who is added to it again keeps the membership they have, role
 * included. Better Auth's accept-invitation route adds a member row without looking for one, and the
 * member table's unique index refuses the second row, which would reach the person as a server error
 * and put their invitation back to pending.
 *
 * The caught error leaves the connection usable because the adapter runs without a transaction
 * (its `transaction` option is off), so each statement stands alone.
 */
function keepExistingMembership<A extends Pick<Adapter, "create" | "findOne">>(adapter: A): A {
	const create: Adapter["create"] = async <T extends Record<string, unknown>, R = T>(
		args: Parameters<typeof adapter.create<T, R>>[0]
	): Promise<R> => {
		try {
			return await adapter.create<T, R>(args);
		} catch (err) {
			if (args.model !== "member" || !isUniqueViolation(err)) throw err;
			const { organizationId, userId } = args.data as { organizationId?: string; userId?: string };
			if (!organizationId || !userId) throw err;
			const existing = await adapter.findOne<R>({
				model: "member",
				where: [
					{ field: "organizationId", value: organizationId },
					{ field: "userId", value: userId },
				],
			});
			if (!existing) throw err;
			return existing;
		}
	};
	return { ...adapter, create };
}

/** The database Better Auth reads and writes. */
export function authDatabase(): AdapterFactory {
	const factory = drizzleAdapter(getDb(), { provider: "pg", schema, usePlural: false });
	return (options: BetterAuthOptions) => {
		const adapter = factory(options);
		return {
			...keepExistingMembership(adapter),
			// The accept route adds the member through the adapter this hands to its callback.
			transaction: (run) => adapter.transaction((trx) => run(keepExistingMembership(trx))),
		};
	};
}
