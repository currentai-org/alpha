#!/usr/bin/env bash
# The operator's own MCP servers on deploy/compose.yaml, edited in /admin with no restart
# (web/e2e/deploy-operator-mcp.spec.ts): MCP_SERVERS seeds a fresh database with the stack's Datasette, served
# over https (.github/deploy-operator-mcp.compose.yaml) and marked for guests; an admin then removes it and adds
# it back by URL, and a guest's next turn follows each change. aimock is the model.
#
#   .github/deploy-operator-mcp-smoke.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# Writes deploy/.env, deploy/data and deploy/config/mcp-ca.crt, and takes the stack down with its volumes at
# the end, so never run it on a host whose deploy/ stack is real. Needs docker compose, openssl, and web's
# dependencies with Playwright's Chromium.
set -euo pipefail
root=$(pwd)
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
[ ! -e data ] || { echo "deploy/data exists; refusing to overwrite a real stack's data" >&2; exit 2; }
[ ! -f config/mcp-ca.crt ] || { echo "deploy/config/mcp-ca.crt exists; refusing to overwrite it" >&2; exit 2; }
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
work=$(mktemp -d)
made_config=0
[ -d config ] || { mkdir config; made_config=1; }

fail() {
	echo "::error title=operator MCP servers::$*" >&2
	exit 1
}
cleanup() {
	code=$?
	if [ "$code" != 0 ]; then
		docker compose ps -a >&2 || true
		docker compose logs --no-color --tail 80 mcp-tls datasette web >&2 || true
	fi
	docker compose down -v > /dev/null 2>&1 || true
	rm -rf .env data config/mcp-ca.crt "$work"
	[ "$made_config" = 0 ] || rmdir config 2> /dev/null || true
	exit "$code"
}
trap cleanup EXIT

# A CA that lives for this run, and the proxy's certificate for the name mcp-tls.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=operator MCP check CA" \
	-keyout "$work/ca.key" -out "$work/ca.crt" 2> /dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=mcp-tls" -keyout "$work/mcp.key" -out "$work/mcp.csr" 2> /dev/null
printf 'subjectAltName=DNS:mcp-tls\nbasicConstraints=CA:FALSE\n' > "$work/ext"
openssl x509 -req -in "$work/mcp.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial -days 1 \
	-extfile "$work/ext" -out "$work/mcp.crt" 2> /dev/null
cat > "$work/nginx.conf" <<'NGINX'
server {
	listen 8443 ssl;
	server_name mcp-tls;
	ssl_certificate /tls/mcp.crt;
	ssl_certificate_key /tls/mcp.key;
	location / {
		proxy_pass http://datasette:8001;
		proxy_http_version 1.1;
		proxy_buffering off;
		proxy_set_header Host $host;
	}
}
NGINX
chmod 644 "$work"/*
cp "$work/ca.crt" config/mcp-ca.crt
export OPERATOR_MCP_TLS_DIR="$work"

# setup.sh's data choice, then the stack's Datasette moves from DATASETTE_MCP_URL into the operator's list.
ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_API_KEY=mock-model-no-key ALPHA_UPLOADS=off \
	ALPHA_PICK=data=local,search=off,safety=off ./setup.sh < /dev/null > "$work/setup.log"
grep -Eq '^COMPOSE_PROFILES=(.*,)?data(,|$)' .env || fail "setup.sh with data=local did not add the data profile"
sed -i -e 's|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://aimock:4010/v1|' -e '/^DATASETTE_MCP_URL=/d' .env
{
	echo 'MCP_SERVERS=[{"name":"datasette","url":"https://mcp-tls:8443/-/mcp","guests":true}]'
	echo "NODE_EXTRA_CA_CERTS=/config/mcp-ca.crt"
} >> .env
export COMPOSE_FILE="compose.yaml:$root/.github/deploy-aimock.compose.yaml:$root/.github/deploy-operator-mcp.compose.yaml"

started=$(date +%s)
cp ../selfhost/datasette/example/street-trees.csv data/town.csv
cp ../selfhost/datasette/example/metadata.json data/
docker compose run --rm --no-deps --user "$(id -u):$(id -g)" -v "$PWD/data:/work" \
	--entrypoint sqlite-utils datasette insert /work/town.db records /work/town.csv --csv
docker compose up -d --wait --wait-timeout 600
web_started=$(docker inspect -f '{{.State.StartedAt}}' "$(docker compose ps -q web)")
echo "stack up in $(($(date +%s) - started)) s" | tee -a "$summary"

t=$(date +%s)
(cd "$root/web" && SELFHOST_DIR="$root/deploy" SELFHOST_COMPOSE_PROFILE=data \
	pnpm exec playwright test --config=e2e/deploy-operator-mcp.config.ts) || fail "the spec failed (its output above says which step)"
[ "$(docker inspect -f '{{.State.StartedAt}}' "$(docker compose ps -q web)")" = "$web_started" ] ||
	fail "web restarted during the check, so the change did not take effect live"
echo "seed, a refused editor, remove and add-by-URL with a guest turn after each, no restart: $(($(date +%s) - t)) s" | tee -a "$summary"
echo "OPERATOR MCP SERVERS PASS in $(($(date +%s) - started)) s" | tee -a "$summary"
