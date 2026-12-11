// an organisation that runs its own Alpha lets its people sign in with the login it already
// has (Keycloak, Authentik, Cognito, Entra, any OpenID Connect provider), set from env alone.
//
// Our names are OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_PROVIDER_NAME and OIDC_SCOPES.
// The names an Open WebUI install already uses are read as aliases, so an operator moving over keeps
// their env: OPENID_PROVIDER_URL, OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET, OAUTH_PROVIDER_NAME and
// OAUTH_SCOPES. Ours win field by field.
//
// OPENID_PROVIDER_URL is also the Hugging Face provider's variable here (oidcConfig.ts), and our own
// deployments set it for that. So it counts as this provider's issuer only beside Open WebUI's
// OAUTH_CLIENT_ID. Nothing of ours sets that one.
//
// The provider registers through genericOAuth with a discoveryUrl. Better Auth fetches it at startup
// and, when the fetch fails, logs the provider by id and holds it for a retry: a sign-in naming it
// fetches the document again, so an issuer that starts after web works from its first sign-in, and an
// unreachable one never costs the other sign-in methods. ID tokens are verified against the issuer's
// JWKS, and a discovery document without one fails that retry too.
import type { GenericOAuthConfig } from "better-auth/plugins/generic-oauth";

export const ORG_OIDC_PROVIDER_ID = "org-oidc";
const DEFAULT_NAME = "SSO";
const DEFAULT_SCOPES = "openid email profile";
const WELL_KNOWN = "/.well-known/openid-configuration";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Every variable this provider reads, ours first, then Open WebUI's. */
export const ORG_OIDC_ENV_KEYS = [
	"OIDC_ISSUER",
	"OIDC_CLIENT_ID",
	"OIDC_CLIENT_SECRET",
	"OIDC_PROVIDER_NAME",
	"OIDC_SCOPES",
	"OPENID_PROVIDER_URL",
	"OAUTH_CLIENT_ID",
	"OAUTH_CLIENT_SECRET",
	"OAUTH_PROVIDER_NAME",
	"OAUTH_SCOPES",
	"OIDC_ROLES_CLAIM",
	"OIDC_ADMIN_ROLES",
	"ENABLE_OAUTH_ROLE_MANAGEMENT",
	"OAUTH_ROLES_CLAIM",
	"OAUTH_ADMIN_ROLES",
] as const;

type Env = Partial<Record<string, string | undefined>>;

export type OrgOidcDecision =
	| { register: true; config: GenericOAuthConfig; name: string; names: "alpha" | "open-webui" }
	| { register: false; reason: "unset" }
	| { register: false; reason: "incomplete" | "insecure-issuer" | "bad-issuer"; detail: string };

const read = (env: Env, key: string) => (env[key] ?? "").trim() || undefined;

/**
 * The discovery document's URL. Open WebUI's OPENID_PROVIDER_URL is the document's own URL, where an
 * issuer is the bare origin and path, so both are taken: a URL already ending in the well-known path
 * is used as given, and anything else gets it appended.
 */
function discoveryUrlOf(issuer: string): URL {
	const url = new URL(issuer);
	if (!url.pathname.endsWith(WELL_KNOWN)) {
		url.pathname = `${url.pathname.replace(/\/+$/, "")}${WELL_KNOWN}`;
	}
	return url;
}

/** Read the organisation's sign-in provider from env, or say why there is none. */
export function orgOidcProvider(env: Env): OrgOidcDecision {
	const owuiClient = read(env, "OAUTH_CLIENT_ID");
	const issuer = read(env, "OIDC_ISSUER") ?? (owuiClient ? read(env, "OPENID_PROVIDER_URL") : undefined);
	const clientId = read(env, "OIDC_CLIENT_ID") ?? owuiClient;
	const clientSecret = read(env, "OIDC_CLIENT_SECRET") ?? read(env, "OAUTH_CLIENT_SECRET");
	if (!issuer && !clientId && !clientSecret && !read(env, "OIDC_PROVIDER_NAME")) {
		return { register: false, reason: "unset" };
	}
	const missing = [
		!issuer && "OIDC_ISSUER (or OPENID_PROVIDER_URL)",
		!clientId && "OIDC_CLIENT_ID (or OAUTH_CLIENT_ID)",
		!clientSecret && "OIDC_CLIENT_SECRET (or OAUTH_CLIENT_SECRET)",
	].filter(Boolean);
	if (!issuer || !clientId || !clientSecret) {
		return { register: false, reason: "incomplete", detail: `missing ${missing.join(", ")}` };
	}

	let discovery: URL;
	try {
		discovery = discoveryUrlOf(issuer);
	} catch {
		return { register: false, reason: "bad-issuer", detail: `not a URL: ${issuer}` };
	}
	// Plain http only on this machine, where the test run's own mock provider sits.
	if (discovery.protocol !== "https:" && !(discovery.protocol === "http:" && LOOPBACK_HOSTS.has(discovery.hostname))) {
		return { register: false, reason: "insecure-issuer", detail: `${discovery.origin} is not https` };
	}

	const name = read(env, "OIDC_PROVIDER_NAME") ?? read(env, "OAUTH_PROVIDER_NAME") ?? DEFAULT_NAME;
	const scopes = (read(env, "OIDC_SCOPES") ?? read(env, "OAUTH_SCOPES") ?? DEFAULT_SCOPES).split(/[\s,]+/).filter(Boolean);
	return {
		register: true,
		name,
		names: read(env, "OIDC_ISSUER") || read(env, "OIDC_CLIENT_ID") ? "alpha" : "open-webui",
		config: {
			providerId: ORG_OIDC_PROVIDER_ID,
			name,
			clientId,
			clientSecret,
			discoveryUrl: discovery.toString(),
			requireIdTokenVerification: true,
			scopes,
			pkce: true,
		},
	};
}

// Who is an admin, decided by the organisation's login. OIDC_ADMIN_ROLES lists the claim values that
// mean admin, and OIDC_ROLES_CLAIM names the claim (default `roles`; a dotted path such as
// `realm_access.roles` reads a nested one). Open WebUI's names work too: ENABLE_OAUTH_ROLE_MANAGEMENT=true
// with OAUTH_ROLES_CLAIM and OAUTH_ADMIN_ROLES, whose default is `admin` as in Open WebUI. Ours win field
// by field. Unset, the login decides no roles. The decision is applied on every sign-in through this
// provider (configuredAdmins.ts), so taking someone out of the group removes admin at their next sign-in.

export type OrgRoleMapping = { claim: string; adminValues: Set<string> };

// A configured value may contain spaces (a group named "Alpha Admins"), so the setting splits on commas
// only: splitting on spaces too would let a member of a group named "Alpha" match.
const configuredValues = (raw: string) => raw.split(",").map((v) => v.trim()).filter(Boolean);

/** The claim-to-role mapping the env asks for, or null when the login decides no roles. */
export function orgRoleMapping(env: Env): OrgRoleMapping | null {
	const ours = read(env, "OIDC_ADMIN_ROLES");
	const owui = (read(env, "ENABLE_OAUTH_ROLE_MANAGEMENT") ?? "").toLowerCase() === "true";
	if (!ours && !owui) return null;
	const admin = ours ?? read(env, "OAUTH_ADMIN_ROLES") ?? "admin";
	const adminValues = new Set(configuredValues(admin));
	if (adminValues.size === 0) return null;
	const claim = read(env, "OIDC_ROLES_CLAIM") ?? read(env, "OAUTH_ROLES_CLAIM") ?? "roles";
	return { claim, adminValues };
}

/**
 * The claim's values in a profile: a list of strings, or one string split on commas, the same rule as the
 * setting. A group name may contain spaces, so a string is never split on them: a configured value matches
 * only a whole claim value, never a word of a longer one.
 */
function claimValues(profile: Record<string, unknown>, path: string): string[] {
	let value: unknown = profile;
	for (const key of path.split(".")) {
		if (value === null || typeof value !== "object") return [];
		value = (value as Record<string, unknown>)[key];
	}
	if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
	return typeof value === "string" ? configuredValues(value) : [];
}

/** "admin" when the claim carries an admin value, otherwise "member", a missing claim included. */
export function orgClaimRole(mapping: OrgRoleMapping, profile: Record<string, unknown>): "admin" | "member" {
	return claimValues(profile, mapping.claim).some((v) => mapping.adminValues.has(v)) ? "admin" : "member";
}
