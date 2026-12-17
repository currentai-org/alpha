#!/usr/bin/env bash
# Moves this stack to the newest signed release, the README's "Upgrade" steps run unattended, and puts the
# old release back if the new one does not come up. Nothing outside this machine is given access to it:
# the host pulls, so no deploy key or cloud credential lives anywhere else.
#
#   ./update.sh                  # once: update if a newer signed release exists, else say so and stop
#   sudo ./update.sh --install-timer  # an hourly systemd timer, run as whoever owns this checkout
#   ./update.sh --check          # only say what it would do
#
# selfhost/update.sh is a link to this file, so the same script moves either stack: it works on the
# compose file and .env in the directory it is run from. It moves only a stack that runs the published
# image (deploy/, or selfhost/ with compose.release.yaml in COMPOSE_FILE); a stack built from this
# checkout has no signed image to move to, and it says so and stops.
#
# Each run:
#   1. reads the newest vX.Y.Z tag in the repository this checkout came from. ALPHA_UPDATE_CHANNEL=preview
#      in .env (or the environment) takes pre-releases too; the default, stable, takes X.Y.Z only. It only
#      ever moves forward.
#   2. verifies that tag's image with cosign, as "Verify the image" in README.md does, and pins the digest
#      cosign printed. No signature from this repository's image workflow, made from the commit the tag
#      names, no update: a tag whose image is still building is tried again on the next run.
#   3. checks out that commit's files (compose.yaml can change between releases), sets ALPHA_IMAGE to the
#      verified digest and pulls, while the old release still serves.
#   4. stops everything but the database and backs up with ../selfhost/backup.sh into backups/. Nothing
#      that writes runs from here until the new release answers, so a rollback to this backup loses
#      nothing. With DATABASE_URL on a Postgres outside this stack the backup cannot hold the database,
#      so it does not update at all.
#   5. starts the new release and waits for web's /chat/api/version to report it; other services still
#      starting do not count against it. If it does not within ALPHA_UPDATE_WAIT seconds (default 600),
#      the new release may already have migrated the database, which the old release is not built for,
#      so the old release's files and image come back on the step 4 backup: the database volume is
#      emptied and restored, the rest restored in place, model caches left alone. The failed release is
#      named in .update-failed and skipped until a newer one is tagged; delete the file to try it again.
#      If even the rollback does not come up, the stack is stopped with the backup intact and the
#      commands to restore it printed. A good update keeps the newest ALPHA_UPDATE_KEEP_BACKUPS (3).
#   6. after a good update, removes the Alpha images (ghcr.io/currentai-org/alpha) older than the one it
#      now runs and the one before it, which stays so going back a release needs no download. No other
#      image is touched, and none a container uses. On a host that built the agent image, build cache
#      unused for ALPHA_UPDATE_BUILD_CACHE_HOURS (72; 0 keeps it) goes too.
#
# Before step 3 it needs ALPHA_UPDATE_MIN_FREE_GB (3) free where docker keeps images and in this
# checkout. Short of that it removes the old Alpha images first, and if that is not enough it stops,
# with the old release serving and the checkout as it was.
#
# Each step is written to .update-state before it begins, so a run killed partway is finished or undone
# by the next one. It refuses a checkout whose tracked files have local changes.
#
# Before step 3, and with --check, it prints what each release from here to the new one asks of an operator:
# the paragraph under that version's heading in the new tag's CHANGELOG.md and its "BREAKING CHANGES" list,
# where a release names a configuration change. It updates all the same, so a timer run leaves them in the
# journal (journalctl -u alpha-update); the full notes are each release's page on GitHub.
#
# Needs git, curl, jq and docker compose on the host; cosign runs from its own image, pinned below.
set -euo pipefail
# A run checks out another release, which replaces this file: the braces make bash read all of it first.
{
cd "$(dirname "$0")"
here=$(pwd)

mode=update
case "${1:-}" in
"") ;;
--check) mode=check ;;
--install-timer) mode=timer ;;
*)
	echo "usage: update.sh [--check | --install-timer]" >&2
	exit 2
	;;
esac

log() { echo "update: $*"; }
# ALERT_URL in .env (or the environment): every failure below, a rollback included, is POSTed to it as one
# line of text, so an hourly timer run that went wrong reaches the operator. An ntfy topic, a Healthchecks
# /fail URL or any webhook that takes a plain-text POST will do (README.md, "Alerts").
alert() {
	local url=${ALERT_URL:-$(sed -n 's/^[[:space:]]*ALERT_URL=//p' .env 2> /dev/null | tail -n 1 | sed -E "s/^[\"']//; s/[\"']$//")}
	[ -n "$url" ] || return 0
	curl -fsS --max-time 10 --retry 2 -H 'Content-Type: text/plain' --data-binary "Alpha update.sh on ${HOSTNAME:-$(uname -n)}: $1" "$url" > /dev/null 2>&1 ||
		echo "update: could not post this failure to ALERT_URL" >&2
}
fail() {
	echo "update: $*" >&2
	alert "$*"
	exit 1
}

if [ "$mode" = timer ]; then
	[ "$(id -u)" = 0 ] || fail "--install-timer writes to /etc/systemd/system: run it with sudo"
	[ -s .env ] || fail "no .env here ($here): run setup.sh first"
	# The service runs as whoever owns this checkout, so git trusts the repository and the backups it
	# writes belong to that user. That user has to be able to run docker.
	owner=$(stat -c %U .env)
	if [ "$owner" != root ] && ! id -nG "$owner" | tr ' ' '\n' | grep -qx docker; then
		fail "$owner owns $here but is not in the docker group, so the timer could not run docker as $owner"
	fi
	cat > /etc/systemd/system/alpha-update.service <<UNIT
[Unit]
Description=Move Alpha to the newest signed release ($here/update.sh)
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=$owner
ExecStart=$here/update.sh
UNIT
	cat > /etc/systemd/system/alpha-update.timer <<'UNIT'
[Unit]
Description=Check for a new Alpha release every hour

[Timer]
OnCalendar=hourly
RandomizedDelaySec=10m
Persistent=true

[Install]
WantedBy=timers.target
UNIT
	systemctl daemon-reload
	systemctl enable --now alpha-update.timer
	log "timer installed, running as $owner: systemctl list-timers alpha-update.timer, journalctl -u alpha-update"
	exit 0
fi

for tool in git curl jq docker; do command -v "$tool" > /dev/null || fail "needs $tool"; done
[ -s .env ] || fail "no .env here ($here): run setup.sh first"
git rev-parse --git-dir > /dev/null 2>&1 || fail "$here is not in a git checkout this user can read, so the release's own files cannot be checked out"

# The stack as compose reads it here, profiles and COMPOSE_FILE included. Empty when compose cannot render
# it, and then the checks that read it pass.
stack_config() { docker compose config --format json 2> /dev/null || true; }
# web built from this checkout (selfhost/compose.yaml alone) would never run the image this verifies.
if jq -e '.services.web.build' <<< "$(stack_config)" > /dev/null 2>&1; then
	fail "web here is built from this checkout, so there is no signed image to move it to: add COMPOSE_FILE=compose.yaml:compose.release.yaml to .env (README.md, \"Upgrade\"), or upgrade by hand"
fi

# One run at a time: an hourly timer and a run by hand must not overlap, and a nightly backup.sh --scheduled
# holds the same lock while it stops and starts services, so an update waits for it to finish.
exec 9> .update.lock
if ! flock -n 9; then
	log "waiting for the update.sh or scheduled backup.sh that holds .update.lock"
	flock -w 3600 9 || fail "another update.sh or a scheduled backup.sh held .update.lock for an hour"
fi

# The compose profile `agent` became `sandbox`. The update that brings that change is run by the
# previous release's update.sh, which leaves .env naming a profile no service has any more, so the
# sandbox stays down until a run of this script renames it, which happens on the next timer run.
# Each compose listing is read whole before grep: under pipefail, `grep -q` exiting on its match can SIGPIPE
# compose and fail the pipeline.
if grep -Eq '^[[:space:]]*COMPOSE_PROFILES=.*\bagent\b' .env && grep -qx sandbox <<< "$(docker compose config --profiles 2> /dev/null || true)"; then
	sed -i -E '/^[[:space:]]*COMPOSE_PROFILES=/ s/\bagent\b/sandbox/g' .env
	log "COMPOSE_PROFILES: the agent profile is now called sandbox; starting it"
	docker compose rm -fs gateway > /dev/null 2>&1 || true
	docker compose up -d --remove-orphans || true
fi

# The self-host safety screen became Qwen3Guard paired with Shieldstral. A stack that setup.sh gave
# Shieldstral alone (GUARD_SHADOW_URL=http://shieldstral:8080, no QWEN3GUARD_URL or SAFETY_SCREEN of its
# own) gets the pairing once its compose has the qwen3guard profile, by the same next-run rule as above.
# Qwen3Guard starts and must be healthy before .env names its profile and address, so no turn is screened
# against a classifier still loading. If the host has under 2 GB to spare or it does not come up, .env
# records SAFETY_SCREEN=shieldstral, so web keeps Shieldstral alone and no later run tries again; the log
# says how to switch by hand.
if grep -qx 'GUARD_SHADOW_URL=http://shieldstral:8080' .env && ! grep -Eq '^[[:space:]]*(QWEN3GUARD_URL|SAFETY_SCREEN)=' .env &&
	grep -Eq '^[[:space:]]*COMPOSE_PROFILES=.*\bsafety\b' .env && grep -qx qwen3guard <<< "$(docker compose config --profiles 2> /dev/null || true)"; then
	switch="remove SAFETY_SCREEN=shieldstral from .env, add qwen3guard to COMPOSE_PROFILES and QWEN3GUARD_URL=http://qwen3guard:8080, then docker compose up -d"
	free_mb=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo 2> /dev/null || echo 0)
	if [ "${free_mb:-0}" -ge 2048 ] && docker compose --profile qwen3guard up -d --no-deps --wait --wait-timeout 900 qwen3guard > /dev/null 2>&1; then
		sed -i -E '/^[[:space:]]*COMPOSE_PROFILES=/ s/$/,qwen3guard/' .env
		echo "QWEN3GUARD_URL=http://qwen3guard:8080" >> .env
		# Under 8 GB, two Shieldstral slots leave room for both classifiers (setup.sh writes the same).
		if [ "$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)" -lt 8192 ] && ! grep -q '^[[:space:]]*SHIELDSTRAL_SLOTS=' .env; then
			printf 'SHIELDSTRAL_SLOTS=2\nSHIELDSTRAL_CTX=12288\n' >> .env
			docker compose up -d --no-deps --wait shieldstral > /dev/null 2>&1 || true
		fi
		# The version check below asks web, so web must be answering again first.
		docker compose up -d --no-deps --wait --wait-timeout 300 web > /dev/null 2>&1 || true
		log "safety screen: Qwen3Guard now screens beside Shieldstral (qwen3guard profile and QWEN3GUARD_URL added to .env)"
	else
		docker compose --profile qwen3guard rm -fs qwen3guard > /dev/null 2>&1 || true
		echo "SAFETY_SCREEN=shieldstral" >> .env
		log "safety screen: Shieldstral alone stays (${free_mb} MB free; Qwen3Guard needs about 2 GB and a healthy start). To pair them later, $switch"
	fi
fi

# The bundled SeaweedFS (`files`) is retired: a container an earlier release left running is removed. Its
# volume stays.
docker compose rm -fs files > /dev/null 2>&1 || true

# The socket proxy only reaches containers and networks it stamped with its owner label (../selfhost/sockguard.yaml,
# ownership), so a sandbox made before it did is one the sandbox service can neither use nor remove: its files
# are already out of chat's reach, and while it stays, code in its conversation fails. Each goes here, with its
# files, as a host restart takes them, and is named in the log.
unowned() { [ -z "$(docker "$1" inspect -f "{{with index $2 \"com.sockguard.owner\"}}{{.}}{{end}}" "$3" 2> /dev/null)" ]; }
docker ps -aq --filter label=org.aipotluck.sandbox=1 2> /dev/null | while read -r id; do
	unowned container .Config.Labels "$id" || continue
	if docker rm -f "$id" > /dev/null 2>&1; then
		log "removed sandbox container ${id:0:12}, made before the socket proxy labelled its own"
	fi
done
docker network ls -q --filter label=org.aipotluck.sandbox=1 2> /dev/null | while read -r id; do
	! unowned network .Labels "$id" || docker network rm "$id" > /dev/null 2>&1 || true
done

# No release publishes the sandbox image: it is built here from ../sandbox, labelled with the
# sandbox/ tree it came from. When the checkout's tree differs, as after an update that changed
# sandbox/, it is built again and the sandbox restarted on it. Only a host running the sandbox
# profile builds anything, and only an agent-init whose build carries that label.
# agent_image: the name agent-init builds (alpha-deploy-agent, alpha-selfhost-agent), or nothing.
agent_image() {
	jq -r '.services["agent-init"] | select(.build.labels["org.currentai.agent-service-tree"] != null) | .image // empty' \
		<<< "$(stack_config)" 2> /dev/null || true
}
sandbox_current() {
	local tree built image
	image=$(agent_image)
	[ -n "$image" ] || return 0
	tree=$(git rev-parse HEAD:sandbox 2> /dev/null) || return 0
	built=$(docker image inspect -f '{{index .Config.Labels "org.currentai.agent-service-tree"}}' "$image" 2> /dev/null || true)
	[ "$tree" != "$built" ] || return 0
	log "building the sandbox image for sandbox/ ${tree:0:12}"
	if AGENT_SERVICE_TREE=$tree docker compose build agent-init; then
		docker compose up -d --remove-orphans || true
	else
		log "the sandbox image did not build; the sandbox keeps the image it had, and the next run tries again"
	fi
}
sandbox_current

envval() { sed -n "s/^[[:space:]]*$1=//p" .env | tail -n 1 | sed -E "s/^[\"']//; s/[\"']$//"; }
channel=${ALPHA_UPDATE_CHANNEL:-$(envval ALPHA_UPDATE_CHANNEL)}
channel=${channel:-stable}
port=$(envval PORT)
version_url=${ALPHA_UPDATE_VERSION_URL:-http://127.0.0.1:${port:-3000}/chat/api/version}
wait_s=${ALPHA_UPDATE_WAIT:-600}
keep=${ALPHA_UPDATE_KEEP_BACKUPS:-3}
min_free_gb=${ALPHA_UPDATE_MIN_FREE_GB:-3}
cache_hours=${ALPHA_UPDATE_BUILD_CACHE_HOURS:-72}
image_repo=ghcr.io/currentai-org/alpha
# cosign v3.1.4, the release image.yml signs with.
cosign=ghcr.io/sigstore/cosign/cosign@sha256:0f06154836d2de34f887a5c273506d52ca43edaa1d9e53e6510fa78a48f69c2d
# The image workflow's run for a release tag signs its image; identity_for adds the version. image.yml reads this line.
identity_tag='^https://github\.com/currentai-org/alpha/\.github/workflows/image\.yml@refs/tags/v'
identity_for() { printf '%s%s$' "$identity_tag" "${1//./\\.}"; }

serving() { curl -fsS --max-time 10 "$version_url" 2> /dev/null | jq -r '.version // empty' 2> /dev/null || true; }
# sort -V puts 1.0.0-rc.1 after 1.0.0; with "-" as "~" it sorts before, as semver has it.
newest_first() { tr - '~' | sort -rV | tr '~' -; }
# upgrade_notes FROM TAG: TAG's CHANGELOG.md, newest first, down to FROM's heading (at most 20 releases),
# keeping each version's opening paragraph and its BREAKING CHANGES list, each line led by its version.
# awk reads to the end rather than exit, so git show is never cut off mid-write; the caller ignores the
# exit, so a tag without a CHANGELOG.md prints nothing. The notes never stop an update.
upgrade_notes() {
	git show "$2:CHANGELOG.md" 2> /dev/null | awk -v from="$1" '
		done { next }
		/^## / { v = $0; sub(/^## \[?/, "", v); sub(/[] ].*/, "", v); if (v == from || ++n > 20) { done = 1; next } keep = 1; next }
		/^### / { keep = /BREAKING/; next }
		keep && NF { print v ": " $0 }'
}
came_up() {
	local _
	for _ in $(seq 1 $((wait_s / 10))); do
		[ "$(serving)" = "$1" ] && return 0
		sleep 10
	done
	return 1
}
set_image() {
	if [ -z "$1" ]; then
		sed -i '/^[[:space:]]*ALPHA_IMAGE=/d' .env
	elif grep -q '^[[:space:]]*ALPHA_IMAGE=' .env; then
		sed -i "s#^[[:space:]]*ALPHA_IMAGE=.*#ALPHA_IMAGE=$1#" .env
	else
		echo "ALPHA_IMAGE=$1" >> .env
	fi
}
# On a release older than this script, update.sh was copied in untracked: a checkout of a release that
# tracks it would refuse to overwrite it, and one that lacks it would leave the timer with nothing to run.
# A checkout that fails puts it back too.
# A second argument (-f) is for going back: a checkout cut off partway, by a full disk say, leaves tracked
# files changed, and this run checked there were no local changes before it began, so they are its own.
switch_to() {
	cp update.sh .update.sh.self
	git ls-files --error-unmatch update.sh > /dev/null 2>&1 || rm -f update.sh
	if ! git checkout -q "${@:2}" "$1"; then
		[ -e update.sh ] || cp .update.sh.self update.sh
		return 1
	fi
	[ -e update.sh ] || cp .update.sh.self update.sh
}

# What a run is in the middle of, written before each step so a run killed partway (a reboot, the OOM
# killer, systemctl stop) is finished or undone by the next one: the release and image to go back to,
# the release it was moving to, its backup, and the last step begun.
state=.update-state
save() { printf 'old_ref=%s\nold_image=%s\nold_version=%s\nnew=%s\nbackup=%s\nstep=%s\n' \
	"$old_ref" "$old_image" "$current" "$newest" "${backup:-}" "$1" > "$state.part" && mv "$state.part" "$state"; }
stateval() { sed -n "s/^$1=//p" "$state"; }
put_back() {
	switch_to "$old_ref" -f
	set_image "$old_image"
}
# The new release may have migrated the database, which the old one is not built for. So the old release
# comes back on the backup, taken with nothing running that writes. Only the database volume is emptied:
# restore.sh replaces the other volumes' contents itself, and model caches are never in a backup.
roll_back() {
	local db project
	echo "$newest" > .update-failed
	put_back
	db=$(docker compose ps -aq db | sed -n 1p)
	project=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$db")
	docker compose down
	docker volume rm "${project}_db" > /dev/null
	if docker compose up -d --wait --wait-timeout "$wait_s" db && ALPHA_COMPOSE_DIR=. ../selfhost/restore.sh "$backup" \
		&& { docker compose up -d || true; } && came_up "$current"; then
		rm -f "$state"
		fail "rolled back to $current from the backup, with nothing written since lost; $newest failed to start here, so this host stays on $current until a newer release"
	fi
	docker compose stop
	rm -f "$state"
	fail "the rollback to $current did not come up, so the stack is stopped. The backup is intact at $here/$backup; to restore it by hand:
  cd $here && docker compose down && docker volume rm ${project}_db && docker compose up -d --wait db && ALPHA_COMPOSE_DIR=. ../selfhost/restore.sh $backup && docker compose up -d"
}
# Alpha's own images but the ones named (references or ids), each untagged by this repository's names only,
# so an image someone also tagged as their own keeps that tag. docker refuses to remove one a container
# uses, and that refusal stands.
prune_images() {
	local id ref keep_ids=() refs=() removed=0
	for ref in "$@"; do
		[ -n "$ref" ] || continue
		id=$(docker image inspect -f '{{.Id}}' "$ref" 2> /dev/null) && keep_ids+=("$id")
	done
	while read -r id; do
		printf '%s\n' "${keep_ids[@]}" | grep -qxF -- "$id" && continue
		mapfile -t refs < <(docker image inspect -f '{{range .RepoTags}}{{println .}}{{end}}{{range .RepoDigests}}{{println .}}{{end}}' "$id" 2> /dev/null |
			awk -v r="$image_repo" 'index($0, r ":") == 1 || index($0, r "@") == 1')
		[ "${#refs[@]}" = 0 ] && continue
		docker rmi "${refs[@]}" > /dev/null 2>&1 && removed=$((removed + 1))
	done < <(docker image ls --no-trunc --format '{{.ID}} {{.Repository}}' | awk -v r="$image_repo" '$2 == r { print $1 }' | sort -u)
	[ "$removed" = 0 ] || log "removed $removed old Alpha image(s)"
}
# The least free space, in KB, where the new image lands (docker's root, when it is on this machine) and
# where its files and backup go (this checkout), as "KB path".
tightest() {
	local root p kb
	root=$(docker info -f '{{.DockerRootDir}}' 2> /dev/null || true)
	for p in ${root:+"$root"} "$here"; do
		[ -d "$p" ] || continue
		kb=$(df -Pk "$p" 2> /dev/null | awk 'NR == 2 { print $4 }')
		[ -n "$kb" ] && echo "$kb $p"
	done | sort -n | sed -n 1p
}

if [ -s "$state" ]; then
	old_ref=$(stateval old_ref) old_image=$(stateval old_image) current=$(stateval old_version)
	newest=$(stateval new) backup=$(stateval backup) step=$(stateval step)
	log "an update to $newest was interrupted at '$step'; finishing it"
	if [ "$step" = started ]; then
		if came_up "$newest"; then
			rm -f "$state" .update-failed
			log "now serving $newest"
			exit 0
		fi
		roll_back
	fi
	# Interrupted before the new release ran: the data is as the old release left it.
	put_back
	docker compose up -d || true
	came_up "$current" || fail "put $current back after the interrupted update, but it does not answer $version_url: look at docker compose ps"
	rm -f "$state"
	log "back on $current; $newest is tried again next run"
	exit 0
fi

current=$(serving)
[ -n "$current" ] || fail "nothing answers $version_url, so there is no running version to move from"

remote=$(git remote get-url origin)
tags=$(git ls-remote --tags --refs "$remote" 'v*' | sed -n 's#.*refs/tags/v##p' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$' || true)
[ "$channel" = preview ] || tags=$(printf '%s\n' "$tags" | grep -v -- - || true)
newest=$(printf '%s\n' "$tags" | newest_first | sed -n 1p)
if [ -z "$newest" ]; then
	log "no $channel release in $remote yet (ALPHA_UPDATE_CHANNEL=preview takes pre-releases); serving $current"
	exit 0
fi

if [ "$newest" = "$current" ]; then
	log "serving $current, the newest $channel release"
	exit 0
fi
if [ "$(cat .update-failed 2> /dev/null)" = "$newest" ]; then
	log "serving $current; $newest failed to start here before (.update-failed), so it waits for a newer release"
	exit 0
fi
if [ "$(printf '%s\n%s\n' "$newest" "$current" | newest_first | sed -n 1p)" != "$newest" ]; then
	log "serving $current, newer than the newest $channel release $newest; nothing to do"
	exit 0
fi

# The commit the tag names, read once: the signature below must come from a run that built this commit,
# and everything later (the notes, the checkout) reads this commit rather than the tag, which could move.
git fetch -q --depth 1 origin tag "v$newest" 2> /dev/null || {
	log "could not fetch v$newest from $remote; trying again next run"
	exit 0
}
commit=$(git rev-parse "refs/tags/v$newest^{commit}")
# Signed by the image workflow's run for this tag, from this commit: not a build of main, not another
# release's run, and not a run from a commit other than the one the tag names here.
identity=$(identity_for "$newest")
verified=$(docker run --rm "$cosign" verify "$image_repo:$newest" \
	--certificate-oidc-issuer https://token.actions.githubusercontent.com \
	--certificate-identity-regexp "$identity" \
	--certificate-github-workflow-sha "$commit" 2> /dev/null) || {
	log "$newest has no image signed by this repository's image workflow from v$newest's commit ${commit:0:12} yet; trying again next run"
	exit 0
}
digest=$(printf '%s' "$verified" | jq -r '.[0].critical.image."docker-manifest-digest"')
[[ "$digest" == sha256:* ]] || fail "cosign verified $newest but printed no digest"
log "$current -> $newest ($image_repo@$digest, signature verified for commit ${commit:0:12})"
notes=$(upgrade_notes "$current" "$commit") || notes=
if [ -n "$notes" ]; then
	log "what the releases up to $newest ask of an operator (CHANGELOG.md):"
	printf '%s\n' "$notes" | sed 's/^/update:   /'
fi
[ "$mode" = update ] || exit 0

# A database outside the stack cannot be in the backup, so a rollback could not undo a migration there.
dburl=$(envval DATABASE_URL)
dbhost=$(printf '%s' "$dburl" | sed -E 's#^[a-z]+://([^@/]*@)?([^:/?]*).*#\2#')
[ -z "$dburl" ] || [ "$dbhost" = db ] || fail "DATABASE_URL names a Postgres outside this stack ($dbhost), which the backup cannot hold, so a rollback could not undo $newest's migrations: update by hand as README.md's Upgrade says"
# A tracked file edited here would block the checkout, or be lost to it.
edited=$(git status --porcelain --untracked-files=no | sed 's/^...//' | tr '\n' ' ')
[ -z "$edited" ] || fail "tracked files in this checkout have local changes (${edited% }), which a checkout of $newest would refuse or overwrite: commit or revert them (git status), then run this again"

old_ref=$(git rev-parse HEAD)
old_image=$(envval ALPHA_IMAGE)
backup=
# The image the old release runs, kept by every prune here: going back to it needs no download.
prev_image=$(docker inspect -f '{{.Image}}' "$(docker compose ps -q web 2> /dev/null | sed -n 1p)" 2> /dev/null || true)

# Room for the new image before anything changes: a pull or checkout that fills the disk midway leaves
# both half done. Old Alpha images go first; past that, freeing space is the operator's call.
need_kb=$((min_free_gb * 1024 * 1024))
read -r free_kb free_at <<< "$(tightest)"
if [ -n "${free_kb:-}" ] && [ "$free_kb" -lt "$need_kb" ]; then
	log "$((free_kb / 1024)) MB free on $free_at, under the ${min_free_gb} GB a release needs; removing old Alpha images first"
	prune_images "$prev_image" "$old_image"
	read -r free_kb free_at <<< "$(tightest)"
	[ "$free_kb" -ge "$need_kb" ] || fail "only $((free_kb / 1024)) MB free on $free_at, and $newest needs ${min_free_gb} GB (ALPHA_UPDATE_MIN_FREE_GB) to be pulled; nothing was changed and $current still serves. Free space there and run this again: df -h $free_at shows it, docker system df shows what docker holds (docker image prune and docker builder prune remove unused images and build cache)"
fi

# The new release's files and images first, while the old one still serves.
save checked-out
# The commit the signature was checked for, not the tag, which may name another commit by now.
# A checkout that fails partway (a full disk) can leave HEAD moved and files half written: put them back.
if ! switch_to "$commit"; then
	put_back
	rm -f "$state"
	fail "could not check out v$newest; still serving $current"
fi
set_image "$image_repo@$digest"
if ! docker compose pull -q; then
	put_back
	rm -f "$state"
	fail "could not pull $newest's images; still serving $current"
fi

# From here until the new release answers, nothing but the database runs, so nobody writes after the
# backup and restoring it on a rollback loses nothing.
backup="backups/pre-$newest-$(date -u +%Y%m%dT%H%M%SZ)"
save stopped
mapfile -t writers < <(docker compose ps --services --status running | grep -vx db)
[ "${#writers[@]}" = 0 ] || docker compose stop "${writers[@]}"
if ! ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh "$backup"; then
	put_back
	docker compose up -d || true
	rm -f "$state"
	fail "the backup failed, so $newest was not started; $current is started again"
fi

# Only web's own answer decides: another service still pulling a model must not fail a release that serves.
save started
docker compose up -d || true
if came_up "$newest"; then
	rm -f "$state" .update-failed
	# Each update leaves a full backup; the newest few are kept.
	find backups -maxdepth 1 -name 'pre-*' -type d -printf '%T@ %p\n' | sort -rn | sed -n "$((keep + 1)),\$p" | cut -d' ' -f2- | xargs -r rm -rf --
	# Releases pile up as images: keep this one and the one before it.
	prune_images "$image_repo@$digest" "$prev_image" "$old_image"
	# The sandbox image is rebuilt only when sandbox/ changes, so its build cache mostly
	# fills the disk. The filter takes entries unused for days, so a build in progress or a recent
	# one, Alpha's or anyone's, keeps its cache.
	agent=$(agent_image)
	if [ "$cache_hours" != 0 ] && [ -n "$agent" ] && docker image inspect "$agent" > /dev/null 2>&1; then
		docker builder prune -f --filter "until=${cache_hours}h" > /dev/null 2>&1 || true
	fi
	sandbox_current
	log "now serving $newest; the backup from before it is $here/$backup"
	exit 0
fi
log "$newest did not answer within ${wait_s}s; restoring $current from $backup, taken while nothing wrote"
roll_back
}
# shellcheck disable=SC2317 # never reached: every path above exits, and this keeps bash from reading on
exit
