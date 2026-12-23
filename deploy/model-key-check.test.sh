#!/usr/bin/env bash
# Checks the published-image stack's model key check (deploy/model-key-check.mjs) against a stand-in provider:
# a refused key stops the start, names OPENAI_API_KEY and never prints the key; a good key, no key and a
# provider that cannot be reached all pass; and web waits for the check. Run by ci.yml's workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
dir=$(mktemp -d)
pid=
trap '[ -z "$pid" ] || kill "$pid" 2>/dev/null; rm -rf "$dir"' EXIT
fails=0
fail() { echo "FAIL $*" >&2; fails=$((fails + 1)); }

# The stand-in provider: GET /v1/models answers 200 to the key "good-key", 403 to "other-team-key", 401 to anything else.
cat > "$dir/provider.py" <<'EOF'
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        auth = self.headers.get("Authorization", "")
        code = {"Bearer good-key": 200, "Bearer other-team-key": 403}.get(auth, 401)
        self.send_response(code); self.send_header("content-type", "application/json"); self.end_headers()
        self.wfile.write(b'{"data":[]}' if code == 200 else b'{"message":"no"}')
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
print(s.server_address[1], flush=True)
s.serve_forever()
EOF
python3 -I "$dir/provider.py" > "$dir/port" &
pid=$!
for _ in $(seq 50); do [ -s "$dir/port" ] && break; sleep 0.1; done
port=$(cat "$dir/port")
[ -n "$port" ] || { echo "FAIL the stand-in provider did not start" >&2; exit 1; }
base=http://127.0.0.1:$port/v1

# run <name> <base url> <key> <want exit>: the check's exit and output, which must never hold the key.
run() {
	OPENAI_BASE_URL=$2 OPENAI_API_KEY=$3 node deploy/model-key-check.mjs > "$dir/$1.out" 2>&1
	local got=$?
	[ "$got" = "$4" ] || fail "$1: exit $got, want $4 ($(cat "$dir/$1.out"))"
	if [ -n "$3" ] && [ "$3" != none ] && grep -qF -- "$3" "$dir/$1.out"; then fail "$1: printed the key"; fi
}

run refused "$base" made-up-key-0123456789 1
grep -q "refused the API key in OPENAI_API_KEY (401)" "$dir/refused.out" || fail "refused: does not name OPENAI_API_KEY and the status: $(cat "$dir/refused.out")"
run other-team "$base" other-team-key 1
grep -q "in OPENAI_API_KEY (403)" "$dir/other-team.out" || fail "other-team: does not name the status: $(cat "$dir/other-team.out")"
run good "$base" good-key 0
run no-key "$base" none 0
run unset-base "" made-up-key-0123456789 0
# With people's own sign-in tokens on, the key is not used, so it is neither sent nor allowed to stop a start.
MODEL_GATEWAY_USES_SIGN_IN=true run sign-in "$base" made-up-key-0123456789 0
grep -q "not used" "$dir/sign-in.out" || fail "sign-in: the key was checked: $(cat "$dir/sign-in.out")"
MODEL_GATEWAY_USES_SIGN_IN=false run sign-in-off "$base" made-up-key-0123456789 1
# A port nothing listens on: a provider that cannot be reached never stops a start.
closed=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
run unreachable "http://127.0.0.1:$closed/v1" made-up-key-0123456789 0

# web starts only once the check has passed, and the check reads the key from its environment. env_file
# names .env, so a stand-in one sits beside the compose file for the run only.
[ ! -e deploy/.env ] || { echo "FAIL deploy/.env exists; run this from a clean checkout" >&2; exit 1; }
printf 'BETTER_AUTH_SECRET=1\nOPENAI_BASE_URL=%s\n' "$base" > deploy/.env
trap '[ -z "$pid" ] || kill "$pid" 2>/dev/null; rm -rf "$dir" deploy/.env' EXIT
cfg=$( (cd deploy && docker compose config --format json) 2> "$dir/config.err") ||
	{ fail "docker compose config: $(cat "$dir/config.err")"; cfg='{}'; }
[ "$(jq -r '.services.web.depends_on["model-key-check"].condition // empty' <<<"$cfg")" = service_completed_successfully ] ||
	fail "web does not wait for model-key-check to complete"
[ "$(jq -r '.services["model-key-check"].environment.OPENAI_BASE_URL // empty' <<<"$cfg")" = "$base" ] ||
	fail "model-key-check does not get OPENAI_BASE_URL"
jq -e '.services["model-key-check"].command | tostring | test("KEY") | not' <<<"$cfg" > /dev/null ||
	fail "model-key-check puts the key on its command line"

[ "$fails" = 0 ] && echo "ok: model key check" || exit 1
