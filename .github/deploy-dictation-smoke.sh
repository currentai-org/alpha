#!/usr/bin/env bash
# Local dictation with no Hugging Face token, on deploy/compose.yaml's `dictation` profile. Kokoro (the
# `speech` profile) speaks one sentence as WAV, the WAV is transcribed, and the words must come back.
#
#   .github/deploy-dictation-smoke.sh web       # through web's /chat/api/transcribe, aimock as the chat model
#   .github/deploy-dictation-smoke.sh service   # straight to the transcribe service, then again offline; no web
#   .github/deploy-dictation-smoke.sh browser   # as web, then web/e2e/selfhost-voice.spec.ts presses Read aloud and
#                                               # Dictate in a browser, then must fail with the speech service stopped
#
# The settings come from the lines deploy/.env.example says to uncomment, so the check fails if those lines
# stop working. ALPHA_IMAGE picks web's image in `web` mode. It writes deploy/.env with fresh random keys and
# takes the stack down with its volumes at the end, so never run it on a host whose deploy/ stack is real.
# Needs docker compose, curl, jq and openssl, and for `browser` web's dependencies and Playwright's Chromium.
# Run from the repository root.
set -euo pipefail
mode=${1:?web or service}
case "$mode" in web | service | browser) ;; *) echo "mode is web, service or browser, not $mode" >&2; exit 2 ;; esac
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
sentence="Alpha writes down this sentence on this machine."
wav="${RUNNER_TEMP:-$(mktemp -d)}/sentence.wav"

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
if [ "$mode" != service ]; then
	docker compose --profile speech --profile dictation up -d --wait --wait-timeout 900
else
	docker compose --profile speech --profile dictation up -d --no-deps --wait --wait-timeout 900 speech transcribe
fi
echo "stack up in $(($(date +%s) - started)) s on $(uname -m)" | tee -a "$summary"
docker compose images transcribe | tee -a "$summary"
# A native build, not one emulated from another architecture.
inside=$(docker compose exec -T transcribe uname -m)
[ "$inside" = "$(uname -m)" ] || fail "the transcribe image runs as $inside on a $(uname -m) host"

# Kokoro speaks the sentence as WAV, it is transcribed (through web, or straight to the service), and the
# words must come back.
round_trip() {
	local label=$1 model body out started text word
	model=$(sed -n 's/^READ_ALOUD_MODEL=//p' .env)
	body=$(jq -nc --arg input "$sentence" --arg model "$model" '{input: $input, model: $model, voice: "af_heart", response_format: "wav"}')
	docker compose exec -T speech curl -fsS -X POST http://127.0.0.1:8880/v1/audio/speech \
		-H 'Content-Type: application/json' -d "$body" -o /tmp/sentence.wav
	docker compose cp speech:/tmp/sentence.wav "$wav"
	[ "$(head -c 4 "$wav")" = RIFF ] || fail "$label: the speech service did not return a WAV"
	out="$wav.json"
	started=$(date +%s)
	if [ "$mode" != service ]; then
		# Dictation needs no sign-in: a guest's session id keys the route's rate limit.
		curl -fsS -X POST http://127.0.0.1:3000/chat/api/transcribe \
			-H 'Content-Type: audio/wav' --data-binary @"$wav" -o "$out"
	else
		docker compose exec -T speech curl -fsS -X POST http://transcribe:9000/v1/audio/transcriptions \
			-F file=@/tmp/sentence.wav -F model=whisper-1 -F response_format=json > "$out"
	fi
	echo "$label: transcribed in $(($(date +%s) - started)) s: $(jq -c . "$out")" | tee -a "$summary"
	text=$(jq -r '.text // ""' "$out" | tr '[:upper:]' '[:lower:]')
	for word in sentence machine; do
		case "$text" in *"$word"*) ;; *) fail "$label: the transcript has no \"$word\": $text" ;; esac
	done
}
round_trip online
if [ "$mode" = browser ]; then
	# The same two voice services pressed through the page: Read aloud on Always plays the reply's clip, and
	# Dictate with the WAV above as the microphone puts the sentence in the composer. The page is on localhost,
	# the stack's origin: chat refuses a POST whose referer is another host, 127.0.0.1 included.
	(cd ../web && SELFHOST_BASE_URL=http://localhost:3000 SELFHOST_VOICE_WAV="$wav" \
		pnpm exec playwright test --config=e2e/selfhost-voice.config.ts) ||
		fail "in a browser, read-aloud did not play the local clip or dictation did not fill the composer"
	echo "browser: Read aloud on Always played a clip from the local speech service, and Dictate put the sentence in the composer" | tee -a "$summary"
	# The injury: with the speech service stopped, the read-aloud test must fail for want of audio, so a pass
	# above cannot have come from anywhere but the local service.
	docker compose stop speech > /dev/null
	injured="${RUNNER_TEMP:-$(mktemp -d)}/voice-injured.log"
	if (cd ../web && SELFHOST_BASE_URL=http://localhost:3000 SELFHOST_VOICE_WAV="$wav" \
		pnpm exec playwright test --config=e2e/selfhost-voice.config.ts --grep 'read-aloud') > "$injured" 2>&1; then
		fail "the read-aloud test passed with the speech service stopped, so it does not prove the clip is local"
	fi
	# The reply's clip is a signed URL that /chat/api/speech/<clip> synthesizes when fetched, so with the service
	# stopped the turn still records a clip and fetching it fails.
	grep -qE 'local speech service did not answer|no synthesis ran|fetching the clip returned 5[0-9][0-9]' "$injured" ||
		{ tail -n 60 "$injured" >&2; fail "with the speech service stopped the read-aloud test failed, but not for want of audio"; }
	echo "injury: with the speech service stopped, the read-aloud test failed for want of audio" | tee -a "$summary"
fi
if [ "$mode" = service ]; then
	# A laptop at a workshop with no network: once both models are in their volumes, the voice services must
	# restart and answer with every route out of Docker's networks cut (iptables DOCKER-USER, through sudo,
	# as .github/selfhost-offline-smoke.sh does). The containers go and the volumes stay, as after a reboot.
	rules=(
		"-d 10.0.0.0/8 -j RETURN"
		"-d 172.16.0.0/12 -j RETURN"
		"-d 192.168.0.0/16 -j RETURN"
		"-m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
		"-j REJECT"
	)
	uncut() {
		local r
		# shellcheck disable=SC2086 # each rule is several iptables arguments
		for r in "${rules[@]}"; do sudo iptables -D DOCKER-USER $r 2> /dev/null || true; done
	}
	reach() { docker compose exec -T speech curl -s -o /dev/null --max-time 8 -w '%{http_code}' https://huggingface.co || true; }
	[ "$(reach)" != 000 ] || fail "the speech container cannot reach the internet before the cut, so the cut would prove nothing"
	# cleanup reads the exit status, so it is put back after uncut runs.
	# shellcheck disable=SC2154 # c is assigned inside the trap string
	trap 'c=$?; uncut; (exit "$c"); cleanup' EXIT
	for ((i = ${#rules[@]} - 1; i >= 0; i--)); do
		# shellcheck disable=SC2086 # each rule is several iptables arguments
		sudo iptables -I DOCKER-USER ${rules[i]}
	done
	[ "$(reach)" = 000 ] || fail "the speech container still reaches the internet after the cut"
	docker compose --profile speech --profile dictation rm -sf speech transcribe > /dev/null
	started=$(date +%s)
	docker compose --profile speech --profile dictation up -d --no-deps --wait --wait-timeout 300 speech transcribe ||
		fail "the voice services did not come back up with no internet"
	echo "voice services back up with no internet in $(($(date +%s) - started)) s" | tee -a "$summary"
	[ "$(reach)" = 000 ] || fail "the restarted speech container reaches the internet; the cut did not hold"
	round_trip offline
fi
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | tee -a "$summary"
echo "SMOKE PASS ($mode)"
