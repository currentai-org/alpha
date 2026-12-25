#!/usr/bin/env bash
# shellcheck disable=SC2016 # the check strings and the stand-in bodies expand later, where they run
# Checks deploy/update.sh's decisions without a server: when it updates, when it waits, that nothing
# writes between the backup and the new release, that a failed release is rolled back onto that backup
# with only the database volume emptied, and that a run killed partway is finished or undone by the next.
# A local git repository holds two releases (0.3.0-preview.10 without update.sh, 0.3.0-preview.11 with
# it), and stand-ins for docker, curl and sleep play the stack: `compose up` serves the version whose
# digest .env pins, unless that version is marked broken. $FAKE/images is the image store, one "id reference"
# line each, and df reports $FAKE/free-kb, which each image removed grows. Run by ci.yml's workflow-lint job.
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
	# cosign's identity check: the signer ($FAKE/signer, else this version's tag) must match the regexp.
	re= prev=
	for a in "$@"; do [ "$prev" = --certificate-identity-regexp ] && re=$a; prev=$a; done
	signer=$(cat "$FAKE/signer" 2> /dev/null || echo "refs/tags/v$v")
	[ -n "$re" ] && printf '%s' "https://github.com/currentai-org/alpha/.github/workflows/image.yml@$signer" | grep -qE -- "$re" || exit 1
	# The commit the signing run built ($FAKE/signed-commit, else the one the origin's tag names) must be
	# the one --certificate-github-workflow-sha asks for, when it asks.
	sha= prev=
	for a in "$@"; do [ "$prev" = --certificate-github-workflow-sha ] && sha=$a; prev=$a; done
	built=$(cat "$FAKE/signed-commit" 2> /dev/null || git -C "${FAKE%/fake}/src" rev-parse "v$v^{commit}")
	[ -z "$sha" ] || [ "$sha" = "$built" ] || exit 1
	printf '[{"critical":{"image":{"docker-manifest-digest":"sha256:%064d"}}}]' "${v##*.}"
	exit 0 ;;
inspect)
	if [ "$3" = '{{.Image}}' ]; then cat "$FAKE/web-image" 2> /dev/null; else echo alpha; fi
	exit 0 ;;
volume) [ "$2" = rm ] && touch "$FAKE/wiped-$3"; exit 0 ;;
# Sandboxes: $FAKE/sandboxes lists their ids, $FAKE/owned the ones the socket proxy stamped with its owner.
ps) [ "$2" = -aq ] && cat "$FAKE/sandboxes" 2> /dev/null; exit 0 ;;
container) [ "$2" = inspect ] && grep -qx -- "${*: -1}" "$FAKE/owned" 2> /dev/null && echo alpha-sandbox; exit 0 ;;
image)
	touch "$FAKE/images"
	case "$2" in
	ls) while read -r id ref; do echo "$id $(printf '%s' "$ref" | sed -E 's/@.*//; s/:[^:/]*$//')"; done < "$FAKE/images" ;;
	inspect)
		if [ "$3" != -f ]; then set -- image inspect -f '{{.Id}}' "$3"; fi
		if [ "$4" = '{{.Id}}' ]; then
			awk -v r="$5" '$1 == r || $2 == r || $2 == r ":latest" { print $1; f = 1; exit } END { exit !f }' "$FAKE/images"
		else awk -v i="$5" '$1 == i { print $2 }' "$FAKE/images"; fi ;;
	esac
	exit ;;
rmi)
	shift
	for ref in "$@"; do
		id=$(awk -v r="$ref" '$2 == r { print $1 }' "$FAKE/images")
		if [ "$(grep -c "^$id " "$FAKE/images")" = 1 ] && grep -qx "$id" "$FAKE/in-use" 2> /dev/null; then exit 1; fi
		grep -vx "$id $ref" "$FAKE/images" > "$FAKE/images.new"; mv "$FAKE/images.new" "$FAKE/images"
		if ! grep -q "^$id " "$FAKE/images" && [ -e "$FAKE/free-kb" ]; then echo $(($(cat "$FAKE/free-kb") + 1300000)) > "$FAKE/free-kb"; fi
	done
	exit 0 ;;
compose) ;;
*) exit 0 ;;
esac
case "$2" in
config)
	# The stack as compose renders it: $FAKE/config, or deploy/'s web from the published image and an
	# agent-init labelled with its sandbox tree.
	if [ "${3:-}" = --profiles ]; then cat "$FAKE/profiles" 2> /dev/null; exit 0; fi
	[ "${3:-}" = --format ] || exit 0
	cat "$FAKE/config" 2> /dev/null ||
		echo '{"services":{"web":{"image":"ghcr.io/currentai-org/alpha"},"agent-init":{"image":"alpha-deploy-agent","build":{"labels":{"org.currentai.agent-service-tree":""}}}}}' ;;
pull)
	[ ! -e "$FAKE/pull-fails" ] || exit 1
	pinned=$(sed -n 's/^ALPHA_IMAGE=//p' .env)
	[ -z "$pinned" ] || echo "img-$((10#${pinned##*:})) $pinned" >> "$FAKE/images" ;;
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
	# web restarted on its own and not waited for does not answer yet.
	if [ "${*: -1}" = web ] && [[ " $* " != *" --wait "* ]]; then touch "$FAKE/web-starting"; fi
	# Another service still starting: compose reports a failure while web serves.
	[ ! -e "$FAKE/other-slow" ] || exit 1 ;;
stop | down) rm -f "$FAKE/serving" ;;
esac
EOF
cat > "$dir/bin/curl" <<'EOF'
#!/usr/bin/env bash
# A POST is update.sh's alert to ALERT_URL: kept in $FAKE/alerts as "<url> <body>".
for a in "$@"; do
	if [ "$a" = --data-binary ]; then
		shift $(($# - 2))
		echo "$2 $1" >> "$FAKE/alerts"
		exit 0
	fi
done
[ -s "$FAKE/serving" ] && [ ! -e "$FAKE/web-starting" ] || exit 7
printf '{"version":"%s"}' "$(cat "$FAKE/serving")"
EOF
printf '#!/usr/bin/env bash\n' > "$dir/bin/sleep"
cat > "$dir/bin/df" <<'EOF'
#!/usr/bin/env bash
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\nfake 99999999 0 %s 0%% /\n' "$(cat "$FAKE/free-kb" 2> /dev/null || echo 50000000)"
EOF
# The safety pairing reads this machine's memory: a host with 16 GB, whatever runs the test.
cat > "$dir/bin/awk" <<'EOF'
#!/usr/bin/env bash
if [ "${*: -1}" = /proc/meminfo ]; then echo 16000; else exec /usr/bin/awk "$@"; fi
EOF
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
cat > "$dir/src/CHANGELOG.md" <<CHANGELOG
# Changelog

## [$new](https://example.org/compare) (2026-01-02)

Rename OLD_SETTING to NEW_SETTING in .env.

### ⚠ BREAKING CHANGES

* **mcp:** guests lose the configured servers' tools

### Features

* **chat:** a feature with no upgrade step

## [$old](https://example.org/compare) (2026-01-01)

A note from before this host's release.
CHANGELOG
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
clean() { [ -z "$(git -C "$dir/host" status --porcelain --untracked-files=no)" ]; }
image() { grep -qx "$1" "$FAKE/images"; }
# images LINE…: the image store, besides what a pull adds.
images() { printf '%s\n' "$@" > "$FAKE/images"; }
alpha=ghcr.io/currentai-org/alpha
# first A B: the first call matching A comes before the first matching B.
first() { awk -v a="$1" -v b="$2" 'index($0, a) && !x { x = NR } index($0, b) && !y { y = NR } END { exit !(x && y && x < y) }' "$FAKE/calls"; }

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; sed 's/^/     /' "$FAKE/out"; failures=$((failures + 1)); fi; }

host "$new"
run
check "a host on the newest release changes nothing" '[ "$(rc)" = 0 ] && out "the newest preview release" && ! called "compose up"'

host "$new"
printf 'sb-before\nsb-after\n' > "$FAKE/sandboxes"
echo sb-after > "$FAKE/owned"
run
check "a sandbox the socket proxy never stamped is removed, and one it stamped is kept" \
	'[ "$(rc)" = 0 ] && called "rm -f sb-before" && ! called "rm -f sb-after" && out "removed sandbox container sb-before"'
rm -f "$FAKE/sandboxes" "$FAKE/owned"

host "$old" "ALERT_URL=https://alerts.example.org/alpha"
run
check "a newer signed release is backed up, checked out and started by its verified digest" \
	'[ "$(rc)" = 0 ] && [ "$(serving)" = "$new" ] && at "$new" && pinned "ghcr.io/currentai-org/alpha@$(digest "$new")" && called "backup backups/pre-$new-" && [ ! -e "$dir/host/deploy/.update-state" ]'
check "an update that succeeds posts nothing to ALERT_URL" '[ ! -e "$FAKE/alerts" ]'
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
check "it prints the upgrade steps and breaking changes of the releases it moves past, and nothing else" \
	'out "$new: Rename OLD_SETTING" && out "$new: \* \*\*mcp:\*\* guests lose" && ! out "no upgrade step" && ! out "before this host"'

host "$old"
touch "$FAKE/unsigned"
run
check "a release with no signature from the image workflow waits, untouched" '[ "$(rc)" = 0 ] && out "trying again next run" && at "$old" && ! called backup'
rm -f "$FAKE/unsigned"

host "$old"
echo refs/heads/main > "$FAKE/signer"
run
check "a release whose image was signed by a build of main, not its tag, waits, untouched" '[ "$(rc)" = 0 ] && out "trying again next run" && at "$old" && ! called backup'

host "$old"
echo "refs/tags/v$old" > "$FAKE/signer"
run
check "a release whose image was signed for another tag waits, untouched" '[ "$(rc)" = 0 ] && out "trying again next run" && at "$old" && ! called backup'
rm -f "$FAKE/signer"

# The tag moved after its image was signed: the origin's tag now names a commit no image was built from.
# The host's clone predates the release, so it learns the tag only from the origin.
signed=$(git -C "$dir/src" rev-parse "v$new^{commit}")
moved=$(git -C "$dir/src" -c user.name=t -c user.email=t@example.org commit-tree -p "$signed" -m moved "$signed^{tree}")
host "$old"
git -C "$dir/host" tag -d "v$new" > /dev/null
git -C "$dir/src" tag -f "v$new" "$moved" > /dev/null
echo "$signed" > "$FAKE/signed-commit"
run
check "a tag moved off the commit its signed image was built from runs nothing from it" \
	'[ "$(rc)" = 0 ] && out "trying again next run" && at "$old" && ! called backup && ! called "compose pull"'
git -C "$dir/src" tag -f "v$new" "$signed" > /dev/null
rm -f "$FAKE/signed-commit"

host "$old" "ALPHA_IMAGE=ghcr.io/currentai-org/alpha@$(digest "$old")" "ALERT_URL=https://alerts.example.org/alpha"
touch "$FAKE/broken-$new"
run
check "a rollback is posted to ALERT_URL, naming the release that failed and the one serving" \
	'grep -q "^https://alerts.example.org/alpha Alpha update.sh on .*rolled back to $old .*$new failed to start" "$FAKE/alerts"'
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
check "images that cannot be pulled leave the old release serving untouched and the checkout clean" \
	'[ "$(rc)" = 1 ] && out "could not pull" && [ "$(serving)" = "$old" ] && at "$old" && clean && ! called backup && ! called "compose stop"'

interrupted checked-out
echo "services: {}" > "$dir/host/deploy/compose.yaml"
run
check "a checkout cut off partway, by a full disk, is put back by the next run instead of wedging it" \
	'[ "$(rc)" = 0 ] && out "interrupted" && at "$old" && clean && [ "$(serving)" = "$old" ] && [ ! -e "$dir/host/deploy/.update-state" ]'

interrupted checked-out
# HEAD and the index at the new tag, every file still the old release's, as a full disk left them.
git -C "$dir/host" diff --name-only "v$old" "v$new" -- . ':!deploy/update.sh' | while read -r f; do
	git -C "$dir/host" show "v$old:$f" > "$dir/host/$f" 2> /dev/null || rm -f "$dir/host/$f"
done
run
check "a run killed in a checkout that moved HEAD and the index but left the old files is put back by the next run" \
	'[ "$(rc)" = 0 ] && out "interrupted" && at "$old" && clean && [ "$(serving)" = "$old" ] && [ ! -e "$dir/host/deploy/.update-state" ]'

host "$old"
echo "mine" >> "$dir/host/deploy/compose.yaml"
run
check "a real local edit stops the update and names the edited file" \
	'[ "$(rc)" = 1 ] && out "deploy/compose.yaml" && grep -q mine "$dir/host/deploy/compose.yaml" && ! called "compose stop"'

host "$old" "ALPHA_IMAGE=$alpha@$(digest "$old")"
images "img-8 $alpha:0.3.0-preview.8" "img-8 $alpha@$(digest 8)" "img-9 $alpha@$(digest 9)" "img-10 $alpha@$(digest "$old")" \
	"img-7 $alpha:0.3.0-preview.7" "img-7 example.org/someone/alpha-fork:mine" "img-u example.org/someone/app:latest" \
	"img-p postgres:17-alpine" "img-a alpha-deploy-agent:latest"
echo img-10 > "$FAKE/web-image"
run
check "a good update removes Alpha images older than the one before it, keeps that one, and no other image" \
	'[ "$(rc)" = 0 ] && [ "$(serving)" = "$new" ] && ! grep -q "^img-[89] " "$FAKE/images" && image "img-10 $alpha@$(digest "$old")" && image "img-11 $alpha@$(digest "$new")" && image "img-u example.org/someone/app:latest" && image "img-p postgres:17-alpine" && image "img-7 example.org/someone/alpha-fork:mine" && ! image "img-7 $alpha:0.3.0-preview.7" && ! called "system prune" && ! called "image prune"'
check "a host that built the agent image drops build cache unused for three days" 'called "builder prune -f --filter until=72h"'

host "$old"
images "img-9 $alpha@$(digest 9)" "img-10 $alpha:$old" "img-p postgres:17-alpine"
echo img-10 > "$FAKE/web-image"
run
check "the image the old release ran is kept by its container when .env pins none" \
	'[ "$(rc)" = 0 ] && image "img-10 $alpha:$old" && ! image "img-9 $alpha@$(digest 9)" && ! called "builder prune"'

host "$old"
images "img-8 $alpha@$(digest 8)" "img-9 $alpha@$(digest 9)" "img-10 $alpha:$old"
echo img-10 > "$FAKE/web-image"
echo 1000000 > "$FAKE/free-kb"
run
check "too little disk for the new image removes old Alpha images before the pull, then updates" \
	'[ "$(rc)" = 0 ] && out "removing old Alpha images first" && first "rmi" "compose pull" && [ "$(serving)" = "$new" ] && image "img-10 $alpha:$old"'

host "$old"
images "img-10 $alpha:$old" "img-p postgres:17-alpine"
echo img-10 > "$FAKE/web-image"
echo 500000 > "$FAKE/free-kb"
run
check "too little disk even without old images stops before anything changes and names df" \
	'[ "$(rc)" = 1 ] && out "df -h" && out "still serves" && [ "$(serving)" = "$old" ] && at "$old" && clean && ! called "compose pull" && ! called "compose stop" && [ ! -e "$dir/host/deploy/.update-state" ] && image "img-p postgres:17-alpine"'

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

host "$new" "ALERT_URL=https://alerts.example.org/alpha" "COMPOSE_PROFILES=search,safety" "GUARD_SHADOW_URL=http://shieldstral:8080" \
	"ALPHA_IMAGE=$alpha@$(digest "$new")"
echo qwen3guard > "$FAKE/profiles"
run
check "pairing the safety screen restarts web and waits for it, so the run ends well and posts no alert" \
	'[ "$(rc)" = 0 ] && out "Qwen3Guard now screens beside Shieldstral" && out "the newest preview release" && grep -qx "COMPOSE_PROFILES=search,safety,qwen3guard" "$dir/host/deploy/.env" && [ ! -e "$FAKE/alerts" ]'

host ""
run
check "with nothing serving, it does not guess a version to move from" '[ "$(rc)" = 1 ] && out "nothing answers" && ! called backup'

# selfhost/update.sh is this script run in selfhost/: what it builds and prunes comes from that stack's compose.
host "$old"
echo '{"services":{"web":{"build":{"context":".."},"image":"alpha-selfhost-web"}}}' > "$FAKE/config"
run
check "a stack whose web is built from the checkout is refused, untouched" \
	'[ "$(rc)" = 1 ] && out "compose.release.yaml" && at "$old" && ! called backup && ! called "compose pull"'

host "$old"
images "img-p postgres:17-alpine" "img-s alpha-selfhost-agent:latest"
echo '{"services":{"web":{"image":"ghcr.io/currentai-org/alpha"},"agent-init":{"image":"alpha-selfhost-agent","build":{"labels":{"org.currentai.agent-service-tree":""}}}}}' > "$FAKE/config"
run
check "the agent image compose names, selfhost's included, is the one whose build cache is pruned" \
	'[ "$(rc)" = 0 ] && [ "$(serving)" = "$new" ] && called "builder prune -f --filter until=72h" && called "image inspect alpha-selfhost-agent"'

host "$old"
images "img-p postgres:17-alpine" "img-a alpha-deploy-agent:latest"
echo '{"services":{"web":{"image":"ghcr.io/currentai-org/alpha"},"agent-init":{"image":"alpha-deploy-agent","build":{}}}}' > "$FAKE/config"
run
check "an agent-init without the sandbox-tree label is never rebuilt or pruned for" \
	'[ "$(rc)" = 0 ] && ! called "builder prune" && ! called "compose build"'

# The upgrade notes never stop an update. Last here: each adds a newer release to the origin.
git -C "$dir/src" rm -q CHANGELOG.md && commit 0.3.0-preview.12
host "$old"
run
check "a release with no CHANGELOG.md updates all the same" '[ "$(rc)" = 0 ] && [ "$(serving)" = 0.3.0-preview.12 ]'

{
	printf '# Changelog\n\n## [0.3.0-preview.13](x) (2026-01-03)\n\nA step for preview.13.\n\n'
	printf '## [%s](x) (2026-01-01)\n\n' "$old"
	for _ in $(seq 1 2000); do echo "* **chat:** a long line of an older release's notes, there to fill the pipe"; done
} > "$dir/src/CHANGELOG.md"
commit 0.3.0-preview.13
host "$old"
run
check "a CHANGELOG.md past the pipe buffer, read only down to this host's release, updates all the same" \
	'[ "$(rc)" = 0 ] && [ "$(serving)" = 0.3.0-preview.13 ] && out "A step for preview.13"'

[ "$failures" = 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
