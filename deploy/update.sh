#!/usr/bin/env bash
# Moves this stack to the newest signed release, the README's "Upgrade" steps run unattended, and puts the
# old release back if the new one does not come up. Nothing outside this machine is given access to it:
# the host pulls, so no deploy key or cloud credential lives anywhere else.
#
#   ./update.sh                  # once: update if a newer signed release exists, else say so and stop
#   ./update.sh --install-timer  # a systemd timer that runs it every hour (as root)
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
#   5. starts the new release and waits for /chat/api/version to report it. If it does not within
#      ALPHA_UPDATE_WAIT seconds (default 600), the new release may already have migrated the database,
#      which the old release is not built for, so the old release's files and image come back on the
#      step 4 backup. The failed release is named in .update-failed and skipped until a newer one is
#      tagged; delete the file to try it again. If even the rollback does not come up, the stack is
#      stopped with the backup intact and the commands to restore it printed.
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
	[ "$(id -u)" = 0 ] || fail "--install-timer writes to /etc/systemd/system: run it as root"
	cat > /etc/systemd/system/alpha-update.service <<UNIT
[Unit]
Description=Move Alpha to the newest signed release ($here/update.sh)
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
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
	log "timer installed: systemctl list-timers alpha-update.timer, journalctl -u alpha-update"
	exit 0
fi

for tool in git curl jq docker; do command -v "$tool" > /dev/null || fail "needs $tool"; done
[ -s .env ] || fail "no .env here ($here): run setup.sh first"
git rev-parse --git-dir > /dev/null 2>&1 || fail "$here is not in a git checkout, so the release's own files cannot be checked out"

# One run at a time: an hourly timer and a run by hand must not overlap.
exec 9> .update.lock
flock -n 9 || fail "another update.sh is running"

envval() { sed -n "s/^[[:space:]]*$1=//p" .env | tail -n 1 | sed -E "s/^[\"']//; s/[\"']$//"; }
channel=${ALPHA_UPDATE_CHANNEL:-$(envval ALPHA_UPDATE_CHANNEL)}
channel=${channel:-stable}
port=$(envval PORT)
version_url=${ALPHA_UPDATE_VERSION_URL:-http://127.0.0.1:${port:-3000}/chat/api/version}
wait_s=${ALPHA_UPDATE_WAIT:-600}
image_repo=ghcr.io/currentai-org/alpha
# cosign v3.1.4, the release image.yml signs with.
cosign=ghcr.io/sigstore/cosign/cosign@sha256:0f06154836d2de34f887a5c273506d52ca43edaa1d9e53e6510fa78a48f69c2d
identity='^https://github.com/currentai-org/alpha/\.github/workflows/image\.yml@refs/(tags/v.+|heads/main)$'

serving() { curl -fsS --max-time 10 "$version_url" 2> /dev/null | jq -r '.version // empty' 2> /dev/null || true; }
# sort -V puts 1.0.0-rc.1 after 1.0.0; with "-" as "~" it sorts before, as semver has it.
newest_first() { tr - '~' | sort -rV | tr '~' -; }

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

set_image() {
	if grep -q '^[[:space:]]*ALPHA_IMAGE=' .env; then
		sed -i "s#^[[:space:]]*ALPHA_IMAGE=.*#ALPHA_IMAGE=$1#" .env
	else
		echo "ALPHA_IMAGE=$1" >> .env
	fi
}
came_up() {
	local _
	for _ in $(seq 1 $((wait_s / 10))); do
		[ "$(serving)" = "$1" ] && return 0
		sleep 10
	done
	return 1
}
# On a release older than this script, update.sh was copied in untracked: a checkout of a release that
# tracks it would refuse to overwrite it, and one that lacks it would leave the timer with nothing to run.
cp update.sh .update.sh.self
switch_to() {
	git ls-files --error-unmatch update.sh > /dev/null 2>&1 || rm -f update.sh
	git checkout -q "$1"
	[ -e update.sh ] || cp .update.sh.self update.sh
}
old_ref=$(git rev-parse HEAD)
old_image=$(envval ALPHA_IMAGE)
put_back() {
	switch_to "$old_ref"
	if [ -n "$old_image" ]; then set_image "$old_image"; else sed -i '/^[[:space:]]*ALPHA_IMAGE=/d' .env; fi
}

# The new release's files and images first, while the old one still serves.
git fetch -q --depth 1 origin tag "v$newest"
switch_to "v$newest"
set_image "$image_repo@$digest"
if ! docker compose pull -q; then
	put_back
	fail "could not pull $newest's images; still serving $current"
fi

# From here until the new release answers, nothing but the database runs, so nobody writes after the
# backup and restoring it on a rollback loses nothing.
mapfile -t writers < <(docker compose ps --services --status running | grep -vx db)
[ "${#writers[@]}" = 0 ] || docker compose stop "${writers[@]}"
backup="backups/pre-$newest-$(date -u +%Y%m%dT%H%M%SZ)"
if ! ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh "$backup"; then
	put_back
	docker compose up -d --wait --wait-timeout "$wait_s" || true
	fail "the backup failed, so $newest was not started; $current is started again"
fi

if docker compose up -d --wait --wait-timeout "$wait_s" && came_up "$newest"; then
	rm -f .update-failed
	log "now serving $newest; the backup from before it is $here/$backup"
	exit 0
fi

# The new release may have migrated the database before it failed, and the old one is not built for that
# schema. So the old release comes back on the backup, taken with nothing running that writes.
log "$newest did not come up within ${wait_s}s; restoring $current from $backup, taken while nothing wrote"
echo "$newest" > .update-failed
put_back
docker compose down -v
if docker compose up -d --wait --wait-timeout "$wait_s" && ALPHA_COMPOSE_DIR=. ../selfhost/restore.sh "$backup" && came_up "$current"; then
	fail "rolled back to $current from the backup, with nothing written since lost; $newest failed to start here, so this host stays on $current until a newer release"
fi
docker compose stop
fail "the rollback to $current did not come up, so the stack is stopped. The backup is intact at $here/$backup; to restore it by hand:
  cd $here && docker compose down -v && docker compose up -d --wait && ALPHA_COMPOSE_DIR=. ../selfhost/restore.sh $backup"
}
# shellcheck disable=SC2317 # never reached: every path above exits, and this keeps bash from reading on
exit
