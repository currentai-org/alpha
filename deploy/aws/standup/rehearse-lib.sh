# shellcheck shell=bash
# Helpers for rehearse.sh. Sourced, never run. Nothing here names an account, a profile, a domain or an installation:
# names come from the step scripts, the roots' own files, or the roots' outputs.
#
# Expects rehearse.sh to have set RUN (the run folder), TMPDIR, REPO_ROOT, STANDUP, REGION and SUMMARY.

# --- Recording -------------------------------------------------------------------------------------------------------

# record CHECK ACCOUNT RESULT VALUE: one summary.tsv row and one printed line. RESULT is PASS, FAIL, SKIP or NOTE.
# A FAIL outside the teardown exits 1, which runs the EXIT trap (teardown, then the empty listing).
record() {
	local check=$1 acct=$2 result=$3 value=${4:-}
	printf '%s\t%s\t%s\t%s\n' "$check" "$acct" "$result" "$(printf '%s' "$value" | tr '\t\n' '  ')" >> "$SUMMARY"
	printf '%-5s check %-14s %-8s %s\n' "$result" "$check" "[$acct]" "$value"
	if [ "$result" = FAIL ]; then
		# shellcheck disable=SC2034 # read by rehearse.sh
		FAILED=1
		[ "${IN_TEARDOWN:-0}" = 1 ] || exit 1
	fi
}

say() { printf '== %s %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }

# ledger KIND LABEL FIELDS...: one line in the run's ledger, which the teardown reads to undo only what this run made.
ledger() { (IFS=$'\t'; printf '%s\n' "$*") >> "$RUN/ledger.tsv"; }
# ledger_get KIND LABEL: the third field of every matching line, oldest first.
ledger_get() { awk -F'\t' -v k="$1" -v l="$2" '$1 == k && $2 == l {print $3}' "$RUN/ledger.tsv" 2>/dev/null || true; }
ledger_has() { [ -n "$(ledger_get "$1" "$2")" ]; }

# run_logged LOGNAME CMD...: run CMD with no terminal on stdin, its output in its own file under the run folder.
# Sets RC and LOG; never exits, and leaves errexit as it found it (the teardown runs without it).
run_logged() {
	local errexit=$-
	LOG=$RUN/steps/$1.log
	shift
	say "run $* (log $LOG)"
	set +e
	"$@" < /dev/null > "$LOG" 2>&1
	RC=$?
	# A provider process that died under it (the host froze or paged out tofu's provider, and its RPC never came
	# back) is no fault of the packet, and a person at a terminal would run the command again. So would this, once;
	# the first attempt's log is kept beside the second's.
	if [ "$RC" != 0 ] && grep -qE "$TRANSIENT" "$LOG"; then
		mv "$LOG" "${LOG%.log}.attempt1.log"
		record retry - NOTE "$(basename "$LOG" .log): exit $RC on a provider or connection failure ($(grep -oE -m 1 "$TRANSIENT" "${LOG%.log}.attempt1.log")); ran it again"
		"$@" < /dev/null > "$LOG" 2>&1
		RC=$?
	fi
	[[ "$errexit" != *e* ]] || set -e
	echo "   exit $RC"
}

# What run_logged retries once: a tofu provider that stopped answering, a dropped connection, or a chained role's
# session that expired under a long command (the CLI and tofu re-assume on the next one).
TRANSIENT='Plugin did not respond|plugin exited unexpectedly|rpc error: code = Unavailable|connection reset by peer|ExpiredToken'


# show_tail: the last lines of LOG, for a failure line in run.log.
show_tail() { echo "--- last 30 lines of $LOG"; tail -n 30 "$LOG" | sed 's/^/    /'; echo "---"; }

# --- Names, read from the step scripts and roots -------------------------------------------------------------------

# e2b_name STACK / e2b_ws STACK: the E2B stack name and workspace step2-e2b-host.sh's case statement gives STACK.
# e2b_name STACK: the stack's name as step2-e2b-host.sh builds it from E2B_NAME_PREFIX.
e2b_name() { local p=${E2B_NAME_PREFIX:-alpha-e2b}; [ "$1" = develop ] && echo "$p" || echo "$p-$1"; }
e2b_ws() { sed -n "s/^$1) NAME=[^ ]* WS=\([^ ]*\) .*/\1/p" "$STANDUP/step2-e2b-host.sh"; }
# agent_ws STACK: the agent root's workspace, from step3-agent-pair.sh's case statement.
agent_ws() { sed -n "s/^$1) E2B=[^ ]* WS=\([^ ]*\) .*/\1/p" "$STANDUP/step3-agent-pair.sh"; }
# other_stack STACK: the stack the other account runs.
other_stack() { [ "$1" = develop ] && echo production || echo develop; }
# backend_key ROOT: the state key in the backend block of ROOT/main.tf.
backend_key() { awk -F'"' '/^ *key *= *"/ {print $2; exit}' "$1/main.tf"; }
# state_key ROOT WS: where a workspace's state sits in the bucket (OpenTofu puts non-default workspaces under env:/).
state_key() { if [ "$2" = default ]; then backend_key "$1"; else echo "env:/$2/$(backend_key "$1")"; fi; }
# imds_chain: the iptables chain host-config.sh sends metadata traffic through.
imds_chain() { grep -o 'iptables -I OUTPUT 1 -d 169.254.169.254 -j [A-Za-z_]*' "$E2B_ROOT/host-config.sh" | awk '{print $NF}'; }
# oom_dropins: the OOMScoreAdjust drop-in files host-config.sh writes.
oom_dropins() { grep -o "OOMScoreAdjust=[^']*' > [^ ]*" "$E2B_ROOT/host-config.sh" | awk '{print $NF}'; }
# trust_sid: the statement id of the CI roles' GitHub trust (ci-role/trust.tf), the one statement allowed the
# SPECIFIC_GITHUB_REPO_AND_BRANCH_RECOMMENDED warning.
trust_sid() { awk -F'"' '/^ *sid *= *"/ {print $2; exit}' "$E2B_ROOT/ci-role/trust.tf"; }
# custodial_context_key: the encryption-context key the custodial key policy requires (custodial-kms main.tf).
custodial_context_key() { awk -F'"' '/^ *context_key *= *"/ {print $2; exit}' "$KMS_ROOT/main.tf"; }
# root_takes ROOT VAR: whether ROOT declares variable VAR.
root_takes() { grep -q "^variable \"$2\"" "$1"/*.tf; }

# --- OpenTofu -------------------------------------------------------------------------------------------------------

# tfdata LABEL ROOTKEY: the root's data directory for one account. One per account and root, outside the checkout, so
# two accounts' backends never meet in one .terraform and nothing lands in the repository.
tfdata() { echo "$RUN/tfdata/$1/$2"; }

# tf LABEL ROOTKEY ROOT ARGS...: tofu in ROOT with that account's data directory.
tf() {
	local label=$1 key=$2 root=$3
	shift 3
	TF_DATA_DIR=$(tfdata "$label" "$key") TF_VAR_region=$REGION tofu -chdir="$root" "$@"
}

# tf_init LABEL ROOTKEY ROOT: init ROOT against the account's state bucket (idempotent).
tf_init() { tf "$1" "$2" "$3" init -input=false -backend-config=bucket="${A_BUCKET[$1]}" -backend-config=region="$REGION" >/dev/null; }

# tf_output LABEL ROOTKEY ROOT WS NAME: one output as JSON.
tf_output() { TF_WORKSPACE=$4 tf "$1" "$2" "$3" output -json "$5"; }

# LIB_DRIVER runs lib.sh's own init_root and plan_apply on a root that has no step script (steps 5 and 6), so those
# roots get exactly the step scripts' plan, apply and exit-code behaviour.
# shellcheck disable=SC2016,SC2034 # expanded by the child shell; used by rehearse.sh
LIB_DRIVER='. "$1/lib.sh"; init_root "$2" "$3"; n=$4; shift 4; plan_apply "$n" "$@"'

# --- JSON helpers -----------------------------------------------------------------------------------------------------

py() { python3 "$PYHELP" "$@"; }

write_pyhelper() {
	cat > "$PYHELP" <<'PY'
import fnmatch, json, os, sys

FIELDS = {"aws_iam_role": ("assume_role_policy", "trust"),
          "aws_iam_role_policy": ("policy", "identity"),
          "aws_iam_policy": ("policy", "identity"),
          "aws_kms_key": ("policy", "kms"),
          "aws_s3_bucket_policy": ("policy", "s3")}

def changes(plan):
    for rc in json.load(open(plan)).get("resource_changes", []):
        if rc.get("mode") == "managed":
            yield rc

def state_resources(mod):
    for r in mod.get("resources", []):
        yield r
    for c in mod.get("child_modules", []):
        yield from state_resources(c)

def creates(plan):
    print(sum(1 for rc in changes(plan) if "create" in rc["change"]["actions"]))

def policies(src, mode, outdir, *wanted):
    items = []
    if mode == "plan":
        for rc in changes(src):
            if rc["type"] not in FIELDS or not {"create", "update"} & set(rc["change"]["actions"]):
                continue
            field, kind = FIELDS[rc["type"]]
            unknown = bool((rc["change"].get("after_unknown") or {}).get(field))
            items.append((rc["address"], kind, None if unknown else (rc["change"].get("after") or {}).get(field), unknown))
    else:
        for r in state_resources(json.load(open(src)).get("values", {}).get("root_module", {})):
            if r.get("mode") != "managed" or r["type"] not in FIELDS or (wanted and r["address"] not in wanted):
                continue
            field, kind = FIELDS[r["type"]]
            items.append((r["address"], kind, r["values"].get(field), False))
    for n, (addr, kind, pol, unknown) in enumerate(items, 1):
        status = "unknown" if unknown else ("default" if not pol else "known")
        if status == "known":
            with open(os.path.join(outdir, f"{n}.json"), "w") as fh:
                fh.write(pol if isinstance(pol, str) else json.dumps(pol))
        print(f"{n}\t{addr}\t{kind}\t{status}")

def verdict(kind, findings, policy, allowed_sid):
    found = json.load(open(findings)).get("findings", [])
    stmts = json.load(open(policy)).get("Statement", [])
    stmts = stmts if isinstance(stmts, list) else [stmts]
    bad, allowed, sugg = [], 0, 0
    for f in found:
        t, code = f.get("findingType"), f.get("issueCode")
        if t == "SUGGESTION":
            sugg += 1
            continue
        if t == "WARNING" and code == "SPECIFIC_GITHUB_REPO_AND_BRANCH_RECOMMENDED" and kind == "trust":
            idx = None
            for loc in f.get("locations", []):
                path = loc.get("path", [])
                if path and path[0].get("value") == "Statement":
                    idx = path[1].get("index", 0) if len(path) > 1 else 0
                    break
            if idx is not None and idx < len(stmts) and stmts[idx].get("Sid") == allowed_sid:
                allowed += 1
                continue
        bad.append(f"{t}:{code}")
    print(("ok" if not bad else "bad") + f" findings={','.join(bad) or 'none'} allowed_github_warning={allowed} suggestions={sugg}")
    sys.exit(1 if bad else 0)

def instances(plan):
    types, lts, asgs, eips = {}, [], [], 0
    for rc in changes(plan):
        if "create" not in rc["change"]["actions"]:
            continue
        a = rc["change"].get("after") or {}
        if rc["type"] == "aws_instance":
            types[a.get("instance_type")] = types.get(a.get("instance_type"), 0) + 1
        elif rc["type"] == "aws_launch_template":
            lts.append(a.get("instance_type"))
        elif rc["type"] == "aws_autoscaling_group":
            asgs.append(max(a.get("max_size") or 0, a.get("desired_capacity") or 0, 1))
        elif rc["type"] == "aws_eip":
            eips += 1
    paired = len(lts) == len(asgs)
    for i, t in enumerate(lts):
        types[t] = types.get(t, 0) + (asgs[i] if paired else 1)
    if lts and not paired:
        print("note launch templates and groups do not pair; each template counted once")
    for t, n in types.items():
        print(f"type {t} {n}")
    print(f"eip {eips}")

def changed(plan):
    for rc in changes(plan):
        acts = rc["change"]["actions"]
        if acts not in (["no-op"], ["read"]):
            print(f"{rc['address']}\t{rc['type']}\t{'+'.join(acts)}")

def boundary(plan, arn, path):
    for rc in changes(plan):
        if rc["type"] == "aws_iam_role" and "create" in rc["change"]["actions"]:
            a = rc["change"].get("after") or {}
            if (arn != "-" and a.get("permissions_boundary") != arn) or a.get("path") != path:
                print(f"{rc['address']} boundary={a.get('permissions_boundary')} path={a.get('path')}")

def sg22(src):
    for sg in json.load(open(src))["SecurityGroups"]:
        for p in sg.get("IpPermissions", []):
            proto = p.get("IpProtocol")
            if not (proto == "-1" or (proto in ("tcp", "6") and p.get("FromPort", 0) <= 22 <= p.get("ToPort", 65535))):
                continue
            srcs = [r["CidrIp"] for r in p.get("IpRanges", [])] + [r["CidrIpv6"] for r in p.get("Ipv6Ranges", [])]
            srcs += [r["PrefixListId"] for r in p.get("PrefixListIds", [])]
            srcs += [g["GroupId"] for g in p.get("UserIdGroupPairs", []) if g.get("GroupId") != sg["GroupId"]]
            if srcs:
                print(f"{sg['GroupId']} {proto} {','.join(srcs)}")

def stateattr(src, address, attr):
    for r in state_resources(json.load(open(src)).get("values", {}).get("root_module", {})):
        if r["address"] == address:
            print(r["values"].get(attr, ""))

def stateaddrs(src, typename):
    # Every address in the state whose resource is TYPE.NAME, at the top level or in any module instance.
    for r in state_resources(json.load(open(src)).get("values", {}).get("root_module", {})):
        if r["address"] == typename or r["address"].endswith("." + typename):
            print(r["address"])

def jget(src, *keys):
    v = json.load(open(src)) if src != "-" else json.load(sys.stdin)
    for k in keys:
        v = v[k]
    print(v if isinstance(v, str) else json.dumps(v))

def deletes(src, outdir):
    d = json.load(open(src)) or {}
    objs = [{"Key": o["Key"], "VersionId": o["VersionId"]} for o in (d.get("Versions") or []) + (d.get("DeleteMarkers") or [])]
    for i in range(0, len(objs), 1000):
        with open(os.path.join(outdir, f"{i // 1000}.json"), "w") as fh:
            json.dump({"Objects": objs[i:i + 1000], "Quiet": True}, fh)
    print(len(objs))

def anymatch(arn, *patterns):
    sys.exit(0 if any(fnmatch.fnmatchcase(arn, p) for p in patterns) else 1)

globals()[sys.argv[1]](*sys.argv[2:])
PY
}

# --- Check 10: the checkout stays clean and no plan file survives ----------------------------------------------------

# check_clean LABEL AFTER: git status --porcelain empty, and no *.tfplan under the repository or the run's TMPDIR.
check_clean() {
	local label=$1 after=$2 dirty plans
	dirty=$(git -C "$REPO_ROOT" status --porcelain)
	plans=$( { find "$REPO_ROOT" -path "$REPO_ROOT/.git" -prune -o -name '*.tfplan' -print; find "$TMPDIR" -name '*.tfplan'; } 2>/dev/null)
	if [ -z "$dirty" ] && [ -z "$plans" ]; then
		record 10 "$label" PASS "after $after: checkout clean, no plan file"
	else
		record 10 "$label" FAIL "after $after: $(printf '%s %s' "$dirty" "$plans" | tr '\n' ' ')"
	fi
}

# --- Check 4: expected adds -------------------------------------------------------------------------------------------

# expected_adds STEP STACK VARIANT: the manifest's count, "?" for a row not yet filled, empty for no row.
expected_adds() {
	awk -F'\t' -v s="$1" -v k="$2" -v v="$3" '!/^#/ && $1 == s && $2 == k && $3 == v {print $4; exit}' "$STANDUP/expected-adds.tsv"
}

# check_adds LABEL STEP STACK VARIANT PLAN_JSON
check_adds() {
	local label=$1 step=$2 stack=$3 variant=$4 plan=$5 seen want
	seen=$(py creates "$plan")
	want=$(expected_adds "$step" "$stack" "$variant")
	case "$want" in
	"" | "?")
		echo "NOTE  expected-adds.tsv has ${want:-no row} for $step $stack $variant: observed $seen. Write $seen there."
		record 4-adds "$label" PASS "$step $stack $variant: $seen to add (manifest ${want:-no row}; NOTE above)"
		;;
	"$seen") record 4-adds "$label" PASS "$step $stack $variant: $seen to add, as the manifest says" ;;
	*) record 4-adds "$label" FAIL "$step $stack $variant: $seen to add, the manifest says $want" ;;
	esac
}

# --- Check 5: the rendered policies through IAM Access Analyzer -------------------------------------------------------

# lint_policies LABEL WHAT SRC MODE [ADDRESS...]: validate every trust, identity, key and bucket policy in SRC (a plan or
# state JSON; MODE plan or state). Appends the addresses still unknown at plan time to $UNKNOWN_FILE for a lint of the
# state after the apply.
lint_policies() {
	local label=$1 what=$2 src=$3 mode=$4 dir n addr kind status out total=0 bad=0 sid
	shift 4
	dir=$(mktemp -d)
	sid=$(trust_sid)
	: > "${UNKNOWN_FILE:?}"
	while IFS=$'\t' read -r n addr kind status; do
		total=$((total + 1))
		case "$status" in
		unknown) echo "$addr" >> "$UNKNOWN_FILE"; echo "   $addr ($kind): known only after apply"; continue ;;
		default) echo "   $addr ($kind): no policy set (the service default)"; continue ;;
		esac
		local -a type_args=()
		case "$kind" in
		trust) type_args=(--policy-type RESOURCE_POLICY --validate-policy-resource-type AWS::IAM::AssumeRolePolicyDocument) ;;
		identity) type_args=(--policy-type IDENTITY_POLICY) ;;
		kms) type_args=(--policy-type RESOURCE_POLICY) ;;
		s3) type_args=(--policy-type RESOURCE_POLICY --validate-policy-resource-type AWS::S3::Bucket) ;;
		esac
		if ! aws --region "$REGION" accessanalyzer validate-policy "${type_args[@]}" \
			--policy-document "file://$dir/$n.json" --output json > "$dir/$n.findings" 2> "$dir/$n.err"; then
			echo "   $addr ($kind): validate-policy failed: $(tr '\n' ' ' < "$dir/$n.err")"
			bad=$((bad + 1))
			continue
		fi
		if out=$(py verdict "$kind" "$dir/$n.findings" "$dir/$n.json" "$sid"); then
			echo "   $addr ($kind): $out"
		else
			echo "   $addr ($kind): $out"
			bad=$((bad + 1))
		fi
	done < <(py policies "$src" "$mode" "$dir" "$@")
	rm -rf "$dir"
	if [ "$bad" = 0 ]; then
		record 5 "$label" PASS "$what: $total policies, 0 ERROR, 0 SECURITY_WARNING, no unexpected WARNING ($(wc -l < "$UNKNOWN_FILE") known only after apply)"
	else
		record 5 "$label" FAIL "$what: $bad of $total policies failed the lint (lines above)"
	fi
}

# --- Check 3: quotas against the plan ---------------------------------------------------------------------------------

# check_quotas LABEL WHAT PLAN_JSON: On-Demand Standard vCPU (L-1216C47A) covers what runs plus what the plan adds, and
# so does the Elastic IP quota (L-0263D0A3). vCPU counts come from describe-instance-types, never a table here.
check_quotas() {
	local label=$1 what=$2 plan=$3 vq eq used_v used_e planned_v=0 planned_e=0 kind t n v
	vq=$(aws --region "$REGION" service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A \
		--query Quota.Value --output text)
	eq=$(aws --region "$REGION" service-quotas get-service-quota --service-code ec2 --quota-code L-0263D0A3 \
		--query Quota.Value --output text)
	# Standard families are A, C, D, H, I, M, R, T and Z.
	used_v=$(aws --region "$REGION" ec2 describe-instances --filters Name=instance-state-name,Values=pending,running \
		--query 'Reservations[].Instances[].[InstanceType,CpuOptions.CoreCount,CpuOptions.ThreadsPerCore]' --output text |
		awk '$1 ~ /^[acdhimrtz]/ {s += $2 * $3} END {print s + 0}')
	used_e=$(aws --region "$REGION" ec2 describe-addresses --query 'length(Addresses)' --output text)
	while read -r kind t n; do
		case "$kind" in
		type)
			v=$(aws --region "$REGION" ec2 describe-instance-types --instance-types "$t" \
				--query 'InstanceTypes[0].VCpuInfo.DefaultVCpus' --output text)
			echo "   planned $n x $t ($v vCPU each)"
			planned_v=$((planned_v + n * v))
			;;
		eip) planned_e=$t ;;
		note) echo "   NOTE $t $n" ;;
		esac
	done < <(py instances "$plan")
	local val="$what: vCPU quota ${vq%.*}, running $used_v, planned $planned_v; EIP quota ${eq%.*}, allocated $used_e, planned $planned_e"
	if [ "${vq%.*}" -ge $((used_v + planned_v)) ] && [ "${eq%.*}" -ge $((used_e + planned_e)) ]; then
		record 3 "$label" PASS "$val"
	else
		record 3 "$label" FAIL "$val"
	fi
}

# --- SSM Run Command --------------------------------------------------------------------------------------------------

# ssm_run INSTANCE SCRIPT_FILE OUT_FILE: run the script on the instance, wait, write its stdout. Returns 0 on Success.
ssm_run() {
	local id=$1 script=$2 out=$3 params cmd st=Pending
	params=$(python3 -c 'import json, sys; print(json.dumps({"commands": [open(sys.argv[1]).read()], "executionTimeout": ["900"]}))' "$script")
	cmd=$(aws --region "$REGION" ssm send-command --instance-ids "$id" --document-name AWS-RunShellScript \
		--parameters "$params" --query Command.CommandId --output text) || return 1
	for _ in $(seq 1 90); do
		sleep 10
		st=$(aws --region "$REGION" ssm get-command-invocation --command-id "$cmd" --instance-id "$id" \
			--query Status --output text 2>/dev/null || echo Pending)
		case "$st" in Pending | InProgress | Delayed) ;; *) break ;; esac
	done
	aws --region "$REGION" ssm get-command-invocation --command-id "$cmd" --instance-id "$id" \
		--query StandardOutputContent --output text > "$out" 2>&1 || true
	[ "$st" = Success ]
}

# asg_instance NAME: the InService instance of the Auto Scaling group NAME.
asg_instance() {
	# shellcheck disable=SC2016 # JMESPath backticks
	aws --region "$REGION" autoscaling describe-auto-scaling-groups --auto-scaling-group-names "$1" \
		--query 'AutoScalingGroups[0].Instances[?LifecycleState==`InService`] | [0].InstanceId' --output text
}

# --- Check 7: simulated permissions -----------------------------------------------------------------------------------

# sim LABEL ROLE_ARN WANT ACTION RESOURCE [KEY=VALUE ...]: iam simulate-principal-policy for one action, with the
# context keys given. WANT is allow or deny; deny accepts implicitDeny and explicitDeny.
sim() {
	local label=$1 arn=$2 want=$3 action=$4 res=$5 got kv
	shift 5
	local -a ctx=()
	[ $# = 0 ] || ctx=(--context-entries)
	for kv in "$@"; do
		ctx+=("ContextKeyName=${kv%%=*},ContextKeyValues=${kv#*=},ContextKeyType=string")
	done
	got=$(aws iam simulate-principal-policy --policy-source-arn "$arn" --action-names "$action" --resource-arns "$res" \
		"${ctx[@]}" --query 'EvaluationResults[0].EvalDecision' --output text 2>&1) || got="error: $got"
	local line="${arn##*/} $action on $res${*:+ with $*}: $got"
	case "$want:$got" in
	allow:allowed | deny:implicitDeny | deny:explicitDeny) record 7 "$label" PASS "$line" ;;
	*) record 7 "$label" FAIL "$line (want $want)" ;;
	esac
}

# --- DNS through the hook ---------------------------------------------------------------------------------------------

# dns_add LABEL KIND NAME VALUE: the hook adds a CNAME; the ledger holds it before the call, so a failed or interrupted
# add is still removed.
dns_add() {
	ledger dns "$1" "$3" "$2" "$4"
	if "$DNS_HOOK" add "$3" CNAME "$4"; then record dns "$1" PASS "added $2 CNAME $3"
	else record dns "$1" FAIL "the DNS hook could not add $3"; fi
}

# dns_remove LABEL NAME VALUE: the hook removes the CNAME (once per run).
dns_remove() {
	grep -qxF "$2" "$RUN/dns-removed" 2>/dev/null && return 0
	if "$DNS_HOOK" remove "$2" CNAME "$3"; then
		echo "$2" >> "$RUN/dns-removed"
		record dns "$1" PASS "removed CNAME $2"
	else
		record dns "$1" FAIL "the DNS hook could not remove $2"
	fi
}

# dns_gone NAME: no answer for NAME at a public resolver, polled for up to 10 minutes.
dns_gone() {
	for _ in $(seq 1 30); do
		[ -z "$(dig +short @1.1.1.1 "$1" CNAME)" ] && [ -z "$(dig +short @1.1.1.1 "$1")" ] && return 0
		sleep 20
	done
	return 1
}

# --- S3 -----------------------------------------------------------------------------------------------------------------

# empty_and_delete_bucket BUCKET: delete every object version and delete marker, then the bucket.
empty_and_delete_bucket() {
	local b=$1 dir n f last=-1 bypass=()
	aws --region "$REGION" s3api head-bucket --bucket "$b" >/dev/null 2>&1 || { echo "   bucket $b already gone"; return 0; }
	# S3 refuses the governance bypass on a bucket without Object Lock, so it goes only to a locked bucket.
	if aws --region "$REGION" s3api get-object-lock-configuration --bucket "$b" >/dev/null 2>&1; then
		bypass=(--bypass-governance-retention)
	fi
	dir=$(mktemp -d)
	while :; do
		aws --region "$REGION" s3api list-object-versions --bucket "$b" --max-items 5000 --output json > "$dir/v.json"
		rm -f "$dir"/[0-9]*.json
		n=$(py deletes "$dir/v.json" "$dir")
		[ "$n" -gt 0 ] || break
		# A pass that leaves the same count behind deleted nothing; stop rather than loop.
		[ "$n" != "$last" ] || { echo "   $b: $n versions and markers will not delete"; rm -rf "$dir"; return 1; }
		last=$n
		for f in "$dir"/[0-9]*.json; do
			aws --region "$REGION" s3api delete-objects --bucket "$b" --delete "file://$f" "${bypass[@]}" \
				--query 'Errors[0].[Code,Message]' --output text
		done
		echo "   $b: deleted $n versions and markers"
	done
	rm -rf "$dir"
	aws --region "$REGION" s3api delete-bucket --bucket "$b"
}
