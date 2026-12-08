#!/usr/bin/env bash
# Boots deploy/compose.yaml with only the OIDC_* values added to .env, beside an https OpenID Connect
# provider (.github/deploy-org-sign-in.compose.yaml), and signs in through it the way a browser would:
# the sign-in page names the provider's button, the app sends the browser to the provider, the provider
# sends it back with a code, and the session that follows is the provider's identity. The app trusts the
# provider's throwaway CA through NODE_EXTRA_CA_CERTS, the way a self-hoster's private CA would be.
# Run from the repository root.
#
# It writes deploy/.env and deploy/config/org-ca.crt and takes the stack down with its volumes at the
# end, so never run it on a host whose deploy/ stack is real.
set -euo pipefail
root=$PWD
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
[ ! -f config/org-ca.crt ] || { echo "deploy/config/org-ca.crt exists; refusing to overwrite it" >&2; exit 2; }
work=$(mktemp -d)
made_config=0
[ -d config ] || { mkdir config; made_config=1; }

# A CA that lives for this run, and the provider's certificate for the name idp.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=org sign-in check CA" \
	-keyout "$work/ca.key" -out "$work/ca.crt" 2> /dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=idp" -keyout "$work/idp.key" -out "$work/idp.csr" 2> /dev/null
printf 'subjectAltName=DNS:idp\nbasicConstraints=CA:FALSE\n' > "$work/ext"
openssl x509 -req -in "$work/idp.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial -days 1 \
	-extfile "$work/ext" -out "$work/idp.crt" 2> /dev/null
chmod 644 "$work"/*.key "$work"/*.crt
cp "$work/ca.crt" config/org-ca.crt
export ORG_SIGN_IN_TLS_DIR="$work"

client_id=alpha-org-check
client_secret=$(openssl rand -hex 24)
{
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	echo "OPENAI_BASE_URL=http://aimock:4010/v1"
	echo "OPENAI_API_KEY=mock-model-no-key"
	echo "FILES_ACCESS_KEY=$(openssl rand -hex 16)"
	echo "FILES_SECRET_KEY=$(openssl rand -hex 32)"
	# Org sign-in: these lines and nothing else.
	echo "OIDC_ISSUER=https://idp:8443"
	echo "OIDC_CLIENT_ID=$client_id"
	echo "OIDC_CLIENT_SECRET=$client_secret"
	echo "OIDC_PROVIDER_NAME=Org Check Login"
	echo "NODE_EXTRA_CA_CERTS=/config/org-ca.crt"
} > .env
export COMPOSE_FILE="compose.yaml:$root/.github/deploy-aimock.compose.yaml:$root/.github/deploy-org-sign-in.compose.yaml"
cleanup() {
	docker compose logs --no-color web idp > "${DEPLOY_ORG_SIGN_IN_LOG:-/dev/null}" 2>&1 || true
	docker compose down -v > /dev/null 2>&1 || true
	rm -f .env config/org-ca.crt
	[ "$made_config" = 0 ] || rmdir config 2> /dev/null || true
	rm -rf "$work"
}
trap cleanup EXIT

(cd "$root/mock-oidc" && npm ci --no-audit --no-fund --silent)
docker compose up -d --wait --wait-timeout 600

app=http://localhost:3000
jar="$work/cookies"
fail() { echo "ORG SIGN-IN FAIL: $*" >&2; exit 1; }

curl -fsS "$app/login" -o "$work/login.html" || fail "the sign-in page did not load"
grep -q 'Org Check Login' "$work/login.html" || fail "the sign-in page shows no 'Org Check Login' button"
echo "ok   the sign-in page shows the 'Org Check Login' button"

# What the button does: ask the app where to send the browser.
curl -fsS -c "$jar" -b "$jar" -H 'Content-Type: application/json' -H "Origin: $app" \
	-d '{"provider":"org-oidc","callbackURL":"/"}' "$app/chat/api/auth/sign-in/social" -o "$work/start.json" \
	|| fail "the app would not start an org sign-in"
authorize=$(jq -r '.url // empty' "$work/start.json")
case "$authorize" in https://idp:8443/*) ;; *) fail "the app sent the browser to '$authorize', not the provider" ;; esac
echo "ok   the button sends the browser to the provider"

# The provider signs the person in at once and sends the browser back with a code.
back=$(curl -sS -o /dev/null -w '%{redirect_url}' --resolve idp:8443:127.0.0.1 --cacert "$work/ca.crt" "$authorize")
case "$back" in "$app"/*) ;; *) fail "the provider sent the browser to '$back', not back to the app" ;; esac
done=$(curl -sS -c "$jar" -b "$jar" -o /dev/null -w '%{http_code} %{redirect_url}' "$back")
case "$done" in *error*) fail "the app's callback answered '$done'" ;; 302\ "$app"/*) ;; *) fail "the app's callback answered '$done', not a redirect into the app" ;; esac
echo "ok   the app took the provider's code and sent the browser home"

curl -fsS -b "$jar" "$app/chat/api/user" -o "$work/user.json" || fail "no signed-in user after the callback"
email=$(jq -r '.email // empty' "$work/user.json")
[ "$email" = mock-org-e2e@example.org ] || fail "signed in as '$email', not the provider's mock-org-e2e@example.org"
echo "ORG SIGN-IN PASS: signed in through the org provider as $email"
