#!/usr/bin/env bash
# Document RAG on deploy/compose.yaml as setup.sh writes it. setup.sh runs with rag=local (and the local
# reranker, which scores RAG's passages), the chat model is swapped for aimock
# (.github/deploy-aimock.compose.yaml), and .github/selfhost-rag-smoke.sh then checks that the embedder
# answers web's request, that web re-embedded its catalog, and that a guest's question only an editor's
# uploaded document answers grounds on that document, verified by the reranker.
#
#   .github/deploy-rag-smoke.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# It writes deploy/.env and takes the stack down with its volumes at the end, so never run it on a host
# whose deploy/ stack is real. Needs docker compose, curl, jq and openssl.
set -euo pipefail
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
summary=${GITHUB_STEP_SUMMARY:-/dev/null}

fail() {
	echo "::error title=deploy document RAG::$*" >&2
	exit 1
}
cleanup() {
	code=$?
	if [ "$code" != 0 ]; then
		docker compose ps -a >&2 || true
		docker compose logs --no-color --tail 60 embedder rerank >&2 || true
		docker compose logs --no-color --no-log-prefix web 2>&1 | grep '\[rag\]\|\[rerank\]' | tail -n 30 >&2 || true
	fi
	docker compose down -v > /dev/null 2>&1 || true
	rm -f .env
	exit "$code"
}
trap cleanup EXIT

ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_API_KEY=mock-model-no-key ALPHA_UPLOADS=off \
	ALPHA_PICK=rag=local,rerank=local ./setup.sh < /dev/null | tee setup.log
grep -q '^COMPOSE_PROFILES=.*\brag\b' .env || fail "setup.sh with rag=local did not add the rag profile"
grep -q '^Uploads are off' setup.log || fail "setup.sh did not say that uploads are off"
for line in RAG_ENABLED=true RAG_ADMIN_ENABLED=true RAG_EMBEDDING_ENDPOINT_URL=http://embedder:8080; do
	grep -qx "$line" .env || fail "setup.sh with rag=local did not write $line"
done
case "$(docker info --format '{{.Architecture}}')" in
	aarch64 | arm64) grep -q '^EMBEDDER_IMAGE=.*cpu-arm64' .env || fail "setup.sh on arm64 did not pick the embedder's arm64 image" ;;
	*) if grep -q '^EMBEDDER_IMAGE=' .env; then fail "setup.sh set EMBEDDER_IMAGE on $(uname -m)"; fi ;;
esac
echo "setup.sh wrote: $(grep -E '^(COMPOSE_PROFILES|RAG_[A-Z_]+|EMBEDDER_IMAGE)=' .env | cut -c1-90 | tr '\n' ' ')" | tee -a "$summary"

# The chat model becomes aimock; everything else is what setup.sh wrote.
sed -i -e 's|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://aimock:4010/v1|' .env
export COMPOSE_FILE="compose.yaml:$PWD/../.github/deploy-aimock.compose.yaml"

started=$(date +%s)
docker compose up -d --wait --wait-timeout 900
echo "stack up in $(($(date +%s) - started)) s on $(uname -m)" | tee -a "$summary"
inside=$(docker compose exec -T embedder uname -m)
[ "$inside" = "$(uname -m)" ] || fail "the embedder runs as $inside on a $(uname -m) host"
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | sed 's/^/memory at boot: /' | tee -a "$summary"

../.github/selfhost-rag-smoke.sh
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | sed 's/^/memory after the turns: /' | tee -a "$summary"
echo "DEPLOY RAG PASS"
