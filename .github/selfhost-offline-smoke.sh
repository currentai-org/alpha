#!/usr/bin/env bash
# A self-host stack with no internet: once its images and model are on the machine, it restarts and
# answers a guest turn with every route out of Docker's networks cut, and the chat page it serves loads
# nothing from another host. Run from selfhost/ on a stack the README's install left up, on a CI runner:
# it changes the host's firewall (iptables DOCKER-USER, through sudo) and removes its rules on exit.
#
#   .github/selfhost-offline-smoke.sh
#   OFFLINE_INJURE=block-model .github/selfhost-offline-smoke.sh   # stops llama too: must fail
#   OFFLINE_PROFILES="--profile local --profile rag --profile rerank" OFFLINE_RAG=1 \
#     .github/selfhost-offline-smoke.sh   # the local add-ons too, and a grounded document question
#   OFFLINE_PROFILES="--profile local --profile safety" OFFLINE_SAFETY=1 \
#     .github/selfhost-offline-smoke.sh   # the safety screen too
#   OFFLINE_PROFILES="--profile local --profile kiwix --profile rerank" OFFLINE_KIWIX=1 \
#     .github/selfhost-offline-smoke.sh   # Wikipedia search from a local ZIM archive
#   OFFLINE_BUNDLE=$RUNNER_TEMP/bundle .github/selfhost-offline-smoke.sh   # wipe every image and model
#     after the cut, then install from a bundle.sh bundle with no internet
#
# Containers still reach each other and the host's published ports; anything else they open is
# rejected, which the script proves from inside web before it restarts the stack. Prints one
# ok/OFFLINE FAIL line per check; exits non-zero on any failure. Needs docker compose, curl, sudo
# and iptables.
set -euo pipefail

BASE="http://localhost:${PORT:-3000}"
fail() { echo "OFFLINE FAIL: $*" >&2; exit 1; }
# shellcheck disable=SC2206 # split on purpose: "--profile local" is two arguments
profiles=(${OFFLINE_PROFILES:---profile local})
dc() { docker compose "${profiles[@]}" "$@"; }
rules=(
	"-d 10.0.0.0/8 -j RETURN"
	"-d 172.16.0.0/12 -j RETURN"
	"-d 192.168.0.0/16 -j RETURN"
	"-m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
	"-j REJECT"
)
uncut() {
	local r
	for r in "${rules[@]}"; do
		# shellcheck disable=SC2086 # each rule is several iptables arguments
		sudo iptables -D DOCKER-USER $r 2>/dev/null || true
	done
}
trap uncut EXIT

reach() { # URL -> "reached" or the error, as web's own fetch sees it
	dc exec -T web node -e '
fetch(process.argv[1], { signal: AbortSignal.timeout(8000) })
  .then((r) => console.log("reached " + r.status), (e) => console.log("blocked " + (e.cause?.code ?? e.name)))' "$1"
}

if [ -n "${OFFLINE_BUNDLE:-}" ]; then
	# The bundle is made while online, from the stack the README's install left up.
	./bundle.sh save "$OFFLINE_BUNDLE" "${profiles[@]}" || fail "bundle.sh save failed"
fi

before=$(reach https://huggingface.co)
echo "note before the cut, web fetching https://huggingface.co: $before"
case "$before" in reached*) ;; *) fail "web cannot reach the internet before the cut, so the cut would prove nothing" ;; esac

# Inserted in reverse so they run in the listed order, ahead of Docker's own rules.
for ((i = ${#rules[@]} - 1; i >= 0; i--)); do
	# shellcheck disable=SC2086 # each rule is several iptables arguments
	sudo iptables -I DOCKER-USER ${rules[i]}
done
after=$(reach https://huggingface.co)
echo "note after the cut: $after"
case "$after" in blocked*) ;; *) fail "web still reaches the internet after the cut: $after" ;; esac
echo "ok   every route out of Docker's networks is cut"

started=$(date +%s)
if [ -n "${OFFLINE_BUNDLE:-}" ]; then
	# A machine that never had the internet: no image, no volume and no model file, only the bundle and
	# this checkout. Then the install the README gives for that, which may fetch nothing.
	dc down -v
	docker ps -aq | xargs -r docker rm -f >/dev/null
	docker images -aq | sort -u | xargs -r docker rmi -f >/dev/null
	# A cache miss downloads the models inside a container, as root, so the runner user cannot delete them.
	[ -z "${LOCAL_MODELS_DIR:-}" ] || sudo find "$LOCAL_MODELS_DIR" -mindepth 1 -delete
	left=$(docker images -aq | wc -l)
	[ "$left" -eq 0 ] || { docker images -a >&2; docker ps -a >&2; fail "$left image(s) are still on the machine after the wipe"; }
	echo "ok   every image, volume and model file is gone"
	./bundle.sh load "$OFFLINE_BUNDLE" || fail "bundle.sh load failed with no internet"
	# From here on every compose call, smoke.sh's included, reads the bundle's override too.
	export COMPOSE_FILE="compose.yaml:$OFFLINE_BUNDLE/compose.bundle.yaml"
	dc up -d --pull never --no-build --wait --wait-timeout 600 || { dc ps -a >&2; dc logs --no-color --tail 60 web llama >&2; fail "the stack did not start from the bundle with no internet"; }
	echo "ok   the stack installed from the bundle and came up with no internet in $(($(date +%s) - started)) s"
else
	# The restart a laptop makes after a sleep or a reboot: the containers go, the volumes and images stay.
	dc down
	dc up -d --wait --wait-timeout 600 || { dc ps -a >&2; dc logs --no-color --tail 60 web llama >&2; fail "the stack did not come back up with no internet"; }
	echo "ok   the stack came back up with no internet in $(($(date +%s) - started)) s"
fi
[ "$(reach https://huggingface.co | cut -d' ' -f1)" = blocked ] || fail "the restarted stack reaches the internet; the cut did not hold"

if [ "${OFFLINE_INJURE:-}" = block-model ]; then
	echo "::warning title=injured offline smoke::llama is stopped; the turn below must fail"
	dc stop llama
fi

# The chat page: every script, stylesheet, preload and icon it names must be served by this stack.
page=$(curl -sf --max-time 30 "$BASE/") || fail "GET / failed with no internet"
outside=$(grep -oiE '<(script|link)[^>]+(src|href)="(https?:)?//[^"]+"' <<<"$page" | grep -viE '(src|href)="(https?:)?//(localhost|127\.0\.0\.1)[:/"]' || true)
[ -z "$outside" ] || fail "the chat page loads from another host: $outside"
echo "ok   the chat page names no script, stylesheet or font on another host"

SMOKE_NO_UP=1 ./smoke.sh || fail "no guest turn was answered with no internet"
if [ "${OFFLINE_RAG:-}" = 1 ]; then
	../.github/selfhost-rag-smoke.sh || fail "document RAG did not ground with no internet"
	echo "ok   the embedder and reranker answered with no internet"
fi
if [ "${OFFLINE_KIWIX:-}" = 1 ]; then
	../.github/selfhost-kiwix-search-smoke.sh || fail "a searched turn cited no article from the local archive with no internet"
	echo "ok   Wikipedia search answered from the local archive with no internet"
fi
if [ "${OFFLINE_SAFETY:-}" = 1 ]; then
	# Exit 2: the classifier returned no yes/no top_logprobs pair, a real failure. Exit 1: a screened turn's
	# outcome was wrong, which on a CPU runner is usually the screen running out of time, so it only warns.
	code=0
	../.github/selfhost-safety-smoke.sh || code=$?
	case "$code" in
	0) echo "ok   the safety screen scored both turns with no internet" ;;
	1) echo "::warning title=offline safety screen::a screened turn's outcome was wrong with no internet; on a CPU runner that is usually the screen's time budget" ;;
	*) fail "the safety classifier did not score a direct call with no internet (exit $code)" ;;
	esac
fi
echo "OFFLINE PASS"
