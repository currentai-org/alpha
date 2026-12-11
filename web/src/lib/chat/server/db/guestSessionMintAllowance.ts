/**
 * How many new guest sessions one address may start in an hour: GUEST_SESSIONS_PER_HOUR_PER_IP in
 * web/config/usageLimits.ts, or the env variable of the same name, which an event on one NAT address
 * raises and a smoke test lowers without a rebuild.
 * Counted per hashed network, the same `hashIp(…, "rate-limit")` key the per-IP chat ceiling uses, in
 * the shared event window (`eventWindow.ts`). Only a request that would mint a session reaches it.
 *
 * Fails open, like every limit on the event window except the chat daily cap: no pepper (so no hash),
 * no client address, or a failed count lets the session be made.
 */
import { config } from "$lib/chat/server/config";
import { GUEST_SESSIONS_PER_HOUR_PER_IP } from "../../../../../config/usageLimits";
import { hashIp } from "./ipHash";
import { allowanceRoom, recordEvent } from "./eventWindow";

const TYPE = "guest-session-mint";
const WINDOW_MS = 60 * 60 * 1000;
const LABEL = "guest-session-mint";

/** The hourly cap a GUEST_SESSIONS_PER_HOUR_PER_IP env value gives: unset, blank or invalid is the
 *  index's default, 0 turns the limit off. */
export function guestSessionsPerHourFrom(raw: unknown): number {
	if (raw === undefined || raw === null || String(raw).trim() === "") return GUEST_SESSIONS_PER_HOUR_PER_IP;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : GUEST_SESSIONS_PER_HOUR_PER_IP;
}

/** Thrown instead of minting when the address is over its hourly allowance. */
export class GuestSessionMintRefused extends Error {
	constructor(readonly retryAfterSeconds: number) {
		super("Too many new sessions from this network. Try again shortly.");
		this.name = "GuestSessionMintRefused";
	}
}

/**
 * Counts one new guest session against the address, or throws GuestSessionMintRefused when the address
 * already has `max` in the last hour. The refusal carries the wait until one fits, falling back to the
 * whole window when that can't be read.
 */
export async function spendGuestSessionMint(
	clientAddress: string | null,
	max: number = guestSessionsPerHourFrom(Reflect.get(config, "GUEST_SESSIONS_PER_HOUR_PER_IP"))
): Promise<void> {
	if (max <= 0) return;
	const ipHash = hashIp(clientAddress, "rate-limit");
	if (!ipHash) return;
	const key = { type: TYPE, ipHash };
	const room = await allowanceRoom(key, max, LABEL);
	if (!room.ok) {
		throw new GuestSessionMintRefused(room.retryAfterSecs || Math.ceil(WINDOW_MS / 1000));
	}
	await recordEvent(key, WINDOW_MS, LABEL);
}
