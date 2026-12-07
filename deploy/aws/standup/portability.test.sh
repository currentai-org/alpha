#!/usr/bin/env bash
# The stand-up scripts run on a Mac's stock shell and tools (bash 3.2, BSD date and base64) as they do on Linux:
# argument checks, the time and base64 helpers, and step 2, stack.sh and the E2B host scripts end to end against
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
	team_key_parameter) echo /alpha-e2b/team-api-key ;;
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
if STACK=staging run "$here/step2-e2b-host.sh"; then bad "step 2 took STACK=staging"
elif grep -q "STACK must be develop or production" "$work/out"; then ok "step 2 refuses a STACK it does not know"
else bad "step 2 refused STACK=staging for another reason:"; cat "$work/out"; fi
if STACK='' run "$here/step2-e2b-host.sh"; then bad "step 2 ran with no STACK:"; cat "$work/out"
elif grep -q "set STACK" "$work/out"; then ok "step 2 asks for STACK"
else bad "step 2 without STACK failed for another reason:"; cat "$work/out"; fi
if STACK=develop AGENT_HOST=a run "$here/step3-agent-pair.sh" both; then bad "step 3 took pass 'both'"
elif grep -q "say cert or apply" "$work/out"; then ok "step 3 refuses a pass it does not know"
else bad "step 3 refused pass 'both' for another reason:"; cat "$work/out"; fi
if run "$repo/deploy/aws/stack.sh" launch; then bad "stack.sh took command 'launch'"
elif grep -q "say apply, env, release" "$work/out"; then ok "stack.sh refuses a command it does not know"
else bad "stack.sh refused 'launch' for another reason:"; cat "$work/out"; fi

# --- Step 2, develop and production ---
for stack in develop production; do
	reset
	if STACK=$stack APPLY=1 run "$here/step2-e2b-host.sh"; then
		grep -q "association: Success" "$work/out" && ok "step 2 ($stack) applies and reads the host check" ||
			{ bad "step 2 ($stack) printed no association verdict:"; cat "$work/out"; }
	else
		bad "step 2 ($stack) failed:"; cat "$work/out"
	fi
	args=$(plan_args)
	if [ "$stack" = production ]; then
		grep -qx -- -var-file=production.tfvars <<< "$args" && grep -qx stack=production <<< "$args" && ok "step 2 (production) plans with production.tfvars" ||
			bad "step 2 (production) plan args: $(tr '\n' ' ' <<< "$args")"
	else
		! grep -q -- -var-file <<< "$args" && grep -qx stack=develop <<< "$args" && ok "step 2 (develop) plans with no var file" ||
			bad "step 2 (develop) plan args: $(tr '\n' ' ' <<< "$args")"
	fi
	tag=$("$repo/sandbox/deploy/e2b-template/image-tag.sh")
	grep -qx "sandbox_image=ghcr.io/currentai-org/alpha-sandbox:$tag@sha256:$(printf %064d 7)" <<< "$args" && ok "step 2 ($stack) hands the host this tree's image pinned to its digest, $tag" ||
		bad "step 2 ($stack) plan args name no sandbox_image for $tag: $(tr '\n' ' ' <<< "$args")"
	n=$(calls sleep)
	[ "$(calls tofu apply)" = 1 ] && [ "$n" = 0 ] && ok "step 2 ($stack) takes a host check that started after it without waiting" ||
		bad "step 2 ($stack) waited $n times for a host check that had already finished"
done

# --- Nothing applies without a yes ---
reset
rc=0; STACK=develop run "$here/step2-e2b-host.sh" || rc=$?
[ "$rc" = 3 ] && [ "$(calls tofu apply)" = 0 ] && ok "step 2 with no terminal and no APPLY=1 plans, exits 3, applies nothing" ||
	{ bad "step 2 without APPLY: exit $rc, $(calls tofu apply) applies"; cat "$work/out"; }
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
reset
want_rev="docker inspect --format '{{.Config.Image}} {{index .Config.Labels \"org.opencontainers.image.revision\"}}' alpha-web"
if run "$repo/deploy/aws/stack.sh" revision && [ "$(payload_of shorthand 2>&1)" = "$want_rev" ]; then
	ok "stack.sh revision asks the host for the running image and its revision label, quotes intact"
else
	bad "stack.sh revision: payload '$(payload_of shorthand 2>&1 || true)'"; cat "$work/out"
fi
for s in build-on-host run-contract-on-host; do
	reset
	if run "$repo/sandbox/deploy/e2b-template/$s.sh" i-0000000000000000 "" &&
		names=$(payload_of json 2> "$work/err"); then
		want=$([ $s = build-on-host ] && echo host-template.sh || echo pins.txt)
		grep -qx "$want" <<< "$names" && ok "$s.sh sends a bundle that unpacks to $want and the rest" ||
			bad "$s.sh bundle holds: $(tr '\n' ' ' <<< "$names")"
		if [ $s = build-on-host ]; then
			tag=$("$repo/sandbox/deploy/e2b-template/image-tag.sh")
			grep -q "alpha-sandbox:$tag@sha256:$(printf %064d 7)'" "$STUB_LOG" && ok "build-on-host.sh hands the host this tree's image, $tag" ||
				bad "build-on-host.sh's command does not name alpha-sandbox:$tag"
		fi
	else
		bad "$s.sh:"; cat "$work/out" "$work/err" 2>/dev/null || true
	fi
done

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
