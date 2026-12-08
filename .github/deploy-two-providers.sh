#!/usr/bin/env bash
# Boots deploy/compose.yaml with a models file (ALPHA_MODELS_FILE) that offers one model from each of two
# providers, each with its own base URL and key: aimock (.github/deploy-aimock.compose.yaml) and a second
# aimock (.github/deploy-two-providers.compose.yaml). deploy/smoke.sh then sends a guest turn to each
# model, and each must come back as its own provider's answer. Run from the repository root.
#
#   .github/deploy-two-providers.sh
#
# It writes deploy/.env and deploy/config/models.json and removes both, with the stack's volumes, at the
# end, so never run it on a host whose deploy/ stack is real.
set -euo pipefail
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
[ ! -e config ] || { echo "deploy/config exists; refusing to overwrite a real stack's model list" >&2; exit 2; }
mkdir config
cat > config/models.json <<'JSON'
{
  "providers": [
    { "name": "first", "api_base": "http://aimock:4010/v1", "api_key_env": "OPENAI_API_KEY", "lists_models": true },
    { "name": "second", "api_base": "http://aimock-second:4010/v1", "api_key_env": "SECOND_PROVIDER_KEY", "lists_models": true }
  ],
  "model_list": [
    { "model_name": "mistral-large-2610", "litellm_params": { "model": "mistral-large-2610", "provider": "first" } },
    { "model_name": "second-provider-model", "litellm_params": { "model": "second-provider-model", "provider": "second" } }
  ],
  "roles": {
    "default_chat": "mistral-large-2610",
    "task": "mistral-large-2610",
    "picker": ["mistral-large-2610", "second-provider-model"]
  }
}
JSON
chmod 755 config && chmod 644 config/models.json
{
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	# setup.sh writes the default provider here too; the models file replaces it, and compose requires one.
	echo "OPENAI_BASE_URL=http://aimock:4010/v1"
	echo "OPENAI_API_KEY=mock-model-no-key"
	echo "SECOND_PROVIDER_KEY=second-mock-key"
	echo "ALPHA_MODELS_FILE=/config/models.json"
	echo "FILES_ACCESS_KEY=$(openssl rand -hex 16)"
	echo "FILES_SECRET_KEY=$(openssl rand -hex 32)"
} > .env
export COMPOSE_FILE="compose.yaml:$PWD/../.github/deploy-aimock.compose.yaml:$PWD/../.github/deploy-two-providers.compose.yaml"
cleanup() {
	docker compose logs --no-color web > "${DEPLOY_SMOKE_LOG:-/dev/null}" 2>&1 || true
	docker compose down -v > /dev/null 2>&1 || true
	rm -rf .env config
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
