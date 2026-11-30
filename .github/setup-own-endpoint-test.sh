#!/usr/bin/env bash
# deploy/setup.sh, answered at a terminal by someone with their own OpenAI-compatible endpoint, writes the
# same chat settings as the scripted route: ALPHA_KEYS=own-model-server with ALPHA_BASE_URL, ALPHA_API_KEY
# and ALPHA_MODELS. Both run in copies of deploy/, and the interactive one types its answers into a
# pseudo-terminal through util-linux `script`, so every prompt is the real one.
#
#   .github/setup-own-endpoint-test.sh
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
url=https://models.example.test/v1 key=sk-own-endpoint-test models=model-one,model-two

fresh() { mkdir "$work/$1" && cp "$here"/deploy/{setup.sh,features.tsv,presets.tsv} "$work/$1/"; }
# The chat lines, without the per-run random secrets and the size-dependent pieces.
chat() { grep -E '^(OPENAI_BASE_URL|OPENAI_API_KEY|MODEL_ALLOWLIST)=' "$1/.env" | sort; }

# The scripted route the README gives.
fresh scripted
(cd "$work/scripted" && ALPHA_LEAVE=providers ALPHA_KEYS=own-model-server ALPHA_PAY=yes ALPHA_UPLOADS=off \
	ALPHA_PICK=agent=off ALPHA_BASE_URL=$url ALPHA_API_KEY=$key ALPHA_MODELS=$models ./setup.sh </dev/null >/dev/null 2>&1)

# The same answers at a terminal: turns may leave, the third account (a server of your own), will pay,
# uploads off, choose each piece is declined, then the URL, the model ids and the key.
fresh asked
answers=$(printf '%s\n' 2 3 y 1 "" "$url" "$models" "$key")
(cd "$work/asked" && printf '%s\n' "$answers" |
	ALPHA_PICK=agent=off script -qec ./setup.sh /dev/null >"$work/asked.log" 2>&1) || {
	echo "FAIL: setup.sh at a terminal exited non-zero; its output:"
	cat "$work/asked.log"
	exit 1
}

grep -q "other OpenAI-compatible\|model server of your own" "$work/asked.log" ||
	{ echo "FAIL: the accounts question never offered a model server of your own"; cat "$work/asked.log"; exit 1; }
grep -q "model ids to offer" "$work/asked.log" ||
	{ echo "FAIL: setup.sh never asked which model ids to offer"; cat "$work/asked.log"; exit 1; }

want=$(printf '%s\n' "MODEL_ALLOWLIST=$models" "OPENAI_API_KEY=$key" "OPENAI_BASE_URL=$url")
for run in scripted asked; do
	got=$(chat "$work/$run")
	if [ "$got" != "$want" ]; then
		echo "FAIL: the $run run wrote"
		echo "$got"
		echo "where both routes should write"
		echo "$want"
		exit 1
	fi
done
echo "ok: at a terminal and from the environment, setup.sh writes the same endpoint, key and models"
