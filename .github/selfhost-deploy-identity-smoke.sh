#!/usr/bin/env bash
# A self-host stack names its own deployment with the host-neutral variables alone, with no VERCEL_*
# variable anywhere in the app's environment (web/src/lib/server/runtimeEnv.js reads DEPLOY_ENV and
# GIT_REF first and falls back to Vercel's names only when those are blank).
#
#   .github/selfhost-deploy-identity-smoke.sh     # a stack smoke.sh left up
#
# 0. As built, with nothing in .env: every log line's `commit` is the checkout's HEAD and its `branch`
#    the checked-out branch (none on a detached HEAD), read from .git by the image build.
# 1. DEPLOY_ENV, GIT_REF, GIT_SHA and a PUBLIC_ORIGIN that is not the address the check connects to go
#    into selfhost/.env, as an operator sets them, and web is recreated.
# 2. The web container's environment holds no VERCEL_* key (key names only are printed).
# 3. The app reads each value back: every server log line's `env` is DEPLOY_ENV and its `branch` is
#    GIT_REF (the logger stamps both on every line from runtimeEnv.js), and the chat page's og:url, which
#    the page builds from PUBLIC_ORIGIN, is that origin rather than the address the request went to.
# selfhost/.env is put back and web recreated on exit, pass or fail, so later steps see the stack as the
# smoke left it. Prints one ok/IDENTITY FAIL line per check and IDENTITY PASS at the end; exits non-zero
# on any failure. Needs docker compose, curl and jq.
set -euo pipefail
cd "$(dirname "$0")/../selfhost"

export COMPOSE_PROFILES="${COMPOSE_PROFILES:-local}"
BASE="http://127.0.0.1:${PORT:-3000}"
want_env=development
want_ref="${GITHUB_HEAD_REF:-${GITHUB_REF_NAME:-selfhost-identity-check}}"
want_sha="${GITHUB_SHA:-0000000000000000000000000000000000000000}"
# A reserved name (RFC 2606) the check never connects to, so a value echoed from the request's own host
# cannot pass for the configured one.
want_origin="https://chat.selfhost-identity.example"

work=$(mktemp -d)
cp .env "$work/env.before"
restore() {
	code=$?
	cp "$work/env.before" .env
	docker compose up -d --no-deps --force-recreate --wait --wait-timeout 300 web >&2 || true
	rm -rf "$work"
	exit "$code"
}
trap restore EXIT
fail() { echo "IDENTITY FAIL: $*" >&2; exit 1; }

# First, the stack as built, with no GIT_REF or GIT_SHA in .env: the image read them from the checkout's
# .git (web/Dockerfile's gitmeta stage), so the log names this checkout's commit, and its branch when HEAD
# is on one (a pull request's checkout is detached, so it names none).
built_sha=$(git rev-parse HEAD)
built_ref=$(git symbolic-ref --short -q HEAD || true)
! grep -Eq '^(GIT_REF|GIT_SHA)=.' .env || fail "the stack's .env already sets GIT_REF or GIT_SHA, so it can't show the image's own"
curl -s -o /dev/null --max-time 60 "$BASE/" || true
curl -s -o /dev/null --max-time 30 "$BASE/healthcheck" || true
docker compose logs --no-color --no-log-prefix web > "$work/built.log" 2>&1
jq -cR 'fromjson? | select(type == "object" and has("level")) | {commit, branch}' "$work/built.log" > "$work/built-stamps"
built_lines=$(wc -l < "$work/built-stamps")
[ "$built_lines" -gt 0 ] || fail "web wrote no JSON log line as built"
bad=$(jq -c --arg s "$built_sha" --arg r "$built_ref" 'select(.commit != $s or (.branch // "") != $r)' "$work/built-stamps")
if [ -n "$bad" ]; then
	echo "note $(wc -l <<< "$bad") of $built_lines log lines name another commit or branch; the first five:" >&2
	head -n 5 <<< "$bad" | sed 's/^/note   /' >&2
	fail "as built, log lines don't name the checkout (want commit=$built_sha branch=${built_ref:-none})"
fi
echo "ok   built from the checkout: all $built_lines log lines say commit=$built_sha branch=${built_ref:-none (detached HEAD)}, with no GIT_REF or GIT_SHA in .env"

# Then what an operator sets in .env wins over what the image read.
printf '%s\n' "DEPLOY_ENV=$want_env" "GIT_REF=$want_ref" "GIT_SHA=$want_sha" "PUBLIC_ORIGIN=$want_origin" >> .env
docker compose up -d --no-deps --force-recreate --wait --wait-timeout 300 web
echo "ok   web recreated with DEPLOY_ENV, GIT_REF, GIT_SHA and PUBLIC_ORIGIN in .env"

# The image is distroless (no shell, no env binary), so the container's configured environment is read
# from Docker: the image's ENV lines plus what compose passed, which is what the server process starts with.
container=$(docker compose ps -q web)
[ -n "$container" ] || fail "no web container is running"
keys=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container" | cut -d= -f1)
vercel_keys=$(grep '^VERCEL' <<< "$keys" || true)
[ -z "$vercel_keys" ] || fail "the app's environment sets $(tr '\n' ' ' <<< "$vercel_keys")"
for key in DEPLOY_ENV GIT_REF PUBLIC_ORIGIN; do
	grep -qx "$key" <<< "$keys" || fail "the app's environment has no $key"
done
echo "ok   the app's environment holds no VERCEL_* key"

# A page load and a health check, so the server writes log lines after the recreate.
page="$work/page.html"
code=$(curl -s -o "$page" -w '%{http_code}' --max-time 60 "$BASE/")
[ "$code" = 200 ] || fail "GET / answered $code"
curl -s -o /dev/null --max-time 30 "$BASE/healthcheck" || true

docker compose logs --no-color --no-log-prefix web > "$work/web.log" 2>&1
jq -cR 'fromjson? | select(type == "object" and has("level")) | {env, branch, message: ((.message // .msg // "") | tostring | .[0:120])}' "$work/web.log" > "$work/stamps"
lines=$(wc -l < "$work/stamps")
[ "$lines" -gt 0 ] || fail "web wrote no JSON log line after the recreate"
bad=$(jq -c --arg e "$want_env" --arg r "$want_ref" 'select(.env != $e or .branch != $r)' "$work/stamps")
if [ -n "$bad" ]; then
	echo "note $(wc -l <<< "$bad") of $lines log lines name another environment or ref; the first five:" >&2
	head -n 5 <<< "$bad" | sed 's/^/note   /' >&2
	fail "log lines name another environment or ref (want env=$want_env branch=$want_ref)"
fi
echo "ok   environment: all $lines log lines say env=$want_env"
echo "ok   git ref: all $lines log lines say branch=$want_ref"

og_url=$(grep -oE '<meta property="og:url" content="[^"]*"' "$page" | head -n 1 | sed -E 's/.*content="([^"]*)"/\1/' || true)
[ -n "$og_url" ] || fail "the chat page carries no og:url"
[ "${og_url%/}" = "$want_origin" ] || fail "origin: the chat page's og:url is $og_url, want $want_origin"
echo "ok   origin: the chat page's og:url is $want_origin, not the address the request went to ($BASE)"

echo "IDENTITY PASS: environment, git ref and origin read back from DEPLOY_ENV, GIT_REF and PUBLIC_ORIGIN with no VERCEL_* set"
