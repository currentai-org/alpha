#!/usr/bin/env bash
# Step 8 of docs/aws-org-standup.md, in the production account: Currentbot, the Slack intake agent, on one EC2 host
# (deploy/aws/currentbot, its README). Nothing connects in, so there is no DNS or certificate pass.
#
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<name> deploy/aws/standup/step8-currentbot.sh apply [tofu args]
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<name> deploy/aws/standup/step8-currentbot.sh destroy [tofu args]
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<name> deploy/aws/standup/step8-currentbot.sh delete-volume --volume <id>
#
# The production account runs prd, the default; the development account passes -var 'bots={dev={}}'.
#
# apply prints the instance, its role and the parameters it reads, names and ARNs only. It refuses a plan that would
# put a secret in state, or drop or narrow a statement of the host's policy as it stands (secrets-out-of-state.py). On
# a re-run, "No changes." and the same lines.
#
# destroy removes everything the stack made except each environment's data volume (the bot's sessions and ledger),
# which has prevent_destroy: it leaves state first and stays in the account, detached, with its snapshots. Declined
# or refused, the volume goes back into state and nothing changed. delete-volume deletes one such volume, named, and
# only one this stack made that no state holds any more: a separate step, after any snapshot you want to keep.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

: "${STATE_BUCKET:?set STATE_BUCKET}"
PASS=${1:?say apply, destroy or delete-volume}
shift
case "$PASS" in apply | destroy | delete-volume) ;; *) echo "say apply, destroy or delete-volume" >&2; exit 2 ;; esac

init_root "$REPO_ROOT/deploy/aws/currentbot"

# The data volumes in state, one "<address> <volume id>" line each.
data_volumes() {
	local a
	tofu state list | grep -E '^module\.bot\["[a-z0-9-]+"\]\.aws_ebs_volume\.data$' | while read -r a; do
		echo "$a $(tofu state show -no-color "$a" | awk -F'"' '$1 ~ /^ *id *= *$/ {print $2; exit}')"
	done
}

if [ "$PASS" = delete-volume ]; then
	[ "${1:-}" = --volume ] && [[ "${2:-}" =~ ^vol-[0-9a-f]+$ ]] || { echo "say delete-volume --volume vol-<id>" >&2; exit 2; }
	vol=$2
	if data_volumes | awk '{print $2}' | grep -qx "$vol"; then
		echo "not deleted: $vol is still in this stack's state; run destroy first" >&2
		exit 1
	fi
	# A volume the destroy just detached may read in-use for a few seconds more.
	for _ in $(seq 1 12); do
		# shellcheck disable=SC2016 # JMESPath backticks
		read -r project state attached < <(aws ec2 describe-volumes --region "$REGION" --volume-ids "$vol" \
			--query 'Volumes[0].[Tags[?Key==`project`]|[0].Value, State, length(Attachments)]' --output text)
		[ "$state" = available ] && break
		sleep 5
	done
	[ "$project" = currentbot ] || { echo "not deleted: $vol is not tagged project=currentbot" >&2; exit 1; }
	[ "$state" = available ] && [ "$attached" = 0 ] || { echo "not deleted: $vol is $state with $attached attachment(s)" >&2; exit 1; }
	snaps=$(aws ec2 describe-snapshots --region "$REGION" --owner-ids self --filters "Name=volume-id,Values=$vol" \
		--query 'length(Snapshots)' --output text)
	aws ec2 delete-volume --region "$REGION" --volume-id "$vol"
	echo "deleted $vol; its $snaps snapshot(s) stay until their retention ends or you delete them"
	exit 0
fi

if [ "$PASS" = destroy ]; then
	mapfile -t kept < <(data_volumes)
	for v in ${kept[@]+"${kept[@]}"}; do tofu state rm "${v%% *}" > /dev/null; done
	# Declined, planned only or failed: the volumes go back into state, so the next apply keeps them.
	restore() {
		local v
		for v in ${kept[@]+"${kept[@]}"}; do tofu import -input=false -var region="$REGION" "$@" "${v%% *}" "${v##* }" > /dev/null; done
	}
	rc=0
	(plan_apply step8-destroy -destroy -var region="$REGION" "$@") || rc=$?
	if [ "$rc" != 0 ]; then
		restore "$@"
		echo "the data volume(s) are back in state" >&2
		exit "$rc"
	fi
	for v in ${kept[@]+"${kept[@]}"}; do
		echo "kept: ${v%% *} ${v##* }, the bot's sessions and ledger. To delete it, after any snapshot you want:"
		echo "  deploy/aws/standup/step8-currentbot.sh delete-volume --volume ${v##* }"
	done
	echo "state lists $(tofu state list | wc -l) resources"
	exit 0
fi

# A stack applied from a checkout before environments has its host at the root's top level, its SSM parameters
# among them: a plan would delete them all and build anew. Its README section moves it first. The alerting
# resources (alerting.tf) live at the root on purpose, so the test is the old host's address, as split-shared-host.sh
# reads it.
if tofu state list | grep -qx 'aws_instance\.host'; then
	echo "this stack predates environments (its state has top-level resources); see deploy/aws/currentbot/README.md," \
		"A stack from before environments" >&2
	exit 2
fi
CHECK_SECRETS=1 plan_apply step8 -var region="$REGION" "$@"

# One block per environment the stack runs.
for o in instance_id host_role_arn data_volume_id parameters; do tofu output -json "$o"; done | python3 -c '
import json, sys
d = [json.loads(l) for l in sys.stdin.read().splitlines() if l.strip()]
inst, role, vol, params = d
for env in sorted(inst):
    print(f"{env}:")
    print(f"  instance:  {inst[env]}")
    print(f"  host role: {role[env]}")
    print(f"  volume:    {vol[env]}")
    print(f"  reads:     {chr(32).join(params[env])}")'

