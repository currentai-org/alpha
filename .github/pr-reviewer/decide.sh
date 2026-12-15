#!/usr/bin/env bash
# Decides what the open-model reviewer does for one finished run of pr-review-request.yml, from facts the
# review job reads through the GitHub API. Called by .github/workflows/pr-review-open-model.yml; tested by
# decide.test.sh next to it.
#
# It decides from the pull request as it stands, never from which event fired: GitHub keeps one pending
# run per concurrency group and drops the older ones, so the run that arrives may be another event's.
#
# An author with write access (an insider) is reviewed on each new revision, and a posted review is the
# status's success. An outsider's pull request is read by the model only when someone with write access
# added review-ok after GitHub first saw the head commit, so a label from an older revision never lets a
# newer one through. Each review uses the label up. The model's review is advice for the person who looks:
# an outsider's status turns success only when someone with write access approves the head commit on
# GitHub, whatever the model wrote.
#
# Input, as environment variables:
#   EVENT              the event pr-review-request.yml ran on: pull_request or pull_request_review
#   HEAD_MATCHES       true when the pull request's head is still the commit that run was for
#   DRAFT              true for a draft
#   FORK               true when the head branch is in another repository
#   AUTHOR_PERMISSION  the author's permission on this repository (admin, maintain, write, triage, read,
#                      none); empty when the lookup failed
#   HEAD_STATUS        the head commit's "Open-model review" status (pending, success, failure, error);
#                      empty when it has none
#   HAS_LABEL          true when the pull request carries review-ok now
#   LABELER_PERMISSION the permission of whoever added review-ok last; empty when nobody did or the
#                      lookup failed
#   LABEL_AFTER_HEAD   true when review-ok was last added after GitHub first saw the head commit
#   WRITER_APPROVED    true when someone with write access approved the head commit
#   LOCKFILE_ONLY      true when pnpm-lock.yaml is the only file changed. PR-Agent skips lockfiles, so a run
#                      would post nothing and fail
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
head_status=${HEAD_STATUS:-}
has_label=${HAS_LABEL:-false}
label_after_head=${LABEL_AFTER_HEAD:-false}
approved=${WRITER_APPROVED:-false}
lockfile_only=${LOCKFILE_ONLY:-false}

is_writer() { case "$1" in admin | maintain | write) return 0 ;; *) return 1 ;; esac; }

decide() {
	out=$(printf 'review=%s\nconsume=%s\nstatus_now=%s\nstatus_if_posted=%s\nreason=%s\n' "$1" "$2" "$3" "$4" "$5")
	printf '%s\n' "$out"
	if [ -n "${GITHUB_OUTPUT:-}" ]; then printf '%s\n' "$out" >> "$GITHUB_OUTPUT"; fi
	exit 0
}

# A run for an older revision changes nothing, the label included: the newer revision's run decides.
if [ "$head_matches" != true ]; then decide no no none pending "The head moved since this run; the newer revision's own run decides."; fi
if [ "$draft" = true ]; then decide no no none pending "A draft is reviewed when it is marked ready."; fi

if [ "$fork" != true ] || is_writer "${AUTHOR_PERMISSION:-}"; then
	if [ "$lockfile_only" = true ]; then decide no no success success "Not reviewed: only pnpm-lock.yaml changed, and the reviewer does not read lockfiles."; fi
	if [ "$event" = pull_request ] || [ -z "$head_status" ]; then decide yes no none success "The author has write access."; fi
	decide no no none success "This revision by an author with write access was already reviewed."
fi

gate=pending
gate_words="waits for approval from someone with write access"
if [ "$approved" = true ]; then gate=success gate_words="was approved by someone with write access"; fi

if [ "$has_label" = true ]; then
	if ! is_writer "${LABELER_PERMISSION:-}"; then
		decide no yes "$gate" "$gate" "$label was added by someone without write access (${LABELER_PERMISSION:-unknown}); it comes off and the model does not read the pull request."
	fi
	if [ "$label_after_head" != true ]; then
		decide no yes "$gate" "$gate" "$label was added before this revision; it comes off, and this revision needs it again."
	fi
	decide yes yes none "$gate" "Someone with ${LABELER_PERMISSION} access added $label for this revision; the review uses it up. The pull request $gate_words."
fi
decide no no "$gate" "$gate" "An outside author's pull request: the model reads it once someone with write access adds $label, and it $gate_words."
