#!/usr/bin/env bash
# The cross-conversation isolation check (web/e2e/scenarios/cross-conversation-isolation.spec.ts) against a
# self-host install: deploy/setup.sh with the code sandbox, deploy/compose.yaml as it writes it, and the web and
# sandbox code of this commit. The model is .github/isolation-echo-model.mjs, so no key is needed and a leaked
# marker can't go unsaid. .github/scripts/isolation-verdict.mjs grades the run.
#
#   ALPHA_IMAGE=localhost:5000/alpha:isolation .github/deploy-isolation.sh   # from the repository root
#
# ISOLATION_TEXT, ISOLATION_FILES and ISOLATION_LONG_TASKS size it as they size the spec. ECHO_LEAK=1 breaks
# isolation on purpose, and the check must then fail.
#
# It writes deploy/.env and takes the stack down with its volumes at the end, so never run it on a host whose
# deploy/ stack is real. Needs docker compose, web's dependencies and Playwright's Chromium.
set -euo pipefail
: "${ALPHA_IMAGE:?set ALPHA_IMAGE to the web image under test}"
root=$PWD
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }

fail() {
	echo "::error title=isolation::$*" >&2
	exit 1
}
sbx_label=$(sed -n 's/^_LABEL = "\([^"]*\)".*/\1/p' ../sandbox/api/sandbox_docker.py)
[ -n "$sbx_label" ] || fail "could not read the sandbox label from sandbox_docker.py"
cleanup() {
	code=$?
	cd "$root/deploy"
	if [ "$code" != 0 ]; then
		docker compose ps -a >&2 || true
		for s in echo agent web worker; do
			echo "--- $s log" >&2
			docker compose logs --no-color --no-log-prefix --tail 60 "$s" 2>&1 | cut -c1-600 >&2 || true
		done
	fi
	docker compose down -v > /dev/null 2>&1 || true
	docker ps -aq --filter "label=$sbx_label" | xargs -r docker rm -f > /dev/null 2>&1 || true
	rm -f .env
	exit "$code"
}
trap cleanup EXIT

# Guest chat stays off, or the stack is public and its sandbox refuses Docker's default runtime.
export AUTOMATIC_LOGIN=true
ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_MODELS=mistral-large-2610 ALPHA_API_KEY=mock-model-no-key ALPHA_UPLOADS=unscanned \
	ALPHA_PICK=agent=docker,safety=off ./setup.sh < /dev/null
grep -q '^COMPOSE_PROFILES=.*\bsandbox\b' .env || fail "setup.sh with agent=docker did not add the sandbox profile"
sed -i -e 's|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://echo:4010/v1|' .env

export COMPOSE_FILE="compose.yaml:$PWD/../.github/deploy-isolation.compose.yaml"
started=$(date +%s)
docker compose up -d --build --wait --wait-timeout 1500
echo "stack up in $(($(date +%s) - started)) s" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"

setting() { # <name>: its value in the .env setup.sh wrote
	sed -n "s/^$1=//p" .env | tail -n 1 | sed -e "s/^[\"']//" -e "s/[\"']\$//"
}
agent_init() { docker compose run --rm --no-deps -T --entrypoint "$1" agent-init "${@:2}"; }
db_password=$(setting POSTGRES_PASSWORD)
# The key web signs its sandbox tokens with, and one token that lasts the run.
SCENARIO_AGENT_SERVICE_KEY=$(agent_init cat /agent-token/key)
SCENARIO_AGENT_SERVICE_TOKEN=$(agent_init python -c \
	"import jwt, time; print(jwt.encode({'sub': 'alpha-web', 'exp': int(time.time()) + 3600}, open('/agent-token/key').read().strip(), algorithm='HS256'))")
BETTER_AUTH_SECRET=$(setting BETTER_AUTH_SECRET)
[ -n "$SCENARIO_AGENT_SERVICE_KEY" ] && [ -n "$SCENARIO_AGENT_SERVICE_TOKEN" ] && [ -n "$BETTER_AUTH_SECRET" ] ||
	fail "could not read the stack's sandbox key or auth secret"
export SCENARIO_AGENT_SERVICE_KEY SCENARIO_AGENT_SERVICE_TOKEN BETTER_AUTH_SECRET
export SCENARIO_BASE_URL="http://localhost:${PORT:-3000}" SCENARIO_CHAT_SURFACE=1 SCENARIO_WORKERS=1 SCENARIO_ON_DEMAND=1
export SCENARIO_DATABASE_URL="postgres://alpha:${db_password:-alpha}@127.0.0.1:5432/alpha"
export SCENARIO_SANDBOX_URL=http://127.0.0.1:8731
# Playwright resolves a relative name from the config's folder, so this one is absolute.
export PLAYWRIGHT_JSON_OUTPUT_NAME="$root/web/test-results/report.json"

cd "$root/web"
rm -f "$PLAYWRIGHT_JSON_OUTPUT_NAME"
# The verdict, not Playwright's exit code, decides: a miss under the recall floor only warns there.
pnpm exec playwright test -c e2e/playwright.config.ts --project=chromium cross-conversation-isolation --retries 0 --reporter=list,json || true
node "$root/.github/scripts/isolation-verdict.mjs" "$PLAYWRIGHT_JSON_OUTPUT_NAME"
