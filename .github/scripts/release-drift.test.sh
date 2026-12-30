#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034 # the check strings expand later, where they run, and read rc and state
# Checks release-drift.sh against a local remote holding release tags and a local stand-in for
# /api/version, for each state it can report. Run by ci.yml's workflow-lint job.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
python3 -I -c '
import sys, http.server, pathlib
d = pathlib.Path(sys.argv[2])
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        code = int((d / "code").read_text()) if (d / "code").exists() else 200
        body = (d / "body").read_bytes() if (d / "body").exists() else b"{}"
        self.send_response(code); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
' 18402 "$dir" &
pid=$!
trap 'kill $pid; rm -rf "$dir"' EXIT
for _ in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:18402/ && break; sleep 0.1; done

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
git init -q --bare "$dir/remote.git"
git init -q "$dir/work"
git -C "$dir/work" remote add origin "$dir/remote.git"
commit() { git -C "$dir/work" commit -q --allow-empty -m "$1" && git -C "$dir/work" rev-parse HEAD; }
git init -q "$dir/clone"
git -C "$dir/clone" remote add origin "$dir/remote.git"
export HOST=example.invalid VERSION_URL=http://127.0.0.1:18402/api/version GITHUB_OUTPUT="$dir/out"

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }
# drift SERVED [CODE]: serve SERVED as the commit with CODE, run the script, keep its exit and state.
drift() {
	echo "{\"commit\":\"$1\"}" > "$dir/body"; echo "${2:-200}" > "$dir/code"; : > "$dir/out"
	(cd "$dir/clone" && "$here/release-drift.sh" > "$dir/log" 2>&1); rc=$?
	state=$(sed -n 's/^state=//p' "$dir/out")
}

drift abc
check "no tag is no-release, exit 0" '[ "$rc" = 0 ] && [ "$state" = no-release ]'

old=$(GIT_COMMITTER_DATE="2001-01-01T00:00:00Z" commit old)
git -C "$dir/work" tag v1.2.0-preview.9 "$old"
git -C "$dir/work" tag v1.2.0-preview.10 "$old"
git -C "$dir/work" push -q origin --tags
drift "$old"
check "the newest pre-release is read by number (preview.10 after preview.9)" 'grep -q "release=v1.2.0-preview.10" "$dir/out"'
check "serving the release is in-sync" '[ "$rc" = 0 ] && [ "$state" = in-sync ]'
drift 0000000000000000000000000000000000000000
check "another commit past the grace is drifted, exit 1" '[ "$rc" = 1 ] && [ "$state" = drifted ]'
drift "$old" 404
check "a 404 at /api/version is no-route, exit 0" '[ "$rc" = 0 ] && [ "$state" = no-route ]'
drift "$old" 500
check "a 500 at /api/version is unread, exit 2" '[ "$rc" = 2 ] && [ "$state" = unread ]'
drift unknown
check "a build with no commit is unread" '[ "$rc" = 2 ] && [ "$state" = unread ]'

new=$(commit new)
git -C "$dir/work" tag -a -m release v1.2.0 "$new"
git -C "$dir/work" push -q origin --tags
drift "$old"
check "a release sorts after its own pre-releases" 'grep -q "release=v1.2.0$" "$dir/out"'
check "another commit inside the grace of a fresh annotated tag is drifting" '[ "$rc" = 0 ] && [ "$state" = drifting ]'
drift "$new"
check "an annotated tag compares by the commit it points at" '[ "$rc" = 0 ] && [ "$state" = in-sync ]'
echo "{\"build\":\"$new\"}" > "$dir/body"; : > "$dir/out"
(cd "$dir/clone" && "$here/release-drift.sh" > "$dir/log" 2>&1); rc=$?
check "the sandbox service's build is read as the commit" '[ "$rc" = 0 ] && grep -q "^state=in-sync" "$dir/out"'
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; cat "$dir/log"; exit 1; }
echo "all cases pass"
