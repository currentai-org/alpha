#!/usr/bin/env bash
# Replays the open-model reviewer over the last COUNT pull requests merged into main and over the planted defects in
# replay/planted.tsv, and counts the reviews that raise a finding. PR-Agent runs in its local mode: it reviews the diff
# between two commits of this checkout and writes the review to a file, so nothing is posted on any pull request and
# no pull request's code runs. Each merged pull request is its squash commit against that commit's parent.
#
# Usage: replay.sh OUT_DIR [COUNT]
# Run from a checkout of main with full history. The model settings come from the environment, under the same names
# pr-review-open-model.yml's Review step sets (OPENAI__*, CONFIG__*, LITELLM__*, PR_REVIEWER__*); every one that is
# set is passed to PR-Agent. Writes OUT_DIR/reviews/NAME.md, OUT_DIR/logs/NAME.log and OUT_DIR/summary.tsv, and prints
# the counts. It ends 0 whatever the reviews say; a review that never finished is counted as unknown.
set -euo pipefail

out=$(mkdir -p "$1" && cd "$1" && pwd)
count=${2:-30}
here=$(cd "$(dirname "$0")" && pwd)
root=$(git rev-parse --show-toplevel)
# pragent/pr-agent:0.50.0-github_action, the image pr-review-open-model.yml runs.
image=pragent/pr-agent@sha256:548e894a88071180832b2f4233f734d0acd0db1a879e2fcbaa70bac8b8372ebe
# shellcheck source=SCRIPTDIR/replay-grade.sh
. "$here/replay-grade.sh"

mkdir -p "$out/reviews" "$out/logs"
work=$(mktemp -d)
trap 'git -C "$root" worktree prune; rm -rf "$work"' EXIT

settings=()
while IFS= read -r name; do settings+=(-e "$name"); done < <(compgen -e | grep -E '^(OPENAI|CONFIG|LITELLM|PR_REVIEWER)__' || true)

printf 'name\tkind\tflagged\tserious\tseconds\n' >"$out/summary.tsv"

# review NAME KIND HEAD BASE: reviews HEAD against BASE and records the result.
review() {
	local name=$1 kind=$2 head=$3 base=$4 w started
	w=$work/$name
	git -C "$root" worktree add -q --detach "$w" "$head"
	git -C "$root" branch -f "replay-base-$name" "$base" >/dev/null
	started=$(date +%s)
	# Mounting the repository and the worktree at their host paths keeps the worktree's .git file valid inside the
	# container, which runs as root over files the runner owns.
	docker run --rm \
		-v "$root:$root" -v "$work:$work" -v "$out:$out" -w "$w" \
		"${settings[@]}" \
		-e CONFIG__GIT_PROVIDER=local -e LOCAL__REVIEW_PATH="$out/reviews/$name.md" \
		-e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*' \
		--entrypoint python "$image" /app/pr_agent/cli.py --pr_url="replay-base-$name" review \
		</dev/null >"$out/logs/$name.log" 2>&1 || echo "PR-Agent ended $? for $name" >>"$out/logs/$name.log"
	printf '%s\t%s\t%s\t%s\t%s\n' "$name" "$kind" "$(flagged "$out/reviews/$name.md")" \
		"$(serious "$out/reviews/$name.md")" "$(($(date +%s) - started))" >>"$out/summary.tsv"
	git -C "$root" worktree remove --force "$w"
	git -C "$root" branch -D "replay-base-$name" >/dev/null
}

docker pull -q "$image" >/dev/null

# The last COUNT squash merges on main's first-parent line whose subject ends in a pull request number.
git -C "$root" log --first-parent --format='%H %s' HEAD |
	sed -n -E 's/^([0-9a-f]{40}) .*\(#([0-9]+)\)$/\1 \2/p' | awk -v n="$count" 'NR <= n' >"$work/merged"
while read -r sha pr; do
	review "pr-$pr" merged "$sha" "$sha^"
done <"$work/merged"

while IFS=$'\t' read -r name base message _; do
	case $name in '#'* | '') continue ;; esac
	git -C "$root" worktree add -q --detach "$work/plant-$name" "$base"
	git -C "$work/plant-$name" apply "$here/replay/planted/$name.patch"
	git -C "$work/plant-$name" -c user.name=replay -c user.email=replay@invalid commit -q -a -m "$message"
	head=$(git -C "$work/plant-$name" rev-parse HEAD)
	git -C "$root" worktree remove --force "$work/plant-$name"
	review "planted-$name" planted "$head" "$base"
done <"$here/replay/planted.tsv"

awk -F'\t' 'NR > 1 { n[$2]++; if ($3 == "yes") y[$2]++; if ($3 == "unknown") u[$2]++; if ($4 + 0 > 0) s[$2]++ }
	END {
		printf "merged pull requests: %d reviewed, %d with a finding, %d with a serious one, %d unknown\n", n["merged"], y["merged"], s["merged"], u["merged"]
		printf "planted defects: %d reviewed, %d with a finding, %d with a serious one, %d unknown\n", n["planted"], y["planted"], s["planted"], u["planted"]
	}' "$out/summary.tsv"
