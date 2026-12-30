// When a failed model request is worth sending again, and how long to wait first. One place
// for the rules, so the layers that retry do not disagree about them or keep separate budgets.
//
// The rules follow the OpenAI SDK's own retry logic (openai/client.js shouldRetry and
// calculateDefaultRetryTimeoutMillis), which this app switches off (OPENAI_MAX_RETRIES is unset) because
// the SDK cannot see a turn's deadline:
//   - retry 408, 409, 429, 5xx and connection failures; never a cancelled request or another 4xx;
//   - wait what the host asked for, from `retry-after-ms`, then `retry-after` in seconds or as a date;
//   - otherwise back off with full jitter (AWS, "Exponential Backoff And Jitter"), via utils/backoff.ts.
// The one rule added here: a wait is taken only when the retry can still answer inside the turn's
// deadline. A wait that cannot fit gives up at once, so the reader sees the busy notice now rather
// than after a pause that was always going to end the same way. A 502 is the exception: it can come
// from a proxy in front of the host that names a fixed wait, so one that cannot fit gives way to our own.

import { jitteredDelay } from "$lib/chat/utils/backoff";

type Failed = { status?: unknown; statusCode?: unknown; name?: unknown; headers?: unknown };

/** The HTTP status an error carries (`status`, else `statusCode`), or undefined. */
export function statusOf(err: unknown): number | undefined {
	if (typeof err !== "object" || err === null) return undefined;
	const { status, statusCode } = err as Failed;
	if (typeof status === "number") return status;
	if (typeof statusCode === "number") return statusCode;
	return undefined;
}

/** How much of an upstream's error text a log line keeps. */
const UPSTREAM_ERROR_TEXT_CHARS = 300;

/**
 * The upstream's own error text, cut to UPSTREAM_ERROR_TEXT_CHARS, for a failure log line, so the log
 * says why a host refused a call where a bare status (a 402, say) does not. It reads only the error
 * the host sent back (the SDK's message, built from the response body), never the request, so a
 * visitor's message is not logged. Undefined when the failure carries no text.
 */
export function upstreamErrorText(err: unknown): string | undefined {
	const message = err instanceof Error ? err.message : typeof err === "string" ? err : undefined;
	const text = message?.trim();
	if (!text) return undefined;
	return text.length > UPSTREAM_ERROR_TEXT_CHARS ? `${text.slice(0, UPSTREAM_ERROR_TEXT_CHARS)}…` : text;
}

/** An upstream 429: the SDK's RateLimitError, or anything else carrying that status. */
export function isRateLimited(err: unknown): boolean {
	return statusOf(err) === 429;
}

/** The header an operator's model gateway (Otari) names each refusal by: its own `rate_limited` for one of
 *  its rate_limits rules, such as a guest's per-user limit, `upstream_rate_limited` for a provider's 429 it
 *  passes on, `end_user_limit_reached` when a service key holds as many end users as it may (Otari
 *  src/gateway/core/error_codes.py). */
export const GATEWAY_ERROR_CODE_HEADER = "otari-error-code";

/** The code the gateway named this refusal by, or undefined when it named none (a provider called
 *  directly, or a gateway that does not send the header). */
export function gatewayErrorCode(err: unknown): string | undefined {
	return header(err, GATEWAY_ERROR_CODE_HEADER) ?? undefined;
}

/**
 * A 429 the operator's own gateway sent under its own rule, such as one guest over their per-user
 * limit. The model answered other people meanwhile, so this never counts toward its busy mark, and a
 * retry inside the turn meets the same rule, so it is never retried. A provider's 429 the gateway
 * passes on carries `upstream_rate_limited` instead and is still the model being busy.
 */
export function isGatewayPolicyLimit(err: unknown): boolean {
	return isRateLimited(err) && gatewayErrorCode(err) === "rate_limited";
}

/** The gateway refused a new end user because its service key holds as many as it may: new guests
 *  are paused, while everyone it already counts is still answered. */
export function isGatewayNewUsersPaused(err: unknown): boolean {
	return gatewayErrorCode(err) === "end_user_limit_reached";
}

/** The gateway refused this person because their spend budget for the period is used up. Not the
 *  model being busy and not worth a retry: the gateway answers the same until the budget resets. Otari
 *  names it in its header; LiteLLM in its error body's `type` (HTTP 422), with no reset time. */
export function isGatewayBudgetSpent(err: unknown): boolean {
	return gatewayErrorCode(err) === "budget_exceeded" || isBodyBudgetRefusal(err);
}

/** A budget refusal named only in the error body, as LiteLLM sends it: no header, so no reset time. */
export function isBodyBudgetRefusal(err: unknown): boolean {
	const type = typeof err === "object" && err !== null ? (err as { type?: unknown }).type : undefined;
	return gatewayErrorCode(err) === undefined && type === "budget_exceeded";
}

/**
 * The host refused the call for the key we hold, not for the model or the request: the key itself (401,
 * 403), or its budget (402, or a refusal named `budget_exceeded` whatever its status). Every turn on that
 * key fails until someone fixes the key or the budget. Null for any other failure.
 */
export function gatewayRefusal(err: unknown): "key" | "budget" | null {
	const status = statusOf(err);
	if (status === 402 || isGatewayBudgetSpent(err)) return "budget";
	return status === 401 || status === 403 ? "key" : null;
}

/** The whole seconds the host asked us to wait, or undefined when it named no wait. */
export function retryAfterSeconds(err: unknown): number | undefined {
	const ms = retryAfterMs(err);
	return ms === undefined ? undefined : Math.max(1, Math.ceil(ms / 1000));
}

/** An upstream gateway timeout (504): the host gave up waiting on the model, so the model did not answer. */
export function isUpstreamTimeout(err: unknown): boolean {
	return statusOf(err) === 504;
}

/**
 * An upstream answer that says the model is not being served at all right now: a 404 (the router has no
 * working entry for it) or any 5xx. Unlike a 400, our request was not the problem, so a model
 * failing this way counts toward its busy mark and Auto routes around it (modelBusy.ts).
 */
export function isHardUpstreamFailure(err: unknown): boolean {
	const status = statusOf(err);
	return status === 404 || (status !== undefined && status >= 500 && status <= 599);
}

/**
 * A stream that the host opened and then ended in an error event: the gateway's
 * `finish_reason: error` arrives as an in-band `error` payload, which the SDK throws as an APIError
 * carrying the payload's `code` and no HTTP `status`. A 5xx code, or a dropped connection, qualifies;
 * a 429 has its own handling and a cancelled request is never one.
 */
export function isStreamEndedInError(err: unknown): boolean {
	if (isAbort(err)) return false;
	const code = Number((err as { code?: unknown } | null)?.code);
	const status = statusOf(err) ?? (Number.isInteger(code) ? code : undefined);
	if (status !== undefined) return status >= 500 && status <= 599;
	const name = typeof err === "object" && err !== null ? (err as Failed).name : undefined;
	return name === "APIConnectionError";
}

/** A cancelled request: the turn was stopped or a watchdog fired, so nothing should resend it. */
function isAbort(err: unknown): boolean {
	const name = typeof err === "object" && err !== null ? (err as Failed).name : undefined;
	return name === "AbortError" || name === "APIUserAbortError";
}

/** Whether the same request could succeed if sent again, by the SDK's rules. */
function isRetryable(err: unknown): boolean {
	if (isAbort(err) || isGatewayPolicyLimit(err)) return false;
	const status = statusOf(err);
	if (status === undefined) {
		const name = typeof err === "object" && err !== null ? (err as Failed).name : undefined;
		return name === "APIConnectionError" || name === "APIConnectionTimeoutError";
	}
	return status === 408 || status === 409 || status === 429 || status >= 500;
}

function header(err: unknown, key: string): string | null {
	const headers = typeof err === "object" && err !== null ? (err as Failed).headers : undefined;
	if (!headers || typeof headers !== "object") return null;
	if (typeof (headers as Headers).get === "function") return (headers as Headers).get(key);
	const value = (headers as Record<string, unknown>)[key];
	return typeof value === "string" ? value : null;
}

/** The wait the host asked for, in ms, or undefined when it named none (or named a nonsense one). */
function retryAfterMs(err: unknown, now: number = Date.now()): number | undefined {
	const ms = Number.parseFloat(header(err, "retry-after-ms") ?? "");
	if (Number.isFinite(ms) && ms >= 0) return ms;
	const raw = header(err, "retry-after");
	if (!raw) return undefined;
	const seconds = Number.parseFloat(raw);
	if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
	const at = Date.parse(raw);
	return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** What an upstream 429 said, for the log line that records it: the wait the host asked for
 *  and the body the SDK kept, cut to UPSTREAM_BODY_MAX characters. Without the body nobody can tell a
 *  provider's account limit from a gateway's per-key one. */
const UPSTREAM_BODY_MAX = 500;

export function rateLimitDetail(err: unknown): { retryAfterMs?: number; upstream?: string } {
	const detail: { retryAfterMs?: number; upstream?: string } = {};
	const wait = retryAfterMs(err);
	if (wait !== undefined) detail.retryAfterMs = wait;
	const body = typeof err === "object" && err !== null ? (err as { error?: unknown }).error : undefined;
	let text: string | undefined;
	if (typeof body === "string") text = body;
	else if (body !== undefined && body !== null) {
		try {
			text = JSON.stringify(body);
		} catch {
			text = undefined;
		}
	}
	if (!text && err instanceof Error && err.message) text = err.message;
	if (text) detail.upstream = text.slice(0, UPSTREAM_BODY_MAX);
	return detail;
}

export type RetryPolicy = {
	/** Total tries, the first included. */
	maxAttempts: number;
	/** Full-jitter base and ceiling for a wait the host did not name. */
	baseMs: number;
	maxMs: number;
	/** Time an answer still needs after the wait; a retry that leaves less is not taken. */
	reserveMs: number;
};

/**
 * A tool round's policy. A per-minute rate cap does not clear
 * in the 100–300ms the lane retry waits, so the first wait is up to a second and the second up to two.
 * Full jitter can pick a short wait; that is the trade for not sending every waiting turn back at once.
 */
export const TOOL_ROUND_RETRY: RetryPolicy = { maxAttempts: 3, baseMs: 1_000, maxMs: 8_000, reserveMs: 10_000 };

type RetryDecision =
	| { retry: true; delayMs: number; hostAsked: boolean }
	| { retry: false; reason: "not-retryable" | "attempts-spent" | "past-deadline" };

/** Whether to send again after `attempt` (0-based) failed with `err`, and after how long. */
function decideRetry(
	err: unknown,
	attempt: number,
	opts: { policy: RetryPolicy; deadlineAt?: number; now?: number; random?: () => number }
): RetryDecision {
	const { policy } = opts;
	if (!isRetryable(err)) return { retry: false, reason: "not-retryable" };
	if (attempt + 1 >= policy.maxAttempts) return { retry: false, reason: "attempts-spent" };
	const now = opts.now ?? Date.now();
	const fits = (ms: number) => opts.deadlineAt === undefined || now + ms + policy.reserveMs <= opts.deadlineAt;
	const named = retryAfterMs(err, now);
	const asked = named !== undefined && statusOf(err) === 502 && !fits(named) ? undefined : named;
	const delayMs =
		asked ?? jitteredDelay(attempt, { baseMs: policy.baseMs, maxMs: policy.maxMs, random: opts.random });
	if (!fits(delayMs)) return { retry: false, reason: "past-deadline" };
	return { retry: true, delayMs, hostAsked: asked !== undefined };
}

/** A sleep that ends early, rejecting, when the turn is cancelled. */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Run `send`, sending again under `policy` while the failure is retryable and a retry fits the deadline.
 * Only for a request with nothing yielded yet: `send` must fail before any output reaches the reader,
 * which holds for a streamed request whose `create()` rejects on the response status.
 */
export async function withRetry<T>(
	send: (attempt: number) => Promise<T>,
	opts: {
		policy: RetryPolicy;
		deadlineAt?: number;
		signal?: AbortSignal;
		now?: () => number;
		random?: () => number;
		sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
		onRetry?: (info: { attempt: number; delayMs: number; hostAsked: boolean; status?: number }) => void;
	}
): Promise<T> {
	const now = opts.now ?? Date.now;
	const sleep = opts.sleep ?? sleepUnlessAborted;
	for (let attempt = 0; ; attempt++) {
		try {
			return await send(attempt);
		} catch (err) {
			const decision = decideRetry(err, attempt, {
				policy: opts.policy,
				deadlineAt: opts.deadlineAt,
				now: now(),
				random: opts.random,
			});
			if (!decision.retry) throw err;
			opts.onRetry?.({
				attempt,
				delayMs: decision.delayMs,
				hostAsked: decision.hostAsked,
				status: statusOf(err),
			});
			await sleep(decision.delayMs, opts.signal);
		}
	}
}

/** gRPC A6's `retryThrottling`, same shape and same defaults: a failed attempt costs a token, a
 *  successful one returns `tokenRatio`, and below half the bucket we stop hedging. Without this a
 *  gateway-wide failure doubles the request rate against a gateway that is already failing — A6 is
 *  explicit that "throttling also applies to hedged RPCs" for exactly that reason.
 *
 *  Under throttle we fall back to waiting on a single attempt with no hedge, hang
 *  included. That is the intended trade: during a broad failure the turn-level
 *  watchdog is a better backstop than amplifying load. */
export type HedgeThrottle = {
	allows: () => boolean;
	record: (ok: boolean) => void;
};

export function createHedgeThrottle(maxTokens = 10, tokenRatio = 0.1): HedgeThrottle {
	let tokens = maxTokens;
	return {
		allows: () => tokens > maxTokens / 2,
		record: (ok: boolean) => {
			tokens = ok ? Math.min(maxTokens, tokens + tokenRatio) : Math.max(0, tokens - 1);
		},
	};
}
