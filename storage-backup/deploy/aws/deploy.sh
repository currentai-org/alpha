#!/usr/bin/env bash
# Release the storage backup job to the AWS host this directory's Terraform built (README.md).
#
#   AWS_PROFILE=<account profile> ./deploy.sh                    # production: source, env, image, timer
#   ./deploy.sh --check-source                                    # runs the source check and touches nothing else
#   AWS_PROFILE=<account profile> ./deploy.sh --run-now          # one run of the job now, outside the timer
#   AWS_PROFILE=<account profile> ./deploy.sh --rollback         # back to the previous release
#
# Source: the storage-backup/ tree at main's tip, or at the release tag STORAGE_BACKUP_DEPLOY_REF names, uploaded as a tarball and built on the host. Env: the Doppler keys in
# job.keys plus this stack's bucket, rendered by render-env.mjs into one SecureString parameter. Rendered values touch
# disk only in a 0700 temporary directory, deleted as the parameter is written and again on exit.
set -euo pipefail
export AWS_PAGER=""  # at a terminal the AWS CLI otherwise pages its output through less and waits for a key
cd "$(dirname "$0")"

STACK="${STACK:-production}"
TF="${TF:-tofu}" # the lock file's providers are registry.opentofu.org's
case "$STACK" in
  production) DEFAULT_CONFIG=prd ;;
  # A full apply in a scratch account before one in the real one. It copies the preview store, which holds only test
  # accounts' files, so no person's file reaches the scratch account, and its alerts carry the label rehearsal.
  rehearsal) DEFAULT_CONFIG=stg ;;
  preview)
    echo "the preview stack is retired: preview holds only test data, so it has no backup (README, Preview)" >&2
    exit 2 ;;
  *) echo "STACK is production or rehearsal" >&2; exit 2 ;;
esac
DOPPLER_PROJECT="${DOPPLER_PROJECT:-storage-backup}"
DOPPLER_CONFIG="${DOPPLER_CONFIG:-$DEFAULT_CONFIG}"

# What to deploy: a commit, named by STORAGE_BACKUP_DEPLOY_REF (a sha or a release tag like v1.2.3), or the checkout's
# own commit when unset. It must be on main's history: a release from an unmerged branch runs code nobody reviewed
# against people's files. Main moving on after that commit is fine; deploying an older commit is a deliberate rollback.
# STORAGE_BACKUP_DEPLOY_UNMERGED=<reason> lets the rehearsal stack, which copies only test accounts' files into a scratch
# account, try a commit not yet on main. Production never takes it: people's files only ever meet reviewed code.
REF="${STORAGE_BACKUP_DEPLOY_REF:-HEAD}"

# Sets SRC to the commit REF names, fetching a tag that isn't here yet.
resolve_source() {
  if [[ "$REF" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] && ! git rev-parse -q --verify "refs/tags/$REF" > /dev/null; then
    git fetch -q origin "refs/tags/$REF:refs/tags/$REF" || { echo "could not fetch tag $REF" >&2; return 1; }
  fi
  SRC=$(git rev-parse -q --verify "$REF^{commit}") || { echo "$REF is not a commit or tag here" >&2; return 1; }
}

# The tarball comes from SRC itself. This check makes sure the Terraform outputs, keys file and render step running
# here are that commit's too, and that SRC is on main.
check_source() {
  resolve_source || return 1
  local problem="" short
  short=$(git rev-parse --short "$SRC")
  git fetch -q origin main || { echo "could not fetch main to check the source" >&2; return 1; }
  if [ -n "$(git status --porcelain -- ../..)" ]; then
    echo "refusing to deploy: storage-backup/ has uncommitted or untracked changes" >&2
    return 1
  elif ! git diff --quiet "$SRC" -- ../..; then
    echo "refusing to deploy: storage-backup/ here differs from $REF ($short); check out $short and deploy from it" >&2
    return 1
  elif git merge-base --is-ancestor "$SRC" origin/main; then
    echo "source ok: storage-backup/ is $REF ($short), on main's history"
    return 0
  fi
  problem="$REF ($short) is not on main's history"
  if [ -n "${STORAGE_BACKUP_DEPLOY_UNMERGED:-}" ] && [ "$STACK" = rehearsal ]; then
    echo "WARNING: deploying anyway ($problem): $STORAGE_BACKUP_DEPLOY_UNMERGED" >&2
    return 0
  fi
  [ -z "${STORAGE_BACKUP_DEPLOY_UNMERGED:-}" ] || echo "STORAGE_BACKUP_DEPLOY_UNMERGED applies to the rehearsal stack only" >&2
  echo "refusing to deploy: $problem. Merge it, then deploy the merged commit." >&2
  return 1
}
check_source || exit 1
[ "${1:-}" = "--check-source" ] && exit 0

[ -n "${AWS_PROFILE:-}" ] || { echo "set AWS_PROFILE to the account's profile; there is no default account" >&2; exit 2; }

want_ws=$([ "$STACK" = preview ] && echo default || echo "$STACK")
[ "$("$TF" workspace show)" = "$want_ws" ] || { echo "select workspace $want_ws for stack $STACK first" >&2; exit 2; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
"$TF" output -json deploy > "$work/deploy.json"
out() { node -e 'const v = require(process.argv[1]); console.log(process.argv.slice(2).reduce((o, k) => o[k], v))' "$work/deploy.json" "$@"; }
REGION=$(out region)
INSTANCE=$(out instance_id)
[ "$(out stack)" = "$STACK" ] || { echo "terraform state is for stack $(out stack), not $STACK" >&2; exit 2; }

# Runs one command on the host over SSM and waits for it, printing the host's own output.
# SSM refuses a --comment over 100 characters, so the command is cut to that length there.
on_host() {
  local cmd status
  cmd=$(aws ssm send-command --region "$REGION" --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
    --comment "${1:0:100}" --timeout-seconds 1800 \
    --parameters "commands=[\"$1\"],executionTimeout=[\"1800\"]" \
    --query Command.CommandId --output text)
  echo "== host ($INSTANCE): $1"
  while :; do
    sleep 10
    status=$(aws ssm get-command-invocation --region "$REGION" --command-id "$cmd" --instance-id "$INSTANCE" \
      --query Status --output text 2>/dev/null || echo Pending)
    case "$status" in Pending|InProgress|Delayed) continue ;; esac
    break
  done
  aws ssm get-command-invocation --region "$REGION" --command-id "$cmd" --instance-id "$INSTANCE" \
    --query '[StandardOutputContent,StandardErrorContent]' --output text | tail -n 40
  [ "$status" = Success ] || { echo "== $status" >&2; return 1; }
}

case "${1:-}" in
  --rollback) on_host "/usr/local/sbin/potluck-release --previous"; exit 0 ;;
  --run-now)
    # --no-block: a preview run takes hours. Follow it with the journal command printed below.
    on_host "systemctl start --no-block potluck-backup.service && systemctl status --no-pager potluck-backup.service | head -n 5"
    echo "follow it: aws ssm start-session --region $REGION --target $INSTANCE, then journalctl -fu potluck-backup"
    exit 0 ;;
  "") ;;
  *) echo "unknown option $1" >&2; exit 2 ;;
esac

SHA=$SRC
echo "deploying $SHA to stack $STACK in $REGION (account $(aws sts get-caller-identity --query Account --output text)), env from Doppler $DOPPLER_PROJECT/$DOPPLER_CONFIG"

# git archive keeps only the current directory's part of a tree, and this script runs from deploy/aws, so the archive
# is built from the repository root. Run from here it comes out empty and the host's build finds no Dockerfile.
git -C "$(git rev-parse --show-toplevel)" archive --format=tar.gz "$SHA:storage-backup" > "$work/src.tar.gz"
# The listing goes to a file first: grep -q exits at its first match, and under pipefail tar's SIGPIPE would fail
# the check on an archive that does hold the file.
tar -tzf "$work/src.tar.gz" > "$work/src.list"
grep -qx Dockerfile "$work/src.list" || { echo "the source archive holds no Dockerfile; not uploading it" >&2; exit 1; }
aws s3 cp --region "$REGION" --quiet "$work/src.tar.gz" "s3://$(out source_bucket)/src/$SHA.tar.gz"

# Env first: the host reads it when it checks the new release and keeps it with that release, so a rollback runs the
# previous release with that release's own env.
doppler secrets download --project "$DOPPLER_PROJECT" --config "$DOPPLER_CONFIG" --no-file --format json |
  node render-env.mjs "$work/deploy.json" > "$work/job.env"
aws ssm put-parameter --region "$REGION" --name "$(out env_param)" --type SecureString --overwrite \
  --value "file://$work/job.env" >/dev/null
rm -f "$work/job.env"
echo "== env written ($(out env_param))"

# A host launched by the apply just before this may still be in its first boot, which installs potluck-release.
on_host "cloud-init status --wait > /dev/null; /usr/local/sbin/potluck-release $SHA"
