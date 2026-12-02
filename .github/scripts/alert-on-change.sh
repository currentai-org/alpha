#!/usr/bin/env bash
# Post to the alerts channel only when a scheduled check changes state, so a standing failure posts
# once and its recovery posts once, instead of a message on every run.
#
# The previous state is the conclusion of the job with the same name in this workflow's latest
# earlier completed run on the same branch where that job ran (a skipped job is passed over, so two
# jobs in one workflow keep separate histories). A failure there means the check was already firing.
# When the history cannot be read, a firing check posts anyway: a duplicate alert beats a lost one.
#
#   JOB_NAME=<job name> STATE=ok|firing [WHAT='<one phrase>'] [FORCED='<input>'] .github/scripts/alert-on-change.sh
# FORCED names the dispatch input that made this run fail on purpose, to prove the alert fires; the post
# then says it is a test, so nobody reading the channel takes it for an incident.
# Needs GH_TOKEN with actions: read. Posts through tell-alerts.sh, so SLACK_ALERT_WEBHOOK and
# RUN_URL apply as they do there. Never fails the job.
set -u
gh_bin=${GH_BIN:-gh}
repo=${GITHUB_REPOSITORY:?}
run=${GITHUB_RUN_ID:?}
job=${JOB_NAME:?JOB_NAME is the job whose history decides}
state=${STATE:?STATE is ok or firing}
tell=${TELL_BIN:-$(dirname "$0")/tell-alerts.sh}

prev=unknown
if wid=$("$gh_bin" api "repos/$repo/actions/runs/$run" --jq .workflow_id 2>/dev/null) && [ -n "$wid" ]; then
	branch=$("$gh_bin" api "repos/$repo/actions/runs/$run" --jq .head_branch 2>/dev/null)
	ids=$("$gh_bin" api "repos/$repo/actions/workflows/$wid/runs?branch=${branch:-main}&status=completed&per_page=15" \
		--jq '.workflow_runs[].id' 2>/dev/null) || ids=""
	for id in $ids; do
		[ "$id" != "$run" ] || continue
		c=$("$gh_bin" api "repos/$repo/actions/runs/$id/jobs" --jq ".jobs[] | select(.name == \"$job\") | .conclusion" 2>/dev/null) || continue
		case "$c" in
			"" | skipped | cancelled) continue ;;
			failure) prev=firing ;;
			*) prev=ok ;;
		esac
		break
	done
fi
echo "$job: now $state, before $prev"

if [ "$state" = firing ] && [ "$prev" != firing ]; then
	msg="$job is failing: ${WHAT:-see the run}."
	[ -z "${FORCED:-}" ] || msg="Test, not an incident: dispatched with ${FORCED}. $msg"
	"$tell" "$msg"
elif [ "$state" = ok ] && [ "$prev" = firing ]; then
	"$tell" "$job has recovered."
fi
exit 0
