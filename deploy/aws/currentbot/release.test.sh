#!/bin/bash
# Offline test of release.sh release against a stub aws: whether a host already on the tag, healthy, is released
# again. The stub's get-command-invocation prints a command's output as the AWS CLI does with --output text: the
# output, then a newline of its own (measured: "f690c2a989a1\nhealthy\n\n").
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
*) echo "stub aws: unexpected $*" >&2; exit 99 ;;
esac
S
chmod +x "$work/bin/aws"
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got '$2', want '$3')"; fail=1; fi; }
run() {
	rm -f "$work/sent"
	out=$(PATH="$work/bin:$PATH" WORK="$work" HOST_OUT="$1" ARCHIVE=s3://the-bucket/images/f690c2a989a1.tar.gz \
		bash ./release.sh --env dev release 2>&1) || true
	# The host scripts travel base64-encoded, so count the commands sent: one look at the host, then one release.
	releases=$(( $(wc -l < "$work/sent") - 1 ))
}
nl=$'\n'
run "f690c2a989a1${nl}healthy${nl}"
check "a host on the tag, healthy, is not released again" "${releases:-0}" 0
check "it says so" "$(grep -c '^skip: currentbot-dev already runs f690c2a989a1, healthy$' <<<"$out")" 1
run "f690c2a989a1${nl}unhealthy${nl}"
check "a host on the tag but unhealthy is released" "${releases:-0}" 1
run "0123456789ab${nl}healthy${nl}"
check "a host on another tag is released" "${releases:-0}" 1
exit $fail
