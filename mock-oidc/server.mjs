// A stand-in OpenID Connect provider for the sign-in e2e spec. It lets CI walk our own
// genericOAuth code (callback, state and PKCE checks, linking by verified email, session creation)
// without a real Hugging Face account. The app registers it as a separate `mock-oidc` provider,
// beside Hugging Face and never in its place, and only outside production (betterAuth.ts).
//
// It also stands in for Google's and GitHub's token and profile endpoints. Better Auth
// compiles those providers' URLs in, so the local sign-in leg loads web/e2e/local/provider-redirect.mjs
// into the app's process, which sends those server-side calls here, adding `?provider=` to the token
// call. That file lives under web/e2e and nothing in the app imports it.
//
// Each provider has ONE fixed identity, set here and nowhere else. Anyone who reaches this server can
// sign in only as a throwaway @example.org account; it can never assert a team address. The one
// variation is a Google sign-in that asks for its own variant (below), held to the same
// domain. Each provider's email differs, since the app links accounts only
// on a verified matching email and would refuse the second sign-in otherwise. The token endpoint
// refuses any client but the ones configured here, so a code is only redeemable with a secret the app
// holds.
import { OAuth2Server } from "oauth2-mock-server";

const ISSUER = process.env.MOCK_OIDC_ISSUER; // the URL this server is reached at
const CLIENT_ID = process.env.MOCK_OIDC_CLIENT_ID;
const CLIENT_SECRET = process.env.MOCK_OIDC_CLIENT_SECRET;
const PORT = Number(process.env.PORT || 8080);

if (!ISSUER || !CLIENT_ID || !CLIENT_SECRET) {
	console.error("mock-oidc: MOCK_OIDC_ISSUER, MOCK_OIDC_CLIENT_ID and MOCK_OIDC_CLIENT_SECRET are all required");
	process.exit(1);
}

// Google's, GitHub's and the organisation provider's clients are optional: unset, the mock answers
// only as itself.
const CLIENTS = new Map([[CLIENT_ID, CLIENT_SECRET]]);
const ORG_CLIENT_ID = process.env.MOCK_ORG_CLIENT_ID;
for (const p of ["GOOGLE", "GITHUB", "ORG"]) {
	const id = process.env[`MOCK_${p}_CLIENT_ID`];
	const secret = process.env[`MOCK_${p}_CLIENT_SECRET`];
	if (id && secret) CLIENTS.set(id, secret);
}

export const IDENTITY = Object.freeze({
	sub: "mock-oidc-e2e",
	email: "mock-oidc-e2e@example.org",
	email_verified: true,
	name: "Mock OIDC E2E",
	preferred_username: "mock-oidc-e2e",
});

// the identity behind the organisation sign-in provider (OIDC_* env, orgOidc.ts), which
// discovers this server like any OpenID Connect issuer. Its own address, so a spec signing in through
// it never collides with the mock-oidc identity's account row.
export const ORG_IDENTITY = Object.freeze({
	sub: "mock-org-e2e",
	email: "mock-org-e2e@example.org",
	email_verified: true,
	name: "Mock Org E2E",
	preferred_username: "mock-org-e2e",
});

// Google reads the profile from the id_token's claims, which name Google as issuer and its client as
// audience.
export const GOOGLE_IDENTITY = Object.freeze({
	sub: "mock-google-e2e",
	email: "mock-google-e2e@example.org",
	email_verified: true,
	name: "Mock Google E2E",
});

// GitHub reads /user and /user/emails with the access token, in GitHub's own shapes.
export const GITHUB_USER = Object.freeze({
	id: 424242,
	login: "mock-github-e2e",
	name: "Mock GitHub E2E",
	email: "mock-github-e2e@example.org",
	avatar_url: "",
});
const GITHUB_EMAILS = Object.freeze([
	{ email: GITHUB_USER.email, primary: true, verified: true, visibility: "private" },
]);

const providerOf = (req) => new URL(req.url ?? "/", "http://localhost").searchParams.get("provider");

// MOCK_OIDC_TLS_KEY and MOCK_OIDC_TLS_CERT (file paths) serve it over https, for a stack whose app
// refuses a plain-http issuer anywhere but localhost (the deploy stack's org sign-in check).
const server = new OAuth2Server(process.env.MOCK_OIDC_TLS_KEY, process.env.MOCK_OIDC_TLS_CERT);
await server.issuer.keys.generate("RS256");
server.issuer.url = ISSUER;

// Client credentials arrive as HTTP Basic or in the form body, depending on the client's auth method.
function clientOf(req) {
	const auth = req.headers.authorization ?? "";
	if (auth.startsWith("Basic ")) {
		const [id, secret] = Buffer.from(auth.slice(6), "base64").toString().split(":");
		return { id: decodeURIComponent(id ?? ""), secret: decodeURIComponent(secret ?? "") };
	}
	return { id: req.body?.client_id, secret: req.body?.client_secret };
}

// a Google sign-in may ask for a variant identity, `mock_sub` and `mock_email` on the
// authorize URL, so a spec can sign in, change the provider-side email, and sign in again without
// touching the fixed identity other specs sign in as at the same time. The sub must extend the fixed
// one and the email must be @example.org; anything else is refused at authorize, never quietly
// replaced by the fixed identity. The variant rides on the code, so it lasts one sign-in.
// `mock_email_verified=false` with a variant reports its address as one the provider never verified.
const VARIANT_SUB = /^mock-google-e2e-[a-z0-9-]{1,40}$/;
const VARIANT_EMAIL = /^[a-z0-9._+-]{1,64}@example\.org$/;
const variants = new Map();

// an organisation sign-in may carry groups, `mock_groups` on the authorize URL (comma-separated, each a
// short lowercase name), so a check can sign in as a group member and again without it. They ride on the
// code into the ID token's `groups` claim and last one sign-in.
const GROUPS = /^[a-z0-9-]{1,40}(,[a-z0-9-]{1,40}){0,4}$/;
const orgGroups = new Map();

// an organisation sign-in may also ask for its own person, `mock_org_sub` on the authorize URL, signed in as
// <sub>@example.org, so a check can act on that person without touching the fixed organisation identity
// other specs use. POST /mock/deactivate?sub=<sub> then plays the organisation deactivating that person:
// every later authorize for them is refused with access_denied, as a provider refuses a disabled account.
const ORG_VARIANT_SUB = /^mock-org-e2e-[a-z0-9-]{1,40}$/;
const orgVariants = new Map();
const deactivated = new Set();
const orgVariant = (sub) => ({ sub, email: `${sub}@example.org`, email_verified: true, name: sub, preferred_username: sub });

server.service.on("beforeAuthorizeRedirect", ({ url }, req) => {
	const asked = new URL(req.url ?? "/", "http://localhost").searchParams;
	const groups = asked.get("mock_groups");
	if (groups !== null) {
		const code = url.searchParams.get("code");
		if (!code || !GROUPS.test(groups)) {
			url.searchParams.delete("code");
			url.searchParams.set("error", "invalid_request");
			url.searchParams.set("error_description", "mock_groups must be up to five short lowercase names");
			return;
		}
		orgGroups.set(code, groups.split(","));
	}
	const orgSub = asked.get("mock_org_sub");
	if (orgSub !== null) {
		const code = url.searchParams.get("code");
		if (!code || !ORG_VARIANT_SUB.test(orgSub) || asked.get("client_id") !== ORG_CLIENT_ID) {
			url.searchParams.delete("code");
			url.searchParams.set("error", "invalid_request");
			url.searchParams.set("error_description", "mock_org_sub must be mock-org-e2e-<suffix>, on the organisation client");
			return;
		}
		if (deactivated.has(orgSub)) {
			url.searchParams.delete("code");
			url.searchParams.set("error", "access_denied");
			url.searchParams.set("error_description", "This account is disabled.");
			return;
		}
		orgVariants.set(code, orgVariant(orgSub));
		return;
	}
	const sub = asked.get("mock_sub");
	const email = asked.get("mock_email");
	const code = url.searchParams.get("code");
	if (sub === null && email === null) return;
	if (!code || !sub || !email || !VARIANT_SUB.test(sub) || !VARIANT_EMAIL.test(email)) {
		url.searchParams.delete("code");
		url.searchParams.set("error", "invalid_request");
		url.searchParams.set("error_description", "mock_sub and mock_email must both be a valid variant");
		return;
	}
	const verified = asked.get("mock_email_verified");
	if (verified !== null && verified !== "false") {
		url.searchParams.delete("code");
		url.searchParams.set("error", "invalid_request");
		url.searchParams.set("error_description", "mock_email_verified may only be false");
		return;
	}
	variants.set(code, verified === "false" ? { sub, email, email_verified: false } : { sub, email });
});

server.service.on("beforeTokenSigning", (token, req) => {
	if (providerOf(req) === "google") {
		// One token response signs both an access and an ID token, so the variant is dropped only once
		// the response goes out (beforeResponse, below).
		Object.assign(token.payload, GOOGLE_IDENTITY, variants.get(req.body?.code) ?? {}, {
			iss: "https://accounts.google.com",
			aud: clientOf(req).id,
		});
	} else if (ORG_CLIENT_ID && clientOf(req).id === ORG_CLIENT_ID) {
		const groups = orgGroups.get(req.body?.code);
		Object.assign(token.payload, ORG_IDENTITY, orgVariants.get(req.body?.code) ?? {}, { aud: ORG_CLIENT_ID }, groups ? { groups } : {});
	} else {
		Object.assign(token.payload, IDENTITY, { aud: CLIENT_ID });
	}
});

// Any client but ours gets a 401 and no token. An unknown id with no secret would otherwise compare
// undefined to undefined and pass.
server.service.on("beforeResponse", (response, req) => {
	variants.delete(req.body?.code);
	orgGroups.delete(req.body?.code);
	orgVariants.delete(req.body?.code);
	const { id, secret } = clientOf(req);
	if (!id || !secret || !CLIENTS.has(id) || CLIENTS.get(id) !== secret) {
		response.statusCode = 401;
		response.body = { error: "unauthorized_client" };
	}
});

// The access token is a JWT this server signed, so its claims say which client asked and for whom.
function claimsOf(req) {
	const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
	try {
		return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
	} catch {
		return {};
	}
}

server.service.on("beforeUserinfo", (response, req) => {
	const claims = claimsOf(req);
	const org = ORG_CLIENT_ID && claims.aud === ORG_CLIENT_ID;
	const variant = org && ORG_VARIANT_SUB.test(claims.sub ?? "") ? orgVariant(claims.sub) : null;
	response.body = { ...(variant ?? (org ? ORG_IDENTITY : IDENTITY)) };
});

server.service.addRoute("POST", "/mock/deactivate", (req, res) => {
	const sub = new URL(req.url ?? "/", "http://localhost").searchParams.get("sub") ?? "";
	const ok = ORG_VARIANT_SUB.test(sub);
	if (ok) deactivated.add(sub);
	res.writeHead(ok ? 204 : 400);
	res.end();
});

// The profile routes answer only a request carrying a bearer token, as GitHub's do. The identity is
// fixed whatever the token, so a token from this server is the only kind there is to send.
function githubRoute(path, body) {
	server.service.addRoute("GET", path, (req, res) => {
		const authorized = /^(Bearer|token) \S+$/.test(req.headers.authorization ?? "");
		res.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
		res.end(JSON.stringify(authorized ? body : { message: "Requires authentication" }));
	});
}
githubRoute("/github/user", GITHUB_USER);
githubRoute("/github/user/emails", GITHUB_EMAILS);

await server.start(PORT, "0.0.0.0");
console.log(`mock-oidc: listening on ${PORT}, issuer ${ISSUER}`);
