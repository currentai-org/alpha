#!/usr/bin/env bash
# The engineer's side of Currentbot on AWS (README.md): its parameters, and an image release. Run from anywhere in a
# clone of this repository, with an image of the bot already built from its own repository.
#
#   AWS_PROFILE=<engineer> STATE_BUCKET=<bucket> deploy/aws/currentbot/release.sh <command>
#
#   secrets   the eleven secrets and the config parameter. From DOPPLER_PROJECT and DOPPLER_CONFIG, one named key at a
#             time (never a whole config), or with PLACEHOLDER=1 the word "placeholder" for every secret and an
#             empty config. Prints names only.
#   release   IMAGE=<local image> is saved, uploaded to the bot's bucket and loaded on the host, which checks the file's
#             sha256, restarts on it and waits for the first health verdict. Exit 0 healthy; 4 "Slack is not
#             connected", which is what placeholder tokens give; anything else 1.
#   status    the container's state and its newest health verdict.
set -euo pipefail
. "$(dirname "$0")/../standup/lib.sh"

: "${STATE_BUCKET:?set STATE_BUCKET}"
CMD=${1:?say secrets, release or status}
cd "$(dirname "$0")"
tofu init -input=false -reconfigure -backend-config=bucket="$STATE_BUCKET" -backend-config=region="$REGION" >/dev/null

SECRETS="SLACK_BOT_TOKEN SLACK_APP_TOKEN LINEAR_API_TOKEN MISTRAL_CHAT_API_KEY NOTION_API_TOKEN LINEAR_CLIENT_ID
LINEAR_CLIENT_SECRET GITHUB_APP_ID GITHUB_APP_INSTALLATION_ID GITHUB_APP_PRIVATE_KEY OSO_API_KEY"
# The bot's settings that are not secret (its repository's compose.yaml lists them). Each is optional.
CONFIG="SLACK_WORKSPACE_URL SLACK_ALLOWED_CHANNELS SLACK_FREE_RESPONSE_CHANNELS SLACK_ALLOWED_USERS SLACK_ADMIN_USERS
SLACK_ALLOW_BOTS CURRENTBOT_OWNERS_ISSUE MISTRAL_CHAT_BASE_URL CURRENTBOT_MODEL CURRENTBOT_GUARD_TEAMS CURRENTBOT_GUARD_ORG"
P=/currentbot

# on_host SCRIPT: runs a bash script on the host through SSM Run Command, prints its output, exits with its status.
# It waits for the first boot's setup first: a new host answers SSM before cloud-init has written the scripts.
on_host() {
	local id cmd st rc
	id=$(tofu output -raw instance_id)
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
	# Each value goes through a private file, so it is never on a command line another process can read. It is written
	# as the store holds it, interior newlines included (GITHUB_APP_PRIVATE_KEY is a PEM), without the store's trailing
	# newline.
	private_dir
	f=$_PLAN_DIR/value
	key=$(tofu output -raw secrets_key)
	for k in $SECRETS; do
		if [ "${PLACEHOLDER:-}" = 1 ]; then printf placeholder > "$f"
		else
			v=$(get "$k") && [ -n "$v" ] || { echo "$k is not in $DOPPLER_PROJECT/$DOPPLER_CONFIG" >&2; exit 1; }
			printf '%s' "$v" > "$f"
		fi
		aws_ ssm put-parameter --name "$P/$k" --type SecureString --key-id "$key" --overwrite --value "file://$f" >/dev/null
		echo "wrote $P/$k"
	done
	rm -f "$f"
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
	aws_ ssm put-parameter --name "$P/config" --type String --overwrite --value "$cfg" >/dev/null
	echo "wrote $P/config"
	;;
release)
	: "${IMAGE:?set IMAGE to an image of the bot, built from its own repository}"
	[ "$(docker image inspect -f '{{.Architecture}}' "$IMAGE")" = amd64 ] || { echo "$IMAGE is not amd64; the host is x86_64" >&2; exit 2; }
	tag=$(docker image inspect -f '{{.Id}}' "$IMAGE" | sed 's/^sha256://' | cut -c1-12)
	bucket=$(tofu output -raw images_bucket)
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
*)
	echo "say secrets, release or status" >&2
	exit 2
	;;
esac
