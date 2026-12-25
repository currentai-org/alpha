#!/usr/bin/env bash
# Reads, through the GitHub API, what decide.sh needs about the pull request one run of
# pr-review-request.yml was for, then runs decide.sh. Called by .github/workflows/pr-review-open-model.yml.
# Nothing here comes from the pull request's own files: a fork's run is the fork's copy of the request
# workflow, so only the API's answers are trusted.
#
# Input, as environment variables: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_OUTPUT, HEAD_SHA (the run's head),
# EVENT (pull_request or pull_request_review), SAME_REPO_PR (the run's pull request when GitHub names one,
# which it does only for a branch of this repository), HEAD_OWNER and HEAD_BRANCH (the run's head).
# Output: number=<pull request> and decide.sh's lines, appended to $GITHUB_OUTPUT. A failed permission
# lookup reads as no write access.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo="$GITHUB_REPOSITORY"

pr="${SAME_REPO_PR:-}"
if [ -z "$pr" ]; then
	pr="$(gh api -X GET "repos/$repo/pulls" -f state=open -f head="$HEAD_OWNER:$HEAD_BRANCH" --jq '.[0].number // empty')" || pr=""
fi
if ! [[ "$pr" =~ ^[0-9]+$ ]]; then
	echo "::notice title=Open-model review::no open pull request for this run's head; nothing to do"
	exit 0
fi
echo "number=$pr" >> "$GITHUB_OUTPUT"

pr_json="$(gh api "repos/$repo/pulls/$pr")" || { echo "::error::could not read pull request $pr"; exit 1; }
perm() { gh api "repos/$repo/collaborators/$1/permission" --jq .permission 2> /dev/null || true; }

author="$(jq -r .user.login <<< "$pr_json")"
# Who added review-ok last, and when.
read -r labeler labeled_at < <(gh api --paginate --slurp "repos/$repo/issues/$pr/events" \
	| jq -r '[.[][] | select(.event == "labeled" and .label.name == "review-ok")] | last | "\(.actor.login // "") \(.created_at // "")"')
# When GitHub first saw the head commit: its first run of the request workflow, which GitHub creates on the
# push even while a fork's run waits for approval. A fork cannot set this time.
head_seen="$(gh api -X GET "repos/$repo/actions/runs" -f head_sha="$HEAD_SHA" -f per_page=100 \
	--jq '[.workflow_runs[] | select(.path == ".github/workflows/pr-review-request.yml") | .created_at] | min // empty')" || head_seen=""
# The head's own "Open-model review" status, newest first; empty when it has none.
HEAD_STATUS="$(gh api "repos/$repo/commits/$HEAD_SHA/statuses" \
	--jq '[.[] | select(.context == "Open-model review")][0].state // empty')" || HEAD_STATUS=""
LABEL_AFTER_HEAD=false
# ISO-8601 UTC times compare as strings.
if [ -n "$labeled_at" ] && [ -n "$head_seen" ] && [[ ! "$labeled_at" < "$head_seen" ]]; then LABEL_AFTER_HEAD=true; fi
# Each reviewer's newest decision on the head commit; an approval counts from someone with write access.
approvers="$(gh api --paginate --slurp "repos/$repo/pulls/$pr/reviews" \
	| jq -r --arg sha "$HEAD_SHA" '[.[][] | select(.commit_id == $sha and (.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED"))]
		| group_by(.user.login) | map(last) | map(select(.state == "APPROVED") | .user.login) | .[]')"
approved=false
for u in $approvers; do
	case "$(perm "$u")" in admin | maintain | write) approved=true ;; esac
	sleep 1
done

HEAD_MATCHES="$(jq -r --arg sha "$HEAD_SHA" '.head.sha == $sha' <<< "$pr_json")"
DRAFT="$(jq -r .draft <<< "$pr_json")"
FORK="$(jq -r --arg r "$repo" '.head.repo.full_name != $r' <<< "$pr_json")"
HAS_LABEL="$(jq -r '[.labels[].name] | index("review-ok") != null' <<< "$pr_json")"
AUTHOR_PERMISSION="$(perm "$author")"
LABELER_PERMISSION=""
if [ -n "$labeler" ]; then LABELER_PERMISSION="$(perm "$labeler")"; fi
WRITER_APPROVED="$approved"
# A list that can't be read counts as more than the lockfile, so the model still runs.
LOCKFILE_ONLY="$(gh api --paginate --slurp "repos/$repo/pulls/$pr/files?per_page=100" \
	| jq -r '[.[][].filename] == ["pnpm-lock.yaml"]')" || LOCKFILE_ONLY=false
export EVENT HEAD_MATCHES DRAFT FORK HAS_LABEL AUTHOR_PERMISSION LABELER_PERMISSION WRITER_APPROVED HEAD_STATUS LABEL_AFTER_HEAD LOCKFILE_ONLY

echo "pull request $pr, event $EVENT, fork $FORK, head matches $HEAD_MATCHES, head status ${HEAD_STATUS:-none}," \
	"author permission ${AUTHOR_PERMISSION:-unknown}, review-ok $HAS_LABEL (last added at ${labeled_at:-never} by someone with" \
	"${LABELER_PERMISSION:-no} access; head first seen ${head_seen:-unknown}), writer approved $approved, only the lockfile changed ${LOCKFILE_ONLY:-unknown}"
"$here/decide.sh"
