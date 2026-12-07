#!/usr/bin/env bash
# Can a stranger pull the image this branch tells them to? Every tracked file outside CHANGELOG.md and .github/ that
# names ghcr.io/currentai-org/alpha:<version> (the compose defaults, the README tables and the verify
# commands) is read, and each tag is asked for anonymously, the way `docker compose pull` asks.
#
# Exit 0 and state:
#   published   every pinned tag resolves.
#   pending     a tag is missing, but every missing tag was pinned more recently than the grace a tag and
#               its image build may take.
# Exit 1 and state missing: a tag is missing past the grace, so a stranger's pull fails today. Exit 2
# and state unread: no pin was found, or the registry answered something other than 200 or 404. Each
# state also goes to $GITHUB_OUTPUT with missing (the tags) and age_hours (the oldest missing pin's).
#
#   [PIN_GRACE_HOURS=24] [REGISTRY=https://ghcr.io] .github/scripts/default-image-resolves.sh
# Needs git (run inside a clone with the history that pinned the tag), curl and jq.
set -uo pipefail
repo=currentai-org/alpha
registry=${REGISTRY:-https://ghcr.io}
grace=${PIN_GRACE_HOURS:-24}
missing="" oldest="" undated=""
out() { [ -z "${GITHUB_OUTPUT:-}" ] || echo "$1" >> "$GITHUB_OUTPUT"; }
finish() { out "state=$1"; out "missing=${missing# }"; out "age_hours=$oldest"; exit "$2"; }

pins=$(git grep -nE "ghcr\.io/$repo:[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?" -- ':!CHANGELOG.md' ':!.github/' 2>/dev/null)
[ -n "$pins" ] || { echo "no ghcr.io/$repo:<version> pin found in any tracked file"; finish unread 2; }
tags=$(grep -oE "ghcr\.io/$repo:[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?" <<<"$pins" | sed "s#.*:##" | sort -u)

token=$(curl -sS --fail --max-time 20 "$registry/token?scope=repository:$repo:pull" 2>/dev/null | jq -r '.token // empty')
[ -n "$token" ] || { echo "the registry gave no anonymous pull token for $repo"; finish unread 2; }

for tag in $tags; do
	code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -H "Authorization: Bearer $token" \
		-H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json' \
		"$registry/v2/$repo/manifests/$tag" 2>/dev/null) || code=000
	# The tag ends at a character no version holds, so 1.2.0 never matches a 1.2.0-preview.N pin.
	exact="ghcr\.io/$repo:${tag//./\\.}([^-.0-9a-z]|\$)"
	where=$(grep -E "$exact" <<<"$pins" | cut -d: -f1,2 | paste -sd' ')
	case "$code" in
		200) echo "ok   $tag resolves ($where)" ;;
		404)
			missing="$missing $tag"
			# The oldest commit that added the tag, so a later edit naming it again does not restart the grace.
			pinned_at=$(git log --format=%ct -G "$exact" -- . ':!CHANGELOG.md' ':!.github/' 2>/dev/null | sed -n '$p')
			if [ -n "$pinned_at" ]; then
				age=$(( ($(date +%s) - pinned_at) / 3600 ))
				# The oldest missing pin decides, so a fresh pin never hides one that has been missing for days.
				{ [ -z "$oldest" ] || [ "$age" -gt "$oldest" ]; } && oldest=$age
				echo "MISSING $tag, pinned ${age}h ago, is not on the registry ($where)"
			else
				undated=1
				echo "MISSING $tag is not on the registry, and the commit that pinned it is not in this clone's history, so no grace applies ($where)"
			fi
			;;
		*) echo "the registry answered $code for $tag"; finish unread 2 ;;
	esac
done

[ -n "$missing" ] || finish published 0
if [ -z "$undated" ] && [ "$oldest" -lt "$grace" ]; then
	echo "pending: the oldest missing pin is ${oldest}h old, inside the ${grace}h a tag and its image build may take"
	finish pending 0
fi
echo "a stranger following this branch pulls${missing}, which was never published: push its release tag, or move the pins back to a published one"
finish missing 1
