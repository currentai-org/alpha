import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";

/** The database Better Auth reads and writes. */
export function authDatabase() {
	return drizzleAdapter(getDb(), { provider: "pg", schema, usePlural: false });
}
