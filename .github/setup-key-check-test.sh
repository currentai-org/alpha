#!/usr/bin/env bash
# deploy/setup.sh asks the provider whether it takes the key. A refusal is named, at a terminal (which asks
# again) and from the environment; a provider that can't be reached still gets a .env; and the key is never
# printed or on curl's command line. A stand-in provider answers on localhost, and curl is wrapped to record
# its arguments.
#
#   .github/setup-key-check-test.sh
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
server=""
trap '[ -z "$server" ] || kill "$server" 2>/dev/null; rm -rf "$work"' EXIT
good='sk-good"key\1' bad=sk-mistyped-key-test

cat >"$work/provider.py" <<'PY'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        ok = self.path == "/v1/models" and self.headers.get("Authorization") == "Bearer " + sys.argv[1]
        self.send_response(200 if ok else 401)
        self.end_headers()
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
print(s.server_port, flush=True)
s.serve_forever()
PY
python3 "$work/provider.py" "$good" >"$work/port" &
server=$!
for _ in $(seq 50); do [ -s "$work/port" ] && break; sleep 0.1; done
url=http://127.0.0.1:$(cat "$work/port")/v1

mkdir "$work/bin"
printf '#!/bin/sh\nprintf "%%s\\n" "$@" >>"%s/argv"\nexec %s "$@"\n' "$work" "$(command -v curl)" >"$work/bin/curl"
chmod +x "$work/bin/curl"
export PATH="$work/bin:$PATH"

fail() { echo "FAIL: $1"; [ ! -e "$work/$run.log" ] || cat "$work/$run.log"; exit 1; }
fresh() { run=$1; mkdir "$work/$1" && cp "$here"/deploy/{setup.sh,features.tsv,presets.tsv} "$work/$1/"; }
scripted() { # scripted URL KEY
	(cd "$work/$run" && ALPHA_LEAVE=providers ALPHA_KEYS=own-model-server ALPHA_PAY=yes ALPHA_UPLOADS=off \
		ALPHA_PICK=agent=off ALPHA_BASE_URL=$1 ALPHA_API_KEY=$2 ALPHA_MODELS=m ./setup.sh </dev/null >"$work/$run.log" 2>&1) ||
		fail "setup.sh exited non-zero ($run)"
}
quiet() { # the key this run used is in its .env, and nowhere else
	if grep -qF "$1" "$work/$run.log"; then fail "setup.sh printed the key ($run)"; fi
	if grep -qF "$1" "$work/argv"; then fail "the key was on curl's command line ($run)"; fi
}

fresh refused
scripted "$url" "$bad"
grep -q "refused the API key (401)" "$work/refused.log" || fail "a refused key was not named"
grep -qxF "OPENAI_API_KEY=$bad" "$work/refused/.env" || fail "a refused key stopped .env being written"
quiet "$bad"

fresh accepted
scripted "$url" "$good"
if grep -q "refused" "$work/accepted.log"; then fail "a good key was called refused"; fi
grep -qxF "OPENAI_API_KEY=$good" "$work/accepted/.env" || fail "a good key is not in .env"
quiet "$good"

fresh unreachable
scripted http://127.0.0.1:9/v1 "$bad"
if grep -q "refused the API key" "$work/unreachable.log"; then fail "an unreachable provider was called a refusal"; fi
grep -qxF "OPENAI_API_KEY=$bad" "$work/unreachable/.env" || fail "an unreachable provider stopped .env being written"

# At a terminal: the mistyped key, then the right one.
fresh asked
answers=$(printf '%s\n' 2 3 y 2 "" "$url" m y "$bad" "$good")
(cd "$work/asked" && printf '%s\n' "$answers" |
	ALPHA_PICK=agent=off script -qec ./setup.sh /dev/null >"$work/asked.log" 2>&1) || fail "setup.sh at a terminal exited non-zero"
grep -q "refused that key (401)" "$work/asked.log" || fail "a refused key was not asked for again"
if grep -q "refused the API key" "$work/asked.log"; then fail "the corrected key was still called refused"; fi
grep -qxF "OPENAI_API_KEY=$good" "$work/asked/.env" || fail "the corrected key is not in .env"
echo "ok: setup.sh names a key the provider refuses, asks again at a terminal, and never stops for an unreachable provider"
echo "ok: the key is not printed and not on curl's command line"
