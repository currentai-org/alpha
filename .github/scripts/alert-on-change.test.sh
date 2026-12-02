#!/usr/bin/env bash
# shellcheck disable=SC2016 # the check strings and the stand-in body expand later, where they run
# Checks alert-on-change.sh posts only when a check changes state. A stand-in for `gh` serves the job's
# history and a stand-in for tell-alerts.sh records each post. Run by ci.yml's
# workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

# The stand-in answers the three reads the script makes, from files in $dir: run 100 is this run,
# runs 99 and 98 are earlier, and jobs.<id> holds that run's conclusion for the job, if it ran.
cat > "$dir/gh" <<'EOF'
#!/usr/bin/env bash
[ -e "$FAKE/broken" ] && exit 1
case "$2" in
	*/actions/runs/100) case "$4" in .workflow_id) echo 7 ;; .head_branch) echo main ;; esac ;;
	*/workflows/7/runs*) printf '100\n99\n98\n' ;;
	*/runs/*/jobs) id=${2%/jobs}; id=${id##*/}; cat "$FAKE/jobs.$id" 2>/dev/null ;;
esac
EOF
printf '#!/usr/bin/env bash\necho "$1" >> "$FAKE/posts"\n' > "$dir/tell"
chmod +x "$dir/gh" "$dir/tell"
export FAKE=$dir GH_BIN=$dir/gh TELL_BIN=$dir/tell GITHUB_REPOSITORY=example/repo GITHUB_RUN_ID=100 JOB_NAME="Wobble check"

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }
# history STATE CONCLUSION-OF-99 [CONCLUSION-OF-98]: set the history, run the script, count posts.
history() {
	rm -f "$dir/posts" "$dir/jobs.99" "$dir/jobs.98" "$dir/broken"
	[ -z "$2" ] || echo "$2" > "$dir/jobs.99"
	[ -z "${3:-}" ] || echo "$3" > "$dir/jobs.98"
	STATE=$1 WHAT="the wobble fell over" .github/scripts/alert-on-change.sh > /dev/null
}
posts() { [ -e "$dir/posts" ] && wc -l < "$dir/posts" || echo 0; }

history firing success
check "a check that starts failing posts once" '[ "$(posts)" = 1 ] && grep -q "Wobble check is failing: the wobble fell over" "$dir/posts"'
history firing failure
check "a check already failing posts nothing" '[ "$(posts)" = 0 ]'
history ok failure
check "a recovery posts once" '[ "$(posts)" = 1 ] && grep -q "Wobble check has recovered" "$dir/posts"'
history ok success
check "a check that stays green posts nothing" '[ "$(posts)" = 0 ]'
history firing skipped failure
check "a run where the job was skipped is passed over" '[ "$(posts)" = 0 ]'
history firing "" success
check "a run without the job is passed over" '[ "$(posts)" = 1 ]'
rm -f "$dir/posts" "$dir/jobs.98"; echo success > "$dir/jobs.99"
STATE=firing WHAT="the wobble fell over" FORCED="expect=keyword" .github/scripts/alert-on-change.sh > /dev/null
check "a forced failure says it is a test" '[ "$(posts)" = 1 ] && grep -q "^Test, not an incident: dispatched with expect=keyword. Wobble check is failing: the wobble fell over" "$dir/posts"'
rm -f "$dir/posts"; touch "$dir/broken"
STATE=firing .github/scripts/alert-on-change.sh > /dev/null
check "a failing check posts when its history cannot be read" '[ "$(posts)" = 1 ]'
rm -f "$dir/posts"
STATE=ok .github/scripts/alert-on-change.sh > /dev/null
check "a green check with unreadable history posts nothing" '[ "$(posts)" = 0 ]'
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; exit 1; }
echo "all cases pass"
