#!/usr/bin/env bash
# Checks release-worker.sh sends the worker release only for the tags deploy.yml deploys to production, sends the
# image by digest, and fails when the host's release does not succeed. A stub aws records each call.
# Run by ci.yml's workflow-lint job.
set -uo pipefail
script="$(cd "$(dirname "$0")" && pwd)/release-worker.sh"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/bin"
cat > "$dir/bin/aws" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$STUB_DIR/calls"
case "$*" in
*send-command*) echo cmd-1 ;;
*"--query Status"*) echo "$STUB_STATUS" ;;
*) echo "host output" ;;
esac
STUB
chmod +x "$dir/bin/aws"
digest="sha256:$(printf 'a%.0s' $(seq 1 64))"
bad=0
expect() { # name tag status want-exit want-sent(yes|no)
	rm -f "$dir/calls"
	PATH="$dir/bin:$PATH" STUB_DIR=$dir STUB_STATUS=$3 POLL_SECONDS=0 TAG=$2 IMAGE=ghcr.io/o/alpha DIGEST=$digest \
		WORKER_REGION=eu-central-1 WORKER_INSTANCE_ID=i-1 WORKER_DOCUMENT=alpha-web-worker-release GITHUB_STEP_SUMMARY=/dev/null \
		"$script" > "$dir/out" 2>&1
	got=$?
	sent=no
	grep -q "send-command" "$dir/calls" 2>/dev/null && sent=yes
	if [ "$got" = "$4" ] && [ "$sent" = "$5" ]; then echo "ok   $1"; else
		echo "FAIL $1: exit $got (want $4), sent $sent (want $5)"
		cat "$dir/out"
		bad=1
	fi
}
expect "a stable tag releases the worker" v1.2.3 Success 0 yes
expect "a preview tag releases the worker, as deploy.yml deploys it to production" v0.3.0-preview.49 Success 0 yes
expect "an rc tag releases the worker" v1.0.0-rc.2 Success 0 yes
expect "a beta tag releases nothing" v1.0.0-beta.1 Success 0 no
expect "a tag with a suffix after the preview number releases nothing" v0.3.0-preview.49x Success 0 no
expect "a host release that fails fails the job" v1.2.3 Failed 1 yes
expect "a host release that times out fails the job" v1.2.3 TimedOut 1 yes
rm -f "$dir/calls"
expect "the image goes by digest" v1.2.3 Success 0 yes
if grep -q "image=ghcr.io/o/alpha@$digest" "$dir/calls"; then echo "ok   the document gets IMAGE@DIGEST"; else
	echo "FAIL the document did not get IMAGE@DIGEST"
	cat "$dir/calls"
	bad=1
fi
PATH="$dir/bin:$PATH" STUB_DIR=$dir TAG=v1.2.3 IMAGE=ghcr.io/o/alpha DIGEST=latest WORKER_REGION=r WORKER_INSTANCE_ID=i \
	WORKER_DOCUMENT=d "$script" > "$dir/out" 2>&1
if [ $? = 2 ]; then echo "ok   a digest that is not sha256 is refused"; else
	echo "FAIL a digest that is not sha256 was not refused"
	bad=1
fi
exit $bad
