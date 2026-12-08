// A model API answering 429 gets its own copy instead of the SDK's text, "429 Rate limit
// exceeded", rendered verbatim in the failed turn's bubble. A hosted model's API key can carry a low
// per-minute cap, so a few visitors at once can reach it. The status alone is
// the signal: our own per-session limiter refuses before the stream opens (chat/rateLimit.ts), so a
// 429 that reaches the generation catch always came from the model's host.
//
// The copy names the model and what to do, and deliberately avoids the phrases isRateLimitMessage
// (stores/errors.ts) keys on, because that one means "you sent too many messages", which is not what
// happened here.

//
// The one 429 that is about the person: the operator's own gateway (such as Otari, on a public deploy)
// refusing them under its per-person rule. That gets the composer's own limit copy instead, which
// does contain "too many messages", so the page holds Send and counts down as for our own limit.

import { retryAfterWords } from "../retryAfterWords";
import {
	isBodyBudgetRefusal,
	isGatewayBudgetSpent,
	isGatewayNewUsersPaused,
	isGatewayPolicyLimit,
	isRateLimited,
} from "../endpoints/retryPolicy";

/** The visitor-facing message for a generation error, or null when the error is not a model host
 *  refusing on rate. */
export function upstreamBusyMessage(err: unknown, modelName: string): string | null {
	if (!isRateLimited(err) || isGatewayPolicyLimit(err)) return null;
	return `${modelName} is busy right now, so this reply didn't get through. Wait a minute, then press Retry.`;
}

/** The message for the operator's gateway refusing this person under its own rate rule, or null for
 *  any other error. `waitSeconds` is the gateway's Retry-After, when it named one. */
export function gatewayLimitMessage(err: unknown, waitSeconds: number | undefined): string | null {
	if (!isGatewayPolicyLimit(err)) return null;
	const when = waitSeconds ? `Send will work again ${retryAfterWords(waitSeconds)}.` : "Send will work again in a moment.";
	return `Too many messages: this service limits how often each person can send. ${when}`;
}

/** The message for a gateway that has paused new guests, or null for any other error. */
export function gatewayNewUsersPausedMessage(err: unknown): string | null {
	if (!isGatewayNewUsersPaused(err)) return null;
	return "This service isn't taking new guests right now. Sign in, or try again later.";
}

/** Shown when the operator's gateway refuses with no reset time, so waiting will not help. Otari does that in
 *  two cases: the request's worst case (its input plus the whole answer allowance, held before the model is
 *  called) is more than the whole cap, or the budget never resets and this person has spent it. Either way
 *  only the operator can change it, and this copy is true of both. */
export const CAP_NO_ROOM =
	"This service can't answer this: its spending cap per person has no room for this request, and waiting won't free any. Whoever runs it can raise the cap.";

/** Shown when a gateway that never names a reset time (LiteLLM) refuses a spent person. */
export const BUDGET_SPENT_UNTIMED =
	"Budget used up: this service caps what each person can spend, and yours is spent until the cap resets. Whoever runs it can say when, or raise it.";

/** True when the operator's gateway refused a spend with no reset time: something only the operator can fix.
 *  Only Otari's refusal says so; LiteLLM never names a reset time, so its silence means nothing. */
export function gatewayCapNeedsOperator(err: unknown, resetSeconds: number | undefined): boolean {
	return isGatewayBudgetSpent(err) && !isBodyBudgetRefusal(err) && !resetSeconds;
}

/** The message for the operator's gateway refusing this person's spend, or null for any other error.
 *  `resetSeconds` is the gateway's Retry-After, the time left until the budget resets; the clock time is
 *  given in UTC, since the server does not know the reader's zone. */
export function gatewayBudgetSpentMessage(
	err: unknown,
	resetSeconds: number | undefined,
	now: Date = new Date()
): string | null {
	if (!isGatewayBudgetSpent(err)) return null;
	if (!resetSeconds && isBodyBudgetRefusal(err)) return BUDGET_SPENT_UNTIMED;
	// No reset time: waiting will not help (CAP_NO_ROOM says why; gatewayCapNeedsOperator logs it).
	if (!resetSeconds) return CAP_NO_ROOM;
	const at = new Date(now.getTime() + resetSeconds * 1000).toISOString().slice(0, 16).replace("T", " ");
	return `Budget used up: this service caps what each person can spend. It resets at ${at} UTC, ${retryAfterWords(resetSeconds)}.`;
}
