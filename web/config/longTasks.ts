// How many model tokens one account's long tasks may spend in any 24 hours. Read by
// `src/lib/chat/server/db/longTaskTokenAllowance.ts`; a team account gets
// `STAFF_TIER.longTaskTokensPerDay` (`src/lib/chat/server/teamAccount.ts`), 85,500,000, instead.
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
 *  24 hours. */
export const LONG_TASK_TOKENS_PER_DAY = 8_550_000;

// How many long tasks one account may have queued or running at once.
// Read by `src/lib/chat/server/db/longTaskTokenAllowance.ts` (`longTaskBudgetRoom`), before a task's
// confirmation card opens.
//
// What it trades: the token budget above counts only rounds already run, so a queued task counts as
// nothing, and the worker runs WORKER_LONG_TASK_CONCURRENCY tasks (2) for every account at once. Without
// this, one account could queue a task in each of many conversations and hold every worker slot before
// spending a token. Two lets a person start a second task while the first runs; a third waits until one
// finishes. A task parked on a card is not counted: it gives up its slot until the card is answered, and a card
// waits up to six hours, so counting it would keep a person from any long task that long.
//
// Who it stops: an account asking for a long task while it already has this many queued or running. The model
// tells the person to ask again once one finishes. A team account gets the same number.

/** Long tasks (queued or running) one account may have at once. */
export const LONG_TASKS_UNFINISHED_PER_ACCOUNT = 2;
