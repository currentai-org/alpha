#!/usr/bin/env bash
# Carry an installed Alpha to a machine with no internet: every image the chosen profiles run, the
# web image this checkout built included, and the downloaded models. README.md, "Install with no
# internet", walks through it.
#
#   ./bundle.sh save <dir> [--profile local ...]   # on a machine where `up --build` has run, online
#   ./bundle.sh load <dir>                         # on the offline machine, from this same checkout
#
# then, offline:  docker compose -f compose.yaml -f <dir>/compose.bundle.yaml <the same profiles> \
#                   up -d --pull never --no-build
#
# What `save` writes into <dir>:
#   images.tar        `docker save` of each image `docker compose config --images` lists
#   models.tar        the GGUF models: the directory LOCAL_MODELS_DIR names, else the `models` volume
#   embeddings.tar    the rag profile's embedder model (the `embeddings` volume), when it exists
#   compose.bundle.yaml  points each service compose.yaml pins by digest at the tag the image was saved
#                     under, since `docker load` restores tags and not digests
#   profiles          the profiles given to save, which load prints back
#   SHA256SUMS        checked by load before it touches Docker
#
# .env is not copied: it holds BETTER_AUTH_SECRET. Copy it, or write a new one, by hand. A ZIM archive
# for --profile kiwix lives in zim/ beside this file and travels with the checkout. Needs docker
# compose, tar and sha256sum on the host.
set -euo pipefail
cmd=${1:-}; dir=${2:-}
[ "$cmd" = save ] || [ "$cmd" = load ] || { sed -n '2,10p' "$0" >&2; exit 2; }
[ -n "$dir" ] || { echo "bundle: name a directory" >&2; exit 2; }
shift 2
mkdir -p "$dir" && dir=$(cd "$dir" && pwd)
cd "$(dirname "$0")"
project=${COMPOSE_PROJECT_NAME:-alpha}
models_dir=${LOCAL_MODELS_DIR:-$(sed -n 's/^[[:space:]]*LOCAL_MODELS_DIR=//p' .env 2>/dev/null | tail -n 1)}

# A volume's contents as a tarball, through an image the bundle carries, so it pulls nothing.
# Compose's output is read whole first: piped into a grep that stops at its match, compose can exit 255, and with
# pipefail the fallback would then print a second name.
helper_image() { grep -m1 -E '(^|/)postgres[:@]' <<< "$(docker compose config --images 2>/dev/null)" || echo postgres:17-alpine; }
vol_out() { docker run --rm --entrypoint tar -v "${project}_$1:/v:ro" -v "$dir:/b" "$2" cf "/b/$1.tar" -C /v .; }
vol_in() {
	docker volume create "${project}_$1" >/dev/null
	docker run --rm --entrypoint tar -v "${project}_$1:/v" -v "$dir:/b:ro" "$2" xf "/b/$1.tar" -C /v
}

if [ "$cmd" = save ]; then
	# `docker load` gives an image back its tags but not the digest compose.yaml pins it by, so a pinned
	# image is saved under a plain tag naming that digest, and compose.bundle.yaml points each service at it.
	images=(); override=
	# Each service's own image, read from the rendered config: `config --images <service>` also lists the
	# images of what that service depends on.
	while IFS=$'\t' read -r svc ref; do
		docker image inspect "$ref" >/dev/null 2>&1 \
			|| { echo "bundle: $ref ($svc) is not on this machine; run docker compose $* up --build once, online" >&2; exit 1; }
		if [[ "$ref" == *@sha256:* ]]; then
			base=${ref%@*}
			[[ "${base##*/}" == *:* ]] && base=${base%:*}
			digest=${ref##*@sha256:}
			tagged="$base:bundle-${digest:0:16}"
			docker tag "$ref" "$tagged" </dev/null
			override+=$(printf '  %s:\n    image: %s' "$svc" "$tagged")$'\n'
			ref=$tagged
		fi
		images+=("$ref")
	done < <(docker compose "$@" config | awk '/^services:/ { s = 1; next } /^[^ ]/ { s = 0 }
		s && /^  [^ ].*:$/ { svc = $1; sub(/:$/, "", svc) }
		s && /^    image: / { img = $2; gsub(/"/, "", img); print svc "\t" img }')
	if [ -n "$override" ]; then printf 'services:\n%s' "$override"; else echo 'services: {}'; fi > "$dir/compose.bundle.yaml"
	mapfile -t images < <(printf '%s\n' "${images[@]}" | sort -u)
	[ "${#images[@]}" -gt 0 ] || { echo "bundle: compose lists no images for: $*" >&2; exit 1; }
	docker save -o "$dir/images.tar" "${images[@]}"
	echo "ok   ${#images[@]} image(s) -> images.tar ($(du -h "$dir/images.tar" | cut -f1))"
	helper=$(helper_image)
	if [ -n "$models_dir" ]; then
		tar cf "$dir/models.tar" -C "$models_dir" .
	elif docker volume inspect "${project}_models" >/dev/null 2>&1; then
		vol_out models "$helper"
	fi
	[ -f "$dir/models.tar" ] && echo "ok   models -> models.tar ($(du -h "$dir/models.tar" | cut -f1))"
	if docker volume inspect "${project}_embeddings" >/dev/null 2>&1; then
		vol_out embeddings "$helper" && echo "ok   embedder model -> embeddings.tar"
	fi
	printf '%s\n' "$*" > "$dir/profiles"
	(cd "$dir" && sha256sum ./*.tar profiles compose.bundle.yaml > SHA256SUMS)
	echo "BUNDLE SAVED in $dir: copy it and this checkout to the offline machine, then ./bundle.sh load <dir>"
else
	(cd "$dir" && sha256sum -c --quiet SHA256SUMS) || { echo "bundle: $dir does not match its SHA256SUMS" >&2; exit 1; }
	docker load -i "$dir/images.tar" | sed 's/^/ok   /'
	helper=$(helper_image)
	if [ -f "$dir/models.tar" ]; then
		if [ -n "$models_dir" ]; then
			mkdir -p "$models_dir" && tar xf "$dir/models.tar" -C "$models_dir"
		else
			vol_in models "$helper"
		fi
		echo "ok   models restored${models_dir:+ into $models_dir}"
	fi
	[ -f "$dir/embeddings.tar" ] && vol_in embeddings "$helper" && echo "ok   embedder model restored"
	echo "BUNDLE LOADED: docker compose -f compose.yaml -f $dir/compose.bundle.yaml $(cat "$dir/profiles") up -d --pull never --no-build"
fi
