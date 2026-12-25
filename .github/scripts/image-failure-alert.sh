#!/usr/bin/env bash
# Posts one line to the alerts channel when image.yml's run RUN_ID ended any way but success, naming the tag
# and the first jobs and steps it stopped at. A run that timed out, was cancelled or never started counts: none
# of them published the image. Run by image-failure-alert.yml; tested by image-failure-alert.test.sh.
#   RUN_ID=<run id> [DISPATCHED=true] GITHUB_REPOSITORY=<owner/repo> .github/scripts/image-failure-alert.sh
# GH_BIN and TELL_BIN stand in for gh and tell-alerts.sh in the tests.
set -euo pipefail
gh=${GH_BIN:-gh}
tell=${TELL_BIN:-$(dirname "$0")/tell-alerts.sh}

run=$("$gh" api "repos/$GITHUB_REPOSITORY/actions/runs/$RUN_ID")
path=$(jq -r .path <<< "$run")
# The path and not the name: a run that never started can carry the file's path as its name.
case "$path" in
.github/workflows/image.yml | .github/workflows/image.yml@*) ;;
*)
	echo "::error::run $RUN_ID is $path, not image.yml"
	exit 1
	;;
esac
conclusion=$(jq -r .conclusion <<< "$run")
ref=$(jq -r .head_branch <<< "$run")
RUN_URL=$(jq -r .html_url <<< "$run")
export RUN_URL
case "$conclusion" in
success | null)
	echo "run $RUN_ID for $ref concluded $conclusion: nothing to post" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
	exit 0
	;;
failure) how="failed to publish" ;;
timed_out) how="did not publish: its build timed out" ;;
cancelled) how="did not publish: its build was cancelled or ran past its time limit" ;;
startup_failure) how="did not publish: its build never started" ;;
*) how="did not publish: its build ended $conclusion" ;;
esac
# A job that timed out can list the step it was on as cancelled or timed out.
stopped=$("$gh" api --paginate "repos/$GITHUB_REPOSITORY/actions/runs/$RUN_ID/jobs?filter=latest" |
	jq -r 'def bad: .conclusion == "failure" or .conclusion == "timed_out" or .conclusion == "cancelled";
		.jobs[] | select(bad) | "\(.name): \([.steps[]? | select(bad) | .name][0] // "no step named")"' |
	awk 'NR <= 3' | paste -sd ';' | sed 's/;/; /g') || stopped=""
msg="The image for $ref $how, so its GitHub release stays a draft. Stopped at ${stopped:-a job that named no step}."
[ "${DISPATCHED:-}" != true ] || msg="Test, not an incident: dispatched for an earlier run. $msg"
"$tell" "$msg"
