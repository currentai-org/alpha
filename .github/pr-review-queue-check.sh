#!/usr/bin/env bash
# pr-review.yml's merge queue step. A batch may hold several pull requests, so its diff matches no single
# review: instead each pull request in the batch must carry a Code review check run that completed green on
# its current head. A push without the `review` label is not reviewed, so a head with no review of its own
# falls back to the newest review on an earlier head of the same pull request, one a rebase or force-push
# replaced included, but only when the author has write access; anyone else's unreviewed head fails the
# batch. A head no review key could read fails too, unless it is Dependabot's or someone with write access
# approved it.
# As on the pull request, a failure is a warning unless PR_REVIEW_ENFORCE is true.
# Env: GH_TOKEN, REPO, BASE_SHA, HEAD_SHA, ENFORCE.
set -euo pipefail

level=warning
[ "${ENFORCE:-}" = true ] && level=error
fail() {
	echo "::$level::$1"
	[ "$level" = error ] && exit 1
	exit 0
}

# The queue writes each pull request as a new squash commit, which GitHub may not yet map back to its pull
# request, so the batch's pull requests are read three ways and joined: the commit's pull requests, the
# "(#N)" a squash commit's subject ends with, and the pr-N in the queue branch's name (HEAD_REF, which arrives as refs/heads/…). Only those
# still open, as every pull request in a batch is, count.
candidates=$(
	gh api "repos/$REPO/compare/$BASE_SHA...$HEAD_SHA" --paginate --jq '.commits[] | "\(.sha) \(.commit.message | split("\n")[0])"' |
		while read -r sha subject; do
			gh api "repos/$REPO/commits/$sha/pulls" --jq '.[].number'
			sed -nE 's/.*\(#([0-9]+)\)$/\1/p' <<< "$subject"
			sleep 1
		done
	sed -nE 's#^(refs/heads/)?gh-readonly-queue/[^/]+/pr-([0-9]+)-.*#\2#p' <<< "${HEAD_REF:-}"
)
prs=""
while read -r pr; do
	[ -n "$pr" ] || continue
	[ "$(gh api "repos/$REPO/pulls/$pr" --jq .state)" = open ] && prs="$prs $pr"
	sleep 1
done <<< "$(sort -un <<< "$candidates")"
[ -n "$prs" ] || fail "No open pull request found in this batch, so no review could be matched to it."

# The newest Code review run on one commit, as "<conclusion> <run id> <annotation count>", or "none 0 0". A
# skipped run is no review, and it does not hide an earlier one: adding any other label starts a run the
# job skips.
review_at() {
	gh api "repos/$REPO/commits/$1/check-runs?check_name=Code%20review&filter=all" \
		--jq '[.check_runs[] | select(.status == "completed" and .conclusion != "skipped")] | sort_by(.completed_at) | last | "\(.conclusion // "none") \(.id // 0) \(.output.annotations_count // 0)"'
	sleep 1
}

unreviewed=()
for pr in $prs; do
	read -r head author head_ref < <(gh api "repos/$REPO/pulls/$pr" --jq '"\(.head.sha) \(.user.login) \(.head.ref)"')
	sleep 1
	read -r verdict run_id notes <<< "$(review_at "$head")"
	# No review on this head: a push without the review label. For an author with write access, the newest
	# earlier head that was reviewed stands in, whatever its verdict, so a blocking review is never stepped
	# over to an older green one. Dependabot is left out: its heads are never read by a key anyway.
	from=""
	if [ "$verdict" = none ] && [ "$author" != "dependabot[bot]" ]; then
		case "$(gh api "repos/$REPO/collaborators/$author/permission" --jq .permission 2> /dev/null || true)" in
			admin | maintain | write)
				sleep 1
				# Earlier heads come from this pull request's own Code review workflow runs, newest first. The pull
				# request's commit list would lose them: a rebase or force-push leaves only the new commits there.
				earlier=$(gh api -X GET "repos/$REPO/actions/workflows/pr-review.yml/runs" -f event=pull_request -f branch="$head_ref" -f per_page=100 --paginate \
					--jq "[.workflow_runs[] | select(any(.pull_requests[]; .number == $pr)) | .head_sha] | .[]" | awk -v h="$head" '$0 != h && !seen[$0]++')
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
	# workflows/pr-review.yml; the two titles must match). That head was never read, so it passes only as
	# a Dependabot pull request or with an approval on this head from someone with write access. The
	# titles are read into a variable first: piping gh into grep -q under pipefail can end in SIGPIPE,
	# which would turn a match into a miss and let the head through.
	titles=""
	if [ "$verdict" = success ] && [ "$notes" -gt 0 ]; then
		titles=$(gh api "repos/$REPO/check-runs/$run_id/annotations" --jq '.[].title')
		sleep 1
	fi
	if grep -qx 'Code review did not run' <<< "$titles"; then
		verdict="not run, no review key"
		if [ "$author" = "dependabot[bot]" ]; then
			verdict=success
		else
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
	fi
	echo "#$pr at ${head:0:12}: Code review $verdict$from"
	[ "$verdict" = success ] || unreviewed+=("#$pr (${head:0:12}: $verdict)")
done

if [ "${#unreviewed[@]}" -gt 0 ]; then
	list=$(printf '%s, ' "${unreviewed[@]}")
	fail "Code review did not finish green on the current head of ${list%, }. Add the review label to review that head; a head no key could review needs an approval on it from someone with write access."
fi
echo "Every pull request in this batch has a review the queue accepts."
