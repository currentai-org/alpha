#!/usr/bin/env bash
# neon-snapshot.sh snapshot, against a stand-in Neon API: when the branch cannot be made, the deploy
# step that calls it (`id=$(neon-snapshot.sh snapshot …)` under bash -e) must stop before it migrates.
# Covers a bad key, a refused branch (the branch-count limit), a failed operation and a success that
# names no branch, plus the success it must still pass.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
port=18402
cat > "$dir/stub.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
scenario_file = sys.argv[2]
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
    def scenario(self): return open(scenario_file).read().strip()
    def do_GET(self):
        s = self.scenario()
        if s == "bad-key": return self.send(401, {"message": "authorization failed"})
        if "/operations/" in self.path:
            return self.send(200, {"operation": {"status": "failed" if s == "op-failed" else "finished"}})
        return self.send(200, {"branches": []})
    def do_POST(self):
        s = self.scenario()
        if s == "limit": return self.send(422, {"message": "branches limit exceeded"})
        if s == "no-id": return self.send(201, {"operations": []})
        return self.send(201, {"branch": {"id": "br-new-1"}, "operations": [{"id": "op-1"}]})
HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
echo ok > "$dir/scenario"
python3 "$dir/stub.py" "$port" "$dir/scenario" &
stub=$!
trap 'kill $stub 2>/dev/null; rm -rf "$dir"' EXIT
for _ in $(seq 1 50); do curl -s "http://127.0.0.1:$port/projects/p/branches" >/dev/null && break; sleep 0.1; done

export NEON_API_URL="http://127.0.0.1:$port" NEON_API_KEY=k NEON_PROJECT_ID=p NEON_BRANCH_ID=br-main
fails=0
# The deploy step's own shape: bash -e, the id captured by command substitution, then the migrate.
step() { bash -e -c 'id=$("$1" snapshot v9.9.9); echo "snapshot $id"; echo MIGRATE' _ "$here/neon-snapshot.sh" 2>/dev/null || true; }
for s in bad-key limit op-failed no-id; do
	echo "$s" > "$dir/scenario"
	if grep -q MIGRATE <<<"$(step)"; then echo "FAIL $s: the step went on to migrate"; fails=1; else echo "ok   $s: the step stops before the migrate"; fi
done
echo ok > "$dir/scenario"
out=$(step)
if grep -q '^snapshot br-new-1$' <<<"$out" && grep -q MIGRATE <<<"$out"; then echo "ok   success: snapshot br-new-1, then the migrate"; else echo "FAIL success: $out"; fails=1; fi
# needed: a commit compared with itself adds no migration, unless SNAPSHOT_FORCE asks for the snapshot anyway.
plain=$("$here/neon-snapshot.sh" needed HEAD HEAD)
forced=$(SNAPSHOT_FORCE=true "$here/neon-snapshot.sh" needed HEAD HEAD)
if [ "$plain" = false ] && [ "$forced" = true ]; then echo "ok   needed: false with no new migration, true when forced"; else echo "FAIL needed: plain=$plain forced=$forced"; fails=1; fi
exit "$fails"
