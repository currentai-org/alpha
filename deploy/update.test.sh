#!/usr/bin/env bash
# shellcheck disable=SC2016 # the check strings and the stand-in bodies expand later, where they run
# Checks deploy/update.sh's decisions without a server: when it updates, when it waits, that nothing
# writes between the backup and the new release, and that a failed release is rolled back onto that backup. A local git repository holds two releases
# (0.3.0-preview.10 without update.sh, 0.3.0-preview.11 with it), and stand-ins for docker, curl and
# sleep play the stack: `compose up` serves the version whose digest .env pins, unless that version is
# marked broken. Run by ci.yml's workflow-lint job.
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
if [ "$1" = run ]; then
	img=$5; v=${img##*:}
	[ -e "$FAKE/unsigned" ] && exit 1
	printf '[{"critical":{"image":{"docker-manifest-digest":"sha256:%064d"}}}]' "${v##*.}"
	exit 0
fi
[ "$1" = compose ] || exit 0
case "$2" in
up)
	pinned=$(sed -n 's/^ALPHA_IMAGE=.*@//p' .env)
	v=0.3.0-preview.10
	[ -z "$pinned" ] || v=0.3.0-preview.$((10#${pinned##*:}))
	if [ -e "$FAKE/broken-$v" ]; then rm -f "$FAKE/serving"; exit 1; fi
	echo "$v" > "$FAKE/serving" ;;
pull) [ ! -e "$FAKE/pull-fails" ] || exit 1 ;;
ps) if [ -s "$FAKE/serving" ]; then printf 'db\nweb\n'; else echo db; fi ;;
stop) rm -f "$FAKE/serving" ;;
down) rm -f "$FAKE/serving"; touch "$FAKE/wiped" ;;
esac
EOF
cat > "$dir/bin/curl" <<'EOF'
#!/usr/bin/env bash
[ -s "$FAKE/serving" ] || exit 7
printf '{"version":"%s"}' "$(cat "$FAKE/serving")"
EOF
printf '#!/usr/bin/env bash\n' > "$dir/bin/sleep"
chmod +x "$dir/bin/"*
export PATH="$dir/bin:/usr/bin:/bin"

# Two releases in a local origin. backup.sh stands in for the real one: it writes a database dump
# unless the database is outside the stack.
git init -q -b main "$dir/src"
mkdir -p "$dir/src/deploy" "$dir/src/selfhost"
printf '#!/usr/bin/env bash\necho "backup $1" >> "$FAKE/calls"\n[ ! -e "$FAKE/backup-fails" ] || exit 1\nmkdir -p "$1" && echo dump > "$1/db.sql.gz"\n' > "$dir/src/selfhost/backup.sh"
printf '#!/usr/bin/env bash\necho "restore $1" >> "$FAKE/calls"\n[ ! -e "$FAKE/restore-fails" ] || exit 1\nrm -f "$FAKE/wiped"\n' > "$dir/src/selfhost/restore.sh"
printf 'backups/\n.env\n.update.lock\n.update-failed\n.update.sh.self\n' > "$dir/src/deploy/.gitignore"
echo "services: {}" > "$dir/src/deploy/compose.yaml"
chmod +x "$dir/src/selfhost/backup.sh" "$dir/src/selfhost/restore.sh"
git -C "$dir/src" add -A && git -C "$dir/src" -c user.name=t -c user.email=t@example.org commit -qm one && git -C "$dir/src" tag "v$old"
cp deploy/update.sh "$dir/src/deploy/update.sh"
echo "services: {web: {}}" > "$dir/src/deploy/compose.yaml"
git -C "$dir/src" add -A && git -C "$dir/src" -c user.name=t -c user.email=t@example.org commit -qm two && git -C "$dir/src" tag "v$new"

# host SERVING [ENV-LINE…]: a fresh host on the old release, with update.sh copied in untracked.
host() {
	rm -rf "$dir/host" "${FAKE:?}"/*
	git clone -q --branch "v$old" "file://$dir/src" "$dir/host" 2> /dev/null
	cp deploy/update.sh "$dir/host/deploy/update.sh"
	{ echo "PORT=3000"; echo "ALPHA_UPDATE_CHANNEL=preview"; for l in "${@:2}"; do echo "$l"; done; } > "$dir/host/deploy/.env"
	echo "$1" > "$FAKE/serving"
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
	'[ "$(rc)" = 0 ] && [ "$(serving)" = "$new" ] && at "$new" && pinned "ghcr.io/currentai-org/alpha@$(digest "$new")" && called "backup backups/pre-$new-"'
check "a copied-in update.sh does not stop the checkout of a release that tracks it" '[ -x "$dir/host/deploy/update.sh" ] && at "$new"'

host "$old"
run --check
check "--check names the update and changes nothing" '[ "$(rc)" = 0 ] && out "$old -> $new" && at "$old" && ! called backup'

host "$old"
touch "$FAKE/unsigned"
run
check "a release with no signature from the image workflow waits, untouched" '[ "$(rc)" = 0 ] && out "trying again next run" && at "$old" && ! called backup'

host "$old"
run
check "everything that writes stops before the backup, and the new release starts after it" \
	'first "compose pull" "compose stop web" && first "compose stop web" "backup backups/pre-$new-" && first "backup backups/pre-$new-" "compose up"'

host "$old" "ALPHA_IMAGE=ghcr.io/currentai-org/alpha@$(digest "$old")"
touch "$FAKE/broken-$new"
run
check "a release that does not start is rolled back onto the backup taken before it" \
	'[ "$(rc)" = 1 ] && out "rolled back to $old from the backup" && first "compose down" "restore backups/pre-$new-" && [ ! -e "$FAKE/wiped" ] && [ "$(serving)" = "$old" ] && at "$old" && pinned "ghcr.io/currentai-org/alpha@$(digest "$old")"'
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
	'[ "$(rc)" = 1 ] && out "the backup failed" && [ "$(serving)" = "$old" ] && at "$old" && ! called "compose down"'

host "$old"
touch "$FAKE/pull-fails"
run
check "images that cannot be pulled leave the old release serving untouched" \
	'[ "$(rc)" = 1 ] && out "could not pull" && [ "$(serving)" = "$old" ] && at "$old" && ! called backup && ! called "compose stop"'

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
rm -f "$FAKE/serving"
run
check "with nothing serving, it does not guess a version to move from" '[ "$(rc)" = 1 ] && out "nothing answers" && ! called backup'

[ "$failures" = 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
