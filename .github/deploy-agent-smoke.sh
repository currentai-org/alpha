#!/usr/bin/env bash
# The chat's sandbox on deploy/compose.yaml as setup.sh writes it with agent=docker, which adds the sandbox
# profile. The chat model is swapped for aimock (.github/deploy-aimock.compose.yaml, with
# .github/deploy-agent.compose.yaml for the CI-only settings). One piece of code must run through the sandbox
# service's /mcp with the token web holds (run_code prints 6), and a long task (run_in_background) must then run
# code in a sandbox container the docker backend made through sockguard: the code writes shapes/circle.py there,
# imports it and prints a value only that run computes, and the stored conversation carries that value back. Each
# service's memory is printed for features.json's agent row.
#
#   .github/deploy-agent-smoke.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# Every run boots the stack, runs code through /mcp and runs the first long task. LONG_TASK_PART then picks what
# follows: worker (interrupt, resume, restarts, cancel, expiry, error, refusal), cards (parked cards, their
# deadline and a late yes, the 60 s command, the 7 s stop), browser (the Playwright long-task and spine specs, and a
# schedule that runs every minute until Settings stops it), runsc (the stack is public through a Google login and runs
# its sandbox under gVisor: after the first long task, whose sandboxes must show runtime runsc, a model from your
# own server runs code and one it does not mark as calling tools is offered none), or
# all (the default: worker, cards and browser), in that order. CI runs the three parts as parallel legs of one job.
#
# It writes deploy/.env and takes the stack down with its volumes at the end, so never run it on a host whose
# deploy/ stack is real. Linux only. Needs docker compose, curl, jq, openssl, and web/'s dependencies with
# Playwright's Chromium (pnpm install; pnpm exec playwright install chromium).
set -euo pipefail
part=${LONG_TASK_PART:-all}
case "$part" in all | worker | cards | browser | runsc) ;; *) echo "LONG_TASK_PART is all, worker, cards, browser or runsc, not $part" >&2; exit 2 ;; esac
in_part() { [ "$part" = all ] || [ "$part" = "$1" ]; }
cd deploy
[ ! -f config/models.json ] || { echo "deploy/config/models.json exists; refusing to overwrite a real stack's models" >&2; exit 2; }
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
BASE="http://localhost:${PORT:-3000}"
# The label the docker sandbox backend puts on each container it makes, read from the backend itself.
SBX_LABEL=$(sed -n 's/^_LABEL = "\([^"]*\)".*/\1/p' ../sandbox/api/sandbox_docker.py)
[ -n "$SBX_LABEL" ] || { echo "could not read the sandbox label from sandbox_docker.py" >&2; exit 2; }
work=$(mktemp -d)

fail() {
	echo "::error title=deploy sandbox::$*" >&2
	exit 1
}
cleanup() {
	code=$?
	if [ "$code" != 0 ]; then
		docker compose ps -a >&2 || true
		for s in agent sockguard web worker; do
			echo "--- $s log" >&2
			docker compose logs --no-color --no-log-prefix --tail 60 "$s" 2>&1 | cut -c1-600 >&2 || true
		done
		echo "--- worker lines about the sandbox or MCP" >&2
		docker compose logs --no-color --no-log-prefix worker 2>&1 | grep -iE 'sandbox|mcp|one-chat' | cut -c1-600 >&2 || true
		# What each model request offered: the last user message and the tool names, from aimock's journal.
		echo "--- aimock journal: last user message and offered tools per request" >&2
		docker compose exec -T web node -e 'fetch("http://aimock:4010/__aimock/journal").then((r) => r.text()).then((t) => {
			const j = JSON.parse(t); const rows = Array.isArray(j) ? j : (j.entries ?? []);
			for (const e of rows) { const b = e.body ?? {}; const u = [...(b.messages ?? [])].reverse().find((m) => m.role === "user");
				const text = typeof u?.content === "string" ? u.content : JSON.stringify(u?.content ?? "");
				console.log(text.slice(0, 80).replace(/\n/g, " "), "| tools:", (b.tools ?? []).map((x) => x.function?.name ?? x.name).join(",")); }
		})' >&2 || true
	fi
	docker compose down -v > /dev/null 2>&1 || true
	docker ps -aq --filter "label=$SBX_LABEL" | xargs -r docker rm -f > /dev/null 2>&1 || true
	rm -rf .env config/models.json "$work"
	exit "$code"
}
trap cleanup EXIT

# runsc: the stack is public through a Google login, so its sandbox must run under gVisor, installed as
# ../selfhost/README.md says. The first long task's sandbox containers must show runtime runsc.
# Installing gVisor restarts Docker, which would stop anything the caller runs beside the stack (CI's local
# registry), so the caller installs it first.
if [ "$part" = runsc ]; then
	docker info --format '{{json .Runtimes}}' | grep -q '"runsc"' ||
		fail "the runsc part needs gVisor installed and registered with Docker first (../selfhost/README.md)"
	echo "gvisor: $(runsc --version | head -n 1)" | tee -a "$summary"
fi

export ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_MODELS=mistral-large-2610 ALPHA_API_KEY=mock-model-no-key ALPHA_UPLOADS=unscanned

# Uploads are on with no scan (ALPHA_UPLOADS=unscanned above), the answer a self-hoster can give setup.sh's fourth
# question, so the first long task can carry an attached CSV. The smoke's own account makes every file the stack stores.
ALPHA_PICK=agent=docker,safety=off ./setup.sh < /dev/null 2>&1 | tee setup.log
grep -q '^COMPOSE_PROFILES=.*\bsandbox\b' .env || fail "setup.sh with agent=docker did not add the sandbox profile"
grep -qx "DOCKER_SOCK_GID=$(stat -c %g /var/run/docker.sock)" .env || fail "setup.sh did not write the Docker socket's group"
grep -qx "CSAM_SCAN=off" .env || fail "setup.sh with uploads=unscanned did not write CSAM_SCAN=off"
echo "setup.sh wrote: $(grep -E '^(COMPOSE_PROFILES|DOCKER_SOCK_GID|CSAM_SCAN)=' .env | tr '\n' ' ')" | tee -a "$summary"

# The chat model becomes aimock; everything else is what setup.sh wrote.
sed -i -e 's|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://aimock:4010/v1|' .env
# A dollar limit per long task (web server/modelPrice.ts), at a price where only the LONGTASK-USD round's reported
# usage reaches it: aimock's other rounds stay far under $0.50. Schedules may run every minute, so the browser part's
# scheduled run fires within the smoke rather than after an hour.
cat >> .env <<'ENV'
LONG_TASK_USD_PER_TASK=0.5
MODEL_PRICES_USD_PER_M='{"mistral-large-2610": {"input": 0.1, "output": 0.1}}'
USER_SCHEDULE_MIN_INTERVAL_MINUTES=1
ENV
if [ "$part" = runsc ]; then
	# A placeholder client: no one signs in with Google here, but its id alone makes the stack public to the sandbox.
	cat >> .env <<'ENV'
AGENT_SANDBOX_RUNTIME=runsc
GOOGLE_CLIENT_ID=placeholder-google
GOOGLE_CLIENT_SECRET=placeholder-google
ENV
	# The models file setup.sh writes for a server of your own, naming two models of which one is marked as calling
	# tools. Written before the first up, which would otherwise make config/ as root; read once web restarts below.
	mkdir -p config && chmod 755 config
	cat > config/models.json <<'JSON'
{
	"providers": [{ "name": "own", "api_base": "http://aimock:4010/v1", "api_key_env": "OPENAI_API_KEY", "lists_models": true }],
	"model_list": [
		{ "model_name": "house-marked", "litellm_params": { "model": "house-marked", "provider": "own" }, "model_info": { "supports_function_calling": true } },
		{ "model_name": "house-plain", "litellm_params": { "model": "house-plain", "provider": "own" } }
	],
	"roles": { "default_chat": "house-marked", "task": "house-marked", "picker": ["house-marked", "house-plain"] }
}
JSON
	chmod 644 config/models.json
fi
export COMPOSE_FILE="compose.yaml:$PWD/../.github/deploy-aimock.compose.yaml:$PWD/../.github/deploy-agent.compose.yaml"

started=$(date +%s)
docker compose up -d --build --wait --wait-timeout 1500
echo "stack up in $(($(date +%s) - started)) s, sandbox image built from ../sandbox" | tee -a "$summary"
# Logs to a file first: under pipefail, `logs | grep -q` fails when grep exits on its match and logs gets SIGPIPE.
docker compose logs --no-color --no-log-prefix web > "$work/web.log" 2>&1
grep -q 'agent mode: signing key from /agent-token/key' "$work/web.log" ||
	fail "web did not take agent-init's signing key from the agent-token volume"
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | sed 's/^/memory at boot: /' | tee -a "$summary"

# One piece of code through the sandbox service's /mcp, the way chat calls it: with a token signed by the key
# agent-init left web in the agent-token volume, carrying an exp five minutes on, as a signed-in account. The service
# is never published, so the call runs inside its container, with sandbox/scripts/mcp_call.py read from this
# checkout on stdin.
mint() { # <exp|no-exp>: a token signed with the stack's key, as web mints one, with or without an exp.
	docker compose run --rm --no-deps -T --entrypoint python agent-init -c \
		"import jwt, sys, time; c = {'sub': 'alpha-web'}; c.update({'exp': int(time.time()) + 300} if sys.argv[1] == 'exp' else {}); print(jwt.encode(c, open('/agent-token/key').read().strip(), algorithm='HS256'))" "$1"
}
token=$(mint exp)
[ -n "$token" ] || fail "no signing key in the agent-token volume"
key_mode=$(docker compose run --rm --no-deps -T --entrypoint stat agent-init -c %a /secrets/webui-secret-key)
[ "$key_mode" = 600 ] || fail "the sandbox service's signing key is mode $key_mode, not 600"
web_key=$(docker compose run --rm --no-deps -T --entrypoint stat agent-init -c '%a %u' /agent-token/key)
[ "$web_key" = "600 1000" ] || fail "web's copy of the signing key is mode and owner $web_key, not 600 1000"
# A token signed with the right key but carrying no exp is refused.
if refused=$(docker compose exec -T -e BEARER="$(mint no-exp)" -e MCP_ACCOUNT=user agent python - http://127.0.0.1:8731 \
	"deploy-smoke-$(openssl rand -hex 4)" run_code '{"code": "print(1)"}' < ../sandbox/scripts/mcp_call.py); then
	fail "the sandbox service ran code for a token with no exp: $refused"
fi
grep -q 401 <<< "$refused" || fail "a token with no exp was refused, but not with 401: $refused"
echo "a token with no exp gets 401" | tee -a "$summary"
code_started=$(date +%s)
got=$(docker compose exec -T -e BEARER="$token" -e MCP_ACCOUNT=user agent python - http://127.0.0.1:8731 \
	"deploy-smoke-$(openssl rand -hex 4)" run_code '{"code": "print(sum(range(4)))"}' < ../sandbox/scripts/mcp_call.py) ||
	fail "run_code through /mcp failed: $got"
echo "run_code through /mcp in $(($(date +%s) - code_started)) s: $(tr '\n' ' ' <<< "$got" | cut -c1-300)" | tee -a "$summary"
grep -q 6 <<< "$got" || fail "run_code answered without the expected 6: $got"
n_sbx=$(docker ps -aq --filter "label=$SBX_LABEL" | wc -l)
[ "$n_sbx" -ge 1 ] || fail "no sandbox container was made, so the code did not run in a sandbox"
echo "sandbox containers made through sockguard: $n_sbx" | tee -a "$summary"
mcp_sbx=$n_sbx
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | sed 's/^/memory after the code ran: /' | tee -a "$summary"

sign_up() { # <cookie jar>: a new account, which every call after this one uses.
	jar=$1
	code=$(curl -s -o "$work/signup" -w '%{http_code}' --max-time 30 -c "$jar" -b "$jar" -H "origin: $BASE" \
		-H "x-alpha-setup-code: $(./first-sign-up-code.sh .env)" -H 'content-type: application/json' \
		-d "{\"email\":\"longtask-$(openssl rand -hex 4)@example.org\",\"password\":\"deploy-agent-password\",\"name\":\"\"}" \
		"$BASE/chat/api/auth/sign-up/email")
	[ "$code" = 200 ] || fail "sign-up answered $code: $(head -c 300 "$work/signup")"
}
sign_up "$work/a.jar"

newid() { cat /proc/sys/kernel/random/uuid; }
model=$(curl -sf --max-time 20 -b "$jar" "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
# Long tasks (run_in_background): a native turn's model asks to run a task in the background, the smoke says
# yes on the card the way the browser does, and the worker runs the task as the conversation's next turn. Then
# a second task whose turn aimock holds for 30 s: the worker is killed mid-turn, the task becomes interrupted,
# and Resume (the conversation's background-tasks route) runs it to the end.
sql() { docker compose exec -T db psql -U alpha -d alpha -tAc "$1"; }
task_state() { sql "select state from background_tasks where conversation_id = '$1' order by created_at desc limit 1"; }
wait_state() { # <conversation> <state> <seconds>
	for _ in $(seq 1 "$3"); do [ "$(task_state "$1")" = "$2" ] && return 0; sleep 1; done
	fail "the long task in $1 did not reach $2 within $3 s (now: $(task_state "$1"))"
}
before_accept=""
long_turn() { # <tag> [file to attach]: one native turn that queues a long task once the card is answered yes; prints
	# the conversation. turn_text, when set, is the turn's message instead of "<tag>: build the shapes package".
	local c d attach=()
	c=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
		-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
	[ -n "$c" ] || fail "no conversation for the $1 turn"
	d=$(jq -cn --arg p "${turn_text:-$1: build the shapes package}" --arg id "$(newid)" --arg a "$(newid)" \
		'{inputs:$p, id:$id, is_retry:false, newMessageIds:{assistant:$a}}')
	# An attachment goes as the composer sends one: its bytes in base64, named "base64;<name>".
	if [ -n "${2:-}" ]; then
		base64 -w0 "$2" > "$work/$1.attach"
		attach=(-F "files=@$work/$1.attach;type=text/csv;filename=\"base64;$(basename "$2")\"")
	fi
	curl -sN --max-time 200 -c "$jar" -b "$jar" -H "origin: $BASE" -F "data=$d" "${attach[@]}" "$BASE/conversation/$c" > "$work/$1.turn" &
	local pid=$! confirm=""
	for _ in $(seq 1 60); do
		confirm=$(jq -rR 'fromjson? | select(.type=="agentConfirm" and .channel=="mcp") | .confirmId' < "$work/$1.turn" | head -n 1)
		[ -n "$confirm" ] && break
		sleep 1
	done
	[ -n "$confirm" ] || { kill "$pid" 2>/dev/null; fail "the $1 turn showed no run-in-background card: $(head -c 400 "$work/$1.turn")"; }
	# A step that must happen after this turn passed its own checks and before the task exists (the refused task).
	[ -z "$before_accept" ] || "$before_accept"
	code=$(curl -s -o "$work/$1.confirm" -w '%{http_code}' --max-time 20 -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
		-d "{\"elicitationId\":\"$confirm\",\"action\":\"accept\"}" "$BASE/conversation/$c/elicitation")
	[ "$code" = 200 ] || fail "answering the card yes answered $code: $(head -c 300 "$work/$1.confirm")"
	wait "$pid" || true
	echo "$c"
}
# The route answers in superjson, so the conversation sits under .json.
last_answer() { curl -sf --max-time 20 -b "$jar" "$BASE/api/v2/conversations/$1" | jq -r '[.json.messages[] | select(.from=="assistant") | .content] | last // empty'; }

lt_started=$(date +%s)
# The first task's conversation carries a CSV longer than the prompt holds (100,000 characters of attached text),
# which the task's code reads whole from attachments/ in its sandbox (web mcp/sandboxAttachments.ts).
{ echo "order,amount,region"; for i in $(seq 0 5999); do echo "ord-$i,$((i * 37 % 1000)),north-east"; done; } > "$work/orders.csv"
c1=$(long_turn LONGTASK-SMOKE "$work/orders.csv")
wait_state "$c1" "done" 120
c1_done=$(date +%s)
grep -qF "The long task finished on the worker." <<< "$(last_answer "$c1")" ||
	fail "the long task's turn is not the conversation's last answer: $(last_answer "$c1" | cut -c1-200)"
echo "long task: queued from a turn, ran on the worker as the next turn in $(($(date +%s) - lt_started)) s" | tee -a "$summary"
# The task's turn ran sandbox__run_code (web/e2e/mock-model/fixtures.json, LONGTASK-SMOKE-RUN): a file in the
# sandbox, and a value the code computed from it that only the sandbox's output can carry into the conversation.
# The /mcp call above made its own sandbox, so the long task's must be a new one; docker ps lists the newest first.
n_sbx=$(docker ps -aq --filter "label=$SBX_LABEL" | wc -l)
[ "$n_sbx" -gt "$mcp_sbx" ] || fail "no sandbox container was made for the long task, so it did not run code in a sandbox"
sbx=$(docker ps -aq --filter "label=$SBX_LABEL" | head -n 1)
docker exec "$sbx" sh -c 'cat "$(find / -path "*/shapes/circle.py" 2>/dev/null | head -n 1)"' > "$work/circle.py" 2>&1 || true
grep -q 'def area' "$work/circle.py" || fail "the sandbox has no shapes/circle.py from the long task: $(head -c 300 "$work/circle.py")"
curl -sf --max-time 20 -b "$jar" "$BASE/api/v2/conversations/$c1" > "$work/c1.json" || fail "could not read the long task's conversation"
grep -qF "12.566371" "$work/c1.json" || fail "the conversation does not carry the value the sandbox computed (12.566371)"
# The same code read the attached CSV with pandas. One task row, so this was the worker's turn, not a foreground one.
[ "$(sql "select count(*) from background_tasks where conversation_id = '$c1'")" = 1 ] ||
	fail "the attached-CSV conversation has no single long-task row, so its code did not run as a long task"
grep -qF "ROWS=6000 SUM=2997000" "$work/c1.json" ||
	fail "the long task's code did not read the whole attached CSV from attachments/ (want ROWS=6000 SUM=2997000)"
echo "long task: its code read the conversation's attached CSV whole from the sandbox's attachments/" | tee -a "$summary"
echo "long task: ran code in $n_sbx sandbox container(s) made through sockguard, wrote shapes/circle.py, and its output reached the conversation" | tee -a "$summary"
if [ "$part" = runsc ]; then
	routes=$(docker compose exec -T agent printenv AGENT_SANDBOX_SIGN_IN_ROUTES || true)
	grep -qw google <<< "$routes" || fail "the sandbox does not see the Google login, so the stack did not read as public to it: '$routes'"
	runtimes=$(docker ps -aq --filter "label=$SBX_LABEL" | xargs -r docker inspect -f '{{.HostConfig.Runtime}}' | sort | uniq -c | tr '\n' ' ')
	echo "runsc: a public stack (Google login) ran the long task's code; sandbox runtimes: $runtimes" | tee -a "$summary"
	[ -z "$(docker ps -aq --filter "label=$SBX_LABEL" | xargs -r docker inspect -f '{{.HostConfig.Runtime}}' | grep -vx runsc)" ] ||
		fail "a sandbox container ran without runsc: $runtimes"

	# Models from a server of your own, which have no harness row and so take the pipeline turn (web
	# textGeneration/index.ts). The one the models file marks as calling tools runs code in the sandbox, on a chat
	# turn and on a long task; the other is offered no code.
	echo "ALPHA_MODELS_FILE=/config/models.json" >> .env
	docker compose up -d --wait --wait-timeout 300 web worker > /dev/null
	# Its own account: a new one may hold two sandboxes at once, and the first long task's still counts.
	sign_up "$work/own.jar"
	code_turn() { # <model>: one turn that asks for code; prints the conversation.
		local c d
		c=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
			-d "{\"model\":\"$1\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
		[ -n "$c" ] || fail "no conversation on $1: $(curl -s --max-time 20 -b "$jar" "$BASE/api/models" | head -c 300)"
		d=$(jq -cn --arg id "$(newid)" --arg a "$(newid)" \
			'{inputs:"OWNMODEL-CODE: run some code", id:$id, is_retry:false, newMessageIds:{assistant:$a}}')
		curl -sN --max-time 200 -c "$jar" -b "$jar" -H "origin: $BASE" -F "data=$d" "$BASE/conversation/$c" > "$work/$1.turn"
		echo "$c"
	}
	co=$(code_turn house-marked)
	grep -qF "The code ran on a model from your own server." <<< "$(last_answer "$co")" ||
		fail "a marked model from your own server did not run code in a chat turn: $(last_answer "$co" | cut -c1-200)"
	curl -sf --max-time 20 -b "$jar" "$BASE/api/v2/conversations/$co" | grep -F 42001 > /dev/null ||
		fail "the marked model's conversation does not carry the value its code printed (42001)"
	cp=$(code_turn house-plain)
	grep -qF "No code tool was offered for this message." <<< "$(last_answer "$cp")" ||
		fail "a model the models file does not mark was offered code: $(last_answer "$cp" | cut -c1-200)"
	model=house-marked
	ct=$(long_turn OWNMODEL-TASK)
	wait_state "$ct" "done" 120
	grep -qF "The long task finished on a model from your own server." <<< "$(last_answer "$ct")" ||
		fail "a marked model's long task is not the conversation's last answer: $(last_answer "$ct" | cut -c1-200)"
	curl -sf --max-time 20 -b "$jar" "$BASE/api/v2/conversations/$ct" | grep -F 48001 > /dev/null ||
		fail "the marked model's long task does not carry the value its code printed (48001)"
	echo "own models: the marked one ran code in a chat turn and in a long task; the unmarked one was offered none" | tee -a "$summary"
fi
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | sed 's/^/memory after the long task: /' | tee -a "$summary"

if in_part worker; then
c2=$(long_turn LONGTASK-INTERRUPT)
wait_state "$c2" running 60
sleep 5
docker compose kill worker > /dev/null
killed=$(date +%s)
# A running task nobody touches for three minutes (STALE_AFTER_MS in web worker/longTask.ts) lost its worker; the
# worker's sweep marks it, at start and every minute. The killed worker can touch the row no more, so its three
# minutes are moved back here, as the cards below move their deadlines, and the new worker's first sweep finds it.
sql "update background_tasks set updated_at = now() - interval '181 seconds' where conversation_id = '$c2' and state = 'running'" > /dev/null
docker compose up -d worker > /dev/null
wait_state "$c2" interrupted 90
echo "long task: worker killed mid-turn, the task read interrupted after $(($(date +%s) - killed)) s" | tee -a "$summary"
code=$(curl -s -o "$work/tasks" -w '%{http_code}' --max-time 20 -b "$jar" "$BASE/conversation/$c2/background-tasks")
[ "$code" = 200 ] && [ "$(jq -r '.tasks | last | .state' "$work/tasks")" = interrupted ] ||
	fail "the conversation does not show the interrupted task ($code): $(head -c 300 "$work/tasks")"
tid=$(jq -r '.tasks | last | .id' "$work/tasks")
code=$(curl -s -o "$work/resume" -w '%{http_code}' --max-time 20 -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"taskId\":\"$tid\",\"action\":\"resume\"}" "$BASE/conversation/$c2/background-tasks")
[ "$code" = 200 ] || fail "Resume answered $code: $(head -c 300 "$work/resume")"
wait_state "$c2" "done" 240
grep -qF "The resumed long task finished on the worker." <<< "$(last_answer "$c2")" ||
	fail "the resumed task's turn is not the conversation's last answer: $(last_answer "$c2" | cut -c1-200)"
echo "long task: resumed after the interruption and ran to the end" | tee -a "$summary"
# A worker that is told to stop (a redeploy, the update timer) ends the task's turn cleanly and sends the task on;
# the worker that takes over picks up that turn with nobody clicking anything. Three times, each with the
# task's turn held by aimock (LONGTASK-RESTART-RUN) when the worker restarts.
for n in 1 2 3; do
	c3=$(long_turn LONGTASK-RESTART)
	wait_state "$c3" running 60
	sleep 5
	restarted=$(date +%s)
	docker compose restart worker > /dev/null
	echo "long task restart $n/3: worker restarted in $(($(date +%s) - restarted)) s" | tee -a "$summary"
	wait_state "$c3" "done" 180
	grep -qF "The long task finished on the worker that took over." <<< "$(last_answer "$c3")" ||
		fail "after restart $n, the task's turn is not the conversation's last answer: $(last_answer "$c3" | cut -c1-200)"
	[ "$(sql "select count(*) from background_tasks where conversation_id = '$c3'")" = 1 ] ||
		fail "after restart $n, the conversation has more than one task row"
	echo "long task restart $n/3: done $(($(date +%s) - restarted)) s after the restart, with no Resume" | tee -a "$summary"
done
# Cancel on a running task: its turn (held 30 s by the same fixture) stops well before aimock would answer, and
# the task stays canceled. Cancel waits for the task's own turn to be in flight, so it stops a turn rather than a
# task still waiting on the turn that started it.
c4=$(long_turn LONGTASK-RESTART)
wait_state "$c4" running 60
curl -sf --max-time 20 -b "$jar" "$BASE/conversation/$c4/background-tasks" > "$work/tasks4" || fail "could not list the task to cancel"
tid=$(jq -r '.tasks | last | .id' "$work/tasks4")
gen=""
for _ in $(seq 1 60); do
	gen=$(sql "select coalesce(generation_id, '') from background_tasks where id = '$tid'")
	[ -n "$gen" ] && [ "$(sql "select status from generations where id = '$gen'")" = in_flight ] && break
	sleep 1
done
[ -n "$gen" ] && [ "$(sql "select status from generations where id = '$gen'")" = in_flight ] ||
	fail "the task to cancel had no turn in flight within 60 s (generation '$gen')"
canceled=$(date +%s)
code=$(curl -s -o "$work/cancel" -w '%{http_code}' --max-time 20 -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"taskId\":\"$tid\",\"action\":\"cancel\"}" "$BASE/conversation/$c4/background-tasks")
[ "$code" = 200 ] || fail "Cancel answered $code: $(head -c 300 "$work/cancel")"
for _ in $(seq 1 20); do [ "$(sql "select status from generations where id = '$gen'")" != in_flight ] && break; sleep 1; done
[ "$(sql "select status from generations where id = '$gen'")" != in_flight ] || fail "the canceled task's turn was still running 20 s after Cancel"
[ "$(task_state "$c4")" = canceled ] || fail "the canceled task reads $(task_state "$c4")"
echo "long task: Cancel stopped its turn in $(($(date +%s) - canceled)) s and it stays canceled" | tee -a "$summary"
# A queued task no worker took within the sweep's window (QUEUED_EXPIRE_MS, an hour) fails as expired, and the
# conversation's notice shows it failed with that reason until the person dismisses it. The row is the canceled
# task's again under a new id, queued and untouched for two hours, with no job behind it: only the worker's
# minute sweep can move it.
stale=$(newid)
sql "insert into background_tasks (id, conversation_id, task, web_search_mode, state, updated_at, created_at)
	select '$stale', conversation_id, task, web_search_mode, 'queued', now() - interval '2 hours', now() - interval '2 hours'
	from background_tasks where id = '$tid'" > /dev/null || fail "could not write the stale queued task"
queued=$(date +%s)
for _ in $(seq 1 90); do [ "$(sql "select state from background_tasks where id = '$stale'")" = failed ] && break; sleep 1; done
curl -sf --max-time 20 -b "$jar" "$BASE/conversation/$c4/background-tasks" > "$work/tasks5" || fail "could not list the expired task"
jq -e --arg id "$stale" '.tasks[] | select(.id == $id) | .state == "failed" and .reason == "expired" and (.dismissed | not)' \
	"$work/tasks5" > /dev/null ||
	fail "the queued task two hours old is not shown failed as expired after 90 s: $(jq -c --arg id "$stale" '.tasks[] | select(.id == $id)' "$work/tasks5")"
echo "long task: a queued task no worker took for two hours showed failed (expired) after $(($(date +%s) - queued)) s" | tee -a "$summary"
code=$(curl -s -o "$work/dismiss" -w '%{http_code}' --max-time 20 -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"taskId\":\"$stale\",\"action\":\"dismiss\"}" "$BASE/conversation/$c4/background-tasks")
[ "$code" = 200 ] || fail "Dismiss answered $code: $(head -c 300 "$work/dismiss")"
curl -sf --max-time 20 -b "$jar" "$BASE/conversation/$c4/background-tasks" > "$work/tasks6" || fail "could not list the dismissed task"
jq -e --arg id "$stale" '.tasks[] | select(.id == $id) | .dismissed' "$work/tasks6" > /dev/null || fail "the expired task is not dismissed after Dismiss"
echo "long task: Dismiss hid the expired task's notice" | tee -a "$summary"
# The worker's other two reasons, each shown on the conversation's notice. An erroring task: its turn reaches the
# model and the model host answers 500 (LONGTASK-ERROR-RUN), so the turn ends in error and the task fails as error.
c6=$(long_turn LONGTASK-ERROR)
wait_state "$c6" failed 120
curl -sf --max-time 20 -b "$jar" "$BASE/conversation/$c6/background-tasks" > "$work/tasks7" || fail "could not list the erroring task"
jq -e '.tasks | last | .state == "failed" and .reason == "error" and (.dismissed | not)' "$work/tasks7" > /dev/null ||
	fail "the task whose model call failed is not shown failed as error: $(jq -c '.tasks | last' "$work/tasks7")"
echo "long task: a task whose model call failed showed failed (error)" | tee -a "$summary"
# A refused task: the account has used its day's chat turns (CHAT_TURNS_PER_DAY, 200, web/config/usageLimits.ts) by
# the time the worker sends the task's turn, so the conversation handler answers 429 and the task fails as refused.
# The cap fills after the turn that asks for the task passed its own check and before the card's yes queues it.
# The rows copy this account's newest counted turn and are deleted after, so the steps below still have turns.
fill_turn_cap() {
	sql "insert into message_events (id, user_id, ip_hash, type, expires_at, created_at, doc)
		select 'smoke-cap-' || n, user_id, ip_hash, type, now() + interval '1 day', now(), doc
		from (select * from message_events where type = 'chatTurn' order by created_at desc limit 1) e, generate_series(1, 200) n" > /dev/null ||
		fail "could not fill the account's daily turns"
}
before_accept=fill_turn_cap
c7=$(long_turn LONGTASK-REFUSED)
before_accept=""
wait_state "$c7" failed 120
sql "delete from message_events where id like 'smoke-cap-%'" > /dev/null
curl -sf --max-time 20 -b "$jar" "$BASE/conversation/$c7/background-tasks" > "$work/tasks8" || fail "could not list the refused task"
jq -e '.tasks | last | .state == "failed" and .reason == "refused" and (.dismissed | not)' "$work/tasks8" > /dev/null ||
	fail "the task the daily cap turned away is not shown failed as refused: $(jq -c '.tasks | last' "$work/tasks8")"
! grep -qF "The refused long task ran anyway." <<< "$(last_answer "$c7")" || fail "the refused task's turn reached the model"
echo "long task: a task sent after the account's daily turns ran out showed failed (refused)" | tee -a "$summary"
# The long-task token budget (web db/longTaskTokenAllowance.ts): the task's first round reports 9,000,010
# tokens through aimock's usage override (LONGTASK-BUDGET-RUN), past LONG_TASK_TOKENS_PER_DAY, so the next round
# is the closing one. Its request ends on the budget note, and only a request ending on that note gets the
# answer this checks for; a round that called tools again would get "kept calling tools" instead. The token
# rows are deleted after, so the steps that follow still have budget.
c8=$(long_turn LONGTASK-BUDGET)
wait_state "$c8" "done" 120
used=$(sql "select coalesce(sum((doc->>'tokens')::bigint), 0) from message_events where type = 'longTaskTokens'")
sql "delete from message_events where type = 'longTaskTokens'" > /dev/null
[ "$used" -ge 9000000 ] || fail "the task's first round counted $used tokens, not the 9,000,010 aimock reported"
a8=$(last_answer "$c8")
grep -qF "Today's budget for long tasks on this account is used up, so the task stopped" <<< "$a8" ||
	fail "the task past its token budget did not end on the budget's closing round (tokens counted: $used): $(cut -c1-300 <<< "$a8")"
echo "long task: a task past the daily token budget ($used tokens counted) stopped calling tools and its answer said the budget is used up" | tee -a "$summary"
# The dollar limit per task: the task's first round reports 6,000,010 tokens (LONGTASK-USD-RUN), under the day's token
# budget, which at the $0.10 per million set above costs $0.60, past LONG_TASK_USD_PER_TASK's $0.50. The next round
# is the closing one, and only a request ending on the spending-limit note gets the answer this checks for.
c9=$(long_turn LONGTASK-USD)
wait_state "$c9" "done" 120
used=$(sql "select coalesce(sum((doc->>'tokens')::bigint), 0) from message_events where type = 'longTaskTokens'")
sql "delete from message_events where type = 'longTaskTokens'" > /dev/null
[ "$used" -ge 6000000 ] || fail "the dollar-limit task's first round counted $used tokens, not the 6,000,010 aimock reported"
a9=$(last_answer "$c9")
# shellcheck disable=SC2016 # a literal dollar amount in the answer, not a shell expansion
grep -qF 'This task reached its spending limit of $0.50, so it stopped' <<< "$a9" ||
	fail "the task past its dollar limit did not end on the limit's closing round (tokens counted: $used): $(cut -c1-300 <<< "$a9")"
echo "long task: a task past its \$0.50 limit ($used tokens at \$0.10 per million) stopped calling tools and its answer named the limit" | tee -a "$summary"
fi
# Parked cards (web worker/longTask.ts): a long task whose own turn reaches a card gives up its worker slot until
# the card is answered or its deadline passes. A second account, so its sandbox allowance is its own, sets run_code to
# ask first; two tasks stop at their cards and park, and a third task (run_code allowed for it) runs to done on the
# worker's two slots (WORKER_LONG_TASK_CONCURRENCY) while both cards stay open.
if in_part cards; then
park_started=$(date +%s)
main_jar=$jar
jar="$work/park.jar"
code=$(curl -s -o "$work/signup2" -w '%{http_code}' --max-time 30 -c "$jar" -b "$jar" -H "origin: $BASE" \
	-H 'content-type: application/json' \
	-d "{\"email\":\"longtask-park-$(openssl rand -hex 4)@example.org\",\"password\":\"deploy-agent-password\",\"name\":\"\"}" \
	"$BASE/chat/api/auth/sign-up/email")
[ "$code" = 200 ] || fail "the second sign-up answered $code: $(head -c 300 "$work/signup2")"
run_code_policy() {
	code=$(curl -s -o "$work/policy" -w '%{http_code}' --max-time 20 -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
		-d "{\"mcpToolPolicies\":{\"sandbox__run_code\":\"$1\"}}" "$BASE/settings")
	[ "$code" = 200 ] || fail "saving run_code as $1 answered $code: $(head -c 300 "$work/policy")"
}
run_code_policy ask
p1=$(long_turn LONGTASK-ASK)
p2=$(long_turn LONGTASK-ASK)
wait_state "$p1" parked 120
wait_state "$p2" parked 120
run_code_policy allow
p3=$(long_turn LONGTASK-ASK)
wait_state "$p3" "done" 180
p3_done=$(date +%s)
run_code_policy ask
[ "$(task_state "$p1")/$(task_state "$p2")" = "parked/parked" ] ||
	fail "a parked task moved while the third ran: $(task_state "$p1")/$(task_state "$p2")"
# The step prints "asked-step-" + "ran", so the joined text is in the conversation only when the code ran, never
# from the call's own arguments, which the card and the step row carry.
grep -qF "asked-step-ran" <<< "$(curl -sf --max-time 20 -b "$jar" "$BASE/api/v2/conversations/$p3")" ||
	fail "the third task's step did not run: $(last_answer "$p3" | cut -c1-300)"
echo "long task: two tasks parked on their cards, and a third ran to done on the worker meanwhile" | tee -a "$summary"
# An unanswered card: its deadline passes (moved to now here; it is six hours), the minute sweep closes it, and the
# task's turn makes no call and says so.
sql "update background_tasks set confirm_deadline_at = now() - interval '1 second' where conversation_id = '$p2'" > /dev/null
wait_state "$p2" "done" 150
grep -qF "Nothing ran: the card was not answered in time." <<< "$(last_answer "$p2")" ||
	fail "the expired card's task did not say nothing ran: $(last_answer "$p2" | cut -c1-300)"
! grep -qF "asked-step-ran" <<< "$(curl -sf --max-time 20 -b "$jar" "$BASE/api/v2/conversations/$p2")" ||
	fail "the expired card's call ran"
echo "long task: a card left unanswered past its deadline refused its call, and the task said so" | tee -a "$summary"
# A card answered an hour later: the task's and the card's times move back 61 minutes, so every sweep that reads an
# age (stale running tasks, queued expiry, the card's cleanup) sees an hour-old card, and one sweep passes before the
# yes. The yes queues the task and its turn runs the call with the card's arguments. It waits out the third task's
# sandbox window first: a new account holds two live sandboxes (web/config/sandboxTiers.ts), and the earlier tasks may hold both.
sql "update background_tasks set updated_at = updated_at - interval '61 minutes' where conversation_id = '$p1'" > /dev/null
sql "update mcp_elicitations set created_at = created_at - interval '61 minutes', updated_at = updated_at - interval '61 minutes' where conversation_id = '$p1'" > /dev/null
idle_left=$((p3_done + 125 - $(date +%s)))
[ "$idle_left" -ge 65 ] || idle_left=65
sleep "$idle_left"
[ "$(task_state "$p1")" = parked ] || fail "the hour-old card's task is no longer parked: $(task_state "$p1")"
card=$(sql "select confirm_id from background_tasks where conversation_id = '$p1'")
code=$(curl -s -o "$work/late" -w '%{http_code}' --max-time 20 -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"elicitationId\":\"$card\",\"action\":\"accept\"}" "$BASE/conversation/$p1/elicitation")
[ "$code" = 200 ] || fail "answering the hour-old card answered $code: $(head -c 300 "$work/late")"
wait_state "$p1" "done" 180
grep -qF "asked-step-ran" <<< "$(curl -sf --max-time 20 -b "$jar" "$BASE/api/v2/conversations/$p1")" ||
	fail "the hour-old card's yes did not run its call: $(last_answer "$p1" | cut -c1-300)"
echo "long task: a card answered an hour after it opened ran its call with the card's arguments, task done; parked steps took $(($(date +%s) - park_started)) s" | tee -a "$summary"
jar=$main_jar
# A long task's sandbox command may run 120 s (web sandboxServer.ts asks for it on a worker turn), so a minute-long
# build finishes and its last line reaches the conversation. A call that names no timeout still stops at 7 s.
# A new account may hold two live sandboxes, and a sandbox stays live for 2 minutes after its last call
# (web/config/sandboxTiers.ts, the "new" tier and liveIdleMinutes). The slow task opens its own conversation, so it
# waits out the first long task's window, since other conversations may hold the second; otherwise the allowance
# can refuse its command before it runs.
idle_left=$((c1_done + 125 - $(date +%s)))
[ "$idle_left" -le 0 ] || sleep "$idle_left"
slow_started=$(date +%s)
c5=$(long_turn LONGTASK-SLOW)
wait_state "$c5" "done" 240
curl -sf --max-time 20 -b "$jar" "$BASE/api/v2/conversations/$c5" > "$work/c5.json" || fail "could not read the slow task's conversation"
grep -qF "build-finished-after-60s" "$work/c5.json" ||
	fail "the long task's 60 s command did not finish: its output is not in the conversation, whose last answer is: $(last_answer "$c5" | cut -c1-300)"
echo "long task: a 60 s sandbox command ran to the end, task done in $(($(date +%s) - slow_started)) s" | tee -a "$summary"
got=$(docker compose exec -T -e BEARER="$token" -e MCP_ACCOUNT=user agent python - http://127.0.0.1:8731 \
	"deploy-smoke-$(openssl rand -hex 4)" run_command '{"command": "sleep 10; echo too-late"}' < ../sandbox/scripts/mcp_call.py) || true
grep -qF "Stopped after 7 s" <<< "$got" || fail "a command with no timeout named was not stopped at 7 s: $(tr '\n' ' ' <<< "$got" | cut -c1-300)"
echo "sandbox: a command with no timeout named stops at 7 s" | tee -a "$summary"
fi

docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | grep -i worker | sed 's/^/worker memory after the long tasks: /' | tee -a "$summary" || true
if in_part browser; then
# A scheduled run (web mcp/scheduleKit.ts, worker/userSchedules.ts): a turn asks for a run every minute, the card's
# yes stores it, and the worker queues each firing as a long task in the conversation. It is set up here and checked
# after the browser specs, so its minutes of waiting overlap theirs.
sched_started=$(date +%s)
cs=$(turn_text="SCHEDULE-SMOKE: every minute, say that the scheduled run landed" long_turn SCHEDULE-SMOKE)
sid=$(sql "select id from user_schedules where conversation_id = '$cs' and stopped_at is null")
[ -n "$sid" ] || fail "the card's yes stored no schedule for $cs: $(last_answer "$cs" | cut -c1-200)"
[ "$(sql "select count(*) from pgboss.schedule where name = 'user-schedule' and key = '$sid'")" = 1 ] ||
	fail "schedule $sid is stored but pg-boss has no schedule for it, so it would never fire"
echo "scheduled run: a turn's schedule_run card was answered yes and stored $sid, every minute" | tee -a "$summary"
# Long tasks in a browser (web/e2e/selfhost-longtask.spec.ts). The first: the person allows it on the card,
# closes the tab while it runs, comes back through the rail from `/`, and the task's answer is there. The second
# parks at its own card on the worker: the reopened page shows the card and says the task waits on it, and a yes
# given after 90 s still finishes the task. The third: a file the model writes in the Docker sandbox in an ordinary
# chat turn shows on the answer and downloads with the bytes it wrote.
#
# The spine, as one path (web/e2e/selfhost-spine.spec.ts): attach a CSV, see the step that reads it, allow the
# long task that cleans and charts it, close the tab, and find the answer from `/` with the cleaned CSV as a
# download that passed the upload screen and the chart as a picture.
# The spine runs beside the long-task specs, since the parked-card spec spends most of its time waiting with
# its slot given up. Each spec signs up its own account, so at most two tasks hold the worker's two slots.
(cd ../web && SELFHOST_DIR=../deploy SELFHOST_COMPOSE_PROFILE='' SELFHOST_BASE_URL="$BASE" \
	pnpm exec playwright test --config=e2e/selfhost-spine.config.ts) > "$work/spine.log" 2>&1 &
spine_pid=$!
(cd ../web && SELFHOST_DIR=../deploy SELFHOST_COMPOSE_PROFILE='' SELFHOST_BASE_URL="$BASE" \
	pnpm exec playwright test --config=e2e/selfhost-longtask.config.ts) || longtask_failed=1
spine_status=0
wait "$spine_pid" || spine_status=$?
echo "--- the spine spec" && cat "$work/spine.log"
[ -z "${longtask_failed:-}" ] ||
	fail "in a browser, a long task reopened after the tab closed did not show its answer, or its parked card, or a file the model wrote did not download"
echo "long task in a browser: finished with the tab closed and showed its answer on reopening; a task parked at its own card showed the card on reopening and finished on a yes after 90 s; a file written in the Docker sandbox downloaded with the bytes the model wrote" | tee -a "$summary"
[ "$spine_status" = 0 ] ||
	fail "the spine broke: an attached CSV, its step, the long task with the tab closed, or the reopened answer's cleaned CSV and chart"
echo "spine: an attached CSV was read in a visible step, a long task cleaned and charted it with the tab closed, and the reopened answer had the cleaned CSV as a download and the chart as a picture" | tee -a "$summary"
# The scheduled run set up before the specs: at least one firing ran to done as the conversation's next turn.
runs_done() { sql "select count(*) from background_tasks where schedule_id = '$sid' and state = 'done'"; }
for _ in $(seq 1 150); do [ "$(runs_done)" -ge 1 ] && break; sleep 1; done
[ "$(runs_done)" -ge 1 ] ||
	fail "no run of schedule $sid finished $(($(date +%s) - sched_started)) s after it was set up (runs: $(sql "select string_agg(state, ',') from background_tasks where schedule_id = '$sid'"); skipped: $(sql "select coalesce(last_skip_reason, 'never') from user_schedules where id = '$sid'"))"
grep -qF "The scheduled run landed." <<< "$(last_answer "$cs")" ||
	fail "the scheduled run's answer is not the conversation's last answer: $(last_answer "$cs" | cut -c1-200)"
echo "scheduled run: $(runs_done) run(s) landed in the conversation, the first $(($(date +%s) - sched_started)) s or less after it was set up" | tee -a "$summary"
# Stop, as Settings → Scheduled runs sends it. After it no firing queues a run: one already sent finds the row
# stopped and is dropped (fireUserSchedule), so the count of runs taken now holds through the next full minute.
code=$(curl -s -o "$work/stop" -w '%{http_code}' --max-time 20 -b "$jar" -H "origin: $BASE" -H 'accept: application/json' \
	--data-urlencode "id=$sid" "$BASE/settings/scheduled-runs?/stop")
if [ "$code" != 200 ] || ! grep -qF '"type":"success"' "$work/stop"; then fail "Stop answered $code: $(head -c 300 "$work/stop")"; fi
[ -n "$(sql "select stopped_at from user_schedules where id = '$sid'")" ] || fail "Stop answered but schedule $sid has no stopped time"
[ "$(sql "select count(*) from pgboss.schedule where name = 'user-schedule' and key = '$sid'")" = 0 ] ||
	fail "schedule $sid is stopped but pg-boss still holds it"
runs_at_stop=$(sql "select count(*) from background_tasks where schedule_id = '$sid'")
sleep 75
runs_after=$(sql "select count(*) from background_tasks where schedule_id = '$sid'")
[ "$runs_after" = "$runs_at_stop" ] || fail "schedule $sid queued $((runs_after - runs_at_stop)) run(s) in the 75 s after Stop"
echo "scheduled run: Stop removed it, and no run came in the 75 s after ($runs_at_stop run(s) in all)" | tee -a "$summary"
fi
echo "DEPLOY SANDBOX PASS ($part)"
