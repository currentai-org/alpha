#!/usr/bin/env bash
# Checks queue.sh: a batch is green only when the newest Open-model review status on every head is a success that
# a workflow set. gh is a stub that answers from files. Run by ci.yml's workflow-lint job.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0

mkdir "$work/bin"
cat >"$work/bin/gh" <<'EOF'
#!/usr/bin/env bash
# gh api PATH [--paginate] --jq FILTER: the file PATH names, / and ? made _, through FILTER.
file="$FIXTURES/$(tr '/?' '__' <<< "$2")"
[ -f "$file" ] || { echo "no fixture: $2" >&2; exit 1; }
while [ "$1" != --jq ]; do shift; done
jq -r "$2" "$file"
EOF
chmod +x "$work/bin/gh"

# batch STATUSES...: the fixtures for a batch of one pull request (#7) a status list; each status is STATE:LOGIN.
put() { cat >"$work/fix/$(tr '/?' '__' <<< "$1")"; }
batch() {
	local n=7 spec status
	rm -rf "$work/fix" && mkdir "$work/fix"
	: >"$work/commits"
	for spec in "$@"; do
		jq -nc --arg s "c$n" --arg m "fix: a thing (#$n)" '{sha: $s, commit: {message: $m}}' >>"$work/commits"
		echo '[]' | put "repos/o/r/commits/c$n/pulls"
		jq -n --arg h "head$n" '{state: "open", head: {sha: $h}}' | put "repos/o/r/pulls/$n"
		for status in $spec; do
			jq -nc --arg s "${status%%:*}" --arg l "${status#*:}" '{context: "Open-model review", state: $s, creator: {login: $l}}'
		done | jq -s . | put "repos/o/r/commits/head$n/statuses?per_page=100"
		n=$((n + 1))
	done
	jq -s '{commits: .}' "$work/commits" | put "repos/o/r/compare/base...group"
}
# check WANT NAME: runs queue.sh on the batch and compares how it ended.
check() {
	local got=green
	env -i PATH="$work/bin:$PATH" FIXTURES="$work/fix" GH_PAUSE=0 REPO=o/r BASE_SHA=base HEAD_SHA=group \
		HEAD_REF="${ref:-}" "$here/queue.sh" >"$work/out" 2>&1 || got=red
	if [ "$got" = "$1" ]; then
		echo "ok   $2"
	else
		echo "FAIL $2: $(cat "$work/out")"
		failures=$((failures + 1))
	fi
}
bot='github-actions[bot]'

batch "success:$bot"
check green "a head with a passing review passes"
batch "failure:$bot"
check red "a head whose review failed is red"
batch "pending:$bot"
check red "a head whose review is still running, or waits for approval, is red"
batch ""
check red "a head with no review is red"
batch "failure:$bot success:$bot"
check red "the newest status is the one that counts"
batch "success:someone"
check red "a status a person set does not count"
batch "success:$bot" "success:$bot"
check green "a batch whose heads all passed passes"
batch "success:$bot" "failure:$bot"
check red "one head without a passing review makes the batch red"
grep -q '#8' "$work/out" || { echo "FAIL the red batch names the pull request at fault"; failures=$((failures + 1)); }
batch "success:$bot"
rm "$work/fix/repos_o_r_commits_head7_statuses_per_page=100"
check red "a status that cannot be read is red"
batch "success:$bot"
jq -n '{commits: []}' | put "repos/o/r/compare/base...group"
check red "a batch whose pull request cannot be found is red"
ref=refs/heads/gh-readonly-queue/main/pr-7-base check green "the queue branch's name finds the pull request"

[ "$failures" = 0 ] || { echo "$failures failed"; exit 1; }
