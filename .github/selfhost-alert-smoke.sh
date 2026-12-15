#!/usr/bin/env bash
# ALERT_URL reaches the operator from both places that post to it (README.md "Alerts"), read at a receiver
# on this host that keeps every POST body:
#   - deploy/update.sh run where it must fail (outside a git checkout) posts its failure line. Its rollback
#     goes through the same fail(), which deploy/update.test.sh checks with a stand-in curl.
#   - selfhost/'s --profile monitor started on its own, with no web to answer, posts "web failing" once its
#     /healthcheck has failed twice in a row.
#
#   .github/selfhost-alert-smoke.sh   # from the repository root, on a throwaway Linux host with Docker
#
# Budget: about 3 minutes on a GitHub-hosted runner, most of it Gatus's two checks 30 s apart. Prints `ok`
# and `FAIL` lines and the bodies received, then `ALERT SMOKE PASS` or `ALERT SMOKE FAIL`.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
port=18765
fail=0
receiver=""
made_env=0
cleanup() {
	(cd "$root/selfhost" && docker compose -p alpha-alert --profile monitor down -v > /dev/null 2>&1) || true
	[ "$made_env" = 0 ] || rm -f "$root/selfhost/.env"
	[ -z "$receiver" ] || kill "$receiver" 2> /dev/null || true
	rm -rf "$work"
}
trap cleanup EXIT
ok() { echo "ok   $*"; }
bad() {
	echo "FAIL $*"
	fail=1
}

# The receiver: answers every POST with 204 and appends "<path> <body>" to $work/received.
cat > "$work/receiver.py" << 'PY'
import http.server, sys
out = sys.argv[2]
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode("utf-8", "replace")
        with open(out, "a") as f:
            f.write(f"{self.path} {body}\n")
        self.send_response(204)
        self.end_headers()
    def log_message(self, *a):
        pass
http.server.ThreadingHTTPServer(("0.0.0.0", int(sys.argv[1])), H).serve_forever()
PY
: > "$work/received"
python3 -I "$work/receiver.py" "$port" "$work/received" &
receiver=$!
for _ in $(seq 1 20); do
	curl -fsS -o /dev/null -X POST --data-binary ready "http://127.0.0.1:$port/ready" 2> /dev/null && break
	sleep 0.5
done
grep -q '^/ready ready$' "$work/received" || { echo "FAIL the receiver did not start"; echo "ALERT SMOKE FAIL"; exit 1; }

# 1. update.sh outside a git checkout: fail() posts the reason.
mkdir "$work/host"
cp "$root/deploy/update.sh" "$work/host/update.sh"
echo "ALERT_URL=http://127.0.0.1:$port/update" > "$work/host/.env"
if (cd "$work/host" && ./update.sh > "$work/update.log" 2>&1); then
	bad "update.sh outside a git checkout exited 0"
fi
if grep -q '^/update Alpha update.sh on .*not in a git checkout' "$work/received"; then
	ok "update.sh posted its failure to ALERT_URL"
else
	bad "update.sh posted nothing to ALERT_URL"
	sed 's/^/     /' "$work/update.log"
fi

# 2. The monitor profile alone: web never answers, so Gatus posts "web failing".
if [ ! -e "$root/selfhost/.env" ]; then
	: > "$root/selfhost/.env"
	made_env=1
fi
cd "$root/selfhost"
export ALERT_URL="http://host.docker.internal:$port/monitor" BETTER_AUTH_SECRET=alert-smoke-not-a-secret
docker compose -p alpha-alert --profile monitor up -d --no-deps monitor
deadline=$((SECONDS + 150))
until grep -q '^/monitor Alpha monitor: web failing' "$work/received" || [ "$SECONDS" -ge "$deadline" ]; do sleep 5; done
if grep -q '^/monitor Alpha monitor: web failing' "$work/received"; then
	ok "the monitor profile posted web failing to ALERT_URL in $((SECONDS - deadline + 150)) s"
else
	bad "the monitor profile posted nothing to ALERT_URL within 150 s"
	docker compose -p alpha-alert --profile monitor logs monitor 2>&1 | sed 's/^/     /' | tail -n 30
fi

echo "received:"
grep -v '^/ready ' "$work/received" | sed 's/^/  /'
if [ "$fail" = 0 ]; then echo "ALERT SMOKE PASS"; else
	echo "ALERT SMOKE FAIL"
	exit 1
fi
