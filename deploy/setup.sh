#!/usr/bin/env bash
# Writes deploy/.env for a first start: fresh random secrets, the model provider you name, and web search
# with sources (SearXNG and the bundled CPU reranker). Run it once from deploy/, then
# `docker compose up -d --wait`. It never overwrites an existing .env.
#
#   ./setup.sh                                    # asks which provider, then for its key
#   ALPHA_PROVIDER=mistral ALPHA_API_KEY=... ./setup.sh
#   ALPHA_PROVIDER=other ALPHA_BASE_URL=https://host/v1 ALPHA_API_KEY=... ALPHA_MODELS=id1,id2 ./setup.sh
#
# ALPHA_PROVIDER is mistral, publicai or other. ALPHA_MODELS is the MODEL_ALLOWLIST to write, first id the
# default; each preset has its own, and `other` writes `*` (every model GET /models lists) when it is unset.
# ALPHA_SEARCH=off leaves web search out (no SearXNG, no reranker).
set -euo pipefail
cd "$(dirname "$0")"

[ ! -e .env ] || { echo "deploy/.env exists; move it away to start over. Nothing written." >&2; exit 2; }
command -v openssl >/dev/null || { echo "setup.sh needs openssl" >&2; exit 2; }

ask() { # ask VAR "prompt" [secret]
	local __v
	[ -t 0 ] || { echo "set $1 (no terminal to ask on)" >&2; exit 2; }
	if [ -n "${3:-}" ]; then read -rsp "$2" __v; echo >&2; else read -rp "$2" __v; fi
	printf -v "$1" '%s' "$__v"
}

provider=${ALPHA_PROVIDER:-}
if [ -z "$provider" ]; then
	cat >&2 <<-'EOF'
	Which model provider should Alpha send turns to?
	  1) Mistral (La Plateforme, open-weight Mistral models; a key from console.mistral.ai)
	  2) Public AI Inference Utility (open-source Apertus; a key from platform.publicai.co)
	  3) Another OpenAI-compatible endpoint (vLLM, Ollama, LiteLLM, Hugging Face's router, ...)
	EOF
	ask choice "Provider [1]: "
	case "${choice:-1}" in 1) provider=mistral ;; 2) provider=publicai ;; 3) provider=other ;; *) echo "pick 1, 2 or 3" >&2; exit 2 ;; esac
fi

case "$provider" in
	mistral) base_url=https://api.mistral.ai/v1; models=${ALPHA_MODELS:-mistral-large-2512,mistral-small-2506} ;;
	publicai) base_url=https://api.publicai.co/v1; models=${ALPHA_MODELS:-swiss-ai/apertus-v1.5-70b} ;;
	other)
		base_url=${ALPHA_BASE_URL:-}
		[ -n "$base_url" ] || ask base_url "Base URL, ending in /v1: "
		models=${ALPHA_MODELS:-*}
		;;
	*) echo "ALPHA_PROVIDER is mistral, publicai or other, not '$provider'" >&2; exit 2 ;;
esac
case "$base_url" in http://* | https://*) ;; *) echo "the base URL must start with http:// or https://" >&2; exit 2 ;; esac

key=${ALPHA_API_KEY-}
if [ -z "${ALPHA_API_KEY+set}" ]; then ask key "API key (input hidden; empty for a keyless server): " secret; fi

# The bundled reranker's batch, sized to this machine's cores: on CPU it scores about 1,000 characters in
# 0.74 s on 4 cores, and a search waits at most RERANK_TIMEOUT_MS for it (README.md, "Web search").
if [ "$(nproc 2>/dev/null || echo 4)" -lt 4 ]; then docs=6 chars=300; else docs=12 chars=600; fi

umask 077
{
	echo "# Written by setup.sh on $(date -u +%Y-%m-%d). README.md says what each line does."
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	echo "CONTRIBUTION_IP_PEPPER=$(openssl rand -hex 32)"
	echo "FILES_ACCESS_KEY=$(openssl rand -hex 16)"
	echo "FILES_SECRET_KEY=$(openssl rand -hex 32)"
	echo
	echo "OPENAI_BASE_URL=$base_url"
	echo "OPENAI_API_KEY=$key"
	echo "MODEL_ALLOWLIST=$models"
	if [ "${ALPHA_SEARCH:-on}" != off ]; then
		echo
		echo "# Web search with sources: SearXNG searches, the bundled reranker checks each page is relevant."
		echo "COMPOSE_PROFILES=search,rerank"
		echo "SEARXNG_URL=http://searxng:8080"
		echo "RERANK_MODEL=BAAI/bge-reranker-v2-m3"
		echo "RERANK_ENDPOINT_URL=http://rerank:8080"
		echo "RERANK_SCORES=logits"
		echo "RERANK_MAX_DOCS=$docs"
		echo "RERANK_DOC_CHARS=$chars"
	fi
} > .env

echo "Wrote deploy/.env for $base_url. Next: docker compose up -d --wait" >&2
