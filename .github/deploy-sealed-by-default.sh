#!/usr/bin/env bash
# A fresh deploy/compose.yaml stack seals people's files with no key set by hand: .env names no master,
# as deploy/README.md's install writes it.
#
#   - the master-key service writes keys/master.json beside compose.yaml, readable by web's user alone;
#   - web says it took that key and turned sealing on;
#   - a document a member uploads to My files is stored as age ciphertext, never as its own bytes, and
#     still downloads byte for byte;
#   - `docker compose down -v`, which deletes every volume, leaves the key, and the next start keeps it.
#
#   .github/deploy-sealed-by-default.sh   # from the repository root, with sudo; ALPHA_IMAGE picks web's image
#
# Run it only on a throwaway host: it writes deploy/.env and deploy/keys/, and at the end it removes the
# stack, its volumes and the key.
set -euo pipefail
root=$PWD
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
[ ! -e keys ] || { echo "deploy/keys exists; refusing to touch a real stack's key" >&2; exit 2; }
work=$(mktemp -d)
{
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	echo "OPENAI_BASE_URL=http://aimock:4010/v1"
	echo "OPENAI_API_KEY=mock-model-no-key"
	echo "FILES_ACCESS_KEY=$(openssl rand -hex 16)"
	echo "FILES_SECRET_KEY=$(openssl rand -hex 32)"
} > .env
export COMPOSE_FILE="compose.yaml:$root/.github/deploy-aimock.compose.yaml"
cleanup() {
	docker compose logs --no-color master-key web > "${DEPLOY_SEALED_LOG:-/dev/null}" 2>&1 || true
	docker compose down -v > /dev/null 2>&1 || true
	# keys/ is root's and its file web's user's (uid 1000), as the master-key service left them.
	sudo rm -rf keys
	rm -f .env
	rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "SEALED BY DEFAULT FAIL: $*" >&2; exit 1; }

docker compose up -d --wait --wait-timeout 600
BASE=http://localhost:3000

sudo test -f keys/master.json || fail "the master-key service wrote no keys/master.json"
perm=$(sudo stat -c '%u %a' keys/master.json)
[ "$perm" = "1000 400" ] || fail "keys/master.json is owner and mode '$perm', not web's user alone (1000 400)"
key_sha=$(sudo sha256sum keys/master.json | cut -d' ' -f1)
echo "ok   the master-key service wrote keys/master.json for web's user alone ($perm)"
# Read the logs whole first: under pipefail, grep -q's early exit makes `logs | grep -q` fail on a match.
docker compose logs --no-color web > "$work/web.log"
grep -q 'master key: kid .* sealing on' "$work/web.log" || fail "web did not say it took the key and turned sealing on"
echo "ok   web took the key and turned sealing on"

# A member uploads a document to My files, the way the page does.
jar="$work/jar"
email="sealed-$(date +%s)@example.org"
body=$(jq -cn --arg e "$email" --arg p "member-$(cat /proc/sys/kernel/random/uuid)" '{email:$e, password:$p, name:"Member"}')
code=$(curl -s -o "$work/signup" -w '%{http_code}' --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" \
	-H 'content-type: application/json' -d "$body" "$BASE/chat/api/auth/sign-up/email")
[ "$code" = 200 ] || fail "sign-up answered HTTP $code: $(head -c 300 "$work/signup")"
marker="sealed-marker-$(cat /proc/sys/kernel/random/uuid)"
name="sealed-$(date +%s).md"
printf '# Sealed by default\n\n%s\n' "$marker" > "$work/$name"
code=$(curl -s -o "$work/upload" -w '%{http_code}' --max-time 60 -c "$jar" -b "$jar" -H "origin: $BASE" \
	-F "file=@$work/$name;type=text/markdown" -F folder=documents "$BASE/api/storage")
case "$code" in 200 | 201) ;; *) fail "the upload answered HTTP $code: $(head -c 300 "$work/upload")" ;; esac
path=$(curl -sf --max-time 30 -b "$jar" -H "origin: $BASE" "$BASE/api/storage" |
	jq -r --arg n "$name" '.files[] | select(.path | endswith("/" + $n)) | .path' | head -n 1) || fail "GET /api/storage failed"
[ -n "$path" ] || fail "My files does not list $name after its upload"
code=$(curl -s -o "$work/down" -w '%{http_code}' --max-time 30 -b "$jar" -H "origin: $BASE" -G \
	--data-urlencode "path=$path" "$BASE/api/storage/file")
[ "$code" = 200 ] || fail "downloading $path answered HTTP $code"
cmp -s "$work/$name" "$work/down" || fail "$path downloads different bytes from the ones uploaded"
echo "ok   $path uploaded and downloads byte for byte"

# What the store holds: every file under /data/files, read as web's user, by its first line and whether it
# carries the document's marker.
docker compose exec -T web /nodejs/bin/node --input-type=module -e '
import fs from "node:fs";
import p from "node:path";
const marker = process.argv[1];
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(p.join(d, e.name)) : [p.join(d, e.name)]));
for (const f of walk("/data/files")) {
	const b = fs.readFileSync(f);
	console.log(`${b.subarray(0, 21).toString("latin1") === "age-encryption.org/v1" ? "age" : "plain"} ${b.includes(marker) ? "marker" : "-"} ${f}`);
}' "$marker" > "$work/stored"
sed 's/^/     /' "$work/stored"
! grep -q ' marker ' "$work/stored" || fail "the store holds the document's bytes in the clear"
grep -q '^age ' "$work/stored" || fail "the store holds no age ciphertext"
echo "ok   the store holds the document only as age ciphertext"

# down -v deletes every volume; the key is not in one.
docker compose down -v > /dev/null
sudo test -f keys/master.json || fail "down -v deleted keys/master.json"
docker compose up -d --wait --wait-timeout 600
docker compose logs --no-color master-key > "$work/master-key.log"
grep -q 'already exists; left as it is' "$work/master-key.log" || fail "the second start did not keep the key"
after=$(sudo sha256sum keys/master.json | cut -d' ' -f1)
[ "$after" = "$key_sha" ] || fail "keys/master.json changed across down -v and up"
echo "ok   down -v leaves keys/master.json, and the next start keeps it"
echo "SEALED BY DEFAULT PASS"
