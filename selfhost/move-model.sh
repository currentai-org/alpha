#!/usr/bin/env bash
# Move a running stack from the bundled local model (the `local` profile's llama.cpp) to a model provider,
# keeping every conversation. README.md, "Move your install", gives the steps around it.
#
#   MODEL_API_KEY=<your key> ./move-model.sh https://api.mistral.ai/v1 mistral-large-2512,mistral-small-2603
#
# The second argument is MODEL_ALLOWLIST: the provider's model ids to offer, comma-separated, the first
# the default. The key is read from MODEL_API_KEY so it stays out of your shell history and process list.
#
# In order: backup.sh first; the provider must answer GET <url>/models with every id you named; then .env
# gets OPENAI_BASE_URL, OPENAI_API_KEY and MODEL_ALLOWLIST (the old one kept as .env.before-move-<time>),
# web and the worker start on the provider, and the local model stops. Nothing in the database changes:
# a conversation that named the local model continues on the new default, and its earlier messages stay
# as they were. From then on start the stack without `--profile local`.
#
# Undo: put .env.before-move-<time> back as .env and start with `--profile local` again.
# Needs docker compose on the host.
set -euo pipefail
url=${1:?usage: MODEL_API_KEY=<key> move-model.sh <provider base URL> <model id>[,<model id>...]}
allow=${2:?usage: MODEL_API_KEY=<key> move-model.sh <provider base URL> <model id>[,<model id>...]}
url=${url%/}
case "$url" in http://* | https://*) ;; *) echo "move-model: the provider URL must start with http:// or https://" >&2; exit 2 ;; esac
export MODEL_API_KEY=${MODEL_API_KEY:-}
here=$(cd "$(dirname "$0")" && pwd)
cd "${ALPHA_COMPOSE_DIR:-$here}"
[ -f .env ] || { echo "move-model: no .env in $(pwd)" >&2; exit 1; }

web=$(docker compose ps -q web)
[ -n "$web" ] || { echo "move-model: web is not running here; start the stack first" >&2; exit 1; }
project=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$web")
network=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$web" | awk '{print $1}')
# Any small image with a shell and wget: the one the database runs, or Postgres's own.
helper=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=db" | head -n 1)
helper=$([ -n "$helper" ] && docker inspect -f '{{ .Config.Image }}' "$helper" || echo "${POSTGRES_IMAGE:-postgres:17-alpine}")
started=$(date +%s)

# 1. A backup first.
"$here/backup.sh"

# 2. The provider answers, from the stack's own network, and lists every model named.
listed=$(docker run --rm --network "$network" -e MODEL_API_KEY -e URL="$url" --entrypoint sh "$helper" -c \
	'if [ -n "$MODEL_API_KEY" ]; then wget -qO- --header "Authorization: Bearer $MODEL_API_KEY" "$URL/models"; else wget -qO- "$URL/models"; fi') \
	|| { echo "move-model: $url/models did not answer (checked from the stack's network)" >&2; exit 1; }
for id in ${allow//,/ }; do
	printf '%s' "$listed" | grep -qF "\"$id\"" || { echo "move-model: $url/models does not list $id" >&2; exit 1; }
done
echo "ok   $url lists ${allow//,/, }"

# 3. Point the stack at the provider.
kept=".env.before-move-$(date -u +%Y%m%dT%H%M%SZ)"
cp -p .env "$kept"
grep -vE '^[[:space:]]*(OPENAI_BASE_URL|OPENAI_API_KEY|MODEL_ALLOWLIST)=' "$kept" > .env.move-model.tmp || true
printf 'OPENAI_BASE_URL=%s\nOPENAI_API_KEY=%s\nMODEL_ALLOWLIST=%s\n' "$url" "$MODEL_API_KEY" "$allow" >> .env.move-model.tmp
chmod --reference="$kept" .env.move-model.tmp 2>/dev/null || true
mv .env.move-model.tmp .env
echo "ok   .env names the provider (the old one is $kept)"

services=()
for svc in web worker; do
	[ -n "$(docker compose ps -a -q "$svc" 2>/dev/null)" ] && services+=("$svc")
done
docker compose up -d --no-deps --force-recreate --wait "${services[@]}"
llama=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=llama")
[ -z "$llama" ] || docker stop -t 30 $llama >/dev/null
echo "MOVE DONE in $(($(date +%s) - started)) s: chat answers from $url; start the stack without --profile local from now on"
