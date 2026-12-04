// How many model tokens one account's long tasks may spend in any 24 hours. Read by
// `src/lib/chat/server/db/longTaskTokenAllowance.ts`; a team account gets
// `STAFF_TIER.longTaskTokensPerDay` (`src/lib/chat/server/teamAccount.ts`), 80,000,000, instead.
//
// What it trades: a long task runs as one chat turn (worker/longTask.ts), so CHAT_TURNS_PER_DAY counts
// it as one turn, yet it may run 30 sandbox rounds for 15 minutes, each round sending the whole
// conversation and every tool result so far. Turns alone let one account start a heavy task on each of
// its 200 turns. This bounds what those tasks spend. Set it too low and a person stops halfway through
// real work; too high and it bounds nothing.
//
// 8,000,000 is about five heavy tasks. It is an upper bound: no test deployment has logged a long
// task's rounds yet, so no real task was measured. Chat rounds on the hosted service's test
// deployments, 3,560 of them over 3 days in December 2026 (the `[usage] token accounting` log lines,
// prompt plus completion), had a median of 6,300 tokens, a 99th percentile of 28,000 and a largest of
// 57,000. A long task has at most 30 rounds (SANDBOX_BACKGROUND_MAX_ROUNDS), so one whose every round
// is as large as the largest seen spends 30 x 57,000, about 1.7 million; five of those is 8.6 million.
// Each long-task round now stores its tokens (`longTaskTokens` rows), so once real tasks have run, about
// five times a heavy task's measured tokens replaces this bound.
//
// Who it stops: an account that has spent this many tokens on long tasks in the last 24 hours. A task
// asked for after that is not queued, and a task running when its account crosses it finishes with
// what it has instead of starting another round. Ordinary chat turns never count against it.

/** Model tokens (prompt plus completion, over every round) one account's long tasks may spend in any
 *  24 hours. */
export const LONG_TASK_TOKENS_PER_DAY = 8_000_000;
