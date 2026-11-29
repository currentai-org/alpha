#!/usr/bin/env bash
# Serve one model with the text-embeddings-inference CPU image and run embedder-compare.mjs on it.
#
#   evals/embedder-compare.sh embed  <model id> <out dir> [query prefix] [doc prefix]
#   evals/embedder-compare.sh rerank <model id> <out dir> <embed result json>
#
# With RERANK_GGUF_URL set, rerank serves that GGUF on llama.cpp with selfhost/compose.yaml's `rerank`
# arguments instead of TEI, so the self-host's own reranker is measured as it runs there.
#
# The model weights download into $TEI_DATA (default ~/.cache/tei-data). Records the container's
# memory after the run beside the result as <mode>-<name>.mem.
set -euo pipefail
mode=$1 model=$2 out=$3
shift 3
image=${TEI_IMAGE:-ghcr.io/huggingface/text-embeddings-inference:cpu-1.9}
data=${TEI_DATA:-$HOME/.cache/tei-data}
port=${TEI_PORT:-18080}
name=$(echo "$model" | tr '/' '_')
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$data" "$out"

if [ -n "${RERANK_GGUF_URL:-}" ]; then
	llama=${LLAMACPP_IMAGE:-ghcr.io/ggml-org/llama.cpp:server@sha256:41988e510b6fe0a0b5b9be00a9dbf91d9f0fa691da173d7b06d97d370329fe84}
	cid=$(docker run -d --rm -p "127.0.0.1:$port:8080" -v "$data:/models" -e LLAMA_CACHE=/models \
		--memory "${TEI_MEMORY:-4g}" "$llama" --host 0.0.0.0 --port 8080 --model-url "$RERANK_GGUF_URL" \
		--model "/models/$name.gguf" --alias "$model" --reranking --parallel 4 --ctx-size 4096 \
		--batch-size 4096 --ubatch-size 1024)
	api=llamacpp
else
	cid=$(docker run -d --rm -p "127.0.0.1:$port:80" -v "$data:/data" --memory "${TEI_MEMORY:-4g}" \
		"$image" --model-id "$model" --auto-truncate)
	api=tei
fi
trap 'docker stop "$cid" >/dev/null 2>&1 || true' EXIT

for _ in $(seq 1 360); do
	if curl -fs "http://127.0.0.1:$port/health" >/dev/null 2>&1; then break; fi
	if ! docker inspect "$cid" >/dev/null 2>&1; then
		echo "$model: container exited before it was healthy" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}" >&2
		exit 1
	fi
	sleep 5
done
curl -fs "http://127.0.0.1:$port/health" >/dev/null

if [ "$mode" = embed ]; then
	node "$here/embedder-compare.mjs" embed --url "http://127.0.0.1:$port" --model "$model" \
		--out "$out/embed-$name.json" --cache "$out/cache" \
		--query-prefix "${1:-}" --doc-prefix "${2:-}"
else
	node "$here/embedder-compare.mjs" rerank --url "http://127.0.0.1:$port" --model "$model" \
		--out "$out/rerank-$name.json" --pool "$1" --api "$api" --floors "${RERANK_FLOORS:-0.02}" --ratios "${RERANK_RATIOS:-}" --text "${RERANK_TEXT:-raw}"
fi
# The process's own memory (anon), not docker stats' figure, which counts the page cache of the model
# files and so reads several times higher on a machine with free memory. Peak includes that cache.
anon=$(docker exec "$cid" sh -c "awk '/^anon /{print \$2}' /sys/fs/cgroup/memory.stat" 2>/dev/null || true)
peak=$(docker exec "$cid" cat /sys/fs/cgroup/memory.peak 2>/dev/null || true)
echo "anon $((${anon:-0} / 1048576)) MiB, peak with cache $((${peak:-0} / 1048576)) MiB" | tee "$out/$mode-$name.mem"
