#!/usr/bin/env bash
# The assumes for .github/workflows/org-aws-negative-trust.yml. MODE is assume (the control role must assume) or refuse
# (it must be refused too), for each role in ROLES.control, one per account. Every CI role in ROLES.refuse must be
# refused, with AccessDenied, in both modes.
set -euo pipefail
mode=${1:?assume or refuse}
[ -n "${ROLES:-}" ] || { echo "ORG_AWS_NEGATIVE_TRUST is unset: the rehearsal stores it before dispatching" >&2; exit 1; }
mapfile -t control < <(jq -er '.control[]' <<< "$ROLES")
mapfile -t refuse < <(jq -er '.refuse[]' <<< "$ROLES")
[ ${#control[@]} -gt 0 ] && [ ${#refuse[@]} -gt 0 ] || { echo "ORG_AWS_NEGATIVE_TRUST needs a control role and a CI role" >&2; exit 1; }
# Role ARNs carry account ids; keep them out of the public log.
for a in "${control[@]}" "${refuse[@]}"; do echo "::add-mask::$a" && echo "::add-mask::$(cut -d: -f5 <<< "$a")"; done

token=$(curl -fsS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
	"$ACTIONS_ID_TOKEN_REQUEST_URL&audience=sts.amazonaws.com" | jq -er .value)
# The claims the trust policies read (none of them carries an account id).
jq -R 'split(".")[1] | gsub("-"; "+") | gsub("_"; "/") | . + "=" * ((4 - length % 4) % 4) | @base64d | fromjson
	| {sub, job_workflow_ref, environment: (.environment // null), ref}' <<< "$token"

failed=0
# try NAME ARN WANT: one AssumeRoleWithWebIdentity, where WANT is assume or refuse. The name is the role's, not its ARN.
try() {
	local name=$1 arn=$2 want=$3 out
	if out=$(aws sts assume-role-with-web-identity --role-arn "$arn" --role-session-name negative-trust \
		--web-identity-token "$token" --duration-seconds 900 --query AssumedRoleUser.Arn --output text 2>&1); then
		if [ "$want" = assume ]; then echo "ok    $name assumed"; else echo "FAIL  $name assumed"; failed=1; fi
	elif [[ "$out" == *AccessDenied* ]]; then
		if [ "$want" = refuse ]; then echo "ok    $name refused (AccessDenied)"; else echo "FAIL  $name refused: $out"; failed=1; fi
	else
		echo "FAIL  $name: neither assumed nor AccessDenied: $out"
		failed=1
	fi
}
for a in "${control[@]}"; do try "${a##*/}" "$a" "$mode"; done
for a in "${refuse[@]}"; do try "${a##*/}" "$a" refuse; done
exit "$failed"
