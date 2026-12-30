#!/bin/bash
# Offline test of release.sh release against stub aws, cosign and docker: that only an image cosign verifies as
# signed by the bot's CI on main is released, and whether a host already on the tag, healthy, is released again. The stub's get-command-invocation prints a command's output as the AWS CLI does with --output text: the
# output, then a newline of its own (measured: "f690c2a989a1\nhealthy\n\n").
# Also secrets: with PLACEHOLDER=1, the word for every secret but the optional ones, which it leaves unset; with ONLY,
# the named parameters alone; and never a config that loses a live setting unless CONFIG_DROP_OK names it.
# Run: ./release.test.sh
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"
# doppler: holds STORE's keys, each with the value "v", and no other.
cat > "$work/bin/doppler" <<'S'
#!/bin/bash
case " $STORE " in *" $3 "*) printf v ;; *) exit 1 ;; esac
S
cat > "$work/bin/aws" <<'S'
#!/bin/bash
case " $* " in
*" describe-instances "*) printf 'i-1\tthe-bucket\n' ;;
*" s3 cp "*" - "*) printf 'archive bytes' ;;
*" s3 cp "*) ;;
*" s3api list-objects-v2 "*) echo None ;;
*" s3api "*) ;;
*" send-command "*) [ -z "${SEND_ERR:-}" ] || { echo "$SEND_ERR" >&2; exit 254; }
	n=$(( $(cat "$WORK/sent" 2>/dev/null | wc -l) + 1 )); printf '%s\n' "$*" >> "$WORK/sent"; echo "cmd-$n" ;;
*" get-command-invocation "*"Status"*) [ -z "${READ_ERR:-}" ] || { echo "$READ_ERR" >&2; exit 254; }
	[ -z "${READ_WARN:-}" ] || echo "$READ_WARN" >&2
	n=$(( $(cat "$WORK/polls" 2>/dev/null | wc -l) + 1 )); echo x >> "$WORK/polls"
	if [ -n "${READ_WARN:-}" ] && [ "$n" = 1 ]; then echo InProgress; else echo Success; fi ;;
*" get-command-invocation "*"StandardOutputContent"*) printf '%s\n' "$HOST_OUT" ;;
*" get-command-invocation "*"StandardErrorContent"*) echo ;;
*" get-command-invocation "*"ResponseCode"*) echo 0 ;;
*" ssm get-parameter --name /currentbot-dev/config "*) [ -z "${CONFIG_ERR:-}" ] || { echo "$CONFIG_ERR" >&2; exit 254; }
	[ -n "${LIVE:-}" ] || { echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254; }
	printf '%s\n' "$LIVE" ;;
*" ssm get-parameter --name /currentbot-dev/"*"--with-decryption"*) echo "An error occurred (AccessDeniedException)" >&2; exit 254 ;;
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
chmod +x "$work/bin/aws" "$work/bin/doppler" "$work/bin/cosign" "$work/bin/docker"
DIGEST=ghcr.io/currentai-org/currentbot@sha256:$(printf 'a%.0s' $(seq 64))
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got '$2', want '$3')"; fail=1; fi; }
run() {
	rm -f "$work/sent" "$work/cosign" "$work/docker" "$work/polls"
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

# A host SSM cannot reach ends the release with AWS's own words, never in a wait without end.
export POLL_SECONDS=0
run "0123456789ab${nl}healthy${nl}" "$DIGEST" SEND_ERR="An error occurred (InvalidInstanceId)"
check "a command that cannot be sent fails the release" "$rc $(grep -c InvalidInstanceId <<<"$out")" "1 1"
run "0123456789ab${nl}healthy${nl}" "$DIGEST" READ_ERR="An error occurred (AccessDeniedException)"
check "a result that cannot be read fails the release" "$rc $(grep -c 'could not read the result.*AccessDeniedException' <<<"$out")" "1 1"
run "0123456789ab${nl}healthy${nl}" "$DIGEST" READ_ERR="An error occurred (InvocationDoesNotExist)"
check "a result that never appears fails the release" "$rc $(grep -c 'could not read the result.*InvocationDoesNotExist' <<<"$out")" "1 1"
run "0123456789ab${nl}healthy${nl}" "$DIGEST" READ_WARN="a warning from the AWS CLI"
check "a warning on a good read does not end the wait early" "$rc $(wc -l < "$work/polls")" "0 3"
unset POLL_SECONDS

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

ALL="$(tr '\n' ' ' < modules/bot/secrets.txt) SLACK_HOME_CHANNEL"
secrets() { # secrets VAR=VALUE...: runs it against a store holding ALL; $wrote is the parameters written, in order
	rm -f "$work/put"; rc=0
	out=$(env PATH="$work/bin:$PATH" WORK="$work" STORE="$ALL" DOPPLER_PROJECT=p DOPPLER_CONFIG=c "$@" \
		bash ./release.sh --env dev secrets 2>&1) || rc=$?
	wrote=$(if [ -f "$work/put" ]; then sort "$work/put" | tr '\n' ' '; fi)
}
LIVE_OK="# written by release.sh${nl}SLACK_HOME_CHANNEL=old"
LIVE_MORE="$LIVE_OK${nl}OLD_SETTING=x${nl}OTHER_SETTING=y"

secrets ONLY="TAFEREEL_KEY TAFEREEL_DEPLOY_KEY" LIVE="$LIVE_MORE"
check "ONLY writes the named secrets and nothing else" "$rc $wrote" "0 /currentbot-dev/TAFEREEL_DEPLOY_KEY /currentbot-dev/TAFEREEL_KEY "
secrets ONLY=config LIVE="$LIVE_OK"
check "ONLY=config writes the config alone" "$rc $wrote" "0 /currentbot-dev/config "
secrets ONLY="TAFEREEL_KEY TAFEREEL_KYE"
check "ONLY naming an unknown parameter writes nothing" "$rc $wrote" "2 "
secrets ONLY=" "
check "a blank ONLY writes nothing" "$rc $wrote" "2 "
secrets ONLY=TAFEREEL_KEY STORE=OSO_API_KEY
check "ONLY naming an optional key the store lacks fails" "$rc $wrote" "1 "

secrets ONLY=LINEAR_CLIENT_ID PLACEHOLDER=1
check "ONLY leaves an optional secret unset under PLACEHOLDER=1" "$rc $wrote" "0 "

secrets LIVE="$LIVE_MORE"
check "a config that would lose live settings writes nothing" "$rc $wrote" "2 "
check "it names each" "$(grep -c 'would lose: OLD_SETTING OTHER_SETTING\.' <<<"$out")" 1
secrets LIVE="$LIVE_MORE" CONFIG_DROP_OK=OLD_SETTING
check "CONFIG_DROP_OK allows only the settings it names" "$rc $wrote" "2 "
secrets LIVE="$LIVE_MORE" CONFIG_DROP_OK="OLD_SETTING OTHER_SETTING"
check "with all of them named, it writes the config" "$rc $(grep -c '/config$' "$work/put")" "0 1"
secrets LIVE="$LIVE_OK"
check "a changed value alone is written" "$rc $(grep -c '/config$' "$work/put")" "0 1"
# The bot posts its capability offers only when CURRENTBOT_OFFERS=post reaches it, through this config parameter.
secrets LIVE="$LIVE_OK" STORE="$ALL CURRENTBOT_OFFERS"
check "a store holding CURRENTBOT_OFFERS writes it to the config" "$rc $(grep -cx 'CURRENTBOT_OFFERS=v' "$work/config")" "0 1"
# The alert pass reads its channels, its post switch and its deployment sources through the same parameter.
secrets LIVE="$LIVE_OK" STORE="$ALL CURRENTBOT_ALERT_CHANNELS CURRENTBOT_ALERT_EXPLAIN CURRENTBOT_ALERT_DEPLOYS"
check "a store holding the alert settings writes all three to the config" "$rc $(grep -cxE 'CURRENTBOT_ALERT_(CHANNELS|EXPLAIN|DEPLOYS)=v' "$work/config")" "0 3"
# The bot reads the coding agent's list of stuck work from the repository this setting names.
secrets LIVE="$LIVE_OK" STORE="$ALL CURRENTBOT_BRIEF_SWEEP_REPO"
check "a store holding CURRENTBOT_BRIEF_SWEEP_REPO writes it to the config" "$rc $(grep -cx 'CURRENTBOT_BRIEF_SWEEP_REPO=v' "$work/config")" "0 1"
# Whether a pull request from an issue the bot opens may merge by itself.
secrets LIVE="$LIVE_OK" STORE="$ALL CURRENTBOT_ROUTE_LIVE"
check "a store holding CURRENTBOT_ROUTE_LIVE writes it to the config" "$rc $(grep -cx 'CURRENTBOT_ROUTE_LIVE=v' "$work/config")" "0 1"
# Who gets the weekday brief, the table of who works on what, and the team map.
secrets LIVE="$LIVE_OK" STORE="$ALL CURRENTBOT_BRIEF_RECIPIENT CURRENTBOT_LANES_DB CURRENTBOT_TEAM_MAP"
check "a store holding the brief's recipient, the lanes table and the team map writes all three to the config" "$rc $(grep -cxE 'CURRENTBOT_(BRIEF_RECIPIENT|LANES_DB|TEAM_MAP)=v' "$work/config")" "0 3"
# Who may ask the bot from another app, the sign-in server that vouches for them, and whether they may hand over a fix there.
secrets LIVE="$LIVE_OK" STORE="$ALL CURRENTBOT_DOOR_ISSUER CURRENTBOT_DOOR_PEOPLE CURRENTBOT_DOOR_KEYS_URL CURRENTBOT_DOOR_HAND_OVER"
check "a store holding the settings for asking from another app writes all four to the config" "$rc $(grep -cxE 'CURRENTBOT_DOOR_(ISSUER|PEOPLE|KEYS_URL|HAND_OVER)=v' "$work/config")" "0 4"
# Who each person is on GitHub: without it, the bot answers nobody about a private repository.
secrets LIVE="$LIVE_OK" STORE="$ALL CURRENTBOT_GITHUB_LOGINS"
check "a store holding people's GitHub logins writes them to the config" "$rc $(grep -cx 'CURRENTBOT_GITHUB_LOGINS=v' "$work/config")" "0 1"
# The backup model, and the two names the replay needs for another model provider.
secrets LIVE="$LIVE_OK" STORE="$ALL CURRENTBOT_BACKUP_MODEL REPLAY_JUDGE_MODEL REPLAY_SEED_FIELD"
check "a store holding the backup model and the replay's two model settings writes all three to the config" "$rc $(grep -cxE '(CURRENTBOT_BACKUP_MODEL|REPLAY_JUDGE_MODEL|REPLAY_SEED_FIELD)=v' "$work/config")" "0 3"
secrets CONFIG_ERR="An error occurred (AccessDeniedException)"
check "a config it cannot read writes nothing" "$rc $wrote" "1 "

rc=0
out=$(env PATH="$work/bin:$PATH" WORK="$work" STORE="SLACK_BOT_TOKEN" LIVE="$LIVE_OK" DOPPLER_PROJECT=p DOPPLER_CONFIG=c \
	bash ./release.sh --env dev compare 2>&1) || rc=$?
check "compare says the store holds a secret it cannot read" "$(grep -c '/SLACK_BOT_TOKEN unreadable here, in p/c$' <<<"$out")" 1
check "and says when the store lacks one" "$rc $(grep -c '/SLACK_APP_TOKEN unreadable here, NOT in p/c$' <<<"$out")" "1 1"

# status: the script it sends, run here against a stub docker that holds CONTAINER or none, or does not answer.
mkdir -p "$work/host"
cat > "$work/host/docker" <<'S'
#!/bin/bash
[ "${CONTAINER:-}" != down ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
case "$1" in
ps) [ -z "${CONTAINER:-}" ] || echo 0123456789ab ;;
inspect) [ -n "${CONTAINER:-}" ] || { echo "Error: No such object" >&2; exit 1; }
	case "$*" in *json*) echo '[{"End":"T1","Output":"healthy\n"}]' ;; *) echo "state running since T0, health healthy" ;; esac ;;
esac
S
chmod +x "$work/host/docker"
status() {
	rm -f "$work/sent" "$work/polls"
	env PATH="$work/bin:$PATH" WORK="$work" HOST_OUT="" bash ./release.sh --env dev status > /dev/null 2>&1
	hrc=0
	hout=$(sed -nE 's/.*echo ([A-Za-z0-9+\/=]+) \| base64 -d \| bash.*/\1/p' "$work/sent" | base64 -d |
		env PATH="$work/host:$PATH" CONTAINER="$1" bash 2>&1) || hrc=$?
}
status ""
check "status on a host never released says no container is running, and nothing else" \
	"$hrc:$hout" "0:no container is running: currentbot-dev was never released here"
status up
check "status on a running container prints its state and newest check" \
	"$hrc:$hout" "0:state running since T0, health healthy${nl}newest check: T1 healthy"
status down
check "status fails when docker does not answer" "$hrc:$(grep -c 'no container is running' <<<"$hout" || true)" "1:0"

exit $fail
