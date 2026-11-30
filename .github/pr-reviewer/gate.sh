#!/usr/bin/env bash
# Decides whether the open-model reviewer may read a pull request, from the event alone. Called by
# .github/workflows/pr-review-open-model.yml; tested by gate.test.sh next to it.
#
# A pull request from anyone without write access runs nothing until someone with write access adds the
# review-ok label, and each new revision of it needs the label again.
#
# Input, as environment variables:
#   ACTION        the pull_request_target action (opened, synchronize, labeled, ...)
#   ASSOCIATION   github.event.pull_request.author_association
#   DRAFT         github.event.pull_request.draft (true or false)
#   LABEL         on a labeled event, the label that was added
#   HAS_LABEL     true when the pull request carries review-ok now
#   PERMISSION    on a labeled event, the sender's permission from
#                 GET repos/{owner}/{repo}/collaborators/{sender}/permission (admin, maintain, write,
#                 triage, read, none); empty when it was not looked up or the lookup failed
#   AUTHOR_PERMISSION  the pull request author's permission from the same endpoint, looked up when
#                 ASSOCIATION is not OWNER, MEMBER or COLLABORATOR: a member whose org membership is
#                 private arrives as CONTRIBUTOR. Empty when not looked up or the lookup failed
#
# Output: decision=run, decision=skip-notice or decision=remove-label, and reason=<one sentence>, on
# stdout and appended to $GITHUB_OUTPUT when it is set. It always exits 0.
set -uo pipefail

label=review-ok
action=${ACTION:-}
association=${ASSOCIATION:-}
draft=${DRAFT:-false}
added=${LABEL:-}
has_label=${HAS_LABEL:-false}
permission=${PERMISSION:-}
author_permission=${AUTHOR_PERMISSION:-}

decide() {
	printf 'decision=%s\nreason=%s\n' "$1" "$2"
	if [ -n "${GITHUB_OUTPUT:-}" ]; then
		printf 'decision=%s\nreason=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT"
	fi
	exit 0
}

case "$association" in
	OWNER | MEMBER | COLLABORATOR) member=1 ;;
	*) member=0 ;;
esac
# The event's association reads CONTRIBUTOR for an org member who keeps membership private, so the
# author's own permission on this repository decides as well.
case "$author_permission" in admin | maintain | write) member=1 ;; esac

if [ "$member" = 0 ] && [ "$action" = synchronize ]; then
	if [ "$has_label" = true ]; then
		decide remove-label "A new revision from an author without write access; the $label label comes off until someone with write access looks again."
	fi
	decide skip-notice "A new revision from an author without write access; it is reviewed once someone with write access adds the $label label."
fi

if [ "$draft" = true ]; then
	decide skip-notice "A draft is reviewed when it is marked ready."
fi

if [ "$action" = labeled ]; then
	if [ "$added" != "$label" ]; then
		decide skip-notice "The label added is not $label."
	fi
	case "$permission" in
		admin | maintain | write)
			decide run "The $label label was added by someone with $permission access." ;;
	esac
	if [ "$member" = 1 ]; then
		decide run "The author has write access."
	fi
	decide skip-notice "The $label label was added by someone without write access (${permission:-unknown}); the pull request is not reviewed."
fi

case "$action" in
	opened | reopened | ready_for_review | synchronize) ;;
	*) decide skip-notice "The $action event does not start a review." ;;
esac

if [ "$member" = 1 ]; then
	decide run "The author has write access."
fi
decide skip-notice "The author does not have write access; it is reviewed once someone with write access adds the $label label."
