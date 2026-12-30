#!/usr/bin/env bash
# The engineer's side of Currentbot on AWS (README.md): its parameters, and an image release. Run from anywhere in a
# clone of this repository, with an image of the bot already built from its own repository. It needs no OpenTofu
# state: it finds the environment's host by its tags (project=currentbot, Name=currentbot-<env>), and reads the
# bucket and the secrets' key from the host's own tags.
#
#   AWS_PROFILE=<engineer> deploy/aws/currentbot/release.sh --env dev|prd <command>
#
# Every command acts on that environment alone: its parameters under /currentbot-<env>/, its host, and on the host
# its currentbot-<env> container, unit and scripts.
#
#   secrets   the secrets in modules/bot/secrets.txt and the config parameter, created or overwritten. From DOPPLER_PROJECT
#             and DOPPLER_CONFIG (several, comma-separated: the first holding a key wins), one named key at a time (never a whole config), or with PLACEHOLDER=1 the word
#             "placeholder" for every secret but the optional ones (modules/bot/optional-secrets.txt), which it
#             leaves unset, and a config of placeholders the bot needs to start. An optional one the store lacks is skipped.
#             ONLY="<KEY> <KEY>" writes those parameters alone (the word config names the config one). It stops before
#             writing anything if the config parameter would lose a setting it holds, unless CONFIG_DROP_OK names
#             that setting. Prints names only. Needs ssm:PutParameter on the
#             secrets and config and kms:Encrypt and kms:GenerateDataKey on the key; nothing here can read a secret back.
#   release   IMAGE=ghcr.io/currentai-org/currentbot@sha256:<digest>, once cosign verifies the bot's CI signed it on main, is
#             pulled, saved, uploaded to the bot's bucket and loaded on the host, which checks the file's sha256, restarts on it and waits for the first health verdict. Exit 0 healthy; 4 "Slack is not
#             connected", which is what placeholder tokens give; anything else 1.
#   status    the container's state and its newest health verdict, or that no container is running.
#   restart   restarts the bot on the image and scripts its host has, so it starts with the parameters as they are now.
#   env-names for each secret and setting listed in modules/bot, whether the running container has it: names only.
#   compare   reads nothing into the output but names and verdicts: for each secret, whether the parameter's sha256
#             equals the sha256 of what secrets would write (same, DIFFERS, missing, unreadable here); for the config
#             parameter, the same per key. Exit 1 if anything differs, is unreadable, or is missing and not named in
#             COMPARE_NEW_OK, or if secrets would add a config key. COMPARE_PREFIX reads another prefix (an old
#             /currentbot). Run it before secrets on a live environment: secrets overwrites.
#   run-script  shows how this checkout's currentbot-<env>-run (modules/bot/host-setup.sh.tftpl) differs from the
#             host's. With INSTALL=1 it installs it and restarts the bot on the image it already has: how a host set up
#             by an older checkout reads a changed parameter list without being replaced.
#   release-script  the same for currentbot-<env>-release, which release runs on the host. With INSTALL=1 it installs
#             it and restarts nothing: how a host made before per-environment script names gets one release can run.
set -euo pipefail
# shellcheck disable=SC2034 # read by lib.sh
NO_TOFU=1 # nothing here runs OpenTofu
. "$(dirname "$0")/../standup/lib.sh"
. "$(dirname "$0")/pins.sh"

ENV=""
if [ "${1:-}" = --env ]; then ENV=${2:-}; shift 2 || true; fi
case "$ENV" in dev | prd) ;; *) echo "say --env dev or --env prd, then secrets, release, status, restart, env-names, run-script or release-script" >&2; exit 2 ;; esac
CMD=${1:?say secrets, release, status, restart, env-names, run-script or release-script}
cd "$(dirname "$0")"

BOT=currentbot-$ENV
# The one identity whose signature release accepts: the bot repository's CI workflow, run on main (its publish job).
SIGNER=https://github.com/currentai-org/currentbot/.github/workflows/ci.yml@refs/heads/main
SIGNER_ISSUER=https://token.actions.githubusercontent.com
SECRETS=$(grep -v '^$' modules/bot/secrets.txt)
# The ones the bot can start without (modules/bot/main.tf says why): secrets leaves out one the store lacks, and with
# PLACEHOLDER=1 writes none of them: a placeholder Linear client pair makes the bot refuse to start, and placeholder
# task-tracker keys would turn on a tool that cannot work.
OPTIONAL=$(grep -v '^$' modules/bot/optional-secrets.txt)
# The bot's settings that are not secret (its repository's compose.yaml lists them), one per line. Each is optional.
CONFIG=$(grep -v '^$' modules/bot/config.txt)
P=/$BOT

# host_tag KEY: KEY's value on the one live instance tagged project=currentbot and Name=currentbot-<env>
# (modules/bot/host.tf); InstanceId for its id.
host_tag() {
	local out
	# shellcheck disable=SC2016 # JMESPath backticks
	out=$(aws_ ec2 describe-instances --filters Name=tag:project,Values=currentbot "Name=tag:Name,Values=$BOT" \
		Name=instance-state-name,Values=pending,running,stopping,stopped \
		--query "Reservations[].Instances[].[InstanceId, Tags[?Key==\`$1\`].Value | [0]]" --output text)
	[ "$(printf '%s\n' "$out" | grep -c .)" = 1 ] ||
		{ echo "want one $BOT host (tags project=currentbot, Name=$BOT) in $REGION, found: ${out:-none}" >&2; exit 1; }
	if [ "$1" = InstanceId ]; then echo "${out%%$'\t'*}"; else echo "${out#*$'\t'}"; fi
}
instance_id() { host_tag InstanceId; }

# DOPPLER_CONFIG may name several configs, comma-separated: each key comes from the first that has it.
# DOPPLER_CONFIG_<KEY>, when set, names the config(s) for that one key instead.
get() {
	local c v o=DOPPLER_CONFIG_$1 cfgs=$DOPPLER_CONFIG
	[ -z "${!o:-}" ] || cfgs=${!o}
	for c in ${cfgs//,/ }; do
		v=$(doppler secrets get "$1" --project "$DOPPLER_PROJECT" --config "$c" --plain 2>/dev/null) && [ -n "$v" ] &&
			{ printf '%s' "$v"; return 0; }
	done
	return 1
}

# new_config: the config parameter secrets writes, from the store (CONFIG's keys that it holds). Names go to stderr.
new_config() {
	local cfg k v
	cfg="# written by release.sh"
	# The bot refuses to start without a workspace URL, or without its guard's Linear team keys and workspace;
	# placeholder ones let it start and fail Slack's auth ("Slack is not connected").
	[ "${PLACEHOLDER:-}" != 1 ] ||
		cfg=$(printf '%s\nSLACK_WORKSPACE_URL=https://example.slack.com\nCURRENTBOT_GUARD_TEAMS=TEST\nCURRENTBOT_GUARD_ORG=example' "$cfg")
	if [ "${PLACEHOLDER:-}" != 1 ]; then
		for k in $CONFIG; do
			if v=$(get "$k") && [ -n "$v" ]; then cfg=$(printf '%s\n%s=%s' "$cfg" "$k" "$v"); echo "config $k" >&2; fi
		done
		# The bot's compose.yaml default, when the store does not set it: answer other bots only when mentioned.
		case "$cfg" in *SLACK_ALLOW_BOTS=*) ;; *) cfg=$(printf '%s\nSLACK_ALLOW_BOTS=mentions' "$cfg"); echo "config SLACK_ALLOW_BOTS (default)" >&2 ;; esac
	fi
	printf '%s' "$cfg"
}

# sha VALUE-ON-STDIN: its sha256, hex.
sha() { python3 -c 'import hashlib, sys; print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())'; }

# put NAME TYPE [KEY]: creates or overwrites parameter NAME with the value on stdin, byte for byte. The value is never
# in any process's arguments. The AWS CLI cannot read --cli-input-json from a pipe (it reads the file twice), so the
# request goes through a file made 0600 in a 0700 directory, in memory (/dev/shm) where there is one, and is removed
# as soon as the call returns.
put() {
	local d f rc=0
	if [ -d /dev/shm ] && [ -w /dev/shm ]; then d=$(mktemp -d /dev/shm/release.XXXXXX); else private_dir; d=$(mktemp -d "$_PLAN_DIR/put.XXXXXX"); fi
	chmod 700 "$d"
	# Removed however the function ends, an interrupt included: the file holds the value in the clear.
	# shellcheck disable=SC2064 # $d is expanded now, on purpose
	trap "rm -rf '${d:?}'" EXIT INT TERM
	f=$d/request.json
	python3 -c 'import json, os, sys
d = {"Name": sys.argv[1], "Type": sys.argv[2], "Value": sys.stdin.read(), "Overwrite": True}
if sys.argv[3]: d["KeyId"] = sys.argv[3]
fd = os.open(sys.argv[4], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
os.write(fd, json.dumps(d).encode())
os.close(fd)' "$1" "$2" "${3:-}" "$f" || rc=$?
	[ "$rc" != 0 ] || aws_ ssm put-parameter --cli-input-json "file://$f" >/dev/null || rc=$?
	rm -rf "${d:?}"
	trap - EXIT INT TERM
	return "$rc"
}

# on_host SCRIPT: runs a bash script on the host through SSM Run Command, prints its output, exits with its status.
# It gives up with the AWS error when the command cannot be sent, or its result cannot be read for a minute
# (two, while SSM says the result does not exist yet).
# It waits for the first boot's setup first: a new host answers SSM before cloud-init has written the scripts.
on_host() {
	local id cmd st rc err misses=0 absent=0
	id=$(instance_id)
	cmd=$(aws_ ssm send-command --instance-ids "$id" --document-name AWS-RunShellScript --timeout-seconds 1800 \
		--parameters "commands=[\"cloud-init status --wait >/dev/null; echo $(printf '%s' "$1" | base64 | tr -d '\n') | base64 -d | bash\"],executionTimeout=[\"1800\"]" \
		--query Command.CommandId --output text) || { echo "could not send a command to $id through SSM; is it Online in Systems Manager?" >&2; return 1; }
	while :; do
		sleep "${POLL_SECONDS:-5}"
		# The error is asked for only after a failure, so a warning on a good read never joins the status.
		if ! st=$(aws_ ssm get-command-invocation --command-id "$cmd" --instance-id "$id" --query Status --output text 2>/dev/null); then
			err=$(aws_ ssm get-command-invocation --command-id "$cmd" --instance-id "$id" --query Status --output text 2>&1 >/dev/null) || true
			# Just after sending, the result does not exist yet. Any other error is a failed read, not a running command.
			case "$err" in *InvocationDoesNotExist*) absent=$((absent + 1)) ;; *) misses=$((misses + 1)) ;; esac
			[ "$misses" -lt 12 ] && [ "$absent" -lt 24 ] ||
				{ echo "could not read the result of $cmd on $id; it may still be running there: $err" >&2; return 1; }
			continue
		fi
		misses=0
		case "$st" in Pending | InProgress | Delayed) ;; *) break ;; esac
	done
	aws_ ssm get-command-invocation --command-id "$cmd" --instance-id "$id" --query StandardOutputContent --output text
	aws_ ssm get-command-invocation --command-id "$cmd" --instance-id "$id" --query StandardErrorContent --output text >&2
	rc=$(aws_ ssm get-command-invocation --command-id "$cmd" --instance-id "$id" --query ResponseCode --output text)
	return "$rc"
}

case "$CMD" in
secrets)
	if [ "${PLACEHOLDER:-}" != 1 ]; then : "${DOPPLER_PROJECT:?set DOPPLER_PROJECT and DOPPLER_CONFIG, or PLACEHOLDER=1}" "${DOPPLER_CONFIG:?set DOPPLER_CONFIG}"; fi
	# Each value is held in a shell variable and handed to put on stdin, never in any process's arguments; put's request
	# file lives in memory and only for the one call. It is written as the store holds it, interior newlines included (GITHUB_APP_PRIVATE_KEY is a PEM),
	# without the store's trailing newline.
	want_config=1
	if [ -n "${ONLY+set}" ]; then
		want_config=""
		# Set but blank is a mistake, never "everything".
		[ -n "${ONLY//[[:space:]]/}" ] || { echo "ONLY is blank: name the parameters to write, or unset it" >&2; exit 2; }
		for k in $ONLY; do
			case " ${SECRETS//$'\n'/ } config " in *" $k "*) ;; *) echo "ONLY names $k, which is neither in modules/bot/secrets.txt nor config" >&2; exit 2 ;; esac
			[ "$k" != config ] || want_config=1
		done
		SECRETS=$(for k in $SECRETS; do case " ${ONLY//[[:space:]]/ } " in *" $k "*) echo "$k" ;; esac; done)
		[ "${PLACEHOLDER:-}" = 1 ] || OPTIONAL="" # a key asked for by name must be in the store
	fi
	if [ -n "$want_config" ]; then
		cfg=$(new_config)
		# The host runs on the config parameter alone, so a setting the store lacks would leave the bot silently.
		# Checked before any write; only a parameter that does not exist yet has nothing to lose.
		if live=$(aws_ ssm get-parameter --name "$P/config" --query Parameter.Value --output text 2>&1); then
			lost=$(while IFS= read -r l; do
				case "$l" in \#*) ;; *=*) grep -q "^${l%%=*}=" <<<"$cfg" || echo "${l%%=*}" ;; esac
			done <<<"$live")
			bad=""
			for k in $lost; do case " ${CONFIG_DROP_OK:-} " in *" $k "*) ;; *) bad="$bad $k" ;; esac; done
			[ -z "$bad" ] || { echo "$P/config would lose:$bad. Nothing was written: add them to the store, name them in CONFIG_DROP_OK, or leave config out with ONLY" >&2; exit 2; }
		else
			case "$live" in *ParameterNotFound*) ;; *) echo "cannot read $P/config, so what it would lose is unknown; nothing was written" >&2; exit 1 ;; esac
		fi
	fi
	key=$(host_tag currentbot:secrets-key)
	for k in $SECRETS; do
		opt=""; case " ${OPTIONAL//$'\n'/ } " in *" $k "*) opt=1 ;; esac
		if [ "${PLACEHOLDER:-}" = 1 ]; then
			[ -z "$opt" ] || { echo "skip: $P/$k is optional; PLACEHOLDER=1 leaves it unset"; continue; }
			v=placeholder
		elif ! v=$(get "$k") || [ -z "$v" ]; then
			[ -z "$opt" ] || { echo "skip: $P/$k is optional and not in $DOPPLER_PROJECT/$DOPPLER_CONFIG; an existing parameter is left as it is"; continue; }
			echo "$k is not in $DOPPLER_PROJECT/$DOPPLER_CONFIG" >&2; exit 1
		fi
		# Run again after a failure, it rewrites only what differs: a parameter that already holds this value, read here
		# and compared by sha256, is skipped. One this identity cannot decrypt (the host-only key) is rewritten.
		if cur=$(aws_ ssm get-parameter --name "$P/$k" --with-decryption --query Parameter.Value --output json 2>/dev/null) &&
			[ "$(printf '%s' "$cur" | python3 -c 'import json, sys; sys.stdout.write(json.load(sys.stdin))' | sha)" = "$(printf '%s' "$v" | sha)" ]; then
			cur=""
			echo "skip: $P/$k already holds this value"
			continue
		fi
		cur=""
		printf '%s' "$v" | put "$P/$k" SecureString "$key"
		echo "wrote $P/$k"
	done
	v=""
	[ -n "$want_config" ] || exit 0
	if [ "$(aws_ ssm get-parameter --name "$P/config" --query Parameter.Value --output text 2>/dev/null || true)" = "$cfg" ]; then
		echo "skip: $P/config already holds this config"
	else
		printf '%s' "$cfg" | put "$P/config" String
		echo "wrote $P/config"
	fi
	;;
release)
	bucket=$(host_tag currentbot:images-bucket)
	# Only an image the bot's own CI built and signed on main reaches a host: IMAGE names it by digest in the
	# registry, and cosign checks its keyless signature against exactly that workflow on refs/heads/main before
	# anything is pulled. A local image or an archive already in the bucket carries no signature, so neither is
	# released. Going back to an earlier release is IMAGE=<its digest> again.
	[ -z "${ARCHIVE:-}" ] || { echo "ARCHIVE is not released: an archive in the bucket carries no signature. Set IMAGE to the signed image's digest (README.md, Releasing)." >&2; exit 2; }
	: "${IMAGE:?set IMAGE to the signed image of the bot by digest: ghcr.io/currentai-org/currentbot@sha256:<digest> (README.md, Releasing)}"
	[[ "$IMAGE" =~ ^ghcr\.io/currentai-org/currentbot@sha256:[0-9a-f]{64}$ ]] ||
		{ echo "IMAGE must be ghcr.io/currentai-org/currentbot@sha256:<digest>, the image the bot's CI signed; a tag or a local image cannot be verified" >&2; exit 2; }
	cosign verify --certificate-oidc-issuer "$SIGNER_ISSUER" --certificate-identity "$SIGNER" "$IMAGE" >/dev/null ||
		{ echo "$IMAGE is not signed by $SIGNER; nothing was released" >&2; exit 2; }
	echo "verified $IMAGE: signed by $SIGNER"
	docker pull --quiet --platform linux/amd64 "$IMAGE" >/dev/null
	[ "$(docker image inspect -f '{{.Architecture}}' "$IMAGE")" = amd64 ] || { echo "$IMAGE is not amd64; the host is x86_64" >&2; exit 2; }
	tag=$(docker image inspect -f '{{.Id}}' "$IMAGE" | sed 's/^sha256://' | cut -c1-12)
	# Every release uploads the archive afresh and sends the host its sha256, so the host checks the exact file it
	# downloads against this machine's copy rather than trusting the bucket. The file, not the image ID, so the
	# check is the same whichever image store Docker uses here or there.
	private_dir
	f=$_PLAN_DIR/image.tar.gz
	docker tag "$IMAGE" "currentbot:$tag"
	docker save "currentbot:$tag" | gzip -1 > "$f"
	if command -v sha256sum >/dev/null; then sha=$(sha256sum "$f"); else sha=$(shasum -a 256 "$f"); fi
	sha=${sha%% *}
	aws_ s3 cp --quiet "$f" "s3://$bucket/images/$tag.tar.gz"
	echo "uploaded image $tag (sha256 $sha)"
	rc=0
	# Run again after a failure, a release the host already runs, healthy, is not repeated. The host's answer is two
	# words, compared as words: the AWS CLI adds a newline of its own after a command's output.
	now=$(on_host "cat /var/lib/$BOT/current 2>/dev/null; docker inspect -f '{{.State.Health.Status}}' $BOT 2>/dev/null" 2>/dev/null | xargs || true)
	if [ "$now" = "$tag healthy" ]; then
		echo "skip: $BOT already runs $tag, healthy"
		pin "$bucket" "$tag" "$sha"
		exit 0
	fi
	on_host "/usr/local/sbin/$BOT-release $tag $sha" || rc=$?
	# Healthy, or up with Slack refusing placeholder tokens: the host now runs this image, so it becomes the pinned
	# current one and the one before it the previous (pins.sh), kept past the 3-day expiry for a rollback.
	if [ "$rc" = 0 ] || [ "$rc" = 4 ]; then pin "$bucket" "$tag" "$sha"; fi
	exit "$rc"
	;;
compare)
	: "${DOPPLER_PROJECT:?set DOPPLER_PROJECT}" "${DOPPLER_CONFIG:?set DOPPLER_CONFIG}"
	C=${COMPARE_PREFIX:-$P}
	bad=0
	for k in $SECRETS; do
		if ! have=$(aws_ ssm get-parameter --name "$C/$k" --with-decryption --query Parameter.Value --output json 2>&1); then
			case "$have" in
			*ParameterNotFound*)
				# A missing one is written new by secrets: allowed only when COMPARE_NEW_OK names it.
				case " ${COMPARE_NEW_OK:-} " in *" $k "*) echo "$C/$k missing (allowed new)" ;; *) echo "$C/$k missing"; bad=1 ;; esac ;;
			*)
				# Only the host may decrypt it, but whether the store holds it can still be said.
				if get "$k" >/dev/null; then have="in $DOPPLER_PROJECT/$DOPPLER_CONFIG"; else have="NOT in $DOPPLER_PROJECT/$DOPPLER_CONFIG"; fi
				echo "$C/$k unreadable here, $have"; bad=1 ;;
			esac
			continue
		fi
		a=$(printf '%s' "$have" | python3 -c 'import json, sys; sys.stdout.write(json.load(sys.stdin))' | sha)
		# The same value with trailing newlines or spaces, which an older writer left, is the same token.
		at=$(printf '%s' "$have" | python3 -c 'import json, sys; sys.stdout.write(json.load(sys.stdin).rstrip())' | sha)
		have=""
		if v=$(get "$k"); then b=$(printf '%s' "$v" | sha); bt=$(printf '%s' "$v" | python3 -c 'import sys; sys.stdout.write(sys.stdin.read().rstrip())' | sha); else b=none; fi
		v=""
		if [ "$b" = none ]; then echo "$C/$k not in $DOPPLER_PROJECT/$DOPPLER_CONFIG"; bad=1
		elif [ "$a" = "$b" ]; then echo "$C/$k same"
		elif [ "$at" = "$bt" ]; then echo "$C/$k same apart from trailing whitespace"
		else echo "$C/$k DIFFERS"; bad=1; fi
	done
	now=$(aws_ ssm get-parameter --name "$C/config" --query Parameter.Value --output text 2>/dev/null || true)
	new=$(new_config 2>/dev/null)
	python3 - "$C/config" 3<<<"$now" 4<<<"$new" <<'PY' || bad=1
import sys
def kv(f):
    out = {}
    for line in open(f).read().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            out[k.strip()] = v
    return out
now, new = kv("/dev/fd/3"), kv("/dev/fd/4")
bad = False
for k in sorted(set(now) | set(new)):
    if k not in new: print(f"{sys.argv[1]} {k} DIFFERS: secrets would drop it"); bad = True
    elif k not in now: print(f"{sys.argv[1]} {k} new" + (" (the bot's default)" if (k, new[k]) == ("SLACK_ALLOW_BOTS", "mentions") else "")); bad = bad or (k, new[k]) != ("SLACK_ALLOW_BOTS", "mentions")
    elif now[k] != new[k]: print(f"{sys.argv[1]} {k} DIFFERS"); bad = True
    else: print(f"{sys.argv[1]} {k} same")
sys.exit(1 if bad else 0)
PY
	exit "$bad"
	;;
status)
	# docker ps succeeds with no output when there is no such container, and fails when docker itself does not answer.
	on_host "id=\$(docker ps -aq --filter 'name=^/$BOT\$') || exit 1; [ -n \"\$id\" ] || { echo 'no container is running: $BOT was never released here'; exit 0; }; docker inspect -f 'state {{.State.Status}} since {{.State.StartedAt}}, health {{.State.Health.Status}}' $BOT; docker inspect -f '{{json .State.Health.Log}}' $BOT | python3 -c 'import json, sys; l = json.load(sys.stdin) or []; print(\"newest check: \" + (l[-1][\"End\"] + \" \" + l[-1][\"Output\"].strip().splitlines()[0] if l else \"none yet\"))'"
	;;
restart)
	on_host "systemctl restart $BOT.service && echo restarted $BOT"
	;;
env-names)
	# Which of the listed secrets and settings the running container was given: names only, filtered on the host
	# against the lists, so no line of a value (a PEM's included) leaves it.
	# shellcheck disable=SC2086 # one name per word
	want=$(printf -- "-e %s " $SECRETS $CONFIG)
	have=$(on_host "docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' $BOT | cut -d= -f1 | grep -xF $want | sort -u")
	for k in $SECRETS $CONFIG; do
		if printf '%s\n' "$have" | grep -qx "$k"; then echo "set   $k"; else echo "unset $k"; fi
	done
	;;
run-script)
	# The run script's section of the first-boot template, rendered with this environment's values (render.py).
	# shellcheck disable=SC2086,SC2116 # one space-separated list
	script=$(python3 modules/bot/render.py modules/bot/host-setup.sh.tftpl --section RUN region="$REGION" prefix="$P" bot="$BOT" \
		log_group="/currentbot/$ENV" secrets="$(echo $SECRETS)" optional="$(echo $OPTIONAL)")
	b64=$(printf '%s\n' "$script" | base64 | tr -d '\n')
	# Syntax-checked and compared with the host's own. Only with INSTALL=1 is it written beside it, moved over it and
	# the unit restarted, on the image the host already has.
	go=0
	[ "${INSTALL:-}" != 1 ] || go=1
	if [ "$go" = 1 ]; then
		on_host "set -e; f=/usr/local/sbin/$BOT-run; echo $b64 | base64 -d > \$f.new; chmod 0700 \$f.new; bash -n \$f.new; diff -u \$f \$f.new && echo 'no change' || true; mv \$f.new \$f; echo installed \$f; systemctl restart $BOT.service; echo restarted $BOT"
	else
		# Without INSTALL nothing is written on the host: the new script is checked and compared from a pipe.
		on_host "set -e; f=/usr/local/sbin/$BOT-run; echo $b64 | base64 -d | bash -n; echo $b64 | base64 -d | diff -u \$f - && echo 'no change' || true; echo 'not installed: read the diff, then INSTALL=1'"
	fi
	[ "$go" = 0 ] || echo "run release.sh --env $ENV status in two minutes for its health verdict"
	;;
release-script)
	# The release script's section of the same template, which a host made before release scripts were named per
	# environment lacks: such a host has only an older currentbot-release, which restarts another unit, so release
	# stops with exit 127 there. Installing it restarts nothing and touches no permission: it is a file the next
	# release runs. It reads the image from the bucket and starts the unit the host already has.
	bucket=$(host_tag currentbot:images-bucket)
	script=$(python3 modules/bot/render.py modules/bot/host-setup.sh.tftpl --section REL region="$REGION" bot="$BOT" bucket="$bucket")
	b64=$(printf '%s\n' "$script" | base64 | tr -d '\n')
	go=0
	[ "${INSTALL:-}" != 1 ] || go=1
	if [ "$go" = 1 ]; then
		on_host "set -e; f=/usr/local/sbin/$BOT-release; echo $b64 | base64 -d > \$f.new; chmod 0700 \$f.new; bash -n \$f.new; if [ -e \$f ]; then diff -u \$f \$f.new && echo 'no change' || true; else echo \"\$f is missing\"; fi; mv \$f.new \$f; echo installed \$f"
	else
		on_host "set -e; f=/usr/local/sbin/$BOT-release; echo $b64 | base64 -d | bash -n; if [ -e \$f ]; then echo $b64 | base64 -d | diff -u \$f - && echo 'no change' || true; else echo \"\$f is missing\"; fi; echo 'not installed: read the diff, then INSTALL=1'"
	fi
	;;
*)
	echo "say secrets, release, status, restart, env-names, run-script or release-script" >&2
	exit 2
	;;
esac
