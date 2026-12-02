#!/usr/bin/env bash
# The local sign-in leg: the mock identity provider, a stub model catalog and the app all
# run on this machine from the checked-out tree, and the @local-mock scenarios sign in through them.
# Nothing here is reachable from outside the machine, so the mock can't become a way into a deployment
#, and a change under mock-oidc/ is tested on the PR that makes it.
#
# Needs DATABASE_URL naming a migrated Postgres this run may write to; CI's sign-in-local.yml gives it
# a service container. Run it from a checkout with no web/.env.local: sveltekit.config.js loads that file
# with override, so in a dev worktree its values replace the ones exported below.
#
# The app runs as a production build (adapter-node), not under `vite dev`. The journey gallery grades
# this leg's recordings for latency, and `vite dev` hydrates each full page load module by module: the
# Account page took 13s to hydrate after a link, which the critic filed as a product stall.
# The build takes about 35s, less than `vite dev` spent compiling the first route.
#
# SIGN_IN_LOCAL_IMAGE=<image> serves the app from that container image (web/Dockerfile) instead of a
# build of this tree, with the same environment, the same mock provider and stub, and the same
# scenarios, so a change that works as a Node build but breaks inside the image can be caught against
# the image itself. The container shares the host
# network, so it reaches the stub, the mock and Postgres on localhost as the build would.
set -euo pipefail

WEB_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MOCK_DIR="$WEB_DIR/../mock-oidc"
LOG_DIR="${LOG_DIR:-$WEB_DIR/test-results/sign-in-local}"
# Not 4190 or any other port on the Fetch standard's blocked list: Node's fetch refuses those.
APP_PORT="${APP_PORT:-4173}"
MOCK_PORT="${MOCK_PORT:-18080}"
STUB_PORT="${STUB_PORT:-18081}"

: "${DATABASE_URL:?DATABASE_URL must name a migrated Postgres this run may write to}"
if [ -f "$WEB_DIR/.env.local" ]; then
	echo "sign-in-local: $WEB_DIR/.env.local exists and sveltekit.config.js loads it with override; run from a clean checkout" >&2
	exit 1
fi
mkdir -p "$LOG_DIR"

# The names exported below are the app's environment; an image run passes exactly those, and not the
# runner's PATH, HOME and the rest, into the container.
ENV_BEFORE="$(compgen -e | sort)"

export DEPLOY_ENV=development
# Alpha serves chat at the root of its host, which is the surface every deployment of this repo builds.
export APP_SURFACE=chat
export PUBLIC_ORIGIN="http://localhost:$APP_PORT"
export BETTER_AUTH_SECRET="${BETTER_AUTH_SECRET:-$(openssl rand -hex 32)}"
export FUZZ_OVERRIDE_ENABLED=true
export MOCK_OIDC_PROVIDER_URL="http://localhost:$MOCK_PORT"
export MOCK_OIDC_CLIENT_ID=local-sign-in
export MOCK_OIDC_CLIENT_SECRET="$(openssl rand -hex 16)"
# Google and GitHub sign in through the same mock: the app holds these as its real
# provider clients, and the mock accepts them at its token endpoint.
export GOOGLE_CLIENT_ID=local-sign-in-google GOOGLE_CLIENT_SECRET="$(openssl rand -hex 16)"
export GITHUB_CLIENT_ID=local-sign-in-github GITHUB_CLIENT_SECRET="$(openssl rand -hex 16)"
# an organisation's own OIDC login, set from env only, as a self-hosting operator would set
# it. It discovers the mock like any issuer, through its own client, so it signs in as its own
# identity. SIGN_IN_LOCAL_ORG_ENV=open-webui sets Open WebUI's names for it instead of ours.
ORG_OIDC_CLIENT_ID=local-sign-in-org
ORG_OIDC_CLIENT_SECRET="$(openssl rand -hex 16)"
if [ "${SIGN_IN_LOCAL_ORG_ENV:-alpha}" = open-webui ]; then
	export OPENID_PROVIDER_URL="$MOCK_OIDC_PROVIDER_URL/.well-known/openid-configuration"
	export OAUTH_CLIENT_ID="$ORG_OIDC_CLIENT_ID" OAUTH_CLIENT_SECRET="$ORG_OIDC_CLIENT_SECRET"
	export OAUTH_PROVIDER_NAME="Example Org"
else
	export OIDC_ISSUER="$MOCK_OIDC_PROVIDER_URL" OIDC_CLIENT_ID="$ORG_OIDC_CLIENT_ID" OIDC_CLIENT_SECRET="$ORG_OIDC_CLIENT_SECRET"
	export OIDC_PROVIDER_NAME="Example Org"
fi
# The registry fetches its catalog at boot and every page reads the CMS; upstream-stub.mjs answers
# both, and answers a chat turn with one fixed sentence so a guest has a conversation to carry.
export MODEL_ALLOWLIST=mistral-large-2512
export TASK_MODEL=mistral-large-2512
export OPENAI_BASE_URL="http://127.0.0.1:$STUB_PORT/v1"
export OPENAI_API_KEY=local-sign-in-stub-model
export PUBLIC_CMS_PAYLOAD_URL="http://127.0.0.1:$STUB_PORT"

# Each service starts as its own process group (setsid), so cleanup stops the whole tree: killing
# only a wrapper leaves its child holding the port for the next run.
PIDS=()
cleanup() {
	for pid in "${PIDS[@]}"; do kill -- "-$pid" 2>/dev/null || true; done
}
trap cleanup EXIT

UPSTREAM_STUB_PORT="$STUB_PORT" setsid node "$WEB_DIR/e2e/local/upstream-stub.mjs" > "$LOG_DIR/upstream-stub.log" 2>&1 &
PIDS+=($!)

[ -d "$MOCK_DIR/node_modules" ] || (cd "$MOCK_DIR" && npm ci --no-audit --no-fund > "$LOG_DIR/mock-npm.log" 2>&1)
MOCK_OIDC_ISSUER="$MOCK_OIDC_PROVIDER_URL" PORT="$MOCK_PORT" \
	MOCK_GOOGLE_CLIENT_ID="$GOOGLE_CLIENT_ID" MOCK_GOOGLE_CLIENT_SECRET="$GOOGLE_CLIENT_SECRET" \
	MOCK_GITHUB_CLIENT_ID="$GITHUB_CLIENT_ID" MOCK_GITHUB_CLIENT_SECRET="$GITHUB_CLIENT_SECRET" \
	MOCK_ORG_CLIENT_ID="$ORG_OIDC_CLIENT_ID" MOCK_ORG_CLIENT_SECRET="$ORG_OIDC_CLIENT_SECRET" \
	setsid node "$MOCK_DIR/server.mjs" > "$LOG_DIR/mock-oidc.log" 2>&1 &
PIDS+=($!)

if [ -n "${SIGN_IN_LOCAL_IMAGE:-}" ]; then
	APP_ENV_NAMES="$( (comm -13 <(printf '%s\n' "$ENV_BEFORE") <(compgen -e | sort); printf '%s\n' DATABASE_URL BETTER_AUTH_SECRET) | sort -u)"
	docker_env=(-e PORT="$APP_PORT" -e ORIGIN="$PUBLIC_ORIGIN" -e "NODE_OPTIONS=--import /e2e-local/provider-redirect.mjs")
	while IFS= read -r name; do docker_env+=(-e "$name"); done <<< "$APP_ENV_NAMES"
	docker rm -f sign-in-local-app > /dev/null 2>&1 || true
	docker run -d --name sign-in-local-app --network host \
		-v "$WEB_DIR/e2e/local:/e2e-local:ro" "${docker_env[@]}" "$SIGN_IN_LOCAL_IMAGE" > "$LOG_DIR/container-id.txt"
	cleanup() {
		docker logs sign-in-local-app > "$LOG_DIR/app.log" 2>&1 || true
		docker rm -f sign-in-local-app > /dev/null 2>&1 || true
		for pid in "${PIDS[@]}"; do kill -- "-$pid" 2>/dev/null || true; done
	}
else
(cd "$WEB_DIR" && ADAPTER=node pnpm exec vite build) > "$LOG_DIR/build.log" 2>&1 || {
	echo "sign-in-local: the build failed; see $LOG_DIR/build.log" >&2
	# The job log is the one place the error survives when the artifact upload fails.
	echo "::group::last 80 lines of build.log"
	tail -n 80 "$LOG_DIR/build.log"
	echo "::endgroup::"
	# A build that compiles and then dies to a bare SIGKILL reads as the OOM killer. These say whether
	# it was: the cgroup's oom_kill count and peak against its limit, and what the host had free.
	echo "::group::memory at the failure"
	free -m || true
	cg="/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup 2>/dev/null | head -n 1)"
	echo "cgroup: $cg"
	for f in memory.max memory.peak memory.events; do
		[ -r "$cg/$f" ] && echo "$f: $(tr '\n' ' ' < "$cg/$f")"
	done
	echo "::endgroup::"
	exit 1
}

# provider-redirect.mjs sends the app's server-side calls to Google and GitHub to the mock. Only the
# app's process loads it; Playwright and the mock make no such calls.
(cd "$WEB_DIR" && PORT="$APP_PORT" ORIGIN="$PUBLIC_ORIGIN" NODE_OPTIONS="--import $WEB_DIR/e2e/local/provider-redirect.mjs" exec setsid node build) > "$LOG_DIR/app.log" 2>&1 &
PIDS+=($!)
fi

# The server boots in seconds; the registry's catalog fetch at boot is what can hold the first page.
ready=""
for _ in $(seq 1 90); do
	code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$PUBLIC_ORIGIN/" || true)
	if [ "$code" = "200" ]; then ready=1; break; fi
	sleep 2
done
if [ -z "$ready" ]; then
	echo "sign-in-local: $PUBLIC_ORIGIN/ never answered 200 (last: ${code:-none}); see $LOG_DIR/app.log" >&2
	exit 1
fi

cd "$WEB_DIR"
# @local-build: scenarios that need a real browser but not a deployment run here
# as well as on the preview, so one PR times the same tests both ways.
# SIGN_IN_LOCAL_GREP picks other scenarios to run on this same stack: storage-local.sh sets it to
# @local-storage.
SCENARIO_LOCAL_MOCK=1 \
	SCENARIO_CHAT_SURFACE=1 \
	SCENARIO_BASE_URL="$PUBLIC_ORIGIN" \
	SCENARIO_DATABASE_URL="$DATABASE_URL" \
	pnpm exec playwright test -c e2e/playwright.config.ts --project=chromium --grep "${SIGN_IN_LOCAL_GREP:-@local-mock|@local-build}" "$@"
