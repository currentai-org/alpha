#!/usr/bin/env bash
# Decides what the open-model reviewer does for one finished run of pr-review-request.yml, from facts the
# review job reads through the GitHub API. Called by .github/workflows/pr-review-open-model.yml; tested by
# decide.test.sh next to it.
#
# An author with write access (an insider) is reviewed on every revision, and a posted review is the
# status's success. An outsider's pull request is read by the model only after someone with write access
# adds the review-ok label, and each review uses the label up, so the next revision needs it again. The
# model's review is advice for the person who looks: an outsider's status turns success only when someone
# with write access approves the head commit on GitHub, whatever the model wrote.
#
# Input, as environment variables:
#   EVENT              the event pr-review-request.yml ran on: pull_request or pull_request_review
#   HEAD_MATCHES       true when the pull request's head is still the commit that run was for
#   DRAFT              true for a draft
#   FORK               true when the head branch is in another repository
#   AUTHOR_PERMISSION  the author's permission on this repository (admin, maintain, write, triage, read,
#                      none); empty when the lookup failed
#   HAS_LABEL          true when the pull request carries review-ok now
#   LABELER_PERMISSION the permission of whoever added review-ok last; empty when nobody did or the
#                      lookup failed
#   WRITER_APPROVED    true when someone with write access approved the head commit
#
# Output, on stdout and appended to $GITHUB_OUTPUT when it is set:
#   review=yes|no            run the model
#   consume=yes|no           take review-ok off afterwards
#   status_now=none|pending|success   the status to set when the model does not run (none: leave it)
#   status_if_posted=success|pending  the status when the model ran and its review posted
#   reason=<one sentence>
# A failed lookup reads as no write access. It always exits 0.
set -uo pipefail

label=review-ok
event=${EVENT:-}
head_matches=${HEAD_MATCHES:-false}
draft=${DRAFT:-false}
fork=${FORK:-true}
has_label=${HAS_LABEL:-false}
approved=${WRITER_APPROVED:-false}

is_writer() { case "$1" in admin | maintain | write) return 0 ;; *) return 1 ;; esac; }

decide() {
	out=$(printf 'review=%s\nconsume=%s\nstatus_now=%s\nstatus_if_posted=%s\nreason=%s\n' "$1" "$2" "$3" "$4" "$5")
	printf '%s\n' "$out"
	if [ -n "${GITHUB_OUTPUT:-}" ]; then printf '%s\n' "$out" >> "$GITHUB_OUTPUT"; fi
	exit 0
}

insider=false
if [ "$fork" != true ] || is_writer "${AUTHOR_PERMISSION:-}"; then insider=true; fi

if [ "$head_matches" != true ]; then
	if [ "$insider" = false ] && [ "$has_label" = true ]; then
		decide no yes none pending "The head moved after $label was added; the label comes off, and the new revision needs it again."
	fi
	decide no no none pending "The head moved since this run; the newer revision's own run decides."
fi
if [ "$draft" = true ]; then decide no no none pending "A draft is reviewed when it is marked ready."; fi

if [ "$insider" = true ]; then
	if [ "$event" = pull_request ]; then decide yes no none success "The author has write access."; fi
	decide no no none success "An approval changes nothing for an author with write access."
fi

gate=pending
gate_words="waits for approval from someone with write access"
if [ "$approved" = true ]; then gate=success gate_words="approved by someone with write access"; fi

if [ "$event" = pull_request ] && [ "$has_label" = true ]; then
	if is_writer "${LABELER_PERMISSION:-}"; then
		decide yes yes none "$gate" "Someone with ${LABELER_PERMISSION} access added $label; the review uses it up. The pull request $gate_words."
	fi
	decide no yes "$gate" "$gate" "$label was added by someone without write access (${LABELER_PERMISSION:-unknown}); it comes off and the model does not read the pull request."
fi
decide no no "$gate" "$gate" "An outside author's pull request: the model reads it once someone with write access adds $label, and it $gate_words."
