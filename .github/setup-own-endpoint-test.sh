#!/usr/bin/env bash
# deploy/setup.sh, answered at a terminal by someone with their own OpenAI-compatible endpoint, writes the
# same chat settings as the scripted route: ALPHA_KEYS=own-model-server with ALPHA_BASE_URL, ALPHA_API_KEY
# and ALPHA_MODELS. Both mark the named models tool-capable in config/models.json, the only place the app
# learns that a model from your own server calls tools, and ALPHA_MODELS_TOOLS=no writes no such file. Both run in copies of deploy/, and the interactive one types its answers into a
# pseudo-terminal through util-linux `script`, so every prompt is the real one.
#
#   .github/setup-own-endpoint-test.sh
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# setup.sh asks the provider whether it takes the key; here no provider is called.
mkdir "$work/bin" && printf '#!/bin/sh\nexit 7\n' >"$work/bin/curl" && chmod +x "$work/bin/curl"
export PATH="$work/bin:$PATH"
url=https://models.example.test/v1 key=sk-own-endpoint-test models=model-one,model-two

fresh() { mkdir "$work/$1" && cp "$here"/deploy/{setup.sh,features.tsv,presets.tsv} "$work/$1/"; }
# The chat lines, without the per-run random secrets and the size-dependent pieces.
chat() { grep -E '^(OPENAI_BASE_URL|OPENAI_API_KEY|MODEL_ALLOWLIST|ALPHA_MODELS_FILE|TASK_MODEL)=' "$1/.env" | sort; }

# The scripted route the README gives.
fresh scripted
(cd "$work/scripted" && ALPHA_LEAVE=providers ALPHA_KEYS=own-model-server ALPHA_PAY=yes ALPHA_UPLOADS=off \
	ALPHA_PICK=agent=off ALPHA_BASE_URL=$url ALPHA_API_KEY=$key ALPHA_MODELS=$models ./setup.sh </dev/null >/dev/null 2>&1)

# The same answers at a terminal: turns may leave, the second account (a server of your own), will pay,
# uploads off, choose each piece is declined, then the URL, the model ids, yes they call tools, and the key.
fresh asked
answers=$(printf '%s\n' 2 2 y 2 "" "$url" "$models" y "$key")
(cd "$work/asked" && printf '%s\n' "$answers" |
	ALPHA_PICK=agent=off script -qec ./setup.sh /dev/null >"$work/asked.log" 2>&1) || {
	echo "FAIL: setup.sh at a terminal exited non-zero; its output:"
	cat "$work/asked.log"
	exit 1
}

# Each new install gets database passwords of its own rather than the compose defaults (alpha, otari, litellm).
for k in POSTGRES_PASSWORD MONEY_CAP_DB_PASSWORD; do
	for run in scripted asked; do
		grep -qE "^$k=[0-9a-f]{48}$" "$work/$run/.env" || { echo "FAIL: setup.sh ($run) wrote no random $k"; exit 1; }
	done
	[ "$(grep "^$k=" "$work/scripted/.env")" != "$(grep "^$k=" "$work/asked/.env")" ] ||
		{ echo "FAIL: two setup.sh runs wrote the same $k"; exit 1; }
done

grep -q "other OpenAI-compatible\|model server of your own" "$work/asked.log" ||
	{ echo "FAIL: the accounts question never offered a model server of your own"; cat "$work/asked.log"; exit 1; }
grep -q "model ids to offer" "$work/asked.log" ||
	{ echo "FAIL: setup.sh never asked which model ids to offer"; cat "$work/asked.log"; exit 1; }
grep -q "call tools" "$work/asked.log" ||
	{ echo "FAIL: setup.sh never asked whether the models call tools"; cat "$work/asked.log"; exit 1; }

# The scripted route from someone who pays no provider: their own server is still offered, and chosen.
fresh no-pay
(cd "$work/no-pay" && ALPHA_LEAVE=providers ALPHA_KEYS=own-model-server ALPHA_PAY=no ALPHA_UPLOADS=off \
	ALPHA_PICK=agent=off ALPHA_BASE_URL=$url ALPHA_API_KEY=$key ALPHA_MODELS=$models ./setup.sh </dev/null >"$work/no-pay.log" 2>&1) || {
	echo "FAIL: setup.sh with ALPHA_PAY=no and a server of your own exited non-zero; its output:"
	cat "$work/no-pay.log"
	exit 1
}

# The same answers on a machine with almost no memory free: the pieces that need none still fit.
fresh busy
mkdir "$work/busy-bin" && printf '#!/bin/sh\n[ "$1" = info ] && echo "4 268435456"\n' >"$work/busy-bin/docker" &&
	chmod +x "$work/busy-bin/docker"
(cd "$work/busy" && PATH="$work/busy-bin:$PATH" ALPHA_LEAVE=providers ALPHA_KEYS=own-model-server ALPHA_PAY=no \
	ALPHA_UPLOADS=off ALPHA_PICK=agent=off ALPHA_BASE_URL=$url ALPHA_API_KEY=$key ALPHA_MODELS=$models \
	./setup.sh </dev/null >"$work/busy.log" 2>&1) || {
	echo "FAIL: setup.sh on a machine with 256 MB free exited non-zero; its output:"
	cat "$work/busy.log"
	exit 1
}
grep -q '^ALPHA_PLACEMENTS=.*db=bundled' "$work/busy/.env" ||
	{ echo "FAIL: setup.sh on a busy machine did not choose the bundled database"; grep '^ALPHA_PLACEMENTS=' "$work/busy/.env"; exit 1; }
echo "ok: on a machine with almost no memory free, setup.sh still chooses the bundled database and files volume"

# The scripted route with tools declined.
fresh no-tools
(cd "$work/no-tools" && ALPHA_LEAVE=providers ALPHA_KEYS=own-model-server ALPHA_PAY=yes ALPHA_UPLOADS=off \
	ALPHA_PICK=agent=off ALPHA_BASE_URL=$url ALPHA_API_KEY=$key ALPHA_MODELS=$models ALPHA_MODELS_TOOLS=no \
	./setup.sh </dev/null >/dev/null 2>&1)
if [ -e "$work/no-tools/config/models.json" ] || grep -q ALPHA_MODELS_FILE "$work/no-tools/.env"; then
	echo "FAIL: ALPHA_MODELS_TOOLS=no still wrote a models file"; exit 1
fi

want=$(printf '%s\n' "ALPHA_MODELS_FILE=/config/models.json" "MODEL_ALLOWLIST=$models" "OPENAI_API_KEY=$key" "OPENAI_BASE_URL=$url")
for run in scripted asked no-pay; do
	got=$(chat "$work/$run")
	if [ "$got" != "$want" ]; then
		echo "FAIL: the $run run wrote"
		echo "$got"
		echo "where both routes should write"
		echo "$want"
		exit 1
	fi
	# The image's user is not the one who ran setup.sh, so the file and its directory are world-readable.
	perms=$(stat -c '%a' "$work/$run/config" "$work/$run/config/models.json" | tr '\n' ' ')
	[ "$perms" = "755 644 " ] || { echo "FAIL: the $run run's config/ and models.json are mode $perms, not 755 and 644"; exit 1; }
	# The file parses, uses this endpoint and key variable, marks each named model, and opens on the first.
	python3 - "$work/$run/config/models.json" "$url" "$models" <<'PY' || { echo "FAIL: the $run run's config/models.json"; cat "$work/$run/config/models.json"; exit 1; }
import json, sys
m = json.load(open(sys.argv[1]))
ids = sys.argv[3].split(",")
assert m["providers"] == [{"name": "own", "api_base": sys.argv[2], "api_key_env": "OPENAI_API_KEY", "lists_models": True}], m["providers"]
assert [e["model_name"] for e in m["model_list"]] == ids, m["model_list"]
assert all(e["model_info"] == {"supports_function_calling": True} and e["litellm_params"] == {"model": e["model_name"], "provider": "own"} for e in m["model_list"]), m["model_list"]
assert m["roles"] == {"default_chat": ids[0], "task": ids[0], "picker": ids}, m["roles"]
PY
done
# With no Mistral Small listed, side calls stay on the chat model, and setup.sh says how to move them.
grep -q 'Side calls (titles, whether to search) run on the chat model' "$work/asked.log" ||
	{ echo "FAIL: with no Mistral Small listed, setup.sh did not say where side calls run"; exit 1; }

# A list that names a Mistral Small, here under a gateway's provider prefix, sends side calls to it, in .env and in the models file's task role.
fresh small
(cd "$work/small" && ALPHA_LEAVE=providers ALPHA_KEYS=own-model-server ALPHA_PAY=yes ALPHA_UPLOADS=off \
	ALPHA_PICK=agent=off ALPHA_BASE_URL=$url ALPHA_API_KEY=$key ALPHA_MODELS=big-reasoner,mistralai/mistral-small-2603 \
	./setup.sh </dev/null >"$work/small.log" 2>&1)
grep -qx "TASK_MODEL=mistralai/mistral-small-2603" "$work/small/.env" || { echo "FAIL: a listed Mistral Small is not TASK_MODEL"; chat "$work/small"; exit 1; }
python3 -c 'import json,sys; r=json.load(open(sys.argv[1]))["roles"]; assert r["task"]=="mistralai/mistral-small-2603" and r["default_chat"]=="big-reasoner", r' \
	"$work/small/config/models.json" || { echo "FAIL: the models file's task role is not the listed Mistral Small"; exit 1; }
if grep -q 'run on the chat model' "$work/small.log"; then echo "FAIL: setup.sh said side calls run on the chat model with a Mistral Small listed"; exit 1; fi

# The Mistral preset sends side calls to Mistral Small.
fresh mistral
(cd "$work/mistral" && ALPHA_LEAVE=providers ALPHA_KEYS=mistral ALPHA_PAY=yes ALPHA_UPLOADS=off \
	ALPHA_PICK=agent=off ALPHA_API_KEY=$key ./setup.sh </dev/null >/dev/null 2>&1)
grep -qx 'TASK_MODEL=mistral-small-2603' "$work/mistral/.env" || { echo "FAIL: the Mistral preset wrote no TASK_MODEL=mistral-small-2603"; chat "$work/mistral"; exit 1; }

# Uploads checked by the explicit-image screen on this machine: its profile and the provider's two lines.
fresh screen
(cd "$work/screen" && ALPHA_LEAVE=providers ALPHA_KEYS=mistral ALPHA_PAY=yes ALPHA_UPLOADS=screen \
	ALPHA_PICK=agent=off ALPHA_API_KEY=$key ./setup.sh </dev/null >"$work/screen.log" 2>&1) ||
	{ echo "FAIL: setup.sh with uploads=screen exited non-zero"; cat "$work/screen.log"; exit 1; }
grep -qx 'CSAM_SCAN_PROVIDER=nsfwjs' "$work/screen/.env" && grep -qx 'CSAM_SCAN_BASE_URL=http://image-screen:3333' "$work/screen/.env" ||
	{ echo "FAIL: uploads=screen did not point the scan at the image-screen service"; cat "$work/screen/.env"; exit 1; }
grep -E '^COMPOSE_PROFILES=' "$work/screen/.env" | grep -qw screen ||
	{ echo "FAIL: uploads=screen did not turn on the screen profile"; grep '^COMPOSE_PROFILES=' "$work/screen/.env"; exit 1; }
if grep -qx 'CSAM_SCAN=off\|MULTIMODAL_ENABLED=false' "$work/screen/.env"; then echo "FAIL: uploads=screen also wrote an off switch"; exit 1; fi

# The admin's Features page reads ALPHA_PLACEMENTS: one piece=choice per piece in features.tsv, in its order.
want=$(awk -F'\t' '!/^#/ && $1 != prev { printf "%s%s", sep, $1; sep=","; prev=$1 }' "$here/deploy/features.tsv")
got=$(sed -n 's/^ALPHA_PLACEMENTS=//p' "$work/screen/.env" | tr ',' '\n' | cut -d= -f1 | paste -sd, -)
[ "$got" = "$want" ] || { echo "FAIL: ALPHA_PLACEMENTS names pieces '$got', features.tsv has '$want'"; exit 1; }
grep -q '^ALPHA_PLACEMENTS=.*uploads=screen' "$work/screen/.env" || { echo "FAIL: ALPHA_PLACEMENTS does not record uploads=screen"; exit 1; }
echo "ok: setup.sh records each piece's choice in ALPHA_PLACEMENTS, for the admin's Features page"
echo "ok: uploads=screen runs the explicit-image screen and points the upload scan at it"
echo "ok: at a terminal and from the environment, setup.sh writes the same endpoint, key and models, and marks them tool-capable"
echo "ok: side calls go to a listed Mistral Small (own server and the Mistral preset), and setup.sh says so when none is listed"
