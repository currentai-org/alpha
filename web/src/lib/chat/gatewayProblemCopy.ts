import { m } from '$lib/paraglide/messages.js';
import { base } from '$lib/chat/paths';
import type { GatewayProblem } from '$lib/chat/types/GatewayProblem';

/** What a person is told about a GatewayProblem, or undefined when another message already covers it. */
export function gatewayProblemCopy(problem: GatewayProblem, signedIn: boolean): string | undefined {
	switch (problem) {
		case 'sign_in_required':
			return signedIn ? m.chat_gatewaySignInEnded() : m.chat_gatewaySignInNeeded();
		case 'sign_in_unavailable':
			return m.chat_gatewaySignInNotRenewed();
		case 'gateway_refused':
			return m.chat_gatewayRefused();
		case 'no_models':
			return m.chat_gatewayNoModels();
		case 'model_withdrawn':
			return m.chat_gatewayModelWithdrawn();
		case 'gateway_unavailable':
			// The page and a failed turn both have their own words for a model that can't be reached.
			return undefined;
	}
}

export const offersSignIn = (problem: GatewayProblem): boolean =>
	problem === 'sign_in_required' || problem === 'sign_in_unavailable';

/** The sign-in page for someone who may still have a session here, and back to `from` after. */
export const signInAgainHref = (from: Pick<URL, 'pathname' | 'search'>): string =>
	`${base}/login?again=1&next=${encodeURIComponent(from.pathname + from.search)}`;
