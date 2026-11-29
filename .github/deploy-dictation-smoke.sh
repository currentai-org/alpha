#!/usr/bin/env bash
# Local dictation with no Hugging Face token, on deploy/compose.yaml's `dictation` profile. Kokoro (the
# `speech` profile) speaks one sentence as WAV, the WAV is transcribed, and the words must come back.
#
#   .github/deploy-dictation-smoke.sh web       # through web's /chat/api/transcribe, aimock as the chat model
#   .github/deploy-dictation-smoke.sh service   # straight to the transcribe service; no web, any architecture
#
# The settings come from the lines deploy/.env.example says to uncomment, so the check fails if those lines
# stop working. ALPHA_IMAGE picks web's image in `web` mode. It writes deploy/.env with fresh random keys and
# takes the stack down with its volumes at the end, so never run it on a host whose deploy/ stack is real.
# Needs docker compose, curl, jq and openssl. Run from the repository root.
set -euo pipefail
mode=${1:?web or service}
case "$mode" in web | service) ;; *) echo "mode is web or service, not $mode" >&2; exit 2 ;; esac
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
sentence="Alpha writes down this sentence on this machine."

fail() {
	echo "::error title=dictation::$*" >&2
	exit 1
}

{
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	echo "OPENAI_BASE_URL=http://aimock:4010/v1"
	echo "OPENAI_API_KEY=mock-model-no-key"
	echo "FILES_ACCESS_KEY=$(openssl rand -hex 16)"
	echo "FILES_SECRET_KEY=$(openssl rand -hex 32)"
	# The lines .env.example says to uncomment for the speech and dictation profiles.
	sed -n 's@^# \(\(READ_ALOUD_\(BASE_URL\|MODEL\)\|TRANSCRIPTION_\(API\|BASE_URL\|MODEL\)\)=.*\)@\1@p' .env.example
} > .env
export COMPOSE_FILE="compose.yaml:$PWD/../.github/deploy-aimock.compose.yaml"
cleanup() {
	code=$?
	if [ "$code" != 0 ]; then
		docker compose ps -a >&2 || true
		docker compose logs --no-color --tail 80 transcribe web >&2 || true
	fi
	docker compose down -v > /dev/null 2>&1 || true
	rm -f .env
	exit "$code"
}
trap cleanup EXIT

grep -qx 'TRANSCRIPTION_API=openai' .env || fail ".env.example no longer offers TRANSCRIPTION_API=openai"
grep -qx 'TRANSCRIPTION_BASE_URL=http://transcribe:9000/v1' .env || fail ".env.example no longer names the transcribe service"
grep -q '^TRANSCRIPTION_MODEL=.' .env || fail ".env.example no longer offers a TRANSCRIPTION_MODEL"
if grep -q '^HF_TOKEN=.' .env; then fail ".env sets HF_TOKEN"; fi

started=$(date +%s)
if [ "$mode" = web ]; then
	docker compose --profile speech --profile dictation up -d --wait --wait-timeout 900
else
	docker compose --profile speech --profile dictation up -d --no-deps --wait --wait-timeout 900 speech transcribe
fi
echo "stack up in $(($(date +%s) - started)) s on $(uname -m)" | tee -a "$summary"
docker compose images transcribe | tee -a "$summary"
# A native build, not one emulated from another architecture.
inside=$(docker compose exec -T transcribe uname -m)
[ "$inside" = "$(uname -m)" ] || fail "the transcribe image runs as $inside on a $(uname -m) host"

model=$(sed -n 's/^READ_ALOUD_MODEL=//p' .env)
body=$(jq -nc --arg input "$sentence" --arg model "$model" '{input: $input, model: $model, voice: "af_heart", response_format: "wav"}')
docker compose exec -T speech curl -fsS -X POST http://127.0.0.1:8880/v1/audio/speech \
	-H 'Content-Type: application/json' -d "$body" -o /tmp/sentence.wav
wav="${RUNNER_TEMP:-$(mktemp -d)}/sentence.wav"
docker compose cp speech:/tmp/sentence.wav "$wav"
[ "$(head -c 4 "$wav")" = RIFF ] || fail "the speech service did not return a WAV"

out="$wav.json"
started=$(date +%s)
if [ "$mode" = web ]; then
	# Dictation needs no sign-in: a guest's session id keys the route's rate limit.
	curl -fsS -X POST http://127.0.0.1:3000/chat/api/transcribe \
		-H 'Content-Type: audio/wav' --data-binary @"$wav" -o "$out"
else
	docker compose exec -T speech curl -fsS -X POST http://transcribe:9000/v1/audio/transcriptions \
		-F file=@/tmp/sentence.wav -F model=whisper-1 -F response_format=json > "$out"
fi
echo "transcribed in $(($(date +%s) - started)) s: $(jq -c . "$out")" | tee -a "$summary"
text=$(jq -r '.text // ""' "$out" | tr '[:upper:]' '[:lower:]')
for word in sentence machine; do
	case "$text" in *"$word"*) ;; *) fail "the transcript has no \"$word\": $text" ;; esac
done
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | tee -a "$summary"
echo "SMOKE PASS ($mode)"
