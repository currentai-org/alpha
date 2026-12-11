#!/usr/bin/env bash
# shellcheck disable=SC2016 # the check strings and the stand-in body expand later, where they run
# Checks image-failure-alert.sh posts for every way a release image can fail to publish, and never for a pass.
# A stand-in for `gh` serves one run and its jobs, and a stand-in for tell-alerts.sh records each post. Run by
# ci.yml's workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cat > "$dir/gh" <<'EOF'
#!/usr/bin/env bash
case "$*" in
	*/actions/runs/5/jobs*) [ ! -e "$FAKE/nojobs" ] || exit 1; cat "$FAKE/jobs" ;;
	*/actions/runs/5) cat "$FAKE/run" ;;
esac
EOF
printf '#!/usr/bin/env bash\necho "$1 $RUN_URL" >> "$FAKE/posts"\n' > "$dir/tell"
chmod +x "$dir/gh" "$dir/tell"
export FAKE=$dir GH_BIN=$dir/gh TELL_BIN=$dir/tell GITHUB_REPOSITORY=example/repo RUN_ID=5

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }
# alert CONCLUSION JOBS [PATH]: run the script on a run that ended so.
alert() {
	rm -f "$dir/posts"
	jq -n --arg c "$1" --arg p "${3:-.github/workflows/image.yml}" \
		'{conclusion: $c, path: $p, name: "Publish image", head_branch: "v1.2.3", html_url: "https://example.test/5"}' > "$dir/run"
	printf '%s' "$2" > "$dir/jobs"
	.github/scripts/image-failure-alert.sh > /dev/null 2>&1
}
posts() { if [ -e "$dir/posts" ]; then wc -l < "$dir/posts"; else echo 0; fi; }
said() { grep -qF "$1" "$dir/posts"; }
none='{"jobs":[]}'
# job CONCLUSION STEP-CONCLUSION: a run's jobs, one that passed and a build that ended so on its Scan step.
job() {
	jq -n --arg j "$1" --arg s "$2" '{jobs: [{name: "publish", conclusion: "success", steps: []},
		{name: "build", conclusion: $j, steps: [{name: "Checkout", conclusion: "success"}, {name: "Scan", conclusion: $s}]}]}'
}

alert success "$none"
check "an image that published posts nothing" '[ "$(posts)" = 0 ]'
alert failure "$(job failure failure)"
check "a failed build posts once, naming the tag, job, step and run" '[ "$(posts)" = 1 ] && said "The image for v1.2.3 failed to publish" && said "Stopped at build: Scan." && said "https://example.test/5"'
alert timed_out "$(job timed_out cancelled)"
check "a build that timed out posts, naming where it stopped" '[ "$(posts)" = 1 ] && said "timed out" && said "Stopped at build: Scan."'
alert cancelled "$(job cancelled cancelled)"
check "a build GitHub ended as cancelled posts" '[ "$(posts)" = 1 ] && said "cancelled or ran past its time limit" && said "Stopped at build: Scan."'
alert startup_failure "$none"
check "a build that never started posts" '[ "$(posts)" = 1 ] && said "never started" && said "a job that named no step"'
alert some_new_ending "$none"
check "an ending GitHub adds later posts" '[ "$(posts)" = 1 ]'
touch "$dir/nojobs"
alert failure "$none"
rm "$dir/nojobs"
check "a failed build posts when its jobs cannot be read" '[ "$(posts)" = 1 ]'
alert failure "$none" .github/workflows/ci.yml
check "another workflow's run posts nothing" '[ "$(posts)" = 0 ]'
DISPATCHED=true alert failure "$none"
check "a dispatched test says it is one" '[ "$(posts)" = 1 ] && said "Test, not an incident"'
DISPATCHED=true alert success "$none"
check "a dispatched test of a passing run posts nothing" '[ "$(posts)" = 0 ]'
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; exit 1; }
echo "all cases pass"
