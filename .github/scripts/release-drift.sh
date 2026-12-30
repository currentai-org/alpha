#!/usr/bin/env bash
# Does production serve the newest release? Compares the commit of the newest vX.Y.Z tag (a
# -preview.N or -rc.N tag counts) with the commit production reports at /api/version, or with the build the sandbox
# service reports when VERSION_URL is its /healthz.
#
# Exit 0 and state:
#   in-sync     production serves the release's commit.
#   drifting    it serves another commit, but the release is younger than the grace a deploy may take.
#   no-release  there is no release tag yet.
#   no-route    production answers 404 at /api/version: its build predates the route, so the commit
#               cannot be read there yet.
# Exit 1 and state drifted: another commit, past the grace. Exit 2 and state unread: the tags or the
# served commit could not be read. Each state also goes to $GITHUB_OUTPUT with release, release_sha,
# served_sha and age_minutes.
#
#   HOST=<production host> [VERSION_URL=https://$HOST/api/version] [DRIFT_GRACE_MINUTES=60] [REMOTE=origin] \
#     .github/scripts/release-drift.sh
# Needs git (run inside a clone), curl and jq.
set -uo pipefail
host=${HOST:?HOST is the production host}
remote=${REMOTE:-origin}
grace=${DRIFT_GRACE_MINUTES:-60}
url=${VERSION_URL:-https://$host/api/version}
release="" release_sha="" served_sha="" age=""
out() { [ -z "${GITHUB_OUTPUT:-}" ] || echo "$1" >> "$GITHUB_OUTPUT"; }
finish() {
	out "state=$1"; out "release=$release"; out "release_sha=${release_sha:0:10}"; out "served_sha=${served_sha:0:10}"
	out "age_minutes=$age"
	exit "$2"
}

refs=$(git ls-remote --tags "$remote" 2>/dev/null) || { echo "could not list tags on $remote"; finish unread 2; }
# sort -V orders 1.2.0-preview.3 after 1.2.0, so the pre-release suffix is swapped for ~ while sorting.
release=$(awk '{print $2}' <<<"$refs" | sed -nE 's#^refs/tags/(v[0-9]+\.[0-9]+\.[0-9]+(-(preview|rc)\.[0-9]+)?)$#\1#p' |
	sed 's/-/~/' | sort -V | tail -n 1 | sed 's/~/-/')
[ -n "$release" ] || { echo "no release tag yet, so there is nothing to compare $host with"; finish no-release 0; }
# An annotated tag's ^{} line is the commit it points at; a lightweight tag's own line is.
release_sha=$(awk -v r="refs/tags/$release^{}" '$2 == r {print $1}' <<<"$refs")
[ -n "$release_sha" ] || release_sha=$(awk -v r="refs/tags/$release" '$2 == r {print $1}' <<<"$refs")

body=$(mktemp)
trap 'rm -f "$body"' EXIT
code=$(curl -sS -o "$body" -w '%{http_code}' --max-time 20 "$url" 2>/dev/null) || code=000
if [ "$code" = 404 ]; then
	echo "$url answers 404: production's build predates the route, so its commit cannot be read"
	finish no-route 0
fi
served_sha=$(jq -r '.commit // .build // empty' "$body" 2>/dev/null)
if [ "$code" != 200 ] || [ -z "$served_sha" ] || [ "$served_sha" = unknown ]; then
	echo "the release $release is ${release_sha:0:10}, but $url gave $code and no commit"
	finish unread 2
fi
if [ "$served_sha" = "$release_sha" ]; then
	echo "$host serves the release $release (${release_sha:0:10})"
	finish in-sync 0
fi

# The release's age, from its tag (annotated) or its commit (lightweight).
git fetch -q --depth=1 "$remote" "+refs/tags/$release:refs/tags/$release" 2>/dev/null || true
cut_at=$(git for-each-ref --format='%(taggerdate:unix)' "refs/tags/$release" 2>/dev/null)
[ -n "$cut_at" ] || cut_at=$(git log -1 --format=%ct "refs/tags/$release" 2>/dev/null)
if [ -n "$cut_at" ]; then
	age=$(( ($(date +%s) - cut_at) / 60 ))
	if [ "$age" -lt "$grace" ]; then
		echo "drifting: $host serves ${served_sha:0:10}; the release $release (${release_sha:0:10}) is ${age}m old, inside the ${grace}m a deploy may take"
		finish drifting 0
	fi
	echo "DRIFT: $host serves ${served_sha:0:10}, but the release $release is ${release_sha:0:10}, cut ${age}m ago"
else
	echo "DRIFT: $host serves ${served_sha:0:10}, but the release $release is ${release_sha:0:10} (its age could not be read, so no grace applies)"
fi
finish drifted 1
