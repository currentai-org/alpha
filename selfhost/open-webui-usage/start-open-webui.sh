#!/usr/bin/env bash
# Starts an empty Open WebUI 0.12.5 on the host network, its DATA_DIR at $RUNNER_TEMP/owui-data and its
# database at OWUI_DATABASE_URL, with no model provider, and waits for /health. Needs OPEN_WEBUI_URL.
set -euo pipefail
mkdir -p "$RUNNER_TEMP/owui-data"
docker run -d --name open-webui --network host -v "$RUNNER_TEMP/owui-data:/app/backend/data" \
	-e DATABASE_URL="$OWUI_DATABASE_URL" -e WEBUI_SECRET_KEY="$(openssl rand -hex 32)" -e OFFLINE_MODE=true \
	-e ENABLE_OLLAMA_API=false -e ENABLE_OPENAI_API=false -e ENABLE_VERSION_UPDATE_CHECK=false \
	ghcr.io/open-webui/open-webui:v0.12.5@sha256:03443b8de6b617da9d900edd09b4bf1cb0ddbfdcba6afb42c548336a0b821ded
for _ in $(seq 1 120); do
	curl -fsS "$OPEN_WEBUI_URL/health" > /dev/null 2>&1 && { echo "Open WebUI answered /health"; exit 0; }
	sleep 3
done
docker logs open-webui 2>&1 | tail -n 100
exit 1
