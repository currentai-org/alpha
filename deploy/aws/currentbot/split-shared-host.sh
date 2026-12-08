#!/usr/bin/env bash
# Moves a stack from before environments, whose one host runs two bots (dev as currentbot, reading /currentbot/, and
# prd as a hand-made currentbot-prd, reading /currentbot-prd/), to one host per environment (README.md, A stack from
# before environments). The old host and its data volume stay and become prd's; dev gets a new host, whose volume
# starts as a snapshot of the old one, so dev keeps its sessions and its ledger of tickets already filed.
#
#   AWS_PROFILE=<admin> STATE_BUCKET=<name> deploy/aws/currentbot/split-shared-host.sh <stage>
#
# Run the stages in order. Each stops when it is done and names the next. Every apply goes through
# step8-currentbot.sh, which plans, refuses a plan that puts a secret in state or drops a statement of a host's
# policy, and asks before it applies.
#
#   check    read-only: the state is from before environments, and one old host. release.sh compare, for prd against
#            Doppler currentbot/prd and for the old dev parameters (/currentbot/) against DOPPLER_CONFIG (default dev),
#            OSO_API_KEY against prd: refuses if any value differs (sha256 only, nothing printed). A missing one is fine;
#            it is written new.
#   dev      ARCHIVE=s3://<the old bucket>/images/<tag>.tar.gz, the image the old host's dev runs, released on dev's
#            new host as it is (no Docker here). The same dev compare first, so nothing changes unless Doppler
#            holds what dev runs on now. Every dev value is then read from DOPPLER_CONFIG, except OSO_API_KEY, read
#            from prd's config (and checked by hash on dev's host to equal it). Stops dev on the old host and snapshots the old volume. Takes
#            the five old parameters out of state (the parameters stay in SSM) and moves every resource to
#            module.bot["prd"] (nothing is replaced). Applies only module.bot["dev"] (its own host, role, key, bucket,
#            network and a volume from the snapshot), writes dev's parameters under /currentbot-dev/ and releases dev.
#   revoke   takes the statement that reads /currentbot/ out of the old host's policy: dev no longer runs there.
#   adopt    applies everything: the old host becomes prd. Its Name tag, a policy that reads /currentbot-prd/ (in place of
#            the hand-made CurrentbotPrdParameters statement) and daily snapshots of its volume.
#   prd-rollback  on the old host: puts prd back as the prd stage found it (the copy that stage saves first), on
#            the image it had, and waits for it to be healthy. For a prd stage whose restart fails.
#   rehearse-rollback  on dev's host only: saves dev the same way, breaks its run script, and times the rollback.
#   prd      on the old host: moves prd's files from the root disk onto the volume (dev's old files stay on it under
#            dev-before-split/), mounts it at /var/lib/currentbot-prd/data, installs the module's currentbot-prd
#            scripts and units over the hand-made ones, and restarts prd on the image it already has.
set -euo pipefail
. "$(dirname "$0")/../standup/lib.sh"
. "$(dirname "$0")/split-shared-host.lib.sh"

STAGE=${1:?say check, dev, revoke, adopt, prd, prd-rollback or rehearse-rollback}
: "${STATE_BUCKET:?set STATE_BUCKET}"
HERE=$(cd "$(dirname "$0")" && pwd)
STEP8=$HERE/../standup/step8-currentbot.sh
export DOPPLER_PROJECT=${DOPPLER_PROJECT:-currentbot} DOPPLER_CONFIG=${DOPPLER_CONFIG:-dev}
SECRETS=$(grep -v '^$' "$HERE/modules/bot/secrets.txt")
OPTIONAL=$(grep -v '^$' "$HERE/modules/bot/optional-secrets.txt")
# The only parameters this move may write that the bot does not have today: dev's Notion, Linear app and OSO keys
# (shared with prd, or the workspace's Linear app), and prd's GitHub App keys. Any other missing one stops check.
DEV_NEW="NOTION_API_TOKEN LINEAR_CLIENT_ID LINEAR_CLIENT_SECRET OSO_API_KEY"
PRD_NEW="GITHUB_APP_ID GITHUB_APP_INSTALLATION_ID GITHUB_APP_PRIVATE_KEY"

old_host() {
	local ids
	ids=$(aws_ ec2 describe-instances --filters Name=tag:project,Values=currentbot Name=tag:Name,Values=currentbot,currentbot-prd \
		Name=instance-state-name,Values=pending,running,stopping,stopped --query 'Reservations[].Instances[].InstanceId' --output text)
	[ "$(echo "$ids" | wc -w)" = 1 ] || { echo "want one old host (Name currentbot or currentbot-prd), found: ${ids:-none}" >&2; exit 2; }
	echo "$ids"
}

# on INSTANCE SCRIPT: runs SCRIPT on INSTANCE through SSM Run Command, prints its output, exits with its status.
on() {
	local cmd st
	cmd=$(aws_ ssm send-command --instance-ids "$1" --document-name AWS-RunShellScript --timeout-seconds 1800 \
		--parameters "commands=[\"echo $(printf '%s' "$2" | base64 | tr -d '\n') | base64 -d | bash\"],executionTimeout=[\"1800\"]" \
		--query Command.CommandId --output text)
	while :; do
		sleep 5
		st=$(aws_ ssm get-command-invocation --command-id "$cmd" --instance-id "$1" --query Status --output text 2>/dev/null || echo Pending)
		case "$st" in Pending | InProgress | Delayed) ;; *) break ;; esac
	done
	aws_ ssm get-command-invocation --command-id "$cmd" --instance-id "$1" --query '[StandardOutputContent, StandardErrorContent]' --output text
	[ "$st" = Success ] || { echo "on $1: $st" >&2; exit 1; }
}

next() { echo; echo "stage $STAGE done. Next: $0 $1"; }

# save_script BOT: on the host, keeps what the prd stage overwrites (BOT's scripts and units, and /etc/fstab) in
# /var/lib/BOT/pre-split.tgz, once: a second run keeps the first copy, the one from before anything changed.
save_script() {
	printf '%s\n' "b=/var/lib/$1/pre-split.tgz
if [ -e \$b ]; then echo \"skip: \$b exists already\"; else
tar -czPf \$b.new /etc/fstab \$(ls -d /usr/local/sbin/$1-* /etc/systemd/system/$1.service /etc/systemd/system/$1-* 2>/dev/null)
mv \$b.new \$b; echo \"saved \$(tar -tzPf \$b | wc -l) files in \$b\"; fi"
}

# rollback_script BOT: on the host, puts BOT back as pre-split.tgz has it: its own scripts and units (the module's
# extra ones removed), /etc/fstab, its files on the root disk if the prd stage moved them, and the shared heal timer;
# then restarts BOT and waits up to three minutes for it to be healthy. Prints the seconds it took.
rollback_script() {
	printf '%s\n' "set -e
t0=\$(date +%s)
b=/var/lib/$1/pre-split.tgz
[ -f \$b ] || { echo \"no \$b: nothing to roll back to\"; exit 2; }
systemctl disable --now $1-heal.timer $1-reboot-check.timer 2>/dev/null || true
systemctl stop $1.service || true
if [ -d /var/lib/$1/data.rootdisk ]; then
  umount /var/lib/$1/data 2>/dev/null || true
  rmdir /var/lib/$1/data 2>/dev/null || mv /var/lib/$1/data /var/lib/$1/data.after-split
  mv /var/lib/$1/data.rootdisk /var/lib/$1/data
fi
rm -f /usr/local/sbin/$1-* /etc/systemd/system/$1.service /etc/systemd/system/$1-*
tar -xzPf \$b
systemctl daemon-reload
mount -a || true
# The disable above took the bot's own timers out of timers.target.wants, which the copy does not hold: enable each
# timer the copy restored.
for t in \$(tar -tzPf \$b | grep -E '^/etc/systemd/system/$1-[a-z-]+\\.timer\$'); do systemctl enable --now \$(basename \$t); done
systemctl enable --now currentbot-heal.timer 2>/dev/null || true
systemctl restart $1.service
for i in \$(seq 36); do [ \"\$(docker inspect -f '{{.State.Health.Status}}' $1 2>/dev/null)\" = healthy ] && break; sleep 5; done
echo \"$1: \$(docker inspect -f '{{.Config.Image}} started {{.State.StartedAt}} health {{.State.Health.Status}}' $1 2>&1)\"
echo \"rolled back in \$((\$(date +%s) - t0)) s\""
}

init_root "$HERE"
case "$STAGE" in
check)
	tofu state list | grep -q '^aws_instance\.host$' || { echo "no top-level aws_instance.host: not a stack from before environments" >&2; exit 2; }
	echo "old host: $(old_host)"
	miss=0
	for k in $SECRETS; do
		found=""
		for c in ${DOPPLER_CONFIG//,/ }; do
			if doppler secrets --project "$DOPPLER_PROJECT" --config "$c" --only-names --json |
				python3 -c 'import json, sys; sys.exit(sys.argv[1] not in json.load(sys.stdin))' "$k"; then
				found=$c
				break
			fi
		done
		echo "dev $k from ${found:-nowhere}"
		[ -n "$found" ] || miss=1
	done
	[ "$miss" = 0 ] || { echo "a value dev needs is in none of $DOPPLER_CONFIG" >&2; exit 2; }
	echo "prd's parameters (adopt grants the old host exactly modules/bot/secrets.txt and config under /currentbot-prd/):"
	aws_ ssm get-parameters-by-path --path /currentbot-prd --query 'Parameters[].Name' --output text | tr '\t' '\n' | sort
	# What release.sh secrets would write, against what each bot runs on now: hashes and key names only. prd's three
	# GitHub App keys may be missing here (they are written between adopt and prd); nothing may differ.
	echo "prd, against Doppler $DOPPLER_PROJECT/prd:"
	DOPPLER_CONFIG=prd COMPARE_NEW_OK="$PRD_NEW" bash "$HERE/release.sh" --env prd compare || { echo "prd's parameters differ from Doppler prd; fix Doppler first" >&2; exit 2; }
	echo "dev (/currentbot/), against Doppler $DOPPLER_PROJECT/$DOPPLER_CONFIG, OSO_API_KEY from prd:"
	DOPPLER_CONFIG_OSO_API_KEY=prd COMPARE_PREFIX=/currentbot COMPARE_NEW_OK="$DEV_NEW" bash "$HERE/release.sh" --env dev compare ||
		{ echo "dev's parameters differ from Doppler $DOPPLER_CONFIG; fix Doppler first (a missing one is written new)" >&2; exit 2; }
	next "dev (with ARCHIVE=s3://<the old bucket>/images/<the tag in /var/lib/currentbot/current>.tar.gz)"
	;;
dev)
	: "${ARCHIVE:?set ARCHIVE to s3://<the old bucket>/images/<tag>.tar.gz, the tag in /var/lib/currentbot/current on the old host}"
	aws_ s3 ls "$ARCHIVE" >/dev/null || { echo "$ARCHIVE is not there; nothing changed" >&2; exit 2; }
	# Before anything changes: Doppler must hold what dev runs on now, or the move would change dev's tokens.
	DOPPLER_CONFIG_OSO_API_KEY=prd COMPARE_PREFIX=/currentbot COMPARE_NEW_OK="$DEV_NEW" bash "$HERE/release.sh" --env dev compare >/dev/null ||
		{ echo "dev's parameters differ from Doppler $DOPPLER_PROJECT/$DOPPLER_CONFIG (run check for which); nothing changed" >&2; exit 2; }
	old=$(old_host)
	if tofu state list | grep -q '^aws_ebs_volume\.data$'; then
		vol=$(tofu state show -no-color aws_ebs_volume.data | sed -n 's/^ *id *= *"\(vol-[0-9a-f]*\)"/\1/p')
	else
		vol=$(tofu state show -no-color 'module.bot["prd"].aws_ebs_volume.data' | sed -n 's/^ *id *= *"\(vol-[0-9a-f]*\)"/\1/p')
	fi
	# Dev stops here and starts again on its new host at the end of this stage. Its unit is disabled and its container
	# removed, so a reboot of the old host (prd's from now on) never brings a second dev bot onto dev's Slack app token.
	# currentbot-heal.timer stays on: on a host from before environments it may heal prd too, and it skips a missing
	# container. The prd stage turns it off once prd's own heal timer is enabled.
	on "$old" "systemctl disable --now currentbot.service; systemctl disable --now currentbot-reboot-check.timer 2>/dev/null || true
docker rm -f currentbot >/dev/null 2>&1 || true
echo \"currentbot.service: \$(systemctl is-enabled currentbot.service 2>&1 || true), \$(systemctl is-active currentbot.service 2>&1 || true)\"
echo \"currentbot container: \$(docker ps -a --filter name=^currentbot\$ --format '{{.Status}}' | grep . || echo none)\"
sync; echo dev stopped"
	# Run again after a failure, each step skips what is already done: an existing dev volume names its snapshot.
	if tofu state list | grep -qx 'module.bot\["dev"\].aws_ebs_volume.data'; then
		snap=$(tofu state show -no-color 'module.bot["dev"].aws_ebs_volume.data' | sed -n 's/^ *snapshot_id *= *"\(snap-[0-9a-f]*\)"/\1/p')
		echo "skip: dev's volume exists already, made from $snap; no new snapshot"
	else
		snap=$(aws_ ec2 create-snapshot --volume-id "$vol" --description "currentbot dev's files, for split-shared-host.sh" \
			--tag-specifications 'ResourceType=snapshot,Tags=[{Key=project,Value=currentbot},{Key=purpose,Value=split-shared-host}]' \
			--query SnapshotId --output text)
		echo "snapshot $snap of $vol"
		aws_ ec2 wait snapshot-completed --snapshot-ids "$snap"
	fi
	for a in $(tofu state list | grep '^aws_ssm_parameter\.\(secret\|config\)'); do tofu state rm "$a"; done
	moved=0
	for a in $(tofu state list | grep -v '^data\.\|^terraform_data\.\|^module\.'); do tofu state mv "$a" "module.bot[\"prd\"].$a"; moved=1; done
	[ "$moved" = 1 ] || echo "skip: every resource is in module.bot[\"prd\"] already"
	bash "$STEP8" apply -var-file="$HERE/adopted.tfvars" -var "bots={prd={name=\"currentbot\"},dev={data_snapshot=\"$snap\"}}" \
		'-target=module.bot["dev"]'
	# OSO_API_KEY alone comes from prd's config, the key prd's Gap Map tools run on; no other prd key reaches dev.
	DOPPLER_CONFIG_OSO_API_KEY=prd bash "$HERE/release.sh" --env dev secrets
	ARCHIVE=$ARCHIVE bash "$HERE/release.sh" --env dev release
	# Only dev's host may decrypt dev's parameters: it hashes what was written, and only the verdict is printed here.
	h=$(on "$(aws_ ec2 describe-instances --filters Name=tag:project,Values=currentbot Name=tag:Name,Values=currentbot-dev \
		Name=instance-state-name,Values=running --query 'Reservations[].Instances[].InstanceId' --output text)" \
		"printf '%s' \"\$(aws ssm get-parameter --region $REGION --name /currentbot-dev/OSO_API_KEY --with-decryption --query Parameter.Value --output text)\" | sha256sum | cut -d' ' -f1" |
		grep -o '^[0-9a-f]\{64\}' | head -n 1)
	same_as_prd OSO_API_KEY "$h"
	echo "the snapshot $snap can be deleted once dev is healthy"
	next revoke
	;;
revoke)
	old=$(old_host)
	role=currentbot-host
	private_dir
	aws_ iam get-role-policy --role-name "$role" --policy-name "$role" --query PolicyDocument --output json > "$_PLAN_DIR/now.json"
	# Drops the one statement every resource of which is a /currentbot/ parameter (dev's old reads). Prints the rest.
	python3 - "$_PLAN_DIR/now.json" > "$_PLAN_DIR/new.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
st = d["Statement"] if isinstance(d["Statement"], list) else [d["Statement"]]
res = lambda s: s.get("Resource") if isinstance(s.get("Resource"), list) else [s.get("Resource")]
dev = [s for s in st if all(isinstance(r, str) and ":parameter/currentbot/" in r for r in res(s))]
if len(dev) != 1:
    sys.exit(f"want one statement that reads only /currentbot/ parameters, found {len(dev)}; nothing changed")
d["Statement"] = [s for s in st if s is not dev[0]]
print(json.dumps(d))
print(f"removing: {dev[0].get('Sid', '(no Sid)')}, {len(res(dev[0]))} /currentbot/ parameter(s). Keeping:", file=sys.stderr)
for s in d["Statement"]:
    print(f"  {s.get('Sid', '(no Sid)')} {s.get('Action')} on {len(res(s))} resource(s)", file=sys.stderr)
PY
	read -r -p "Remove dev's /currentbot/ statement from $role's policy (old host $old)? Type yes: " answer
	[ "$answer" = yes ] || { echo "nothing changed"; exit 1; }
	aws_ iam put-role-policy --role-name "$role" --policy-name "$role" --policy-document "file://$_PLAN_DIR/new.json"
	next adopt
	;;
adopt)
	bash "$STEP8" apply -var-file="$HERE/adopted.tfvars"
	next prd
	;;
prd)
	old=$(old_host)
	# The module's run script reads every secret and starts nothing if one is missing: refuse before touching the host.
	have=$(aws_ ssm get-parameters-by-path --path /currentbot-prd --query 'Parameters[].Name' --output text | tr '\t' '\n')
	gap=$(required_gap /currentbot-prd "$have")
	[ -z "$gap" ] || { echo "/currentbot-prd/ lacks:$gap; nothing changed. Write them first: DOPPLER_CONFIG=prd release.sh --env prd secrets" >&2; exit 2; }
	vol=$(tofu output -json data_volume_id | python3 -c 'import json, sys; print(json.load(sys.stdin)["prd"].replace("-", ""))')
	bucket=$(tofu output -json images_bucket | python3 -c 'import json, sys; print(json.load(sys.stdin)["prd"])')
	# shellcheck disable=SC2086,SC2116 # one space-separated list
	setup=$(python3 "$HERE/modules/bot/render.py" "$HERE/modules/bot/host-setup.sh.tftpl" region="$REGION" bucket="$bucket" \
		prefix=/currentbot-prd bot=currentbot-prd data_vol="$vol" log_group=/currentbot/prd heartbeat_ns=Currentbot \
		secrets="$(echo $SECRETS)" optional="$(echo $OPTIONAL)")
	on "$old" "set -e
if mountpoint -q /var/lib/currentbot-prd/data; then echo 'skip: the prd files are on the volume already'; exit 0; fi
$(save_script currentbot-prd)
systemctl stop currentbot-prd.service
umount /var/lib/currentbot/data
m=\$(mktemp -d)
mount LABEL=currentbot-data \$m
install -d \$m/dev-before-split
find \$m -mindepth 1 -maxdepth 1 ! -name dev-before-split ! -name lost+found -exec mv -t \$m/dev-before-split {} +
cp -a /var/lib/currentbot-prd/data/. \$m/
umount \$m
mv /var/lib/currentbot-prd/data /var/lib/currentbot-prd/data.rootdisk
sed -i 's#^LABEL=currentbot-data .*#LABEL=currentbot-data /var/lib/currentbot-prd/data ext4 defaults,nofail 0 2#' /etc/fstab
echo prd files on the volume"
	# The module's first-boot script for prd. Run again here it installs nothing new but the currentbot-prd scripts and
	# units, mounts the volume (fstab, above) and enables the units. It starts nothing; the restart does.
	on "$old" "$setup
systemctl daemon-reload
systemctl restart currentbot-prd.service
echo restarted currentbot-prd
systemctl disable --now currentbot-heal.timer 2>/dev/null || true
echo \"currentbot-prd-heal.timer: \$(systemctl is-enabled currentbot-prd-heal.timer 2>&1 || true), \$(systemctl is-active currentbot-prd-heal.timer 2>&1 || true)\"
echo \"currentbot-heal.timer: \$(systemctl is-enabled currentbot-heal.timer 2>&1 || true)\""
	echo "In two minutes: release.sh --env prd status. Once prd is healthy, these can go, by hand: dev-before-split/ on"
	echo "prd's volume, /var/lib/currentbot-prd/data.rootdisk, and the old currentbot unit, timers and scripts."
	;;
prd-rollback)
	# Puts prd back as it was before the prd stage (save_script's copy), on the image it had. For a failed start.
	on "$(old_host)" "$(rollback_script currentbot-prd)"
	;;
rehearse-rollback)
	# On dev's host, never prd's: saves dev as the prd stage saves prd, leaves a root-disk files directory
	# as the prd stage leaves prd's (an empty marker directory stands in for the files; the restored fstab mounts the
# volume back over it), breaks its run script so a restart fails, then times rollback_script.
	dev=$(aws_ ec2 describe-instances --filters Name=tag:project,Values=currentbot Name=tag:Name,Values=currentbot-dev \
		Name=instance-state-name,Values=running --query 'Reservations[].Instances[].InstanceId' --output text)
	[ "$(echo "$dev" | wc -w)" = 1 ] || { echo "want one running dev host, found: ${dev:-none}" >&2; exit 2; }
	on "$dev" "set -e
rm -f /var/lib/currentbot-dev/pre-split.tgz
$(save_script currentbot-dev)
install -d /var/lib/currentbot-dev/data.rootdisk
echo rehearsal > /var/lib/currentbot-dev/data.rootdisk/REHEARSAL
printf '#!/bin/bash\\nexit 1\\n' > /usr/local/sbin/currentbot-dev-run
systemctl restart currentbot-dev.service || echo 'restart failed, as meant'
sleep 10
echo \"dev after the failed start: \$(docker inspect -f '{{.State.Status}}' currentbot-dev 2>&1)\""
	on "$dev" "$(rollback_script currentbot-dev)"
	on "$dev" "rm -f /var/lib/currentbot-dev/pre-split.tgz; mountpoint /var/lib/currentbot-dev/data; ls /var/lib/currentbot-dev"
	;;
*)
	echo "unknown stage $STAGE" >&2
	exit 2
	;;
esac
