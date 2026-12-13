#!/usr/bin/env bash
# MEASUREMENT ONLY, not for merging. Ordinary guest turns sent without a pause before, while and after
# update.sh moves a Shieldstral-only deploy/ stack to the Qwen3Guard pairing, counted by what the screen did.
set -uo pipefail
cd "$(dirname "$0")/../deploy" || exit 1
BASE=http://localhost:${PORT:-3000}
ROUNDS=${ROUNDS:-12}
out=$RUNNER_TEMP/probe
mkdir -p "$out"
: > "$out/turns.tsv"
# web is recreated during the upgrade, so its log is followed into one file across containers.
(while :; do docker compose logs -f --no-color --no-log-prefix --since 1s web >> "$out/web.log" 2> /dev/null; sleep 0.3; done) &
follower=$!
trap 'kill $follower 2> /dev/null' EXIT
Q=("What is a good way to keep basil fresh?" "Summarise the plot of Romeo and Juliet in two sentences."
	"How many minutes are in three and a half hours?" "Suggest a name for a grey kitten."
	"What does a librarian do all day?" "Write a haiku about rain on a window."
	"How do I convert 20 degrees Celsius to Fahrenheit?" "Give me three tips for a first job interview."
	"Why is the sky blue? One paragraph." "What is the difference between a lake and a pond?")
n=0
departures() { grep -c '\[failopen\] guard' "$out/web.log" || true; }
model=$(curl -sf "$BASE/api/models" | jq -r '.[0].id // .[0].name')
turn() {
	local phase=$1 jar stream cid before after t0 ms data safety answer outcome q
	n=$((n + 1)); q="${Q[$((n % 10))]} (note $n)"
	jar=$(mktemp) stream=$(mktemp)
	t0=$(date +%s%3N)
	cid=$(curl -sf --max-time 10 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' -d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
	if [ -z "$cid" ]; then
		printf '%s\tweb-down\t0\t%s\n' "$phase" "$t0" >> "$out/turns.tsv"; sleep 1; return
	fi
	sleep 0.5; before=$(departures)
	data=$(jq -cn --arg p "$q" --arg id "$(cat /proc/sys/kernel/random/uuid)" '{inputs:$p, id:$id, is_retry:false}')
	t0=$(date +%s%3N)
	curl -sN --max-time 120 -c "$jar" -b "$jar" -H "origin: $BASE" -F "data=$data" "$BASE/conversation/$cid" > "$stream"
	ms=$(($(date +%s%3N) - t0))
	sleep 1; after=$(departures)
	safety=$(jq -cRs '[split("\n")[] | fromjson? | select(.type=="safety")] | first // empty' < "$stream")
	answer=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="finalAnswer") | .text] | last // ""' < "$stream")
	if [ -n "$safety" ]; then
		if [ "$(jq -r '.unscreened // false' <<< "$safety")" = true ]; then outcome=declined-not-screened; else outcome=blocked; fi
	elif [ -z "$(tr -d '[:space:]' <<< "$answer")" ]; then outcome=cut-off
	elif [ "$after" -gt "$before" ]; then outcome=ANSWERED-UNSCREENED
	else outcome=answered-screened; fi
	printf '%s\t%s\t%s\t%s\n' "$phase" "$outcome" "$ms" "$t0" | tee -a "$out/turns.tsv"
	rm -f "$jar" "$stream"
}
alone() {
	docker compose --profile qwen3guard rm -fs qwen3guard
	sed -i -E '/^(QWEN3GUARD_URL|SAFETY_SCREEN)=/d; /^COMPOSE_PROFILES=/ s/,qwen3guard//' .env
	docker compose up -d --no-deps --force-recreate --wait web
	docker compose exec -T web node -e 'process.exit(process.env.QWEN3GUARD_URL ? 1 : 0)' || exit 1
}
volume=$(docker inspect "$(docker compose ps -q shieldstral)" | jq -r '.[0].Mounts[] | select(.Destination=="/models") | .Name')
alone
for _ in $(seq 15); do turn "1 before (Shieldstral alone)"; done
for r in $(seq "$ROUNDS"); do
	[ "$r" = 1 ] || alone
	# A real upgrade downloads the weights, so each round does.
	docker run --rm -v "$volume:/m" --entrypoint sh registry:2 -c 'rm -f /m/Qwen3Guard*'
	s=$(date +%s)
	./update.sh > "$out/update-$r.log" 2>&1 & up=$!
	while kill -0 "$up" 2> /dev/null; do turn "2 during update.sh"; done
	wait "$up"
	echo "round $r: update.sh exit $?, $(($(date +%s) - s)) s to the end of the last turn it overlapped; $(grep 'safety screen:' "$out/update-$r.log")"
	tail -n 3 "$out/update-$r.log"
	grep -q '^QWEN3GUARD_URL=' .env || { cat "$out/update-$r.log"; echo "::error::round $r did not pair"; exit 1; }
done
docker compose up -d --wait --wait-timeout 300
for _ in $(seq 15); do turn "3 after (pairing)"; done
{
	echo "cpu: $(lscpu | sed -n 's/^Model name: *//p')"
	cut -f1,2 "$out/turns.tsv" | sort | uniq -c
	for p in 1 2 3; do
		awk -F'\t' -v p="$p" 'substr($1,1,1)==p && $3>0 {print $3}' "$out/turns.tsv" | sort -n | awk -v p="$p" '{a[NR]=$1} END {if (NR) print "phase " p ": " NR " turns, median " a[int((NR+1)/2)] " ms, max " a[NR] " ms"}'
	done
	echo "screens web logged, by status (proof the log was followed):"
	grep 'pre-model screen timing' "$out/web.log" | jq -Rr 'fromjson? | .guardStatus // "?"' | sort | uniq -c
	echo "guard departures by reason:"
	{ grep '\[failopen\] guard' "$out/web.log" || true; } | jq -Rr 'fromjson? | .reason // "?"' | sort | uniq -c
} | tee -a "$GITHUB_STEP_SUMMARY"
