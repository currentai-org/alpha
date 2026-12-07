#!/usr/bin/env bash
# The `data` choice on deploy/compose.yaml as setup.sh writes it, with aimock as the chat model
# (.github/deploy-aimock.compose.yaml), following deploy/README.md's "Answer from your own data":
#   1. setup.sh with data=local must add the data profile, write DATASETTE_MCP_URL and make ./data;
#   2. the README's example survey goes through the README's own block (between its data-recipe markers, run
#      as written), and a guest asks about it in a browser (web/e2e/selfhost-datasette.spec.ts): the trace
#      must show the query's row naming the tree only the file holds;
#   3. the same block, run again on a different CSV (.github/selfhost-datasette/repairs.csv), must answer a
#      question about that file.
#
#   .github/deploy-datasette-smoke.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# DATASETTE_IMAGE picks Datasette's image. Unset, the stack pulls the one compose.yaml pins, and while that
# tag is unpublished (it is published with the release that bumps the pin) this builds
# ../selfhost/datasette, the Dockerfile the release publishes, and runs that.
#
# Writes deploy/.env and deploy/data, and takes the stack down with its volumes at the end, so never run it
# on a host whose deploy/ stack is real. Needs docker compose, openssl, awk, and web's dependencies with
# Playwright's Chromium.
set -euo pipefail
root=$(pwd)
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
[ ! -e data ] || { echo "deploy/data exists; refusing to overwrite a real stack's data" >&2; exit 2; }
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
recipe="${RUNNER_TEMP:-$(mktemp -d)}/deploy-data-recipe.sh"

fail() {
	echo "::error title=deploy data profile::$*" >&2
	exit 1
}
cleanup() {
	code=$?
	if [ "$code" != 0 ]; then
		docker compose ps -a >&2 || true
		docker compose logs --no-color --tail 60 datasette web >&2 || true
	fi
	docker compose down -v > /dev/null 2>&1 || true
	rm -rf .env data
	exit "$code"
}
trap cleanup EXIT

# 1. setup.sh's choice. Search, its reranker and the safety screen are left out: this checks the data path.
ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_API_KEY=mock-model-no-key ALPHA_UPLOADS=off \
	ALPHA_PICK=data=local,search=off,safety=off ./setup.sh < /dev/null | tee setup.log
grep -Eq '^COMPOSE_PROFILES=(.*,)?data(,|$)' .env || fail "setup.sh with data=local did not add the data profile"
grep -qx 'DATASETTE_MCP_URL=http://datasette:8001/-/mcp' .env || fail "setup.sh with data=local did not write DATASETTE_MCP_URL"
[ -d data ] || fail "setup.sh with data=local did not make ./data"
echo "setup.sh wrote: $(grep -E '^(COMPOSE_PROFILES|DATASETTE_MCP_URL)=' .env | tr '\n' ' ')" | tee -a "$summary"

if [ -z "${DATASETTE_IMAGE:-}" ]; then
	pinned=$(docker compose config --images | grep -m1 'alpha-datasette')
	if ! docker pull -q "$pinned" > /dev/null 2>&1; then
		echo "$pinned is not published yet; building ../selfhost/datasette for this run" | tee -a "$summary"
		export DATASETTE_IMAGE=alpha-datasette:this-commit
		docker build -q -t "$DATASETTE_IMAGE" ../selfhost/datasette > /dev/null
	fi
fi

# The chat model becomes aimock; everything else is what setup.sh wrote.
sed -i -e 's|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://aimock:4010/v1|' .env
export COMPOSE_FILE="compose.yaml:$PWD/../.github/deploy-aimock.compose.yaml"

# The README's block, as written: the lines between its markers, without the fences.
awk '/<!-- data-recipe:end -->/{on=0} on && !/^```/{print} /<!-- data-recipe:start -->/{on=1}' README.md > "$recipe"
grep -q 'sqlite-utils' "$recipe" || fail "README.md's data-recipe block is missing or no longer converts the CSV"
ask() {
	(cd "$root/web" && "$@" pnpm exec playwright test --config=e2e/selfhost-datasette.config.ts)
}

# 2. The example survey, through the README's commands.
started=$(date +%s)
cp ../selfhost/datasette/example/street-trees.csv data/town.csv
cp ../selfhost/datasette/example/metadata.json data/
bash -euo pipefail "$recipe"
echo "stack up through the README's block in $(($(date +%s) - started)) s" | tee -a "$summary"
t=$(date +%s)
ask env || fail "the tree question was not answered from the example survey"
echo "example survey answered in $(($(date +%s) - t)) s" | tee -a "$summary"

# 3. A different file, through the same block.
rm -f data/town.db data/town.csv data/metadata.json
cp "$root/.github/selfhost-datasette/repairs.csv" data/town.csv
t=$(date +%s)
bash -euo pipefail "$recipe"
ask env DATA_QUESTION='What was wrong with the Velloway sewing machine?' DATA_VALUE='seized bobbin hook' ||
	fail "the repair question was not answered from the second file"
echo "a different CSV through the same block answered in $(($(date +%s) - t)) s" | tee -a "$summary"
mapfile -t ids < <(docker compose ps -q datasette web)
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' "${ids[@]}" |
	sed 's/^/memory after the questions: /' | tee -a "$summary"
echo "DEPLOY DATA PROFILE PASS in $(($(date +%s) - started)) s" | tee -a "$summary"
