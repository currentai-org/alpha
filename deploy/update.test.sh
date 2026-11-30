#!/usr/bin/env bash
# shellcheck disable=SC2016 # the check strings and the stand-in bodies expand later, where they run
# Checks deploy/update.sh's decisions without a server: when it updates, when it waits, that nothing
# writes between the backup and the new release, that a failed release is rolled back onto that backup
# with only the database volume emptied, and that a run killed partway is finished or undone by the next.
# A local git repository holds two releases (0.3.0-preview.10 without update.sh, 0.3.0-preview.11 with
# it), and stand-ins for docker, curl and sleep play the stack: `compose up` serves the version whose
# digest .env pins, unless that version is marked broken. Run by ci.yml's workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
export FAKE=$dir/fake
mkdir -p "$FAKE" "$dir/bin"

old=0.3.0-preview.10 new=0.3.0-preview.11
digest() { printf 'sha256:%064d' "${1##*.}"; }

# docker: `run … verify <image>:<version>` is cosign; compose records each call and plays the stack.
cat > "$dir/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$FAKE/calls"
case "$1" in
run)
	img=$5; v=${img##*:}
	[ -e "$FAKE/unsigned" ] && exit 1
	printf '[{"critical":{"image":{"docker-manifest-digest":"sha256:%064d"}}}]' "${v##*.}"
	exit 0 ;;
inspect) echo alpha; exit 0 ;;
volume) [ "$2" = rm ] && touch "$FAKE/wiped-$3"; exit 0 ;;
compose) ;;
*) exit 0 ;;
esac
case "$2" in
pull) [ ! -e "$FAKE/pull-fails" ] || exit 1 ;;
ps)
	if [ "$3" = -aq ]; then echo dbid
	elif [ -s "$FAKE/serving" ]; then printf 'db\nweb\n'
	else echo db; fi ;;
up)
	[ "${*: -1}" != db ] || exit 0
	pinned=$(sed -n 's/^ALPHA_IMAGE=.*@//p' .env)
	v=0.3.0-preview.10
	[ -z "$pinned" ] || v=0.3.0-preview.$((10#${pinned##*:}))
	if [ -e "$FAKE/broken-$v" ]; then rm -f "$FAKE/serving"; exit 1; fi
	echo "$v" > "$FAKE/serving"
	# Another service still starting: compose reports a failure while web serves.
	[ ! -e "$FAKE/other-slow" ] || exit 1 ;;
stop | down) rm -f "$FAKE/serving" ;;
esac
EOF
cat > "$dir/bin/curl" <<'EOF'
#!/usr/bin/env bash
[ -s "$FAKE/serving" ] || exit 7
printf '{"version":"%s"}' "$(cat "$FAKE/serving")"
EOF
printf '#!/usr/bin/env bash\n' > "$dir/bin/sleep"
chmod +x "$dir/bin/"*
# The system's own tools only, so a different flock or jq earlier on PATH cannot change the result.
export PATH="$dir/bin:/usr/bin:/bin"

# Two releases in a local origin, with stand-ins for backup.sh and restore.sh.
git init -q -b main "$dir/src"
mkdir -p "$dir/src/deploy" "$dir/src/selfhost"
printf '#!/usr/bin/env bash\necho "backup $1" >> "$FAKE/calls"\n[ ! -e "$FAKE/backup-fails" ] || exit 1\nmkdir -p "$1" && echo dump > "$1/db.sql.gz"\n' > "$dir/src/selfhost/backup.sh"
printf '#!/usr/bin/env bash\necho "restore $1" >> "$FAKE/calls"\n[ ! -e "$FAKE/restore-fails" ] || exit 1\nrm -f "$FAKE"/wiped-*\n' > "$dir/src/selfhost/restore.sh"
printf 'backups/\n.env\n.update.lock\n.update-failed\n.update-state\n.update.sh.self\n' > "$dir/src/deploy/.gitignore"
echo "services: {}" > "$dir/src/deploy/compose.yaml"
chmod +x "$dir/src/selfhost/backup.sh" "$dir/src/selfhost/restore.sh"
commit() { git -C "$dir/src" add -A && git -C "$dir/src" -c user.name=t -c user.email=t@example.org commit -qm "$1" && git -C "$dir/src" tag "v$1"; }
commit "$old"
cp deploy/update.sh "$dir/src/deploy/update.sh"
echo "services: {web: {}}" > "$dir/src/deploy/compose.yaml"
echo "new in $new" > "$dir/src/deploy/notes.txt"
commit "$new"

# host SERVING [ENV-LINE…]: a fresh host on the old release, with update.sh copied in untracked.
host() {
	rm -rf "$dir/host" "${FAKE:?}"/*
	git clone -q --branch "v$old" "file://$dir/src" "$dir/host" 2> /dev/null
	cp deploy/update.sh "$dir/host/deploy/update.sh"
	{ echo "PORT=3000"; echo "ALPHA_UPDATE_CHANNEL=preview"; for l in "${@:2}"; do echo "$l"; done; } > "$dir/host/deploy/.env"
	[ -z "$1" ] || echo "$1" > "$FAKE/serving"
}
# interrupted STEP: a host left by a run killed at STEP, on its way from the old release to the new one.
interrupted() {
	host "$old" "ALPHA_IMAGE=ghcr.io/currentai-org/alpha@$(digest "$old")"
	local ref
	ref=$(git -C "$dir/host" rev-parse HEAD)
	(cd "$dir/host/deploy" && rm -f update.sh && git checkout -q "v$new" 2> /dev/null && sed -i "s#^ALPHA_IMAGE=.*#ALPHA_IMAGE=ghcr.io/currentai-org/alpha@$(digest "$new")#" .env)
	mkdir -p "$dir/host/deploy/backups/pre-$new-x" && echo dump > "$dir/host/deploy/backups/pre-$new-x/db.sql.gz"
	printf 'old_ref=%s\nold_image=%s\nold_version=%s\nnew=%s\nbackup=%s\nstep=%s\n' "$ref" \
		"ghcr.io/currentai-org/alpha@$(digest "$old")" "$old" "$new" "backups/pre-$new-x" "$1" > "$dir/host/deploy/.update-state"
	rm -f "$FAKE/serving"
}
run() { (cd "$dir/host/deploy" && ./update.sh "$@" > "$FAKE/out" 2>&1); echo $? > "$FAKE/rc"; }
rc() { cat "$FAKE/rc"; }
out() { grep -q -- "$1" "$FAKE/out"; }
called() { grep -q -- "$1" "$FAKE/calls" 2> /dev/null; }
serving() { cat "$FAKE/serving" 2> /dev/null; }
at() { [ "$(git -C "$dir/host" describe --tags --exact-match 2> /dev/null)" = "v$1" ]; }
pinned() { grep -qx "ALPHA_IMAGE=$1" "$dir/host/deploy/.env"; }
# first A B: the first call matching A comes before the first matching B.
first() { awk -v a="$1" -v b="$2" 'index($0, a) && !x { x = NR } index($0, b) && !y { y = NR } END { exit !(x && y && x < y) }' "$FAKE/calls"; }

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; sed 's/^/     /' "$FAKE/out"; failures=$((failures + 1)); fi; }

host "$new"
run
check "a host on the newest release changes nothing" '[ "$(rc)" = 0 ] && out "the newest preview release" && ! called "compose up"'

host "$old"
run
check "a newer signed release is backed up, checked out and started by its verified digest" \
	'[ "$(rc)" = 0 ] && [ "$(serving)" = "$new" ] && at "$new" && pinned "ghcr.io/currentai-org/alpha@$(digest "$new")" && called "backup backups/pre-$new-" && [ ! -e "$dir/host/deploy/.update-state" ]'
check "a copied-in update.sh does not stop the checkout of a release that tracks it" '[ -x "$dir/host/deploy/update.sh" ] && at "$new"'
check "everything that writes stops before the backup, and the new release starts after it" \
	'first "compose pull" "compose stop web" && first "compose stop web" "backup backups/pre-$new-" && first "backup backups/pre-$new-" "compose up"'

host "$old"
touch "$FAKE/other-slow"
run
check "a service other than web still starting does not fail a release web serves" '[ "$(rc)" = 0 ] && [ "$(serving)" = "$new" ] && ! called "restore"'

host "$old"
run --check
check "--check names the update and changes nothing" '[ "$(rc)" = 0 ] && out "$old -> $new" && at "$old" && ! called backup'

host "$old"
touch "$FAKE/unsigned"
run
check "a release with no signature from the image workflow waits, untouched" '[ "$(rc)" = 0 ] && out "trying again next run" && at "$old" && ! called backup'

host "$old" "ALPHA_IMAGE=ghcr.io/currentai-org/alpha@$(digest "$old")"
touch "$FAKE/broken-$new"
run
check "a release that does not start is rolled back onto the backup, with only the database volume emptied" \
	'[ "$(rc)" = 1 ] && out "rolled back to $old from the backup" && first "volume rm alpha_db" "restore backups/pre-$new-" && ! called "down -v" && ! called "volume rm alpha_models" && [ "$(serving)" = "$old" ] && at "$old" && pinned "ghcr.io/currentai-org/alpha@$(digest "$old")"'
check "the copied-in update.sh survives putting back a release that lacks it" '[ -x "$dir/host/deploy/update.sh" ]'
check "the failed release is written to .update-failed" '[ "$(cat "$dir/host/deploy/.update-failed")" = "$new" ]'
rm -f "$FAKE/calls"
run
check "a release that failed here is not tried again" '[ "$(rc)" = 0 ] && out "failed to start here before" && ! called backup'

host "$old"
touch "$FAKE/broken-$new" "$FAKE/broken-$old"
run
check "when the rollback does not come up either, the stack stops with the backup intact" \
	'[ "$(rc)" = 1 ] && out "backup is intact" && out "restore.sh backups/pre-$new-" && [ -s "$(ls -d "$dir"/host/deploy/backups/pre-*)/db.sql.gz" ] && [ -z "$(serving)" ]'

host "$old"
touch "$FAKE/broken-$new" "$FAKE/restore-fails"
run
check "a restore that fails leaves the stack stopped and says so" '[ "$(rc)" = 1 ] && out "backup is intact" && [ -z "$(serving)" ]'

host "$old"
touch "$FAKE/backup-fails"
run
check "a backup that fails starts the old release again and never the new one" \
	'[ "$(rc)" = 1 ] && out "the backup failed" && [ "$(serving)" = "$old" ] && at "$old" && ! called "volume rm"'

host "$old"
touch "$FAKE/pull-fails"
run
check "images that cannot be pulled leave the old release serving untouched" \
	'[ "$(rc)" = 1 ] && out "could not pull" && [ "$(serving)" = "$old" ] && at "$old" && ! called backup && ! called "compose stop"'

host "$old"
echo "edited" >> "$dir/host/deploy/compose.yaml"
run
check "a tracked file with local changes stops the update before anything changes" \
	'[ "$(rc)" = 1 ] && out "commit or revert them" && at "$old" && ! called "compose stop" && grep -q edited "$dir/host/deploy/compose.yaml"'

host "$old"
echo "mine" > "$dir/host/deploy/notes.txt"
run
check "a checkout that git refuses keeps update.sh and the old release serving" \
	'[ "$(rc)" = 1 ] && [ -x "$dir/host/deploy/update.sh" ] && at "$old" && [ "$(serving)" = "$old" ] && ! called "compose stop"'

interrupted stopped
run
check "a run killed after it stopped the stack puts the old release back up on untouched data" \
	'[ "$(rc)" = 0 ] && out "interrupted" && [ "$(serving)" = "$old" ] && at "$old" && pinned "ghcr.io/currentai-org/alpha@$(digest "$old")" && ! called restore && [ ! -e "$dir/host/deploy/.update-state" ]'

interrupted started
touch "$FAKE/broken-$new"
run
check "a run killed after it started a release that never answered rolls back onto its backup" \
	'[ "$(rc)" = 1 ] && out "rolled back to $old" && called "restore backups/pre-$new-x" && [ "$(serving)" = "$old" ] && at "$old"'

interrupted started
echo "$new" > "$FAKE/serving"
run
check "a run killed after it started a release that now answers is finished, not undone" \
	'[ "$(rc)" = 0 ] && out "now serving $new" && ! called restore && [ ! -e "$dir/host/deploy/.update-state" ]'

host "$old"
for i in 1 2 3 4; do b="$dir/host/deploy/backups/pre-0.3.0-preview.9-2026010${i}T000000Z"; mkdir -p "$b"; touch -d "2026-01-0$i" "$b"; done
run
check "a good update keeps the newest three backups" \
	'[ "$(rc)" = 0 ] && [ "$(find "$dir/host/deploy/backups" -maxdepth 1 -name "pre-*" | wc -l)" = 3 ] && ls -d "$dir"/host/deploy/backups/pre-"$new"-* > /dev/null && [ ! -e "$dir/host/deploy/backups/pre-0.3.0-preview.9-20260102T000000Z" ]'

host "$old" "DATABASE_URL=postgres://alpha:pw@pg.example.org:5432/alpha"
run
check "a database outside the stack stops the update before anything stops or changes" \
	'[ "$(rc)" = 1 ] && out "outside this stack" && at "$old" && ! called "compose stop" && [ "$(serving)" = "$old" ]'

host "$old" "DATABASE_URL=postgres://alpha:pw@db:5432/alpha"
run
check "the bundled database by its service name is no reason to stop" '[ "$(rc)" = 0 ] && [ "$(serving)" = "$new" ]'

host "$old"
sed -i 's/^ALPHA_UPDATE_CHANNEL=.*/ALPHA_UPDATE_CHANNEL=stable/' "$dir/host/deploy/.env"
run
check "the stable channel ignores pre-releases" '[ "$(rc)" = 0 ] && out "no stable release" && at "$old"'

host ""
run
check "with nothing serving, it does not guess a version to move from" '[ "$(rc)" = 1 ] && out "nothing answers" && ! called backup'

[ "$failures" = 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
