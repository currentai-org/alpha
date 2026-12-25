#!/usr/bin/env bash
# A deploy/ host on an older release moved to this build by that release's own deploy/update.sh, run
# unmodified, the way the hourly timer runs it (.github/workflows/deploy-update.yml). The selfhost stack is
# a selfhost/ host on the published image (compose.release.yaml), moved by update.sh as selfhost/README.md
# says: a release from before selfhost/update.sh gets this build's copied in once. The members stack is the
# default one as the README leaves it, with guest chat off: its one account chats, nobody else. Up to
# 0.3.0-preview.37 such a stack hid its version from update.sh, so from those releases the walk requires
# update.sh to stop with nothing changed, upgrades by hand as deploy/README.md's "Upgrade" says, and then
# requires the new release's update.sh to find its own version. The unset stack is the default one whose
# .env never names AUTOMATIC_LOGIN: guests chat on a release from before 0.3.0-preview.31, and the update
# itself turns guest chat off. Each mode is one step:
#
#   deploy-update-walk.sh plan       # prints the release under test and the starting releases, for the matrix
#   deploy-update-walk.sh prepare    # builds this commit as the release under test, serves it, tags it
#   deploy-update-walk.sh install    # the starting release, installed as its deploy/README.md says
#   deploy-update-walk.sh seed       # a guest's and an account's conversation on it, and the account's file
#   deploy-update-walk.sh update     # its deploy/update.sh, which must report serving the new release
#   deploy-update-walk.sh check      # every migration applied, both conversations and the file unchanged, a new file, a first answer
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
# Env: UPDATE_FROM (vX.Y.Z tag), UPDATE_STACK (default, members, unset, agent or selfhost), RUNNER_TEMP, GITHUB_ENV, GITHUB_PATH,
# GITHUB_WORKSPACE. Linux only. Needs git, docker compose, curl, jq and openssl.
set -euo pipefail

mode=${1:?usage: deploy-update-walk.sh plan|prepare|install|seed|update|check}
repo_root=$(cd "$(dirname "$0")/.." && pwd)
# The first release that ships deploy/update.sh; an older host copies it in by hand (deploy/README.md).
OLDEST_WITH_UPDATE=v0.3.0-preview.12
# The last release whose guests chat unless AUTOMATIC_LOGIN says otherwise.
LAST_GUEST_DEFAULT=v0.3.0-preview.30
# The first release whose version route answers without a session while guest chat is off.
MEMBERS_SHOW_VERSION=0.3.0-preview.38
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
# The stack's directory in the host's checkout, and the guest smoke it runs from there.
stack_dir=deploy smoke=./smoke.sh
if [ "${UPDATE_STACK:-}" = selfhost ]; then stack_dir=selfhost smoke=../deploy/smoke.sh; fi
# The workflow turns guest chat on for its other stacks, and compose reads that ahead of .env.
case "${UPDATE_STACK:-}" in members | unset) unset AUTOMATIC_LOGIN ;; esac
# A release commit carries its own tag and the candidate's, and `git describe` names only one of them.
at_tag() { [ -n "$(git tag --points-at HEAD --list "$1")" ]; }
serving() { curl -fsS --max-time 10 "$BASE/chat/api/version" 2> /dev/null | jq -r '.version // empty' 2> /dev/null || true; }


# upload_file NAME: $state/NAME into the account's My files, as the page sends it.
upload_file() {
	local code
	code=$(curl -s -o "$tmp/upload" -w '%{http_code}' --max-time 60 -c "$state/user.jar" -b "$state/user.jar" -H "origin: $BASE" \
		-F "file=@$state/$1;type=text/markdown" -F folder=documents "$BASE/api/storage")
	case "$code" in 200 | 201) ;; *) fail "uploading $1 answered HTTP $code: $(head -c 300 "$tmp/upload")" ;; esac
}
# file_opens NAME: My files lists it, and it downloads with the bytes in $state/NAME.
file_opens() {
	local path code
	path=$(curl -sf --max-time 30 -b "$state/user.jar" -H "origin: $BASE" "$BASE/api/storage" |
		jq -r --arg n "/$1" '[.files[].path | select(endswith($n))][0] // empty') || fail "GET /api/storage failed"
	[ -n "$path" ] || fail "My files does not list $1"
	code=$(curl -s -o "$tmp/down" -w '%{http_code}' --max-time 30 -b "$state/user.jar" -H "origin: $BASE" -G \
		--data-urlencode "path=$path" "$BASE/api/storage/file")
	[ "$code" = 200 ] || fail "downloading $1 answered HTTP $code: $(head -c 300 "$tmp/down")"
	cmp -s "$state/$1" "$tmp/down" || fail "$1 downloads different bytes from the ones uploaded"
}
# The public keys recorded for people's files; "no table" on a release from before owner_public_keys.
recorded_keys() {
	[ "$(sql "select to_regclass('owner_public_keys') is not null")" = t ] || { echo "no table"; return; }
	sql "select count(*) from owner_public_keys where purpose = 'file'"
}

case "$mode" in
plan)
	# KEY=value lines for $GITHUB_OUTPUT: the release under test, whether it is a release being cut, the
	# release a host is most likely on (the newest tag before it), the oldest that ships update.sh and the
	# last whose guests chat by default.
	cand=$(candidate)
	version=$(jq -r '."."' "$repo_root/.release-please-manifest.json")
	# A tag whose image never published is one no host can be on: update.sh waits on its signed image and
	# stays where it is. So the walk starts from the newest tag with an image, as a host would.
	previous=
	for t in $(release_tags | grep -vx "$cand" | newest_first); do
		if docker manifest inspect "ghcr.io/currentai-org/alpha:$t" > /dev/null 2>&1; then
			previous=$t
			break
		fi
		echo "v$t has no published image, so no host is on it; skipping it" >&2
	done
	[ -n "$previous" ] || fail "no release tag with a published image before $cand"
	echo "candidate=$cand"
	echo "release=$([ "$cand" = "$version" ] && echo true || echo false)"
	echo "previous=v$previous"
	echo "oldest=$OLDEST_WITH_UPDATE"
	echo "guest_default=$LAST_GUEST_DEFAULT"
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

	# The repository the host's checkout comes from: every release tag, and this commit as v<candidate>, even when
	# that release was tagged on main after this run began.
	git init -q --bare "$origin"
	git -C "$repo_root" push -q "$origin" 'refs/tags/v*:refs/tags/v*'
	git -C "$repo_root" push -q "$origin" "+HEAD:refs/tags/v$cand" "HEAD:refs/heads/main"

	mkdir -p "$work/shim"
	cp "$repo_root/.github/deploy-update-docker-shim.sh" "$work/shim/docker"
	chmod +x "$work/shim/docker"
	# aimock answers in place of a provider on every stack; deploy/ adds the agent profile's CI overlay.
	ws=${GITHUB_WORKSPACE:?}
	aimock="$ws/.github/deploy-aimock.compose.yaml"
	if [ "${UPDATE_STACK:-}" = unset ]; then
		# The overlay names AUTOMATIC_LOGIN, which would hide each release's own default.
		sed '/^ *AUTOMATIC_LOGIN:/d' "$aimock" > "$work/aimock.compose.yaml"
		aimock="$work/aimock.compose.yaml"
	fi
	if [ "${UPDATE_STACK:-}" = selfhost ]; then
		compose_file="compose.yaml:compose.release.yaml:$aimock"
	else
		compose_file="compose.yaml:$aimock:$ws/.github/deploy-agent.compose.yaml"
	fi
	{
		echo "UPDATE_CANDIDATE=$cand"
		echo "UPDATE_DIGEST=$digest"
		echo "UPDATE_LOCAL_REPO=$LOCAL_REPO"
		echo "UPDATE_REAL_DOCKER=$(command -v docker)"
		echo "UPDATE_HOST=$host/$stack_dir"
		echo "COMPOSE_FILE=$compose_file"
	} >> "$GITHUB_ENV"
	echo "$work/shim" >> "$GITHUB_PATH"
	echo "release under test: this commit as $cand, $LOCAL_REPO@$digest" | tee -a "$summary"
	;;

install)
	from=${UPDATE_FROM:?}
	stack=${UPDATE_STACK:?}
	git clone -q "file://$origin" "$host"
	git -C "$host" -c advice.detachedHead=false checkout -q "$from"
	if [ "$stack" = selfhost ]; then
		cd "$host/selfhost"
		# selfhost/README.md at that release: .env from .env.example with a fresh secret, the published image
		# by compose.release.yaml (named in COMPOSE_FILE here, as update.sh needs), and a provider in place of
		# the local model; aimock is that provider.
		sed -e "s/^BETTER_AUTH_SECRET=.*/BETTER_AUTH_SECRET=$(openssl rand -hex 32)/" \
			-e 's|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://aimock:4010/v1|' \
			-e 's|^OPENAI_API_KEY=.*|OPENAI_API_KEY=mock-model-no-key|' \
			-e 's|^MODEL_ALLOWLIST=.*|MODEL_ALLOWLIST=mistral-large-2610|' .env.example > .env
		printf 'COMPOSE_FILE=compose.yaml:compose.release.yaml\nALPHA_UPDATE_CHANNEL=preview\n' >> .env
		started=$(date +%s)
		docker compose up -d --wait --wait-timeout 1500
		SMOKE_CHAT_PATH="" "$smoke"
		[ "$(serving)" = "${from#v}" ] || fail "the installed stack reports $(serving), not ${from#v}"
		echo "$from installed (selfhost, published image) and answering in $(($(date +%s) - started)) s" | tee -a "$summary"
		exit 0
	fi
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
		# Guests chat here, so the stack is public: its sandbox runs under gVisor (deploy/README.md, "Guest chat").
		# A release from before the public-stack check ignores the line.
		echo "AGENT_SANDBOX_RUNTIME=runsc" >> .env
	fi
	sed -i -e 's|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://aimock:4010/v1|' .env
	# update.sh takes pre-releases only on the preview channel (deploy/README.md, "Upgrade by itself").
	echo "ALPHA_UPDATE_CHANNEL=preview" >> .env
	# The CI overlay turns guest chat on, so this stack sets the shipped value back.
	if [ "$stack" = members ]; then echo "AUTOMATIC_LOGIN=true" >> .env; fi
	grep -E '^(COMPOSE_PROFILES|ALPHA_UPDATE_CHANNEL|AGENT_MODEL)=' .env | sed "s/^/$from .env: /" | tee -a "$summary"
	# --build: the agent profile's image is built on the host from ../sandbox, never pulled.
	started=$(date +%s)
	docker compose up -d --build --wait --wait-timeout 1500
	if [ "$stack" = members ]; then
		# The README's first check, which creates the one account. Its session stays in user.jar for the next steps.
		SMOKE_CHAT_PATH="" SMOKE_EMAIL=walk@example.org SMOKE_PASSWORD="walk-$(openssl rand -hex 16)" \
			SMOKE_JAR="$state/user.jar" ./smoke.sh
		code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$BASE/api/models")
		[ "$code" != 200 ] || fail "$from lists its models to a visitor with no session, so guest chat is on and this is not the members stack"
		installed=$(curl -fsS --max-time 10 -b "$state/user.jar" "$BASE/chat/api/version" | jq -r '.version // empty')
		[ "$installed" = "${from#v}" ] || fail "the installed stack reports $installed to its member, not ${from#v}"
		echo "$from installed (members only) and answering its member in $(($(date +%s) - started)) s" | tee -a "$summary"
		exit 0
	fi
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
	owners=(guest user)
	case "${UPDATE_STACK:-}" in members | unset) owners=(user) ;; esac
	if [ "$mode" = seed ]; then
		if [ "${UPDATE_STACK:-}" = members ]; then seed_account "$state"; else seed_conversations "$state"; fi
		# Releases from before keys/master.json do not seal files on their own, so they have none to carry over.
		if sudo test -f keys/master.json; then
			printf 'Uploaded to %s\n' "$UPDATE_FROM" > "$state/before-update.md"
			upload_file before-update.md
			file_opens before-update.md
			recorded_keys > "$state/recorded"
			echo "ok   the account's file is stored on $UPDATE_FROM; public keys recorded there: $(cat "$state/recorded")"
		fi
		exit 0
	fi
	# Every migration in this build's journal, each once.
	want=$(jq '.entries | length' "$repo_root/web/drizzle/meta/_journal.json")
	got=$(sql "select count(*) from drizzle.__drizzle_migrations")
	[ "$got" = "$want" ] || fail "$got migrations recorded, this build's journal has $want: the upgrade did not migrate"
	dupes=$(sql "select count(*) from (select created_at from drizzle.__drizzle_migrations group by created_at having count(*) > 1) d")
	[ "$dupes" = 0 ] || fail "$dupes migrations are recorded more than once"
	echo "ok   all $want migrations applied once"
	check_conversations "$state" "${owners[@]}"
	if [ -f "$state/before-update.md" ]; then
		file_opens before-update.md
		printf 'Uploaded after the update\n' > "$state/after-update.md"
		upload_file after-update.md
		file_opens after-update.md
		[ "$(recorded_keys)" = 1 ] || fail "after an upload, public keys recorded for files: $(recorded_keys), not the account's one"
		echo "the account's file from before the update opens, and a new one is stored and opens (public keys recorded: $(cat "$state/recorded") before, 1 after)" | tee -a "$summary"
	fi
	if [ "${UPDATE_STACK:-}" = agent ]; then
		for _ in $(seq 1 60); do
			health=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q agent)" 2> /dev/null || true)
			[ "$health" = healthy ] && break
			sleep 5
		done
		[ "$health" = healthy ] || fail "the agent service is $health after the update"
		echo "ok   the agent service is healthy after the update"
		# One piece of code through the upgraded sandbox service's /mcp, as deploy-agent-smoke.sh runs it on a
		# fresh stack: with a token signed by the key agent-init left in the agent-token volume, carrying an exp, inside
		# the service's container.
		token=$(docker compose run --rm --no-deps -T --entrypoint python agent-init -c \
			"import jwt, time; print(jwt.encode({'sub': 'alpha-web', 'exp': int(time.time()) + 300}, open('/agent-token/key').read().strip(), algorithm='HS256'))")
		[ -n "$token" ] || fail "no signing key in the agent-token volume after the update"
		got=$(docker compose exec -T -e BEARER="$token" -e MCP_ACCOUNT=user agent python - http://127.0.0.1:8731 \
			"update-walk-$(openssl rand -hex 4)" run_code '{"code": "print(sum(range(4)))"}' < ../sandbox/scripts/mcp_call.py) ||
			fail "run_code through /mcp failed after the update: $got"
		grep -q 6 <<< "$got" || fail "run_code answered without the expected 6 after the update: $got"
		echo "code ran in the sandbox after the update" | tee -a "$summary"
	fi
	if [ "${UPDATE_STACK:-}" = unset ]; then
		# Exactly the redirect to sign-in: an error or a timeout is not guest chat turned off.
		sent=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 10 "$BASE/api/models" || true)
		case "$sent" in
			"302 "*/login*) ;;
			"200 "*) fail "guests still chat after the update, so this leg did not cross the change of default" ;;
			*) fail "after the update a visitor with no session got '$sent', not a redirect to sign-in" ;;
		esac
		[ "$(sql "select count(*) from conversations where id = '$(cat "$state/guest.id")'")" = 1 ] ||
			fail "the guest's conversation is gone after the update"
		echo "the update turned guest chat off and kept the guest's conversation" | tee -a "$summary"
	fi
	case "${UPDATE_STACK:-}" in members | unset) export SMOKE_JAR="$state/user.jar" ;; esac
	SMOKE_CHAT_PATH="" SMOKE_EXPECT="$EXPECT" "$smoke"
	echo "data intact and a first answer after the update" | tee -a "$summary"
	;;

update)
	cd "${UPDATE_HOST:?}"
	from=$(serving)
	was=${UPDATE_FROM#v}
	if [ "${UPDATE_STACK:-}" = members ] &&
		[ "$(printf '%s\n' "$was" "$MEMBERS_SHOW_VERSION" | newest_first | sed -n 1p)" != "$was" ]; then
		code=0
		./update.sh > "$work/update.log" 2>&1 || code=$?
		cat "$work/update.log"
		if [ "$code" = 0 ] || ! grep -q 'nothing answers' "$work/update.log"; then
			fail "update.sh on a members-only $was exited $code without saying nothing answers, so deploy/README.md is wrong about it"
		fi
		at_tag "v$was" || fail "update.sh stopped, and left the checkout off v$was"
		# deploy/README.md, "Upgrade", steps 2 to 4. The image is named by digest, as "Verify the image" offers,
		# since this build's tag is not in the registry.
		started=$(date +%s)
		ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh
		git fetch -q --tags
		git -c advice.detachedHead=false checkout -q "v$UPDATE_CANDIDATE"
		sed -i '/^ALPHA_IMAGE=/d' .env
		echo "ALPHA_IMAGE=ghcr.io/currentai-org/alpha@$UPDATE_DIGEST" >> .env
		docker compose pull -q
		docker compose up -d
		for _ in $(seq 1 60); do
			[ "$(serving)" = "$UPDATE_CANDIDATE" ] && break
			sleep 10
		done
		[ "$(serving)" = "$UPDATE_CANDIDATE" ] || fail "after the upgrade by hand web reports '$(serving)' without a session, not $UPDATE_CANDIDATE"
		echo "a members-only $was upgraded to $UPDATE_CANDIDATE by hand in $(($(date +%s) - started)) s, as deploy/README.md says" | tee -a "$summary"
		./update.sh > "$work/update-next.log" 2>&1 || fail "update.sh failed after the upgrade by hand: $(tail -n 3 "$work/update-next.log" | tr '\n' ' ')"
		cat "$work/update-next.log"
		grep -qx "update: serving $UPDATE_CANDIDATE, the newest preview release" "$work/update-next.log" ||
			fail "update.sh did not find the members-only $UPDATE_CANDIDATE: $(tail -n 3 "$work/update-next.log" | tr '\n' ' ')"
		echo "update.sh finds the version of the members-only $UPDATE_CANDIDATE" | tee -a "$summary"
		exit 0
	fi
	# A release from before selfhost/update.sh: the operator copies it in once (selfhost/README.md,
	# "Upgrade"), untracked, and it keeps itself across checkouts as deploy's copy does.
	if [ "${UPDATE_STACK:-}" = selfhost ] && [ ! -e update.sh ]; then
		cp "$repo_root/deploy/update.sh" update.sh
		echo "$from has no selfhost/update.sh; copied this build's in, as the README says" | tee -a "$summary"
	fi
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
	at_tag "v$UPDATE_CANDIDATE" || fail "the checkout is not at v$UPDATE_CANDIDATE"
	echo "update.sh moved $from to $UPDATE_CANDIDATE in $took s, no rollback" | tee -a "$summary"
	if [ "${UPDATE_STACK:-}" = selfhost ]; then
		# The release's own selfhost/update.sh, a link to deploy/update.sh, now runs the next timer run.
		[ -L update.sh ] && [ "$(readlink update.sh)" = ../deploy/update.sh ] ||
			fail "selfhost/update.sh at $UPDATE_CANDIDATE is not the link to ../deploy/update.sh"
		./update.sh > "$work/update-next.log" 2>&1 || fail "the next run of selfhost/update.sh failed: $(tail -n 3 "$work/update-next.log" | tr '\n' ' ')"
		cat "$work/update-next.log"
		grep -qx "update: serving $UPDATE_CANDIDATE, the newest preview release" "$work/update-next.log" ||
			fail "the next run of selfhost/update.sh did not report $UPDATE_CANDIDATE as the newest: $(tail -n 3 "$work/update-next.log" | tr '\n' ' ')"
		echo "the release's own selfhost/update.sh finds nothing newer" | tee -a "$summary"
	fi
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
