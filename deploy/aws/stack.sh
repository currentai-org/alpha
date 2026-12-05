#!/usr/bin/env bash
# Stands up, releases, checks and tears down one Alpha stack on AWS (README.md). Run from anywhere in a clone.
#
#   AWS_PROFILE=<admin> STATE_BUCKET=<bucket> [STACK=web] deploy/aws/stack.sh <command>
#
#   apply [tofu args]  the root: shows the plan and applies that saved plan only after a typed yes (or APPLY=1 with
#                      no terminal; without either it exits 3, nothing changed). -var database=external and -var files=external keep the database and files where
#                      the app's config already has them (Neon and Hugging Face buckets for the hosted site), and
#                      create no RDS or bucket. Expected first run with both of this stack's own: "Apply complete!
#                      Resources: 25 added". A re-run: "No changes."
#   env                the app's env into its Secrets Manager secret, from Doppler (DOPPLER_PROJECT, DOPPLER_CONFIG), from
#                      ENV_FILE, or both (ENV_FILE's values win). It takes the keys web.keys lists, or with KEYS=all
#                      every key but the ones this host owns (the database, the file store, Vercel's, Doppler's, AWS's):
#                      KEYS=all is how a hosted deployment's whole config moves here unchanged.
#                      Never point KEYS=all at a production config from a rehearsal or CI: only the
#                      production stack's own apply reads it. Adds ALPHA_IMAGE: the
#                      digest of the release tag ../compose.yaml pins, or of ALPHA_IMAGE when set. Prints names only.
#   release            pulls that image on the host, restarts the container, waits for /healthcheck (a worker: a
#                      fresh heartbeat).
#   smoke              ../smoke.sh on the host: a guest chat turn through the configured model. A worker
#                      (-var role=worker): its heartbeat is under 150 s old.
#   restore-check      the round trip: snapshots the database, restores it to a new instance, compares the
#                      conversation count, deletes both; and deletes a probe file from the bucket and brings it
#                      back from its previous version.
#   destroy [tofu args] the root, the env secret with it.
set -euo pipefail
# The stand-up steps' plan-then-confirm and the private plan directory, deleted on exit (standup/lib.sh).
. "$(dirname "$0")/standup/lib.sh"

: "${STATE_BUCKET:?set STATE_BUCKET}"
STACK=${STACK:-web}
WS=$([ "$STACK" = web ] && echo default || echo "$STACK")
ROOT=$(cd "$(dirname "$0")" && pwd)
CMD=${1:?say apply, env, release, smoke, restore-check or destroy}
shift
cd "$ROOT"

init() {
	tofu init -input=false -backend-config=bucket="$STATE_BUCKET" -backend-config=region="$REGION" >/dev/null
	tofu workspace select -or-create "$WS" >/dev/null
}
out() { tofu output -raw "$1"; }

# Runs a bash script on the host through SSM Run Command and prints its output; exits with its status. It waits for
# the first boot's setup first: a new host answers SSM before cloud-init has installed alpha-web-release.
on_host() {
	local id cmd st
	id=$(out instance_id)
	cmd=$(aws ssm send-command --region "$REGION" --instance-ids "$id" --document-name AWS-RunShellScript \
		--timeout-seconds 3600 --parameters "commands=[\"cloud-init status --wait >/dev/null; echo $(base64 | tr -d '\n') | base64 -d | bash\"],executionTimeout=[\"3600\"]" \
		--query Command.CommandId --output text)
	while :; do
		sleep 5
		st=$(aws ssm get-command-invocation --region "$REGION" --command-id "$cmd" --instance-id "$id" \
			--query Status --output text 2>/dev/null || echo Pending)
		case "$st" in Pending | InProgress | Delayed) ;; *) break ;; esac
	done
	aws ssm get-command-invocation --region "$REGION" --command-id "$cmd" --instance-id "$id" \
		--query StandardOutputContent --output text
	aws ssm get-command-invocation --region "$REGION" --command-id "$cmd" --instance-id "$id" \
		--query StandardErrorContent --output text >&2
	echo "host command $cmd: $st" >&2
	[ "$st" = Success ]
}

# The digest a tag names on its registry (ghcr.io, anonymous pull), so the host runs exactly that image.
digest_of() {
	local ref=$1 repo tag token
	repo=${ref#ghcr.io/}
	repo=${repo%%[:@]*}
	case "$ref" in *@sha256:*) echo "$ref"; return ;; esac
	tag=${ref##*:}
	token=$(curl -fsS "https://ghcr.io/token?scope=repository:$repo:pull" | jq -r .token)
	echo "ghcr.io/$repo@$(curl -fsSI -H "Authorization: Bearer $token" \
		-H 'Accept: application/vnd.oci.image.index.v1+json' \
		"https://ghcr.io/v2/$repo/manifests/$tag" | tr -d '\r' | awk -F': ' 'tolower($1)=="docker-content-digest"{print $2}')"
}

case "$CMD" in
apply)
	init
	plan_apply stack -var stack="$STACK" "$@"
	;;

env)
	init
	private_dir # lib.sh's private directory; its exit trap removes tmp with it
	tmp=$(mktemp -d "$_PLAN_DIR/env.XXXXXX")
	echo '{}' >"$tmp/doppler.json"
	if [ -n "${DOPPLER_PROJECT:-}" ]; then
		: "${DOPPLER_CONFIG:?set DOPPLER_CONFIG with DOPPLER_PROJECT}"
		doppler secrets download --project "$DOPPLER_PROJECT" --config "$DOPPLER_CONFIG" --no-file --format json >"$tmp/doppler.json"
	elif [ -z "${ENV_FILE:-}" ]; then
		echo "set DOPPLER_PROJECT and DOPPLER_CONFIG, or ENV_FILE, or both" >&2
		exit 2
	fi
	python3 -c 'import json,sys
d=json.load(open(sys.argv[1]))
if len(sys.argv) > 2:
    for l in open(sys.argv[2]):
        l=l.strip()
        if l and not l.startswith("#") and "=" in l:
            k,v=l.split("=",1); d[k]=v
print(json.dumps(d))' "$tmp/doppler.json" ${ENV_FILE:+"$ENV_FILE"} >"$tmp/all.json"
	pin=$(sed -n 's/.*image: \${ALPHA_IMAGE:-\([^}]*\)}.*/\1/p' ../compose.yaml)
	image=$(digest_of "${ALPHA_IMAGE:-$pin}")
	case "$image" in *@sha256:?*) ;; *) echo "could not resolve ${ALPHA_IMAGE:-$pin} to a digest" >&2; exit 1 ;; esac
	IMAGE="$image" KEYS="${KEYS:-}" DB_MODE="$(out database)" FILES_MODE="$(out files)" python3 - web.keys "$tmp/all.json" >"$tmp/env" <<'PY'
import json, os, re, sys
keys = [l.strip() for l in open(sys.argv[1]) if l.strip() and not l.startswith("#")]
have = json.load(open(sys.argv[2]))
if os.environ["KEYS"] == "all":
    # What this host sets itself (host-setup.sh.tftpl) or what only means something on another platform.
    # With database or files "external", the config's own database URL or file backend stands.
    parts = [r"PG_POOL_MAX|CUSTODIAL_KMS_ROLE_ARN|DOPPLER_.*|VERCEL.*|AWS_.*|ALPHA_IMAGE|ORIGIN"]
    if os.environ["DB_MODE"] == "rds":
        parts.append(r"DATABASE_URL|POSTGRES_.*")
    if os.environ["FILES_MODE"] == "s3":
        parts.append(r"CUSTODIAL_STORAGE_BACKEND|CUSTODIAL_S3_.*|CUSTODIAL_LOCAL_DIR")
    owned = re.compile("^(" + "|".join(parts) + ")$")
    dropped = sorted(k for k in have if owned.match(k))
    print("dropped (this host owns them): " + " ".join(dropped), file=sys.stderr)
    required = [k for k in keys if not k.endswith("?")]
    keys = required + sorted(k + "?" for k in have if not owned.match(k) and k not in required)
if os.environ["DB_MODE"] == "external":
    keys.append("DATABASE_URL")
missing = [k for k in keys if not k.endswith("?") and not have.get(k)]
if missing:
    sys.exit("missing: " + " ".join(missing))
lines = []
for k in keys:
    name = k.rstrip("?")
    v = have.get(name, "")
    if v:
        if "\n" in v:
            sys.exit(f"{name} holds a newline")
        lines.append(f"{name}={v}")
lines.append("ORIGIN=" + have["PUBLIC_ORIGIN"])
lines.append("ALPHA_IMAGE=" + os.environ["IMAGE"])
print("\n".join(lines))
PY
	aws secretsmanager put-secret-value --region "$REGION" --secret-id "$(out env_secret)" \
		--secret-string "file://$tmp/env" >/dev/null
	echo "wrote $(out env_secret): $(cut -d= -f1 "$tmp/env" | tr '\n' ' ')"
	echo "image $image"
	;;

release)
	init
	echo 'alpha-web-release' | on_host
	;;

smoke)
	init
	if [ "$(out role)" = worker ]; then
		# A worker serves no page to load: its smoke is a heartbeat under 150 s old, written after every job.
		echo "docker exec alpha-web /nodejs/bin/node -e \"const f=process.env.WORKER_HEARTBEAT_FILE||'/tmp/alpha-worker-heartbeat';const a=Math.round((Date.now()-require('fs').statSync(f).mtimeMs)/1000);console.log('worker heartbeat '+a+'s old');process.exit(a<150?0:1)\"" | on_host
		exit
	fi
	{ echo 'set -euo pipefail; command -v jq >/dev/null || dnf install -y -q jq'
	  echo "cat > /root/alpha-smoke.sh <<'SMOKE'"; cat ../smoke.sh; echo 'SMOKE'
	  echo "SMOKE_CHAT_PATH= ${SMOKE_PROMPT:+SMOKE_PROMPT=$(printf %q "$SMOKE_PROMPT")} bash /root/alpha-smoke.sh"; } | on_host
	;;

restore-check)
	init
	if [ "$(out database)" = external ]; then
		echo "database is external: its own provider's backups apply (Neon: branch restore), not this stack's"
	else
	db=$(out db_instance)
	snap="$db-check-$(date -u +%Y%m%d%H%M%S)"
	copy="$db-restore-check"
	q='select count(*) from conversations'
	psql_on() { # host, query: runs psql in a container on the web host with the stack's password
		printf 'set -euo pipefail
pw=$(aws secretsmanager get-secret-value --region %s --secret-id %q --query SecretString --output text | jq -r .password)
docker run --rm -e PGPASSWORD="$pw" -e PGSSLMODE=verify-full -e PGSSLROOTCERT=/ca.pem -v /var/lib/alpha-web/rds-ca.pem:/ca.pem:ro \
  %s psql -h %q -U alpha -d alpha -tAc %q\n' "$REGION" "$(out db_secret_arn)" "${POSTGRES_IMAGE:-public.ecr.aws/docker/library/postgres:17-alpine}" "$1" "$2" | on_host
	}
	before=$(psql_on "$(out db_host)" "$q" | sed -n 1p)
	echo "live conversations: $before"
	aws rds create-db-snapshot --region "$REGION" --db-instance-identifier "$db" --db-snapshot-identifier "$snap" >/dev/null
	echo "snapshot $snap: waiting"
	aws rds wait db-snapshot-available --region "$REGION" --db-snapshot-identifier "$snap"
	aws rds restore-db-instance-from-db-snapshot --region "$REGION" --db-instance-identifier "$copy" \
		--db-snapshot-identifier "$snap" --db-instance-class db.t4g.micro --db-subnet-group-name "$(out db_subnet_group)" \
		--vpc-security-group-ids "$(out db_security_group)" --no-publicly-accessible --no-multi-az \
		--tags Key=project,Value=alpha-web Key=stack,Value="$STACK" >/dev/null
	echo "restoring $copy: waiting"
	aws rds wait db-instance-available --region "$REGION" --db-instance-identifier "$copy"
	host=$(aws rds describe-db-instances --region "$REGION" --db-instance-identifier "$copy" --query 'DBInstances[0].Endpoint.Address' --output text)
	after=$(psql_on "$host" "$q" | sed -n 1p)
	echo "restored conversations: $after"
	aws rds delete-db-instance --region "$REGION" --db-instance-identifier "$copy" --skip-final-snapshot --delete-automated-backups >/dev/null
	aws rds wait db-instance-deleted --region "$REGION" --db-instance-identifier "$copy"
	aws rds delete-db-snapshot --region "$REGION" --db-snapshot-identifier "$snap" >/dev/null
	echo "deleted $copy and $snap"
	[ -n "$before" ] && [ "$before" = "$after" ] || { echo "database round trip FAILED: $before live, $after restored" >&2; exit 1; }
	echo "database round trip ok: $after conversations"
	fi
	if [ "$(out files)" = external ]; then
		echo "files are external: the backend's own versioning applies, not this stack's"
		exit 0
	fi

	# The files: the app's container writes a probe and deletes it with its own credentials, which hold no version
	# rights; then this script, as the operator, brings it back from the bucket's previous version and removes every
	# version of it at the end.
	bucket=$(out files_bucket)
	key=restore-check/probe.txt
	body="probe $(date -u +%s)"
	probe=$(PROBE_BODY="$body" python3 -c 'import base64,os,sys; print(base64.b64encode(sys.stdin.read().replace("@BODY@", os.environ["PROBE_BODY"]).encode()).decode())' <<'JS'
import { S3Client, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
const s3 = new S3Client({ region: process.env.CUSTODIAL_S3_REGION });
const Bucket = process.env.CUSTODIAL_S3_BUCKET, Key = "restore-check/probe.txt";
await s3.send(new PutObjectCommand({ Bucket, Key, Body: "@BODY@" }));
await s3.send(new DeleteObjectCommand({ Bucket, Key }));
console.log(`the app wrote and deleted s3://${Bucket}/${Key}`);
JS
	)
	echo "echo $probe | base64 -d | docker exec -i alpha-web /nodejs/bin/node --input-type=module -" | on_host
	ver=$(aws s3api list-object-versions --region "$REGION" --bucket "$bucket" --prefix "$key" \
		--query "Versions[?Key=='$key'] | [0].VersionId" --output text)
	aws s3api copy-object --region "$REGION" --bucket "$bucket" --key "$key" --copy-source "$bucket/$key?versionId=$ver" >/dev/null
	back=$(aws s3 cp --region "$REGION" "s3://$bucket/$key" -)
	aws s3api list-object-versions --region "$REGION" --bucket "$bucket" --prefix "$key" \
		--query '[Versions,DeleteMarkers][][].VersionId' --output text | tr '\t' '\n' | while read -r v; do
		[ -z "$v" ] || [ "$v" = None ] || aws s3api delete-object --region "$REGION" --bucket "$bucket" --key "$key" --version-id "$v" >/dev/null
	done
	[ "$back" = "$body" ] || { echo "files round trip FAILED: wrote \"$body\", restored \"$back\"" >&2; exit 1; }
	echo "files round trip ok: \"$back\" restored from version $ver"
	;;

destroy)
	init
	tofu destroy -input=false -var stack="$STACK" "$@"
	;;

*)
	echo "say apply, env, release, smoke, restore-check or destroy" >&2
	exit 2
	;;
esac
