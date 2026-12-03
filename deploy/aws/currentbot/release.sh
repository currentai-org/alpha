#!/usr/bin/env bash
# The engineer's side of Currentbot on AWS (README.md): its parameters, and an image release. Run from anywhere in a
# clone of this repository, with an image of the bot already built from its own repository. It needs no OpenTofu
# state: it finds the host by its tags and the bucket by its name, and the secrets' key is alias/currentbot-secrets.
#
#   AWS_PROFILE=<engineer> deploy/aws/currentbot/release.sh <command>
#
#   secrets   the eleven secrets (secrets.txt) and the config parameter, created or overwritten. From DOPPLER_PROJECT
#             and DOPPLER_CONFIG, one named key at a time (never a whole config), or with PLACEHOLDER=1 the word
#             "placeholder" for every secret and an empty config. Prints names only. Needs ssm:PutParameter on the
#             twelve and kms:Encrypt and kms:GenerateDataKey on the key; nothing here can read a secret back.
#   release   IMAGE=<local image> is saved, uploaded to the bot's bucket and loaded on the host, which checks the file's
#             sha256, restarts on it and waits for the first health verdict. Exit 0 healthy; 4 "Slack is not
#             connected", which is what placeholder tokens give; anything else 1.
#   status    the container's state and its newest health verdict.
#   run-script  installs this checkout's currentbot-run (from host-setup.sh.tftpl) on the host and restarts the bot on
#             the image it already has. A host set up by an older checkout reads a changed parameter list this way,
#             without being replaced.
set -euo pipefail
# shellcheck disable=SC2034 # read by lib.sh
NO_TOFU=1 # nothing here runs OpenTofu
. "$(dirname "$0")/../standup/lib.sh"

CMD=${1:?say secrets, release, status or run-script}
cd "$(dirname "$0")"

SECRETS=$(grep -v '^$' secrets.txt)
KEY=alias/currentbot-secrets
# The bot's settings that are not secret (its repository's compose.yaml lists them). Each is optional.
CONFIG="SLACK_WORKSPACE_URL SLACK_ALLOWED_CHANNELS SLACK_FREE_RESPONSE_CHANNELS SLACK_ALLOWED_USERS SLACK_ADMIN_USERS
SLACK_ALLOW_BOTS CURRENTBOT_OWNERS_ISSUE MISTRAL_CHAT_BASE_URL CURRENTBOT_MODEL CURRENTBOT_GUARD_TEAMS CURRENTBOT_GUARD_ORG"
P=/currentbot

# instance_id: the one live instance tagged project=currentbot and Name=currentbot (host.tf).
instance_id() {
	local ids
	ids=$(aws_ ec2 describe-instances --filters Name=tag:project,Values=currentbot Name=tag:Name,Values=currentbot \
		Name=instance-state-name,Values=pending,running,stopping,stopped --query 'Reservations[].Instances[].InstanceId' --output text)
	# shellcheck disable=SC2086 # split the ids
	set -- $ids
	[ $# = 1 ] || { echo "want one Currentbot host (tags project=currentbot, Name=currentbot) in $REGION, found $#: ${ids:-none}" >&2; exit 1; }
	echo "$1"
}

# images_bucket: the one bucket named currentbot-images-<suffix> (host.tf).
images_bucket() {
	local b
	# shellcheck disable=SC2016 # JMESPath backticks
	b=$(aws_ s3api list-buckets --query 'Buckets[?starts_with(Name, `currentbot-images-`)].Name' --output text)
	# shellcheck disable=SC2086 # split the names
	set -- $b
	[ $# = 1 ] || { echo "want one currentbot-images-* bucket, found $#: ${b:-none}" >&2; exit 1; }
	echo "$1"
}

# put NAME TYPE [KEY]: creates or overwrites parameter NAME with the value on stdin, byte for byte. The value reaches
# the AWS CLI as --cli-input-json on its stdin, so it is never in a file or in any process's arguments (the caller's
# printf is the shell's builtin, not a process).
put() {
	python3 -c 'import json, sys
d = {"Name": sys.argv[1], "Type": sys.argv[2], "Value": sys.stdin.read(), "Overwrite": True}
if sys.argv[3]: d["KeyId"] = sys.argv[3]
print(json.dumps(d))' "$1" "$2" "${3:-}" | aws_ ssm put-parameter --cli-input-json file:///dev/stdin >/dev/null
}

# on_host SCRIPT: runs a bash script on the host through SSM Run Command, prints its output, exits with its status.
# It waits for the first boot's setup first: a new host answers SSM before cloud-init has written the scripts.
on_host() {
	local id cmd st rc
	id=$(instance_id)
	cmd=$(aws_ ssm send-command --instance-ids "$id" --document-name AWS-RunShellScript --timeout-seconds 1800 \
		--parameters "commands=[\"cloud-init status --wait >/dev/null; echo $(printf '%s' "$1" | base64 | tr -d '\n') | base64 -d | bash\"],executionTimeout=[\"1800\"]" \
		--query Command.CommandId --output text)
	while :; do
		sleep 5
		st=$(aws_ ssm get-command-invocation --command-id "$cmd" --instance-id "$id" --query Status --output text 2>/dev/null || echo Pending)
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
	get() { doppler secrets get "$1" --project "$DOPPLER_PROJECT" --config "$DOPPLER_CONFIG" --plain 2>/dev/null; }
	# Each value is held in a shell variable and handed to put on stdin: never in a file, never in any process's
	# arguments. It is written as the store holds it, interior newlines included (GITHUB_APP_PRIVATE_KEY is a PEM),
	# without the store's trailing newline.
	for k in $SECRETS; do
		if [ "${PLACEHOLDER:-}" = 1 ]; then v=placeholder
		else v=$(get "$k") && [ -n "$v" ] || { echo "$k is not in $DOPPLER_PROJECT/$DOPPLER_CONFIG" >&2; exit 1; }
		fi
		printf '%s' "$v" | put "$P/$k" SecureString "$KEY"
		echo "wrote $P/$k"
	done
	v=""
	cfg="# written by release.sh"
	# The bot refuses to start without a workspace URL; a placeholder one lets it start and fail Slack's auth.
	[ "${PLACEHOLDER:-}" != 1 ] || cfg=$(printf '%s\nSLACK_WORKSPACE_URL=https://example.slack.com' "$cfg")
	if [ "${PLACEHOLDER:-}" != 1 ]; then
		for k in $CONFIG; do
			if v=$(get "$k") && [ -n "$v" ]; then cfg=$(printf '%s\n%s=%s' "$cfg" "$k" "$v"); echo "config $k"; fi
		done
		# The bot's compose.yaml default, when the store does not set it: answer other bots only when mentioned.
		case "$cfg" in *SLACK_ALLOW_BOTS=*) ;; *) cfg=$(printf '%s\nSLACK_ALLOW_BOTS=mentions' "$cfg"); echo "config SLACK_ALLOW_BOTS (default)" ;; esac
	fi
	printf '%s' "$cfg" | put "$P/config" String
	echo "wrote $P/config"
	;;
release)
	: "${IMAGE:?set IMAGE to an image of the bot, built from its own repository}"
	[ "$(docker image inspect -f '{{.Architecture}}' "$IMAGE")" = amd64 ] || { echo "$IMAGE is not amd64; the host is x86_64" >&2; exit 2; }
	tag=$(docker image inspect -f '{{.Id}}' "$IMAGE" | sed 's/^sha256://' | cut -c1-12)
	bucket=$(images_bucket)
	# Every release uploads the archive afresh and sends the host its sha256, so the host checks the exact file it
	# downloads against this machine's copy rather than trusting the bucket. The file, not the image ID, so the check
	# is the same whichever image store Docker uses here or there.
	private_dir
	f=$_PLAN_DIR/image.tar.gz
	docker tag "$IMAGE" "currentbot:$tag"
	docker save "currentbot:$tag" | gzip -1 > "$f"
	if command -v sha256sum >/dev/null; then sha=$(sha256sum "$f"); else sha=$(shasum -a 256 "$f"); fi
	sha=${sha%% *}
	aws_ s3 cp --quiet "$f" "s3://$bucket/images/$tag.tar.gz"
	echo "uploaded image $tag (sha256 $sha)"
	on_host "/usr/local/sbin/currentbot-release $tag $sha"
	;;
status)
	on_host "docker inspect -f 'state {{.State.Status}} since {{.State.StartedAt}}, health {{.State.Health.Status}}' currentbot; docker inspect -f '{{json .State.Health.Log}}' currentbot | python3 -c 'import json, sys; l = json.load(sys.stdin) or []; print(\"newest check: \" + (l[-1][\"End\"] + \" \" + l[-1][\"Output\"].strip().splitlines()[0] if l else \"none yet\"))'"
	;;
run-script)
	# The run script's section of the first-boot template, rendered with this stack's values. Every ${name} in it must
	# be one of the three below; any other stops here rather than reaching the host unrendered.
	script=$(python3 - "$REGION" "$P" "$SECRETS" <<'PY'
import re, sys
region, prefix, secrets = sys.argv[1], sys.argv[2], " ".join(sys.argv[3].split())
t = open("host-setup.sh.tftpl").read()
body = t.split("cat > /usr/local/sbin/currentbot-run <<'RUN'\n", 1)[1].split("\nRUN\n", 1)[0] + "\n"
body = body.replace("$${", "\0")
vals = {"region": region, "prefix": prefix, "secrets": secrets}
left = set(re.findall(r"\$\{([^}]*)\}", body)) - set(vals)
if left:
    sys.exit("unrendered template values: " + ", ".join(sorted(left)))
body = re.sub(r"\$\{(region|prefix|secrets)\}", lambda m: vals[m.group(1)], body)
sys.stdout.write(body.replace("\0", "${"))
PY
)
	b64=$(printf '%s\n' "$script" | base64 | tr -d '\n')
	# Written beside the old one, syntax-checked, then moved over it. The restart runs the image the host already has.
	on_host "set -e; f=/usr/local/sbin/currentbot-run; echo $b64 | base64 -d > \$f.new; chmod 0700 \$f.new; bash -n \$f.new; mv \$f.new \$f; echo installed \$f; systemctl restart currentbot.service; echo restarted currentbot"
	echo "run release.sh status in two minutes for its health verdict"
	;;
*)
	echo "say secrets, release, status or run-script" >&2
	exit 2
	;;
esac
