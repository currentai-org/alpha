#!/usr/bin/env bash
# The commit status one run of pr-review-open-model.yml ends with. Tested by outcome.test.sh next to it.
#
#   outcome.sh posted < comments.json   how many of PR-Agent's own comments are from this run (STARTED on)
#   outcome.sh status                   prints state=<none|pending|success|failure> and desc=<one line>
#
# `status` reads REVIEW, STATUS_NOW, STATUS_IF_POSTED and REASON, as decide.sh wrote them, HAS_KEY (1 when a
# model key is configured) and POSTED (1 when `posted` found a comment). A review that was due and did not
# happen, for want of a key or of an answer, is a failure: green means a review was posted.
set -uo pipefail

case "${1:-}" in
posted)
	# pr-review.yml's reviewer comments as github-actions[bot] too, at about the same time, so the author and
	# the time alone would count its comment as this review. PR-Agent puts this marker in its own.
	jq -s --arg since "$STARTED" '[.[][] | select(.user.login == "github-actions[bot]" and .updated_at >= $since
		and (.body | contains("<!-- pr-agent:review")) and (.body | startswith("<!-- pr-review -->") | not))] | length'
	;;
status)
	state=failure
	if [ "${REVIEW:-}" = no ]; then
		state=${STATUS_NOW:-none} desc=${REASON:-}
	elif [ "${REVIEW:-}" != yes ]; then
		desc="The run could not decide whether to review; the reason is in the Decide step's log"
	elif [ "${HAS_KEY:-}" != 1 ]; then
		desc="No model key configured, so nothing was reviewed"
	elif [ "${POSTED:-}" != 1 ]; then
		desc="No review was posted; the reason is in the Review step's log"
	else
		state=${STATUS_IF_POSTED:-pending} desc="Review posted"
		if [ "$state" = pending ]; then desc="Review posted; waits for approval from someone with write access"; fi
	fi
	printf 'state=%s\ndesc=%s\n' "$state" "$desc"
	;;
*)
	echo "usage: outcome.sh posted|status" >&2
	exit 2
	;;
esac
