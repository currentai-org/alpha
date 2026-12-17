#!/bin/bash
# Installed by snapshot-janitor.tf and run hourly by its systemd timer. Embed keeps a paused sandbox's snapshot as a
# build directory under template storage and a cached copy under /orchestrator/build, and deletes neither when the
# build leaves its database. Left alone, those orphans fill the disk, and a full disk makes pauses answer 503,
# creates 500 and the API 401.
#
# Killing a paused sandbox only soft-deletes its snapshot env (`envs.deleted_at`): the env's builds stay in
# env_builds and their files stay on disk, so killed sandboxes would fill the disk too. A build
# therefore counts as live while an env not deleted for an hour still holds it, directly or through
# env_build_assignments.
#
# A build is also kept while any kept build is layered on it, however many layers down. A build's rootfs
# and memfile are diffs over its parents' files, and the parents are named only in the build's own headers
# (<build>/rootfs.ext4.header and <build>/memfile.header under template storage), not in the database. Those headers
# are binary: a build id is 16 raw UUID bytes, inside an LZ4 frame from header version 4 on. A header that cannot be
# read or decoded deletes nothing, and so does a kept build with a rootfs or memfile and no header for it.
#
# This deletes a build's files only when the database answered and the build is kept by neither rule, and only once
# the files are an hour old, so a snapshot still being written is never touched. An unreadable database deletes
# nothing. Every deleted entry is logged with its build id. JANITOR_DRY_RUN=1 prints what it would delete and
# deletes nothing.
set -euo pipefail
STORE=${JANITOR_STORE:-/var/lib/e2b/storage}
CACHE=${JANITOR_CACHE:-/orchestrator/build}
DRY_RUN=${JANITOR_DRY_RUN:-}
MIN_AGE_MIN=60
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

# A template keeps every build it ever had in env_builds, each with its own tag assignment, so the rule above
# would keep a rebuilt template's old builds forever. A template's build is kept only while a tag's newest
# assignment names it, for a day after a newer assignment replaced it, and while the template has a running
# sandbox, which may have started from it. The running sandboxes come from this host's API; when it doesn't
# answer, every template keeps all its builds.
held=$(curl -fsS -m 10 -H "X-API-Key: $(sed -n 's/^TEAM_API_KEY=//p' "${JANITOR_ENV:-/opt/e2b/.env}")" \
  "${JANITOR_API:-http://127.0.0.1:3000}/v2/sandboxes?state=running" \
  | python3 -c '
import json, re, sys
ids = {s["templateID"] for s in json.load(sys.stdin)}
if not all(re.fullmatch(r"[a-z0-9]+", i) for i in ids):
    sys.exit("a running sandbox has an unexpected template id")
print(",".join("'"'"'%s'"'"'" % i for i in sorted(ids)))') \
  || held=all
echo "snapshot-janitor: templates with a running sandbox: ${held:-none}"
case $held in all) running="true" ;; "") running="false" ;; *) running="e.id in ($held)" ;; esac

builds=$(docker exec -i e2b-postgres-1 sh -c 'psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-postgres}" -At -v ON_ERROR_STOP=1' <<SQL
with live as (select id from envs where deleted_at is null or deleted_at > now() - interval '1 hour'),
template as (select e.id, ($running) as running from envs e where e.source = 'template'),
newest as (select distinct on (env_id, tag) env_id, tag, build_id, created_at from env_build_assignments
  where env_id in (select id from template) order by env_id, tag, created_at desc),
template_kept as (select build_id from newest
  union select a.build_id from env_build_assignments a join newest n on n.env_id = a.env_id and n.tag = a.tag
    where n.created_at > now() - interval '1 day'
  union select b.id from env_builds b join template t on t.id = b.env_id
    where t.running or b.created_at > now() - interval '1 day')
select b.id from env_builds b where b.env_id is null
  or (b.env_id in (select id from live) and b.env_id not in (select id from template))
union select a.build_id from env_build_assignments a
  where a.env_id in (select id from live) and a.env_id not in (select id from template)
union select build_id from template_kept where build_id in
  (select b.id from env_builds b where b.env_id in (select id from live))
SQL
) || { echo "snapshot-janitor: database unreadable, deleting nothing"; exit 0; }
[ -n "$builds" ] || { echo "snapshot-janitor: database lists no builds, deleting nothing"; exit 0; }

# Each entry's first 36 characters are its build id: a directory under templates and build-cache, a
# "<id>-memfile-…" or "<id>-rootfs.ext4-…" file under the cache.
entries=()
candidates=()
for entry in "$STORE"/templates/* "$STORE"/build-cache/* "$CACHE"/*; do
  [ -e "$entry" ] || continue
  id=$(basename "$entry" | cut -c1-36)
  [[ $id =~ $UUID_RE ]] || continue
  grep -qxF "$id" <<<"$builds" && continue
  entries+=("$entry")
  candidates+=("$id")
done

# Reads the kept builds (stdin) and their headers under template storage ($1), and prints each candidate (the
# remaining arguments) that a kept build is layered on, adding it to the kept set so its own parents are found too.
# Exits non-zero when any header it needs cannot be read. Header layout: e2b-dev/infra
# packages/shared/pkg/storage/header (serialization.go, serialization_v3.go, serialization_v4.go).
read -r -d '' KEEP_PARENTS <<'PY' || true
import os, struct, sys, uuid

METADATA_SIZE = 64  # Version, BlockSize, Size, Generation (uint64 LE), BuildId, BaseBuildId (16 bytes each)
FLAGS_AND_SIZE = 5  # V4+: uint8 flags, uint32 LE uncompressed size, then an LZ4 frame
LAYERS = ("rootfs.ext4", "memfile")


def fail(msg):
    print(f"snapshot-janitor: {msg}, deleting nothing", file=sys.stderr)
    sys.exit(1)


def header_bytes(path):
    with open(path, "rb") as f:
        data = f.read()
    if len(data) < METADATA_SIZE:
        fail(f"header {path} is {len(data)} bytes, shorter than its metadata")
    version = struct.unpack_from("<Q", data)[0] & 0xFFFF
    if version in (1, 2, 3):
        return data  # metadata, then 40-byte mappings carrying each build id raw
    if version in (4, 5):
        if len(data) < METADATA_SIZE + FLAGS_AND_SIZE:
            fail(f"header {path} is too short for version {version}")
        try:
            import lz4.frame
        except ImportError:
            fail(f"header {path} is version {version} (LZ4) and python3 has no lz4 module")
        size = struct.unpack_from("<I", data, METADATA_SIZE + 1)[0]
        try:
            block = lz4.frame.decompress(data[METADATA_SIZE + FLAGS_AND_SIZE:])
        except Exception as e:  # any decode failure is an unreadable header
            fail(f"header {path} did not decompress: {e}")
        if len(block) != size:
            fail(f"header {path} decompressed to {len(block)} bytes, not {size}")
        return data[:METADATA_SIZE] + block
    fail(f"header {path} has unknown version {version}")


def headers_of(templates, build):
    d = os.path.join(templates, build)
    if not os.path.isdir(d):
        return []  # nothing on disk, so nothing it is layered on can be read through it
    names = os.listdir(d)
    found = []
    for layer in LAYERS:
        header = layer + ".header"
        if header in names:
            found.append(os.path.join(d, header))
        elif any(n.startswith(layer) for n in names):
            fail(f"kept build {build} has {layer} data and no {header}")
    return found


templates = sys.argv[1]
candidates = {c: uuid.UUID(c).bytes for c in sys.argv[2:]}
queue = [line.strip() for line in sys.stdin if line.strip()]
seen = set(queue)
while queue:
    build = queue.pop()
    for path in headers_of(templates, build):
        try:
            blob = header_bytes(path)
        except OSError as e:
            fail(f"header {path} unreadable: {e}")
        for cand, raw in list(candidates.items()):
            if raw in blob:
                del candidates[cand]
                if cand not in seen:
                    seen.add(cand)
                    queue.append(cand)
                    print(cand)
PY

if [ ${#candidates[@]} -gt 0 ]; then
  mapfile -t unique < <(printf '%s\n' "${candidates[@]}" | sort -u)
  parents=$(printf '%s\n' "$builds" | python3 -c "$KEEP_PARENTS" "$STORE/templates" "${unique[@]}") \
    || { echo "snapshot-janitor: could not read the kept builds' headers, deleting nothing"; exit 0; }
  for id in $parents; do echo "snapshot-janitor: keeping $id, a kept build is layered on it"; done
  builds=$(printf '%s\n%s\n' "$builds" "$parents")
fi

freed=0
for entry in ${entries[@]+"${entries[@]}"}; do
  id=$(basename "$entry" | cut -c1-36)
  grep -qxF "$id" <<<"$builds" && continue
  [ -n "$(find "$entry" -maxdepth 0 -mmin +"$MIN_AGE_MIN")" ] || continue
  kb=$(du -sk "$entry" | cut -f1)
  if [ -n "$DRY_RUN" ]; then
    echo "snapshot-janitor: would delete build $id: $entry ($((kb / 1024)) MiB)"
  else
    rm -rf -- "$entry"
    echo "snapshot-janitor: deleted build $id: $entry ($((kb / 1024)) MiB)"
  fi
  freed=$((freed + kb))
done
echo "snapshot-janitor: ${DRY_RUN:+would have }freed $((freed / 1024)) MiB; $(df -h / | awk 'NR==2 {print $3 " of " $2 " used (" $5 ")"}')"
