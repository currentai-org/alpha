// Every usage limit Alpha enforces: how much one person, one account or the whole deployment may use.
// Each limit's code reads its default from here, so this file is the answer to "what are the limits".
//
// To change a default, edit it here and rebuild. A limit with an env override can also be changed per
// deployment without a rebuild; the override's name sits beside the default. A team account
// (`isTeamAccount` in `src/lib/chat/server/teamAccount.ts`) gets STAFF_TIER's number where one is listed,
// and everyone's number otherwise.
//
// Not here, because each is a ceiling the code is engineered around rather than an allowance:
// - Turn and long-task timeouts: `src/lib/chat/utils/deadlineLadder.ts`. They are derived from each
//   other and from the platform's own kill, so they move together.
// - Sandbox CPU, memory and run time: `web/config/sandboxTiers.ts`.
// - Abuse throttles on sign-in codes and admin tokens (`db/signInCodeRate.ts`, `db/adminTokenRate.ts`),
//   which bound an attacker rather than a person's use.

// ---- Chat turns ---------------------------------------------------------------------------------

// How many chat turns one account may send in any 24 hours. Read by
// `src/lib/chat/server/db/chatTurnAllowance.ts`.
//
// What it trades: the service-wide cap (GLOBAL_DAILY_REQUEST_CAP) protects the day's compute budget, but
// one account could spend all of it and leave a full room with nothing. This cap bounds one account's
// share. Set it too low and a heavy but honest user is stopped mid-task; too high and it bounds nothing.
//
// 200 sits well above real use. Over a 60-day production window, production's
// busiest account-day held 55 turns, the 99th percentile 15 and the median 1, across 1,411 account-days
// (`pnpm db:prod-read`, turns counted from stored conversations; deleted conversations are not in it).
// No account-day in that window would have reached 200.

/** Turns one account (or one guest session) may send in any 24 hours. No env override. */
export const CHAT_TURNS_PER_DAY = 200;

/** Messages a minute per session. Env override: `USAGE_LIMITS.messagesPerMinute`, or the older
 *  `RATE_LIMIT` (0 turns the limit off). Read by `src/lib/chat/server/usageLimits.ts`. */
export const MESSAGES_PER_MINUTE = 20;

/**
 * The per-IP ceiling, as a multiple of the per-session rate: at 20 messages a minute that is 4,000 a
 * minute from one address. Env override: `RATE_LIMIT_IP_MULTIPLIER` (0 turns the ceiling off). Read by
 * `src/lib/chat/server/chat/rateLimit.ts`.
 *
 * Sized for a room, not a person. A workshop on venue Wi-Fi puts a few hundred people behind one NAT
 * address, and 300 of them get about 13 messages a minute each before the room is refused. A script that
 * rotates sessions from one address is held to 4,000 a minute; an instance open to the public can lower it.
 */
export const IP_CEILING_MULTIPLIER = 200;

/**
 * New guest sessions one address may start in any hour. Read by
 * `src/lib/chat/server/db/guestSessionMintAllowance.ts`. 0 turns the limit off. Env override:
 * `GUEST_SESSIONS_PER_HOUR_PER_IP`.
 *
 * Every per-session allowance (turns a minute, turns a day) starts over with a new guest session, and a
 * visitor who drops the cookie gets one. This bounds how often that can happen from one address. Only a
 * request without a usable session is counted, so a guest who keeps their cookie never meets it, however
 * busy their address is.
 *
 * Sized for a venue, like the per-IP ceiling above: a few hundred people arriving on one NAT address in
 * the same hour each start one session, with room for reloads in private windows. A script that drops
 * its cookie on every request is held to ten new sessions a minute. A bigger event behind one address
 * raises it with the env override.
 */
export const GUEST_SESSIONS_PER_HOUR_PER_IP = 600;

/**
 * Days a read-only share link opens for, counted from when it was made or last updated. 0 means links
 * never expire. Env override: `SHARE_LINK_DAYS`. Read by `src/lib/chat/server/share/sharedConversations.ts`.
 *
 * A link nobody remembers is the risk: it still opens a chat for whoever finds it in an old thread. 30
 * days outlasts the conversation a link is usually sent into, matches how long a guest's chat is kept,
 * and updating the link starts the 30 days again.
 */
export const SHARE_LINK_DAYS = 30;

/** Requests a day across the whole deployment. 0 is no cap, and the default: a deployment that pays for
 *  its own compute sets one. Env override: `GLOBAL_DAILY_REQUEST_CAP`. Read by
 *  `src/lib/chat/server/chat/rateLimit.ts`. */
export const GLOBAL_DAILY_REQUESTS = 0;

// Conversations an account may store, messages in one conversation, and characters in one message have no
// default: each is unlimited until `USAGE_LIMITS` (a JSON5 object with `conversations`, `messages` and
// `messageLength`) names one. Read by `src/lib/chat/server/usageLimits.ts`. A team account's stored
// conversations are never below STAFF_TIER.conversations when a cap is set.

// ---- Long tasks ---------------------------------------------------------------------------------

// How many model tokens one account's long tasks may spend in any 24 hours. Read by
// `src/lib/chat/server/db/longTaskTokenAllowance.ts`.
//
// What it trades: a long task runs as one chat turn (worker/longTask.ts), so CHAT_TURNS_PER_DAY counts
// it as one turn, yet it may run 30 sandbox rounds for 15 minutes, each round sending the whole
// conversation and every tool result so far. Turns alone let one account start a heavy task on each of
// its 200 turns. This bounds what those tasks spend. Set it too low and a person stops halfway through
// real work; too high and it bounds nothing.
//
// 8,550,000 is five heavy tasks. It is an upper bound: no test deployment has logged a long
// task's rounds yet, so no real task was measured. Chat rounds on the hosted service's test
// deployments, 3,560 of them over 3 days in December 2026 (the `[usage] token accounting` log lines,
// prompt plus completion), had a median of 6,300 tokens, a 99th percentile of 28,000 and a largest of
// 57,000. A long task has at most 30 rounds (TURN_BUDGETS.longTask.rounds), so one whose every round
// is as large as the largest seen spends 30 x 57,000 = 1,710,000; five of those is 8,550,000.
// Each long-task round now stores its tokens (`longTaskTokens` rows), so once real tasks have run, about
// five times a heavy task's measured tokens replaces this bound.
//
// Who it stops: an account that has spent this many tokens on long tasks in the last 24 hours. A task
// asked for after that is not queued, and a task running when its account crosses it finishes with
// what it has instead of starting another round. Ordinary chat turns never count against it.

/** Model tokens (prompt plus completion, over every round) one account's long tasks may spend in any
 *  24 hours. No env override. */
export const LONG_TASK_TOKENS_PER_DAY = 8_550_000;

// How many long tasks one account may have queued or running at once.
// Read by `src/lib/chat/server/db/longTaskTokenAllowance.ts` (`longTaskBudgetRoom`), before a task's
// confirmation card opens.
//
// What it trades: the token budget above counts only rounds already run, so a queued task counts as
// nothing, and the worker runs WORKER_LONG_TASKS_AT_ONCE tasks for every account at once. Without
// this, one account could queue a task in each of many conversations and hold every worker slot before
// spending a token. Two lets a person start a second task while the first runs; a third waits until one
// finishes. A task parked on a card is not counted: it gives up its slot until the card is answered, and a card
// waits up to six hours, so counting it would keep a person from any long task that long.
//
// Who it stops: an account asking for a long task while it already has this many queued or running. The model
// tells the person to ask again once one finishes. A team account gets the same number.

/** Long tasks (queued or running) one account may have at once. No env override. */
export const LONG_TASKS_UNFINISHED_PER_ACCOUNT = 2;

/** Long tasks one worker runs at once, for every account together. Each is a chat turn that may run code in
 *  the sandbox for minutes, so it is small. Env override: `WORKER_LONG_TASK_CONCURRENCY`, a whole number
 *  from 1 to WORKER_LONG_TASKS_AT_ONCE_MAX; anything else is this default. Read by
 *  `src/lib/chat/server/worker/longTaskQueue.ts`. */
export const WORKER_LONG_TASKS_AT_ONCE = 2;
export const WORKER_LONG_TASKS_AT_ONCE_MAX = 16;

// ---- Scheduled runs -------------------------------------------------------------------------------
// A person's recurring run: a prompt the worker queues as a long task on a cron, in their conversation.
// Read by `src/lib/chat/server/worker/userSchedules.ts`. Each firing is a long task like any other, so the
// long-task budget and the unfinished-task limit above apply to it, and a firing they refuse is skipped.
//
// What it trades: a schedule spends model tokens with nobody watching. An hour between runs keeps one
// account's schedules from crowding the worker's slots; a person who needs a check more often than hourly
// is better served by asking in chat.

/** Schedules (not stopped) one account may have at once. No env override. */
export const USER_SCHEDULES_PER_ACCOUNT = 10;
/** The shortest gap, in minutes, between two runs of one schedule. Env override:
 *  `USER_SCHEDULE_MIN_INTERVAL_MINUTES`, a whole number from 1; anything else is this default. CI sets 1. */
export const USER_SCHEDULE_MIN_INTERVAL_MINUTES = 60;

// ---- Workspace invitations ----------------------------------------------------------------------
// Read by `src/lib/chat/server/db/workspaceInviteRate.ts`.

/** Invitations one account may send in any 24 hours: enough for an admin onboarding a team, small enough to
 *  bound a spread-across-many-addresses spam run. Env override: `WORKSPACE_INVITE_MAX_PER_DAY`. */
export const WORKSPACE_INVITES_PER_DAY = 20;

/** The same for an account under a week old, capped at WORKSPACE_INVITES_PER_DAY. At 20, two fresh accounts
 *  (an email code each) would spend the site-wide ceiling below; at 5 it takes six verified inboxes.
 *  Env override: `WORKSPACE_INVITE_NEW_ACCOUNT_MAX_PER_DAY`. */
export const WORKSPACE_INVITES_PER_DAY_NEW_ACCOUNT = 5;

/** Invitations across the whole site in any 24 hours, a circuit breaker reached only by abuse. Accounts under
 *  a week old share half of it. Env override: `WORKSPACE_INVITE_SITE_MAX_PER_DAY`. */
export const WORKSPACE_INVITES_PER_DAY_SITE = 500;

// ---- Team accounts ------------------------------------------------------------------------------

/**
 * The staff tier's numbers. High rather than unlimited, so a runaway loop on a team account still stops,
 * and every limit not listed here (per-minute rate, per-IP ceiling, long tasks at once, the
 * whole deployment's daily ceilings) applies to the team exactly as to anyone.
 */
export const STAFF_TIER = {
	/** Stored conversations, 10x the hosted service's USAGE_LIMITS.conversations (100). A teammate who
	 *  tests every day passes 100, and a full account refuses every new chat until some are deleted. */
	conversations: 1000,
	/** Chat turns per 24 hours, 10x CHAT_TURNS_PER_DAY. A teammate testing all day sends a few hundred;
	 *  a runaway script still stops. */
	chatTurnsPerDay: 2000,
	/** Long-task tokens per 24 hours, 10x LONG_TASK_TOKENS_PER_DAY. A teammate testing long tasks all day
	 *  stays under it; a runaway loop of tasks still stops. */
	longTaskTokensPerDay: 85_500_000,
} as const;
