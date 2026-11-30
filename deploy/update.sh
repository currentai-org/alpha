#!/usr/bin/env bash
# Moves this stack to the newest signed release, the README's "Upgrade" steps run unattended, and puts the
# old release back if the new one does not come up. Nothing outside this machine is given access to it:
# the host pulls, so no deploy key or cloud credential lives anywhere else.
#
#   ./update.sh                  # once: update if a newer signed release exists, else say so and stop
#   sudo ./update.sh --install-timer  # an hourly systemd timer, run as whoever owns this checkout
#   ./update.sh --check          # only say what it would do
#
# Each run:
#   1. reads the newest vX.Y.Z tag in the repository this checkout came from. ALPHA_UPDATE_CHANNEL=preview
#      in .env (or the environment) takes pre-releases too; the default, stable, takes X.Y.Z only. It only
#      ever moves forward.
#   2. verifies that tag's image with cosign, as "Verify the image" in README.md does, and pins the digest
#      cosign printed. No signature from this repository's image workflow, no update: a tag whose image is
#      still building is tried again on the next run.
#   3. checks out the new tag's files (compose.yaml can change between releases), sets ALPHA_IMAGE to the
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
#
# Each step is written to .update-state before it begins, so a run killed partway is finished or undone
# by the next one. It refuses a checkout whose tracked files have local changes.
#
# Read the release notes all the same. A release that changes configuration in a breaking way says so
# there, and this script does not read them.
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
fail() {
	echo "update: $*" >&2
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

# One run at a time: an hourly timer and a run by hand must not overlap.
exec 9> .update.lock
flock -n 9 || fail "another update.sh is running"

envval() { sed -n "s/^[[:space:]]*$1=//p" .env | tail -n 1 | sed -E "s/^[\"']//; s/[\"']$//"; }
channel=${ALPHA_UPDATE_CHANNEL:-$(envval ALPHA_UPDATE_CHANNEL)}
channel=${channel:-stable}
port=$(envval PORT)
version_url=${ALPHA_UPDATE_VERSION_URL:-http://127.0.0.1:${port:-3000}/chat/api/version}
wait_s=${ALPHA_UPDATE_WAIT:-600}
keep=${ALPHA_UPDATE_KEEP_BACKUPS:-3}
image_repo=ghcr.io/currentai-org/alpha
# cosign v3.1.4, the release image.yml signs with.
cosign=ghcr.io/sigstore/cosign/cosign@sha256:0f06154836d2de34f887a5c273506d52ca43edaa1d9e53e6510fa78a48f69c2d
identity='^https://github.com/currentai-org/alpha/\.github/workflows/image\.yml@refs/(tags/v.+|heads/main)$'

serving() { curl -fsS --max-time 10 "$version_url" 2> /dev/null | jq -r '.version // empty' 2> /dev/null || true; }
# sort -V puts 1.0.0-rc.1 after 1.0.0; with "-" as "~" it sorts before, as semver has it.
newest_first() { tr - '~' | sort -rV | tr '~' -; }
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
switch_to() {
	cp update.sh .update.sh.self
	git ls-files --error-unmatch update.sh > /dev/null 2>&1 || rm -f update.sh
	if ! git checkout -q "$1"; then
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
	switch_to "$old_ref"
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

verified=$(docker run --rm "$cosign" verify "$image_repo:$newest" \
	--certificate-oidc-issuer https://token.actions.githubusercontent.com \
	--certificate-identity-regexp "$identity" 2> /dev/null) || {
	log "$newest has no image signed by this repository's image workflow yet; trying again next run"
	exit 0
}
digest=$(printf '%s' "$verified" | jq -r '.[0].critical.image."docker-manifest-digest"')
[[ "$digest" == sha256:* ]] || fail "cosign verified $newest but printed no digest"
log "$current -> $newest ($image_repo@$digest, signature verified)"
[ "$mode" = update ] || exit 0

# A database outside the stack cannot be in the backup, so a rollback could not undo a migration there.
dburl=$(envval DATABASE_URL)
dbhost=$(printf '%s' "$dburl" | sed -E 's#^[a-z]+://([^@/]*@)?([^:/?]*).*#\2#')
[ -z "$dburl" ] || [ "$dbhost" = db ] || fail "DATABASE_URL names a Postgres outside this stack ($dbhost), which the backup cannot hold, so a rollback could not undo $newest's migrations: update by hand as README.md's Upgrade says"
# A tracked file edited here would block the checkout, or be lost to it.
[ -z "$(git status --porcelain --untracked-files=no)" ] || fail "tracked files in this checkout have local changes, which a checkout of $newest would refuse or overwrite: commit or revert them (git status), then run this again"

old_ref=$(git rev-parse HEAD)
old_image=$(envval ALPHA_IMAGE)
backup=

# The new release's files and images first, while the old one still serves.
save checked-out
git fetch -q --depth 1 origin tag "v$newest"
switch_to "v$newest" || { rm -f "$state"; fail "could not check out v$newest; still serving $current"; }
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
	log "now serving $newest; the backup from before it is $here/$backup"
	exit 0
fi
log "$newest did not answer within ${wait_s}s; restoring $current from $backup, taken while nothing wrote"
roll_back
}
# shellcheck disable=SC2317 # never reached: every path above exits, and this keeps bash from reading on
exit
