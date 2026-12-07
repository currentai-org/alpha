#!/usr/bin/env bash
# A deploy/ host on an older release moved to this build by that release's own deploy/update.sh, run
# unmodified, the way the hourly timer runs it (.github/workflows/deploy-update.yml). Each mode is one step:
#
#   deploy-update-walk.sh plan       # prints the release under test and the starting releases, for the matrix
#   deploy-update-walk.sh prepare    # builds this commit as the release under test, serves it, tags it
#   deploy-update-walk.sh install    # the starting release, installed as its deploy/README.md says
#   deploy-update-walk.sh seed       # a guest's and an account's conversation on it
#   deploy-update-walk.sh update     # its deploy/update.sh, which must report serving the new release
#   deploy-update-walk.sh check      # every migration applied, both conversations unchanged, a first answer
#
# The release under test is this commit. On a release pull request it is the version
# .release-please-manifest.json names, whose tag does not exist yet; on any other change, where that version
# is already tagged, it is the next one (0.3.0-preview.16 -> 0.3.0-preview.17), so update.sh has something
# newer to move to. Its image is built here and served from the job's registry (localhost:5000), and its tag
# exists only in a repository on the runner that the host's checkout was cloned from, so update.sh reads
# its tags and fetches its files exactly as on a real host. Nothing is pushed or signed anywhere else.
#
# update.sh verifies the new tag's image with cosign against this repository's image workflow and then
# pulls ghcr.io/currentai-org/alpha@<digest>. An image built in a pull request has neither, so the
# starting release's update.sh runs with .github/deploy-update-docker-shim.sh first on PATH as `docker`: it
# answers that one cosign call with the local image's digest and points compose at the local registry
# while .env names that digest. Every other docker call, the pull of every other image included, is the
# real one. The signature check itself is the one step not exercised here.
#
# Env: UPDATE_FROM (vX.Y.Z tag), UPDATE_STACK (default or agent), RUNNER_TEMP, GITHUB_ENV, GITHUB_PATH,
# GITHUB_WORKSPACE. Linux only. Needs git, docker compose, curl, jq and openssl.
set -euo pipefail

mode=${1:?usage: deploy-update-walk.sh plan|prepare|install|seed|update|check}
repo_root=$(cd "$(dirname "$0")/.." && pwd)
# The first release that ships deploy/update.sh; an older host copies it in by hand (deploy/README.md).
OLDEST_WITH_UPDATE=v0.3.0-preview.12
LOCAL_REPO=localhost:5000/alpha
work=${RUNNER_TEMP:?}/update-walk
origin="$work/origin.git"
host="$work/host"
state="$work/state"
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
BASE="http://localhost:${PORT:-3000}"
EXPECT="comes from the mock model"
mkdir -p "$work" "$state"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() {
	echo "::error title=update.sh walk::$*" >&2
	exit 1
}
# update.sh's own order: sort -V with "-" as "~", so a pre-release sorts before its release.
newest_first() { tr - '~' | sort -rV | tr '~' -; }
release_tags() { git -C "$repo_root" tag -l 'v*' | sed -n 's/^v//p' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$' || true; }
candidate() {
	local version
	version=$(jq -r '."."' "$repo_root/.release-please-manifest.json")
	if ! git -C "$repo_root" rev-parse -q --verify "refs/tags/v$version" > /dev/null; then
		echo "$version"
	elif [[ "$version" =~ ^(.*[^0-9])([0-9]+)$ ]] && [[ "$version" == *-* ]]; then
		echo "${BASH_REMATCH[1]}$((BASH_REMATCH[2] + 1))"
	else
		IFS=. read -r a b c <<< "$version"
		echo "$a.$b.$((c + 1))"
	fi
}
serving() { curl -fsS --max-time 10 "$BASE/chat/api/version" 2> /dev/null | jq -r '.version // empty' 2> /dev/null || true; }

case "$mode" in
plan)
	# KEY=value lines for $GITHUB_OUTPUT: the release under test, whether it is a release being cut, the
	# release a host is most likely on (the newest tag before it) and the oldest that ships update.sh.
	cand=$(candidate)
	version=$(jq -r '."."' "$repo_root/.release-please-manifest.json")
	previous=$(release_tags | grep -vx "$cand" | newest_first | sed -n 1p)
	[ -n "$previous" ] || fail "no release tag before $cand"
	echo "candidate=$cand"
	echo "release=$([ "$cand" = "$version" ] && echo true || echo false)"
	echo "previous=v$previous"
	echo "oldest=$OLDEST_WITH_UPDATE"
	;;

prepare)
	cand=$(candidate)
	# web reports web/package.json's version, so the build carries the candidate's.
	jq --arg v "$cand" '.version = $v' "$repo_root/web/package.json" > "$tmp/package.json"
	cp "$repo_root/web/package.json" "$tmp/package.json.orig"
	cp "$tmp/package.json" "$repo_root/web/package.json"
	docker build --build-arg APP_SURFACE=chat -f "$repo_root/web/Dockerfile" -t "$LOCAL_REPO:update-walk" "$repo_root"
	cp "$tmp/package.json.orig" "$repo_root/web/package.json"
	docker push "$LOCAL_REPO:update-walk" | tee "$tmp/push.log"
	digest=$(grep -oE 'digest: sha256:[0-9a-f]{64}' "$tmp/push.log" | sed -n '1s/^digest: //p')
	[[ "$digest" == sha256:* ]] || fail "docker push printed no digest"

	# The repository the host's checkout comes from: every release tag, and this commit as v<candidate>.
	git init -q --bare "$origin"
	git -C "$repo_root" push -q "$origin" 'refs/tags/v*:refs/tags/v*'
	git -C "$repo_root" push -q "$origin" "HEAD:refs/tags/v$cand" "HEAD:refs/heads/main"

	mkdir -p "$work/shim"
	cp "$repo_root/.github/deploy-update-docker-shim.sh" "$work/shim/docker"
	chmod +x "$work/shim/docker"
	{
		echo "UPDATE_CANDIDATE=$cand"
		echo "UPDATE_DIGEST=$digest"
		echo "UPDATE_LOCAL_REPO=$LOCAL_REPO"
		echo "UPDATE_REAL_DOCKER=$(command -v docker)"
		echo "UPDATE_HOST=$host/deploy"
	} >> "$GITHUB_ENV"
	echo "$work/shim" >> "$GITHUB_PATH"
	echo "release under test: this commit as $cand, $LOCAL_REPO@$digest" | tee -a "$summary"
	;;

install)
	from=${UPDATE_FROM:?}
	stack=${UPDATE_STACK:?}
	git clone -q "file://$origin" "$host"
	git -C "$host" -c advice.detachedHead=false checkout -q "$from"
	cd "$host/deploy"
	# deploy/README.md at that release: ./setup.sh, then docker compose up -d --wait. aimock stands in for
	# the provider (.github/deploy-aimock.compose.yaml), as in the deploy smokes.
	pick=safety=off
	[ "$stack" = agent ] && pick=agent=docker,safety=off
	ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_MODELS=mistral-large-2610 ALPHA_API_KEY=mock-model-no-key \
		ALPHA_UPLOADS=off ALPHA_PICK=$pick ./setup.sh < /dev/null > "$work/setup.log" 2>&1 ||
		{ cat "$work/setup.log" >&2; fail "setup.sh at $from failed"; }
	if [ "$stack" = agent ]; then
		# Older releases name the code sandbox's profile agent; newer ones name it sandbox.
		grep -Eq '^COMPOSE_PROFILES=.*\b(agent|sandbox)\b' .env || fail "setup.sh at $from did not add the code sandbox's profile"
	fi
	sed -i -e 's|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://aimock:4010/v1|' .env
	# update.sh takes pre-releases only on the preview channel (deploy/README.md, "Upgrade by itself").
	echo "ALPHA_UPDATE_CHANNEL=preview" >> .env
	grep -E '^(COMPOSE_PROFILES|ALPHA_UPDATE_CHANNEL|AGENT_MODEL)=' .env | sed "s/^/$from .env: /" | tee -a "$summary"
	# --build: the agent profile's image is built on the host from ../sandbox, never pulled.
	started=$(date +%s)
	docker compose up -d --build --wait --wait-timeout 1500
	SMOKE_CHAT_PATH="" ./smoke.sh
	[ "$(serving)" = "${from#v}" ] || fail "the installed stack reports $(serving), not ${from#v}"
	echo "$from installed ($stack) and answering in $(($(date +%s) - started)) s" | tee -a "$summary"
	;;

seed | check)
	cd "${UPDATE_HOST:?}"
	profiles=()
	# shellcheck source=.github/selfhost-walk-lib.sh
	. "$repo_root/.github/selfhost-walk-lib.sh"
	healthy
	if [ "$mode" = seed ]; then
		seed_conversations "$state"
		exit 0
	fi
	# Every migration in this build's journal, each once.
	want=$(jq '.entries | length' "$repo_root/web/drizzle/meta/_journal.json")
	got=$(sql "select count(*) from drizzle.__drizzle_migrations")
	[ "$got" = "$want" ] || fail "$got migrations recorded, this build's journal has $want: the upgrade did not migrate"
	dupes=$(sql "select count(*) from (select created_at from drizzle.__drizzle_migrations group by created_at having count(*) > 1) d")
	[ "$dupes" = 0 ] || fail "$dupes migrations are recorded more than once"
	echo "ok   all $want migrations applied once"
	check_conversations "$state"
	if [ "${UPDATE_STACK:-}" = agent ]; then
		for _ in $(seq 1 60); do
			health=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q agent)" 2> /dev/null || true)
			[ "$health" = healthy ] && break
			sleep 5
		done
		[ "$health" = healthy ] || fail "the agent service is $health after the update"
		echo "ok   the agent service is healthy after the update"
		# One piece of code through the upgraded sandbox service's /mcp, as deploy-agent-smoke.sh runs it on a
		# fresh stack: with the token agent-init left in the agent-token volume, inside the service's container.
		token=$(docker compose run --rm --no-deps -T --entrypoint cat agent-init /agent-token/token)
		[ -n "$token" ] || fail "no token in the agent-token volume after the update"
		got=$(docker compose exec -T -e BEARER="$token" -e MCP_ACCOUNT=user agent python - http://127.0.0.1:8731 \
			"update-walk-$(openssl rand -hex 4)" run_code '{"code": "print(sum(range(4)))"}' < ../sandbox/scripts/mcp_call.py) ||
			fail "run_code through /mcp failed after the update: $got"
		grep -q 6 <<< "$got" || fail "run_code answered without the expected 6 after the update: $got"
		echo "code ran in the sandbox after the update" | tee -a "$summary"
	fi
	SMOKE_CHAT_PATH="" SMOKE_EXPECT="$EXPECT" ./smoke.sh
	echo "data intact and a first answer after the update" | tee -a "$summary"
	;;

update)
	cd "${UPDATE_HOST:?}"
	from=$(serving)
	started=$(date +%s)
	# The starting release's own update.sh, as the timer runs it. Its exit code and its words both count.
	set +e
	./update.sh > "$work/update.log" 2>&1
	code=$?
	set -e
	cat "$work/update.log"
	took=$(($(date +%s) - started))
	[ "$code" = 0 ] || fail "update.sh exited $code moving $from to $UPDATE_CANDIDATE: $(tail -n 3 "$work/update.log" | tr '\n' ' ')"
	grep -qx "update: now serving $UPDATE_CANDIDATE.*" "$work/update.log" ||
		fail "update.sh exited 0 without reporting it serves $UPDATE_CANDIDATE: $(tail -n 3 "$work/update.log" | tr '\n' ' ')"
	if grep -q 'rolled back\|restoring' "$work/update.log"; then fail "update.sh rolled back"; fi
	[ ! -e .update-failed ] || fail "update.sh left .update-failed: $(cat .update-failed)"
	[ "$(serving)" = "$UPDATE_CANDIDATE" ] || fail "web reports $(serving), not $UPDATE_CANDIDATE"
	[ "$(git describe --tags --exact-match)" = "v$UPDATE_CANDIDATE" ] || fail "the checkout is not at v$UPDATE_CANDIDATE"
	echo "update.sh moved $from to $UPDATE_CANDIDATE in $took s, no rollback" | tee -a "$summary"
	if [ "${UPDATE_STACK:-}" = agent ] && grep -q '^COMPOSE_PROFILES=.*\bagent\b' .env; then
		# The starting release's update.sh can't know the agent profile became sandbox; the next timer
		# run, now this release's update.sh, renames it. Run it as the timer would.
		./update.sh > "$work/update-next.log" 2>&1 || fail "the next timer run of update.sh failed: $(tail -n 3 "$work/update-next.log" | tr '\n' ' ')"
		cat "$work/update-next.log"
		grep -q '^COMPOSE_PROFILES=.*\bsandbox\b' .env || fail "the next timer run did not rename the agent profile to sandbox"
		echo "the next timer run renamed the agent profile to sandbox" | tee -a "$summary"
	fi
	;;

*) fail "unknown mode $mode" ;;
esac
