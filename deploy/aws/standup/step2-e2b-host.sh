#!/usr/bin/env bash
# Step 2 of docs/aws-org-standup.md, in each workload account: the stack's E2B host. Applies
# agent-service/deploy/aws/e2b in the stack's workspace, then waits for the host's SSM association (firewall, journal
# and SSM agent settings, and the sandbox template built from this checkout's signed sandbox image) and prints the
# checks to run on the host. It first waits for that image on ghcr.io (e2b-template/wait-for-image.sh), since the
# host verifies and pulls it at its first association run.
#
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<name> STACK=develop|production \
#     [TEAM_KEY_FROM=<old stack name>] deploy/aws/standup/step2-e2b-host.sh [tofu args]
#
# The team key never passes through this shell. Without TEAM_KEY_FROM the host mints one; with it (a cutover from a
# baked image), the key is read from that stack's SSM parameter. Either way the apply writes it to
# /<stack name>/team-api-key, where the agent deploy reads it. production reads production.tfvars (instance size,
# hugepages, disk).
# E2B_NAME_PREFIX (default alpha-e2b) names the stack: develop is the prefix itself, production <prefix>-production.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

: "${STATE_BUCKET:?set STATE_BUCKET}"
STACK=${STACK:?set STACK to develop or production}
P=${E2B_NAME_PREFIX:-alpha-e2b}
case "$STACK" in
develop) NAME=$P WS=default ;;
production) NAME=$P-production WS=production ;;
*) echo "STACK must be develop or production" >&2; exit 2 ;;
esac
SANDBOX_IMAGE=$("$REPO_ROOT/agent-service/deploy/e2b-template/wait-for-image.sh")
echo "sandbox image: $SANDBOX_IMAGE"
VARS=(-var stack="$STACK" -var region="$REGION" -var name_prefix="$P" -var sandbox_image="$SANDBOX_IMAGE")
# Prepended rather than expanded from a possibly empty array: before bash 4.4 (a Mac's stock 3.2) "${a[@]}" of an
# empty array is an unbound variable under set -u.
[ "$STACK" != production ] || VARS=(-var-file=production.tfvars "${VARS[@]}")
[ -z "${TEAM_KEY_FROM:-}" ] || VARS+=(-var team_key_from_stack="$TEAM_KEY_FROM")

init_root "$REPO_ROOT/agent-service/deploy/aws/e2b" "$WS"
STARTED=$(date -u +%s)
plan_apply step2 "${VARS[@]}" "$@"

# The host check (packet step 2, item 1): the association's newest run must reach Success. Only a run that started
# after this script did counts; an earlier Failed or Success says nothing about this apply. State Manager runs the
# association again every 30 minutes, so a first run that failed (a new host's can come back Undeliverable) gets one
# more chance; a second failed run is the verdict.
AID=$(aws_ ssm list-associations --association-filter-list key=Name,value="$NAME-host-config" \
	--query 'Associations[0].AssociationId' --output text)
st=none failed=""
for _ in $(seq 1 80); do
	read -r when st < <(aws_ ssm describe-association-executions --association-id "$AID" \
		--query 'AssociationExecutions[0].[CreatedTime,Status]' --output text 2>/dev/null || echo "0 none")
	if [ "$(epoch_of "$when")" -ge "$STARTED" ]; then
		case "$st" in
		Success) break ;;
		Failed)
			case " $failed " in *" $when "*) ;; *)
				[ -z "$failed" ] || break
				failed=$when
				echo "association: the run at $when Failed; waiting for State Manager's next run (within 30 minutes)"
				;;
			esac
			;;
		esac
	elif [ "$CHANGED" = 0 ]; then
		break # nothing changed, so the newest run is still this host's verdict
	fi
	sleep 30
done
echo "association: $st"
echo "instance: $(aws_ autoscaling describe-auto-scaling-groups --auto-scaling-group-names "$NAME" --query 'AutoScalingGroups[0].Instances[0].InstanceId' --output text)"
echo "team key: $(tofu output -raw team_key_parameter)"
echo "next, on the host ($(tofu output -raw session_command 2>/dev/null)): sudo iptables -S POTLUCK_IMDS; free -m"
[ "$st" = Success ]
