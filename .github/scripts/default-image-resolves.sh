#!/usr/bin/env bash
# Can a stranger pull the image this branch tells them to? Every tracked file outside CHANGELOG.md and .github/ that
# names ghcr.io/currentai-org/alpha:<version> (the compose defaults, the README tables and the verify
# commands) is read, and each tag is asked for anonymously, the way `docker compose pull` asks. So is
# ghcr.io/currentai-org/alpha-datasette:<version>, which a release tag also publishes (datasette-image.yml). Every other
# ghcr.io image a compose file under deploy/ or selfhost/ pulls (the model servers, the embedder, the
# connectors) is asked for the same way, by digest when it pins one, with no grace: nothing of ours
# publishes it, so a missing one fails at once.
#
# Exit 0 and state:
#   published   every pinned tag resolves.
#   pending     an alpha tag is missing, but every missing tag was pinned more recently than the grace a
#               tag and its image build may take, no Publish image run for it has failed, and every other
#               image resolves.
# Exit 1 and state missing: an alpha tag is missing past the grace, or inside it while the tag's latest
# Publish image run (image.yml on the v<tag> push) has failed, so no build is coming; or another pinned image
# is missing. Either way a stranger's pull fails today. Exit 2
# and state unread: no pin was found, or the registry answered something other than 200 or 404. Each
# state also goes to $GITHUB_OUTPUT with missing (the tags) and age_hours (the oldest missing pin's).
#
# The grace is two hours: an image build takes about ten minutes once its release tag is pushed, so a pin
# still missing after two hours is a tag nobody pushed, not a build in progress. Inside the grace the tag's
# Publish image runs are read from GitHub's public API (GITHUB_TOKEN, when set, only lifts the rate limit); one
# that ended failure, cancelled or timed_out is a build that is not coming, so the grace ends there. Runs that
# cannot be read leave the grace as it was.
#
#   [PIN_GRACE_HOURS=2] [REGISTRY=https://ghcr.io] [GITHUB_API=https://api.github.com] [GITHUB_TOKEN=…] \
#     .github/scripts/default-image-resolves.sh
# Needs git (run inside a clone with the history that pinned the tag), curl and jq.
set -uo pipefail
repo=currentai-org/alpha
registry=${REGISTRY:-https://ghcr.io}
grace=${PIN_GRACE_HOURS:-2}
api=${GITHUB_API:-https://api.github.com}
missing="" oldest="" undated="" others_missing="" publish_failed=""
accept='application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
# manifest REPO REF: the registry's HTTP code for REPO's manifest REF (a tag or a digest), with an anonymous
# pull token for REPO, as `docker pull` asks. When the token request itself is refused, its code (ghcr
# refuses one for a private or deleted repository with 401 or 403); 000 when nothing answered.
manifest() {
	local body code t
	body=$(curl -sS --max-time 20 -w '\n%{http_code}' "$registry/token?scope=repository:$1:pull" 2>/dev/null) || { echo 000; return; }
	code=${body##*$'\n'}
	[ "$code" = 200 ] || { echo "$code"; return; }
	t=$(jq -r '.token // empty' <<<"${body%$'\n'*}" 2>/dev/null)
	[ -n "$t" ] || { echo 000; return; }
	curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -H "Authorization: Bearer $t" -H "Accept: $accept" \
		"$registry/v2/$1/manifests/$2" 2>/dev/null || echo 000
}
# publish_run TAG WORKFLOW: "<conclusion> <url>" of WORKFLOW's latest run on the v<TAG> push, "none" when there
# is none, empty when GitHub could not be read.
publish_run() {
	local body auth=()
	[ -z "${GITHUB_TOKEN:-}" ] || auth=(-H "Authorization: Bearer $GITHUB_TOKEN")
	body=$(curl -fsS --max-time 20 "${auth[@]}" -H 'Accept: application/vnd.github+json' \
		"$api/repos/$repo/actions/workflows/$2/runs?branch=v$1&event=push&per_page=1" 2>/dev/null) || return 0
	jq -r '.workflow_runs[0] // empty | "\(.conclusion // "running") \(.html_url)"' <<<"$body" 2>/dev/null | grep . || echo none
}
out() { [ -z "${GITHUB_OUTPUT:-}" ] || echo "$1" >> "$GITHUB_OUTPUT"; }
finish() { out "state=$1"; out "missing=${missing# }"; out "age_hours=$oldest"; exit "$2"; }

# The images a release tag publishes, each with the workflow that builds it.
version='[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?'
for own in "$repo image.yml" "$repo-datasette datasette-image.yml"; do
	image=${own% *} workflow=${own#* }
	pins=$(git grep -nE "ghcr\.io/$image:$version" -- ':!CHANGELOG.md' ':!.github/' 2>/dev/null)
	if [ -z "$pins" ]; then
		[ "$image" != "$repo" ] || { echo "no ghcr.io/$repo:<version> pin found in any tracked file"; finish unread 2; }
		continue
	fi
	tags=$(grep -oE "ghcr\.io/$image:$version" <<<"$pins" | sed "s#.*:##" | sort -u)
	for tag in $tags; do
		# Alpha's own image is named by its tag alone, any other by its full name.
		name=$tag; [ "$image" = "$repo" ] || name=ghcr.io/$image:$tag
		code=$(manifest "$image" "$tag")
		# The tag ends at a character no version holds, so 1.2.0 never matches a 1.2.0-preview.N pin.
		exact="ghcr\.io/$image:${tag//./\\.}([^-.0-9a-z]|\$)"
		where=$(grep -E "$exact" <<<"$pins" | cut -d: -f1,2 | paste -sd' ')
		case "$code" in
			200) echo "ok   $name resolves ($where)" ;;
			404)
				missing="$missing $name"
				# The oldest commit that added the tag, so a later edit naming it again does not restart the grace.
				pinned_at=$(git log --format=%ct -G "$exact" -- . ':!CHANGELOG.md' ':!.github/' 2>/dev/null | sed -n '$p')
				if [ -n "$pinned_at" ]; then
					age=$(( ($(date +%s) - pinned_at) / 3600 ))
					# The oldest missing pin decides, so a fresh pin never hides one that has been missing for days.
					{ [ -z "$oldest" ] || [ "$age" -gt "$oldest" ]; } && oldest=$age
					echo "MISSING $name, pinned ${age}h ago, is not on the registry ($where)"
					if [ "$age" -lt "$grace" ]; then
						run=$(publish_run "$tag" "$workflow")
						case "$run" in
							failure* | cancelled* | timed_out*)
								publish_failed="$publish_failed $name"
								echo "  its Publish image run ended ${run%% *}, so no image is coming: ${run#* }" ;;
							"") echo "  its Publish image runs could not be read, so the ${grace}h grace stands" ;;
							none) echo "  no Publish image run for v$tag yet" ;;
							*) echo "  its Publish image run is ${run%% *}: ${run#* }" ;;
						esac
					fi
				else
					undated=1
					echo "MISSING $name is not on the registry, and the commit that pinned it is not in this clone's history, so no grace applies ($where)"
				fi
				;;
			401 | 403)
				# The token request refused, so the package is private or deleted: no build in progress fixes that.
				missing="$missing $name" undated=1
				echo "MISSING $name may not be pulled anonymously, answered $code ($where)"
				;;
			*) echo "the registry answered $code for $name"; finish unread 2 ;;
		esac
	done
done

# Every other ghcr.io image the compose files pull. A digest decides what `docker pull` fetches, so it is
# the reference asked for when the pin carries one; a ${VAR:-default} pin is read for its default.
# Only a name with a tag or a digest is a pin; a bare name is prose, such as a comment naming the image.
others=$(git grep -nhoE "ghcr\.io/[a-z0-9._-]+/[a-z0-9._/-]+(:[A-Za-z0-9._-]+(@sha256:[0-9a-f]{64})?|@sha256:[0-9a-f]{64})" \
	-- 'deploy/*compose*.y*ml' 'selfhost/*compose*.y*ml' 2>/dev/null | cut -d: -f2- | grep -vE "^ghcr\.io/${repo}(-datasette)?:[0-9]" | sort -u)
for image in $others; do
	path=${image#ghcr.io/}
	case "$path" in
		*@*) name=${path%%@*}; ref=${path#*@} ;;
		*) name=${path%%:*}; ref=${path#*:} ;;
	esac
	name=${name%%:*}
	where=$(git grep -nF "$image" -- 'deploy/*compose*.y*ml' 'selfhost/*compose*.y*ml' | cut -d: -f1,2 | paste -sd' ')
	code=$(manifest "$name" "$ref")
	case "$code" in
		200) echo "ok   $image resolves ($where)" ;;
		404 | 401 | 403)
			# 401 and 403 come from the token request for a private or deleted repository: nobody pulls it either.
			others_missing="$others_missing $image"
			echo "MISSING $image is not on the registry, answered $code ($where)"
			;;
		*) echo "the registry answered $code for $image"; finish unread 2 ;;
	esac
done
missing="$missing$others_missing"

[ -n "$missing" ] || finish published 0
if [ -z "$undated" ] && [ -z "$others_missing" ] && [ -z "$publish_failed" ] && [ "$oldest" -lt "$grace" ]; then
	echo "pending: the oldest missing pin is ${oldest}h old, inside the ${grace}h a tag and its image build may take"
	finish pending 0
fi
if [ -n "$publish_failed" ]; then
	echo "the Publish image run failed for${publish_failed}, so a stranger following this branch pulls an image that is not coming: fix and rerun the build, or move the pins back to a published one"
else
	echo "a stranger following this branch pulls${missing}, which was never published: push its release tag, or move the pins back to a published one"
fi
finish missing 1
