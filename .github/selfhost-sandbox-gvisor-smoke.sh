#!/usr/bin/env bash
# The code sandbox's runtime on a self-host stack (sandbox/api/sandbox_docker.py, selfhost/compose.yaml's sandbox
# profile). Fails unless, in this order:
#   1. With AGENT_SANDBOX_RUNTIME=runsc on a host without gVisor, the sandbox service fails at start and says how
#      to install it.
#   2. On a stack open to the public (guest chat on, or a Google, GitHub or Hugging Face login) with the default
#      runtime, it fails at start and names gVisor and what made the stack public.
#   3. With gVisor installed (its signed apt repository, as selfhost/README.md says), the same public stack starts
#      with AGENT_SANDBOX_RUNTIME=runsc, the sandbox contract tests pass through the socket proxy under runsc, and a
#      sandbox container shows Runtime runsc in `docker inspect` and gVisor's kernel inside.
# deploy/ (setup.sh's stack) gets the guest-chat and Google legs of 2, and a public deploy/ stack must start under 3.
# Run from the repository root by the self-host CI workflow (job sandbox-gvisor). Linux with sudo -n and systemd.
set -euo pipefail

root=$(pwd)
export DOCKER_SOCK_GID=${DOCKER_SOCK_GID:-$(stat -c %g /var/run/docker.sock)}
export BETTER_AUTH_SECRET=${BETTER_AUTH_SECRET:-unused-by-this-check}
# deploy/'s web requires a model endpoint to render; the sandbox service never reads it.
export OPENAI_BASE_URL=${OPENAI_BASE_URL:-http://unused.invalid/v1}
setup() { "$@" || { echo "SANDBOX GVISOR SETUP FAIL: $*" >&2; exit 2; }; }
# Both stacks a self-hoster can run: selfhost/ and deploy/ (setup.sh). Each gets the same public-stack legs.
for dir in selfhost deploy; do
	[ ! -e "$root/$dir/.env" ] || { echo "SANDBOX GVISOR SETUP FAIL: $dir/.env exists; run this on a throwaway checkout"; exit 2; }
done
stack=
# Switches to a stack: takes the current one down, then works in the other's directory and compose project.
use_stack() {
	[ -z "$stack" ] || compose down -v >/dev/null 2>&1 || true
	stack=$1
	project=alpha-sandbox-gvisor-$stack
	cd "$root/$stack"
	# env_file names .env and compose renders only with it present; every value here comes from the environment.
	: > .env
}
compose() { docker compose -p "$project" --profile sandbox "$@"; }
cleanup() {
	docker ps -aq --filter label=org.aipotluck.sandbox=1 | xargs -r docker rm -f >/dev/null 2>&1 || true  # leakguard:allow: the label sandbox_docker.py puts on every sandbox
	for dir in selfhost deploy; do
		(cd "$root/$dir" && docker compose -p "alpha-sandbox-gvisor-$dir" --profile sandbox down -v >/dev/null 2>&1) || true
		rm -f "$root/$dir/.env"
	done
}
trap cleanup EXIT
fail=0

# Starts the sandbox service with the given env and waits for it to come up healthy or to fail at start. Prints
# "healthy" or the service's log.
start_agent() {
	compose down -v >/dev/null 2>&1 || true
	env "$@" docker compose -p "$project" --profile sandbox up -d agent >/dev/null 2>&1 || true
	for _ in $(seq 1 60); do
		state=$(docker inspect -f '{{.State.Health.Status}} {{.RestartCount}}' "$project-agent-1" 2>/dev/null || echo "none 0")
		case "$state" in
			healthy*)
				{
					echo "agent env: $(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$project-agent-1" \
						| grep -E '^(AGENT_SANDBOX_(BACKEND|RUNTIME|SIGN_IN_ROUTES)|AUTOMATIC_LOGIN|ALPHA_OPEN_SIGNUP)=' | tr '\n' ' ')"
					echo "agent log, last lines:"
					compose logs --no-color --tail 8 agent 2>&1
				} >&2
				echo healthy
				return ;;
			*" "[1-9]*) break ;;  # restarted at least once: it failed at start
		esac
		sleep 3
	done
	compose logs --no-color agent 2>&1
}

expect_refusal() {
	local name=$1 want=$2
	shift 2
	local out
	out=$(start_agent "$@")
	if [ "$out" = healthy ]; then
		echo "FAIL $name: the sandbox service started"
		fail=1
	elif grep -qF "$want" <<<"$out"; then
		echo "PASS $name: $(grep -oF "$want" <<<"$out" | head -n 1) ..."
		grep -m1 -oE 'RuntimeError: .*' <<<"$out" || true
	else
		echo "FAIL $name: it did not start, but not with the expected message ($want):"
		tail -n 20 <<<"$out"
		fail=1
	fi
}

use_stack deploy
setup compose build agent-init
use_stack selfhost
setup compose build agent-init

if command -v runsc >/dev/null 2>&1; then
	echo "FAIL setup: runsc is already installed on this runner, so leg 1 proves nothing"
	exit 2
fi
expect_refusal "runsc set but not installed" "no runtime named runsc" AGENT_SANDBOX_RUNTIME=runsc
expect_refusal "public stack on the default runtime" "AGENT_SANDBOX_RUNTIME=runsc" AUTOMATIC_LOGIN=false
# A social login makes the stack public just as guest chat does. A placeholder client id is enough: the
# sandbox reads only which logins are on (AGENT_SANDBOX_SIGN_IN_ROUTES), and no provider is called.
expect_refusal "Google sign-in on the default runtime" "anyone with a Google account can sign in" GOOGLE_CLIENT_ID=placeholder-google
expect_refusal "GitHub sign-in on the default runtime" "anyone with a GitHub account can sign in" GITHUB_CLIENT_ID=placeholder-github
expect_refusal "Hugging Face sign-in on the default runtime" "anyone with a Hugging Face account can sign in" OPENID_CLIENT_ID=placeholder-hf
use_stack deploy
expect_refusal "deploy/: guest chat on the default runtime" "guest chat is on" AUTOMATIC_LOGIN=false
expect_refusal "deploy/: Google sign-in on the default runtime" "anyone with a Google account can sign in" GOOGLE_CLIENT_ID=placeholder-google
use_stack selfhost

# gVisor, as selfhost/README.md installs it.
setup bash -c 'curl -fsSL https://gvisor.dev/archive.key | sudo -n gpg --dearmor --yes -o /usr/share/keyrings/gvisor-archive-keyring.gpg'
arch=$(dpkg --print-architecture)
echo "deb [arch=$arch signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
	| setup sudo -n tee /etc/apt/sources.list.d/gvisor.list >/dev/null
setup sudo -n apt-get update -qq
setup sudo -n apt-get install -y -qq runsc
setup sudo -n runsc install
setup sudo -n systemctl restart docker
echo "gvisor: $(runsc --version | head -n 1)"

out=$(start_agent AGENT_SANDBOX_RUNTIME=runsc AUTOMATIC_LOGIN=false)
if [ "$out" = healthy ]; then
	echo "PASS public stack under gVisor: the sandbox service started healthy"
	compose logs --no-color agent 2>&1 | grep -m1 -oE 'sandbox.runtime_checked[^}]*' || true
else
	echo "FAIL public stack under gVisor: the sandbox service did not start:"
	tail -n 30 <<<"$out"
	fail=1
fi
# The same with a social login as the only thing that makes it public; the contract tests below run on this stack.
out=$(start_agent AGENT_SANDBOX_RUNTIME=runsc GOOGLE_CLIENT_ID=placeholder-google)
if [ "$out" = healthy ]; then
	echo "PASS Google sign-in stack under gVisor: the sandbox service started healthy"
else
	echo "FAIL Google sign-in stack under gVisor: the sandbox service did not start:"
	tail -n 30 <<<"$out"
	fail=1
fi

# The backend itself under runsc, through the stack's own proxy: the contract tests, then one sandbox inspected.
ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$project-sockguard-1")
proxy="tcp://$ip:2375"
sandbox_tag=${SANDBOX_CONTRACT_IMAGE_TAG:-python:3.12-slim}
setup docker pull -q "$sandbox_tag" >/dev/null
image=$(docker inspect -f '{{index .RepoDigests 0}}' "$sandbox_tag")
venv=$(mktemp -d)
setup python3 -m venv "$venv"
setup "$venv/bin/pip" install -q pytest==9.2.0 docker==7.1.0
# Each run's wall time, under runc then under runsc, so the slowdown gVisor costs is measured on every change.
contract() {
	local runtime=$1 log=$venv/contract-${1:-runc}.log start code
	start=$(date +%s.%N)
	set +e
	DOCKER_HOST=$proxy SANDBOX_CONTRACT_BACKEND=docker SANDBOX_CONTRACT_IMAGE=$image SANDBOX_CONTRACT_RUNTIME=$runtime \
		"$venv/bin/python" -m pytest -p no:cacheprovider -rs "$root/sandbox/api/test_sandbox_backend_contract.py" \
		>"$log" 2>&1
	code=$?
	set -e
	wall=$(echo "$(date +%s.%N) - $start" | bc)
	if [ "$code" -ne 0 ] || grep -q 'skipped' "$log"; then
		echo "FAIL contract under ${runtime:-runc}: pytest exited $code or skipped a test:"
		tail -n 30 "$log"
		fail=1
	else
		echo "PASS contract under ${runtime:-runc}: $(grep -oE '[0-9]+ passed' "$log" | tail -n 1), none skipped"
	fi
}
contract ""
runc_wall=$wall
contract runsc
printf 'timing: contract tests %.1f s under runc, %.1f s under runsc (%.2fx)\n' "$runc_wall" "$wall" "$(echo "$wall / $runc_wall" | bc -l)"

set +e
inspected=$(cd "$root/sandbox/api" && DOCKER_HOST=$proxy IMAGE=$image "$venv/bin/python" - 2>&1 <<'EOF'
import os, subprocess
from sandbox_backend import Tier
from sandbox_docker import DockerBackend, DockerConfig
b = DockerBackend(DockerConfig(docker_host=os.environ["DOCKER_HOST"], image=os.environ["IMAGE"], runtime="runsc"))
h = b.connect("gvisor-smoke", "inspect", Tier.RUN_CODE)
try:
    runtime = subprocess.run(["docker", "inspect", "-f", "{{.HostConfig.Runtime}}", str(h.ref)],
                             capture_output=True, text=True).stdout.strip()
    # gVisor reports its own kernel version (4.4.0), not the host's.
    kernel = b.exec(h, ["uname", "-r"], 30).stdout.strip()
    print(f"runtime={runtime} kernel={kernel} host_kernel={os.uname().release}")
finally:
    b.destroy("gvisor-smoke", "inspect")
EOF
)
set -e
echo "sandbox container: $inspected"
if grep -q '^runtime=runsc ' <<<"$inspected"; then
	echo "PASS a sandbox container runs under runsc (docker inspect: HostConfig.Runtime=runsc)"
else
	echo "FAIL a sandbox container: expected HostConfig.Runtime runsc"
	fail=1
fi

# deploy/ under gVisor: a public stack starts once AGENT_SANDBOX_RUNTIME=runsc is in its .env.
use_stack deploy
out=$(start_agent AGENT_SANDBOX_RUNTIME=runsc AUTOMATIC_LOGIN=false)
if [ "$out" = healthy ]; then
	echo "PASS deploy/: public stack under gVisor: the sandbox service started healthy"
else
	echo "FAIL deploy/: public stack under gVisor: the sandbox service did not start:"
	tail -n 30 <<<"$out"
	fail=1
fi
if [ "$fail" -ne 0 ]; then
	echo "sockguard denials:"
	compose logs --no-color sockguard 2>/dev/null | grep -o '"reason":"[^"]*' | sort | uniq -c || true
	echo "SANDBOX GVISOR SMOKE FAIL"
	exit 1
fi
echo "SANDBOX GVISOR SMOKE PASS"
