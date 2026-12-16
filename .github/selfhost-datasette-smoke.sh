#!/usr/bin/env bash
# The self-host `data` profile end to end (selfhost/compose.yaml, service datasette), with aimock as the chat
# model (.github/deploy-aimock.compose.yaml), following selfhost/README.md's "Answer from your own data":
#   1. the README's example survey goes through the README's own block (between its data-recipe markers,
#      run as written), and a guest asks about it in a browser (web/e2e/selfhost-datasette.spec.ts): the
#      answer must name the tree only the file holds;
#   2. with Datasette stopped, the same question must come back without it;
#   3. the same block, run again on a different CSV (.github/selfhost-datasette/repairs.csv), must answer a
#      question about that file.
#
#   .github/selfhost-datasette-smoke.sh
#
# Writes selfhost/.env with fresh random keys and selfhost/data, and takes the stack down with its volumes
# at the end, so never run it on a host whose selfhost/ stack is real. Needs docker compose, openssl, awk,
# and web's dependencies with Playwright's Chromium. Run from the repository root.
set -euo pipefail
root=$(pwd)
cd selfhost
[ ! -f .env ] || { echo "selfhost/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
[ ! -e data ] || { echo "selfhost/data exists; refusing to overwrite a real stack's data" >&2; exit 2; }
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
recipe="${RUNNER_TEMP:-$(mktemp -d)}/data-recipe.sh"

fail() {
	echo "::error title=data profile::$*" >&2
	exit 1
}

sed -e "s/^BETTER_AUTH_SECRET=.*/BETTER_AUTH_SECRET=$(openssl rand -hex 32)/" \
	-e "s/^CONTRIBUTION_IP_PEPPER=.*/CONTRIBUTION_IP_PEPPER=$(openssl rand -hex 32)/" \
	-e "s|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://aimock:4010/v1|" \
	-e "s|^OPENAI_API_KEY=.*|OPENAI_API_KEY=mock-model-no-key|" .env.example > .env
# Mailpit as the mailer, since the spec signs in by email code.
export COMPOSE_FILE="compose.yaml:$PWD/../.github/deploy-aimock.compose.yaml:$PWD/../.github/selfhost-mailpit.compose.yaml"
cleanup() {
	code=$?
	if [ "$code" != 0 ]; then
		docker compose --profile data ps -a >&2 || true
		docker compose --profile data logs --no-color --tail 60 datasette web >&2 || true
	fi
	docker compose --profile data down -v > /dev/null 2>&1 || true
	rm -rf .env data
	exit "$code"
}
trap cleanup EXIT

# The README's block, as written: the lines between its markers, without the fences.
awk '/<!-- data-recipe:end -->/{on=0} on && !/^```/{print} /<!-- data-recipe:start -->/{on=1}' README.md > "$recipe"
grep -q 'sqlite-utils' "$recipe" || fail "README.md's data-recipe block is missing or no longer converts the CSV"
ask() {
	(cd "$root/web" && "$@" pnpm exec playwright test --config=e2e/selfhost-datasette.config.ts)
}

# 1. The example survey, through the README's commands.
started=$(date +%s)
mkdir -p data
cp datasette/example/street-trees.csv data/town.csv
cp datasette/example/metadata.json data/
bash -euo pipefail "$recipe"
grep -qx 'DATASETTE_MCP_URL=http://datasette:8001/-/mcp' .env || fail "the block did not set DATASETTE_MCP_URL"
echo "stack up through the README's block in $(($(date +%s) - started)) s" | tee -a "$summary"
t=$(date +%s)
ask env || fail "the tree question was not answered from the example survey"
echo "example survey answered in $(($(date +%s) - t)) s" | tee -a "$summary"

# 2. No Datasette, no value.
docker compose --profile data stop datasette
t=$(date +%s)
ask env DATA_ABSENT=1 || fail "the tree's name came back with Datasette stopped"
echo "with Datasette stopped the answer had no value from it ($(($(date +%s) - t)) s)" | tee -a "$summary"

# 3. A different file, through the same block.
rm -f data/town.db data/town.csv data/metadata.json
cp "$root/.github/selfhost-datasette/repairs.csv" data/town.csv
t=$(date +%s)
bash -euo pipefail "$recipe"
docker compose --profile data restart datasette
docker compose --profile data up -d --wait datasette
ask env DATA_QUESTION='What was wrong with the Velloway sewing machine?' DATA_VALUE='seized bobbin hook' ||
	fail "the repair question was not answered from the second file"
echo "a different CSV through the same block answered in $(($(date +%s) - t)) s" | tee -a "$summary"
echo "DATA PROFILE PASS in $(($(date +%s) - started)) s" | tee -a "$summary"
