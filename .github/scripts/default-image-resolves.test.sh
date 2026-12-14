#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034 # the check strings expand later, where they run, and read rc and state
# Checks default-image-resolves.sh against a local repository and a local stand-in for the registry's
# anonymous token and manifest endpoints, for each state it can report. Run by ci.yml's workflow-lint job.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
# The stand-in answers 200 for a tag or digest listed in $dir/published, 404 for any other, and $dir/code if
# set. Its token endpoint refuses (401) a repository listed in $dir/refused, as ghcr does a private one. It also
# stands in for GitHub's API: a workflow-runs query gets $dir/runs (no runs when absent), or $dir/apicode if set.
python3 -I -c '
import sys, http.server, pathlib
d = pathlib.Path(sys.argv[2])
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path.startswith("/repos/"):
            apicode = int((d / "apicode").read_text()) if (d / "apicode").exists() else 200
            runs = (d / "runs").read_text() if (d / "runs").exists() else "{\"workflow_runs\":[]}"
            (d / "api-path").write_text(self.path)
            body = runs.encode() if apicode == 200 else b"{}"
            self.send_response(apicode); self.send_header("Content-Length", str(len(body))); self.end_headers()
            self.wfile.write(body)
            return
        if self.path.startswith("/token"):
            refused = (d / "refused").read_text().split() if (d / "refused").exists() else []
            code = 401 if any(("repository:" + r + ":") in self.path for r in refused) else 200
            body = b"{\"token\":\"anonymous\"}" if code == 200 else b"{}"
        else:
            tag = self.path.rsplit("/", 1)[-1]
            published = (d / "published").read_text().split() if (d / "published").exists() else []
            code = int((d / "code").read_text()) if (d / "code").exists() else (200 if tag in published else 404)
            body = b"{}"
        self.send_response(code); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
' 18403 "$dir" &
pid=$!
trap 'kill $pid; rm -rf "$dir"' EXIT
for _ in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:18403/token && break; sleep 0.1; done

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
export REGISTRY=http://127.0.0.1:18403 GITHUB_API=http://127.0.0.1:18403 GITHUB_OUTPUT="$dir/out"
unset GITHUB_TOKEN
git init -q "$dir/work"
# pin TAG [DATE]: commit a compose default and a README line pinning TAG, dated DATE.
pin() {
	printf 'image: ${ALPHA_IMAGE:-ghcr.io/currentai-org/alpha:%s} # x-release-please-version\n' "$1" > "$dir/work/compose.yaml"
	printf 'cosign verify ghcr.io/currentai-org/alpha:%s\n' "$1" > "$dir/work/README.md"
	git -C "$dir/work" add -A && GIT_COMMITTER_DATE=${2:-} GIT_AUTHOR_DATE=${2:-} git -C "$dir/work" commit -q -m "pin $1"
}

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }
resolve() {
	: > "$dir/out"
	(cd "$dir/work" && "$here/default-image-resolves.sh" > "$dir/log" 2>&1); rc=$?
	state=$(sed -n 's/^state=//p' "$dir/out")
}

echo "first" > "$dir/work/notes.txt"; git -C "$dir/work" add -A && git -C "$dir/work" commit -q -m start
resolve
check "no pin in any file is unread, exit 2" '[ "$rc" = 2 ] && [ "$state" = unread ]'

pin 1.2.0-preview.9 "2001-01-01T00:00:00Z"
echo 1.2.0-preview.9 > "$dir/published"
resolve
check "a published pin is published, exit 0" '[ "$rc" = 0 ] && [ "$state" = published ]'

printf 'see ghcr.io/currentai-org/alpha:9.9.9-preview.1\n' > "$dir/work/CHANGELOG.md"
mkdir -p "$dir/work/.github" && printf 'fake ghcr.io/currentai-org/alpha:9.9.9-preview.2\n' > "$dir/work/.github/a.test.sh"
git -C "$dir/work" add -A && git -C "$dir/work" commit -q -m changelog
resolve
check "a tag named only in CHANGELOG.md or under .github/ is not a pin" '[ "$rc" = 0 ] && [ "$state" = published ]'

pin 1.2.0-preview.10 "2001-01-02T00:00:00Z"
resolve
check "an unpublished pin past the grace is missing, exit 1" '[ "$rc" = 1 ] && [ "$state" = missing ]'
check "missing names the tag" 'grep -q "^missing=1.2.0-preview.10$" "$dir/out"'
check "the log names each file and line that pins it" 'grep -q "README.md:1 compose.yaml:1" "$dir/log"'

printf 'cosign verify ghcr.io/currentai-org/alpha:1.2.0-preview.10\nagain ghcr.io/currentai-org/alpha:1.2.0-preview.10\n' > "$dir/work/README.md"
git -C "$dir/work" add -A && git -C "$dir/work" commit -q -m "a fresh edit naming the tag again"
resolve
check "a later edit naming the tag again does not restart the grace" '[ "$rc" = 1 ] && [ "$state" = missing ]'

pin 1.2.0-preview.11
resolve
check "an unpublished pin inside the grace is pending, exit 0" '[ "$rc" = 0 ] && [ "$state" = pending ]'
PIN_GRACE_HOURS=0 resolve
check "with no grace the same pin is missing" '[ "$rc" = 1 ] && [ "$state" = missing ]'
check "the publish runs asked for are the tag's push" 'grep -q "workflows/image.yml/runs?branch=v1.2.0-preview.11&event=push" "$dir/api-path"'
run() { printf '{"workflow_runs":[{"status":"%s","conclusion":%s,"html_url":"https://example.invalid/run/1"}]}' "$1" "$2" > "$dir/runs"; }
run completed '"failure"'
resolve
check "inside the grace, a failed Publish image run is missing, exit 1" '[ "$rc" = 1 ] && [ "$state" = missing ]'
check "the log names the failed run" 'grep -q "Publish image run ended failure, .*https://example.invalid/run/1" "$dir/log"'
run completed '"cancelled"'
resolve
check "inside the grace, a cancelled Publish image run is missing" '[ "$rc" = 1 ] && [ "$state" = missing ]'
run in_progress null
resolve
check "inside the grace, a Publish image run still going is pending" '[ "$rc" = 0 ] && [ "$state" = pending ]'
run completed '"success"'
resolve
check "inside the grace, a run that passed while the tag is not up yet is pending" '[ "$rc" = 0 ] && [ "$state" = pending ]'
run completed '"failure"'; echo 503 > "$dir/apicode"
resolve
check "inside the grace, unreadable publish runs leave it pending" '[ "$rc" = 0 ] && [ "$state" = pending ]'
rm -f "$dir/runs" "$dir/apicode"

echo 500 > "$dir/code"
resolve
check "a registry error is unread, exit 2" '[ "$rc" = 2 ] && [ "$state" = unread ]'
rm -f "$dir/code"

echo 1.2.0-preview.11 >> "$dir/published"
resolve
check "once the tag is published the pin is published" '[ "$rc" = 0 ] && [ "$state" = published ]'

# Another project's image a compose file under deploy/ pulls, pinned by tag and digest: the digest is asked for.
d1=sha256:$(printf '1%.0s' $(seq 64)) d2=sha256:$(printf '2%.0s' $(seq 64))
mkdir -p "$dir/work/deploy"
printf '    image: ${LLAMACPP_IMAGE:-ghcr.io/example/server:1.0@%s}\n# the image ghcr.io/example/server, named in prose\n' "$d1" > "$dir/work/deploy/compose.yaml"
git -C "$dir/work" add -A && git -C "$dir/work" commit -q -m "a third-party pin"
echo "$d1" >> "$dir/published"
resolve
check "a published third-party digest pin is published" '[ "$rc" = 0 ] && [ "$state" = published ]'
check "a bare image name in prose is not a pin" '! grep -q "ghcr.io/example/server is not" "$dir/log"'

printf '    image: ghcr.io/example/server:1.0@%s\n' "$d2" > "$dir/work/deploy/compose.yaml"
git -C "$dir/work" add -A && git -C "$dir/work" commit -q -m "a third-party pin nobody published"
resolve
check "a missing third-party pin is missing at once, with no grace" '[ "$rc" = 1 ] && [ "$state" = missing ]'
check "the log names the image, file and line" 'grep -q "^MISSING ghcr.io/example/server:1.0@$d2 .*(deploy/compose.yaml:1)$" "$dir/log"'

printf '    image: ghcr.io/example/private:2.0\n' > "$dir/work/deploy/compose.yaml"
git -C "$dir/work" add -A && git -C "$dir/work" commit -q -m "a pin on a repository nobody may pull"
echo example/private > "$dir/refused"
resolve
check "an image whose repository refuses a pull token is missing" '[ "$rc" = 1 ] && grep -q "answered 401" "$dir/log"'
rm -f "$dir/refused"
git -C "$dir/work" rm -q deploy/compose.yaml && git -C "$dir/work" commit -q -m "third-party pins gone"

# The Datasette image a release tag also publishes, pinned beside alpha's own.
datasette() {
	mkdir -p "$dir/work/deploy"
	printf '    image: ghcr.io/currentai-org/alpha-datasette:%s # x-release-please-version\n' "$1" > "$dir/work/deploy/compose.yaml"
	git -C "$dir/work" add -A && GIT_COMMITTER_DATE=${2:-} GIT_AUTHOR_DATE=${2:-} git -C "$dir/work" commit -q -m "datasette $1"
}
datasette 1.2.0-preview.12
resolve
check "a fresh datasette pin its release has not published yet is pending, exit 0" '[ "$rc" = 0 ] && [ "$state" = pending ]'
check "the publish runs asked for are the datasette workflow's" 'grep -q "workflows/datasette-image.yml/runs?branch=v1.2.0-preview.12&event=push" "$dir/api-path"'
check "missing names the datasette image in full" 'grep -q "^missing=ghcr.io/currentai-org/alpha-datasette:1.2.0-preview.12$" "$dir/out"'
run completed '"failure"'
resolve
check "a fresh datasette pin whose build failed is missing, exit 1" '[ "$rc" = 1 ] && [ "$state" = missing ]'
rm -f "$dir/runs"
echo currentai-org/alpha-datasette > "$dir/refused"
resolve
check "a datasette package nobody may pull is missing at once" '[ "$rc" = 1 ] && [ "$state" = missing ] && grep -q "answered 401" "$dir/log"'
rm -f "$dir/refused"
datasette 1.2.0-preview.8 "2001-01-03T00:00:00Z"
resolve
check "a datasette pin past the grace is missing, exit 1" '[ "$rc" = 1 ] && [ "$state" = missing ]'
git -C "$dir/work" rm -q deploy/compose.yaml && git -C "$dir/work" commit -q -m "the datasette pin gone"

# A release after weeks of its own previews: 1.2.0 is a prefix of every 1.2.0-preview.N pin before it.
printf 'keep ghcr.io/currentai-org/alpha:1.2.0-preview.11 for the old stack\n' > "$dir/work/old.md"
git -C "$dir/work" add -A && git -C "$dir/work" commit -q -m "an old preview pin left in place"
pin 1.2.0
resolve
check "a fresh release pin after its previews is pending, not aged from the first preview" '[ "$rc" = 0 ] && [ "$state" = pending ]'
check "the release's lines leave out its previews' lines" 'grep -q "^MISSING 1.2.0, .*(README.md:1 compose.yaml:1)$" "$dir/log"'
# A fresh missing pin beside one missing since 2001: the old one decides.
printf 'keep ghcr.io/currentai-org/alpha:1.2.0-preview.10 too\n' > "$dir/work/older.md"
git -C "$dir/work" add -A && git -C "$dir/work" commit -q -m "a long-missing pin left beside the fresh one"
resolve
check "a fresh missing pin does not hide one missing past the grace" '[ "$rc" = 1 ] && [ "$state" = missing ]'
check "missing names both tags" 'grep -q "^missing=1.2.0 1.2.0-preview.10$" "$dir/out"'
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; cat "$dir/log"; exit 1; }
echo "all cases pass"
