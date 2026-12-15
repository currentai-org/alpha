#!/usr/bin/env bash
# Boots deploy/compose.yaml with a models file (ALPHA_MODELS_FILE) that offers one model from each of two
# providers, each with its own base URL and key: aimock (.github/deploy-aimock.compose.yaml) and a second
# aimock (.github/deploy-two-providers.compose.yaml). deploy/smoke.sh then sends a guest turn to each
# model, and each must come back as its own provider's answer. Run from the repository root.
#
#   .github/deploy-two-providers.sh
#   .github/deploy-two-providers.sh browser   # then web/e2e/deploy-two-providers.spec.ts: the models file
#                                             # sends Yoruba to the second provider, and a browser checks it
#
# The models file is .github/two-providers-fixtures/models.json, mounted by the overlay. It writes deploy/.env
# and removes it, with the stack's volumes, at the end, so never run it on a host whose deploy/ stack is real.
set -euo pipefail
root=$(pwd)
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
{
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	# setup.sh writes the default provider here too; the models file replaces it, and compose requires one.
	echo "OPENAI_BASE_URL=http://aimock:4010/v1"
	echo "OPENAI_API_KEY=mock-model-no-key"
	echo "SECOND_PROVIDER_KEY=second-mock-key"
	echo "ALPHA_MODELS_FILE=/two-providers/models.json"
	echo "FILES_ACCESS_KEY=$(openssl rand -hex 16)"
	echo "FILES_SECRET_KEY=$(openssl rand -hex 32)"
} > .env
export COMPOSE_FILE="compose.yaml:$PWD/../.github/deploy-aimock.compose.yaml:$PWD/../.github/deploy-two-providers.compose.yaml"
cleanup() {
	local code=$?
	# On a failure, web's own log is the only record of why it stopped.
	[ "$code" -eq 0 ] || docker compose logs --no-color --tail 120 web worker >&2 || true
	# Names only, never values: which settings the web container was given.
	[ "$code" -eq 0 ] || docker compose run --rm --no-deps web -e 'console.log(Object.keys(process.env).sort().join(" "))' >&2 || true
	docker compose down -v > /dev/null 2>&1 || true
	rm -f .env
}
trap cleanup EXIT
docker compose up -d --wait --wait-timeout 600
web_log=$(docker compose logs --no-color web 2>&1)
grep -q 'the picker also offers models from 1 more provider(s): aimock-second:4010' <<< "$web_log" ||
	{ echo "the web log never named the second provider" >&2; grep '\[config\]' <<< "$web_log" >&2; exit 1; }
models=$(curl -sf --max-time 20 "http://127.0.0.1:${PORT:-3000}/api/models" | jq -r '[.[] | .id // .name] | join(",")')
[ "$models" = "mistral-large-2610,second-provider-model" ] ||
	{ echo "the picker offers '$models', not one model from each provider" >&2; exit 1; }
echo "ok   the picker offers $models"
SMOKE_CHAT_PATH="" SMOKE_MODEL=mistral-large-2610 SMOKE_EXPECT="comes from the mock model" ./smoke.sh
SMOKE_CHAT_PATH="" SMOKE_MODEL=second-provider-model SMOKE_EXPECT="comes from the second provider" ./smoke.sh
echo "ok   two providers each answered a turn from one models file"
[ "${1:-}" = browser ] || exit 0
(cd "$root/web" && SELFHOST_BASE_URL="http://localhost:${PORT:-3000}" \
	pnpm exec playwright test --config=e2e/deploy-two-providers.config.ts)
echo "ok   Auto sent Yoruba to the second provider and English to the first"
