#!/usr/bin/env bash
# Gives a repository this repository's `Code review` check: creates its `review` label and opens a pull
# request that adds a caller of pr-review.yml, pinned to the newest release here. The
# check then reads `Code review / Code review` on that repository's pull requests into main.
# usage: .github/add-code-review.sh <owner>/<repo>
# Needs gh signed in with write access to the repository. It changes no secret and no ruleset: it ends by
# printing the two commands an admin runs for those (docs/guides/code-review-check.md).
set -euo pipefail
repo="${1:-}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "usage: $0 <owner>/<repo>" >&2; exit 2; }
SELF=currentai-org/alpha
WF=.github/workflows/code-review.yml
BRANCH=ci/code-review-check

# Pin the newest release, by commit with its tag as a comment, so the caller's Dependabot
# (github-actions ecosystem) moves the pin to each later release. Previews count: every release
# here is a pre-release until 0.3.0. The reviewer runs from the pinned commit's web/scripts.
tag=$(gh release list --repo "$SELF" --exclude-drafts --limit 1 --json tagName --jq '.[0].tagName // empty')
[[ -n "$tag" ]] || { echo "$SELF has no published release to pin" >&2; exit 1; }
sha=$(gh api "repos/$SELF/commits/$tag" --jq .sha)
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "could not read the commit of $SELF release $tag" >&2; exit 1; }
# Read the file whole before matching: grep -q stops at the first match, and under pipefail the writer it
# stopped reading from (base64, exit 141 on SIGPIPE) would fail the whole check.
review_wf=$(gh api "repos/$SELF/contents/.github/workflows/pr-review.yml?ref=$tag" --jq .content | base64 -d)
grep -q '^  workflow_call:' <<<"$review_wf" ||
	{ echo "$SELF release $tag predates the callable review; wait for the next release" >&2; exit 1; }
base=$(gh api "repos/$repo" --jq .default_branch)

gh label create review --repo "$repo" --force --color 5319e7 \
	--description "Runs the Code review check on this pull request and on each later push" >/dev/null
echo "label: review on $repo"

if gh api "repos/$repo/contents/$WF?ref=$base" >/dev/null 2>&1; then
	caller=$(gh api "repos/$repo/contents/$WF?ref=$base" --jq .content | base64 -d)
	if grep -q '^ *id-token: write' <<<"$caller"; then
		echo "$WF is already on $base of $repo; nothing to open"
	else
		# GitHub refuses to start a called job that asks for a permission its caller does not grant.
		echo "$WF on $base of $repo does not grant id-token: write, which the review at $tag may ask for." >&2
		echo "Add that line under the review job's permissions before its pin moves to a release that does." >&2
		exit 1
	fi
else
	body=$(cat <<EOF
# A model reviews each pull request into $base; its verdict is the check \`Code review / Code review\`.
# The review itself is ${SELF}'s .github/workflows/pr-review.yml at the release commit pinned below.
# Dependabot (github-actions) moves the pin to each later release.
# It signs in to Claude with the run's own identity, or with the DOPPLER_TOKEN_REVIEW secret where no federation
# rule covers this commit (docs/guides/code-review-check.md in $SELF).
name: Code review

on:
  pull_request:
    branches: [$base]
    types: [opened, synchronize, reopened, ready_for_review, labeled]

permissions: {}

jobs:
  review:
    name: Code review
    permissions:
      contents: read
      id-token: write
      pull-requests: write
      checks: read
      actions: read
    uses: $SELF/.github/workflows/pr-review.yml@$sha # $tag
    with:
      enforce: "true"
    secrets:
      DOPPLER_TOKEN_REVIEW: \${{ secrets.DOPPLER_TOKEN_REVIEW }}
EOF
)
	head=$(gh api "repos/$repo/git/ref/heads/$base" --jq .object.sha)
	# A branch left by an earlier run that stopped partway is reused.
	gh api "repos/$repo/git/ref/heads/$BRANCH" >/dev/null 2>&1 ||
		gh api -X POST "repos/$repo/git/refs" -f ref="refs/heads/$BRANCH" -f sha="$head" >/dev/null
	# On a reused branch the file may exist already; the contents API needs its blob sha to replace it.
	old=$(gh api "repos/$repo/contents/$WF?ref=$BRANCH" --jq .sha 2>/dev/null || true)
	[[ "$old" =~ ^[0-9a-f]{40}$ ]] || old=""
	gh api -X PUT "repos/$repo/contents/$WF" -f branch="$BRANCH" ${old:+-f sha="$old"} \
		-f message="ci: run the shared Code review check on pull requests" \
		-f content="$(printf '%s\n' "$body" | base64 | tr -d '\n')" >/dev/null
	pr=$(gh pr list --repo "$repo" --head "$BRANCH" --state open --json url --jq '.[0].url // empty')
	[[ -z "$pr" ]] || echo "pull request already open: $pr"
	[[ -n "$pr" ]] || gh pr create --repo "$repo" --base "$base" --head "$BRANCH" --label review \
		--title "ci: run the shared Code review check on pull requests" \
		--body "Adds a caller of $SELF's Code review workflow, pinned to release $tag; Dependabot moves the pin with each release. Before merging, let the review sign in to Claude (docs/guides/code-review-check.md there): without that the check fails on this repository's own pull requests."
fi

cat <<EOF

An admin of $repo finishes it:
  1. Check that the Claude federation rule names the pinned commit, and that $repo can read the organization
     variables REVIEW_FEDERATION_RULE_ID and REVIEW_FEDERATION_ORGANIZATION_ID
     (docs/guides/code-review-check.md in $SELF, "Signing in to Claude").
  2. Add the required status check "Code review / Code review" to the ruleset on $base.
EOF
