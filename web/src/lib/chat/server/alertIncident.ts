/**
 * One message for one fault. A model gateway that stops answering turns several probes unhealthy at once:
 * the model probe, the failing-hosts rate and the visitors-without-an-answer rate. These share one
 * incident: the first of them to fire posts, the others stay quiet while it is open, it is repeated every
 * REMINDER_MS, and it recovers once, when none of them is failing any more. This is the grouping and
 * inhibition Prometheus Alertmanager does, and CLEAR_MS is its rules' `keep_firing_for`.
 *
 * The alerts on our own pipeline (turn:outcome-rate, turn:outcome-burn-slow, errors:rate) are not
 * members, so a failure in our code still posts while a gateway fault is open.
 *
 * Kept free of the database, so the tests and a replay over logged turns run the decision the app runs.
 */

/** An alert_state row's values, for one probe key or for the incident itself. */
export type AlertVals = {
	consecutiveFailures: number;
	firing: boolean;
	lastFiredAt: Date | null;
	updatedAt: Date;
};

// Consecutive UNHEALTHY probes before firing: a single blip or cold start never reaches it; sustained
// failure does. With the ~3-min Coop probe throttle (warm.ts), 3 ⇒ ~6–9 min to fire.
export const FIRE_THRESHOLD = 3;

/** The probe whose message names the cause (key, budget, 5xx). While it is firing, the turn rates never post. */
const PRIMARY = "model:warm";
export const ANSWER_PROBES: readonly string[] = [PRIMARY, "turn:upstream-rate", "turn:harm-rate"];
/** The incident's own alert_state row. */
export const ANSWERS_INCIDENT = "incident:answers";

export const REMINDER_MS = 6 * 60 * 60_000;
/** A member stays firing until this long has passed since its last unhealthy reading, so a gateway that
 *  answers now and then is one fault. In an incident the model probe opened it is also how long a turn rate
 *  counts after its last unhealthy reading: that probe reads the gateway every minute, while the rates
 *  still hold turns that failed before it recovered. */
export const CLEAR_MS = 15 * 60_000;
/** A turn rate records nothing when no turns arrive, and silence is not recovery. After this long without
 *  an unhealthy reading a rate counts no more, so a quiet site cannot keep an incident open and swallow the
 *  next. */
export const STALE_MS = 60 * 60_000;

export type IncidentDecision = { writes: [key: string, vals: AlertVals][]; post: "fire" | "recover" | null };

const live = (row: AlertVals | undefined, now: Date, withinMs = STALE_MS): AlertVals | undefined =>
	row && now.getTime() - row.updatedAt.getTime() < withinMs ? row : undefined;

/** What one reading of a member probe writes, and whether it posts. `rows` holds the current rows of
 *  ANSWER_PROBES and ANSWERS_INCIDENT. */
export function decideIncident(
	rows: ReadonlyMap<string, AlertVals>,
	key: string,
	healthy: boolean,
	now: Date
): IncidentDecision {
	const writes: IncidentDecision["writes"] = [];
	const stored = rows.get(key);
	const row = live(stored, now);
	const incident = rows.get(ANSWERS_INCIDENT);
	const firing = (k: string) => live(rows.get(k), now)?.firing ?? false;

	if (!healthy) {
		const consecutiveFailures = (row?.consecutiveFailures ?? 0) + 1;
		const mine = consecutiveFailures >= FIRE_THRESHOLD || (row?.firing ?? false);
		const due =
			!incident?.firing || !incident.lastFiredAt || now.getTime() - incident.lastFiredAt.getTime() >= REMINDER_MS;
		const post = mine && due && (key === PRIMARY || !firing(PRIMARY));
		writes.push([
			key,
			{
				consecutiveFailures,
				firing: mine,
				lastFiredAt: post ? now : (stored?.lastFiredAt ?? null),
				updatedAt: now,
			},
		]);
		if (post)
			writes.push([ANSWERS_INCIDENT, { consecutiveFailures, firing: true, lastFiredAt: now, updatedAt: now }]);
		return { writes, post: post ? "fire" : null };
	}

	// Still inside the hold: leave the row alone, since its updatedAt is the last unhealthy reading.
	if (row?.firing && now.getTime() - row.updatedAt.getTime() < CLEAR_MS) return { writes, post: null };
	const cleared = (r: AlertVals): AlertVals => ({ ...r, consecutiveFailures: 0, firing: false, updatedAt: now });
	if (stored && (stored.firing || stored.consecutiveFailures > 0)) writes.push([key, cleared(stored)]);
	if (!incident?.firing) return { writes, post: null };
	const openedByPrimary = rows.get(PRIMARY)?.lastFiredAt?.getTime() === incident.lastFiredAt?.getTime();
	const holdMs = openedByPrimary ? CLEAR_MS : STALE_MS;
	const others = ANSWER_PROBES.filter((k) => k !== key && rows.get(k)?.firing);
	if (others.some((k) => live(rows.get(k), now, holdMs))) return { writes, post: null };
	for (const k of others) writes.push([k, cleared(rows.get(k) as AlertVals)]);
	writes.push([ANSWERS_INCIDENT, cleared(incident)]);
	return { writes, post: "recover" };
}
