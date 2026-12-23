/**
 * Who a request's model calls are for, with MODEL_GATEWAY_USES_SIGN_IN on: their token, and the models the
 * gateway lists for them.
 *
 * The list is per person and is kept per person, by Better Auth user id, in a map nothing else reads. It is
 * read again after twenty seconds, so a model added or withdrawn at the gateway shows without a restart. While
 * it cannot be read, the last one is still shown with the reason beside it, and turns are refused.
 */
import type { PersonRegistry } from "$lib/chat/server/models";
import { gatewayUsesSignIn } from "$lib/chat/server/gatewaySignIn";
import { logger } from "$lib/chat/server/logger";
import { personAccessToken } from "$lib/chat/server/personToken";
import { getRequestContext, runWithRequestContext, updateRequestContext } from "$lib/chat/server/requestContext";
import { SignInTokenError } from "$lib/chat/server/signInTokenError";
import type { GatewayProblem } from "$lib/chat/types/GatewayProblem";

/** How often an open page asks for its person's models. A change at the gateway is on screen within this. */
export const PAGE_ASKS_EVERY_MS = 30_000;
/** How long a person's list is used before it is read again. Shorter than the page's period, or every other
 *  time it asked it would be handed the list it already has. */
export const LIST_FRESH_MS = 20_000;
/** After the gateway failed a read, how long before the next one: soon, since access may have just been given. */
const FAILED_FRESH_MS = 5_000;
const MAX_PEOPLE = 1_000;

export type GatewayPerson = {
	/** Better Auth's user id. */
	userId: string;
	/** A token with time left on it, renewed if need be. Throws SignInTokenError. */
	token: () => Promise<string>;
	registry: PersonRegistry;
	/** Why the gateway is not answering this person right now, or undefined when it is. */
	problem?: GatewayProblem;
};

type Listed = { at: number; registry: PersonRegistry; signature?: string; problem?: GatewayProblem };

const EMPTY: PersonRegistry = { models: [] };
const lists = new Map<string, Listed>();
const reading = new Map<string, Promise<Listed>>();

/** @internal Test hook. */
export function forgetPersonLists(): void {
	lists.clear();
	reading.clear();
}

function problemOf(e: unknown): GatewayProblem {
	if (e instanceof SignInTokenError) return e.code;
	const status = (e as { status?: unknown } | null)?.status;
	return status === 401 || status === 403 ? "gateway_refused" : "gateway_unavailable";
}

async function readList(userId: string, before: Listed | undefined): Promise<Listed> {
	try {
		// Asked first so an ended sign-in is told apart from the gateway refusing a good one.
		await personAccessToken(userId);
		const { buildPersonRegistry, fetchPersonCatalog } = await import("$lib/chat/server/models");
		const catalog = await fetchPersonCatalog();
		const signature = JSON.stringify(catalog);
		const registry =
			before?.signature === signature ? before.registry : await buildPersonRegistry(catalog);
		return { at: Date.now(), registry, signature, ...(registry.defaultModel ? {} : { problem: "no_models" as const }) };
	} catch (e) {
		const problem = problemOf(e);
		if (problem !== before?.problem)
			logger.warn({ problem, err: String(e) }, "[gateway-sign-in] a person's model list could not be read");
		// The last list stays on screen, so an open chat keeps its messages and its unsent text while the page
		// says what is wrong. It grants nothing: each turn is refused on `problem`, and each call on the token.
		return { at: Date.now(), problem, registry: before?.registry ?? EMPTY, signature: before?.signature };
	}
}

/** A sign-in problem is never kept: asking again only reads our own database, and someone who has just signed
 *  in again must not be told that they haven't. */
const freshMs = (problem?: GatewayProblem) =>
	!problem ? LIST_FRESH_MS : problem.startsWith("sign_in") ? 0 : FAILED_FRESH_MS;

function currentList(userId: string): Promise<Listed> {
	const held = lists.get(userId);
	if (held && Date.now() - held.at < freshMs(held.problem)) return Promise.resolve(held);
	let pending = reading.get(userId);
	if (!pending) {
		// In a context of this person's own, whoever's request happened to ask.
		pending = runWithRequestContext(() => {
			updateRequestContext({ gatewayPerson: { userId, token: () => personAccessToken(userId), registry: EMPTY } });
			return readList(userId, held);
		})
			.then((listed) => {
				lists.delete(userId);
				lists.set(userId, listed);
				if (lists.size > MAX_PEOPLE) lists.delete(lists.keys().next().value as string);
				return listed;
			})
			.finally(() => reading.delete(userId));
		reading.set(userId, pending);
	}
	return pending;
}

/**
 * Makes `user` the person the current request's model calls are for. A no-op with the setting off, and for
 * a visitor who is not signed in, whose calls to the gateway are then refused.
 *
 * `list: false` skips reading their models, for a request that needs none.
 */
export async function enterGatewayPerson(
	user: { betterAuthUserId?: string } | undefined,
	{ list = true } = {}
): Promise<void> {
	const userId = user?.betterAuthUserId;
	if (!gatewayUsesSignIn() || !userId) return;
	const listed = list ? await currentList(userId) : undefined;
	updateRequestContext({
		gatewayPerson: {
			userId,
			token: () => personAccessToken(userId),
			registry: listed?.registry ?? EMPTY,
			...(listed?.problem ? { problem: listed.problem } : {}),
		},
	});
}

/** Reads this person's list again at their next request: something just said it is out of date. */
export function recheckPersonList(): void {
	const held = lists.get(getRequestContext()?.gatewayPerson?.userId ?? "");
	if (held) held.at = 0;
}

/** Why this request's person cannot be answered, or undefined when they can or the setting is off. */
export function gatewayProblem(): GatewayProblem | undefined {
	if (!gatewayUsesSignIn()) return undefined;
	const person = getRequestContext()?.gatewayPerson;
	return person ? person.problem : "sign_in_required";
}

/**
 * The check a turn makes before it stores anything: the person's token as of now, not as of their last
 * list. Returns the reason to refuse, or undefined to go ahead.
 */
export async function gatewayProblemNow(): Promise<GatewayProblem | undefined> {
	const problem = gatewayProblem();
	if (problem || !gatewayUsesSignIn()) return problem;
	try {
		await getRequestContext()?.gatewayPerson?.token();
		return undefined;
	} catch (e) {
		recheckPersonList();
		return problemOf(e);
	}
}
