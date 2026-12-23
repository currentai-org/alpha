/** How a turn is refused when the model gateway will not answer this person (personModels.ts). */
import { error } from "@sveltejs/kit";
import { isLocalModelId } from "$lib/chat/identity";
import { gatewayProblemNow, recheckPersonList } from "$lib/chat/server/personModels";
import { gatewayUsesSignIn } from "$lib/chat/server/gatewaySignIn";
import { gatewayErrorCode, statusOf } from "$lib/chat/server/endpoints/retryPolicy";
import { requestCanServe } from "$lib/chat/server/requestModels";
import { ERROR_MESSAGES } from "$lib/chat/stores/errors";
import { isGatewayProblem, type GatewayProblem } from "$lib/chat/types/GatewayProblem";

// Plain English for a caller that shows `message`. The app's own pages show their translated copy by `reason`.
const REFUSAL: Record<GatewayProblem, string> = {
	sign_in_required: "Your sign-in has ended. Sign in again to keep chatting.",
	sign_in_unavailable: "Your sign-in couldn't be renewed. Try again in a moment, or sign in again.",
	gateway_refused: "Your organisation isn't letting this account use its models right now. If you just joined, try again in a minute. Otherwise ask whoever runs this service.",
	gateway_unavailable: ERROR_MESSAGES.modelUnavailable,
	no_models: "Your organisation hasn't given this account any models. Ask whoever runs this service.",
	model_withdrawn: "This model isn't available to you any more. Pick another one and send again.",
};

/**
 * Refuses, before anything is stored, a request the gateway would refuse. A no-op with the setting off, and
 * for a person's own local endpoint, which the gateway plays no part in.
 */
export async function requireGatewayAccess(modelId: string | undefined): Promise<void> {
	if (!gatewayUsesSignIn() || isLocalModelId(modelId)) return;
	const problem = await gatewayProblemNow();
	// An unreadable list says nothing about the model itself, so a list already in hand lets the turn try.
	if (!problem || (problem === "gateway_unavailable" && requestCanServe())) return;
	error(problem === "gateway_unavailable" ? 503 : problem.startsWith("sign_in") ? 401 : 403, {
		message: REFUSAL[problem],
		reason: problem,
	});
}

/**
 * Why the gateway refused this person mid-turn, or null when the error is something else: the setting is
 * off, or the gateway named a rule of its own that has better copy (a spent budget, a rate limit).
 */
export function gatewayPersonRefusal(err: unknown): { reason: GatewayProblem; message: string } | null {
	if (!gatewayUsesSignIn()) return null;
	const status = statusOf(err);
	const code = (err as { code?: unknown } | null)?.code;
	let reason: GatewayProblem | undefined;
	if (status === 401 && isGatewayProblem(code)) reason = code;
	else if (status === 404) reason = "model_withdrawn";
	else if (status === 401 || (status === 403 && gatewayErrorCode(err) !== "budget_exceeded")) reason = "gateway_refused";
	if (!reason) return null;
	recheckPersonList(); // so the page's next look at their models shows what the gateway just said
	return { reason, message: REFUSAL[reason] };
}
