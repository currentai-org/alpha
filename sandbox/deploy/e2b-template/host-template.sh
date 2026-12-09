#!/bin/bash
# host-template.sh DIR: on an E2B host, make the `sandbox` template the signed sandbox image SANDBOX_IMAGE names
# (ghcr.io/…/alpha-sandbox:tree-<hash>@sha256:…, from wait-for-image.sh). DIR holds build.mjs, smoke.mjs and
# sigstore-trusted-root.json.
#
# The image's cosign signature is verified against sandbox-image.yml on main (SANDBOX_IMAGE_IDENTITY) without reaching
# Sigstore: the signature bundle sits in ghcr.io beside the image, and Fulcio's and Rekor's keys come from the pinned
# sigstore-trusted-root.json, so the only registry a host needs at boot is ghcr.io. Embed then builds the template
# from the verified digest with fromImage, and a sandbox from it runs smoke.mjs. The digest is kept in
# /var/lib/e2b/sandbox-image, so a host whose template already came from that digest does nothing. Run by
# host-config on every host (a replacement included) and by build-on-host.sh.
#
# When Sigstore rotates a key, images signed after the rotation fail here until sigstore-trusted-root.json is
# refreshed from https://raw.githubusercontent.com/sigstore/root-signing/main/targets/trusted_root.json.
set -euo pipefail
dir=$1
: "${SANDBOX_IMAGE:?}"
identity=${SANDBOX_IMAGE_IDENTITY:-https://github.com/currentai-org/alpha/.github/workflows/sandbox-image.yml@refs/heads/main}
# Every alias listed is built from the image. Until E2BConfig's default moves from hermes to sandbox, both are built,
# so a host stood up in between still serves the name the agent asks for.
aliases=${E2B_TEMPLATE_ALIAS:-sandbox hermes}
marker=/var/lib/e2b/sandbox-image
cosign=ghcr.io/sigstore/cosign/cosign:v3.1.4@sha256:0f06154836d2de34f887a5c273506d52ca43edaa1d9e53e6510fa78a48f69c2d
cd /opt/e2b

t=0
until curl -fs -o /dev/null --max-time 5 http://127.0.0.1:3000/health; do
  [ $t -ge 1800 ] && { echo "the E2B API on 127.0.0.1:3000 was not healthy after 30 minutes" >&2; exit 1; }
  sleep 15
  t=$((t + 15))
done

case $SANDBOX_IMAGE in *@sha256:*) ;; *) echo "SANDBOX_IMAGE must name a digest (wait-for-image.sh): $SANDBOX_IMAGE" >&2; exit 1 ;; esac
# cosign runs as a non-root user and reads the trusted root through a mount.
chmod a+rx "$dir"
chmod a+r "$dir/sigstore-trusted-root.json"
# A digest this workflow did not sign stops here.
digest=$(docker run --rm -v "$dir":/trust:ro "$cosign" verify --trusted-root /trust/sigstore-trusted-root.json \
  --certificate-identity "$identity" --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  "$SANDBOX_IMAGE" -o json 2>/dev/null |
  python3 -c 'import json, sys; print({s["critical"]["image"]["docker-manifest-digest"] for s in json.load(sys.stdin)}.pop())' 2>/dev/null) ||
  { echo "no signature on $SANDBOX_IMAGE from $identity: has sandbox-image.yml built this tree on main?" >&2; exit 1; }
[ "$digest" = "${SANDBOX_IMAGE##*@}" ] || { echo "the signature names $digest, not $SANDBOX_IMAGE" >&2; exit 1; }
repo=${SANDBOX_IMAGE%@*}
ref=${repo%:*}@$digest

pg=$(docker compose ps -q postgres)
q() { docker exec -i "$pg" sh -c 'psql -At -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-postgres}"'; }
for alias in $aliases; do
have=$(q <<< "select count(*) from env_aliases a join envs e on e.id = a.env_id where a.alias = '$alias' and e.deleted_at is null")
if [ "$(cat "$marker" 2>/dev/null)" = "$ref" ] && [ "$have" != 0 ]; then
  echo "template $alias is already $ref"
  continue
fi

echo "building template $alias from $ref"
# A template's disk is the tier's free disk: the image's files leave the sandbox ~9 GB to work in.
q <<< "update tiers set disk_mb = greatest(disk_mb, ${FREE_DISK_MB:-12288}), default_free_disk_size_mb = greatest(default_free_disk_size_mb, ${FREE_DISK_MB:-12288})" >/dev/null
img=$(grep '^E2B_NODE_E2B_IMAGE=' .env | cut -d= -f2 | cut -d' ' -f1)
key=$(docker run --rm -v e2b_seed-state:/run/e2b --entrypoint cat "$img" /run/e2b/team-api-key)
docker run --rm --network host -v "$dir":/build:ro -w /app -e E2B_API_URL=http://127.0.0.1:3000 \
  -e E2B_SANDBOX_URL=http://127.0.0.1:3002 -e E2B_API_KEY="$key" -e E2B_TEMPLATE_ALIAS="$alias" -e IMAGE_REF="$ref" \
  --entrypoint sh "$img" -c 'mkdir -p /app/t && cp -r /build/. /app/t/ && node /app/t/build.mjs && node /app/t/smoke.mjs' \
  > /var/log/e2b-sandbox-build.log 2>&1 || {
  grep -vE '\[debug\]' /var/log/e2b-sandbox-build.log | tail -n 60 >&2
  exit 1
}
grep -vE '\[debug\]' /var/log/e2b-sandbox-build.log | tail -n 20
done
# Written once every alias is built, so an alias still on an older image is never skipped.
install -d "$(dirname "$marker")"
echo "$ref" > "$marker"
