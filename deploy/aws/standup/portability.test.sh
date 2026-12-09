#!/usr/bin/env bash
# The stand-up scripts run on a Mac's stock shell and tools (bash 3.2, BSD date and base64) as they do on Linux:
# argument checks, the time and base64 helpers, and stack.sh end to end against
# stub `aws`, `tofu` and `sleep` that record their arguments and answer with canned output. No credentials, no
# network. Each script runs under the bash running this file, so `/bin/bash portability.test.sh` on a Mac tests
# bash 3.2 even where a newer bash is first on PATH.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
sh=${BASH:-bash}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bin=$work/bin
mkdir -p "$bin"
export STUB_LOG=$work/calls.jsonl

# Every stub call is one JSON line: the tool's name and its arguments.
cat > "$bin/_record" <<'SH'
#!/bin/sh
exec python3 -c 'import json, sys; print(json.dumps(sys.argv[1:]))' "$@" >> "$STUB_LOG"
SH

cat > "$bin/aws" <<'SH'
#!/usr/bin/env bash
"$(dirname "$0")/_record" aws "$@"
while [ "${1:-}" = --region ] || [ "${1:-}" = --profile ]; do shift 2; done
query=""
prev=""
for a in "$@"; do [ "$prev" = --query ] && query=$a; prev=$a; done
case "$1 $2" in
"ssm send-command") echo cmd-0001 ;;
"ssm get-command-invocation")
	case "$query" in
	Status | StatusDetails) echo Success ;;
	*) printf 'stdout\tstderr\n' ;;
	esac
	;;
"ssm list-associations") echo assoc-0001 ;;
# A run that starts after any test does: step 2 must take it as this apply's verdict at once.
"ssm describe-association-executions") printf '2099-01-01T00:00:00.000000+00:00\tSuccess\n' ;;
"autoscaling describe-auto-scaling-groups") echo i-0000000000000000 ;;
*) echo "stub aws: unexpected call: $*" >&2; exit 99 ;;
esac
SH

cat > "$bin/tofu" <<'SH'
#!/usr/bin/env bash
"$(dirname "$0")/_record" tofu "$@"
case "$1" in
version) echo '{"terraform_version":"1.13.4"}' ;;
init | workspace | apply | state) ;;
plan)
	for a in "$@"; do case "$a" in -out=*) : > "${a#-out=}" ;; esac; done
	exit "${STUB_PLAN_RC:-2}"
	;;
show) echo '{}' ;;
output)
	case "${*: -1}" in
	instance_id) echo i-0000000000000000 ;;
	session_command) echo "aws ssm start-session --target i-0000000000000000" ;;
	*) echo "stub-${*: -1}" ;;
	esac
	;;
*) echo "stub tofu: unexpected call: $*" >&2; exit 99 ;;
esac
SH

# The registry: wait-for-image.sh (step 2, build-on-host.sh) asks ghcr.io for a pull token and the sandbox image's manifest. Both answer.
cat > "$bin/curl" <<'SH'
#!/usr/bin/env bash
"$(dirname "$0")/_record" curl "$@"
case "${*: -1}" in
https://ghcr.io/token*) echo '{"token":"stub"}' ;;
https://ghcr.io/v2/*/manifests/*) printf 'content-type: application/vnd.oci.image.index.v1+json\r\ndocker-content-digest: sha256:%064d\r\n\r\n' 7 ;;
*) echo "stub curl: unexpected call: $*" >&2; exit 99 ;;
esac
SH

# The scripts poll with sleep; the stub records each wait and returns at once.
cat > "$bin/sleep" <<'SH'
#!/bin/sh
exec "$(dirname "$0")/_record" sleep "$@"
SH
chmod +x "$bin"/*
export PATH="$bin:$PATH" STATE_BUCKET=stub-state-bucket
unset AWS_PROFILE APPLY PLAN_JSON REGION

fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }
# calls TOOL [SUBCOMMAND]: how many recorded calls of TOOL (and SUBCOMMAND as its first argument).
calls() { python3 - "$STUB_LOG" "$@" <<'PY'
import json, sys
want = sys.argv[2:]
n = 0
for line in open(sys.argv[1]):
    a = json.loads(line)
    n += a[:len(want)] == want
print(n)
PY
}
# plan_args: the arguments of the last recorded `tofu plan`, one per line.
plan_args() { python3 - "$STUB_LOG" <<'PY'
import json, sys
plans = [a for a in map(json.loads, open(sys.argv[1])) if a[:2] == ["tofu", "plan"]]
print("\n".join(plans[-1][2:] if plans else []))
PY
}
# payload_of KIND: the base64 the last send-command carried, decoded, from its JSON (json) or stack.sh's
# shorthand (shorthand) --parameters.
payload_of() { python3 - "$STUB_LOG" "$1" <<'PY'
import base64, io, json, re, sys, tarfile
sends = [a for a in map(json.loads, open(sys.argv[1])) if a[1:3] == ["ssm", "send-command"]]
p = sends[-1][sends[-1].index("--parameters") + 1]
if sys.argv[2] == "json":
    cmd = json.loads(p)["commands"][0]
    blob = re.search(r'echo "([^"]*)" \| base64 -d', cmd).group(1)
    names = tarfile.open(fileobj=io.BytesIO(base64.b64decode(blob, validate=True))).getnames()
    print("\n".join(sorted(n.lstrip("./") for n in names)))
else:
    blob = re.search(r"; echo (\S*) \| base64 -d", p).group(1)
    print(base64.b64decode(blob, validate=True).decode())
PY
}
reset() { : > "$STUB_LOG"; }
run() { "$sh" "$@" < /dev/null > "$work/out" 2>&1; }

echo "bash $BASH_VERSION, $(uname -s)"

# --- The time helper ---
got=$(STUB_PLAN_RC=0 "$sh" -c '. "$1"; epoch_of 2026-11-30T12:00:00.123000+00:00; epoch_of 2026-11-30T12:00:00Z; epoch_of 0' \
	_ "$here/lib.sh" 2> "$work/out" | tr '\n' ' ') || true
[ "$got" = "1796040000 1796040000 0 " ] && ok "epoch_of reads the AWS CLI's times and answers 0 for anything else" ||
	{ bad "epoch_of: got '$got', want '1796040000 1796040000 0 '"; cat "$work/out"; }

# --- Argument checks ---
reset
if STACK=develop AGENT_HOST=a run "$here/step3-agent-pair.sh" both; then bad "step 3 took pass 'both'"
elif grep -q "say cert or apply" "$work/out"; then ok "step 3 refuses a pass it does not know"
else bad "step 3 refused pass 'both' for another reason:"; cat "$work/out"; fi
if run "$repo/deploy/aws/stack.sh" launch; then bad "stack.sh took command 'launch'"
elif grep -q "say apply, env, release" "$work/out"; then ok "stack.sh refuses a command it does not know"
else bad "stack.sh refused 'launch' for another reason:"; cat "$work/out"; fi

# --- Nothing applies without a yes ---
reset
rc=0; run "$repo/deploy/aws/stack.sh" apply || rc=$?
[ "$rc" = 3 ] && [ "$(calls tofu apply)" = 0 ] && ok "stack.sh apply with no terminal and no APPLY=1 applies nothing" ||
	{ bad "stack.sh apply without APPLY: exit $rc, $(calls tofu apply) applies"; cat "$work/out"; }
case "$(python3 - "$STUB_LOG" <<'PY'
import json, sys
print(next((x[len("-out="):] for a in map(json.loads, open(sys.argv[1])) if a[:2] == ["tofu", "plan"] for x in a if x.startswith("-out=")), ""))
PY
)" in
"") bad "stack.sh ran no plan" ;;
"$repo"/* | [!/]*) bad "stack.sh saved its plan inside the checkout" ;;
*) ok "stack.sh saves its plan outside the checkout" ;;
esac

# --- The base64 payloads sent over SSM ---
reset
if run "$repo/deploy/aws/stack.sh" release && [ "$(payload_of shorthand 2>&1)" = alpha-web-release ]; then
	ok "stack.sh release sends the host its command intact"
else
	bad "stack.sh release: payload '$(payload_of shorthand 2>&1 || true)'"; cat "$work/out"
fi
[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
