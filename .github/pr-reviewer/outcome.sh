#!/usr/bin/env bash
# The commit status one run of pr-review-open-model.yml ends with. Tested by outcome.test.sh next to it.
#
#   outcome.sh posted < comments.json   how many of PR-Agent's own comments are from this run (STARTED on)
#   outcome.sh serious < comments.json  how many findings that comment has on HEAD_SHA that the model didn't call minor
#   outcome.sh status                   prints state=<none|pending|success|failure> and desc=<one line>
#
# `status` reads REVIEW, STATUS_NOW, STATUS_IF_POSTED and REASON, as decide.sh wrote them, HAS_KEY (1 when a
# model key is configured), POSTED (1 when `posted` found a comment), SERIOUS (what `serious` printed) and
# FALLBACK (1 when the fallback model wrote the review: its serious findings are named and fail nothing).
# A review that was due and did not happen, for want
# of a key or of an answer, is a failure: green means a review was posted, or that its line says why none was due.
set -uo pipefail

# jq's test for PR-Agent's own comment from this run.
# shellcheck disable=SC2016 # $since is jq's
own='.user.login == "github-actions[bot]" and .updated_at >= $since
	and (.body | contains("<!-- pr-agent:review")) and (.body | startswith("<!-- pr-review -->") | not)'

case "${1:-}" in
posted)
	# pr-review.yml's reviewer comments as github-actions[bot] too, at about the same time, so the author and
	# the time alone would count its comment as this review. PR-Agent puts this marker in its own.
	jq -s --arg since "$STARTED" "[.[][] | select($own)] | length"
	;;
serious)
	# PR-Agent keeps its findings as JSON on the line after its state marker. A finding counts while it is active
	# and was seen on this head, unless the model's title for it starts with "Minor". One with neither word counts,
	# so a model that forgets the label hides nothing. A comment that lists findings with no readable state, or
	# a security concern beside no counted finding, counts as one.
	# shellcheck disable=SC2016 # the single-quoted part is jq's
	jq -s --arg since "$STARTED" --arg head "$HEAD_SHA" "[.[][] | select($own) | .body]"' | map(
		. as $body
		| split("\n") as $l
		| ([$l | to_entries[] | select(.value == "<!-- pr-agent-review-state:v1") | .key] | last) as $at
		| (if $at == null then null else ($l[$at + 1] | try fromjson catch null) end) as $state
		| if $state != null then
			[$state.findings[] | select(.state == "ACTIVE" and .last_seen_head_sha == $head
				and (.body | test("^\\*\\*Minor\\b"; "i") | not))] | length
		elif $body | contains("Recommended focus areas for review") then 1
		else 0 end
		| if . == 0 and ($body | contains("<strong>Security concerns</strong>")) then 1 else . end) | add // 0'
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
		if [ "${FALLBACK:-}" = 1 ]; then desc="Review posted by the fallback model, not the main one"; fi
		if [ "$state" = pending ]; then desc="$desc; waits for approval from someone with write access"; fi
		case "${SERIOUS:-}" in
		0) ;;
		'' | *[!0-9]*)
			echo "could not count the review's serious findings" >&2
			if [ "${FALLBACK:-}" != 1 ]; then state=failure desc="Review posted, but its findings could not be read"; fi
			;;
		*)
			if [ "${FALLBACK:-}" = 1 ]; then
				desc="$desc; serious findings: $SERIOUS (not blocking)"
			else
				state=failure desc="$desc; serious findings: $SERIOUS"
			fi
			;;
		esac
	fi
	printf 'state=%s\ndesc=%s\n' "$state" "$desc"
	;;
*)
	echo "usage: outcome.sh posted|status" >&2
	exit 2
	;;
esac
