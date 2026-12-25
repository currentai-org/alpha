/**
 * Better Auth server instance — the identity/session source of truth for the new
 * sign-in surface: Google, GitHub, passkey, email-OTP (delivery via Resend), and Hugging Face
 * on `genericOAuth` so it gets the same native account-linking-by-verified-email as every
 * other provider, instead of a second hand-rolled merge path.
 *
 * This instance does NOT populate `event.locals` on its own — the bridge in server/auth.ts's
 * `authenticateRequest` resolves a Better Auth session first and shapes it into the existing
 * `{ user, sessionId, secretSessionId, isAdmin }` contract every other branch in that function returns,
 * so the rest of the app is unaffected by which auth system actually signed someone in.
 *
 * Option shapes follow the INSTALLED package's own source — `getAuthTables` in @better-auth/core,
 * and each plugin's own `.d.mts` — and vary across Better Auth versions. Re-check before bumping
 * the version.
 *
 * BUILT LAZILY (getAuth(), not a top-level `export const`), matching db/client.ts's own "lazy so
 * import-time has no side effects (serverless-friendly: no eager connect at module load)" contract.
 * Constructing the drizzle adapter calls getDb(), which THROWS synchronously if DATABASE_URL/
 * POSTGRES_URL is unset, so a bare top-level `export const auth = betterAuth({ database:
 * authDatabase() })` would crash on import alone in any environment without a DB
 * configured: every cold serverless instance and any DB-less build/test run.
 */
import { DEPLOYMENT } from "$lib/deployment";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getIP, isAPIError } from "better-auth/api";
// Per-plugin subpaths: the better-auth/plugins barrel loads every plugin (~2.6 s), and this
// file sits under every auth spec.
import { emailOTP } from "better-auth/plugins/email-otp";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { organization } from "better-auth/plugins/organization";
import { oAuthProxy } from "better-auth/plugins/oauth-proxy";
import { admin } from "better-auth/plugins/admin";
import { sveltekitCookies } from "better-auth/svelte-kit";
import { passkey } from "@better-auth/passkey";
import { authDatabase } from "$lib/chat/server/authDatabase";
import { config } from "$lib/chat/server/config";
import { OIDConfig } from "$lib/chat/server/oidcConfig";
import { AUTH_BASE_PATH, CIMD_PATH, base } from "$lib/chat/paths";
import { captureServerException } from "$lib/chat/server/errorTracking";
import { logger, securityLogger } from "$lib/chat/server/logger";
import { hashIp } from "$lib/chat/server/db/ipHash";
import { hmacSha256, timingSafeEqual } from "$lib/chat/server/crypto";
import { getRequestEvent } from "$app/server";
import { dev } from "$app/env";
import { deployEnv, isTestDeployment, type DeployEnv } from "$lib/chat/server/deployEnv";
import { mockOidcProvider } from "$lib/chat/server/mockOidc";
import { ORG_OIDC_ENV_KEYS, orgClaimRole, orgOidcProvider, orgRoleMapping } from "$lib/chat/server/orgOidc";
import { huggingFaceOAuthConfig, memoizeAuthUntilRejected } from "$lib/chat/server/authStartup";
import { authBaseURL, authOrigins } from "$lib/chat/server/authOrigins";
import { deploymentInstance, isEventInstance } from "$lib/chat/server/instance";
import { rememberActiveWorkspace, workspaceToResume } from "$lib/chat/server/resumeWorkspace";
import { refreshProviderEmail } from "$lib/chat/server/refreshProviderEmail";
import { accountTokenHooks, encryptOAuthTokens } from "$lib/chat/server/storedSignInTokens";
import { refuseUnverifiedSignUp } from "$lib/chat/server/unverifiedSignUp";
import { stampDeletedWorkspace } from "$lib/chat/server/formerWorkspaces";
import { isReservedTestAddress } from "$lib/chat/server/resend";
import { emailPasswordSignIn, mailTransport, sendMail } from "$lib/chat/server/mailer";
import {
	clearTries,
	countTry,
	rememberSignedInHere,
	signedInHere,
	type TryKind,
} from "$lib/chat/server/db/passwordTryRate";
import {
	CODE_SIGN_IN_OFF_CODE,
	CODE_SIGN_IN_OFF_MESSAGE,
	CODE_TRIES_CODE,
	CODE_TRIES_MESSAGE,
	PASSWORD_TRIES_CODE,
	PASSWORD_TRIES_MESSAGE,
} from "$lib/chat/passwordTries";
import { refuseClosedSignUp, undoLosingFirstSignUp } from "$lib/chat/server/selfHostSignUp";
import { applySignInAdmin, noteOrgClaimRole, orgClaimRoleFor } from "$lib/chat/server/configuredAdmins";
import { deviceIdForSignIn, newDeviceNoticeAccount, noticeNewDevice } from "$lib/chat/server/newDeviceNotice";
import { signInMethod } from "$lib/chat/server/signInMethod";
import { runInBackground } from "$lib/chat/server/vercelBackground";
import {
	JOIN_METHODS,
	CONFIG_CHANGE_RULES,
	RULES_VISIBILITIES,
	joinMethodRefusal,
	workspaceNameRefusal,
} from "$lib/chat/workspacePermissions";
import { defaultAc, adminAc, memberAc, ownerAc } from "better-auth/plugins/organization/access";
import { adminAc as staffAc, adminRoles as staffRoles } from "$lib/chat/server/adminRoles";
import {
	maxInvitesPerDay,
	recordWorkspaceInviteSend,
	workspaceInviteAllowed,
	siteInviteAllowed,
	recordSiteInviteSend,
} from "$lib/chat/server/db/workspaceInviteRate";
import { cancelPendingInvitations, pendingInvitationCount } from "$lib/chat/server/pendingInvitations";
import {
	targetEmailSendAllowed,
	recordTargetEmailSend,
	otpSourceSendAllowed,
	recordOtpSourceSend,
} from "$lib/chat/server/db/targetEmailRate";
import {
	accountExistsForEmail,
	addressCodeAllowedToday,
	newAddressCodeAllowed,
	recordAddressCode,
	recordNewAddressCode,
} from "$lib/chat/server/db/signInCodeRate";
import { recordRateLimitTrip } from "$lib/chat/server/alerting";
import { deployEnvName, deploymentUrl, gitRef, type RuntimeEnv } from "$lib/server/runtimeEnv";
import { isIntegrationRef } from "$lib/server/integrationRefs";

function refuseJoinMethodWithoutAFlow(joinMethod: unknown) {
	const message = joinMethodRefusal(joinMethod);
	if (message) throw new APIError("BAD_REQUEST", { message });
}

// The name travels into the invitation email, so it is checked here and not only by the
// page's input, which any direct call to the API skips.
function refuseUnsendableWorkspaceName(name: unknown) {
	const message = workspaceNameRefusal(name);
	if (message) throw new APIError("BAD_REQUEST", { message });
}

// Unset in local dev (see .env.example) — Better Auth's own per-plugin defaults ("localhost" rpID, a
// matching origin) take over in that case, matching how this repo already treats PUBLIC_ORIGIN
// elsewhere (auth.ts's OIDC redirect URI construction has the same fallback shape).
const publicOrigin = config.PUBLIC_ORIGIN || undefined;

// baseURL must stay this ONE static value: it also seeds passkeyRpId and the cookie Domain below, and
// the develop host (a preview env with its OWN stable custom domain) is correctly served by it.
// Deriving baseURL from VERCEL_URL (the platform's auto-generated *.vercel.app hostname, unspoofable
// unlike a request's Host header) would break that domain, since VERCEL_URL is NEVER a custom domain,
// even on a deployment that has one aliased. No single baseURL value is correct for both "a deployment
// with its own domain" and "a deployment with only an auto-generated one", so the auto-generated
// hostname is ADDED as a second trusted origin below, alongside the static one baseURL already trusts
// implicitly.
//
// Only the installation's own preview hosts (previewTrustedOrigins, src/lib/deployment.ts), never all
// of *.vercel.app. Any Vercel user can mint a *.vercel.app host, and oAuthProxy hands the encrypted
// sign-in payload to whatever callback passes this list, so each pattern names the project and team:
// better-auth's `?` matches one character and `*` any run. Someone could still claim a Vercel project
// named in one of these shapes, which only a check against Vercel's own API would rule out.
const PREVIEW_TRUSTED_ORIGINS = DEPLOYMENT.previewTrustedOrigins;
export function computePreviewTrustedOrigins(env: DeployEnv | null): string[] | undefined {
	return env === "preview" && PREVIEW_TRUSTED_ORIGINS.length ? PREVIEW_TRUSTED_ORIGINS : undefined;
}
const previewTrustedOrigins = computePreviewTrustedOrigins(deployEnv());

// Passkey RP ID is domain-bound by the WebAuthn spec — a credential registered under one origin will
// not authenticate under another (preview URL vs prod, or a scheme/port change). Deriving both from the
// SAME PUBLIC_ORIGIN this app already treats as canonical keeps that one variable as the single source
// of truth rather than hand-tuning two. Known limitation, not a blocker: a passkey registered on a
// preview deploy won't carry to prod, or to a different preview URL next time.
//
// Pinned to the installation's apex (apexDomain, src/lib/deployment.ts) when it names one and
// PUBLIC_ORIGIN's hostname sits under it — a credential (or session cookie, below) scoped to the exact
// hostname would not carry to a sibling subdomain, and a WebAuthn credential already registered narrow
// can't be widened after the fact. Per spec, any subdomain of an RP ID's registrable domain is a valid
// origin for that credential, so pinning to the apex covers every subdomain permanently. Guarded rather
// than unconditional: a preview deploy's real hostname is a *.vercel.app domain, not a subdomain of the
// apex, and the browser rejects an RP ID that isn't a registrable-domain suffix of the actual origin —
// pinning those to the apex would break passkeys there outright, not just leave them narrow.
export const APEX_DOMAIN: string | null = DEPLOYMENT.apexDomain;

/** True when `hostname` is the apex or one of its subdomains, false when there is no apex. Pure,
 * exported for testing — the check that decides whether it's safe to pin the RP ID / cookie Domain to
 * the apex rather than the exact serving hostname. */
export function isApexOrSubdomain(hostname: string | undefined): boolean {
	if (!APEX_DOMAIN) return false;
	return hostname === APEX_DOMAIN || (hostname?.endsWith(`.${APEX_DOMAIN}`) ?? false);
}

// Not isApexOrSubdomain(PUBLIC_ORIGIN's hostname): PUBLIC_ORIGIN is the same `preview` value synced
// identically to every preview deployment, ephemeral or not (no per-branch scoping in Vercel), so it
// would read true on every preview build, including an ephemeral per-PR one whose real serving host is
// a *.vercel.app domain, the case the guard above exists for. Better Auth's session cookie would then
// ship Domain=<apex> from a *.vercel.app response, Chromium discards it on receipt, and a signed-in
// visitor loses their session on the next navigation with nothing logged.
//
// VERCEL_GIT_COMMIT_REF is per-deployment (the actual branch being built), unlike PUBLIC_ORIGIN — only
// the develop host's deployments are built from an integration branch (isIntegrationRef: `main`, which
// deploy.yml builds for it), the one preview with a real subdomain of the apex aliased to it. VERCEL_URL alone is not enough: it's develop's own auto-generated *.vercel.app
// hostname too, not its aliased custom domain. With no apex, computePasskeyRp pins nothing.
//
// Pure and exported for the same reason isApexOrSubdomain above is — a module-level const computed
// once from process.env can't be exercised by a test without reimporting the whole module.
export function computeOriginIsApexOrSubdomain(env: RuntimeEnv): boolean {
	return deployEnvName(env) === "production" || isIntegrationRef(gitRef(env));
}

// The session cookie's name and scope, per deployment. Every deployment's cookie is host-only (no
// Domain attribute), so it goes back only to the host that set it.
//
// production's cookies are `__Host-aip.*`. A browser sends a host-only cookie to no other host under
// the apex, so develop, the status page and the other third-party subdomains never see a production
// session. The `__Host-` prefix also makes the browser refuse a same-name cookie that a subdomain
// tries to plant with Domain=<apex>. It requires Secure, Path=/ and no Domain. Better
// Auth only knows the `__Secure-` prefix, so production turns that off and sets Secure itself. The old
// apex cookies are expired by `expireLegacySessionCookies` (hooks.server.ts).
// Develop and previews keep a name of their own as well, so a sign-in on one never
// overwrites another's cookie.
export const PRODUCTION_COOKIE_PREFIX = "__Host-aip";
const PREVIEW_COOKIE_PREFIX = "aip-preview";
//
// An event instance (mozfest, lugano) is a second production deployment with its own
// database, so it gets `aip-<instance>`, checked before the production branch.
export function computeSessionCookieScope(env: RuntimeEnv): {
	cookiePrefix: string;
	useSecureCookies?: false;
	defaultCookieAttributes?: { secure: true };
} {
	if (isEventInstance(env)) return { cookiePrefix: `aip-${deploymentInstance(env)}` };
	if (deployEnvName(env) === "production") {
		return { cookiePrefix: PRODUCTION_COOKIE_PREFIX, useSecureCookies: false, defaultCookieAttributes: { secure: true } };
	}
	return { cookiePrefix: PREVIEW_COOKIE_PREFIX };
}
const sessionCookieScope = computeSessionCookieScope(process.env);
// The passkey RP ID and its trusted origins, per deployment. On a per-PR preview the browser
// is on the deployment's own *.vercel.app host (VERCEL_URL, the URL the scenario suite resolves), and
// PUBLIC_ORIGIN is develop's shared value, so an RP ID taken from PUBLIC_ORIGIN names a host the
// browser isn't on and every registration is refused. vercel.app is a public suffix, so the RP ID has
// to be that exact hostname. A passkey made there works on that deployment only, which is all a
// throwaway preview needs.
// An event instance registers against its own host, checked before the apex branch. Its
// database holds none of www's passkeys, so an apex RP ID would offer the browser credentials it
// can't verify.
export function computePasskeyRp(
	env: RuntimeEnv,
	publicOrigin: string | undefined
): { rpID: string | undefined; origins: string[] | undefined } {
	if (!publicOrigin) return { rpID: undefined, origins: undefined };
	const origins = authOrigins(publicOrigin, env);
	if (isEventInstance(env)) return { rpID: new URL(publicOrigin).hostname, origins };
	if (APEX_DOMAIN && computeOriginIsApexOrSubdomain(env)) return { rpID: APEX_DOMAIN, origins };
	const ownHost = deploymentUrl(env);
	if (deployEnvName(env) === "preview" && ownHost) {
		return { rpID: ownHost, origins: [...origins, `https://${ownHost}`] };
	}
	return { rpID: new URL(publicOrigin).hostname, origins };
}
// Unset in local dev, like publicOrigin, so the plugin falls back to its own defaults.
const { rpID: passkeyRpId, origins: passkeyOrigins } = computePasskeyRp(process.env, publicOrigin);

// Google and GitHub sign-in on a PR preview's own *.vercel.app host. Every preview sends
// develop's redirect_uri (baseURL comes from PUBLIC_ORIGIN), so the provider calls back to develop,
// which holds no state cookie for a sign-in started elsewhere. oAuthProxy carries the state through
// develop encrypted and hands the profile back to the preview's /oauth-proxy-callback, which must be a
// trusted origin (`computePreviewTrustedOrigins` above). On develop itself the plugin skips proxying, because
// the current origin is productionURL's, and a callback whose state doesn't decrypt falls through to
// the normal handler.
//
// It proxies `/sign-in/social` only, so Hugging Face (genericOAuth) stays develop-only. Passkeys are
// untouched: a PR preview already registers against its own host (computePasskeyRp).
// The proxy secret defaults to BETTER_AUTH_SECRET, which develop and every PR preview already share
// through the `preview` Doppler config along with develop's database, so it grants a preview nothing
// it doesn't hold today. Production never registers it.
export function computeOAuthProxyProductionURL(
	env: DeployEnv | null,
	publicOrigin: string | undefined
): string | undefined {
	return env === "preview" && publicOrigin ? publicOrigin : undefined;
}
const oAuthProxyProductionURL = computeOAuthProxyProductionURL(deployEnv(), publicOrigin);

// The sign-in method for the `[security] sign-in` line, from the request that made the session; "other"
// outside a request (a direct call in a test).
function signInMethodOfThisRequest(): string {
	try {
		return signInMethod(getRequestEvent().url.pathname);
	} catch {
		return "other";
	}
}

// OIDConfig.CLIENT_ID='__CIMD__' is a sentinel, not a real client id — genericOAuth below sends
// whatever's in `clientId` to the provider verbatim (no v6-`discovery()`-style resolution the way
// auth.ts's getOIDCClient has), so passing the sentinel straight through 400s at HF as
// "Invalid client_id". Resolve it the same way auth.ts does: the real
// client_id under CIMD is the URL of this app's own metadata document
// (routes/chat/.well-known/oauth-cimd/+server.ts), built from the same PUBLIC_ORIGIN this file
// already treats as canonical for passkeyRpId above.
const hfClientId =
	OIDConfig.CLIENT_ID === "__CIMD__" && publicOrigin
		? new URL(CIMD_PATH, publicOrigin).toString()
		: OIDConfig.CLIENT_ID;

// The stand-in OIDC provider for the sign-in e2e spec. See mockOidc.ts for why it never
// replaces Hugging Face, never registers on production or at a public address, and cannot take the
// other providers down.
const mockOidc = mockOidcProvider({
	deployEnv: deployEnv(),
	url: config.MOCK_OIDC_PROVIDER_URL,
	clientId: config.MOCK_OIDC_CLIENT_ID,
	clientSecret: config.MOCK_OIDC_CLIENT_SECRET,
});
if (!mockOidc.register && mockOidc.reason === "production") {
	logger.error(
		"[auth] MOCK_OIDC_* is set on production — the mock sign-in provider is refused here; delete those vars from prd"
	);
}
if (!mockOidc.register && mockOidc.reason === "not-loopback") {
	logger.warn(
		{ url: config.MOCK_OIDC_PROVIDER_URL },
		"[auth] MOCK_OIDC_PROVIDER_URL is not a loopback address — the mock sign-in provider registers only beside the test run (CUR-2451), so it is off here"
	);
}

// The organisation's own sign-in provider, for a self-hosted Alpha, read from env (orgOidc.ts).
const orgOidcEnv = Object.fromEntries(ORG_OIDC_ENV_KEYS.map((k) => [k, config[k]]));
const orgOidc = orgOidcProvider(orgOidcEnv);
// Its claim-to-admin mapping, if any: the verified profile's claim is read as Better Auth maps it, and
// the decision is applied when this request's session is created (configuredAdmins.ts).
const orgRoles = orgOidc.register ? orgRoleMapping(orgOidcEnv) : null;
const orgOidcConfig = orgOidc.register
	? {
			...orgOidc.config,
			...(orgRoles && {
				mapProfileToUser: (profile: object) => {
					let request: Request | undefined;
					try {
						request = getRequestEvent().request;
					} catch {
						// no request in scope: nothing to apply the decision to
					}
					if (request) noteOrgClaimRole(request, orgClaimRole(orgRoles, profile as Record<string, unknown>));
					return {};
				},
			}),
		}
	: null;
if (orgOidc.register) {
	logger.info(
		{ provider: orgOidc.config.providerId, name: orgOidc.name, names: orgOidc.names },
		"[auth] organisation sign-in provider registered from env"
	);
	if (orgRoles)
		logger.info(
			{ claim: orgRoles.claim, adminValues: [...orgRoles.adminValues] },
			"[auth] organisation sign-in decides admin from a claim"
		);
} else if (orgOidc.reason !== "unset") {
	logger.error(
		{ reason: orgOidc.reason, detail: orgOidc.detail },
		"[auth] organisation sign-in env is set but unusable, so that provider is off; the other sign-in methods are unaffected"
	);
}

// Defense-in-depth against email bombing: Better Auth's own rate limiter is keyed on (ip, path), not
// the target email (createRateLimitKey, api/rate-limiter/index.mjs) — so from many IPs there's no cap
// at all on how many real emails land on one arbitrary address, existing user or not. This is a
// second, email-keyed limiter. Same "best-effort, in-memory, per-instance" character as Better Auth's
// own default (no secondaryStorage is configured here either) — not a distributed guarantee, just a
// real backstop where none existed for this dimension.
//
// Two independent instances (OTP sends, workspace invitations) rather than one shared map —
// a flood of sign-in codes to an address shouldn't also block a legitimate workspace invite to it, or
// vice versa. Each is still keyed on the target email, not the caller, matching the threat this guards
// against (an app-controlled sender spamming one arbitrary inbox).
function createTargetEmailRateLimiter(windowMs: number, max: number) {
	const recentSendsByEmail = new Map<string, number[]>();
	return function tooManyRecentSends(email: string): boolean {
		const now = Date.now();
		const key = email.toLowerCase();
		const recent = (recentSendsByEmail.get(key) ?? []).filter((t) => now - t < windowMs);
		if (recent.length >= max) {
			recentSendsByEmail.set(key, recent);
			return true;
		}
		recent.push(now);
		recentSendsByEmail.set(key, recent);
		return false;
	};
}

// Better Auth's built-in "admin" role only grants `organization: ["update"]`; "delete" is owner-only
// by default (plugins/organization/access/statement.mjs, adminAc vs ownerAc). This app's workspace
// admin IS Better Auth's "admin" role (creatorRole below), and "owner" is never assigned (the app has
// two roles, admin and member), so without this an app admin calling the plugin's own
// /organization/delete gets a 403 (YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_ORGANIZATION) from the installed
// hasPermission check. This extends rather than replaces the built-in admin role (spreads
// adminAc.statements) so every existing admin ability (invite, remove, cancel) is unaffected; only
// `organization` widens to add "delete".
// A plain module-level object (not built inside buildAuth()) so it's importable by a test with no live
// DB — same lazy-init discipline as sendVerificationOTP/sendWorkspaceInvitationEmail above — and because
// it's the SAME object reference passed into the organization() plugin config below, importing it proves
// the wiring, not just the role definition.
export const ORG_ROLES = {
	admin: defaultAc.newRole({ ...adminAc.statements, organization: ["update", "delete"] }),
	member: memberAc,
	owner: ownerAc,
};

// The roles a workspace member can be given. "owner" stays in ORG_ROLES above only because the plugin
// expects it, but with creatorRole "admin" the plugin's own creator-only check guards "admin", not
// "owner", so an admin could otherwise set anyone to "owner" through /organization/update-member-role.
export const WORKSPACE_MEMBER_ROLES = ["admin", "member"] as const;

// Both run after the plugin's permission checks and before the member row changes. Exported as the same
// object the organization plugin below receives, so a spec can drive the real endpoints with it.
export const WORKSPACE_MEMBER_ROLE_HOOKS = {
	// The role may be a comma-separated list, so every part must be one of WORKSPACE_MEMBER_ROLES.
	beforeUpdateMemberRole: async ({ newRole }: { newRole: string | string[] }) => {
		const parts = (Array.isArray(newRole) ? newRole : [newRole])
			.flatMap((role) => String(role).split(","))
			.map((role) => role.trim());
		const allowed: readonly string[] = WORKSPACE_MEMBER_ROLES;
		if (parts.length === 0 || parts.some((role) => !allowed.includes(role))) {
			throw new APIError("BAD_REQUEST", {
				message: `A workspace member's role can only be ${WORKSPACE_MEMBER_ROLES.join(" or ")}.`,
			});
		}
	},
	// Removing someone also cancels their pending invitations to that workspace. This runs before the
	// member row is deleted; if the cancel fails, the removal fails with it and the admin sees the error.
	beforeRemoveMember: async ({
		user,
		organization,
	}: {
		user: { email: string };
		organization: { id: string };
	}) => {
		await cancelPendingInvitations(organization.id, user.email);
	},
};

// Deliberately loose (10 min / 3 sends) since it's a backstop, not the primary control, and a
// legitimate user rarely needs more retries than that inside one 5-minute-expiry code's lifetime.
// Named so the DB-backed backstop (targetEmailRate.ts) shares the exact same thresholds
// rather than duplicating the literals in a second place.
const OTP_RATE_WINDOW_MS = 10 * 60 * 1000;
// Exported so a test can assert OTP_SOURCE_MAX (targetEmailRate.ts) stays strictly below this — the
// two constants live in different modules and are linked only by a comment on each side otherwise,
// which can drift silently.
export const OTP_RATE_MAX = 3;
const tooManyRecentOTPSends = createTargetEmailRateLimiter(OTP_RATE_WINDOW_MS, OTP_RATE_MAX);

// Better Auth's emailOTP plugin never hands sendVerificationOTP a request object of its own (it's
// declared as a plain (data) => Promise<void> in the plugin's own types) — getRequestEvent() is the
// SAME ambient-access pattern already used for sveltekitCookies(getRequestEvent) above, reading the
// SvelteKit RequestEvent that's active for the whole call chain in a real deploy. Wrapped because a
// direct unit-test call to sendVerificationOTP (no live request) throws here — falling back to null
// is the correct behavior anyway: otpSourceSendAllowed/recordOtpSourceSend both already treat a
// missing IP as "can't track this dimension," same fail-open posture as every other cap in this file.
//
// Logged once (not swallowed silently): a real unit test hitting this path is
// expected and not worth logging every time, but if this ever throws in a live deploy it means the
// source-pair cap has gone dark with nothing showing up anywhere — same "warn once" shape as
// ipHash.ts's warnedNoPepper.
let warnedNoRequestContext = false;
function currentClientAddress(): string | null {
	try {
		return getRequestEvent().getClientAddress();
	} catch (e) {
		if (!warnedNoRequestContext) {
			logger.warn(
				e,
				"[auth] currentClientAddress() failed — email-OTP source-pair cap disabled for this call"
			);
			warnedNoRequestContext = true;
		}
		return null;
	}
}
// Looser (10 min / 10 sends) — an admin legitimately inviting a whole team lands several DIFFERENT
// target emails inside one window, so this only bites a resend flood against the SAME address.
const INVITE_RATE_WINDOW_MS = 10 * 60 * 1000;
const INVITE_RATE_MAX = 10;
const tooManyRecentInvitationSends = createTargetEmailRateLimiter(INVITE_RATE_WINDOW_MS, INVITE_RATE_MAX);

/**
 * Real delivery through the deployment's mailer (mailer.ts: Resend when RESEND_API_KEY is set, as on
 * Preview/Production; else SMTP_URL); otherwise a log-only stub (local dev, or if the key is unset elsewhere) — same
 * "unset → gracefully absent" shape as GOOGLE_CLIENT_ID/GITHUB_CLIENT_ID above. Extracted to a
 * standalone export (not an inline closure in buildAuth()) so it's unit-testable without a live
 * betterAuth() instance — buildAuth() eagerly calls getDb(), which throws without DATABASE_URL — the
 * same move betterAuth.accountMerge.spec.ts already makes for handleOAuthUserInfo.
 *
 * Better Auth's own email-otp route always returns {success:true} to the client no matter what
 * happens here (runInBackgroundOrAwait, in the installed package, unconditionally swallows any
 * exception and never inspects the result) — and that's deliberate on their part, not a bug: a
 * response that let a caller distinguish "email doesn't exist" from "send failed" from "sent fine"
 * would leak account existence and mail-provider health to an unauthenticated caller. So a Resend
 * failure is logged here, not thrown at the surface — this app's own logger (reaching Axiom) is the
 * place a send failure or bad key becomes visible.
 *
 * Past `tooManyRecentSends`, still gated on RESEND_API_KEY: signup-via-email stays on (this is a
 * genuine onboarding path — passkey can't bootstrap a new user cold, and OAuth-only would leave
 * "no single company is the only way in" untrue) but capped per target address, not just per IP.
 */
export async function sendVerificationOTP({
	email,
	otp,
	type,
}: {
	email: string;
	otp: string;
	type: "sign-in" | "email-verification" | "forget-password" | "change-email";
}) {
	// Resend, else SMTP_URL, else no mailer (mailer.ts has the precedence).
	if (mailTransport() === "none") {
		if (dev) {
			// Local dev only: the code has to be readable somewhere or nobody can sign in. In any deploy
			// this branch is a misconfiguration, and a sign-in code must never land in a shipped log line.
			// Under `code`, because log redaction blanks a field named `otp`.
			logger.info({ email, code: otp, type }, "[auth] email-OTP stub — RESEND_API_KEY unset (dev)");
		} else if (emailPasswordSignIn()) {
			// A self-host with no mailer signs people in with email and password instead, and refuses the
			// code routes (codeSignInOff), so only a direct server call reaches this.
			logger.warn(
				{ type },
				"[auth] no mailer (RESEND_API_KEY, SMTP_URL) — email-OTP not sent; this self-host signs in with email and password"
			);
		} else {
			logger.error(
				{ type },
				"[auth] no mailer (RESEND_API_KEY, SMTP_URL) — email-OTP not sent and not logged; sign-in by email is down"
			);
			void captureServerException(new Error("No mailer (RESEND_API_KEY, SMTP_URL) — email-OTP not sent"));
		}
		return;
	}

	// e2e scenario suites mint disposable `e2e-<uuid>@example.org` addresses and read the OTP
	// straight from the database, never opening a mailbox — every real Resend send to that domain is
	// undeliverable and unread, yet still counted against Resend's daily cap. `example.org` is IANA-
	// reserved for documentation (RFC 2606) and publishes a null MX record (RFC 7505) declaring it
	// accepts no mail at all, so no real person can ever hold an address there — the blunt suffix match
	// below cannot misfire on a user. Checked ahead of the rate-limit reads/writes below too, since
	// there's nothing worth tracking for a domain that will never receive mail either way. What this
	// deliberately gives up: the suite no longer exercises the real Resend call for these addresses, a call
	// into a void that only proved "we called Resend," never "mail arrives." Real delivery coverage needs
	// one deliberate test against a domain that can actually receive mail, not one on every e2e run.
	if (isReservedTestAddress(email)) {
		logger.info({ type, domain: "example.org" }, "[auth] email-OTP suppressed — reserved test domain");
		return;
	}

	// This (ip, target) pair check MUST run, and be fully resolved, before either target-wide check below
	// records anything — the whole point is that a single source can contribute at most OTP_SOURCE_MAX
	// toward a victim's target-wide OTP_RATE_MAX budget. Running it after the target-wide DB record would
	// let a pair-blocked 3rd attempt from the SAME source still consume the victim's final target-wide
	// slot, exhausting the whole budget from one source in exactly the number of requests this check
	// exists to prevent. Checked here, before the source has spent anything against the target-wide
	// counters; both records fire together at the bottom, only once every check passes.
	const clientAddress = currentClientAddress();
	if (!(await otpSourceSendAllowed(clientAddress, email))) {
		securityLogger.info(
			{ type, ipHash: hashIp(clientAddress, "rate-limit") },
			"[auth] email-OTP rate-limited by (source, target) pair — skipping Resend send"
		);
		return;
	}

	if (tooManyRecentOTPSends(email)) {
		securityLogger.info({ type }, "[auth] email-OTP rate-limited by target address — skipping Resend send");
		return;
	}

	// DB-backed backstop for the in-memory check above — see targetEmailRate.ts for why the
	// in-memory Map alone is bypassable across Vercel's per-instance serverless model.
	if (!(await targetEmailSendAllowed(email, "otp", OTP_RATE_WINDOW_MS, OTP_RATE_MAX))) {
		securityLogger.info(
			{ type },
			"[auth] email-OTP rate-limited by target address (DB-backed) — skipping Resend send"
		);
		return;
	}
	// The caps above are per address, so a script rotating addresses passes them all. Both daily
	// caps below apply only to addresses with no account. Spending either stops a new sign-up for the day,
	// never an existing account's sign-in, which keeps only the 10-minute caps above: a daily cap on a
	// member's own address would let anyone who knows it lock them out for 24 hours.
	const isNewAddress = !(await accountExistsForEmail(email));
	if (isNewAddress && !(await addressCodeAllowedToday(email))) {
		securityLogger.info({ type }, "[auth] email-OTP over the per-address daily cap — skipping Resend send");
		return;
	}
	if (isNewAddress && !(await newAddressCodeAllowed())) {
		securityLogger.warn({ type }, "[auth] site-wide ceiling on sign-in codes to new addresses reached (CUR-4172)");
		void recordRateLimitTrip("otp-site-new-ceiling", {
			limitName: "the daily ceiling on sign-in codes to new addresses",
			identity: "signed-out requests across many addresses",
		});
		return;
	}
	void recordTargetEmailSend(email, "otp", OTP_RATE_WINDOW_MS);
	void recordOtpSourceSend(clientAddress, email, OTP_RATE_WINDOW_MS);
	if (isNewAddress) {
		void recordAddressCode(email);
		void recordNewAddressCode();
	}

	const sent = await sendMail({
		to: email,
		// Code stays in the body only, not the subject — considered putting it in the subject too
		// (skips opening the email) but decided against it: the subject line is visible in
		// lock-screen/notification previews and mail-server logs, and that exposure isn't worth the
		// one extra tap it saves.
		subject: "Your Alpha sign-in code",
		text: `Your sign-in code is ${otp}. It expires in 10 minutes. If you didn't request this, you can ignore this email.`,
	});
	if (!sent) return;

	if (!sent.ok) {
		const name = MAILER_NAME[sent.via];
		logger.error({ type, status: sent.status, body: sent.body }, `[auth] ${name} send failed`);
		void captureServerException(new Error(`${name} send failed: ${sent.status}`));
		return;
	}

	// `newAddress` lets the `email-share-ceiling` verify query tell a code to an existing account, which
	// still sends past the site-wide ceiling, from one to a new address, which must not.
	if (sent.via === "resend")
		logger.info({ type, resendId: sent.id, newAddress: isNewAddress }, "[auth] email-OTP sent via Resend");
	else logger.info({ type, messageId: sent.id, newAddress: isNewAddress }, "[auth] email-OTP sent via SMTP");
}

/** The transport's name in a log line. */
const MAILER_NAME = { resend: "Resend", smtp: "SMTP" } as const;

/**
 * Real Resend delivery for a workspace invitation — wired as the organization plugin's own
 * `sendInvitationEmail` hook below. Same shape as sendVerificationOTP (dev-log stub when
 * RESEND_API_KEY is unset, failure logged not thrown, per-target-email rate cap): Better Auth's own
 * invite-member route calls this via `runInBackgroundOrAwait`, which swallows whatever it throws, so a
 * Resend failure only becomes visible through this file's own logger.
 *
 * `origin` is resolved by the caller (buildAuth's plugin config) from the same PUBLIC_ORIGIN-or-
 * request.url fallback auth.ts already uses for its own redirect URIs, not duplicated here.
 */
export async function sendWorkspaceInvitationEmail({
	id,
	email,
	organizationName,
	inviterEmail,
	acceptUrl,
}: {
	id: string;
	email: string;
	organizationName: string;
	inviterEmail: string;
	acceptUrl: string;
}) {
	if (mailTransport() === "none") {
		if (dev) {
			logger.info(
				{ email, id, acceptUrl },
				"[auth] workspace-invite email stub — RESEND_API_KEY unset (dev)"
			);
		} else {
			logger.error(
				{},
				"[auth] no mailer (RESEND_API_KEY, SMTP_URL) — workspace-invite email not sent and not logged"
			);
			void captureServerException(new Error("No mailer (RESEND_API_KEY, SMTP_URL) — workspace-invite email not sent"));
		}
		return;
	}

	// workspaces.spec.ts invites a fresh `@example.org` address on every run and checks the
	// Pending row, never the mailbox. Checked before the rate limiters, as in sendVerificationOTP.
	if (isReservedTestAddress(email)) {
		logger.info({ domain: "example.org" }, "[auth] workspace-invite suppressed — reserved test domain");
		return;
	}

	if (tooManyRecentInvitationSends(email)) {
		securityLogger.info({}, "[auth] workspace-invite rate-limited by target address — skipping Resend send");
		return;
	}

	// DB-backed backstop for the in-memory check above — see targetEmailRate.ts.
	if (!(await targetEmailSendAllowed(email, "invite", INVITE_RATE_WINDOW_MS, INVITE_RATE_MAX))) {
		logger.info(
			{},
			"[auth] workspace-invite rate-limited by target address (DB-backed) — skipping Resend send"
		);
		return;
	}
	void recordTargetEmailSend(email, "invite", INVITE_RATE_WINDOW_MS);

	const sent = await sendMail({
		to: email,
		// The subject is fixed text and the body names who sent it, so the part a stranger
		// controls (the workspace name, already refused if it holds a link) never leads the email.
		subject: "You've been invited to a workspace on Alpha",
		text: `${inviterEmail} invited you to join the workspace "${organizationName}" on Alpha. Accept the invitation: ${acceptUrl}\n\nIf you don't know ${inviterEmail}, you can ignore this email.`,
	});

	if (!sent) return;

	if (!sent.ok) {
		const name = MAILER_NAME[sent.via];
		logger.error({ status: sent.status, body: sent.body }, `[auth] ${name} send failed (workspace invite)`);
		void captureServerException(new Error(`${name} send failed (workspace invite): ${sent.status}`));
		return;
	}

	if (sent.via === "resend")
		logger.info({ resendId: sent.id, invitationId: id }, "[auth] workspace-invite email sent via Resend");
	else logger.info({ messageId: sent.id, invitationId: id }, "[auth] workspace-invite email sent via SMTP");
}

/**
 * The organization plugin's `sendInvitationEmail` hook. Exported so a spec can hand the plugin this
 * same function and read the mail a real invite produces.
 *
 * Same PUBLIC_ORIGIN-or-request-origin fallback as auth.ts's own OIDC redirect URI (getOIDCClient):
 * publicOrigin is unset in local dev, and request is the live invite call's own Request, so its
 * origin is always the right one to fall back to.
 */
export async function sendInvitationEmailFromPlugin(
	data: { id: string; email: string; organization: { name: string }; inviter: { user: { email: string } } },
	request?: Request
) {
	const origin = publicOrigin || (request ? new URL(request.url).origin : undefined);
	const acceptUrl = new URL(`${base}/workspace/accept/${data.id}`, origin ?? "http://localhost:5173").toString();
	await sendWorkspaceInvitationEmail({
		id: data.id,
		email: data.email,
		organizationName: data.organization.name,
		inviterEmail: data.inviter.user.email,
		acceptUrl,
	});
}

/**
 * The invitation caps, checked before the invitation row exists. Counted in the
 * send path, a capped invite left a Pending row nobody would ever receive. The per-inviter cap
 * goes first so one account's refusal never spends a site-wide slot. The site-wide ceiling
 * guards Resend's quota and real inboxes, so an invite to the reserved test domain, which never
 * reaches Resend, doesn't count against it.
 * An invite also shows in the invitee's account menu, with no mail sent, so the number one
 * address can be holding is capped for every address, the reserved test domain included. Fails open
 * on a read error, like the caps above.
 */
const MAX_PENDING_INVITES_PER_ADDRESS = 5;

export async function refuseOverInviteCaps(
	inviter: { id: string; createdAt?: Date | string | null },
	email: string
) {
	const inviterId = inviter.id;
	if (!(await workspaceInviteAllowed(inviterId, inviter.createdAt))) {
		throw new APIError("TOO_MANY_REQUESTS", {
			message: `You've sent ${maxInvitesPerDay(inviter.createdAt)} invitations a day, the daily limit. Try again tomorrow.`,
		});
	}
	const pending = await pendingInvitationCount(email);
	if (pending !== null && pending >= MAX_PENDING_INVITES_PER_ADDRESS) {
		throw new APIError("TOO_MANY_REQUESTS", {
			message: "That address can't take more workspace invitations until it answers the ones it has.",
		});
	}
	const sendsMail = !isReservedTestAddress(email);
	if (sendsMail && !(await siteInviteAllowed(inviter.createdAt))) {
		securityLogger.warn({}, "[auth] site-wide workspace-invite ceiling reached (CUR-3194)");
		void captureServerException(new Error("Site-wide workspace-invite ceiling reached (CUR-3194)"));
		// One alert line once refusals pile up, as the sign-in-code ceiling does.
		void recordRateLimitTrip("invite-site-ceiling", {
			limitName: "the daily ceiling on workspace invitations",
			identity: "signed-in accounts across many addresses",
		});
		throw new APIError("TOO_MANY_REQUESTS", {
			message: "Alpha has sent as many workspace invitations as it can today. Try again tomorrow.",
		});
	}
	await recordWorkspaceInviteSend(inviterId);
	if (sendsMail) await recordSiteInviteSend(inviter.createdAt);
}

/**
 * The roles an invitation may give: the two the workspace settings page shows and its last-admin rule
 * counts. Better Auth also accepts its built-in "owner", which nothing in this app reads, so a member
 * invited as owner would hold the plugin's owner powers while the page showed them as neither.
 */
export const WORKSPACE_INVITE_ROLES: readonly string[] = ["admin", "member"];

/** Runs before the invitation row exists: an unknown role is refused first, then the caps are counted. */
export async function beforeCreateWorkspaceInvitation({
	invitation,
	inviter,
}: {
	invitation: { email: string; role: string };
	inviter: { id: string; createdAt?: Date | string | null };
}) {
	const roles = invitation.role.split(",").map((role) => role.trim());
	const unknown = roles.filter((role) => !WORKSPACE_INVITE_ROLES.includes(role));
	if (unknown.length > 0) {
		throw new APIError("BAD_REQUEST", {
			message: `A workspace invitation can make someone an admin or a member, not ${unknown.join(", ")}.`,
		});
	}
	await refuseOverInviteCaps(inviter, invitation.email);
}

// The email-OTP plugin's own built-in per-(ip,path) rate limit (3/60s independently on
// EACH of several paths, node_modules/better-auth/dist/plugins/email-otp/index.mjs) makes the e2e
// scenario suite sleep ahead of a refusal it deliberately never wants to trip — see
// e2e/scenarios/helpers/signIn.ts's own otpRateLimitState comment. Better Auth's top-level
// rateLimit.customRules exposes a per-request function that can return `false` to skip the limit
// entirely for one call (node_modules/better-auth/dist/api/rate-limiter/index.mjs:259-276), keyed by
// exact path — used here rather than the plugin's OWN `rateLimit` option because that option sets a
// single static {window,max} uniformly across every path the plugin defines it for, so touching it
// would also loosen check-verification-otp, the actual brute-force guard on the code itself.
//
// Two paths carry this carve-out, both wired to the SAME function below because both share the
// request body's `email` field: `/email-otp/send-verification-otp` (the send) and `/sign-in/email-otp`
// (this app's real verify call — +page.svelte's verifyOtp() calls authClient.signIn.emailOtp(),
// which resolves to this path, NOT `/email-otp/check-verification-otp`; it has its own independent
// 3/60s bucket, a different (ip, path) key from the send, so carving out only the send still leaves the
// suite's verify rejected with "Too many requests"). `/email-otp/check-verification-otp` itself stays
// untouched — this app never calls it, so carving it out would only be exposure with no suite benefit.
//
// Three conditions, ALL required, so this can only ever narrow what one specific request skips — it
// never widens the cap for a real user, on either path:
//   1. deployEnv() must be explicitly "preview" or "development" — an allow-list, not `!== "production"`,
//      so a misconfigured/undeclared environment (deployEnv() returning null) fails closed rather than
//      being treated as "not production". Reads deployEnv(), not raw VERCEL_ENV: reading the host var
//      directly is the mistake this module exists to prevent.
//   2. a secret header matching E2E_OTP_BYPASS_TOKEN, set ONLY in Doppler's preview/dev configs, never
//      prd — so even a defect in condition 1 can't fire in production, because the value the header
//      would need to match doesn't exist there. Compared as fixed-width HMAC digests, the same
//      pattern as safety/screen/+server.ts and hooks/handle.ts — never a raw string `===`.
//   3. the request's target email ends with @example.org — the one domain sendVerificationOTP above
//      already proves inert: it suppresses both the real send AND the app's own (ip,target)/
//      target-wide OTP_RATE_MAX budget for it, before either ever runs. Stacking this means a leaked
//      header secret is bounded to hammering an endpoint that can only ever no-op — not "bypass the
//      send cap for any target on any preview," which conditions 1+2 alone would allow.
// Any condition failing echoes currentRule back unchanged (the customRules type signature is
// `false | Rule`, no `undefined` — echoing the rule Better Auth already resolved is the typed
// equivalent of "apply the real limit", never widening it).
const OTP_BYPASS_HASH_LABEL = "otp-send-cap-carveout-v1";

export async function otpSendCapCarveOut(
	req: Request,
	currentRule: { window: number; max: number }
): Promise<false | { window: number; max: number }> {
	if (!isTestDeployment()) return currentRule;

	const bypassSecret = config.E2E_OTP_BYPASS_TOKEN;
	if (!bypassSecret) return currentRule;
	const [supplied, expected] = await Promise.all([
		hmacSha256(OTP_BYPASS_HASH_LABEL, req.headers.get("x-e2e-otp-bypass") ?? ""),
		hmacSha256(OTP_BYPASS_HASH_LABEL, bypassSecret),
	]);
	if (!timingSafeEqual(supplied, expected)) return currentRule;

	// req.clone() so this doesn't consume the body the real route handler still needs to read.
	const parsed = (await req
		.clone()
		.json()
		.catch(() => null)) as { email?: unknown } | null;
	if (typeof parsed?.email !== "string" || !parsed.email.toLowerCase().endsWith("@example.org")) {
		return currentRule;
	}

	return false;
}

// Better Auth keys its sign-in caps on (client IP, path), 3 per 10 s for /sign-in/* and 3 per
// 60 s for the email-code send, so everyone behind one venue or conference NAT address shares them
// and the fourth visitor is told "Too many requests". The multiplier raises the per-IP max for the
// sign-in family only and keeps each window. The real guards stay: the per-address and per-source
// OTP send caps, and the per-code attempt limit. check-verification-otp is not
// listed, so it keeps the built-in cap.
export const SIGN_IN_SHARED_IP_MULTIPLIER = 20;

export async function venueSignInRule(
	req: Request,
	currentRule: { window: number; max: number }
): Promise<false | { window: number; max: number }> {
	const carved = await otpSendCapCarveOut(req, currentRule);
	if (carved === false) return false;
	return { window: carved.window, max: carved.max * SIGN_IN_SHARED_IP_MULTIPLIER };
}

// The routes that check a password or a sign-in code against an account, and which counter each draws on.
const CODE_TRY_PATHS = new Set(["/sign-in/email-otp", "/email-otp/verify-email", "/email-otp/reset-password"]);
export function tryKindFor(path: string | undefined, body: unknown): TryKind | null {
	const fields = (body ?? {}) as { email?: unknown; otp?: unknown };
	if (typeof fields.email !== "string") return null;
	if (path === "/sign-in/email") return "password";
	if (path && CODE_TRY_PATHS.has(path) && typeof fields.otp === "string") return "code";
	return null;
}

// Every route the email-OTP plugin mounts: /email-otp/*, /sign-in/email-otp and /forget-password/email-otp.
function isEmailCodePath(path: string | undefined): boolean {
	return !!path && (path.startsWith("/email-otp/") || path.endsWith("/email-otp"));
}

// A self-host with no mailer signs in with email and password, and no code can reach anyone, so the code
// routes are refused rather than issuing codes nobody receives. Local dev keeps them: its codes are logged.
export function codeSignInOff(path: string | undefined): boolean {
	return !dev && isEmailCodePath(path) && emailPasswordSignIn();
}

// Kept as a plain function (not inlined into getAuth) so `ReturnType<typeof buildAuth>` below infers
// the CONCRETE options type TypeScript resolved from this literal — `ReturnType<typeof betterAuth>`
// directly would widen to the generic `Auth<BetterAuthOptions>`, which the specific instance built here
// (with its own literal plugins/database/etc. types) isn't assignable to.
function buildAuth() {
	return betterAuth({
			database: authDatabase(),
			secret: config.BETTER_AUTH_SECRET,
			// Production answers on www. and chat. per request; everywhere else this is still
			// the static PUBLIC_ORIGIN. See authOrigins.ts.
			baseURL: authBaseURL(publicOrigin, process.env),
			// Pinned on every surface: every OAuth callback registered with Google, GitHub and
			// Hugging Face carry this path. A reserved path (paths.ts).
			basePath: AUTH_BASE_PATH,
			// Additive-only: no window/max here, so production's built-in 3/60s default on every email-otp path
			// (including the two named below) is unchanged. customRules can only skip the limit for a path key it
			// matches, and only when otpSendCapCarveOut's three conditions all hold (see its own comment above);
			// same function for both, since both requests carry the same `email` body field the function reads.
			// findVerificationValue purges all lapsed verification rows on every call (better-auth
			// db/internal-adapter.mjs). Once anyone else signs in, a person's lapsed code has been purged before
			// they type it; the verify then finds nothing and answers "Invalid OTP", shown as "That code doesn't
			// match" in place of the copy for a lapsed code. The daily cron sweeps lapsed rows instead
			// (db/cleanup.ts), and a code its own verify finds lapsed is still deleted then.
			verification: { disableCleanup: true },
			// Counters live in the database (rate_limit table), not each instance's memory, so the per-IP
			// limit on sign-in codes holds across serverless instances.
			rateLimit: {
				storage: "database",
				customRules: {
					"/email-otp/send-verification-otp": venueSignInRule,
					"/sign-in/email-otp": venueSignInRule,
					"/sign-in/*": venueSignInRule,
				},
			},
			// Without this, baseURL's own origin is the ONLY trusted origin (checked against the
			// installed source: origin-check.mjs's validateOrigin matches the request's Origin/Referer
			// header against context.trustedOrigins, which defaults to just [baseURL]) — so an ephemeral
			// PR-preview deploy, whose real hostname is never baseURL's static value, fails this check on
			// every request. The wildcard is scoped to Vercel's own domain, not attacker-controlled: an
			// Origin header reflects the REQUESTING PAGE's real origin (browser-enforced on fetch/XHR, not
			// spoofable by page script the way a Host header is), so this only ever matches a page actually
			// served from one of this team's preview deployments.
			trustedOrigins: previewTrustedOrigins,
			// Every deployment's session cookie is host-only under a name of its own: `__Host-aip` on
			// production, a separate name elsewhere. See computeSessionCookieScope above.
			advanced: sessionCookieScope,
			// disableImplicitLinking, not an empty trustedProviders list, is the switch for "no silent
			// cross-provider merge" (betterAuth.accountMerge.spec.ts). In the installed source
			// (oauth2/link-account.mjs) the implicit-link gate is `isTrustedProvider || userInfo.emailVerified`,
			// and Google and GitHub both assert emailVerified in their own OAuth response, so an empty
			// trustedProviders array does not block them; only disableImplicitLinking does. `enabled: true` keeps
			// the explicit flow (Settings → Account → Linked providers → Link) working, a deliberate, consented
			// action, not the implicit at-sign-in merge this guards against. The refused case surfaces as
			// `account_not_linked` on the sign-in page (login/+page.svelte) rather than a silent merge or a
			// dead-end redirect.
			// The default also requires the linking provider's email to match the signed-in user's on this same
			// explicit flow, which doesn't need it, since the flow's own
			// authentication (a live session plus a completed OAuth round trip) is already stronger
			// than an email match, and a real person legitimately holds a work and a personal Hugging
			// Face account on different addresses. Safe to relax: every per-user table here keys on
			// shadowUserId (auth.ts, sha256 of Better Auth's own opaque user.id), never on
			// email, and Better Auth's own applyUpdateUserInfoOnLink (oauth2/link-account.mjs) excludes
			// email from what a link can update — so a link never touches user.email and can't reach
			// another account's rows.
			// A first sign-in through a provider makes an account only when the provider says the address is
			// verified (unverifiedSignUp.ts). A returning OAuth sign-in takes the provider's new email when it
			// is verified and nobody else holds it (refreshProviderEmail.ts), and never refuses a sign-in.
			user: {
				validateUserInfo: async (data, ctx) => {
					const refused = refuseUnverifiedSignUp(data);
					if (refused) return refused;
					await refreshProviderEmail(data, ctx.context.internalAdapter);
				},
			},
			account: {
				encryptOAuthTokens,
				accountLinking: {
					enabled: true,
					disableImplicitLinking: true,
					allowDifferentEmails: true,
				},
			},
			// A new session starts in the workspace the person last chose, rather than Personal.
			// The org plugin's setActive, create, accept-invitation and delete all write the session
			// through internalAdapter.updateSession, which runs update.after with the whole row; sign-out
			// deletes that row, so the choice is kept on the user (resumeWorkspace.ts).
			databaseHooks: {
				account: accountTokenHooks,
				// A self-host with no mailer: the first password account succeeds and password sign-up
				// closes after it, unless ALPHA_OPEN_SIGNUP=true (selfHostSignUp.ts). Both hooks return at
				// once on any other route or deployment.
				user: {
					create: {
						before: async (_user, ctx) => {
							await refuseClosedSignUp(ctx);
						},
						after: async (created, ctx) => {
							await undoLosingFirstSignUp(created, ctx);
						},
					},
				},
				session: {
					create: {
						before: async (session) => {
							if (session.activeOrganizationId) return;
							const activeOrganizationId = await workspaceToResume(session.userId);
							if (!activeOrganizationId) return;
							return { data: { ...session, activeOrganizationId } };
						},
						// One security line per new session, which is what a sign-in is here. The
						// account is hashed by the logger; the network is hashed here, in the same domain as
						// the per-IP rate limit so the two can be matched.
						after: async (session, ctx) => {
							// Admin from ALPHA_ADMIN_EMAILS and the organisation login's claim (configuredAdmins.ts).
							// Awaited, so the first request after sign-in sees the role.
							try {
								let request: Request | undefined;
								try {
									request = getRequestEvent().request;
								} catch {
									// no request in scope (a direct call in a test): no claim to apply
								}
								const changed = await applySignInAdmin(session.userId, orgClaimRoleFor(request));
								if (changed)
									securityLogger.info(
										{ event: "sign-in-admin", change: changed, user: session.userId },
										`[security] sign-in ${changed === "granted" ? "granted" : "removed"} admin`
									);
							} catch (err) {
								logger.warn({ err }, "[sign-in-admin] setting admin failed — the sign-in stands");
							}
							securityLogger.info(
								{
									event: "sign-in",
									user: session.userId,
									ipHash: hashIp(session.ipAddress, "rate-limit"),
									via: signInMethodOfThisRequest(),
								},
								"[security] sign-in"
							);
							// Mail the account when this device is new to it. In the background, so
							// the sign-in response never waits on the lookups or on Resend.
							let origin = publicOrigin;
							try {
								origin ??= getRequestEvent().url.origin;
							} catch {
								// no request in scope (a direct call in a test); noticeNewDevice sends nothing without one
							}
							// The device cookie rides on this sign-in's response, so the flag is read and the
							// cookie set here; only the lookup and the email run in the background.
							const account = ctx ? await newDeviceNoticeAccount(session.userId) : null;
							let deviceId: string | undefined;
							try {
								if (account && ctx) deviceId = await deviceIdForSignIn(ctx);
							} catch (err) {
								logger.warn({ err }, "[new-device-notice] device cookie failed — the sign-in stands");
							}
							if (account && deviceId)
								await runInBackground(
									noticeNewDevice({
										userId: session.userId,
										email: account.email,
										deviceId,
										userAgent: session.userAgent,
										origin,
									})
								);
						},
					},
					update: {
						after: async (session) => {
							if (!("activeOrganizationId" in session)) return;
							await rememberActiveWorkspace(
								session.userId,
								session.activeOrganizationId as string | null | undefined
							);
						},
					},
				},
			},
			// Google and GitHub gate independently — each is simply absent from the sign-in screen when
			// its own client id is unset, same posture as every other optional provider here.
			// A self-host with no mailer (mailer.ts emailPasswordSignIn): nobody can receive a sign-in code,
			// so Better Auth's own email-and-password sign-in takes its place on the sign-in page. Unverified by
			// necessity, as there is no mail to verify with; the operator owns who reaches the stack. Never on a
			// hosted deployment. The email-OTP plugin stays registered, since a self-host that adds a mailer goes
			// back to codes, but every code route is refused while there is no mailer (codeSignInOff).
			// Wrong passwords and wrong sign-in codes are counted per account and per account and address, before
			// the password or code is checked (db/passwordTryRate.ts). The address is the one Better Auth's own
			// rate limit reads. A browser that has signed in to the account before skips the account-wide count.
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					// 403, not 404: the route exists and answers once a mailer is configured, and the sign-in page
					// shows the message whatever the status.
					if (codeSignInOff(ctx.path)) {
						throw new APIError("FORBIDDEN", { code: CODE_SIGN_IN_OFF_CODE, message: CODE_SIGN_IN_OFF_MESSAGE });
					}
					const kind = tryKindFor(ctx.path, ctx.body);
					if (!kind) return;
					const address = getIP(ctx.request ?? ctx.headers ?? new Headers(), ctx.context.options);
					const here = await signedInHere(ctx, ctx.body.email);
					if (await countTry(kind, ctx.body.email, address, Date.now(), here)) return;
					throw new APIError("TOO_MANY_REQUESTS", {
						code: kind === "password" ? PASSWORD_TRIES_CODE : CODE_TRIES_CODE,
						message: kind === "password" ? PASSWORD_TRIES_MESSAGE : CODE_TRIES_MESSAGE,
					});
				}),
				after: createAuthMiddleware(async (ctx) => {
					const kind = tryKindFor(ctx.path, ctx.body);
					if (!kind) return;
					const returned = ctx.context.returned;
					if (returned === undefined || isAPIError(returned) || returned instanceof Error) return;
					if (returned instanceof Response && !returned.ok) return;
					const address = getIP(ctx.request ?? ctx.headers ?? new Headers(), ctx.context.options);
					await clearTries(kind, ctx.body.email, address, await signedInHere(ctx, ctx.body.email));
					await rememberSignedInHere(ctx, ctx.body.email);
				}),
			},
			emailAndPassword: {
				enabled: emailPasswordSignIn(),
				requireEmailVerification: false,
				autoSignIn: true,
			},
			socialProviders: {
				...(config.GOOGLE_CLIENT_ID
					? {
							google: {
								clientId: config.GOOGLE_CLIENT_ID,
								clientSecret: config.GOOGLE_CLIENT_SECRET,
							},
						}
					: {}),
				...(config.GITHUB_CLIENT_ID
					? {
							github: {
								clientId: config.GITHUB_CLIENT_ID,
								clientSecret: config.GITHUB_CLIENT_SECRET,
							},
						}
					: {}),
			},
			plugins: [
				// per-person staff roles for /chat/admin; what each role may do is adminRoles.ts.
				// No role holds `user:impersonate`, so impersonation is off.
				admin({ ac: staffAc, roles: staffRoles, defaultRole: "user", adminRoles: ["admin"] }),
				passkey({
					rpID: passkeyRpId,
					rpName: "Alpha",
					// Every host sign-in answers on. The RP ID stays the apex, so one credential
					// works on both.
					origin: passkeyOrigins,
				}),
				emailOTP({
					sendVerificationOTP,
					// 10 min, not Better Auth's 5-min default — 5-15 min is the commonly cited range for
					// EMAIL codes specifically (NIST's 10-min ceiling is for SMS/voice, not email), and
					// checking an inbox has more real-world latency than reading an SMS.
					expiresIn: 600,
				}),
				genericOAuth({
					// Conditional on OIDConfig.CLIENT_ID, same posture as Google/GitHub above, and not for
					// cosmetic consistency: a genericOAuth provider whose discoveryUrl fails to resolve throws out
					// of runPluginInit (better-auth/dist/context/helpers.mjs, a plain sequential loop with no
					// per-plugin try/catch), which aborts createAuthContext() for the whole instance. With this
					// always on, one unreachable or misconfigured HF OIDC endpoint would take down passkey,
					// email-OTP, Google and GitHub sign-in too, not just HF. An empty `config: []` is
					// genericOAuth's own no-op path (its init() loop never runs), per the installed plugin source.
					// Since Better Auth 1.7.10 a configured HF entry whose discovery fetch fails at startup is
					// skipped, not thrown (authStartup.ts).
					// The organisation's own provider joins on the same terms, and its discovery
					// failing skips only it.
					config: [
						...(hfClientId
							? [
									huggingFaceOAuthConfig({
										providerUrl: OIDConfig.PROVIDER_URL,
										clientId: hfClientId,
										clientSecret: OIDConfig.CLIENT_SECRET,
										scopes: OIDConfig.SCOPES.split(" ").filter(Boolean),
									}),
								]
							: []),
						...(mockOidc.register ? [mockOidc.config] : []),
						...(orgOidcConfig ? [orgOidcConfig] : []),
					],
				}),
				// A workspace IS a Better Auth "organization" — see the schema.ts header comment
				// for why creatorRole is "admin" rather than the plugin's own "owner" default. That is the
				// whole mechanism behind the two roles, admin and member (admin/member permission sets are
				// the plugin's built-in defaults; "owner" is never assigned).
				organization({
					creatorRole: "admin",
					// See ORG_ROLES above — the built-in admin role can't delete its own workspace.
					roles: ORG_ROLES,
					// Unset defaults to NO CAP (the installed plugin's over-limit check only fires
					// for a number/function, and `undefined` matches neither branch) — any signed-in user
					// could create unlimited workspaces, each able to send up to invitationLimit's own
					// 100-per-org default. 5 is generous for a real admin managing a few teams/customers and
					// small enough to bound the "many orgs" vector; pairs with workspaceInviteRate.ts's
					// per-user invite counter below, which bounds the other half (invites spread across many
					// target addresses within those orgs).
					organizationLimit: 5,
					// The three switches, registered as additional fields on the plugin's OWN
					// organization model — so createOrganization/updateOrganization/getFullOrganization all
					// read and write them natively, rather than a parallel table only this app's routes know
					// to join. Canonical value lists live in workspacePermissions.ts; defaultValue is each
					// list's own first entry, not a restated literal (`defaultValue` note in the installed
					// DBFieldAttribute type: it does NOT rely on a database-level default — Better Auth's own
					// adapter resolves it at record-creation time — so this must actually be set, not left to
					// schema.ts's column DEFAULT to cover).
					//
					// required: false, NOT true: `required` gates the request body schema (toZodSchema), not just
					// DB-level NOT NULL, so `required: true` here would make every createOrganization call missing
					// these fields 400 with "expected string, received undefined", including the create-workspace
					// form, which has no reason to know about these switches. `defaultValue` still fills the
					// column when the field is omitted; `required` only decides whether omitting it is legal.
					schema: {
						organization: {
							additionalFields: {
								joinMethod: { type: "string", required: false, defaultValue: JOIN_METHODS[0] },
								configChangeRule: {
									type: "string",
									required: false,
									defaultValue: CONFIG_CHANGE_RULES[0],
								},
								rulesVisibility: {
									type: "string",
									required: false,
									defaultValue: RULES_VISIBILITIES[0],
								},
							},
						},
					},
					sendInvitationEmail: sendInvitationEmailFromPlugin,
					// The only durable record of a workspace deletion, since there's no per-workspace
					// audit table (admin_audit is the SITE admin console's own, a different actor namespace —
					// see its schema.ts header comment — not reused here for that reason).
					organizationHooks: {
						// Which roles a member can be given, and what a removal cancels.
						...WORKSPACE_MEMBER_ROLE_HOOKS,
						// Only a join method with a flow behind it can be stored, so no workspace
						// reads as joinable a way nobody can use.
						beforeCreateOrganization: async ({ organization }) => {
							refuseJoinMethodWithoutAFlow(organization.joinMethod);
							refuseUnsendableWorkspaceName(organization.name);
						},
						beforeUpdateOrganization: async ({ organization }) => {
							refuseJoinMethodWithoutAFlow(organization.joinMethod);
							refuseUnsendableWorkspaceName(organization.name);
						},
						// The role and the per-inviter daily cap are checked before the invitation row
						// exists. Counting the cap in the send path would let the row through and skip the email,
						// leaving the admin a Pending invite nobody would ever receive.
						beforeCreateInvitation: beforeCreateWorkspaceInvitation,
						// The delete nulls organization_id on its chats, so they are stamped with the
						// workspace's id and name first and list under "Former: <name>" rather than in Personal.
						beforeDeleteOrganization: async ({ organization }) => {
							const stamped = await stampDeletedWorkspace(organization.id, organization.name);
							logger.info(
								{ organizationId: organization.id, conversations: stamped },
								"[org] stamped chats before workspace delete (CUR-3040)"
							);
						},
						afterDeleteOrganization: async ({ organization, user }) => {
							logger.info(
								{ organizationId: organization.id, name: organization.name, byUserId: user.id },
								"[org] workspace deleted (CUR-827)"
							);
						},
					},
				}),
				...(oAuthProxyProductionURL ? [oAuthProxy({ productionURL: oAuthProxyProductionURL })] : []),
				// MUST be last — bridges Better Auth's internal Set-Cookie responses into SvelteKit's own
				// event.cookies for any call made through $app/server's request-scoped event (e.g. the
				// authenticateRequest bridge in auth.ts calling auth.api.getSession). Better Auth's own
				// SvelteKit integration warns at runtime if this isn't the final plugin.
				sveltekitCookies(getRequestEvent),
			],
	});
}

// Rebuilds after a failed startup instead of serving a rejected context until the instance recycles.
export const getAuth = memoizeAuthUntilRejected(buildAuth);
