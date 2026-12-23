/**
 * MODEL_GATEWAY_USES_SIGN_IN: whose token goes to the model gateway (OPENAI_BASE_URL).
 *
 * Off, the default, every call carries the deployment's own key, as it always has. On, a call made for a
 * person carries the access token their organisation sign-in issued, so the gateway applies that person's
 * own spending limit, model list and access, and stops when their account does. There is no way back to
 * the deployment's key while it is on: a call with no signed-in person, or whose token cannot be renewed,
 * is refused here and never leaves the server.
 *
 * It is an env var and not a PostHog flag, against the usual rule, because a flag that cannot be read takes
 * its fallback. The fallback would be the shared key, which is the one thing this setting rules out.
 *
 * Standard OpenID Connect and bearer tokens only. The gateway has to accept the provider's access tokens
 * and to list models per caller at /models; nothing here knows which gateway it is.
 */
import { config } from "$lib/chat/server/config";
import { agentHttpHostIsLocal } from "$lib/chat/server/agentService";
import { ORG_OIDC_ENV_KEYS, orgOidcProvider } from "$lib/chat/server/orgOidc";
import { getRequestContext } from "$lib/chat/server/requestContext";
import { SignInTokenError } from "$lib/chat/server/signInTokenError";

const SETTING = "MODEL_GATEWAY_USES_SIGN_IN";

const read = (key: string): string => ((Reflect.get(config, key) as string | undefined) ?? "").trim();

/** Whether the setting is on. A value that is neither on nor off throws: a typo must not mean "shared key". */
export function gatewayUsesSignIn(): boolean {
	const raw = read(SETTING).toLowerCase();
	if (raw === "" || raw === "false") return false;
	if (raw === "true") return true;
	throw new Error(`${SETTING} must be "true" or "false"`);
}

function originOf(url: string): string {
	try {
		const { origin } = new URL(url);
		return origin === "null" ? "" : origin;
	} catch {
		return "";
	}
}

/**
 * True when `url` is on the model gateway's origin. By origin, not by path: a gateway serves /models,
 * /chat/completions and its own admin routes side by side, and none of them may see the shared key.
 */
export function onModelGateway(url: string): boolean {
	const gateway = originOf(read("OPENAI_BASE_URL"));
	return gateway !== "" && originOf(url) === gateway;
}

/** Refuses to start with the setting on and nothing it can work with. Called once from server init. */
export function assertGatewaySignInAtBoot(): void {
	if (!gatewayUsesSignIn()) return;
	const org = orgOidcProvider(Object.fromEntries(ORG_OIDC_ENV_KEYS.map((k) => [k, config[k]])));
	if (!org.register) {
		throw new Error(
			`${SETTING} needs the organisation's sign-in (OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET): ${"detail" in org ? org.detail : "none is set"}`
		);
	}
	let gateway: URL;
	try {
		gateway = new URL(read("OPENAI_BASE_URL"));
	} catch {
		throw new Error(`${SETTING} needs OPENAI_BASE_URL to be the model gateway's URL`);
	}
	if (gateway.protocol !== "https:" && !(gateway.protocol === "http:" && agentHttpHostIsLocal(gateway))) {
		throw new Error(
			`${SETTING} would send people's sign-in tokens in cleartext: OPENAI_BASE_URL is ${gateway.protocol}//${gateway.hostname}, a host off this stack's network. Use https.`
		);
	}
}

/** The answer a refused call gets, shaped as the gateway's own refusals are so every caller already copes. */
function refusal(e: SignInTokenError): Response {
	return new Response(JSON.stringify({ error: { message: e.message, type: e.code, code: e.code } }), {
		status: 401,
		headers: { "content-type": "application/json" },
	});
}

/**
 * The headers a request to `url` goes out with. `null` leaves the request alone: the setting is off, or
 * the host is not the gateway. A `Response` is the refusal to hand back in place of calling the gateway.
 */
export async function signInHeaders(
	url: string,
	headers: HeadersInit | undefined
): Promise<Headers | Response | null> {
	if (!gatewayUsesSignIn() || !onModelGateway(url)) return null;
	const out = new Headers(headers);
	out.delete("authorization");
	try {
		const person = getRequestContext()?.gatewayPerson;
		if (!person) throw new SignInTokenError("sign_in_required");
		out.set("authorization", `Bearer ${await person.token()}`);
	} catch (e) {
		return refusal(e instanceof SignInTokenError ? e : new SignInTokenError("sign_in_unavailable"));
	}
	return out;
}
