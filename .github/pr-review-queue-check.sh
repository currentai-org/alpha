#!/usr/bin/env bash
# pr-review.yml's merge queue step. A batch may hold several pull requests, so its diff matches no single
# review: instead each pull request in the batch must carry a Code review check run that completed green on
# its current head. A push without the `review` label is not reviewed, so a head with no review of its own
# falls back to the newest review on an earlier head of the same pull request, one a rebase or force-push
# replaced included, but only when the author has write access; anyone else's unreviewed head fails the
# batch. A head no review key could read, Dependabot's included, fails too, unless someone with write
# access approved it.
# As on the pull request, a failure is a warning unless PR_REVIEW_ENFORCE is true.
# Env: GH_TOKEN, REPO, BASE_SHA, HEAD_SHA, HEAD_REF, ENFORCE.
set -euo pipefail

level=warning
[ "${ENFORCE:-}" = true ] && level=error
fail() {
	echo "::$level::$1"
	[ "$level" = error ] && exit 1
	exit 0
}

prs=$("$(dirname "$0")/merge-queue-prs.sh")
[ -n "$prs" ] || fail "No open pull request found in this batch, so no review could be matched to it."

# The newest Code review run on one commit, as "<conclusion> <run id> <annotation count>", or "none 0 0". The check
# has two names: its own, and the one it gets when a workflow calls it. A skipped run is no review, and it does
# not hide an earlier one: adding any other label starts a run the job skips. A failed read prints nothing, which
# no caller takes for a review.
review_at() {
	local name runs
	runs=$(for name in Code%20review Code%20review%20%2F%20Code%20review; do
		gh api "repos/$REPO/commits/$1/check-runs?check_name=$name&filter=all" \
			--jq '.check_runs[] | select(.status == "completed" and .conclusion != "skipped") | "\(.completed_at) \(.conclusion) \(.id) \(.output.annotations_count // 0)"' || exit 1
		sleep 1
	done) || return 1
	[ -n "$runs" ] || { echo "none 0 0"; return; }
	sort <<< "$runs" | tail -n 1 | cut -d ' ' -f 2-
}

unreviewed=()
for pr in $prs; do
	read -r head author head_ref < <(gh api "repos/$REPO/pulls/$pr" --jq '"\(.head.sha) \(.user.login) \(.head.ref)"')
	sleep 1
	read -r verdict run_id notes <<< "$(review_at "$head")"
	# No review on this head: a push without the review label. For an author with write access, the newest
	# earlier head that was reviewed stands in, whatever its verdict, so a blocking review is never stepped
	# over to an older green one. Dependabot is left out: its later pushes can bring in a newer release.
	from=""
	if [ "$verdict" = none ] && [ "$author" != "dependabot[bot]" ]; then
		case "$(gh api "repos/$REPO/collaborators/$author/permission" --jq .permission 2> /dev/null || true)" in
			admin | maintain | write)
				sleep 1
				# Earlier heads come from this pull request's own Code review workflow runs, newest first. The pull
				# request's commit list would lose them: a rebase or force-push leaves only the new commits there.
				# Both workflow files count: the review's own, and the one that calls it.
				earlier=$(gh api -X GET "repos/$REPO/actions/runs" -f event=pull_request -f branch="$head_ref" -f per_page=100 --paginate \
					--jq ".workflow_runs[] | select((.path | test(\"/(pr|code)-review.yml\")) and any(.pull_requests[]; .number == $pr)) | .head_sha" |
					awk -v h="$head" '$0 != h && !seen[$0]++')
				sleep 1
				for sha in $earlier; do
					read -r verdict run_id notes <<< "$(review_at "$sha")"
					if [ "$verdict" != none ]; then
						from=" (reviewed at ${sha:0:12}; later pushes were not re-reviewed)"
						break
					fi
				done
				;;
		esac
		sleep 1
	fi
	# A run with no review key (a fork's pull request, or Dependabot's, which get no Actions secrets) ends
	# green with the notice titled "Code review did not run" (written by the no-key step in
	# workflows/pr-review.yml; the two titles must match). That head was never read, so it passes only with
	# an approval on this head from someone with write access. The
	# titles are read into a variable first: piping gh into grep -q under pipefail can end in SIGPIPE,
	# which would turn a match into a miss and let the head through.
	titles=""
	if [ "$verdict" = success ] && [ "$notes" -gt 0 ]; then
		titles=$(gh api "repos/$REPO/check-runs/$run_id/annotations" --jq '.[].title')
		sleep 1
	fi
	if grep -qx 'Code review did not run' <<< "$titles"; then
		verdict="not run, no review key"
		approvers=$(gh api "repos/$REPO/pulls/$pr/reviews" --paginate \
			--jq ".[] | select(.state == \"APPROVED\" and .commit_id == \"$head\") | .user.login")
		sleep 1
		for who in $approvers; do
			case "$(gh api "repos/$REPO/collaborators/$who/permission" --jq .permission)" in
				admin | maintain | write) verdict=success ;;
			esac
			sleep 1
			[ "$verdict" = success ] && break
		done
	fi
	echo "#$pr at ${head:0:12}: Code review $verdict$from"
	[ "$verdict" = success ] || unreviewed+=("#$pr (${head:0:12}: $verdict)")
done

if [ "${#unreviewed[@]}" -gt 0 ]; then
	list=$(printf '%s, ' "${unreviewed[@]}")
	fail "Code review did not finish green on the current head of ${list%, }. Add the review label to review that head, or remove it and add it again if it is already on; a fork's head no key could review needs an approval on it from someone with write access."
fi
echo "Every pull request in this batch has a review the queue accepts."
