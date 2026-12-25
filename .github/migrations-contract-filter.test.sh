#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034 # the check strings expand later, inside check(), where rc is read
# Checks .github/migrations-contract-filter.sh against a local queue entry of four squash commits, each adding
# one migration, with a stand-in gh for the pull requests and their labels:
#   0100 "(#11)", labelled migration-contract          -> passes
#   0101 "(#12)", not labelled                          -> still a finding
#   0102 no "(#N)", GitHub maps its commit to #13, labelled -> passes
#   0103 no "(#N)", GitHub maps it to nothing, so the queue branch's pr-14, not labelled -> still a finding
# Run by ci.yml's workflow-lint job.
set -uo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir -p "$dir/bin" "$dir/repo/web/drizzle"
cat > "$dir/bin/gh" << 'EOF'
#!/usr/bin/env bash
# gh api repos/o/r/commits/<sha>/pulls | repos/o/r/pulls/<n>, with --jq evaluated by jq on canned JSON.
path=$2 jq_expr=$4
case "$path" in
*/commits/*/pulls)
	sha=${path%/pulls}; sha=${sha##*/}
	if [ "$sha" = "$(cat "$FAKE_MAPPED_SHA")" ]; then echo '[{"number":13}]'; else echo '[]'; fi ;;
*/pulls/11 | */pulls/13) echo '{"labels":[{"name":"review"},{"name":"migration-contract"}]}' ;;
*/pulls/*) echo '{"labels":[{"name":"review"}]}' ;;
*) exit 1 ;;
esac | jq -r "$jq_expr"
EOF
chmod +x "$dir/bin/gh"
export PATH="$dir/bin:$PATH" FAKE_MAPPED_SHA="$dir/mapped" REPO=o/r HEAD_REF=refs/heads/gh-readonly-queue/main/pr-14-abc

cd "$dir/repo" || exit 1
git init -q -b main .
c() { git add -A && git -c user.name=t -c user.email=t@example.org commit -qm "$1"; }
echo base > README && c base
BASE_SHA=$(git rev-parse HEAD)
export BASE_SHA
echo 'ALTER TABLE t DROP COLUMN a;' > web/drizzle/0100_a.sql && c "drop a (#11)"
echo 'ALTER TABLE t DROP COLUMN b;' > web/drizzle/0101_b.sql && c "drop b (#12)"
echo 'ALTER TABLE t DROP COLUMN c;' > web/drizzle/0102_c.sql && c "drop c"
git rev-parse HEAD > "$dir/mapped"
echo 'ALTER TABLE t DROP COLUMN d;' > web/drizzle/0103_d.sql && c "drop d"

printf '%s\n' \
	"web/drizzle/0100_a.sql:1 ban-drop-column: dropping a column may break existing clients" \
	"web/drizzle/0101_b.sql:1 ban-drop-column: dropping a column may break existing clients" \
	"web/drizzle/0102_c.sql:1 ban-drop-column: dropping a column may break existing clients" \
	"web/drizzle/0103_d.sql:1 ban-drop-column: dropping a column may break existing clients" |
	"$root/.github/migrations-contract-filter.sh" > "$dir/kept" 2> "$dir/notes"
rc=$?

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }
check "the filter exits 0" '[ "$rc" = 0 ]'
check "a migration from a labelled pull request named by its squash commit passes" '! grep -q 0100_a "$dir/kept" && grep -q "0100_a.sql is from #11" "$dir/notes"'
check "a migration from an unlabelled pull request stays a finding" 'grep -q "^web/drizzle/0101_b.sql:1 ban-drop-column" "$dir/kept"'
check "a commit with no (#N) is traced through GitHub to its labelled pull request" '! grep -q 0102_c "$dir/kept" && grep -q "0102_c.sql is from #13" "$dir/notes"'
check "a commit GitHub maps to nothing falls back to the queue branch's unlabelled pull request" 'grep -q "^web/drizzle/0103_d.sql:1" "$dir/kept"'
check "exactly the two unlabelled findings are left" '[ "$(wc -l < "$dir/kept")" = 2 ]'
if [ "$failures" = 0 ]; then echo "all passed"; else
	sed 's/^/     /' "$dir/notes"
	exit 1
fi
