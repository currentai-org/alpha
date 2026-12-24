#!/usr/bin/env bash
# The local storage leg: the app runs from the checked-out tree with its custodial store on
# an S3-compatible server or a local directory, and the @local-storage scenario uploads a file and
# reads the store directly to check it holds only ciphertext. Everything else (the build, Postgres,
# the stub model, sign-in) is the sign-in leg's, so this exports the storage settings and runs it.
#
#   storage-local.sh s3     needs an S3-compatible server at CUSTODIAL_S3_ENDPOINT (storage-local.yml
#                           starts SeaweedFS) and AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY for it
#   storage-local.sh local  keeps files in a fresh directory under test-results/
#
# Further arguments go to Playwright.
set -euo pipefail

WEB_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="${1:?usage: storage-local.sh s3|local [playwright args]}"
shift

export CUSTODIAL_STORAGE_BACKEND="$BACKEND"
case "$BACKEND" in
s3)
	: "${CUSTODIAL_S3_ENDPOINT:?CUSTODIAL_S3_ENDPOINT must name the S3-compatible server}"
	: "${AWS_ACCESS_KEY_ID:?AWS_ACCESS_KEY_ID must be the access key for that server}"
	export CUSTODIAL_S3_BUCKET="${CUSTODIAL_S3_BUCKET:-alpha-files-local}"
	export CUSTODIAL_S3_REGION="${CUSTODIAL_S3_REGION:-us-east-1}"
	;;
local)
	export CUSTODIAL_LOCAL_DIR="$WEB_DIR/test-results/storage-local-files"
	rm -rf "$CUSTODIAL_LOCAL_DIR"
	mkdir -p "$CUSTODIAL_LOCAL_DIR"
	;;
*)
	echo "storage-local: backend must be s3 or local, got $BACKEND" >&2
	exit 2
	;;
esac

# Every write sealed to its owner, to a master identity made for this run only.
export CUSTODIAL_SEAL_WRITES=true
export CUSTODIAL_MASTER_ACTIVE=local
CUSTODIAL_MASTER_IDENTITIES="$(cd "$WEB_DIR" && node --input-type=module -e \
	'import { generateHybridIdentity } from "age-encryption"; console.log(JSON.stringify({ local: await generateHybridIdentity() }))')"
export CUSTODIAL_MASTER_IDENTITIES

# Chats can be encrypted only where this key is set; made for this run only.
CONVERSATION_HISTORY_MAC_KEY="$(openssl rand -hex 32)"
export CONVERSATION_HISTORY_MAC_KEY

# Lets the scenario turn chat attachments on for its own account (multimodalMode.ts).
export MULTIMODAL_ENABLED=true

export SCENARIO_LOCAL_STORAGE=1
export SIGN_IN_LOCAL_GREP="@local-storage|@recorded-key"
export LOG_DIR="${LOG_DIR:-$WEB_DIR/test-results/storage-local-$BACKEND}"
exec "$WEB_DIR/scripts/sign-in-local.sh" "$@"
