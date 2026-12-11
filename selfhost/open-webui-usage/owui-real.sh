#!/usr/bin/env bash
# A person moves from a real Open WebUI to Alpha, walked in a browser (web/e2e/owui-real.spec.ts): seeds the
# install through its own API (seed.py --rich), serves a Node build of Alpha on the same Postgres, and runs the
# spec, which imports, signs the seeded person in, continues one of their chats in Open WebUI and imports again.
#
# Needs OPEN_WEBUI_URL (an empty Open WebUI whose DATA_DIR is $RUNNER_TEMP/owui-data), OWUI_DATABASE_URL (its
# Postgres) and DATABASE_URL (a migrated, empty Alpha database). Synthetic data only.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
web=$(cd "$here/../../web" && pwd)
out="${RUNNER_TEMP:-/tmp}/owui-real"
mkdir -p "$out"
app_port=4173
stub_port=18081

export OWUI_MARKER="walkmark$(openssl rand -hex 6)"
export OWUI_DATA_DIR="${RUNNER_TEMP:-/tmp}/owui-data"
python3 "$here/seed.py" "$OWUI_MARKER" --rich | tee "$out/seeded.json"
# The uploads Open WebUI wrote are root's; the importer reads them as the runner.
sudo chmod -R a+rX "$OWUI_DATA_DIR"

# One environment for the importer (run by the spec) and the app, so a file the import stores is the file
# My files opens. Self-host defaults apply with PostHog unset; share links are off there until the operator
# turns them on, as one moving their shared chats would.
export CUSTODIAL_STORAGE_BACKEND=local CUSTODIAL_LOCAL_DIR="$out/custodial"
mkdir -p "$CUSTODIAL_LOCAL_DIR"
export ALPHA_EDITION=selfhost ALPHA_FLAGS=+share-links
export DEPLOY_ENV=development APP_SURFACE=chat
export PUBLIC_ORIGIN="http://localhost:$app_port" OWUI_BASE_URL="http://localhost:$app_port"
export BETTER_AUTH_SECRET="$(openssl rand -hex 32)"
# The registry's catalog and the CMS are read at boot; upstream-stub.mjs answers both.
export MODEL_ALLOWLIST=mistral-large-2512 TASK_MODEL=mistral-large-2512
export OPENAI_BASE_URL="http://127.0.0.1:$stub_port/v1" OPENAI_API_KEY=owui-real-stub-model
export PUBLIC_CMS_PAYLOAD_URL="http://127.0.0.1:$stub_port"

pids=()
cleanup() { for pid in "${pids[@]}"; do kill -- "-$pid" 2>/dev/null || true; done; }
trap cleanup EXIT
UPSTREAM_STUB_PORT="$stub_port" setsid node "$web/e2e/local/upstream-stub.mjs" > "$out/upstream-stub.log" 2>&1 &
pids+=($!)
(cd "$web" && ADAPTER=node pnpm exec vite build) > "$out/build.log" 2>&1 || { tail -n 80 "$out/build.log"; exit 1; }
(cd "$web" && PORT="$app_port" ORIGIN="$PUBLIC_ORIGIN" exec setsid node build) > "$out/app.log" 2>&1 &
pids+=($!)
for _ in $(seq 1 90); do
	[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$PUBLIC_ORIGIN/" || true)" = 200 ] && break
	sleep 2
done
curl -fsS -o /dev/null --max-time 10 "$PUBLIC_ORIGIN/" || { echo "FAIL Alpha never answered 200"; tail -n 80 "$out/app.log"; exit 1; }

cd "$web"
code=0
pnpm exec playwright test --config=e2e/owui-real.config.ts || code=$?
if [ "$code" != 0 ]; then
	echo "FAIL the walk exited $code; the app's log is in the owui-real artifact"
	exit "$code"
fi
echo "PASS a person seeded in Open WebUI 0.12.5 found their folder, memory, note and share link in Alpha, and a rerun added the turn they made there and lost nothing"
