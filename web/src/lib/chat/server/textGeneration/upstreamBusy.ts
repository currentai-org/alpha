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

/** The message for the operator's gateway refusing this person because their spend budget is used up,
 *  or null for any other error. `resetSeconds` is the gateway's Retry-After, the time left until the
 *  budget resets; the clock time is given in UTC, since the server does not know the reader's zone. */
export const CAP_BELOW_ONE_REQUEST =
	"This service can't answer this: its spending cap per person is lower than what one answer could cost. Whoever runs it can raise the cap.";

/** True when the operator's gateway refused a request that could never fit its per-person cap: a spend
 *  refusal with no reset time. The operator, not the person, has something to fix. */
export function gatewayCapBelowOneRequest(err: unknown, resetSeconds: number | undefined): boolean {
	return isGatewayBudgetSpent(err) && !resetSeconds;
}

export function gatewayBudgetSpentMessage(
	err: unknown,
	resetSeconds: number | undefined,
	now: Date = new Date()
): string | null {
	if (!isGatewayBudgetSpent(err)) return null;
	// Otari names no reset time when waiting would not help: before calling the model it holds the request's
	// worst case (its input plus the whole answer allowance), and that alone is more than the cap. The person
	// has spent nothing; the operator set the cap too low (gatewayCapBelowOneRequest logs it for them).
	if (!resetSeconds) return CAP_BELOW_ONE_REQUEST;
	const at = new Date(now.getTime() + resetSeconds * 1000).toISOString().slice(0, 16).replace("T", " ");
	return `Budget used up: this service caps what each person can spend. It resets at ${at} UTC, ${retryAfterWords(resetSeconds)}.`;
}
