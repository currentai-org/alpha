#!/usr/bin/env bash
# Agent mode on deploy/compose.yaml as setup.sh writes it. setup.sh runs with agent=docker, the chat model is
# swapped for aimock (.github/deploy-aimock.compose.yaml, with .github/deploy-agent.compose.yaml for the CI-only
# settings), and one signed-in agent turn must then finish: the answer is aimock's, the task's row in tasks.db
# reaches COMPLETED, and the task ran in a sandbox container the docker backend made through sockguard. Each
# agent service's memory is printed for features.json's agent row.
#
#   .github/deploy-agent-smoke.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# It writes deploy/.env and takes the stack down with its volumes at the end, so never run it on a host whose
# deploy/ stack is real. Linux only. Needs docker compose, curl, jq and openssl.
set -euo pipefail
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
BASE="http://localhost:${PORT:-3000}"
EXPECT="comes from the mock model"
# The label the docker sandbox backend puts on each container it makes, read from the backend itself.
SBX_LABEL=$(sed -n 's/^_LABEL = "\([^"]*\)".*/\1/p' ../agent-service/api/sandbox_docker.py)
[ -n "$SBX_LABEL" ] || { echo "could not read the sandbox label from sandbox_docker.py" >&2; exit 2; }
work=$(mktemp -d)

fail() {
	echo "::error title=deploy agent mode::$*" >&2
	exit 1
}
cleanup() {
	code=$?
	if [ "$code" != 0 ]; then
		docker compose ps -a >&2 || true
		for s in agent gateway sockguard web; do
			echo "--- $s log" >&2
			docker compose logs --no-color --no-log-prefix --tail 60 "$s" 2>&1 | cut -c1-600 >&2 || true
		done
	fi
	docker compose down -v > /dev/null 2>&1 || true
	docker ps -aq --filter "label=$SBX_LABEL" | xargs -r docker rm -f > /dev/null 2>&1 || true
	rm -rf .env "$work"
	exit "$code"
}
trap cleanup EXIT

export ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_MODELS=mistral-large-2610 ALPHA_API_KEY=mock-model-no-key ALPHA_UPLOADS=off

# With a safety screen chosen too, each agent task is screened through web's screen route: compose's rendered
# agent service carries the route and the token web gets, and moderation is on. Rendered only; nothing starts.
ALPHA_PICK=agent=docker,safety=shieldstral ./setup.sh < /dev/null > "$work/screened.log" 2>&1
grep -q 'Each agent task goes through the same safety screen as chat' "$work/screened.log" ||
	fail "setup.sh with a screen did not say agent tasks are screened"
docker compose config --format json > "$work/screened.json"
jq -e '.services.agent.environment as $a | .services.web.environment as $w
	| $a.SAFETY_SCREEN_URL == "http://web:3000/chat/api/safety/screen" and $a.AGENT_MODERATION_DISABLED == "0"
	and ($a.SAFETY_SCREEN_TOKEN | length) == 64 and $a.SAFETY_SCREEN_TOKEN == $w.SAFETY_SCREEN_TOKEN' "$work/screened.json" > /dev/null ||
	fail "with a screen chosen, the agent service is not wired to web's screen route with web's token"
echo "with a screen chosen: agent tasks screen through web's /chat/api/safety/screen, moderation on" | tee -a "$summary"
rm .env

ALPHA_PICK=agent=docker,safety=off ./setup.sh < /dev/null 2>&1 | tee setup.log
grep -q '^COMPOSE_PROFILES=.*\bagent\b' .env || fail "setup.sh with agent=docker did not add the agent profile"
grep -qx "DOCKER_SOCK_GID=$(stat -c %g /var/run/docker.sock)" .env || fail "setup.sh did not write the Docker socket's group"
grep -qx 'AGENT_MODEL=mistral-large-2610' .env || fail "setup.sh did not write chat's first model as AGENT_MODEL"
grep -q 'Agent tasks go unscreened, like chat turns' setup.log || fail "setup.sh did not say agent tasks go unscreened"
if grep -q '^SAFETY_SCREEN_TOKEN=' .env; then fail "setup.sh wrote a screen token with no screen chosen"; fi
echo "setup.sh wrote: $(grep -E '^(COMPOSE_PROFILES|DOCKER_SOCK_GID|AGENT_MODEL)=' .env | tr '\n' ' ')" | tee -a "$summary"

# The chat model becomes aimock, for chat and for the gateway; everything else is what setup.sh wrote.
sed -i -e 's|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://aimock:4010/v1|' .env
export COMPOSE_FILE="compose.yaml:$PWD/../.github/deploy-aimock.compose.yaml:$PWD/../.github/deploy-agent.compose.yaml"

started=$(date +%s)
docker compose up -d --build --wait --wait-timeout 1500
echo "stack up in $(($(date +%s) - started)) s, agent image built from ../agent-service" | tee -a "$summary"
# Logs to a file first: under pipefail, `logs | grep -q` fails when grep exits on its match and logs gets SIGPIPE.
docker compose logs --no-color --no-log-prefix web > "$work/web.log" 2>&1
grep -q 'agent mode: token from /agent-token/token' "$work/web.log" ||
	fail "web did not take agent-init's token from the agent-token volume"
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | sed 's/^/memory at boot: /' | tee -a "$summary"

jar="$work/a.jar"
code=$(curl -s -o "$work/signup" -w '%{http_code}' --max-time 30 -c "$jar" -b "$jar" -H "origin: $BASE" \
	-H 'content-type: application/json' \
	-d "{\"email\":\"agent-$(openssl rand -hex 4)@example.org\",\"password\":\"deploy-agent-password\",\"name\":\"\"}" \
	"$BASE/chat/api/auth/sign-up/email")
[ "$code" = 200 ] || fail "sign-up answered $code: $(head -c 300 "$work/signup")"

newid() { cat /proc/sys/kernel/random/uuid; }
model=$(curl -sf --max-time 20 -b "$jar" "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
cid=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
[ -n "$cid" ] || fail "no conversation for the agent turn"
data=$(jq -cn --arg p "Write a file called hello.txt that says hello, then tell me you did." --arg id "$(newid)" \
	--arg a "$(newid)" '{inputs:$p, id:$id, is_retry:false, newMessageIds:{assistant:$a}, agentMode:"on"}')
turn_started=$(date +%s)
curl -sN --max-time 300 -c "$jar" -b "$jar" -H "origin: $BASE" -F "data=$data" "$BASE/conversation/$cid" > "$work/turn" || true
answer=$(jq -rRs '[split("\n")[] | fromjson? ] as $ev
	| ($ev | map(select(.type=="finalAnswer") | .text) | last)
	// ($ev | map(select(.type=="stream") | .token) | join(""))' < "$work/turn")
echo "answer in $(($(date +%s) - turn_started)) s: $(tr '\n' ' ' <<< "$answer" | cut -c1-300)" | tee -a "$summary"
grep -qF "$EXPECT" <<< "$answer" || fail "the agent turn's answer is not the mock model's"

row=$(docker compose exec -T agent python -c '
import json, sqlite3
r = sqlite3.connect("/data/tasks.db").execute("select id, state, model_calls from tasks order by created_at desc limit 1").fetchone()
print(json.dumps(r))')
echo "latest task: $row" | tee -a "$summary"
[ "$(jq -r '.[1] // empty' <<< "$row")" = "COMPLETED" ] || fail "the agent task did not end COMPLETED: ${row:-no row}"
n_sbx=$(docker ps -aq --filter "label=$SBX_LABEL" | wc -l)
[ "$n_sbx" -ge 1 ] || fail "no sandbox container was made, so the task did not run in a sandbox"
echo "sandbox containers made through sockguard: $n_sbx" | tee -a "$summary"
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | sed 's/^/memory after the task: /' | tee -a "$summary"
echo "DEPLOY AGENT PASS"
