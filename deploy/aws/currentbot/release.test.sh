#!/bin/bash
# Offline test of release.sh release against stub aws, cosign and docker: that only an image cosign verifies as
# signed by the bot's CI on main is released, and whether a host already on the tag, healthy, is released again. The stub's get-command-invocation prints a command's output as the AWS CLI does with --output text: the
# output, then a newline of its own (measured: "f690c2a989a1\nhealthy\n\n").
# Also secrets with PLACEHOLDER=1: the word for every secret but the optional ones, which it leaves unset.
# Run: ./release.test.sh
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"
cat > "$work/bin/aws" <<'S'
#!/bin/bash
case " $* " in
*" describe-instances "*) printf 'i-1\tthe-bucket\n' ;;
*" s3 cp "*" - "*) printf 'archive bytes' ;;
*" s3 cp "*) ;;
*" s3api list-objects-v2 "*) echo None ;;
*" s3api "*) ;;
*" send-command "*) n=$(( $(cat "$WORK/sent" 2>/dev/null | wc -l) + 1 )); printf '%s\n' "$*" >> "$WORK/sent"; echo "cmd-$n" ;;
*" get-command-invocation "*"Status"*) echo Success ;;
*" get-command-invocation "*"StandardOutputContent"*) printf '%s\n' "$HOST_OUT" ;;
*" get-command-invocation "*"StandardErrorContent"*) echo ;;
*" get-command-invocation "*"ResponseCode"*) echo 0 ;;
*" ssm get-parameter "*) echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254 ;;
*" ssm put-parameter "*) a="$*"; f=${a##*file://}; python3 -c 'import json, sys; d = json.load(open(sys.argv[1])); print(d["Name"]); d["Name"].endswith("/config") and open(sys.argv[2], "w").write(d["Value"])' "${f%% *}" "$WORK/config" >> "$WORK/put" ;;
*) echo "stub aws: unexpected $*" >&2; exit 99 ;;
esac
S
# cosign verify succeeds only when SIGNED=1, and records the identity it was asked to check.
cat > "$work/bin/cosign" <<'S'
#!/bin/bash
printf '%s\n' "$*" >> "$WORK/cosign"
[ "${SIGNED:-1}" = 1 ]
S
# docker: an amd64 image whose ID begins f690c2a989a1; save writes a few bytes.
cat > "$work/bin/docker" <<'S'
#!/bin/bash
case "$1 $2" in
"image inspect") case "$*" in *Architecture*) echo amd64 ;; *) echo sha256:f690c2a989a1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;; esac ;;
"save "*) printf 'image bytes' ;;
*) printf '%s\n' "$*" >> "$WORK/docker" ;;
esac
S
chmod +x "$work/bin/aws" "$work/bin/cosign" "$work/bin/docker"
DIGEST=ghcr.io/currentai-org/currentbot@sha256:$(printf 'a%.0s' $(seq 64))
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got '$2', want '$3')"; fail=1; fi; }
run() {
	rm -f "$work/sent" "$work/cosign" "$work/docker"
	rc=0
	out=$(env PATH="$work/bin:$PATH" WORK="$work" HOST_OUT="$1" IMAGE="${2-$DIGEST}" ${3:+"$3"} \
		bash ./release.sh --env dev release 2>&1) || rc=$?
	# The host scripts travel base64-encoded, so count the commands sent: one look at the host, then one release.
	sent=0; [ ! -f "$work/sent" ] || sent=$(wc -l < "$work/sent")
	releases=$(( sent > 0 ? sent - 1 : 0 ))
}
nl=$'\n'
run "f690c2a989a1${nl}healthy${nl}"
check "a host on the tag, healthy, is not released again" "${releases:-0}" 0
check "it says so" "$(grep -c '^skip: currentbot-dev already runs f690c2a989a1, healthy$' <<<"$out")" 1
run "f690c2a989a1${nl}unhealthy${nl}"
check "a host on the tag but unhealthy is released" "${releases:-0}" 1
run "0123456789ab${nl}healthy${nl}"
check "a host on another tag is released" "${releases:-0}" 1
check "cosign is asked for exactly the bot's CI on main" \
	"$(grep -c -- '--certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity https://github.com/currentai-org/currentbot/.github/workflows/ci.yml@refs/heads/main ' "$work/cosign")" 1

run "0123456789ab${nl}healthy${nl}" "$DIGEST" SIGNED=0
check "an image cosign does not verify is refused" "$rc" 2
check "it reaches no host" "$sent" 0
check "it is never pulled" "$(if [ -f "$work/docker" ]; then grep -c '^pull' "$work/docker" || true; else echo 0; fi)" 0

run "0123456789ab${nl}healthy${nl}" ghcr.io/currentai-org/currentbot:main
check "an image named by tag is refused" "$rc" 2
check "before cosign is asked" "$(if [ -f "$work/cosign" ]; then wc -l < "$work/cosign"; else echo 0; fi)" 0

run "0123456789ab${nl}healthy${nl}" "" ARCHIVE=s3://the-bucket/images/f690c2a989a1.tar.gz
check "an archive already in the bucket is refused" "$rc" 2
check "it reaches no host" "$sent" 0

rm -f "$work/put"; rc=0
out=$(env PATH="$work/bin:$PATH" WORK="$work" PLACEHOLDER=1 bash ./release.sh --env dev secrets 2>&1) || rc=$?
check "secrets with PLACEHOLDER=1 succeeds" "$rc" 0
check "it writes every secret that is not optional, and config" "$(sort "$work/put" | tr '\n' ' ')" \
	"$( { grep -vxF -f modules/bot/optional-secrets.txt modules/bot/secrets.txt | grep . | sed 's#^#/currentbot-dev/#'; echo /currentbot-dev/config; } | sort | tr '\n' ' ')"
# The bot's guard refuses to start without these, so the placeholder config carries placeholder ones.
check "its config holds what the bot needs to start" \
	"$(grep -cxE 'SLACK_WORKSPACE_URL=https://example\.slack\.com|CURRENTBOT_GUARD_TEAMS=TEST|CURRENTBOT_GUARD_ORG=example' "$work/config")" 3
check "it leaves each optional one unset, and says so" \
	"$(grep -c '^skip: /currentbot-dev/LINEAR_CLIENT_[A-Z]* is optional; PLACEHOLDER=1 leaves it unset$' <<<"$out")" 2
exit $fail
