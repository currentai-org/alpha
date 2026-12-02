#!/usr/bin/env bash
# Step 7 of docs/aws-org-standup.md, optional: Alpha's web app from its published image on one EC2 host, with RDS
# Postgres and an S3 bucket for files. The root is deploy/aws/ (its README), the same stack any organisation
# self-hosting Alpha runs; this wrapper refuses a checkout that is not main's tip.
#
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<name> [STACK=web] \
#     deploy/aws/standup/step7-web-app.sh apply|env|release|smoke|restore-check|destroy [args]
#
#   apply          the root; on a re-run "No changes."
#   env            the keys deploy/aws/web.keys lists, from DOPPLER_PROJECT and DOPPLER_CONFIG or from ENV_FILE.
#   release        "alpha-web healthy on ghcr.io/currentai-org/alpha@sha256:..."
#   smoke          "SMOKE PASS" after one guest turn.
#   restore-check  "database round trip ok" and "files round trip ok".
set -euo pipefail

ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
git -C "$ROOT" fetch -q origin main
# The checkout's commit must be on main's history; main moving on after it is fine.
if ! git -C "$ROOT" merge-base --is-ancestor HEAD origin/main && [ -z "${ALLOW_OFF_MAIN:-}" ]; then
	echo "this checkout's commit is not on main's history; check out a merged commit (or set ALLOW_OFF_MAIN=1 for a rehearsal)" >&2
	exit 2
fi
exec "$ROOT/deploy/aws/stack.sh" "$@"
