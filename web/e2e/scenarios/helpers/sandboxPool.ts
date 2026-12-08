// Every e2e test account shares one small pool of live sandboxes on the host under test
// (`testAccountsMaxLive`, config/sandboxTiers.ts), and a conversation keeps its slot for the idle
// window after its last call, because its sandbox is still running that long. A spec that runs code
// right after two others did is refused with "all shared test sandboxes are in use". Call this before a
// turn that runs code: it reads the pool's rows from the deployment's database and waits until a new
// conversation fits, by the same rule the server refuses by (src/lib/chat/server/mcp/sandboxLiveRoom.ts).
import postgres from 'postgres';
import { SANDBOX_TIERS } from '../../../config/sandboxTiers';
import {
	SANDBOX_RUN_TYPE,
	TEST_POOL_KEY,
	liveRoom
} from '../../../src/lib/chat/server/mcp/sandboxLiveRoom';
import { sslFor } from './db';

const MINUTE_MS = 60_000;
/** Covers clock skew between this runner and the server that wrote the rows. */
const MARGIN_MS = 2_000;

export async function waitForSandboxPoolRoom(): Promise<void> {
	const databaseUrl = process.env.SCENARIO_DATABASE_URL;
	if (!databaseUrl)
		throw new Error('SCENARIO_DATABASE_URL is not set — global-setup.ts should have caught this');
	const idleMs = SANDBOX_TIERS.liveIdleMinutes * MINUTE_MS;
	// Every slot frees within one idle window unless something outside this run keeps calling.
	const deadline = Date.now() + idleMs + 30_000;
	const sql = postgres(databaseUrl, { ssl: sslFor(databaseUrl), max: 1 });
	try {
		for (;;) {
			const since = new Date(Date.now() - idleMs - MARGIN_MS);
			const rows = await sql<{ created_at: Date; conversation_id: string | null }[]>`
				select created_at, doc->>'conversationId' as conversation_id from message_events
				where user_id = ${TEST_POOL_KEY} and type = ${SANDBOX_RUN_TYPE} and created_at > ${since}`;
			const room = liveRoom(
				rows.map((r) => ({
					createdAt: new Date(r.created_at),
					conversationId: r.conversation_id ?? undefined
				})),
				'a-conversation-not-yet-started',
				SANDBOX_TIERS.testAccountsMaxLive,
				Date.now() - MARGIN_MS,
				idleMs
			);
			if (!room) return;
			const waitMs = room.retryAfterSecs * 1000 + MARGIN_MS;
			if (Date.now() + waitMs > deadline)
				throw new Error(
					`the shared test sandbox pool stayed full past one idle window: ${room.others} conversations hold its ${SANDBOX_TIERS.testAccountsMaxLive} slots`
				);
			console.log(
				`sandbox pool: ${room.others} of ${SANDBOX_TIERS.testAccountsMaxLive} slots live; waiting ${Math.ceil(waitMs / 1000)} s for one`
			);
			await new Promise((resolve) => setTimeout(resolve, waitMs));
		}
	} finally {
		await sql.end();
	}
}
