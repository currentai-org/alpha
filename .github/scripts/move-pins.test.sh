#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034 # the check strings expand later, where they run, and read rc
# Checks move-pins.sh on a copy of this repository's four pinned files, against a local stand-in for
# the registry's anonymous token and manifest endpoints. Run by ci.yml's workflow-lint job.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
dir=$(mktemp -d)
python3 -I -c '
import sys, http.server, pathlib
d = pathlib.Path(sys.argv[2])
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path.startswith("/token"):
            body = b"{\"token\":\"anonymous\"}"; code = 200
        else:
            published = (d / "published").read_text().split() if (d / "published").exists() else []
            code = 200 if self.path.rsplit("/", 1)[-1] in published else 404; body = b"{}"
        self.send_response(code); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
' 18404 "$dir" &
pid=$!
trap 'kill $pid; rm -rf "$dir"' EXIT
for _ in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:18404/token && break; sleep 0.1; done
export REGISTRY=http://127.0.0.1:18404 GITHUB_OUTPUT="$dir/out"

# fresh: a copy of the script and the four files as main has them.
fresh() {
	rm -rf "$dir/repo"; mkdir -p "$dir/repo/.github/scripts" "$dir/repo/deploy" "$dir/repo/selfhost"
	cp "$here/move-pins.sh" "$dir/repo/.github/scripts/"
	for f in deploy/compose.yaml deploy/README.md selfhost/compose.release.yaml selfhost/README.md; do cp "$root/$f" "$dir/repo/$f"; done
	cp -r "$dir/repo" "$dir/before"
}
move() { : > "$dir/out"; "$dir/repo/.github/scripts/move-pins.sh" "$1" > "$dir/log" 2>&1; rc=$?; }
pinned() { grep -oE 'ghcr\.io/currentai-org/alpha:[0-9][^} ]*' "$dir/repo/deploy/compose.yaml" | sed -n '1s#.*:##p'; }

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }

fresh
old=$(pinned)
next="${old%.*}.$(( ${old##*.} + 1 ))"
move "$next"
check "an unpublished version leaves the pins, exit 1" '[ "$rc" = 1 ] && [ "$(pinned)" = "$old" ]'

echo "$next" > "$dir/published"
move "v$next"
check "a published version moves the pins, from a v tag too" '[ "$rc" = 0 ] && [ "$(pinned)" = "$next" ] && grep -q "^moved=true$" "$dir/out"'
check "no file still names the old version on a marked line" '! grep -rnF "$old" "$dir/repo/deploy" "$dir/repo/selfhost"'
check "every line that changed was a version" \
	'[ "$(diff -r "$dir/before" "$dir/repo" | grep -c "^>")" = "$(diff -r "$dir/before" "$dir/repo" | grep "^>" | grep -cF "$next")" ]'
check "the README download block moved with the image pins" 'grep -q "gh release download v$next" "$dir/repo/deploy/README.md"'

move "$next"
check "moving to the pinned version again changes nothing" '[ "$rc" = 0 ] && grep -q "^moved=false$" "$dir/out"'
echo "0.0.1" >> "$dir/published"
move 0.0.1
check "an older version leaves the pins" '[ "$rc" = 0 ] && [ "$(pinned)" = "$next" ] && grep -q "^moved=false$" "$dir/out"'
# From preview.N to preview.N0: the old tag is a prefix of the new one.
fresh
old=$(pinned)
long="${old}0"
echo "$long" > "$dir/published"
move "$long"
check "a new tag the old one is a prefix of still moves" '[ "$rc" = 0 ] && [ "$(pinned)" = "$long" ]'
move not-a-version
check "a tag that is not a release version fails" '[ "$rc" = 1 ]'
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; cat "$dir/log"; exit 1; }
echo "all cases pass"
